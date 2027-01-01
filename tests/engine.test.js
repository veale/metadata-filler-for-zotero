"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { load, doc, plain } = require("./harness");

const record = { itemType: "journalArticle", title: "Counting Insects in Protected Areas", date: "2017-10-18", creators: [{ firstName: "Caspar", lastName: "Hallmann", creatorType: "author" }] };
const confirm = (MF, d, extra = {}) => MF.Engine._confirm(record, { doc: d, titleNow: "", creatorsNow: [], ...extra }, { printed: true });

test("a record is accepted when its title and author are on the front pages", () => {
    const { MF } = load();
    assert.equal(confirm(MF, doc(MF, [["Counting Insects in Protected Areas", 20], "Caspar Hallmann", "Body text of some length here to read"])), "this PDF");
});

test("a DOI from a cited work is not mistaken for this document's", () => {
    const { MF } = load();
    const body = Array(8).fill("Ordinary body text about something else entirely");
    assert.equal(confirm(MF, doc(MF, [["Another Paper Altogether", 20], ...body, ["1. Hallmann, Counting Insects in Protected Areas", 7]])), null);
    assert.equal(confirm(MF, doc(MF, body)), null);
});

test("a record that contradicts the item's title is refused", () => {
    const { MF } = load();
    assert.equal(confirm(MF, null, { titleNow: "Something quite different about law", creatorsNow: [{ lastName: "Hallmann" }] }), null);
});

function propose(MF, p) { const r = { proposals: [] }; MF.Engine._propose(r, p); return r.proposals[0]; }

test("only safe changes are ticked in advance", () => {
    const { MF } = load();
    const base = { field: "title", now: "", value: "New" };
    assert.equal(propose(MF, { ...base, status: "found" }).ticked, true);
    assert.equal(propose(MF, { ...base, status: "check" }).ticked, false);
    assert.equal(propose(MF, { ...base, now: "Fine as it is", status: "verified" }).ticked, false, "never overwrites a good value unasked");
    assert.equal(propose(MF, { ...base, now: "x.pdf", status: "verified", replace: true }).ticked, true);
    assert.equal(propose(MF, { ...base, field: "itemType", now: "webpage", value: "report", status: "verified", replace: true }).ticked, false);
});

test("no proposal when nothing would really change", () => {
    const { MF } = load();
    assert.equal(propose(MF, { field: "title", now: "Counting insects", value: "Counting Insects", status: "verified" }), undefined);
    assert.equal(propose(MF, { field: "date", now: "2017-10-18", value: "2017", status: "verified" }), undefined);
});

test("a lying model: inventions are rejected and stray identifiers ignored", async () => {
    const { MF, Item } = load({ lookups: false });
    MF.LLM.ask = async () => ({ simple: false, cost: 0, data: { title: "Counting Insects", authors: [{ firstName: "Jane", lastName: "Doe" }], institution: "Made Up Institute", date: "2017", url: "https://fake.example", DOI: "10.1/fake" } });
    const pages = doc(MF, ["Counting Insects", "2017"]), item = new Item("report");
    const result = { item, proposals: [], rejected: [], notes: [], newType: null, doc: pages, ctx: { item, original: "report", current: () => "", creatorsNow: [], flagged: new Set() } };
    await MF.Engine._fromModel(result, { fields: MF.Fields.TYPES.report.ask }, { doc: pages, type: "report", isPDF: false,
        current: () => "", creatorsNow: [], flagged: new Set(), onStage() {} });
    assert.deepEqual(result.proposals.map(p => p.field).sort(), ["date", "title"]);
    assert.deepEqual(Array.from(result.rejected, r => r.field).sort(), ["creators", "institution"]);
});

test("health: bad titles are major, minor gaps are not, and complete items pass", () => {
    const { MF, Item } = load();
    const full = { title: "A proper title", date: "2020", publicationTitle: "Journal", volume: "1", pages: "1-2", DOI: "10.1000/abc123" };
    const me = [{ firstName: "Ann", lastName: "Lee", fieldMode: 0 }];
    const weight = i => Math.max(0, ...MF.Health.inspect(i).map(x => x.weight));
    assert.equal(weight(new Item("journalArticle", full, me)), 0);
    assert.ok(weight(new Item("journalArticle", { ...full, title: "draft_v2.docx" }, me)) >= MF.Health.MAJOR);
    assert.ok(weight(new Item("journalArticle", { ...full, volume: "" }, me)) < MF.Health.MAJOR);
});

test("tidying uses only the item's own data", () => {
    const { MF, Item } = load();
    const r = MF.Engine.tidy(new Item("journalArticle", { title: "Cats &amp; dogs  together", url: "https://doi.org/10.1000%2Fabc123" }));
    assert.deepEqual(Object.fromEntries(r.proposals.map(p => [p.field, p.value])), { title: "Cats & dogs together", DOI: "10.1000/abc123" });
    assert.equal(MF.Health.tidyFixes(new Item("journalArticle", { title: "Datenschutz in NRW e.V." })).length, 0);
});

test("an article's handling editor is left out", () => {
    const { MF } = load();
    const result = { proposals: [] };
    const json = { ...record, creators: [...record.creators, { firstName: "Eric", lastName: "Lamb", creatorType: "editor" }] };
    MF.Engine._fromRecord(result, { json }, { type: "journalArticle", isPDF: false, current: () => "", creatorsNow: [], flagged: new Set() });
    assert.equal(result.proposals.find(p => p.field === "creators").value.length, 1);
});

// Run the model stage on an existing item
async function recheck(MF, Item, { type, fields, creators, pages, answer, simple = false }) {
    MF.LLM.ask = async (q) => { recheck.asked = q; return { simple, cost: 0, data: answer }; };
    Object.defineProperty(MF.LLM, "simple", { value: simple, configurable: true });
    const item = new Item(type, fields, creators), d = doc(MF, ...pages);
    const current = f => fields[f] || "", creatorsNow = creators;
    const result = { item, proposals: [], rejected: [], notes: [], newType: null, doc: d };
    result.ctx = { item, isPDF: false, original: type, current, creatorsNow, flagged: new Set() };
    result.suspect = MF.Engine._suspect(d, { titleNow: fields.title, creatorsNow, dateNow: fields.date });
    const ctx = { ...result.ctx, doc: d, type, onStage() {} };
    const target = await MF.Engine._fromModel(result, MF.Engine._needs(result, ctx), ctx);
    MF.Engine._finish(result, target);
    return result;
}
const filler = Array(12).fill("Ordinary body text that fills out the front page of this document");
const row = (r, f) => r.proposals.find(p => p.field === f);
const good = { title: "Counting Insects in Danish Fields", date: "2017", publicationTitle: "Journal" };
const page = [["Counting Insects in Danish Fields", "Caspar Hallmann and Martin Sorg", "Journal 2017", ...filler]];
const real = [{ firstName: "Caspar", lastName: "Hallmann" }, { firstName: "Martin", lastName: "Sorg" }];

test("an author who isn't in the PDF is replaced; one who is, is only questioned", async () => {
    const { MF, Item } = load();
    const run = (creators, simple) => recheck(MF, Item, { type: "journalArticle", fields: good, creators, pages: page, answer: { authors: real, title: good.title }, simple });
    assert.equal(row(await run([{ firstName: "Web", lastName: "Editor", creatorTypeID: 1 }]), "creators").ticked, true, "not printed at all");
    assert.equal(row(await run([{ firstName: "Web", lastName: "Editor", creatorTypeID: 1 }], true), "creators").ticked, false, "small models only suggest");
    assert.equal(row(await run([{ firstName: "Caspar", lastName: "Hallmann", creatorTypeID: 1 }]), "creators").ticked, true, "co-author missing");
    assert.equal(row(await run([{ firstName: "Hallmann", lastName: "Caspar", creatorTypeID: 1 }, { firstName: "Sorg", lastName: "Martin", creatorTypeID: 1 }]), "creators").ticked, true, "names the wrong way round");
    assert.equal(row(await run([{ firstName: "Caspar", lastName: "Hallmann", creatorTypeID: 1 }, { firstName: "A", lastName: "Third", creatorTypeID: 1 }]), "creators").ticked, false, "partly right");
    assert.equal(row(await run([{ firstName: "C.", lastName: "Hallmann", creatorTypeID: 1 }, { firstName: "Martin", lastName: "Sorg", creatorTypeID: 1 }]), "creators"), undefined, "already right");
});

test("with the wrong PDF attached, nothing is ticked over existing details", async () => {
    const { MF, Item } = load();
    const r = await recheck(MF, Item, { type: "journalArticle", fields: { ...good, title: "A Treatise on Maritime Law" }, creators: [{ firstName: "Ann", lastName: "Other", creatorTypeID: 1 }], pages: page, answer: { authors: real, title: good.title, date: "2017", volume: "17", language: "en" } });
    assert.ok(r.suspect.mismatch);
    assert.deepEqual(r.proposals.filter(p => p.ticked).map(p => p.field), []);
    assert.equal(row(r, "title").ticked, false);
});

test("a capable model may change the type, ticked only if nothing is lost", async () => {
    const { MF, Item } = load();
    const run = (fields, type, simple, itemType = "report") => recheck(MF, Item, { type, fields, creators: [], pages: page, answer: { itemType }, simple });
    assert.deepEqual([row(await run({ title: good.title }, "webpage"), "itemType").value, recheck.asked.typeNow], ["report", "webpage"]);
    assert.equal(row(await run({ title: good.title }, "webpage"), "itemType").ticked, true);
    const lossy = row(await run({ ...good, volume: "3" }, "journalArticle"), "itemType");
    assert.equal(lossy.ticked, false);
    assert.match(lossy.note, /lose .*volume/);
    assert.equal(row(await run({ title: good.title }, "webpage", true), "itemType"), undefined, "not for small models");
    assert.equal(recheck.asked.types, undefined);
    assert.equal(row(await run({ title: good.title }, "webpage", false, "document"), "itemType"), undefined, "unsure isn't a reason");
});

test("main fields with no suggestion can be typed in, for the type chosen", async () => {
    const { MF, Item } = load();
    const r = await recheck(MF, Item, { type: "webpage", fields: { title: good.title }, creators: [], pages: page, answer: { itemType: "report" } });
    assert.ok(r.manual.find(m => m.field === "institution" && m.fills));
    assert.ok(r.manual.find(m => m.field === "title" && !m.fills));
    MF.Engine._propose(r, { field: "language", now: "", value: "da", status: "tidy" });
    MF.Engine.retype(r, null);
    assert.equal(row(r, "language").ticked, true, "suggestions that don't depend on the type stay ticked");
    assert.ok(!r.manual.some(m => m.field === "institution"));
});

test("typed creators are understood, and untouched lines keep their split", () => {
    const { MF } = load();
    const before = [{ firstName: "Ursula K.", lastName: "Le Guin", creatorType: "author" }, { firstName: "", lastName: "Big Office", fieldMode: 1, creatorType: "author" }];
    const lines = MF.Engine.creatorLines(before);
    const out = MF.Engine.parseCreators([...lines, "Jan van der Berg", "Ministry of Justice", "Hansen, Mette (editor)", "Aristotle"].join("\n"), "report", before);
    assert.deepEqual(Array.from(out, c => [c.firstName, c.lastName, c.creatorType, c.fieldMode || 0].join("|")), ["Ursula K.|Le Guin|author|0", "|Big Office|author|1", "Jan|van der Berg|author|0",
        "|Ministry of Justice|author|1", "Mette|Hansen|editor|0", "|Aristotle|author|1"]);
});

test("titles get the chosen case and keep or gain a translation", () => {
    const { MF, Item } = load({ titleCase: "title" });
    const run = (now, style, proposed) => {
        const r = { item: new Item("report"), proposals: [], titleStyle: style, ctx: { current: f => f === "title" ? now : "" } };
        if (proposed) MF.Engine._propose(r, { field: "title", now, value: proposed, status: "verified", replace: true });
        MF.Engine._styleTitle(r, "report");
        return r.proposals[0]?.value;
    };
    assert.equal(run("Counting insects", { english: true }), "Counting Insects");
    assert.equal(run("Counting Insects", { english: true }), undefined);
    assert.equal(run("THE SHAPE OF A RIVER", { english: true }), "The Shape of a River");
    assert.equal(run("Data i kommunerne", { english: false, translation: "Data in the municipalities", by: "m" }), "Data i kommunerne [Data in the Municipalities]");
    assert.equal(run("Data i kommunerne [Data in the Municipalities]", { english: false, translation: "Data in the Municipalities" }), undefined);
    assert.equal(run("Data i kommunerne [Data in the Municipalities]", { english: false, translation: "Data in the Municipalities" }, "Data i kommunerne"), undefined, "a record doesn't strip the translation");
});

test("an answer repeated in the wrong field is ignored, and a fuller date accepted", async () => {
    const { MF, Item } = load();
    const pages = [[...page[0], "Caspar Hallmann og Martin Sorg", "May 2017"]];
    const r = await recheck(MF, Item, { type: "report", fields: { title: good.title, date: "2017" }, creators: [], pages, answer: { authors: real, title: good.title, institution: "Caspar Hallmann og Martin Sorg", date: "May 2017" } });
    assert.equal(row(r, "institution"), undefined);
    assert.deepEqual([row(r, "date").value, row(r, "date").ticked], ["2017-05", true]);
});

test("comma-containing organisations, mononyms, roles and compound surnames round-trip", () => {
    const { MF } = load();
    const creators = [
        { firstName: "", lastName: "Smith, Jones & Co.; Research Group", fieldMode: 1, creatorType: "author" },
        { firstName: "", lastName: "Cher", creatorType: "author" },
        { firstName: "Gabriel", lastName: "García Márquez", creatorType: "author" },
        { firstName: "Martin Luther", lastName: "King, Jr.", creatorType: "editor" },
    ];
    const lines = MF.Engine.creatorLines(creators);
    assert.deepEqual(plain(MF.Engine.parseCreators(lines.join("\n"), "report")), creators);
    assert.deepEqual(plain(MF.Engine.parseCreators(lines.join("\n"), "report", creators)), creators);
    const changed = creators.map((c, i) => i === 2 ? { ...c, firstName: "Guillermo" } : c);
    assert.equal(MF.Engine._same("creators", creators, changed), false);
    assert.equal(MF.Engine._same("creators", creators, creators.map((c, i) => i === 1 ? { ...c, fieldMode: 1 } : c)), false);
});

test("fresh OCR skips the PDF text layer for every selected page", async () => {
    const { MF } = load();
    const rendered = [];
    const pdf = {
        numPages: 8,
        getMetadata: async () => ({}),
        getPage: async () => ({
            getViewport: () => ({ width: 100, height: 200 }),
            getTextContent: () => assert.fail("Fresh OCR must skip the existing text layer"),
            getAnnotations: async () => [],
        }),
    };
    MF.Pdf.render = async (win, pdf, page) => { rendered.push(page); return page; };
    MF.Pdf.toBytes = async page => page;
    MF.OCR.status = async () => ({ name: "Tesseract" });
    MF.OCR.read = async (backend, page) => [{ text: "Fresh text on page " + page, x: 0.1, y: 0.1, w: 0.8, h: 0.1, confidence: 1 }];
    const result = await MF.Pdf.read(null, pdf, null, { pageCount: 5, reOCR: true });
    assert.deepEqual(rendered, [1, 2, 3, 4, 5]);
    assert.equal(result.pages[4].textSource, "OCR (Tesseract)");
    assert.equal(result.ocrName, "Tesseract");
    assert.match(result.pages[4].text, /Fresh text on page 5/);
    assert.equal(result.ocr, true);
});

test("an item retry re-reads the selected pages and uses the override for new proposals", async () => {
    const { MF, Item } = load({ lookups: false, translateTitles: false, titleCase: "title" });
    const item = new Item("report");
    const pages = doc(MF, ["THE SHAPE OF A RIVER", "2023"]);
    pages.pages[0].textSource = "On-device OCR";
    let closed = false;
    MF.Health.pdf = () => ({ getField: () => "", getFilePathAsync: async () => null });
    MF.Pdf.open = async () => ({ loadingTask: { destroy: () => { closed = true; } } });
    MF.Pdf.read = async (win, pdf, signal, options) => {
        assert.equal(options.pageCount, 4);
        assert.equal(options.reOCR, true);
        return pages;
    };
    MF.Apple = { supported: true };
    MF.Http.json = async (url, { body }) => {
        assert.equal(body.model, "alternate");
        assert.match(body.messages[1].content, /Look at the title above the date/);
        return { choices: [{ message: { content: '{"title":"THE SHAPE OF A RIVER","date":"2023"}' } }] };
    };
    const turns = [];
    const result = await MF.Engine.analyse(item, {
        retry: { pageCount: 4, reOCR: true, images: true, guidance: "Look at the title above the date",
            selection: { provider: "custom", model: "alternate" } },
        onExchange: turn => turns.push(turn),
    });
    assert.equal(row(result, "title").value, "The Shape of a River");
    assert.equal(result.usedModel, "alternate");
    assert.equal(turns[0].images.length, 0);
    assert.equal(turns[0].pages[0].source, "On-device OCR");
    assert.equal(closed, true);
});

test("Tesseract word output groups by line and supplies page-relative evidence boxes", () => {
    const { MF } = load();
    const tsv = [
        "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
        "5\t1\t1\t1\t1\t1\t10\t20\t12\t8\t94.1\tFrench",
        "5\t1\t1\t1\t1\t2\t26\t19\t18\t10\t91.2\ttitle",
        "5\t1\t1\t1\t2\t1\t10\t40\t10\t8\t14.0\t!!!",
        "5\t1\t1\t1\t2\t2\t24\t42\t14\t8\t90.0\t2024",
    ].join("\n");
    const lines = MF.OCR._lines(tsv, 100, 200);
    assert.deepEqual(plain(lines), [
        { text: "French title", confidence: 1, x: 0.1, y: 0.095, w: 0.34, h: 0.05 },
        { text: "2024", confidence: 1, x: 0.24, y: 0.21, w: 0.14, h: 0.04 },
    ]);
});
