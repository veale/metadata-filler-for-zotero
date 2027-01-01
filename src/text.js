/* global MF */
"use strict";

// Text utilities with no Zotero dependencies.
MF.Text = {
    // Letters and digits only, unaccented and lower-case. Comparing in this form
    // ignores line breaks, hyphenation, ligatures, quote styles and spacing.
    squash(text) {
        return String(text || "").normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    },

    tidy(text) {
        return String(text || "").replace(/[\u00a0\s]+/g, " ").trim();
    },

    decodeEntities(text) {
        const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—",
            lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…" };
        return String(text || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
            if (code[0] === "#") {
                let n = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
                return n > 31 && n < 0x110000 ? String.fromCodePoint(n) : whole;
            }
            return NAMED[code.toLowerCase()] ?? whole;
        });
    },

    words(text) {
        return String(text || "").normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "")
            .match(/[\p{L}\p{N}]+/gu) || [];
    },

    // 0–1 similarity of two titles by shared words, weighted to longer words.
    titleSimilarity(a, b) {
        let sa = this.squash(a), sb = this.squash(b);
        if (!sa || !sb) return 0;
        if (sa === sb) return 1;
        let wa = new Set(this.words(a)), wb = new Set(this.words(b));
        let weight = set => [...set].reduce((n, w) => n + w.length, 0);
        let shared = weight(new Set([...wa].filter(w => wb.has(w))));
        return (2 * shared) / (weight(wa) + weight(wb));
    },

    // "Main title: subtitle" matches "Main title" when the main part is distinctive.
    titlesAgree(a, b) {
        if (this.titleSimilarity(a, b) >= 0.9) return true;
        let sa = this.squash(a), sb = this.squash(b);
        let [short, long] = sa.length < sb.length ? [sa, sb] : [sb, sa];
        return short.length >= 20 && long.startsWith(short);
    },

    // Month names in the languages of most PDFs, as { word: number }
    _months() {
        if (this._monthMap) return this._monthMap;
        let map = new Map();
        for (let locale of ["en", "da", "sv", "nb", "de", "nl", "fr", "es", "it", "pt", "pl", "cs", "fi", "ro", "hu", "tr", "ca", "et", "is"]) {
            for (let options of [{ month: "long" }, { month: "long", day: "numeric" }, { month: "short" }]) {
                let format = new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" });
                for (let n = 0; n < 12; n++) {
                    let word = format.formatToParts(Date.UTC(2021, n, 15)).find(p => p.type === "month")?.value.toLowerCase().replace(/\.$/, "");
                    if (word && /^\p{L}{3,}$/u.test(word) && !map.has(word)) map.set(word, n + 1);
                }
            }
        }
        map.set("sept", 9);
        return this._monthMap = map;
    },

    // A pattern for any month's name, or for one month
    monthPattern(number) {
        let words = [...this._months()].filter(([, n]) => !number || n === number).map(([w]) => w).sort((a, b) => b.length - a.length);
        return `(?:${words.join("|")})\\.?(?!\\p{L})`;
    },

    // Parse a printed date into ISO form, keeping only the precision it has.
    // Ambiguous numeric dates (03/04/2021) keep just the year.
    parseDate(text) {
        let s = this.tidy(text);
        let m;
        const pad = n => String(n).padStart(2, "0");
        const ok = (y, mo, d) => {
            y = +y; mo = +mo; d = +d;
            if (mo < 1 || mo > 12) return null;
            if (!d) return `${y}-${pad(mo)}`;
            return d <= new Date(y, mo, 0).getDate() ? `${y}-${pad(mo)}-${pad(d)}` : null;
        };
        const YEAR = "(1[4-9]\\d\\d|20\\d\\d)(?!\\d)", START = "(?<![\\p{L}\\d])", OF = "(?:of |de |del )?";
        const DAY = "(\\d{1,2})(?:st|nd|rd|th|er|º|\\.)?", MONTH = `(${this.monthPattern()})`;
        const find = pattern => s.match(new RegExp(pattern, "iu"));
        const number = name => this._months().get(name.toLowerCase().replace(/\.$/, ""));
        if ((m = find(`${START}${YEAR}-(\\d{1,2})(?:-(\\d{1,2}))?(?!\\d)`))) {
            let iso = ok(m[1], m[2], m[3] || 0);
            if (iso) return iso;
        }
        if ((m = find(`${START}${DAY} ?${OF}${MONTH},? ${OF}${YEAR}`))) {
            let iso = ok(m[3], number(m[2]), m[1]);
            if (iso) return iso;
        }
        if ((m = find(`${START}${MONTH} ${DAY},? ${YEAR}`))) {
            let iso = ok(m[3], number(m[1]), m[2]);
            if (iso) return iso;
        }
        if ((m = find(`${START}${MONTH},?\\s?${OF}${YEAR}`))) return ok(m[2], number(m[1]), 0);
        if ((m = find(`${START}(\\d{1,2})([./])(\\d{1,2})\\2${YEAR}`))) {
            // Dates written with full stops put the day first
            if (m[2] === "." || +m[1] > 12 || m[1] === m[3]) return ok(m[4], m[3], m[1]) || m[4];
            if (+m[3] > 12) return ok(m[4], m[1], m[3]) || m[4];
            return m[4];
        }
        if ((m = find(`(?:^|\\D)${YEAR}`))) return m[1];
        return null;
    },

    year(text) {
        let iso = this.parseDate(text);
        return iso ? iso.slice(0, 4) : null;
    },

    // ── Identifiers ──────────────────────────────────────────
    cleanDOI(text) {
        let m = String(text || "").match(/10\.\d{4,9}\/[^\s"<>]+/i);
        if (!m) return null;
        let doi = m[0].replace(/[.,;:'’”]+$/, "");
        // Drop a closing bracket only if it was never opened
        while (/[)\]}]$/.test(doi)) {
            let close = doi.at(-1), open = { ")": "(", "]": "[", "}": "{" }[close];
            if (doi.split(open).length >= doi.split(close).length) break;
            doi = doi.slice(0, -1).replace(/[.,;:]+$/, "");
        }
        return doi.length > 8 ? doi : null;
    },

    findDOIs(text) {
        let out = [];
        for (let m of String(text || "").matchAll(/10\.\d{4,9}\/[^\s"<>]+/gi)) {
            let doi = this.cleanDOI(m[0]);
            if (doi && !out.some(x => x.toLowerCase() === doi.toLowerCase())) out.push(doi);
        }
        return out;
    },

    findArXiv(text) {
        let m = String(text || "").match(/arxiv(?:\.org\/(?:abs|pdf)\/|:\s*)(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})/i);
        return m ? m[1] : null;
    },

    validISBN(isbn) {
        let s = String(isbn || "").replace(/[^\dXx]/g, "").toUpperCase();
        if (/^\d{9}[\dX]$/.test(s)) {
            let sum = [...s].reduce((n, c, i) => n + (c === "X" ? 10 : +c) * (10 - i), 0);
            return sum % 11 === 0;
        }
        if (/^97[89]\d{10}$/.test(s)) {
            return [...s].reduce((n, c, i) => n + +c * (i % 2 ? 3 : 1), 0) % 10 === 0;
        }
        return false;
    },

    findISBNs(text) {
        let out = [];
        for (let m of String(text || "").matchAll(/(?:97[89][-\s–]?)?\d(?:[-\s–]?\d){8}[-\s–]?[\dXx]\b/g)) {
            let digits = m[0].replace(/[^\dXx]/g, "").toUpperCase();
            // Bare ten-digit numbers are usually something else
            let labelled = /isbn[^\d]{0,30}$/i.test(text.slice(Math.max(0, m.index - 34), m.index));
            if (this.validISBN(digits) && (digits.length === 13 || labelled) && !out.includes(digits)) out.push(digits);
        }
        return out;
    },

    findISSN(text) {
        for (let m of String(text || "").matchAll(/ISSN[^\d]{0,20}(\d{4})\s?[-–]\s?(\d{3}[\dXx])/gi)) {
            let s = (m[1] + m[2]).toUpperCase();
            let sum = [...s].reduce((n, c, i) => n + (c === "X" ? 10 : +c) * (8 - i), 0);
            if (sum % 11 === 0) return m[1] + "-" + m[2].toUpperCase();
        }
        return null;
    },

    // ── Titles that aren't titles ────────────────────────────
    // Returns a short reason, or null when the title looks fine.
    junkTitle(title) {
        let t = this.tidy(title);
        if (!t) return null;
        if (/\.(pdf|docx?|indd|tex|dvi|rtf|qxd|pptx?|xlsx?|html?)$/i.test(t)) return "is a file name";
        if (/^microsoft (word|powerpoint)\b/i.test(t)) return "was left by Microsoft Office";
        if (/^(untitled|no title|title|document\s*\d*|full text( pdf)?|pdf|scan(ned)?\b.*|download|view|print|slide \d+|page \d+|\[?no job name\]?|layout \d+)$/i.test(t)) return "is a placeholder";
        if (/^https?:\/\/|^www\./i.test(t)) return "is a web address";
        if (/^(doi:?\s*)?10\.\d{4,}\/\S+$/i.test(t)) return "is a DOI";
        if (!/\s/.test(t) && (/[_]/.test(t) || (/\d/.test(t) && t.length > 6 && !/^\p{L}+-\d{1,4}$/u.test(t)) || (t.match(/-/g) || []).length > 2)) return "looks like a file name";
        if ((t.match(/_/g) || []).length > 2) return "looks like a file name";
        if (/\uFFFD|â€|Ã[\u0080-\u00bf©¨¤¼¶]/.test(t)) return "has garbled characters";
        if (/^[\d\s.\-_/()]+$/.test(t) && !/^\d{4}$/.test(t)) return "is only numbers";
        return null;
    },

    isShouting(text) {
        let letters = String(text || "").match(/\p{L}/gu) || [];
        return letters.length > 15 && /\s/.test(text) && letters.filter(c => c !== c.toLowerCase()).length / letters.length > 0.9;
    },

    // Does this creator look like software or a placeholder, not a person?
    junkCreator(creator) {
        let name = this.tidy([creator.firstName, creator.lastName].filter(Boolean).join(" "));
        if (!name) return "is empty";
        if (/^(admin(istrator)?|user|owner|unknown|anonymous author|author|authors|none|n\/?a|default|microsoft office user|windows user|acrobat.*|adobe.*|latex.*)$/i.test(name)) return "is a placeholder";
        if (/@/.test(name)) return "is an email address";
        if (/\bet\.? al\b/i.test(name)) return "contains “et al.”";
        if (/\d{2,}/.test(name) && !/\d(st|nd|rd|th)\b/i.test(name) && creator.firstName) return "contains numbers";
        if (/\uFFFD|â€|Ã[\u0080-\u00bf©¨¤¼¶]/.test(name)) return "has garbled characters";
        if (creator.fieldMode !== 1 && /;/.test(name)) return "holds several names";
        return null;
    },
};
