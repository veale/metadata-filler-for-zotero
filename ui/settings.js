/* global MF, Zotero, App, h, $ */
"use strict";

var SettingsPanel = {
    async open(first) {
        let dialog = $("settings");
        this.first = first;
        this.provider = MF.LLM.provider || "";
        this.apple = await MF.Apple.probe(true);
        await App.refreshOCR();
        if (!this.provider) this.provider = this.apple.available ? "apple" : "openrouter";
        this.draw();
        if (!dialog.open) dialog.showModal();
    },

    draw() {
        let dialog = $("settings"), P = MF.LLM.PROVIDERS;
        let radio = (id, label, blurb, bad, disabled) => {
            let input = h("input", { type: "radio", name: "provider", id: "p-" + id, checked: this.provider === id, disabled, onchange: () => { this.provider = id; this.draw(); } });
            return h("div.provider", null, input, h("label", { htmlFor: "p-" + id }, h("b", null, label)), h("span", null, blurb), bad && h("span.bad", null, bad));
        };
        let providers = Object.entries(P).filter(([id]) => id !== "apple" || Zotero.isMac)
            .map(([id, p]) => radio(id, p.label, p.blurb, id === "apple" && !this.apple.available && this.apple.reason, id === "apple" && !this.apple.available));
        providers.push(radio("none", "No model", "Only look things up in registries by DOI, ISBN, arXiv ID or title."));
        let intro = this.first && h("p", null, "Most fixes come from registries such as Crossref and need no model. When a PDF isn't in one, a model can read its first pages. Which should it use?");
        dialog.replaceChildren(
            h("header", null, h("h2", null, this.first ? "Choose how to read PDFs" : "Settings")),
            h("div.body", null, intro,
                h("section", null, !this.first && h("h3", null, "Model"), h("div.providers", null, providers), this.providerOptions()),
                !this.first && this.general()),
            h("footer", null, h("span.grow"),
                h("button", { onclick: () => { dialog.close(); if (this.first && !MF.LLM.provider) MF.Prefs.set("provider", "none"); App.drawModel(); } }, this.first ? "Skip for now" : "Cancel"),
                h("button.primary", { onclick: () => this.save() }, "Save")));
    },

    providerOptions() {
        let id = this.provider, p = MF.LLM.PROVIDERS[id], box = h("div");
        this.fields = {};
        if (!p || id === "apple") return box;
        if (id === "custom") {
            this.fields.url = h("input", { value: MF.Prefs.get("customURL"), placeholder: "http://localhost:1234/v1", spellcheck: "false" });
            box.append(h("label.field", null, h("span", null, "Server address"), this.fields.url, h("small", null, "LM Studio uses http://localhost:1234/v1. Ollama uses http://localhost:11434/v1.")));
        }
        let saved = MF.Prefs.hasKey(id);
        this.fields.key = h("input", { type: "password", autocomplete: "off", placeholder: saved ? "Saved. Type to replace it" : id === "custom" ? "Usually not needed" : "Paste your key" });
        box.append(h("label.field", null, h("span", null, "API key"),
            h("div.inline", null, this.fields.key, p.keyURL && h("button", { onclick: () => Zotero.launchURL(p.keyURL) }, "Get a key"),
                saved && h("button", { onclick: async () => { await MF.Prefs.setKey(id, ""); this.draw(); App.drawModel(); } }, "Remove")),
            h("small", null, "Encrypted with this computer's key store.")));
        this.fields.model = h("input", { value: MF.LLM.model(id), placeholder: "Model name", spellcheck: "false", "aria-label": "Model name" });
        let list = h("div"), status = h("small", null, "");
        box.append(h("div.field", null, h("span", null, "Model"), h("div.inline", null, this.fields.model,
            id !== "openrouter" && h("button", { onclick: () => this.loadModels(id, list, status) }, "List models")), status, list));
        if (id === "openrouter") {
            this.loadModels(id, list, status);
            this.fields.deny = h("input", { type: "checkbox", id: "deny", checked: MF.Prefs.get("denyDataCollection") });
            box.append(h("div.check", null, this.fields.deny, h("label", { htmlFor: "deny" }, "Only use hosts that don't keep or train on what you send"),
                h("small", null, "Some models have no such host. If one fails, pick another or turn this off.")));
        }
        return box;
    },

    async loadModels(id, list, status) {
        status.textContent = "Loading models…";
        try {
            if (id !== "openrouter") await this.saveKeyAndURL();
            let models = await MF.LLM.listModels(id), input = this.fields.model;
            if (!models.length) { status.textContent = "This server lists no models. Load one there first."; return; }
            if (id === "openrouter" && !input.value) input.value = models[0].id;
            let search = h("input", { type: "search", placeholder: `Search ${models.length} models`, "aria-label": "Search models", oninput: () => draw() });
            let box = h("div.models");
            let draw = () => {
                let words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
                box.replaceChildren(...models.filter(m => words.every(w => (m.id + " " + m.name).toLowerCase().includes(w))).slice(0, 60).map(m =>
                    h("label", null, h("input", { type: "radio", name: "model", checked: m.id === input.value, onchange: () => { input.value = m.id; } }),
                        h("span", { title: m.id }, m.name, m.pick && h("b", null, m.pick === 1 ? "Best value" : "Good value")),
                        m.per100 !== undefined && h("span.price", null, m.per100 < 0.01 ? "under 1¢" : m.per100 < 1 ? `${Math.round(m.per100 * 100)}¢` : `$${m.per100.toFixed(2)}`))));
            };
            draw();
            status.textContent = id === "openrouter" ? "Prices are estimates for 100 PDFs, from OpenRouter's current list." : "";
            list.replaceChildren(h("div", { style: "display:grid;gap:6px;margin-top:4px" }, models.length > 8 && search, box));
        }
        catch (e) { status.textContent = e.message; }
    },

    general() {
        let f = this.general_ = {};
        let check = (key, label, note) => {
            f[key] = h("input", { type: "checkbox", id: "g-" + key, checked: MF.Prefs.get(key) });
            return h("div.check", null, f[key], h("label", { htmlFor: "g-" + key }, label), h("small", null, note));
        };
        let choose = (key, label, options, note) => {
            f[key] = h("select", null, Object.entries(options).map(([v, t]) => h("option", { value: v, selected: MF.Prefs.get(key) === v }, t)));
            return h("label.field", null, h("span", null, label), h("div", null, f[key]), note && h("small", null, note));
        };
        f.tesseractPath = h("input", { value: MF.Prefs.get("tesseractPath"), spellcheck: "false", placeholder: "Detect installed executable" });
        f.tesseractLanguages = h("input", { value: MF.Prefs.get("tesseractLanguages"), spellcheck: "false", placeholder: "eng" });
        f.contactEmail = h("input", { value: MF.Prefs.get("contactEmail"), type: "email", placeholder: "Optional" });
        let hidden = h("div.inline"), count = Object.keys(MF.State._data?.dismissed || {}).length;
        if (count) hidden.append(`${count} hidden ${count === 1 ? "item" : "items"}`, h("button", { onclick: async (e) => {
            (await MF.State.load()).dismissed = {}; await MF.State.save(); e.target.parentNode.textContent = "Hidden items will show again."; App.scan();
        } }, "Show them again"));
        return h("section", null, h("h3", null, "Titles"),
            choose("titleCase", "English titles", { title: "Title Case", sentence: "Sentence case", keep: "Leave as they are" }, "Zotero's citation styles can turn sentence case into title case, but not the other way round."),
            check("translateTitles", "Add an English translation in brackets", "For titles in other languages, when an item is checked. Needs a model."),
            h("h3", { style: "margin-top:20px" }, "Reading"),
            check("lookups", "Look items up in registries", "Sends identifiers and titles to services such as Crossref, as Add by Identifier does. May open the web page a PDF came from."),
            choose("images", "Send page images to the model", { scans: "Only for scans with no readable text", always: "Always", never: "Never" }, "With local OCR available, scanned pages are converted to text first. Images require an image-capable model."),
            choose("promptStyle", "Questions", { auto: "Match the model", simple: "Simple, for small models", full: "All at once, for large models" }, "Simple asks for a few fields at a time and leaves less reliable answers unticked. Only models asked all at once can suggest another item type."),
            h("h3", { style: "margin-top:20px" }, "Local OCR"),
            h("p", null, App.ocrStatus?.name ? `OCR: ${App.ocrStatus.name}` : "OCR: Unavailable"),
            h("p", null, "Apple Vision is bundled for Apple silicon with macOS 26 or later. Tesseract works on Windows, Linux and macOS with a separate installation."),
            h("label.field", null, h("span", null, "Tesseract executable"), f.tesseractPath,
                h("small", null, "Enter the full path to use Tesseract explicitly. Leave blank to prefer Apple Vision where available, then look for Tesseract.")),
            h("label.field", null, h("span", null, "Tesseract languages"), f.tesseractLanguages,
                h("small", null, "Use installed language codes joined with +, such as eng+fra.")),
            h("label.field", null, h("span", null, "Contact email for Crossref"), f.contactEmail, h("small", null, "Crossref gives faster service to people who identify themselves. Sent only to Crossref.")),
            hidden);
    },

    async saveKeyAndURL() {
        if (this.fields.url) {
            let url = this.fields.url.value.trim().replace(/\/(chat\/completions)?\/?$/, "");
            if (!/^https?:\/\/[^\s/]+/.test(url)) throw new Error("Enter a server address that starts with http:// or https://");
            MF.Prefs.set("customURL", url);
        }
        if (this.fields.key?.value.trim()) await MF.Prefs.setKey(this.provider, this.fields.key.value);
    },

    async save() {
        try {
            let languages = this.general_?.tesseractLanguages?.value.trim();
            if (!this.first && languages && !/^[a-z0-9_]+(?:\+[a-z0-9_]+)*$/i.test(languages)) {
                throw new Error("Enter Tesseract language codes joined with +, such as eng+fra");
            }
            await this.saveKeyAndURL();
            if (this.fields.model) MF.Prefs.set("model." + this.provider, this.fields.model.value.trim());
            if (this.fields.deny) MF.Prefs.set("denyDataCollection", this.fields.deny.checked);
            MF.Prefs.set("provider", this.provider);
            if (!this.first) for (let [k, el] of Object.entries(this.general_)) MF.Prefs.set(k, el.type === "checkbox" ? el.checked : el.value.trim());
            $("settings").close();
            await Promise.all([App.drawModel(), App.refreshOCR()]);
            let ready = await MF.LLM.ready();
            App.toast(ready.ok || this.provider === "none" ? "Saved" : "Saved, but not ready: " + ready.reason);
        }
        catch (e) { App.toast(e.message); }
    },
};
