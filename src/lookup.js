/* global MF, Zotero */
"use strict";

// Registry records. Zotero's own translators turn an identifier into an item,
// so every item type is handled the way "Add by Identifier" handles it.
MF.Lookup = {
    // Look up { DOI } / { arXiv } / { ISBN } / { PMID }. Returns item JSON or null.
    async byIdentifier(identifier) {
        let translate = new Zotero.Translate.Search();
        translate.setIdentifier(identifier);
        let translators = await translate.getTranslators();
        if (!translators.length) return null;
        translate.setTranslator(translators);
        translate.setHandler("select", (t, items, callback) => {
            let first = Object.keys(items)[0];
            callback({ [first]: items[first] });
        });
        let timer;
        try {
            let items = await Promise.race([
                translate.translate({ libraryID: false, saveAttachments: false }),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Lookup timed out")), 25000); }),
            ]);
            return items?.[0] ? this._clean(items[0]) : null;
        }
        catch (e) {
            Zotero.debug("Metadata Filler: lookup failed for " + JSON.stringify(identifier) + ": " + e);
            return null;
        }
        finally { clearTimeout(timer); }
    },

    // Read the web page a PDF came from with Zotero's translators, as the browser
    // connector would. A plain "webpage" result says nothing about the PDF.
    async byPage(url, signal) {
        let timer;
        try {
            let page = await Zotero.HTTP.request("GET", url, { responseType: "document", timeout: 15000, errorDelayMax: 0 });
            if (signal?.aborted) throw new MF.Stopped();
            let translate = new Zotero.Translate.Web();
            translate.setDocument(Zotero.HTTP.wrapDocument(page.response, page.responseURL || url));
            let translators = await translate.getTranslators();
            if (!translators.length) return null;
            translate.setTranslator(translators[0]);
            translate.setHandler("select", (t, items, callback) => callback({}));
            let items = await Promise.race([
                translate.translate({ libraryID: false, saveAttachments: false }),
                new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Timed out")), 25000); }),
            ]);
            let json = items?.length === 1 && this._clean(items[0]);
            return json && !["webpage", "blogPost", "attachment", "note"].includes(json.itemType) ? json : null;
        }
        catch (e) {
            if (e instanceof MF.Stopped) throw e;
            Zotero.debug("Metadata Filler: couldn't read the source page: " + e);
            return null;
        }
        finally { clearTimeout(timer); }
    },

    _clean(json) {
        let out = { ...json };
        for (let [k, v] of Object.entries(out)) {
            if (typeof v === "string") out[k] = MF.Text.tidy(MF.Text.decodeEntities(v)).replace(/<\/?(jats:)?(p|sec|title|bold|italic)\b[^>]*>/g, "").trim();
        }
        out.creators = (json.creators || []).map(c => c.name || c.fieldMode === 1
            ? { lastName: c.name || c.lastName, firstName: "", fieldMode: 1, creatorType: c.creatorType }
            : { lastName: c.lastName || "", firstName: c.firstName || "", creatorType: c.creatorType })
            .filter(c => c.lastName || c.firstName);
        return out;
    },

    // Find a DOI for a title. The caller still checks the record against the PDF.
    async byTitle(title, surname, signal) {
        let query = new URLSearchParams({
            "query.bibliographic": MF.Text.tidy(title + " " + (surname || "")).slice(0, 300),
            rows: "6", select: "DOI,title,subtitle,author,issued,type",
        });
        let email = MF.Prefs.get("contactEmail");
        if (email) query.set("mailto", email);
        let data;
        try { data = await MF.Http.json("https://api.crossref.org/works?" + query, { timeout: 20000, tries: 2, signal }); }
        catch (e) {
            if (e instanceof MF.Stopped) throw e;
            Zotero.debug("Metadata Filler: title search failed: " + e);
            return null;
        }
        for (let hit of data?.message?.items || []) {
            if (hit.type === "component" || hit.type === "peer-review") continue;
            let main = MF.Text.decodeEntities(hit.title?.[0] || "").replace(/<[^>]+>/g, "");
            let full = hit.subtitle?.[0] ? main + ": " + hit.subtitle[0] : main;
            if (MF.Text.titlesAgree(title, main) || MF.Text.titlesAgree(title, full)) return hit.DOI;
        }
        return null;
    },
};
