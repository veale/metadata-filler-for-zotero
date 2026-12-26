"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { load, plain } = require("./harness");
const T = load().MF.Text;

test("dates keep only the precision they have", () => {
    for (const [from, to] of [["12 March 2021", "2021-03-12"], ["March 3rd, 2019", "2019-03-03"], ["June 2017", "2017-06"],
        ["2020-02-30", "2020"], ["03/04/2021", "2021"], ["25/12/2020", "2020-12-25"], ["© 2016 The Authors", "2016"], ["no date", null],
        ["5. maj 2020", "2020-05-05"], ["1er août 2019", "2019-08-01"], ["12 de marzo de 2021", "2021-03-12"], ["Oktober 2018", "2018-10"], ["04.03.2021", "2021-03-04"], ["market 2021", "2021"]]) {
        assert.equal(T.parseDate(from), to, from);
    }
});

test("DOIs lose trailing punctuation but keep their own brackets", () => {
    assert.equal(T.cleanDOI("https://doi.org/10.1371/journal.pone.0185809."), "10.1371/journal.pone.0185809");
    assert.equal(T.cleanDOI("(10.1016/S0140-6736(20)30183-5)"), "10.1016/S0140-6736(20)30183-5");
    assert.equal(T.cleanDOI("version 10.2"), null);
});

test("check digits guard ISBN and ISSN", () => {
    assert.deepEqual(plain(T.findISBNs("ISBN 978-0-306-40615-7 and 978-0-306-40615-8")), ["9780306406157"]);
    assert.deepEqual(plain(T.findISBNs("phone 0306406152")), []);
    assert.equal(T.findISSN("ISSN 0378-5955"), "0378-5955");
    assert.equal(T.findISSN("ISSN 0378-5954"), null);
});

test("junk titles are caught and real ones left alone", () => {
    for (const t of ["Microsoft Word - draft_v3.docx", "paper.pdf", "Untitled", "smith_2019_final", "10.1000/182", "https://example.org/x"]) assert.ok(T.junkTitle(t), t);
    for (const t of ["Attention Is All You Need", "Nudge", "1984", "COVID-19", "Privacy-preserving machine learning", "GDPR"]) assert.equal(T.junkTitle(t), null, t);
});

test("titles match on substance, not on a shared opening", () => {
    assert.ok(T.titlesAgree("The Spread of True and False News Online", "The spread of true and false news online"));
    assert.ok(T.titlesAgree("Demystifying the Draft EU AI Act", "Demystifying the Draft EU AI Act: Analysing the good"));
    assert.ok(!T.titlesAgree("A survey of methods for explaining black box models", "A survey of methods for explaining neural vision"));
});
