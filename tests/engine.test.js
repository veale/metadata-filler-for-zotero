"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { load, doc } = require("./harness");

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
    const result = { item: new Item("report"), proposals: [], rejected: [], notes: [], newType: null };
    await MF.Engine._fromModel(result, { fields: MF.Fields.TYPES.report.ask }, { doc: doc(MF, ["Counting Insects", "2017"]), type: "report", isPDF: false,
        current: () => "", creatorsNow: [], flagged: new Set(), onStage() {} });
    assert.deepEqual(result.proposals.map(p => p.field).sort(), ["date", "title"]);
    assert.deepEqual(result.rejected.map(r => r.field).sort(), ["creators", "institution"]);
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
