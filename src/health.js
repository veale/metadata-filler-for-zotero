/* global MF, Zotero */
"use strict";

// Finds items worth fixing. Runs entirely on this computer, without a model,
// so it can look over a whole library in seconds.
MF.Health = {
    ISSUES: {
        orphan: "No parent item",
        title: "Bad title",
        creators: "Creator problem",
        date: "Date problem",
        type: "Wrong type?",
        missing: "Missing fields",
        tidy: "Quick tidy",
    },

    MAJOR: 3,

    // Problems with one item: [{ kind, text, weight, field? }]
    inspect(item) {
        const T = MF.Text;
        if (item.isAttachment()) {
            return item.isPDFAttachment() && !item.parentItemID
                ? [{ kind: "orphan", text: "PDF with no bibliographic details", weight: 9 }] : [];
        }
        let type = Zotero.ItemTypes.getName(item.itemTypeID);
        let spec = MF.Fields.spec(type);
        if (!spec) return [];
        let issues = [];
        let add = (kind, text, weight, field) => issues.push({ kind, text, weight, field });
        let get = field => { try { return String(item.getField(field) || "").trim(); } catch (e) { return ""; } };

        let title = get("title");
        let junk = T.junkTitle(title);
        if (junk) add("title", "Title " + junk, 8, "title");
        else if (T.isShouting(title)) add("title", "Title is in capitals", 2, "title");

        let creators = item.getCreators();
        let badCreator = creators.map(c => T.junkCreator(c)).find(Boolean);
        if (badCreator) add("creators", "A creator " + badCreator, 5, "creators");
        else if (creators.some(c => c.fieldMode !== 1 && !c.firstName && /\s/.test(c.lastName) && /,| and | & /.test(c.lastName))) {
            add("creators", "Several people in one creator", 4, "creators");
        }
        else if (creators.length && creators.every(c => T.isShouting(`${c.firstName} ${c.lastName} ${c.lastName}`) && /\p{Lu}{4}/u.test(c.lastName) && c.fieldMode !== 1)) {
            add("creators", "Creator names are in capitals", 1.5, "creators");
        }

        let dateField = MF.Fields.resolve(type, "date");
        let date = dateField ? get(dateField) : "";
        if (date) {
            let year = Zotero.Date.strToDate(date).year;
            if (!year && !/forthcoming|in press|n\.?d\.?|undated|accepted|submitted|c(irc)?a/i.test(date)) add("date", `Date “${date.slice(0, 24)}” has no year`, 4, dateField);
            else if (+year > new Date().getFullYear() + 2) add("date", "Date is in the future", 4, dateField);
        }

        let missing = Object.entries(spec.core).filter(([field]) => {
            if (field === "creators") return !creators.length;
            // A DOI is only a gap once the DOI field exists, and many good items have none
            return !get(field);
        }).filter(([field]) => {
            if (field === "DOI") return !get("url") && !get("extra");
            if (field === "pages" || field === "volume") return get("publicationTitle") && !/forthcoming|in press/i.test(date);
            return true;
        });
        if (missing.length) {
            let weight = missing.reduce((n, [, w]) => n + w, 0);
            add("missing", "Missing " + missing.map(([f]) => MF.Fields.label(f).toLowerCase()).join(", "), weight);
            issues.at(-1).fields = missing.map(([f]) => f);
        }

        if (["webpage", "document"].includes(type) && this.pdf(item)) {
            add("type", `Saved as a ${MF.Fields.typeLabel(type).toLowerCase()}, but has a PDF`, 2, "itemType");
        }
        if (type === "journalArticle" && /^(arxiv|ssrn|biorxiv|medrxiv|osf|psyarxiv|socarxiv)\b/i.test(get("publicationTitle"))) {
            add("type", "Looks like a preprint saved as a journal article", 1.5, "itemType");
        }
        if (this.tidyFixes(item).length) add("tidy", "Has a fix that needs no lookup", 1);
        return issues;
    },

    // Corrections that follow from the item's own data. No model or network.
    tidyFixes(item) {
        const T = MF.Text;
        let fixes = [];
        let type = Zotero.ItemTypes.getName(item.itemTypeID);
        let get = field => { try { return String(item.getField(field) || ""); } catch (e) { return ""; } };
        for (let field of ["title", "publicationTitle", "bookTitle", "proceedingsTitle", "publisher"]) {
            let real = MF.Fields.resolve(type, field);
            if (!real || (field !== "title" && real !== field)) continue;
            let now = get(real);
            if (!now) continue;
            let better = T.tidy(T.decodeEntities(now)).replace(/[ﬀ-ﬆ]/g, c => c.normalize("NFKD"));
            // A final full stop after an ordinary word, not after an abbreviation
            if (real === "title" && /[^.]\s\p{Ll}{4,}\.$/u.test(better) && !/\.\s/.test(better)) better = better.slice(0, -1);
            if (better !== now) fixes.push({ field: real, value: better, note: "Stray spaces, codes or punctuation" });
        }
        let dateField = MF.Fields.resolve(type, "date"), date = dateField && get(dateField).trim();
        if (date && !Zotero.Date.strToDate(date).year) {
            let iso = T.parseDate(date);
            if (iso) fixes.push({ field: dateField, value: iso, note: "Rewritten so its year can be read" });
        }
        let hasDOI = MF.Fields.resolve(type, "DOI");
        if (hasDOI) {
            let now = get("DOI").trim();
            if (now) {
                let clean = T.cleanDOI(now);
                if (clean && clean !== now) fixes.push({ field: "DOI", value: clean, note: "Trimmed to the bare DOI" });
            }
            else {
                let url = get("url"), extra = get("extra");
                let found = /doi\.org\//i.test(url) ? T.cleanDOI(decodeURIComponentSafe(url)) : null;
                found ||= T.cleanDOI((extra.match(/^\s*doi:\s*(.+)$/im) || [])[1]);
                if (found) fixes.push({ field: "DOI", value: found, note: "Taken from this item's own URL or Extra field" });
            }
        }
        return fixes;
    },

    // The PDF to read for an item: its main PDF attachment.
    pdf(item) {
        if (item.isAttachment()) return item.isPDFAttachment() ? item : null;
        let pdfs = Zotero.Items.get(item.getAttachments()).filter(a => a.isPDFAttachment() && !a.deleted);
        let supplementary = a => /suppl|appendix|supporting/i.test(a.getField("title") || "");
        return pdfs.find(a => !supplementary(a)) || pdfs[0] || null;
    },

    // Is there anything to work from?
    fixable(item) {
        if (this.pdf(item)) return true;
        if (item.isAttachment()) return false;
        let get = f => { try { return item.getField(f); } catch (e) { return ""; } };
        return !!(get("DOI") || get("ISBN") || /10\.\d{4,}\/|arxiv/i.test(get("url") + get("extra"))
            || (get("title") && !MF.Text.junkTitle(get("title")) && item.getCreators().length));
    },

    // Rank by how bad it is, then by signs that you actually use the item.
    score(item, issues, annotations = 0) {
        let base = issues.reduce((n, i) => n + i.weight, 0);
        let days = (Date.now() - Zotero.Date.sqlToDate(item.dateAdded, true)) / 864e5;
        let use = 1 + Math.min(annotations, 10) * 0.04 + (item.isRegularItem() && item.getNotes().length ? 0.15 : 0)
            + (days < 30 ? 0.35 : days < 180 ? 0.15 : 0);
        return base * use * (this.pdf(item) ? 1 : 0.7);
    },

    // Look over a library, or a given set of items.
    async scan({ libraryID, items, onProgress, signal }) {
        let { dismissed } = await MF.State.load();
        let chosen = !!items;
        items ||= await Zotero.Items.getAll(libraryID, true, false);
        items = items.filter(i => (i.isRegularItem() || (i.isPDFAttachment?.() && !i.parentItemID)) && !i.deleted);
        await Zotero.Items.loadDataTypes(items, ["itemData", "creators", "childItems"]);
        let children = await Zotero.Items.getAsync(items.filter(i => i.isRegularItem()).flatMap(i => i.getAttachments()));
        await Zotero.Items.loadDataTypes(children, ["itemData"]);

        let annotations = new Map();
        let rows = await Zotero.DB.queryAsync("SELECT parentItemID AS id, COUNT(*) AS n FROM itemAnnotations GROUP BY parentItemID");
        for (let row of rows) annotations.set(row.id, row.n);

        let out = [], started = Date.now();
        for (let [i, item] of items.entries()) {
            if (Date.now() - started > 40) {
                onProgress?.(i / items.length);
                await new Promise(r => setTimeout(r, 0));
                if (signal?.aborted) throw new MF.Stopped();
                started = Date.now();
            }
            if (!chosen && dismissed[MF.State.key(item)]) continue;
            let issues = this.inspect(item);
            if (!issues.length && !chosen) continue;
            if (!chosen && !this.fixable(item) && !issues.some(x => x.kind === "tidy")) continue;
            let pdf = this.pdf(item);
            // Small gaps are common and mostly harmless. They're listed under their
            // own filters but kept out of the main list.
            let major = chosen || issues.some(x => x.weight >= this.MAJOR);
            out.push({ item, issues, major, score: this.score(item, issues, annotations.get(pdf?.id)), hasPDF: !!pdf });
        }
        return { total: items.length, entries: out.sort((a, b) => b.score - a.score || b.item.id - a.item.id) };
    },
};

function decodeURIComponentSafe(s) {
    try { return decodeURIComponent(s); } catch (e) { return s; }
}
