/* global MF, Zotero */
"use strict";

// Works out proposed changes for one item, and applies the ones you accept.
//
// Each proposal carries a status saying why it can be believed:
//   verified  a registry record that was matched to this PDF or item
//   found     a model read it, and the same words were located in the PDF
//   file      the file's own record of where it came from
//   tidy      follows from the item's own data
//   check     plausible, but needs your eye; never ticked for you
// Values a model returned that aren't in the document are listed as rejected
// and can't be applied.
MF.Engine = {
    // Registry fields worth proposing, beyond an item type's own list.
    EXTRA: ["DOI", "ISSN", "ISBN", "url", "issue", "volume", "pages", "abstractNote", "language", "archiveID"],

    async analyse(item, { win, signal, onStage = () => {} } = {}) {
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
        let titleNow = flagged.has("title") && T.junkTitle(current("title")) ? "" : current("title");

        // 1. Read the PDF
        let attachment = MF.Health.pdf(item), doc = null, pdf = null;
        if (attachment) {
            onStage("Reading the PDF");
            try {
                pdf = await MF.Pdf.open(win, attachment);
                doc = await MF.Pdf.read(win, pdf, signal);
                result.doc = doc;
                if (doc.scanned) result.notes.push(doc.ocr ? "Scanned PDF: text recognised on this Mac" : "Scanned PDF with no text");
            }
            catch (e) {
                if (e instanceof MF.Stopped) throw e;
                if (isPDF) throw e;
                result.notes.push(e.message);
            }
        }
        try {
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
                result.retype = newType => this._retype(result, newType, { isPDF, type: item.isAttachment() ? null : type, current, creatorsNow, flagged });
                let differs = record.json.itemType !== type && MF.Fields.spec(record.json.itemType);
                if (isPDF) type = result.newType = MF.Fields.spec(record.json.itemType) ? record.json.itemType : "document";
                else if (differs) this._propose(result, { field: "itemType", now: type, value: record.json.itemType, status: record.loose ? "check" : "verified", note: record.label, replace: true });
                this._fromRecord(result, record, { type, isPDF, current, creatorsNow, flagged });
            }

            // 3. Ask a model for whatever is still missing
            let needs = this._needs(result, { type, isPDF, current, creatorsNow, flagged });
            if (needs.fields.length && doc) {
                let ready = await MF.LLM.ready();
                if (!ready.ok) result.notes.push(`Some fields need a model: ${ready.reason.toLowerCase()}`);
                else {
                    await this._fromModel(result, needs, { win, pdf, doc, type, isPDF, current, creatorsNow, flagged, titleNow, item, signal, onStage });
                    type = isPDF ? result.newType : type;
                }
            }
            if (isPDF) result.newType ||= "document";

            // 4. Things the PDF or the item settles by itself
            this._local(result, { item, isPDF, doc, type: type || result.newType, current });
        }
        finally { pdf?.loadingTask?.destroy(); }

        this._sort(result, type);
        // Something to point at on the page even when the title needs no change
        let title = result.record?.json.title || titleNow;
        if (doc && title) result.titleWhere = MF.Evidence.locate({ pages: doc.pages.slice(0, 3) }, title);
        return result;
    },

    // Just the corrections that follow from the item's own data. No PDF, no network.
    tidy(item) {
        let result = { item, type: Zotero.ItemTypes.getName(item.itemTypeID), newType: null, proposals: [], rejected: [], notes: ["Only tidied. Use “Check again” to look this item up"], record: null, cost: 0, doc: null };
        for (let fix of MF.Health.tidyFixes(item)) {
            this._propose(result, { field: fix.field, now: String(item.getField(fix.field) || ""), value: fix.value, status: "tidy", note: fix.note, replace: true });
        }
        return result;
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
                if (c.own) result.notes.push(`This item's own ${c.kind} (${c.id}) leads to a different work: “${json.title.slice(0, 90)}”`);
                continue;
            }
            let loose = c.kind === "ISBN" && doc && doc.pageCount < 60 && (!item || isPDF);
            return { json, loose, id: c.id, kind: c.kind,
                label: loose ? `${c.kind} ${c.id}, though this short PDF may be one chapter` : `${c.kind} ${c.id}, matched to ${match}` };
        }
        // No identifier worked. Try the page the PDF came from, if it's a page
        for (let { url } of result.sources.slice(0, 4)) {
            let page = MF.Source.page(url);
            if (!page) continue;
            let json = await MF.Lookup.byPage(page, signal);
            let match = json?.title && this._confirm(json, ctx, { printed: true });
            if (match) return { json, kind: "page", id: page, loose: false, label: `The page it came from (${new URL(page).hostname}), matched to ${match}` };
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
        return { json, kind: "title", id: doi, loose: !sameVersion,
            label: sameVersion ? `Found by title (${doi}), matched to ${match}` : `Found by title (${doi}), but may be a different version` };
    },

    // Pages one and two, up to any reference list.
    _front(doc) {
        let text = doc.pages.slice(0, 2).map(p => p.text).join("\n");
        let refs = text.search(/\n\s*(references|bibliography|works cited|literature cited)\s*\n/i);
        return refs > 400 ? text.slice(0, refs) : text;
    },

    // Is this record about this document? Returns what it matched, or null.
    _confirm(json, { doc, titleNow, creatorsNow }, { strict, printed } = {}) {
        const T = MF.Text;
        if (titleNow && !T.titlesAgree(json.title, titleNow) && T.titleSimilarity(json.title, titleNow) < 0.6) return null;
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
    // working the registry's fields out again.
    _retype(result, newType, { isPDF, type, current, creatorsNow, flagged }) {
        let typeRow = result.proposals.find(p => p.field === "itemType");
        let others = result.proposals.filter(p => p !== typeRow && !p.registry);
        result.proposals = typeRow ? [typeRow] : [];
        let target = newType || type;
        if (isPDF) result.newType = target;
        this._fromRecord(result, result.record, { type: target, isPDF, current, creatorsNow, flagged });
        for (let p of others) {
            let field = MF.Fields.resolve(target, p.field);
            if (field && !result.proposals.some(x => x.field === field)) result.proposals.push({ ...p, field, label: MF.Fields.label(field) });
        }
        this._sort(result, target);
    },

    _sort(result, type) {
        let date = MF.Fields.resolve(type || "document", "date");
        const ORDER = ["itemType", "title", "creators", date];
        let rank = p => (ORDER.indexOf(p.field) + 1 || 9);
        result.proposals.sort((a, b) => rank(a) - rank(b));
    },

    // ── Model ────────────────────────────────────────────────
    _needs(result, { type, isPDF, current, creatorsNow, flagged }) {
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
        // Nothing that matters is missing, so don't spend a request on it
        // (and once a registry has answered, minor gaps are usually real ones).
        let floor = result.record && !result.record.loose ? 2 : 1;
        let core = fields.some(f => spec.core[MF.Fields.resolve(target, f)] >= floor || flagged.has(MF.Fields.resolve(target, f)));
        return { fields: core ? fields : [] };
    },

    async _fromModel(result, needs, ctx) {
        let { win, pdf, doc, isPDF, current, creatorsNow, flagged, signal, onStage } = ctx;
        let images = [];
        let mode = MF.Prefs.get("images");
        let blind = doc.scanned && !doc.ocr;
        if (MF.LLM.provider !== "apple" && (mode === "always" || (mode === "scans" && blind))) {
            for (let n of [1, 2].filter(n => n <= doc.pageCount)) images.push(await MF.Pdf.toBase64(await MF.Pdf.render(win, pdf, n, 1300)));
        }
        if (blind && !images.length) {
            result.notes.push("There's no text for a model to read");
            return;
        }
        onStage("Asking " + (MF.LLM.provider === "apple" ? "Apple Intelligence" : MF.LLM.model()));
        let { data, cost, simple } = await MF.LLM.ask({ doc, ...needs, images, signal });
        result.usedModel = MF.LLM.provider === "apple" ? "Apple Intelligence" : MF.LLM.model();
        result.cost = cost;

        if (isPDF && !result.newType) result.newType = MF.Fields.spec(data.itemType) ? data.itemType : "document";
        let target = isPDF ? result.newType : ctx.type;
        let asked = needs.types ? MF.Fields.TYPES[target].ask : needs.fields;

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

        let covered = new Set(result.proposals.filter(p => p.status === "verified").map(p => p.field));
        let creators = [], creatorStatus = null, creatorBits = {};
        for (let ask of asked) {
            let field = MF.Fields.resolve(target, ask), raw = data[ask];
            if (!field || covered.has(field) || raw === undefined || raw === "" || (Array.isArray(raw) && !raw.length)) continue;
            let j;
            if (blind) j = { status: "check", value: ask === "date" ? MF.Text.parseDate(raw) : raw, note: "Read from the page image, so it can't be checked against text" };
            else j = MF.Evidence.judge(doc, ask, raw, { simple });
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
            this._propose(result, { field, now: current(field), value: j.value, status: j.status, where: j.where, note: j.note, replace: flagged.has(field) });
        }
        if (creators.length) {
            this._propose(result, { field: "creators", now: creatorsNow, value: this._validCreators(creators, target), status: creatorStatus, ...creatorBits, replace: flagged.has("creators") });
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
            if (title) this._propose(result, { field: "title", now: "", value: title, status: "check", where: MF.Evidence.locate(doc, title), note: known ? "From the PDF's own metadata" : "The largest text on the first page" });
        }
        if (resolve("abstractNote") && !has("abstractNote") && !current("abstractNote")) {
            let text = MF.Evidence.abstractByHeading(doc);
            if (text) this._propose(result, { field: "abstractNote", now: "", value: text, status: "found", where: MF.Evidence.locate(doc, MF.Text.words(text).slice(0, 8).join(" ")), note: "Copied from under the “Abstract” heading" });
        }
        if (resolve("ISSN") && !has("ISSN") && !current("ISSN") && !result.record) {
            let issn = MF.Text.findISSN(doc.text);
            if (issn) this._propose(result, { field: "ISSN", now: "", value: issn, status: "found", where: MF.Evidence.locate(doc, issn), note: "Printed in the PDF, and its check digit is right" });
        }
        if (type === "book" && !has("ISBN") && !current("ISBN")) {
            let isbn = MF.Text.findISBNs(doc.text)[0];
            if (isbn) this._propose(result, { field: "ISBN", now: "", value: isbn, status: "check", where: MF.Evidence.locate(doc, isbn), note: "Printed in the PDF, but may be another edition's" });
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
            this._propose(result, { field: "url", now: "", value: address, status: "file", note: "From " + via });
            // The day it was saved from there is the access date a citation needs
            let day = result.item?.getField("url") === url && String(result.item.getField("accessDate") || "").match(/^\d{4}-\d\d-\d\d/);
            if (day && resolve("accessDate") && result.proposals.some(p => p.field === "url" && p.value === address)) {
                this._propose(result, { field: "accessDate", now: "", value: day[0], status: "file", note: "The day Zotero saved it" });
            }
            break;
        }
        let doi = result.doc?.embedded.doi;
        if (doi && !result.record && !bad.has(doi.toLowerCase()) && resolve("DOI")) {
            this._propose(result, { field: "DOI", now: "", value: doi, status: "file", note: "From the PDF's own metadata" });
        }
    },

    // ── Proposals ────────────────────────────────────────────
    _propose(result, { field, now, value, status, where, note, replace, registry }) {
        if (!value || (Array.isArray(value) && !value.length)) return;
        let empty = Array.isArray(now) ? !now.length : !now;
        if (!empty && this._same(field, now, value)) return;
        let existing = result.proposals.findIndex(p => p.field === field);
        if (existing >= 0) {
            const RANK = { verified: 3, found: 2, file: 2, tidy: 2, check: 1 };
            if (RANK[result.proposals[existing].status] >= RANK[status]) return;
            result.proposals.splice(existing, 1);
        }
        result.proposals.push({
            field, label: MF.Fields.label(field), now, value, status, where, note, registry,
            fills: empty,
            // Tick gaps we're sure of and known-bad values. Overwriting something
            // that looks fine, or changing the type, is always your decision.
            ticked: status !== "check" && field !== "itemType" && (empty || !!replace),
        });
    },

    _same(field, a, b) {
        const T = MF.Text;
        if (field === "creators") {
            let sig = list => list.map(c => T.squash(c.lastName) + T.squash(c.firstName).slice(0, 1)).join("|");
            return sig(a) === sig(b) && !a.some(c => T.isShouting(`${c.firstName} ${c.lastName} ${c.lastName}`));
        }
        if (a === b) return true;
        if (field === "itemType" || field === "url") return false;
        let da = T.parseDate(a), db = T.parseDate(b);
        if (/date/i.test(field) && da && db) return da.startsWith(db);      // already as precise
        if (field === "DOI") return a.toLowerCase() === b.toLowerCase();
        return T.squash(a) === T.squash(b) && !(field === "title" && T.isShouting(a) && !T.isShouting(b)) && T.tidy(T.decodeEntities(a)) === a;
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
                let roles = new Set(next.map(c => c.creatorType));
                let keep = target.getCreators().filter(c => !roles.has(Zotero.CreatorTypes.getName(c.creatorTypeID)));
                target.setCreators([...next, ...keep]);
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
