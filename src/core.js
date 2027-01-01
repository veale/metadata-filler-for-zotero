/* global MF, Zotero, IOUtils, PathUtils */
"use strict";

// Preferences, encrypted API keys, saved state and shared HTTP.
MF.NAME = "Metadata Filler for Zotero";

MF.Prefs = {
    BRANCH: "metadataFiller.",
    DEFAULTS: {
        provider: "",               // chosen on first run
        "model.apple": "on-device",
        "model.openrouter": "",
        "model.openai": "gpt-6-luna",
        "model.anthropic": "claude-haiku-5-5",
        "model.google": "gemini-3.5-flash-lite",
        "model.custom": "",
        customURL: "http://localhost:1234/v1",
        promptStyle: "auto",        // auto | simple | full
        tesseractPath: "",
        tesseractLanguages: "eng",
        images: "scans",            // never | scans | always
        denyDataCollection: true,
        lookups: true,
        contactEmail: "",
        titleCase: "title",         // title | sentence | keep
        translateTitles: true,
    },
    get(key) {
        let v = Zotero.Prefs.get(this.BRANCH + key);
        return v === undefined ? this.DEFAULTS[key] : v;
    },
    set(key, value) { Zotero.Prefs.set(this.BRANCH + key, value); },

    // API keys go through the operating system's key store, as Zotero's own do.
    async getKey(provider) {
        let stored = Zotero.Prefs.get(this.BRANCH + "key." + provider) || "";
        return stored ? Zotero.OSKeyStore.decrypt(stored) : "";
    },
    hasKey(provider) { return !!Zotero.Prefs.get(this.BRANCH + "key." + provider); },
    async setKey(provider, key) {
        key = String(key || "").trim();
        if (!key) Zotero.Prefs.clear(this.BRANCH + "key." + provider);
        else Zotero.Prefs.set(this.BRANCH + "key." + provider, await Zotero.OSKeyStore.encrypt(key));
    },

    // Version 1 kept keys as plain text. Move them, and only delete the old copy
    // once the new one can be read back.
    async migrate() {
        const OLD = "extensions.metadata-filler.";
        let old = key => Zotero.Prefs.get(OLD + key);
        if (!Zotero.Prefs.get(this.BRANCH + "migrated")) {
            let provider = old("provider");
            if (provider && MF.LLM.PROVIDERS[provider]) this.set("provider", provider);
            for (let p of ["openai", "custom"]) if (old(p + ".customModel")) this.set("model." + p, old(p + ".customModel"));
            if (old("custom.endpoint")) this.set("customURL", old("custom.endpoint").replace(/\/chat\/completions\/?$/, ""));
            if (old("openalex.mailto")) this.set("contactEmail", old("openalex.mailto"));
            Zotero.Prefs.set(this.BRANCH + "migrated", true);
        }
        for (let p of ["openai", "anthropic", "google", "custom"]) {
            let key = old(p + ".apiKey");
            if (!key) continue;
            try {
                if (!this.hasKey(p)) await this.setKey(p, key);
                if (await this.getKey(p)) Zotero.Prefs.clear(OLD + p + ".apiKey");
            }
            catch (e) { Zotero.logError(e); }
        }
    },
};

// Dismissed items and the undo history, in a small file beside the database.
MF.State = {
    _data: null,
    get path() { return PathUtils.join(Zotero.DataDirectory.dir, "metadata-filler-for-zotero.json"); },
    async load() {
        if (this._data) return this._data;
        let data = {};
        try { if (await IOUtils.exists(this.path)) data = await IOUtils.readJSON(this.path); }
        catch (e) {
            Zotero.logError(e);
            // Keep an unreadable file rather than silently overwriting it
            await IOUtils.move(this.path, this.path + ".unreadable").catch(() => {});
        }
        return this._data = { dismissed: data.dismissed || {}, history: data.history || [] };
    },
    async save() {
        await IOUtils.writeJSON(this.path, this._data, { tmpPath: this.path + ".tmp" });
    },
    key(item) { return item.libraryID + "/" + item.key; },
};

MF.Http = {
    async json(url, { method = "GET", headers = {}, body, timeout = 60000, tries = 3, signal } = {}) {
        for (let attempt = 1; ; attempt++) {
            let response;
            try {
                let limit = AbortSignal.timeout(timeout);
                response = await fetch(url, {
                    method, credentials: "omit",
                    headers: body ? { "Content-Type": "application/json", ...headers } : headers,
                    body: body ? JSON.stringify(body) : undefined,
                    signal: signal ? AbortSignal.any([signal, limit]) : limit,
                });
            }
            catch (e) {
                if (signal?.aborted) throw new MF.Stopped();
                if (e.name === "TimeoutError") throw new Error(`${new URL(url).host} took too long to answer`);
                if (attempt >= tries) throw new Error(`Couldn't reach ${new URL(url).host}. Check your connection`);
                await MF.sleep(500 * 2 ** attempt, signal);
                continue;
            }
            if ((response.status === 429 || response.status >= 500) && attempt < tries) {
                let after = parseFloat(response.headers.get("Retry-After"));
                await MF.sleep(after ? Math.min(after * 1000, 20000) : 600 * 2 ** attempt * (0.7 + Math.random() * 0.6), signal);
                continue;
            }
            let text = await response.text(), data = null;
            try { data = JSON.parse(text); } catch (e) {}
            if (!response.ok) {
                let detail = data?.error?.message || data?.message || (typeof data?.error === "string" ? data.error : "") || text.slice(0, 200);
                let error = new Error(detail || `HTTP ${response.status}`);
                error.status = response.status;
                throw error;
            }
            return data;
        }
    },
};

MF.Stopped = class extends Error { constructor() { super("Stopped"); this.name = "Stopped"; } };

MF.sleep = (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new MF.Stopped());
    let timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new MF.Stopped()); }, { once: true });
});
