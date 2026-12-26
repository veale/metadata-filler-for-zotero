"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { load, doc, plain } = require("./harness");
const { MF } = load();
const S = MF.Source;

test("identifiers are read out of download addresses", () => {
    for (const [url, doi] of [
        ["https://www.tandfonline.com/doi/pdf/10.1080/1369118X.2016.1234?download=true", "10.1080/1369118X.2016.1234"],
        ["https://journals.plos.org/plosone/article/file?id=10.1371/journal.pone.0185809&type=printable", "10.1371/journal.pone.0185809"],
        ["https://link.springer.com/content/pdf/10.1007%2Fs11023-018-9482-5.pdf", "10.1007/s11023-018-9482-5"],
        ["https://www.biorxiv.org/content/10.1101/2020.01.01.123456v1.full.pdf", "10.1101/2020.01.01.123456"],
        ["https://www.nature.com/articles/s41586-020-2649-2.pdf", "10.1038/s41586-020-2649-2"],
        ["https://www.frontiersin.org/articles/10.3389/fpsyg.2015.00141/pdf", "10.3389/fpsyg.2015.00141"],
        ["https://example.org/report.pdf", null]]) assert.equal(S.identifiers(url).DOI, doi, url);
    assert.equal(S.identifiers("https://arxiv.org/pdf/1706.03762v5.pdf").arXiv, "1706.03762");
});

test("private, temporary and proxied addresses are never kept", () => {
    for (const url of ["http://localhost:8080/a.pdf", "http://192.168.1.4/a.pdf", "https://mail.google.com/mail/u/0/x", "https://bucket.s3.amazonaws.com/a.pdf?X-Amz-Signature=abc",
        "https://www-jstor-org.libproxy.example.ac.uk/stable/1", "https://example.org/a;jsessionid=9F", "https://me:pw@example.org/a.pdf", "https://example.org/", "file:///Users/me/a.pdf",
        "https://example.org/a.pdf?access_token=1", "https://www.google.com/url?q=x"]) assert.equal(S.clean(url), null, url);
    assert.equal(S.clean("https://www.gov.uk/guidance/a.pdf?utm_source=x#page=2"), "https://www.gov.uk/guidance/a.pdf");
    assert.equal(S.clean("https://example.org/file?id=7"), "https://example.org/file?id=7");
});

test("macOS download records are decoded", () => {
    const hex = process.platform === "darwin" && require("node:child_process").execFileSync("plutil", ["-convert", "binary1", "-o", "-", "-"],
        { input: '<?xml version="1.0"?><plist version="1.0"><array><string>https://example.org/a-long-enough-address.pdf</string><string>https://é.org</string><string>short</string></array></plist>' });
    if (hex) assert.deepEqual(plain(S.plistStrings(new Uint8Array(hex))).sort(), ["https://example.org/a-long-enough-address.pdf", "https://é.org", "short"].sort());
    assert.deepEqual(plain(S.plistStrings(new Uint8Array([1, 2, 3]))), []);
});

test("licence and other addresses in a PDF aren't taken for its source", () => {
    const meta = new Map([["prism:url", "https://example.org/x"], ["cc:license", "https://creativecommons.org/by/4.0"]]);
    assert.deepEqual(plain(S.embedded({ Custom: { License: "http://lic", arXivID: "1706.03762", DOI: "10.1000/abc123" } }, meta)), ["https://example.org/x", "arXiv:1706.03762", "10.1000/abc123"]);
});

test("a new item gets the file's address, unless its DOI led to another work", () => {
    const run = (sources, bad = []) => {
        const r = { proposals: [], sources, mismatched: new Set(bad), doc: doc(MF, ["x"]), record: null };
        MF.Engine._fromSource(r, f => f);
        return r.proposals.map(p => [p.field, p.value, p.status, p.ticked]);
    };
    assert.deepEqual(plain(run([{ url: "http://localhost/a.pdf" }, { url: "https://example.org/a.pdf", via: "x" }])), [["url", "https://example.org/a.pdf", "file", true]]);
    assert.deepEqual(plain(run([{ url: "https://doi.org/10.1000/abc123" }], ["10.1000/abc123"])), []);
});

test("the Mac's download record survives an import, and the wrapper comes off cleanly", async () => {
    const { MF, Zotero } = load();
    const attrs = { "/in.pdf": new Uint8Array([7]) };
    const original = async ({ file }) => { if (file === "/bad.pdf") throw new Error("no"); return { getFilePathAsync: async () => "/stored" + file }; };
    Zotero.Attachments = { importFromFile: original };
    Zotero.File = { pathToFile: path => ({ path }) };
    MF.Source.keepRecords.constructor("io", "this.IOUtils = io").call(null, {
        getMacXAttr: async (p) => { if (!attrs[p]) throw new Error("none"); return attrs[p]; },
        setMacXAttr: async (p, k, v) => { attrs[p] = v; },
    });
    MF.Source.keepRecords();
    await Zotero.Attachments.importFromFile({ file: "/in.pdf" });
    await Zotero.Attachments.importFromFile({ file: "/plain.pdf" });
    await assert.rejects(Zotero.Attachments.importFromFile({ file: "/bad.pdf" }), /no/);
    assert.deepEqual(Object.keys(attrs), ["/in.pdf", "/stored/in.pdf"]);
    MF.Source.stopKeepingRecords();
    assert.equal(Zotero.Attachments.importFromFile, original);
});

test("the page behind a PDF link is worked out for common sites", () => {
    for (const [pdf, page] of [
        ["https://policyreview.info/index.php/pr/article/download/123/456", "https://policyreview.info/index.php/pr/article/view/123"],
        ["https://repo.example.edu/bitstream/handle/1721.1/1234/thesis.pdf?sequence=1", "https://repo.example.edu/handle/1721.1/1234"],
        ["https://discovery.ucl.ac.uk/id/eprint/10040080/1/Paper.pdf", "https://discovery.ucl.ac.uk/id/eprint/10040080/"],
        ["https://hal.science/hal-01234567v2/document", "https://hal.science/hal-01234567v2"],
        ["https://openreview.net/pdf?id=abc", "https://openreview.net/forum?id=abc"],
        ["https://aclanthology.org/2020.acl-main.463.pdf", "https://aclanthology.org/2020.acl-main.463/"],
        ["https://proceedings.mlr.press/v119/chen20j/chen20j.pdf", "https://proceedings.mlr.press/v119/chen20j.html"],
        ["https://proceedings.neurips.cc/paper_files/paper/2017/file/3f5ee243547dee91fbd053c1c4a845aa-Paper.pdf", "https://proceedings.neurips.cc/paper_files/paper/2017/hash/3f5ee243547dee91fbd053c1c4a845aa-Abstract.html"],
        ["https://example.org/report.pdf", null]]) assert.equal(S.page(pdf), page, pdf);
    assert.equal(S.identifiers("https://papers.ssrn.com/sol3/Delivery.cfm/SSRN_ID2972855_code123.pdf?abstractid=2972855&mirid=1").DOI, "10.2139/ssrn.2972855");
});
