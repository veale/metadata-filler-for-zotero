/* global MF, Zotero, ChromeUtils */
"use strict";

// Languages, and how titles are written.
MF.Language = {
    // { code, sure } for some text, using the detector built into Zotero, or null
    async detect(text) {
        text = MF.Text.tidy(text).slice(0, 6000);
        if (text.length < 8) return null;
        try {
            let { LanguageDetector } = ChromeUtils.importESModule("resource://gre/modules/translations/LanguageDetector.sys.mjs");
            let r = await LanguageDetector.detectLanguage(text);
            return r.language && r.language !== "un" ? { code: r.language.slice(0, 2), sure: !!r.confident } : null;
        }
        catch (e) { Zotero.debug("Metadata Filler: no language detector: " + e); return null; }
    },

    // Models answer with codes, English names or the language's own name.
    // Returns a two-letter code, or null if it can't be recognised.
    code(value) {
        let s = MF.Text.tidy(value).toLowerCase().replace(/\s*\(.*\)$/, "");
        if (/^[a-z]{2,3}([-_][a-z\d]{2,4})*$/.test(s)) {
            try {
                let code = Intl.getCanonicalLocales(s.split(/[-_]/)[0])[0];
                if (code.length === 2 && this._names().codes.has(code)) return code;
            }
            catch (e) {}
        }
        return this._names().map.get(s) || null;
    },

    name(value) {
        let code = this.code(value);
        return code ? this._names().english.of(code) : value;
    },

    _names() {
        if (this._cache) return this._cache;
        const CODES = "af am ar as az be bg bn bo br bs ca cs cy da de el en eo es et eu fa fi fo fr fy ga gd gl gu ha he hi hr hu hy id ig is it ja ka kk kl km kn ko ku ky la lb lo lt lv mg mi mk ml mn mr ms mt my nb ne nl nn no or pa pl ps pt rm ro ru rw sa sd se si sk sl so sq sr sv sw ta te tg th ti tk tr tt uk ur uz vi wo xh yi yo zh zu".split(" ");
        let map = new Map(), english = new Intl.DisplayNames(["en"], { type: "language" });
        for (let code of CODES) {
            map.set(english.of(code).toLowerCase(), code);
            try { map.set(new Intl.DisplayNames([code], { type: "language" }).of(code).toLowerCase(), code); } catch (e) {}
        }
        for (let [name, code] of [["mandarin", "zh"], ["castilian", "es"], ["flemish", "nl"], ["farsi", "fa"], ["norwegian", "no"]]) map.set(name, code);
        return this._cache = { map, codes: new Set(CODES), english };
    },

    // Is this title in English? Titles are short, so the words that only English
    // has come first, then the language of the document it belongs to.
    async isEnglish(title, doc, recorded) {
        if (/\b(the|and|with|from|by|how|what|why|its|are|of)\b/i.test(title)) return true;
        let own = await this.detect(title);
        if (own?.sure) return own.code === "en";
        let whole = doc?.text && await this.detect(doc.text);
        if (whole) return whole.code === "en";
        if (own) return own.code === "en";
        let code = this.code(recorded);
        return !code || code === "en";
    },

    // "Original title [English translation]"
    split(title) {
        let m = MF.Text.tidy(title).match(/^(.{3,}?)\s*\[([^[\]]{3,})\]$/);
        return m ? { plain: m[1], translation: m[2] } : { plain: MF.Text.tidy(title), translation: "" };
    },

    isAllCapsTitle(title) {
        let words = title.match(/\p{Lu}+/gu) || [];
        return words.length > 1 && words.some(word => word.length > 3) && !/\p{Ll}/u.test(title);
    },

    // All-capital source text loses the distinction between words and acronyms.
    lowerAllCaps(title, locale) {
        return title.replace(/\p{Lu}+/gu, word =>
            /^(AI|API|DNA|EU|GDP|ISBN|NATO|OCR|OECD|PDF|RNA|UK|UN|UNESCO|URL|USA)$/.test(word) ? word : word.toLocaleLowerCase(locale));
    },

    sentenceStart(title, locale) {
        return title.replace(/\p{L}/u, letter => letter.toLocaleUpperCase(locale));
    },

    // Put an English title into the chosen case
    recase(title, style) {
        if (style !== "keep" && this.isAllCapsTitle(title)) {
            title = this.sentenceStart(this.lowerAllCaps(title, "en"), "en");
            if (style === "sentence") return title;
        }
        if (style === "title") {
            // Zotero's rule leaves words that already have a capital, so lower the
            // small ones too: "The Spread Of News" → "The Spread of News"
            return Zotero.Utilities.capitalizeTitle(title, true)
                .replace(/(?<=[^\s:.?!–—]["'’”)]* )(Of|And|The|For|In|On|At|To|By|With|From|Or|An|Nor|But|As|Into)(?= \S)/g, w => w.toLowerCase());
        }
        if (style === "sentence") {
            // Only from title case: a title already in sentence case would lose
            // the capitals on its proper names
            let words = title.match(/(?<!\p{L})\p{L}{4,}/gu) || [];
            let capitals = words.filter(w => /^\p{Lu}/u.test(w)).length;
            return words.length > 2 && capitals / words.length > 0.7 ? Zotero.Utilities.sentenceCase(title) : title;
        }
        return title;
    },
};
