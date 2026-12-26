"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { load, doc, plain } = require("./harness");
const { MF } = load();
const E = MF.Evidence;
const paper = doc(MF, [["Counting Insects in Protected", 22], ["Areas: A Long Study", 22], "Caspar A. Hallmann, Martin Sorg", "PLOS ONE 12(10): 101–120", "Received: 4 May 2016", "Published: October 18, 2017", "Radboud University"], ["Accessed 3 May 2024"]);
const judge = (f, v, o) => E.judge(paper, f, v, o);

test("a title is found across line breaks, with its place on the page", () => {
    const j = judge("title", "Counting insects in protected areas: a long study");
    assert.equal(j.status, "found");
    assert.equal(j.where.page, 1);
    assert.equal(j.where.rects.length, 2);
});

test("invented values are refused", () => {
    assert.equal(judge("title", "Insect declines explained").status, "unsupported");
    assert.equal(judge("publisher", "Elsevier").status, "unsupported");
    assert.equal(judge("pages", "1-141").status, "unsupported");
    assert.equal(judge("volume", "99").status, "unsupported");
    assert.equal(judge("date", "2015").status, "unsupported");
    assert.equal(judge("reportNumber", "Radboud University").status, "unsupported");
    assert.equal(judge("authors", [{ firstName: "Jane", lastName: "Doe" }]).status, "unsupported");
});

test("printed values are accepted only when labelled as that field", () => {
    assert.deepEqual([judge("volume", "Vol. 12").status, judge("volume", "12").value], ["found", "12"]);
    assert.equal(judge("issue", "10").status, "found");
    assert.equal(judge("issue", "18").status, "check");
    assert.deepEqual([judge("pages", "101-120").status, judge("pages", "pp. 101–120").value], ["found", "101-120"]);
});

test("dates lose precision the page doesn't support, and access dates are flagged", () => {
    assert.deepEqual([judge("date", "2017-10-18").status, judge("date", "2017-10-18").value], ["found", "2017-10-18"]);
    assert.equal(judge("date", "2017-03-02").value, "2017");
    assert.equal(judge("date", "3 May 2024").status, "check");
    assert.equal(judge("date", "4 May 2016").status, "check");
});

test("an invented co-author is dropped and the rest needs checking", () => {
    const j = judge("authors", [{ firstName: "Caspar A.", lastName: "Hallmann" }, { firstName: "Jane", lastName: "Doe" }]);
    assert.equal(j.status, "check");
    assert.deepEqual(plain(j.value), [{ firstName: "Caspar A.", lastName: "Hallmann" }]);
    assert.match(j.note, /Jane Doe/);
});

test("small models never get organisations accepted outright", () => {
    assert.equal(judge("university", "Radboud University").status, "found");
    assert.equal(judge("university", "Radboud University", { simple: true }).status, "check");
});

test("empty-ish answers count as no answer", () => {
    for (const v of ["", "N/A", "unknown", "Not printed"]) assert.equal(judge("publisher", v), null, v);
});

test("languages are understood however they're written, and never rejected", () => {
    for (const v of ["da", "dan", "Danish", "dansk", "da-DK", "DA", "Danish (Denmark)"]) assert.deepEqual([judge("language", v).status, judge("language", v).value], ["check", "da"], v);
    assert.equal(judge("language", "German").value, "de");
    assert.equal(judge("language", "Middle Elvish").status, "check");
});

test("dates and numbers printed in other languages count", () => {
    const danish = doc(MF, ["Rapport om data i kommunerne", "Udgivet 12. marts 2021", "Årgang 14, nr. 3"]);
    const j = (f, v) => { const r = E.judge(danish, f, v); return [r.status, r.value]; };
    assert.deepEqual(j("date", "12. marts 2021"), ["found", "2021-03-12"]);
    assert.deepEqual(j("date", "2021-03-12"), ["found", "2021-03-12"]);
    assert.deepEqual(j("volume", "14"), ["found", "14"]);
    assert.deepEqual(j("issue", "3"), ["found", "3"]);
});
