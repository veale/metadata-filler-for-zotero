"use strict";
// Loads src/*.js outside Zotero, with just enough of Zotero's API to run the
// parts that decide what to believe. `Item` is a minimal in-memory item.
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");

const BASE = ["title", "date", "abstractNote", "language", "url", "extra"];
const FIELDS = {
    journalArticle: ["publicationTitle", "volume", "issue", "pages", "DOI", "ISSN"],
    report: ["institution", "reportNumber", "reportType", "place", "pages", "DOI"],
    preprint: ["repository", "archiveID", "DOI"],
    book: ["publisher", "place", "ISBN", "edition", "series", "DOI"],
    statute: ["nameOfAct", "dateEnacted"],
    webpage: ["websiteTitle"],
    document: ["publisher"],
};
const SPECIFIC = { statute: { title: "nameOfAct", date: "dateEnacted" }, report: { publisher: "institution" }, webpage: { publicationTitle: "websiteTitle" }, preprint: { publisher: "repository" } };
const TYPES = Object.keys(FIELDS), CREATORS = ["author", "editor"];
const ALL = [...new Set([...BASE, ...Object.values(FIELDS).flat()])];
const id = (list, x) => (typeof x === "number" ? x : list.indexOf(x) + 1 || false);
const has = (type, field) => FIELDS[type].includes(field) || (BASE.includes(field) && !SPECIFIC[type]?.[field]);

function load(prefs = {}) {
    const Zotero = {
        isMac: true, debug() {}, logError() {},
        ItemTypes: { getID: t => id(TYPES, t), getName: n => TYPES[n - 1], getTypes: () => TYPES.map((name, i) => ({ id: i + 1, name })), getLocalizedString: t => t },
        ItemFields: {
            getID: f => id(ALL, f), getName: n => ALL[n - 1], getLocalizedString: f => f,
            isValidForType: (f, t) => has(TYPES[t - 1], ALL[f - 1]),
            getFieldIDFromTypeAndBase: (t, f) => id(ALL, SPECIFIC[TYPES[t - 1]]?.[ALL[f - 1]]),
            getBaseIDFromTypeAndField: (t, f) => id(ALL, Object.entries(SPECIFIC[TYPES[t - 1]] || {}).find(([, v]) => v === ALL[f - 1])?.[0]),
        },
        CreatorTypes: { getID: c => id(CREATORS, c), getName: n => CREATORS[n - 1], getPrimaryIDForType: () => 1, isValidForItemType: () => true, getLocalizedString: c => c },
        Date: { strToDate: s => ({ year: (String(s).match(/\b\d{4}\b/) || [])[0] }) },
        Items: { get: () => [] },
        Utilities: { capitalizeTitle: t => t.replace(/(^|[ :])(\p{Ll})(?=\p{L}{3})/gu, (m, a, b) => a + b.toUpperCase()), sentenceCase: t => t[0] + t.slice(1).toLowerCase() },
    };
    const MF = { version: "test" };
    const scope = vm.createContext({ MF, Zotero, console, setTimeout, clearTimeout, URL, URLSearchParams, AbortController, AbortSignal });
    for (const name of ["core", "text", "language", "fields", "evidence", "ocr", "pdf", "source", "lookup", "llm", "health", "engine"]) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, "../src", name + ".js"), "utf8"), scope, { filename: name + ".js" });
    }
    const values = { provider: "openrouter", "model.openrouter": "test/model", promptStyle: "auto", lookups: true, denyDataCollection: true, images: "scans", customURL: "http://localhost:1/v1", ...prefs };
    MF.Prefs.get = k => values[k];
    MF.Prefs.hasKey = () => true;
    MF.Prefs.getKey = async () => "k";
    class Item {
        constructor(type, fields = {}, creators = []) { this.itemTypeID = id(TYPES, type); this.f = fields; this.c = creators; }
        isAttachment() { return false; }
        isRegularItem() { return true; }
        getAttachments() { return []; }
        getField(f) { return this.f[f] || ""; }
        getCreators() { return this.c; }
        getUsedFields() { return Object.keys(this.f).filter(f => this.f[f]); }
    }
    return { MF, Zotero, Item };
}

// Pages from lines of text. A line may be [text, height].
function doc(MF, ...pages) {
    return MF.Evidence.index({ pageCount: pages.length, links: [], embedded: {}, pages: pages.map((lines, n) => ({
        number: n + 1, width: 600, height: 800,
        items: lines.map((l, i) => { const [str, h] = Array.isArray(l) ? l : [l, 10]; return { str, x: 50, y: 40 + i * 20, w: 400, h, eol: true }; }),
    })) });
}
// Objects made inside the vm have other prototypes; compare as plain data
const plain = x => JSON.parse(JSON.stringify(x));
module.exports = { load, doc, plain };
