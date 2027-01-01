/* global MF, Zotero */
"use strict";

// Works out proposed changes for one item, and applies the ones you accept.
//
// Each proposal carries a status saying why it can be believed:
//   verified  a registry record that was matched to this PDF or item
//   found     a model read it, and the same words were located in the PDF
//   file      the file's own record of where it came from
//   model     a capable model's opinion on the item type
//   tidy      follows from the item's own data
//   check     plausible, but needs your eye; never ticked for you
// Values a model returned that aren't in the document are listed as rejected
// and can't be applied.
MF.Engine = {
    // Registry fields worth proposing, beyond an item type's own list.
    EXTRA: ["DOI", "ISSN", "ISBN", "url", "issue", "volume", "pages", "abstractNote", "language", "archiveID"],

    async analyse(item, { win, signal, onStage = () => {}, onExchange, onDocument, retry } = {}) {
        let selection = retry?.selection || { provider: MF.LLM.provider, model: MF.LLM.model() };
        const T = MF.Text;
        let isPDF = item.isAttachment();
        let type = isPDF ? null : Zotero.ItemTypes.getName(item.itemTypeID);
        let result = { item, type, newType: null, proposals: [], rejected: [], notes: [], record: null, usedModel: null, cost: 0, doc: null };
        let issues = MF.Health.inspect(item);
        let flagged = new Set(issues.filter(i => i.field && ["title", "creators", "date"].includes(i.kind)).map(i => i.field === "title" ? "title" : i.field));
        let current = field => {
            if (isPDF) return "";
            try { return String(item.getField(field) || "").trim(); } catch (e) { return ""; }
        };
        for (let fix of isPDF ? [] : MF.Health.tidyFixes(item)) flagged.add(fix.field);
        let creatorsNow = isPDF ? [] : item.getCreators();
        let titleNow = T.junkTitle(current("title")) ? "" : MF.Language.split(current("title")).plain;
        let original = type;

        // 1. Read the PDF
        let attachment = MF.Health.pdf(item), doc = null, pdf = null;
        if (attachment) {
            onStage(retry?.reOCR ? "Recognising text from the page images" : "Reading the PDF");
            try {
                pdf = await MF.Pdf.open(win, attachment);
                doc = await MF.Pdf.read(win, pdf, signal, retry);
                result.doc = doc;
                onDocument?.(doc);
                if (retry?.reOCR) result.notes.push(`OCR: ${doc.ocrName || "Local"} · ${doc.pages.length} pages`);
                else if (doc.scanned) result.notes.push(doc.ocr ? `Scanned PDF · OCR: ${doc.ocrName}` : "Scanned PDF · Limited text");
            }
            catch (e) {
                if (e instanceof MF.Stopped || isPDF || retry) { pdf?.loadingTask?.destroy(); throw e; }
                result.notes.push(e.message);
            }
        }
        try {
            if (retry && !doc) throw new Error("Attach a readable PDF to check this item with a model");
            result.suspect = this._suspect(doc, { titleNow, creatorsNow, dateNow: type ? current(MF.Fields.resolve(type, "date")) : "" });
            if (result.suspect.mismatch) result.notes.push("Possible attachment mismatch · Title and creators absent from PDF");
            result.ctx = { item, isPDF, original, current, creatorsNow, flagged };
            result.sources = attachment ? await MF.Source.gather(attachment, doc) : [];
            // 2. Identifiers, then a title search
            if (MF.Prefs.get("lookups")) {
                onStage("Checking registries");
                result.record = await this._findRecord({ item, isPDF, doc, titleNow, creatorsNow, current, signal, result });
            }
            if (signal?.aborted) throw new MF.Stopped();
            let record = result.record;
            if (record) {
                if (result.wrongDOI) flagged.add("DOI");
                let differs = record.json.itemType !== type && MF.Fields.spec(record.json.itemType);
                if (isPDF) type = result.newType = MF.Fields.spec(record.json.itemType) ? record.json.itemType : "document";
                else if (differs) type = this._proposeType(result, record.json.itemType, record.loose ? "check" : "verified", record.label);
                this._fromRecord(result, record, { type, isPDF, current, creatorsNow, flagged });
            }

            // 3. Ask a model for whatever is still missing
            let needs = this._needs(result, { type, isPDF, current, creatorsNow, flagged, selection, retry });
            if (needs.fields.length && doc) {
                let ready = await MF.LLM.ready(selection);
                if (!ready.ok && retry) throw new Error(ready.reason);
                if (!ready.ok) result.notes.push(`Some fields need a model: ${ready.reason.toLowerCase()}`);
                else {
                    type = await this._fromModel(result, needs, { win, pdf, doc, type, isPDF, current, creatorsNow, flagged, titleNow, item, signal, onStage, onExchange, selection, retry });
                }
            }
            if (isPDF) result.newType ||= "document";

            // 4. Things the PDF or the item settles by itself
            type ||= result.newType;
            this._local(result, { item, isPDF, doc, type, current });
            await this._language(result, { doc, type, current, signal, onStage, selection, onExchange });
        }
        finally { pdf?.loadingTask?.destroy(); }

        this._finish(result, type);
        // Something to point at on the page even when the title needs no change
        let title = result.record?.json.title || titleNow;
        if (doc && title) result.titleWhere = MF.Evidence.locate({ pages: doc.pages.slice(0, 3) }, title);
        return result;
    },

    // Just the corrections that follow from the item's own data. No PDF, no network.
    tidy(item) {
        let result = { item, type: Zotero.ItemTypes.getName(item.itemTypeID), newType: null, proposals: [], rejected: [], notes: ["Check mode: Local cleanup"], record: null, cost: 0, doc: null };
        for (let fix of MF.Health.tidyFixes(item)) {
            this._propose(result, { field: fix.field, now: String(item.getField(fix.field) || ""), value: fix.value, status: "tidy", note: fix.note, replace: true });
        }
        result.ctx = { item, isPDF: false, original: result.type, creatorsNow: item.getCreators(), flagged: new Set(),
            current: f => { try { return String(item.getField(f) || "").trim(); } catch (e) { return ""; } } };
        this._finish(result, result.type);
        return result;
    },

    // ── Doubting what's already there ────────────────────────
    // Imported details are often wrong. A title, creator or year that isn't printed
    // anywhere in the front of the PDF is suspect, and may be replaced.
    _suspect(doc, { titleNow, creatorsNow, dateNow }) {
        const T = MF.Text;
        if (!doc || doc.scanned || doc.pages.reduce((n, p) => n + p.squashed.length, 0) < 400) return {};
        let printed = t => MF.Evidence.locate(doc, t);
        let main = titleNow.split(/:\s|\s[–—]\s|\?\s/)[0];
        let year = T.year(dateNow);
        let title = T.words(titleNow).length > 1 && !printed(titleNow) && !(T.squash(main).length >= 12 && printed(main));
        let creators = creatorsNow.length > 0 && !creatorsNow.some(c => printed(c.lastName));
        return { title, creators, date: !!year && !new RegExp(`(?<!\\d)${year}(?!\\d)`).test(doc.text), mismatch: title && (creators || !creatorsNow.length) };
    },

    // Is a well-supported new value clearly better than a filled-in one?
    _overrides(result, field, now, value) {
        const T = MF.Text;
        let s = result.suspect || {};
        if (field === "creators") {
            let whole = c => T.words(`${c.firstName || ""} ${c.lastName}`).sort().join(" ");
            let includesAll = matches => {
                let remaining = [...value];
                return mine.every(c => {
                    let index = remaining.findIndex(v => this._role(c) === this._role(v) && matches(c, v));
                    if (index < 0) return false;
                    remaining.splice(index, 1);
                    return true;
                });
            };
            let roles = new Set(value.map(c => c.creatorType));
            let mine = now.filter(c => roles.has(this._role(c)));
            // Names split the wrong way round, or some of the authors missing
            if (mine.length && includesAll((c, v) => whole(v) === whole(c))) return true;
            if (value.length > mine.length && mine.length && includesAll((c, v) => this._sameCreator(c, v))) return true;
            let shared = mine.some(c => value.some(v => T.squash(v.lastName) === T.squash(c.lastName)));
            return !!s.creators && !s.mismatch && !shared;
        }
        if (s.mismatch) return false;
        if (field === "title") return !!s.title && !T.titlesAgree(now, value);
        if (/^(date|issueDate|dateDecided|dateEnacted)$/.test(field)) {
            let a = T.parseDate(now), b = T.parseDate(value);
            // The same date, more fully, or a year that isn't printed anywhere
            return !!a && !!b && ((b.startsWith(a) && b !== a) || (!!s.date && a.slice(0, 4) !== b.slice(0, 4)));
        }
        return false;
    },

    _role(c) { return c.creatorType || Zotero.CreatorTypes.getName(c.creatorTypeID); },

    // Details that another item type has no field for
    _losses(item, type) {
        const TRIVIAL = ["websiteType", "libraryCatalog", "accessDate"];
        return item.getUsedFields(true).filter(f => !TRIVIAL.includes(f) && !MF.Fields.resolve(type, f));
    },

    // Suggest another item type. Ticked only when nothing would be lost by it.
    // Returns the type the other suggestions should be worked out for.
    _proposeType(result, value, status, note) {
        let { item, original } = result.ctx;
        let lost = this._losses(item, value);
        if (lost.length) note += `. You would lose ${lost.map(f => MF.Fields.label(f).toLowerCase()).join(", ")}`;
        this._propose(result, { field: "itemType", now: original, value, status, note });
        let row = result.proposals.find(p => p.field === "itemType");
        if (row) row.ticked = status !== "check" && !lost.length && !result.suspect?.mismatch;
        return row?.ticked ? value : original;
    },

    // ── Registry records ─────────────────────────────────────
    async _findRecord(ctx) {
        const T = MF.Text;
        let { item, isPDF, doc, titleNow, creatorsNow, current, signal, result } = ctx;
        let candidates = [];
        let add = (kind, id, own) => {
            if (id && !candidates.some(c => c.kind === kind && c.id.toLowerCase() === id.toLowerCase())) candidates.push({ kind, id, own });
        };
        if (!isPDF) {
            let extra = current("extra"), url = current("url");
            add("DOI", T.cleanDOI(current("DOI")), true);
            add("DOI", T.cleanDOI(url), true);
            add("DOI", T.cleanDOI((extra.match(/doi:\s*(\S+)/i) || [])[1]), true);
            add("arXiv", T.findArXiv(url + " " + extra + " " + current("archiveID")), true);
            for (let isbn of T.findISBNs("ISBN " + current("ISBN"))) add("ISBN", isbn, true);
        }
        if (doc) {
            add("DOI", doc.embedded.doi);
            add("arXiv", doc.embedded.arXiv);
        }
        for (let { url } of result.sources) {
            let ids = MF.Source.identifiers(url);
            add("DOI", ids.DOI);
            add("arXiv", ids.arXiv);
        }
        if (doc) {
            let front = this._front(doc);
            for (let link of doc.links) add("DOI", T.cleanDOI(link.url));
            for (let doi of T.findDOIs(front.replace(/(10\.\d{4,9}\/\S*[-/.])\n(\S+)/g, "$1$2")).slice(0, 4)) add("DOI", doi);
            add("arXiv", T.findArXiv(front));
            let all = doc.pages.map(p => p.text).join("\n");
            for (let isbn of T.findISBNs(all).slice(0, 2)) add("ISBN", isbn);
        }
        result.mismatched = new Set();
        for (let c of candidates.slice(0, 8)) {
            if (signal?.aborted) throw new MF.Stopped();
            let json = await MF.Lookup.byIdentifier({ [c.kind]: c.id });
            if (!json?.title) continue;
            let match = this._confirm(json, ctx, { printed: !c.own });
            if (!match) {
                result.mismatched.add(c.id.toLowerCase());
                if (c.own && c.kind === "DOI" && T.cleanDOI(current("DOI"))?.toLowerCase() === c.id.toLowerCase()) result.wrongDOI = true;
                if (c.own) result.notes.push(`${c.kind} mismatch · ${c.id} · ${json.title.slice(0, 90)}`);
                continue;
            }
            let loose = c.kind === "ISBN" && doc && doc.pageCount < 60 && (!item || isPDF);
            return { json, match, loose, id: c.id, kind: c.kind,
                label: loose ? `${c.kind}: ${c.id} · Possible chapter` : `${c.kind}: ${c.id} · Match: ${this._matchLabel(match)}` };
        }
        // No identifier worked. Try the page the PDF came from, if it's a page
        for (let { url } of result.sources.slice(0, 4)) {
            let page = MF.Source.page(url);
            if (!page) continue;
            let json = await MF.Lookup.byPage(page, signal);
            let match = json?.title && this._confirm(json, ctx, { printed: true });
            if (match) return { json, match, kind: "page", id: page, loose: false, label: `Source: ${new URL(page).hostname} · Match: ${this._matchLabel(match)}` };
        }
        // Then the title, best evidence first.
        let surname = creatorsNow[0]?.lastName;
        let titles = [titleNow, doc && MF.Evidence.biggestText(doc), doc && !T.junkTitle(doc.embedded.title) && doc.embedded.title]
            .filter(t => t && T.words(t).length >= 3);
        let tried = new Set();
        for (let title of titles) {
            let key = T.squash(title);
            if (tried.has(key)) continue;
            tried.add(key);
            let record = await this._byTitle(title, surname, ctx);
            if (record) return record;
        }
        return null;
    },

    async _byTitle(title, surname, ctx) {
        let doi = await MF.Lookup.byTitle(title, surname, ctx.signal);
        if (!doi) return null;
        let json = await MF.Lookup.byIdentifier({ DOI: doi });
        if (!json?.title) return null;
        let match = this._confirm(json, ctx, { strict: true });
        if (!match) return null;
        // Same title and author, but is it this version? A year both share says yes.
        let year = MF.Text.year(json.date);
        let years = [MF.Text.year(ctx.current("date"))].filter(Boolean);
        let front = ctx.doc ? this._front(ctx.doc) : "";
        let sameVersion = year && (years.includes(year) || (front && new RegExp(`(?<!\\d)${year}(?!\\d)`).test(front)));
        return { json, match, kind: "title", id: doi, loose: !sameVersion,
            label: sameVersion ? `Title match: ${doi} · Match: ${this._matchLabel(match)}` : `Title match: ${doi} · Possible version mismatch` };
    },

    _matchLabel(match) {
        return { "this PDF": "PDF", "this item": "Library Item", "this item's title": "Library Title" }[match];
    },

    // Pages one and two, up to any reference list.
    _front(doc) {
        let text = doc.pages.slice(0, 2).map(p => p.text).join("\n");
        let refs = text.search(/\n\s*(references|bibliography|works cited|literature cited)\s*\n/i);
        return refs > 400 ? text.slice(0, refs) : text;
    },

    // Is this record about this document? Returns what it matched, or null.
    _confirm(json, { doc, titleNow, creatorsNow, result: { suspect } = {} }, { strict, printed } = {}) {
        const T = MF.Text;
        if (titleNow && !suspect?.title && !T.titlesAgree(json.title, titleNow) && T.titleSimilarity(json.title, titleNow) < 0.6) return null;
        let names = json.creators.slice(0, 4).map(c => c.lastName).filter(Boolean);
        if (doc && doc.pages.some(p => p.squashed.length > 50)) {
            let front = { pages: doc.pages.slice(0, 3) };
            let heights = front.pages.flatMap(p => p.items.map(i => i.h)).filter(h => h > 2).sort((a, b) => a - b);
            let body = heights[Math.floor(heights.length / 2)] || 0;
            let where = MF.Evidence.locate(front, json.title);
            if (!where) {
                let main = json.title.split(/:\s|\?\s/)[0];
                if (T.squash(main).length >= 18) where = MF.Evidence.locate(front, main);
            }
            // A work named in a footnote or reference is printed smaller than the text
            let small = where && !doc.ocr && where.rects.length && Math.max(...where.rects.map(r => r.h)) < body * 0.93;
            let author = names.some(n => MF.Evidence.locate(front, n));
            // Reports often don't print their authors. A headline-sized title is
            // enough when the PDF itself carries the identifier.
            let headline = printed && where && where.rects.some(r => r.h > body * 1.3);
            if (where && !small && (author || headline || (!names.length && !strict))) return "this PDF";
        }
        if (titleNow && T.titlesAgree(json.title, titleNow)) {
            let mine = creatorsNow.map(c => T.squash(c.lastName));
            if (names.some(n => mine.includes(T.squash(n)))) return "this item";
            if (!strict && !mine.length && T.words(titleNow).length >= 5) return "this item's title";
        }
        return null;
    },

    _fromRecord(result, record, { type, isPDF, current, creatorsNow, flagged }) {
        let json = record.json, target = isPDF ? result.newType : type;
        let status = record.loose ? "check" : "verified";
        let spec = MF.Fields.spec(target) || { core: {}, ask: [] };
        let wanted = new Set([...Object.keys(spec.core), ...this.EXTRA, ...spec.ask.map(a => MF.Fields.resolve(target, a))]);
        let base = { status, note: record.loose ? record.label : undefined, registry: true };
        let front = result.doc && { pages: result.doc.pages.slice(0, 2) };
        let printed = value => (front && MF.Text.squash(value).length > 5 && MF.Evidence.locate(front, value)) || undefined;

        this._propose(result, { ...base, field: "title", now: current("title"), value: json.title, where: printed(json.title), replace: flagged.has("title") });
        let people = json.creators;
        // An article's handling editor is in Crossref but doesn't belong in a citation
        if (/Article$/.test(target) && people.some(c => c.creatorType === "author")) people = people.filter(c => c.creatorType !== "editor");
        if (people.length) {
            this._propose(result, { ...base, field: "creators", now: creatorsNow, value: this._validCreators(people, target), replace: flagged.has("creators") });
        }
        let seen = new Set(["title", "creators"]);
        for (let source of Object.keys(json)) {
            if (typeof json[source] !== "string" || !json[source] || seen.has(source)) continue;
            let field;
            try { field = MF.Fields.resolve(target, source); } catch (e) { continue; }
            if (!field || seen.has(field) || field === "title") continue;
            if (!wanted.has(field)) continue;
            seen.add(field);
            let now = current(field), value = json[source];
            // Don't quibble over minor fields, or replace the address you saved
            if (now && !flagged.has(field) && (field === "url" || !(field in spec.core))) continue;
            if (field === "url" && !/^https?:\/\//.test(value)) continue;
            this._propose(result, { ...base, field, now, value, where: field === "url" ? undefined : printed(value), replace: flagged.has(field) });
        }
    },

    // The item type decides which fields exist, so choosing another one means
    // working the suggestions out again. Without a new type, back to the original.
    retype(result, newType) {
        let { isPDF, original } = result.ctx;
        let typeRow = result.proposals.find(p => p.field === "itemType");
        let others = result.proposals.filter(p => p !== typeRow && !p.registry && !p.model && !p.styled);
        result.proposals = typeRow ? [typeRow] : [];
        let target = newType || original;
        if (isPDF) result.newType = target;
        if (result.record) this._fromRecord(result, result.record, { ...result.ctx, type: target });
        if (result.answers) this._fromAnswers(result, target);
        for (let p of others) {
            let field = MF.Fields.resolve(target, p.field);
            if (field) this._propose(result, { ...p, field, replace: p.ticked });
        }
        this._finish(result, target);
    },

    _finish(result, type) {
        this._styleTitle(result, type);
        this._sort(result, type);
        result.manual = this._manual(result, type);
    },

    // The main fields nothing was suggested for, so they can be typed in
    _manual(result, type) {
        let { isPDF, current, creatorsNow } = result.ctx, spec = MF.Fields.spec(type);
        if (!spec) return [];
        return Object.keys(spec.core).filter(f => !result.proposals.some(p => p.field === f)).map((field) => {
            let now = isPDF ? (field === "creators" ? [] : "") : field === "creators" ? creatorsNow : current(field);
            return { field, label: MF.Fields.label(field), now, value: now, status: "manual", fills: !now.length, ticked: false };
        }).sort((a, b) => b.fills - a.fills);
    },

    _sort(result, type) {
        let date = MF.Fields.resolve(type || "document", "date");
        const ORDER = ["itemType", "title", "creators", date];
        let rank = p => (ORDER.indexOf(p.field) + 1 || 9);
        result.proposals.sort((a, b) => rank(a) - rank(b));
    },

    // ── Model ────────────────────────────────────────────────
    _needs(result, { type, isPDF, current, creatorsNow, flagged, selection, retry }) {
        let simple = selection ? MF.LLM.isSimple(selection) : MF.LLM.simple;
        if (retry) {
            let target = type || result.newType || "document";
            let types = [...new Set([target, ...MF.Fields.IDENTIFIABLE])];
            let allowType = !result.record && (isPDF || !simple);
            let fields = allowType ? [...new Set(types.flatMap(t => MF.Fields.TYPES[t].ask))] : MF.Fields.TYPES[target].ask;
            return { fields, types: allowType ? types : undefined, typeNow: isPDF ? undefined : target };
        }
        let covered = new Set(result.proposals.map(p => p.field));
        if (isPDF && !result.record) {
            let fields = [...new Set(MF.Fields.IDENTIFIABLE.flatMap(t => MF.Fields.TYPES[t].ask))];
            return { fields, types: MF.Fields.IDENTIFIABLE };
        }
        let target = type || result.newType;
        let spec = MF.Fields.spec(target);
        if (!spec) return { fields: [] };
        let fields = spec.ask.filter((ask) => {
            let field = MF.Fields.resolve(target, ask);
            if (!field || covered.has(field)) return false;
            if (field === "creators") {
                if (ask === "editors") return !creatorsNow.some(c => c.creatorTypeID === Zotero.CreatorTypes.getID("editor")) && !result.record;
                return !creatorsNow.length || flagged.has("creators");
            }
            return !current(field) || flagged.has(field);
        });
        // With no registry record, details that are filled in get a second look
        if (!result.record && !isPDF) {
            for (let ask of ["title", "authors", "date"]) if (spec.ask.includes(ask) && !fields.includes(ask)) fields.unshift(ask);
            if (simple) return { fields };
            // and a capable model may say it's another kind of item
            let types = [...new Set([target, ...MF.Fields.IDENTIFIABLE])];
            let others = types.flatMap(t => MF.Fields.TYPES[t].ask).filter(a => !spec.ask.includes(a) && !(a === "editors" && creatorsNow.length));
            return { fields: [...new Set([...fields, ...others])], types, typeNow: target };
        }
        // Nothing that matters is missing, so don't spend a request on it
        // (and once a registry has answered, minor gaps are usually real ones).
        let floor = result.record && !result.record.loose ? 2 : 1;
        let core = fields.some(f => spec.core[MF.Fields.resolve(target, f)] >= floor || flagged.has(MF.Fields.resolve(target, f)));
        return { fields: core ? fields : [] };
    },

    async _fromModel(result, needs, ctx) {
        let { win, pdf, doc, isPDF, current, creatorsNow, flagged, signal, onStage } = ctx;
        let { selection = { provider: MF.LLM.provider, model: MF.LLM.model() }, retry, onExchange } = ctx;
        let images = [], imagePages = [];
        let mode = MF.Prefs.get("images");
        let blind = doc.hasText === false || (doc.scanned && !doc.ocr && !retry);
        let sendImages = retry ? retry.images && !retry.reOCR : mode === "always" || (mode === "scans" && blind);
        if (sendImages) {
            let vision = await MF.LLM.imageSupport(selection);
            if (vision === false && retry) throw new Error("This model cannot read page images");
            if (vision !== false) {
                imagePages = doc.pages.slice(0, retry ? doc.pages.length : 2).map(p => p.number);
                for (let n of imagePages) {
                    if (signal?.aborted) throw new MF.Stopped();
                    images.push(await MF.Pdf.toBase64(await MF.Pdf.render(win, pdf, n, 1300)));
                }
            }
        }
        if (blind && !images.length) {
            let note = "There is no readable text for the model. Try fresh OCR or a model that can read page images";
            if (retry) throw new Error(note);
            result.notes.push(note);
            return ctx.type;
        }
        let label = selection.provider === "apple" ? "Apple Intelligence" : selection.model;
        onStage("Asking " + label);
        let { data, cost, simple } = await MF.LLM.ask({ doc, ...needs, images, imagePages, signal, selection, onExchange,
            spread: !!retry, guidance: retry?.guidance, earlier: retry?.earlier, priorGuidance: retry?.priorGuidance });
        result.usedModel = label;
        result.cost = cost;

        if (isPDF && !result.newType) result.newType = MF.Fields.spec(data.itemType) ? data.itemType : "document";
        let target = isPDF ? result.newType : ctx.type;
        result.answers = { data, simple, blind, images: images.length > 0, review: !!retry, fields: needs.fields };

        // With a title to go on, try the registry again before trusting the rest
        if (!result.record && data.title && MF.Prefs.get("lookups")) {
            let judged = blind ? null : MF.Evidence.judge(doc, "title", data.title, { simple });
            if (judged?.status === "found") {
                let record = await this._byTitle(judged.value, data.authors?.[0]?.lastName, ctx);
                if (record) {
                    result.record = record;
                    if (isPDF && !record.loose && MF.Fields.spec(record.json.itemType)) target = result.newType = record.json.itemType;
                    this._fromRecord(result, record, { ...ctx, type: target });
                }
            }
        }

        // "document" is the answer for "unsure", so it's no reason to change anything
        if (!isPDF && !result.record && needs.types && data.itemType !== "document" && data.itemType !== target && MF.Fields.spec(data.itemType)) {
            target = this._proposeType(result, data.itemType, "model", `${result.usedModel} thinks so`);
        }
        this._fromAnswers(result, target);
        return target;
    },

    // Turn a model's answers into proposals for one item type
    _fromAnswers(result, target) {
        let { data, simple, blind, images, review, fields } = result.answers;
        let { doc, ctx: { current, creatorsNow, flagged } } = result;
        result.rejected = [];
        let asked = MF.Fields.TYPES[target].ask.filter(a => fields.includes(a));
        let covered = new Set(result.proposals.filter(p => p.status === "verified").map(p => p.field));
        let creators = [], creatorStatus = null, creatorBits = {};
        // Small models fill a blank with something they've already copied: the title,
        // or the authors joined up. One organisation may be both author and publisher.
        let names = (Array.isArray(data.authors) ? data.authors : []).map(p => MF.Text.squash(`${p?.firstName || ""} ${p?.lastName || ""}`)).filter(Boolean);
        let repeated = (raw) => {
            let s = MF.Text.squash(raw);
            return s && (s === MF.Text.squash(data.title) || (names.length > 1 && names.every(n => s.includes(n))));
        };
        for (let ask of asked) {
            let field = MF.Fields.resolve(target, ask), raw = data[ask];
            if (ask !== "title" && ask !== "abstractNote" && typeof raw === "string" && repeated(raw)) continue;
            // Of the details already filled in, only the main ones were in question
            if (!review && field && current(field) && !flagged.has(field) && !["title", "authors", "date"].includes(ask)) continue;
            if (!field || covered.has(field) || raw === undefined || raw === "" || (Array.isArray(raw) && !raw.length)) continue;
            let j;
            if (!blind) j = MF.Evidence.judge(doc, ask, raw, { simple });
            if (images && (blind || j?.status === "unsupported")) {
                let value = field === "creators" ? MF.Evidence.modelPeople(raw)
                    : ask === "date" ? MF.Text.parseDate(raw) : typeof raw === "string" ? MF.Text.tidy(raw) : "";
                if (value?.length && (ask !== "title" || !MF.Text.junkTitle(value))) {
                    j = { status: "check", value, note: "Source: Page Images · Review Required" };
                }
            }
            if (!j || !j.value) continue;
            if (j.status === "unsupported") {
                result.rejected.push({ field, value: this.display(field, j.value), note: j.note });
                continue;
            }
            if (field === "creators") {
                let creatorType = ask === "editors" ? "editor" : this._primaryCreator(target);
                creators.push(...j.value.map(p => ({ ...p, creatorType, ...(p.firstName ? {} : { fieldMode: 1 }) })));
                creatorStatus = creatorStatus === "check" ? "check" : j.status;
                creatorBits = { where: creatorBits.where || j.where, note: [creatorBits.note, j.note].filter(Boolean).join(". ") || undefined };
                continue;
            }
            this._propose(result, { field, now: current(field), value: j.value, status: j.status, where: j.where, note: j.note, replace: flagged.has(field), model: true, simple });
        }
        if (creators.length) {
            this._propose(result, { field: "creators", now: creatorsNow, value: this._validCreators(creators, target), status: creatorStatus, ...creatorBits, replace: flagged.has("creators"), model: true, simple });
        }
    },

    _primaryCreator(type) {
        return Zotero.CreatorTypes.getName(Zotero.CreatorTypes.getPrimaryIDForType(Zotero.ItemTypes.getID(type)));
    },

    _validCreators(creators, type) {
        let typeID = Zotero.ItemTypes.getID(type);
        return creators.map((c) => {
            let id = Zotero.CreatorTypes.getID(c.creatorType);
            return id && Zotero.CreatorTypes.isValidForItemType(id, typeID) ? c : { ...c, creatorType: this._primaryCreator(type) };
        });
    },

    // ── Languages and titles ─────────────────────────────────
    async _language(result, { doc, type, current, signal, onStage, selection, onExchange }) {
        // The document's language can be told from its text, without a model
        if (doc && !current("language") && MF.Fields.resolve(type, "language")) {
            let found = await MF.Language.detect(doc.text);
            if (found?.sure) this._propose(result, { field: "language", now: "", value: found.code, status: "tidy", note: `Language: ${MF.Language.name(found.code)} (Inferred)` });
        }
        let title = result.proposals.find(p => p.field === "title")?.value || current("title");
        if (!title || MF.Text.junkTitle(title) || MF.Fields.resolve(type, "title") !== "title") return;
        let { plain, translation } = MF.Language.split(title);
        let english = await MF.Language.isEnglish(plain, doc, current("language"));
        result.titleStyle = { english, translation, locale: MF.Language.code(current("language")) || result.proposals.find(p => p.field === "language")?.value };
        if (english || translation || !MF.Prefs.get("translateTitles")) return;
        let had = MF.Language.split(current("title"));
        if (had.translation && MF.Text.titlesAgree(had.plain, plain)) { result.titleStyle.translation = had.translation; return; }
        if (!(await MF.LLM.ready(selection)).ok) { result.notes.push("This title isn't in English. A model is needed to add a translation"); return; }
        onStage("Translating the title");
        try {
            let r = await MF.LLM.translateTitle(plain, signal, selection, onExchange);
            result.cost += r.cost;
            result.titleStyle.translation = r.translation;
            result.titleStyle.by = selection?.provider === "apple" ? "Apple Intelligence" : selection?.model;
        }
        catch (e) {
            if (e instanceof MF.Stopped) throw e;
            result.notes.push("The title couldn't be translated: " + e.message);
        }
    },

    // Apply your title style to the proposed title, or to the one already there
    _styleTitle(result, type) {
        let style = result.titleStyle;
        if (!style || MF.Fields.resolve(type, "title") !== "title") return;
        let mode = MF.Prefs.get("titleCase"), now = result.ctx.current("title");
        let row = result.proposals.find(p => p.field === "title");
        let from = row?.value || now;
        if (!from || MF.Text.junkTitle(from)) return;
        let { plain } = MF.Language.split(from);
        let caps = MF.Language.isAllCapsTitle(plain);
        let value = style.english ? MF.Language.recase(plain, row?.model && mode === "keep" && caps ? "sentence" : mode) : plain;
        if (!style.english && row?.model && caps) {
            value = MF.Language.sentenceStart(MF.Language.lowerAllCaps(plain, style.locale), style.locale);
        }
        if (!style.english && style.translation) {
            let translationMode = style.by && mode === "keep" && MF.Language.isAllCapsTitle(style.translation) ? "sentence" : mode;
            value += ` [${MF.Language.recase(style.translation, translationMode)}]`;
        }
        if (value === from) return;
        let notes = [];
        if (style.english) { if (!row) notes.push(`Changed to ${mode} case`); }
        else notes.push(style.by ? `Translated by ${style.by}` : "Translation kept");
        if (caps && !MF.Language.isAllCapsTitle(MF.Language.split(value).plain)) notes.push("Recased from capitals. Check proper names and abbreviations");
        if (!row) {
            this._propose(result, { field: "title", now, value, status: "tidy", note: notes.join(". "), replace: true, exact: true });
            row = result.proposals.find(p => p.field === "title");
            if (row) row.styled = true;
            return;
        }
        if (value === now) { result.proposals.splice(result.proposals.indexOf(row), 1); return; }
        row.value = value;
        row.note = [row.note, ...notes].filter(Boolean).join(". ") || undefined;
    },

    // ── Local facts ──────────────────────────────────────────
    _local(result, { item, isPDF, doc, type, current }) {
        let has = field => result.proposals.some(p => p.field === field);
        if (!isPDF) {
            for (let fix of MF.Health.tidyFixes(item)) {
                if (!has(fix.field)) this._propose(result, { field: fix.field, now: current(fix.field), value: fix.value, status: "tidy", note: fix.note, replace: true });
            }
        }
        let resolve = field => MF.Fields.resolve(type, field);
        if (isPDF) this._fromSource(result, resolve);
        if (!doc) return;
        if (isPDF && !has("title")) {
            // A new item can't be made without a title, so offer a starting point
            let embedded = doc.embedded.title, known = embedded && !MF.Text.junkTitle(embedded) && MF.Evidence.locate(doc, embedded);
            let title = known ? embedded : MF.Evidence.biggestText(doc);
            if (title) this._propose(result, { field: "title", now: "", value: title, status: "check", where: MF.Evidence.locate(doc, title), note: known ? "Source: Embedded PDF Metadata" : "Source: Largest Text on Page 1" });
        }
        if (resolve("abstractNote") && !has("abstractNote") && !current("abstractNote")) {
            let text = MF.Evidence.abstractByHeading(doc);
            if (text) this._propose(result, { field: "abstractNote", now: "", value: text, status: "found", where: MF.Evidence.locate(doc, MF.Text.words(text).slice(0, 8).join(" ")), note: "Source: Abstract Section" });
        }
        if (resolve("ISSN") && !has("ISSN") && !current("ISSN") && !result.record) {
            let issn = MF.Text.findISSN(doc.text);
            if (issn) this._propose(result, { field: "ISSN", now: "", value: issn, status: "found", where: MF.Evidence.locate(doc, issn), note: "Source: PDF Text · Check Digit Valid" });
        }
        if (type === "book" && !has("ISBN") && !current("ISBN")) {
            let isbn = MF.Text.findISBNs(doc.text)[0];
            if (isbn) this._propose(result, { field: "ISBN", now: "", value: isbn, status: "check", where: MF.Evidence.locate(doc, isbn), note: "Source: PDF Text · Edition Unverified" });
        }
    },

    // Give a new item the address its PDF came from, unless a registry has one.
    _fromSource(result, resolve) {
        let bad = result.mismatched || new Set();
        for (let { url, via } of result.sources) {
            let ids = MF.Source.identifiers(url);
            if ([ids.DOI, ids.arXiv].some(id => id && bad.has(id.toLowerCase()))) continue;
            let address = MF.Source.clean(url);
            if (!address || !resolve("url")) continue;
            this._propose(result, { field: "url", now: "", value: address, status: "file", note: `Source: ${via}` });
            // The day it was saved from there is the access date a citation needs
            let day = result.item?.getField("url") === url && String(result.item.getField("accessDate") || "").match(/^\d{4}-\d\d-\d\d/);
            if (day && resolve("accessDate") && result.proposals.some(p => p.field === "url" && p.value === address)) {
                this._propose(result, { field: "accessDate", now: "", value: day[0], status: "file", note: "Source: Attachment Save Date" });
            }
            break;
        }
        let doi = result.doc?.embedded.doi;
        if (doi && !result.record && !bad.has(doi.toLowerCase()) && resolve("DOI")) {
            this._propose(result, { field: "DOI", now: "", value: doi, status: "file", note: "Source: Embedded PDF Metadata" });
        }
    },

    // ── Proposals ────────────────────────────────────────────
    _propose(result, { field, now, value, status, where, note, replace, registry, model, simple, exact }) {
        if (!value || (Array.isArray(value) && !value.length)) return;
        let empty = Array.isArray(now) ? !now.length : !now;
        if (!empty && (exact ? now === value : this._same(field, now, value))) return;
        if (!empty && !replace && (status === "verified" || (status === "found" && !simple))) {
            replace = this._overrides(result, field, now, value);
            if (replace && !note) note = "Current value differs from source";
        }
        // If this looks like the wrong PDF, nothing read from it is ticked, even for
        // empty fields. A record matched to the item itself is still fine.
        let doubtful = !!result.suspect?.mismatch && !(registry ? result.record?.match?.startsWith("this item") : status === "tidy" && field !== "language");
        let existing = result.proposals.findIndex(p => p.field === field);
        if (existing >= 0) {
            const RANK = { verified: 3, found: 2, file: 2, tidy: 2, model: 1, check: 1 };
            if (RANK[result.proposals[existing].status] >= RANK[status]) return;
            result.proposals.splice(existing, 1);
        }
        result.proposals.push({
            field, label: MF.Fields.label(field), now, value, status, where, note, registry, model,
            fills: empty,
            // Tick gaps we're sure of and known-bad values. Overwriting something
            // that looks fine, or changing the type, is always your decision.
            ticked: status !== "check" && field !== "itemType" && (empty || !!replace) && !doubtful,
        });
    },

    _same(field, a, b) {
        const T = MF.Text;
        if (field === "creators") {
            // Other roles are left alone, so they don't count as a difference.
            let roles = new Set(b.map(c => this._role(c)));
            a = a.filter(c => roles.has(this._role(c)));
            return a.length === b.length && a.every((c, i) => this._sameCreator(c, b[i])
                && (c.fieldMode === 1 || !T.isShouting(`${c.firstName} ${c.lastName} ${c.lastName}`)));
        }
        if (a === b) return true;
        if (field === "title") a = MF.Language.split(a).plain;      // a translation in brackets is ours
        if (field === "itemType" || field === "url") return false;
        let da = T.parseDate(a), db = T.parseDate(b);
        if (/date/i.test(field) && da && db) return da.startsWith(db);      // already as precise
        if (field === "DOI") return a.toLowerCase() === b.toLowerCase();
        return T.squash(a) === T.squash(b) && !(field === "title" && MF.Language.isAllCapsTitle(a) && !MF.Language.isAllCapsTitle(b)) && T.tidy(T.decodeEntities(a)) === a;
    },

    _sameCreator(a, b) {
        const T = MF.Text;
        if (this._role(a) !== this._role(b) || Number(a.fieldMode || 0) !== Number(b.fieldMode || 0)) return false;
        let name = value => T.tidy(value).normalize("NFC").replace(/[’‘]/g, "'").toLowerCase();
        if (name(a.lastName) !== name(b.lastName)) return false;
        let first = name(a.firstName).match(/\p{L}[\p{L}\p{M}]*/gu) || [];
        let second = name(b.firstName).match(/\p{L}[\p{L}\p{M}]*/gu) || [];
        return first.length === second.length && first.every((word, i) =>
            word === second[i] || (Math.min(word.length, second[i].length) === 1 && word[0] === second[i][0]));
    },

    display(field, value) {
        if (Array.isArray(value)) {
            return value.map((c) => {
                let name = [c.firstName, c.lastName].filter(Boolean).join(" ");
                let type = c.creatorType || (c.creatorTypeID && Zotero.CreatorTypes.getName(c.creatorTypeID));
                return type && !["author", "inventor", "presenter"].includes(type) ? `${name} (${Zotero.CreatorTypes.getLocalizedString(type).toLowerCase()})` : name;
            }).join(", ");
        }
        if (field === "itemType" && value) return MF.Fields.typeLabel(value);
        return String(value || "");
    },

    // Creators as text for editing, one to a line, and back again. Lines you
    // leave alone keep exactly the split they had.
    creatorLines(list) {
        return list.map((c) => {
            let role = this._role(c);
            return this._creatorName(c) + (role && role !== "author" ? ` (${role})` : "");
        });
    },

    _creatorName(c) {
        if (c.fieldMode === 1) return /[",;()]|\s/.test(c.lastName) ? JSON.stringify(c.lastName) : c.lastName;
        return `${c.lastName}, ${c.firstName || ""}`.trimEnd();
    },

    parseCreators(text, type, before = []) {
        const T = MF.Text, primary = this._primaryCreator(type);
        let lines = this.creatorLines(before);
        return String(text).split(/\r?\n/).map(T.tidy).filter(Boolean).map((line) => {
            let same = lines.indexOf(line);
            if (same >= 0) { let c = before[same]; return { firstName: c.firstName || "", lastName: c.lastName, creatorType: this._role(c), ...(c.fieldMode === 1 ? { fieldMode: 1 } : {}) }; }
            let creatorType = primary, m = line.match(/^(.*\S)\s*\((\w+)\)$/);
            if (m && Zotero.CreatorTypes.getID(m[2])) { line = m[1]; creatorType = m[2]; }
            if (line.startsWith('"')) {
                try {
                    let name = JSON.parse(line);
                    if (typeof name === "string") return { firstName: "", lastName: T.tidy(name), fieldMode: 1, creatorType };
                }
                catch (e) {}
            }
            let comma = line.lastIndexOf(",");
            if (comma >= 0) {
                let lastName = T.tidy(line.slice(0, comma)), firstName = T.tidy(line.slice(comma + 1));
                return { firstName, lastName, creatorType };
            }
            let words = line.split(" ");
            let organisation = words.length === 1 || words.length > 5
                || /\b(of|for|and|the|univ\w*|instit\w*|minist\w*|department|council|commission|committee|agency|authority|office|group|team|cent(er|re)|foundation|association|society|company|bank|ltd|inc|gmbh|board|union|court|parliament|styrelsen|ministeriet|for|og|und|et)\b|&/i.test(line);
            if (organisation) return { firstName: "", lastName: line, fieldMode: 1, creatorType };
            // The surname is the last word and any particles before it
            let at = words.length - 1;
            while (at > 1 && /^(van|von|der|den|de|di|da|del|della|la|le|ten|ter|af|zu|bin|ibn|al|el|dos|du)$/i.test(words[at - 1])) at--;
            return { firstName: words.slice(0, at).join(" "), lastName: words.slice(at).join(" "), creatorType };
        }).filter(c => c.lastName);
    },

    // ── Applying ─────────────────────────────────────────────
    // changes: [{ field, value }]. Returns the item that now holds the metadata.
    // Changes applied with the same batch name are undone together.
    async apply(result, changes, batch) {
        let { item } = result;
        let typeChange = changes.find(c => c.field === "itemType");
        let target, record = { at: new Date().toISOString(), batch };
        if (item.isAttachment()) {
            if (item.parentItemID) throw new Error("This PDF already has a parent item now");
            target = new Zotero.Item(typeChange?.value || result.newType || "document");
            target.libraryID = item.libraryID;
            this._set(target, changes);
            if (!target.getField("title")) throw new Error("Tick or type a title first");
            let collections = item.getCollections();
            record.attachment = MF.State.key(item);
            record.oldName = item.attachmentFilename;
            record.oldTitle = item.getField("title");
            await Zotero.DB.executeTransaction(async () => {
                target.setCollections(collections);
                await target.save();
                item.parentID = target.id;
                await item.save();
            });
            record.created = MF.State.key(target);
            if (Zotero.Attachments.shouldAutoRenameAttachment(item)) {
                try {
                    let name = Zotero.Attachments.getFileBaseNameFromItem(target, { attachmentTitle: record.oldTitle });
                    let ext = Zotero.Attachments.getCorrectFileExtension(item);
                    if (await item.renameAttachmentFile(name + (ext ? "." + ext : ""), { overwrite: false, unique: true }) === true) {
                        item.setAutoAttachmentTitle();
                        await item.saveTx();
                    }
                }
                catch (e) { Zotero.logError(e); }
            }
        }
        else {
            target = item;
            let before = item.toJSON();
            this._set(target, changes);
            if (!target.hasChanged()) return target;
            await target.saveTx({ undoAction: "edit-metadata", undoActionArgs: { count: 1 } });
            let after = item.toJSON();
            record.item = MF.State.key(item);
            record.before = {};
            record.after = {};
            for (let k of new Set([...Object.keys(before), ...Object.keys(after)])) {
                if (["dateModified", "version"].includes(k)) continue;
                if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) {
                    record.before[k] = before[k] ?? "";
                    record.after[k] = after[k] ?? "";
                }
            }
        }
        let state = await MF.State.load();
        state.history.push(record);
        state.history = state.history.slice(-500);
        await MF.State.save();
        return target;
    },

    _set(target, changes) {
        let type = changes.find(c => c.field === "itemType");
        if (type) target.setType(Zotero.ItemTypes.getID(type.value));
        let typeName = Zotero.ItemTypes.getName(target.itemTypeID);
        for (let { field, value } of changes) {
            if (field === "itemType") continue;
            if (field === "creators") {
                // Replace the roles we have names for and keep the others
                let next = this._validCreators(value, typeName);
                let groups = new Map();
                for (let c of next) {
                    if (!groups.has(c.creatorType)) groups.set(c.creatorType, []);
                    groups.get(c.creatorType).push(c);
                }
                let merged = [];
                let existing = target.getCreators();
                let last = new Map(existing.map((c, i) => [this._role(c), i]));
                for (let [i, c] of existing.entries()) {
                    let group = groups.get(this._role(c));
                    if (!group) merged.push(c);
                    else if (i === last.get(this._role(c))) merged.push(...group.splice(0));
                    else if (group.length) merged.push(group.shift());
                }
                target.setCreators([...merged, ...Array.from(groups.values()).flat()]);
                continue;
            }
            let real = MF.Fields.resolve(typeName, field);
            if (real) target.setField(real, value);
        }
    },

    async _byKey(key) {
        let [libraryID, itemKey] = key.split("/");
        return Zotero.Items.getByLibraryAndKeyAsync(+libraryID, itemKey);
    },

    // Undo the last change (or batch). Returns how many items were put back.
    async undo() {
        let state = await MF.State.load(), count = 0;
        let batch = state.history.at(-1)?.batch;
        do {
            let record = state.history.at(-1);
            if (!record) break;
            if (await this._undoOne(record)) count++;
            state.history.pop();
            await MF.State.save();
        } while (batch && state.history.at(-1)?.batch === batch);
        return count;
    },

    // Leaves alone any field edited since.
    async _undoOne(record) {
        let item;
        if (record.created) {
            let parent = await this._byKey(record.created);
            item = await this._byKey(record.attachment);
            if (parent && item && item.parentItemID === parent.id) {
                if (item.attachmentFilename !== record.oldName) {
                    await item.renameAttachmentFile(record.oldName, { overwrite: false, unique: true }).catch(e => Zotero.logError(e));
                }
                await Zotero.DB.executeTransaction(async () => {
                    let collections = parent.getCollections();
                    item.parentID = null;
                    item.setCollections(collections);
                    item.setField("title", record.oldTitle);
                    await item.save();
                    parent.deleted = true;          // to the bin, not gone
                    await parent.save();
                });
            }
        }
        else {
            item = await this._byKey(record.item);
            if (item) {
                let now = item.toJSON();
                let restore = Object.keys(record.before).filter(k => JSON.stringify(now[k] ?? "") === JSON.stringify(record.after[k]));
                if (restore.includes("itemType")) {
                    // Clear our values first, or changing the type would carry them
                    // over to the old type's equivalent fields
                    for (let k of restore) {
                        let id = !["itemType", "creators"].includes(k) && Zotero.ItemFields.getID(k);
                        if (id && Zotero.ItemFields.isValidForType(id, item.itemTypeID)) item.setField(k, "");
                    }
                    item.setType(Zotero.ItemTypes.getID(record.before.itemType));
                }
                for (let k of restore) {
                    if (k === "itemType") continue;
                    if (k === "creators") item.setCreators(record.before[k] || []);
                    else if (typeof record.before[k] === "string") {
                        let id = Zotero.ItemFields.getID(k);
                        if (id && Zotero.ItemFields.isValidForType(id, item.itemTypeID)) item.setField(k, record.before[k]);
                    }
                }
                await item.saveTx({ undoAction: "edit-metadata", undoActionArgs: { count: 1 } });
            }
        }
        return item || null;
    },
};
