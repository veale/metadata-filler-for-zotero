/* global MF */
"use strict";

// Finds where a value is printed in a PDF, and decides whether a value a model
// returned is actually supported by the page. This is the guard against
// hallucination: nothing a model says is trusted because the model said it.
//
// A document is { pages: [{ number, width, height, items: [{ str, x, y, w, h, eol }] }] }
// with item boxes in page units measured from the top left.
MF.Evidence = {
    // Precompute the searchable form of each page.
    index(doc) {
        for (let page of doc.pages) {
            let squashed = "", owner = [], text = "", starts = [];
            page.items.forEach((item, i) => {
                starts.push(text.length);
                let chars = [...String(item.str)];
                chars.forEach((c, k) => {
                    let s = MF.Text.squash(c);
                    for (let unit of s) {
                        for (let u = 0; u < unit.length; u++) owner.push([i, k / chars.length, (k + 1) / chars.length]);
                        squashed += unit;
                    }
                });
                text += item.str + (item.eol ? "\n" : " ");
            });
            page.squashed = squashed;
            page.owner = owner;
            page.text = text.replace(/[^\S\n]+/g, " ").replace(/(\p{L})-\n(\p{Ll})/gu, "$1$2");
        }
        doc.text = doc.pages.map(p => p.text).join("\n");
        return doc;
    },

    _rects(page, from, to) {
        let boxes = new Map();
        for (let i = from; i < to; i++) {
            let [item, a, b] = page.owner[i];
            let box = boxes.get(item);
            if (!box) boxes.set(item, box = [a, b]);
            box[0] = Math.min(box[0], a);
            box[1] = Math.max(box[1], b);
        }
        return [...boxes].map(([i, [a, b]]) => {
            let it = page.items[i];
            return { x: it.x + it.w * a, y: it.y, w: it.w * (b - a), h: it.h };
        });
    },

    // Where a value is printed, or null. Short values must stand alone as words.
    locate(doc, value, { maxPage = Infinity } = {}) {
        let needle = MF.Text.squash(value);
        if (!needle) return null;
        for (let page of doc.pages) {
            if (page.number > maxPage) break;
            if (needle.length < 6 && !this._hasWords(page.text, value)) continue;
            let at = page.squashed.indexOf(needle);
            if (at < 0) continue;
            return { page: page.number, rects: this._rects(page, at, at + needle.length) };
        }
        return null;
    },

    _hasWords(text, value) {
        return (" " + MF.Text.words(text).join(" ") + " ").includes(" " + MF.Text.words(value).join(" ") + " ");
    },

    _matchPattern(doc, regex, maxPage = Infinity) {
        for (let page of doc.pages) {
            if (page.number > maxPage) break;
            let m = page.text.match(regex);
            if (m) return this.locate({ pages: [page] }, m[0]) || { page: page.number, rects: [] };
        }
        return null;
    },

    // Judge one value from a model. Returns { status, value, where, note }:
    //   found        printed in the document
    //   check        plausible, but needs a person to look
    //   unsupported  not in the document, so it must not be used
    judge(doc, field, raw, { simple = false } = {}) {
        const T = MF.Text;
        const no = note => ({ status: "unsupported", value: raw, note });

        if (field === "authors" || field === "editors") return this._judgePeople(doc, field, raw, simple);

        let value = T.tidy(T.decodeEntities(raw));
        if (!value || /^(n\/?a|none|null|unknown|not (printed|available|found|specified|stated|given|provided|applicable)|empty|string)\.?$/i.test(value)) return null;

        if (field === "language") {
            // Not something printed, so there's nothing to reject it against
            let code = MF.Language.code(value);
            if (!code && value.length > 30) return null;
            return { status: "check", value: code || value, note: `Language: ${MF.Language.name(code || value)} (Model Inference)` };
        }

        if (field === "date") return this._judgeDate(doc, value);

        if (field === "volume" || field === "issue") {
            let n = T.tidy(value.replace(/^(vol(ume)?|no|nr|issue|number)\.?\s*/i, ""));
            if (!/^[\p{L}\d][\p{L}\d\-–/ ]{0,11}$/u.test(n)) return no("Not a number");
            let e = n.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
            let labelled = field === "volume"
                ? new RegExp(`(?<!\\p{L})(vol(ume[ns]?|ym)?|band|bind|tom[eo]?|jg|jahrgang|årg(ang|ång)?|deel)\\.?\\s*${e}(?![\\p{L}\\d])|(?<![\\p{L}\\d])${e}\\s*\\(\\s*\\d+[^)]{0,6}\\)`, "iu")
                : new RegExp(`(?<!\\p{L})(n[ro°º]|núm|num[eé]ro|n[uú]mero|nummer|issue|number|heft|h[æä]fte|iss|fasc)\\.?\\s*${e}(?![\\p{L}\\d])|(?<!\\d)\\d+\\s*\\(\\s*${e}\\s*\\)`, "iu");
            let where = this._matchPattern(doc, labelled);
            if (where) return { status: "found", value: n, where };
            where = this.locate(doc, n);
            return where ? { status: "check", value: n, where, note: "Unlabelled " + field }
                : no("This number isn't printed in the pages read");
        }

        if (field === "pages") {
            let m = value.match(/^(?:pp?\.?\s*)?([a-z]?\d+)\s*[-–—]\s*([a-z]?\d+)$/i);
            if (!m) {
                let where = /^[a-z]?\d+$/i.test(value) && this.locate(doc, value);
                return where ? { status: "check", value, where, note: "Single page · Review required" } : no("Not a page range");
            }
            let where = this._matchPattern(doc, new RegExp(`\\b${m[1]}\\s*[-–—]\\s*${m[2]}\\b`, "i"));
            return where ? { status: "found", value: `${m[1]}-${m[2]}`, where } : no("This page range isn't printed in the pages read");
        }

        if (field === "abstractNote") {
            let words = T.words(value);
            if (words.length < 20) return no("Too short to be an abstract");
            let hay = doc.pages.map(p => p.squashed).join(""), hits = 0, total = 0;
            for (let i = 0; i + 5 <= words.length; i += 3, total++) if (hay.includes(words.slice(i, i + 5).join(""))) hits++;
            let share = hits / total;
            let where = this.locate(doc, words.slice(0, 8).join(" "));
            value = value.replace(/^(abstract|summary)\s*[:.—-]?\s+(?=\p{Lu})/iu, "");
            if (share >= 0.85) return { status: "found", value, where };
            if (share >= 0.6) return { status: "check", value, where, note: "Partial text match" };
            return no("Doesn't match the text of the document");
        }

        if (/Number$/.test(field) && !/\d/.test(value)) return no("Not a number");
        let where = this.locate(doc, value);
        if (!where && field === "title") {
            let main = value.split(/:\s|\s[–—]\s/)[0];
            if (T.squash(main).length >= 12 && (where = this.locate(doc, main))) {
                return { status: "check", value, where, note: "Main title match only" };
            }
        }
        if (!where) return no("Not printed in the pages read");
        if (field === "title") {
            let junk = T.junkTitle(value);
            if (junk) return no("This title " + junk);
            if (where.page > 3) return { status: "check", value, where, note: "Match after page 3" };
        }
        if (simple && MF.Fields.RELATIONAL.has(field)) {
            return { status: "check", value, where, note: "Name found · Role unverified" };
        }
        return { status: "found", value, where };
    },

    _judgeDate(doc, value) {
        let iso = MF.Text.parseDate(value);
        if (!iso) return { status: "unsupported", value, note: "Not a date" };
        let [y, mo, d] = iso.split("-");
        if (+y > new Date().getFullYear() + 1) return { status: "unsupported", value: iso, note: "In the future" };
        let printed = this.locate(doc, value);
        let year = this._matchPattern(doc, new RegExp(`(?<!\\d)${y}(?!\\d)`));
        if (!year) return { status: "unsupported", value: iso, note: "The year isn't printed in the pages read" };
        // Precision the page doesn't support is dropped, not trusted.
        let result = iso, where = printed || year, note;
        if (mo && !printed) {
            let name = MF.Text.monthPattern(+mo), of = "(?:of |de |del )?";
            let day = d && `(?<!\\d)0?${+d}(?:st|nd|rd|th|er|º|\\.)?`;
            let full = d && this._matchPattern(doc, new RegExp(
                `${day},? ${of}${name},? ${of}${y}|(?<!\\p{L})${name} ${day},? ${y}|${y}-${mo}-${d}(?!\\d)|(?<!\\d)0?${+d}\\.0?${+mo}\\.${y}`, "iu"));
            let month = this._matchPattern(doc, new RegExp(`(?<!\\p{L})${name},? ${of}${y}|${y}-${mo}(?!\\d)`, "iu"));
            if (full) where = full;
            else if (month) { result = `${y}-${mo}`; where = month; }
            else { result = y; where = year; }
            if (result !== iso) note = "Precision limited to printed date";
        }
        // "Accessed 3 May 2024" and "Received …" are dates, but the wrong ones.
        let page = doc.pages.find(p => p.number === where.page);
        let at = page ? page.text.search(new RegExp(y)) : -1;
        if (printed && page) {
            let i = page.text.toLowerCase().indexOf(value.toLowerCase());
            if (i >= 0) at = i;
        }
        let before = at > 0 ? page.text.slice(Math.max(0, at - 28), at) : "";
        if (/(accessed|downloaded|retrieved|received|hentet|besøgt|hämtad|abgerufen|consulté|consultado|geraadpleegd|submitted|printed on|last (visited|modified))\W*(on|at|den|am|le|el|op|:)?\W*$/i.test(before)) {
            return { status: "check", value: result, where, note: "Possible access or submission date" };
        }
        return { status: "found", value: result, where, note };
    },

    modelPeople(raw) {
        const clean = value => typeof value === "string"
            ? MF.Text.tidy(value).replace(/[*†‡§¶¹²³⁰⁴⁵⁶⁷⁸⁹]+$/u, "").trim() : "";
        return (Array.isArray(raw) ? raw : []).map(p => {
            let firstName = clean(p?.firstName), lastName = clean(p?.lastName || p?.name);
            if (!lastName) [firstName, lastName] = ["", firstName];
            if (!firstName) return { firstName, lastName };
            // Move stray initials into the given names only when the model gave a split name.
            let m = lastName.match(/^((?:\p{Lu}\.[\s-]?)+)(\p{L}.+)$/u);
            return m ? { firstName: MF.Text.tidy(firstName + " " + m[1]), lastName: m[2] } : { firstName, lastName };
        }).filter(p => p.lastName && !MF.Text.junkCreator({ ...p, fieldMode: p.firstName ? 0 : 1 }));
    },

    _judgePeople(doc, field, raw, simple) {
        const T = MF.Text;
        let list = this.modelPeople(raw);
        if (!list.length) return null;
        let kept = [], dropped = [], where = null, official = false, weak = false, seen = new Set();
        for (let p of list) {
            let full = T.tidy(p.firstName + " " + p.lastName);
            let key = JSON.stringify([T.squash(p.firstName), T.squash(p.lastName)]);
            if (seen.has(key)) continue;
            seen.add(key);
            let spot = this.locate(doc, full) || this.locate(doc, p.lastName + " " + p.firstName);
            let surname = spot || this.locate(doc, p.lastName);
            if (!surname) { dropped.push(full); continue; }
            if (!spot && p.firstName) {
                // The surname is printed but this given name isn't. Accept it only
                // when at least the first given name appears on the same page.
                let page = doc.pages.find(x => x.number === surname.page);
                if (!this._hasWords(page.text, p.firstName.split(" ")[0].replace(/\.$/, ""))) { dropped.push(full); continue; }
                weak = true;
            }
            kept.push(p);
            if (!where) where = { page: surname.page, rects: [] };
            if (surname.page === where.page) where.rects.push(...surname.rects);
            let text = doc.pages.find(x => x.number === surname.page).text;
            let i = text.indexOf(p.lastName);
            if (i >= 0 && /^[\s,–-]*(NIST |the |acting |under |deputy |former )*(director|secretary|minister|president|chair|commissioner|vice[- ]chancellor|supervisor|examiner)\b/i
                .test(text.slice(i + p.lastName.length, i + p.lastName.length + 50))) official = true;
        }
        if (!kept.length) return { status: "unsupported", value: list, note: "These names aren't printed in the pages read" };
        let note = dropped.length ? `Left out ${dropped.join(", ")}: not printed` : undefined;
        let status = dropped.length || weak ? "check" : "found";
        if (weak && !note) note = "Given and family names matched separately";
        if (official) {
            status = "check";
            note = "Official title detected · Creator role unverified";
        }
        if (simple && field === "editors") status = "check";
        return { status, value: kept, where, note };
    },

    // The abstract by its heading, no model needed. Returns text or null.
    abstractByHeading(doc) {
        let text = doc.pages.slice(0, 3).map(p => p.text).join("\n");
        let start = text.match(/(?:^|\n)[ \t]*(abstract|summary|resum[eé]|résumé|resumen|zusammenfassung|sammendrag|sammanfattning|samenvatting)[ \t]*[:.—–-]?[ \t]*(?:\n|(?=\p{Lu}))/iu);
        if (!start) return null;
        let rest = text.slice(start.index + start[0].length);
        let end = rest.search(/\n[ \t]*(key ?words|nøgleord|emneord|nyckelord|schl(ü|u)sselw|schlagw|mots[- ]cl|palabras clave|trefwoorden|index terms|jel\b|ccs concepts|(\d+\.?|I\.)?[ \t]*(introduction|indledning|inledning|innledning|einleitung|introducci[oó]n|inleiding)\b|contents\b|citation:|copyright|©|received:)/i);
        if (end < 0) return null;
        let out = MF.Text.tidy(rest.slice(0, end));
        let n = MF.Text.words(out).length;
        return n >= 40 && n <= 500 && /[.!?)”"]$/.test(out) ? out : null;
    },

    // The most prominent text on page one: usually the title.
    biggestText(doc) {
        let page = doc.pages[0];
        if (!page) return null;
        let items = page.items.filter(i => /\p{L}{2}/u.test(i.str) && i.y < page.height * 0.7 && i.w > i.h * 0.5);
        let sizes = new Map();
        for (let i of items) {
            let size = Math.round(i.h);
            sizes.set(size, (sizes.get(size) || 0) + i.str.trim().length);
        }
        for (let size of [...sizes.keys()].sort((a, b) => b - a)) {
            if (sizes.get(size) < 12) continue;
            let run = MF.Text.tidy(items.filter(i => Math.abs(Math.round(i.h) - size) <= 1).map(i => i.str).join(" "));
            if (MF.Text.words(run).length >= 3 && run.length <= 300 && !MF.Text.junkTitle(run)) return run;
            if (run.length > 300) return null;
        }
        return null;
    },
};
