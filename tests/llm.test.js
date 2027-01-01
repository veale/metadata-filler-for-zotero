"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { load, doc } = require("./harness");

const row = (id, price, extra = {}) => ({ id, name: id, supported_parameters: ["structured_outputs"], architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    pricing: { prompt: String(price), completion: String(price * 4) }, benchmarks: { artificial_analysis: { intelligence_index: 30 } }, ...extra });

test("no question or form ever asks for an identifier or address", () => {
    const { MF } = load();
    const asked = new Set([...Object.values(MF.Fields.TYPES).flatMap(t => t.ask), ...MF.Fields.SIMPLE_GROUPS.flat()]);
    for (const f of ["url", "DOI", "ISBN", "ISSN", "archiveID"]) assert.ok(!asked.has(f), f);
    for (const f of asked) assert.ok(MF.Fields.ASK[f], "no description for " + f);
});

test("web addresses in the PDF are hidden from the model", () => {
    const { MF } = load();
    assert.ok(!MF.LLM.documentText(doc(MF, ["See https://example.org/paper for more"]), 9999).includes("example.org"));
});

test("model ranking drops unusable models and prefers strong cheap ones", () => {
    const { MF } = load();
    const out = MF.LLM.rankModels([row("a/free:free", 0), row("b/noschema", 1e-8, { supported_parameters: [] }), row("c/pricey", 1e-5),
        row("d/weak", 1e-8, { benchmarks: { artificial_analysis: { intelligence_index: 5 } } }), row("e/good", 1e-7)]);
    assert.deepEqual(Array.from(out, m => m.id), ["e/good", "d/weak", "c/pricey"]);
    assert.equal(out[0].pick, 1);
    assert.equal(out[2].pick, undefined);
});

test("answers are parsed through code fences and thinking", () => {
    const { MF } = load();
    assert.equal(MF.LLM._parse("<think>{no}</think>```json\n{\"title\":\"X\"}\n```").title, "X");
    assert.throws(() => MF.LLM._parse("Sorry"), /expected form/);
});

test("a server that refuses the schema gets a plain request instead", async () => {
    const { MF } = load({ provider: "custom", "model.custom": "m" });
    const seen = [], exchanges = [];
    MF.Http.json = async (url, { body }) => {
        seen.push(JSON.parse(JSON.stringify(body)));
        if (body.response_format) throw Object.assign(new Error("response_format unsupported"), { status: 400 });
        return { choices: [{ message: { content: '{"title":"T","url":"https://made.up"}' } }] };
    };
    const { data } = await MF.LLM.ask({ doc: doc(MF, ["T"]), fields: ["title"], onExchange: turn => exchanges.push(turn) });
    assert.equal(seen.length, 2);
    assert.deepEqual(exchanges.map(turn => JSON.parse(JSON.stringify(turn.request))), seen);
    assert.match(exchanges[0].error, /response_format/);
    assert.equal(exchanges[1].response.content, '{"title":"T","url":"https://made.up"}');
    assert.deepEqual(Object.keys(data), ["title"], "answers nobody asked for are dropped");
});

test("small models are asked in small groups", async () => {
    const { MF } = load({ provider: "custom", "model.custom": "m" });
    const asked = [];
    MF.Http.json = async (url, { body }) => { asked.push(body.response_format.json_schema.schema.required.length); return { choices: [{ message: { content: "{}" } }] }; };
    await MF.LLM.ask({ doc: doc(MF, ["T"]), fields: MF.Fields.TYPES.journalArticle.ask });
    assert.deepEqual(asked, [3, 4]);
});

test("small models are recognised by size and asked simply", () => {
    for (const [m, small] of [["meta-llama/llama-3.1-8b-instruct", true], ["google/gemma-3-12b-it", true], ["meta-llama/llama-3.3-70b-instruct", false], ["deepseek/deepseek-v4-flash", false], ["google/gemma-4-26b-a4b-it", false]]) {
        assert.equal(load({ "model.openrouter": m }).MF.LLM.simple, small, m);
    }
});

test("translations are cleaned up, and useless ones dropped", async () => {
    const { MF } = load();
    const run = async (t) => { MF.LLM._send = async () => ({ data: { translation: t } }); return (await MF.LLM.translateTitle("Data i kommunerne")).translation; };
    assert.equal(await run('"Data in the Municipalities"'), "Data in the Municipalities");
    for (const t of ["", "Data i kommunerne", "See https://x.y", "x".repeat(200)]) assert.equal(await run(t), "", t);
});

test("a guided retry sends the selected model, page inputs and guidance without changing preferences", async () => {
    const { MF } = load({ provider: "openai", "model.openai": "default" });
    const pages = doc(MF, ["A".repeat(19000)], ["A second page"], ["A third page"]);
    pages.pages[1].textSource = "On-device OCR";
    const turns = [];
    MF.Http.json = async (url, { body }) => {
        assert.equal(url, "http://localhost:1/v1/chat/completions");
        assert.equal(body.model, "alternate");
        return { choices: [{ message: { content: '{"title":"A second page"}' } }] };
    };
    const result = await MF.LLM.ask({ doc: pages, fields: ["title"], selection: { provider: "custom", model: "alternate" },
        guidance: "Check the running title on page two.", earlier: { title: "A third page" },
        images: ["aW1hZ2U="], imagePages: [2], spread: true, onExchange: turn => turns.push(turn) });
    const [turn] = turns;
    assert.equal(result.data.title, "A second page");
    assert.equal(MF.LLM.model(), "default");
    assert.equal(turn.images[0].number, 2);
    assert.deepEqual(Array.from(turn.pages, page => page.number), [1, 2, 3]);
    assert.equal(turn.pages[0].clipped, true);
    assert.equal(turn.pages[1].source, "On-device OCR");
    assert.match(turn.request.messages[0].content, /Never return a title in all capitals/);
    assert.match(turn.request.messages[1].content[0].text, /Check the running title on page two/);
    assert.match(turn.request.messages[1].content[0].text, /"title":"A third page"/);
    assert.equal(turn.request.messages[1].content[1].image_url.url, "data:image/jpeg;base64,aW1hZ2U=");
});

test("the Apple transcript uses the helper's actual prompt and per-page text lengths", async () => {
    const { MF } = load();
    MF.Apple = {
        async extract(request) {
            assert.equal(request.pageSections[1].text, "Second");
            return { data: { title: "Second" }, schema: { encoded: true },
                attempts: [{ prompt: "<document>First then Second</document>", pageLengths: [5, 6], response: '{"title":"Second"}' }] };
        },
    };
    let turn;
    await MF.LLM.ask({ doc: doc(MF, ["First draft"], ["Second"]), fields: ["title"],
        selection: { provider: "apple", model: "on-device" }, spread: true, onExchange: value => { turn = value; } });
    assert.equal(turn.request.prompt, "<document>First then Second</document>");
    assert.equal(turn.pages[0].characters, 5);
    assert.equal(turn.pages[0].clipped, true);
    assert.equal(turn.response, '{"title":"Second"}');
});
