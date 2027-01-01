/* global ChromeUtils, SettingsPanel */
"use strict";

var { Zotero } = ChromeUtils.importESModule("chrome://zotero/content/zotero.mjs");
var MF = Zotero.MetadataFiller;
// pdf.js must be imported by a window, so the PDF module borrows this one
window.importModule = url => import(url);

const $ = id => document.getElementById(id);

// Small element builder: h("p.note", { title }, "text", child)
function h(spec, props, ...children) {
    let [tag, ...classes] = spec.split(".");
    let el = document.createElement(tag || "div");
    if (classes.length) el.className = classes.join(" ");
    for (let [k, v] of Object.entries(props || {})) {
        if (v === undefined || v === null || v === false) continue;
        if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
        else if (["value", "checked", "disabled", "htmlFor"].includes(k)) el[k] = v;
        else el.setAttribute(k, v === true ? "" : v);
    }
    el.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false));
    return el;
}
const plural = (n, one, many = one + "s") => `${n.toLocaleString()} ${n === 1 ? one : many}`;

var App = {
    source: {},
    entries: [],        // { item, issues, score, hasPDF, state, stage, result, error, choices }
    shown: 300,
    filter: null,
    selected: null,
    total: 0,
    run: null,          // { controller, done, total } while checking
    pageRequest: 0,

    async init() {
        let tab = [...MF.tabs].find(t => t.browser.contentWindow === window);
        this.source = tab?.source || {};
        $("search").addEventListener("input", () => { this.shown = 300; this.drawQueue(); });
        $("source").addEventListener("change", () => this.pickSource($("source").value));
        $("model").addEventListener("click", () => SettingsPanel.open());
        $("undo").addEventListener("click", () => this.undo());
        $("rows").addEventListener("keydown", e => this.onKey(e));
        this.resizer = new ResizeObserver(() => { clearTimeout(this._resize); this._resize = setTimeout(() => this.drawPage(), 150); });
        this.resizer.observe($("page"));
        this.drawSources();
        this.drawModel();
        this.drawUndo();
        await this.refreshOCR();
        await this.scan();
        if (!MF.Prefs.get("provider")) SettingsPanel.open(true);
    },

    stop() { this.run?.controller.abort(); this.scanning?.abort(); this.closePDF(); },

    setSource(source) {
        if (!Object.keys(source).length) return;
        this.source = source;
        this.drawSources();
        return this.scan();
    },

    pickSource(value) {
        let [kind, id] = value.split(":");
        if (kind === "chosen") return;
        this.setSource(kind === "library" ? { libraryID: +id } : { collectionID: +id });
    },

    drawSources() {
        let s = this.source, select = $("source"), options = [];
        if (s.itemIDs) options.push(h("option", { value: "chosen" }, plural(s.itemIDs.length, "selected item")));
        let collection = s.collectionID && Zotero.Collections.get(s.collectionID);
        if (collection) options.push(h("option", { value: "collection:" + collection.id }, collection.name));
        for (let lib of Zotero.Libraries.getAll().filter(l => ["user", "group"].includes(l.libraryType) && l.editable)) {
            options.push(h("option", { value: "library:" + lib.libraryID }, lib.name));
        }
        select.replaceChildren(...options);
        select.value = s.itemIDs ? "chosen" : collection ? "collection:" + collection.id : "library:" + (s.libraryID || Zotero.Libraries.userLibraryID);
    },

    // ── Finding items ────────────────────────────────────────
    async scan() {
        this.run?.controller.abort();
        this.scanning?.abort();
        let controller = this.scanning = new AbortController();
        this.entries = []; this.selected = null; this.filter = null; this.shown = 300;
        $("rows").replaceChildren(h("div.more", null, "Looking through your items…"));
        $("filters").replaceChildren(); $("batch").replaceChildren(); $("detail").replaceChildren();
        this.closePDF(); this.drawPage();
        try {
            let { itemIDs, collectionID, libraryID } = this.source, items;
            if (itemIDs) items = await Zotero.Items.getAsync(itemIDs);
            else if (collectionID) items = Zotero.Collections.get(collectionID).getChildItems(false, false);
            let { total, entries } = await MF.Health.scan({
                libraryID: libraryID || Zotero.Libraries.userLibraryID, items, signal: controller.signal,
                onProgress: f => { $("rows").firstChild.textContent = `Looking through your items… ${Math.round(f * 100)}%`; },
            });
            if (controller.signal.aborted) return;
            // A collection view should show problems, not every item in it
            if (collectionID) entries = entries.filter(e => e.issues.length);
            this.total = total;
            this.entries = entries;
            this.drawQueue();
            this.select(this.visible()[0]);
        }
        catch (e) {
            if (e instanceof MF.Stopped) return;
            Zotero.logError(e);
            $("rows").replaceChildren(h("div.more", null, "Couldn't look through this library: " + e.message));
        }
    },

    visible() {
        let words = MF.Text.words($("search").value);
        return this.entries.filter((e) => {
            if (this.filter ? !e.issues.some(i => i.kind === this.filter) : !e.major && !words.length) return false;
            if (!words.length) return true;
            let hay = MF.Text.words(this.name(e) + " " + (e.item.firstCreator || "")).join(" ");
            return words.every(w => hay.includes(w));
        });
    },

    name(entry) {
        let { item } = entry;
        if (item.isAttachment()) return item.attachmentFilename || item.getField("title") || "PDF";
        return item.getDisplayTitle() || "Untitled " + MF.Fields.typeLabel(Zotero.ItemTypes.getName(item.itemTypeID)).toLowerCase();
    },

    drawQueue() {
        let counts = {};
        for (let e of this.entries) for (let k of new Set(e.issues.map(i => i.kind))) counts[k] = (counts[k] || 0) + 1;
        let chip = (kind, label, n) => h("button", { "aria-pressed": String(this.filter === kind), onclick: () => {
            this.filter = kind; this.shown = 300; this.drawQueue();
            if (!this.visible().includes(this.selected)) this.select(this.visible()[0]);
        } }, label + " ", h("b", null, n.toLocaleString()));
        $("filters").replaceChildren(chip(null, this.source.itemIDs ? "All" : "Worth fixing", this.entries.filter(e => e.major).length),
            ...Object.entries(MF.Health.ISSUES).filter(([k]) => counts[k]).map(([k, label]) => chip(k, label, counts[k])));

        let list = this.visible(), scroll = $("rows").scrollTop;
        $("rows").replaceChildren(...list.slice(0, this.shown).map(e => this.drawRow(e)));
        if (list.length > this.shown) {
            $("rows").append(h("div.more", null, h("button", { onclick: () => { this.shown += 300; this.drawQueue(); } }, `Show more (${(list.length - this.shown).toLocaleString()} left)`)));
        }
        if (!list.length) $("rows").append(h("div.more", null, this.entries.length ? "Nothing matches this filter." : "Nothing here needs attention."));
        $("rows").scrollTop = scroll;
        this.drawBatch();
        if (!this.selected) this.drawDetail();
    },

    drawRow(entry) {
        let row = h("div.row", { role: "option", "aria-selected": String(entry === this.selected), onclick: () => this.select(entry) },
            h("div.name", null, this.name(entry)),
            h("div.why", null, entry.issues.map(i => i.text).join(" · ") || "Nothing obviously wrong"));
        let state = this.stateText(entry);
        if (state) row.append(h("div.state." + state[0], null, state[1]));
        if (entry.state === "applied") row.classList.add("done");
        entry.row = row;
        return row;
    },

    stateText(entry) {
        if (entry.state === "queued") return ["dull", "Waiting"];
        if (entry.state === "busy") return ["busy", (entry.stage || "Starting") + "…"];
        if (entry.state === "error") return ["bad", "Couldn't check"];
        if (entry.state === "applied") return ["dull", "Fixed"];
        if (entry.state !== "ready") return null;
        let ticked = this.changes(entry).length, all = entry.result.proposals.length;
        if (ticked) return ["good", plural(ticked, "change") + " ready"];
        return all ? ["warn", plural(all, "suggestion") + " to look at"] : ["dull", "Nothing found"];
    },

    refreshRow(entry) {
        let old = entry.row;
        if (old?.isConnected) old.replaceWith(this.drawRow(entry));
    },

    async select(entry) {
        let old = this.selected;
        this.selected = entry || null;
        old?.row?.setAttribute("aria-selected", "false");
        entry?.row?.setAttribute("aria-selected", "true");
        entry?.row?.scrollIntoView({ block: "nearest" });
        this.active = null;
        this.drawDetail();
        await this.openPDF();
    },

    onKey(e) {
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        let list = this.visible().slice(0, this.shown), i = list.indexOf(this.selected);
        let step = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 }[e.key];
        if (step) this.select(list[Math.max(0, Math.min(list.length - 1, i + step))]);
        else if (e.key === "Enter" && this.selected) this.selected.state === "ready" ? this.applyOne() : this.check([this.selected]);
        else return;
        e.preventDefault();
    },

    // ── Checking ─────────────────────────────────────────────
    async check(entries, retry) {
        entries = entries.filter(e => !e.applying && !["busy", "queued", "applied"].includes(e.state));
        if (!entries.length) return;
        for (let entry of entries) {
            entry.retryError = null;
            entry.pendingRetry = retry;
        }
        if (this.run) {
            // Join the run already going
            this.run.queue.push(...entries); this.run.total += entries.length;
            for (let e of entries) { e.state = "queued"; this.refreshRow(e); }
            this.drawBatch(); if (entries.includes(this.selected)) this.drawDetail();
            return;
        }
        let run = this.run = { controller: new AbortController(), queue: [...entries], done: 0, total: entries.length, cost: 0 };
        for (let e of entries) { e.state = "queued"; e.error = null; this.refreshRow(e); }
        this.drawBatch();
        let worker = async () => {
            let entry;
            while ((entry = run.queue.shift())) {
                let retry = entry.pendingRetry;
                delete entry.pendingRetry;
                if (run.controller.signal.aborted) { entry.state = entry.result ? "ready" : null; this.refreshRow(entry); continue; }
                let attempt = { guidance: retry?.guidance, exchanges: [] };
                entry.state = "busy"; entry.stage = null;
                this.refreshRow(entry);
                if (entry === this.selected) this.drawDetail();
                try {
                    entry.result = await MF.Engine.analyse(entry.item, {
                        win: window, signal: run.controller.signal, retry,
                        onDocument: (doc) => { entry.pageCount = doc.pageCount; },
                        onExchange: (turn) => {
                            if (!attempt.exchanges.length) (entry.conversation ||= []).push(attempt);
                            attempt.exchanges.push(turn);
                        },
                        onStage: (s) => { entry.stage = s; this.refreshRow(entry); if (entry === this.selected) this.drawDetail(); },
                    });
                    if (retry && entry.typeChoice && entry.result.newType) MF.Engine.retype(entry.result, entry.typeChoice);
                    else entry.typeChoice = null;
                    let edits = retry && entry.choices ? new Map([...entry.choices].filter(([, choice]) => choice.edited)) : null;
                    entry.choices = this.choicesFor(entry.result, edits);
                    if (retry && entry.reply) { entry.reply.guidance = ""; attempt.completed = true; }
                    run.cost += entry.result.cost;
                    entry.state = "ready";
                }
                catch (e) {
                    if (e instanceof MF.Stopped) entry.state = entry.result ? "ready" : null;
                    else {
                        Zotero.logError(e);
                        if (retry && entry.result) { entry.state = "ready"; entry.retryError = e.message; }
                        else { entry.state = "error"; entry.error = e.message; }
                    }
                }
                run.done++;
                this.refreshRow(entry);
                if (entry === this.selected) {
                    this.drawDetail();
                    this.showFirstEvidence();
                    if (retry) $("detail").querySelector(".reply")?.scrollIntoView({ block: "nearest" });
                }
                this.drawBatch();
            }
        };
        await Promise.all(Array.from({ length: Math.min(3, entries.length) }, worker));
        this.run = null;
        this.drawBatch();
        if (entries.length > 1 && !run.controller.signal.aborted) {
            this.toast(`Checked ${plural(run.done, "item")}` + (run.cost ? ` for $${run.cost.toFixed(4)}` : ""));
        }
    },

    previewTidy(entries) {
        for (let entry of entries) {
            entry.result = MF.Engine.tidy(entry.item);
            entry.choices = this.choicesFor(entry.result);
            entry.state = "ready";
        }
        this.drawQueue(); this.drawDetail();
    },

    drawBatch() {
        let box = $("batch");
        if (this.run) {
            box.replaceChildren(h("progress", { max: this.run.total, value: String(this.run.done), "aria-label": "Items checked" }),
                h("button", { onclick: () => { this.run?.controller.abort(); } }, `Stop (${this.run.done} of ${this.run.total} checked)`));
            return;
        }
        let ready = this.entries.filter(e => e.state === "ready" && this.changes(e).length);
        let todo = this.visible().filter(e => !e.state || e.state === "error").slice(0, 25);
        let next = todo.length && h("button", { class: ready.length ? null : "primary", onclick: () => this.check(todo) },
            todo.length === 1 ? "Check 1 item" : `Check the ${ready.length ? "next" : "top"} ${todo.length} items`);
        let tidy = this.filter === "tidy" && this.visible().filter(e => !e.state);
        if (tidy?.length) {
            next = h("button", { class: ready.length ? null : "primary", onclick: () => this.previewTidy(tidy) }, `Preview ${plural(tidy.length, "quick tidy", "quick tidies")}`);
        }
        let apply = ready.length > 1 && h("button.primary", { onclick: () => this.applyAll(ready) }, `Apply ticked changes to ${ready.length} items`);
        box.replaceChildren(...[apply, next].filter(Boolean));
        box.hidden = !apply && !next;
    },

    // What's ticked and typed for each row. Your own edits survive a change of type.
    choicesFor(result, old) {
        let rows = [...result.proposals, ...(result.manual || [])];
        return new Map(rows.map((p) => {
            let kept = old?.get(p.field);
            return [p.field, kept && (kept.edited || kept.touched) && (p.status !== "manual" || kept.edited) ? kept : { on: p.ticked, value: p.value }];
        }));
    },

    // ── Proposed changes ─────────────────────────────────────
    drawDetail() {
        let box = $("detail"), entry = this.selected;
        if (!entry) {
            box.replaceChildren(h("div.empty", null, h("h2", null, this.entries.length ? "Nothing selected" : "All tidy"),
                h("p", null, this.entries.length ? "Choose an item on the left." : `Looked at ${plural(this.total, "item")} and found nothing to fix.`)));
            return;
        }
        let { item, result } = entry;
        let type = item.isAttachment() ? null : Zotero.ItemTypes.getName(item.itemTypeID);
        let about = [type ? MF.Fields.typeLabel(type) : "PDF without a parent item", item.firstCreator, type && MF.Text.year(item.getField("date", true, true))].filter(Boolean).join(" · ");
        let scroll = h("div.scroll", null, h("h1", null, this.name(entry)),
            h("p.about", null, about, "  ", h("button.link", { onclick: () => this.reveal(item) }, "Show in library")));
        let actions = h("div.actions");

        if (entry.state === "ready") {
            if (result.newType) {
                let choice = entry.typeChoice || result.newType;
                scroll.append(h("p.about", null, "New item type: ", h("select", { "aria-label": "New item type", onchange: (e) => { entry.typeChoice = e.target.value; this.retype(entry, e.target.value); } },
                    Object.keys(MF.Fields.TYPES).map(t => h("option", { value: t, selected: t === choice }, MF.Fields.typeLabel(t))))));
            }
            if (result.record) scroll.append(h("p.about", null, h("span.badge." + (result.record.loose ? "check" : "verified"), null, result.record.label)));
            if (result.proposals.length) scroll.append(h("div.changes", null, result.proposals.map(p => this.drawChange(entry, p))));
            else scroll.append(h("p.about", { style: "margin-top:18px" }, "No better values were found for this item."));
            if (result.manual?.length) {
                scroll.append(h("h2.section", null, "Nothing suggested for these"), h("p.about", null, "Type to fill in or correct them."),
                    h("div.changes", null, result.manual.map(p => this.drawChange(entry, p))));
            }
            if (result.rejected.length) {
                scroll.append(h("details.rejected", null, h("summary", null, `${plural(result.rejected.length, "answer")} from the model rejected`),
                    result.rejected.map(r => h("div", null, h("b", null, MF.Fields.label(r.field) + ": "), h("s", null, r.value.slice(0, 200)), ` ${r.note}.`))));
            }
            let notes = [...result.notes, result.usedModel && `Read by ${result.usedModel}` + (result.cost ? ` for $${result.cost.toFixed(5)}` : "")].filter(Boolean);
            if (notes.length) scroll.append(h("div.notes", null, notes.map(n => h("div", null, n))));
            let n = this.changes(entry).length;
            actions.append(h("button.primary", { disabled: !n, onclick: () => this.applyOne() }, this.applyLabel(entry, n)),
                h("button", { onclick: () => { entry.state = null; this.check([entry]); } }, "Check again"));
        }
        else {
            if (entry.issues.length) scroll.append(h("ul.issues", null, entry.issues.map(i => h("li", null, i.text))));
            if (entry.state === "error") scroll.append(h("div.notes", { role: "alert" }, entry.error));
            if (entry.state === "applied") scroll.append(h("p.about", { style: "margin-top:14px" }, "Changes applied."));
            else if (["busy", "queued"].includes(entry.state)) scroll.append(h("p.about", { style: "margin-top:14px" }, (entry.stage || "Waiting") + "…"));
            if (entry.state !== "applied") {
                actions.append(h("button.primary", { disabled: ["busy", "queued"].includes(entry.state), onclick: () => this.check([entry]) }, entry.state === "error" ? "Try again" : "Check this item"));
            }
        }
        if (entry.conversation?.length || entry.pageCount) scroll.append(this.drawConversation(entry));
        actions.append(h("span.grow"));
        if (entry.state !== "applied" && !this.source.itemIDs) {
            actions.append(h("button.quiet", { title: "Stop suggesting this item", onclick: () => this.dismiss(entry) }, "Hide"));
        }
        let top = box.querySelector(".scroll")?.scrollTop, same = box.dataset.item === String(item.id);
        box.replaceChildren(scroll, actions);
        box.dataset.item = item.id;
        if (same && top) scroll.scrollTop = top;
    },

    drawConversation(entry) {
        let section = h("section.conversation", { "aria-label": "Model conversation" }, h("h2", null, "Model conversation"));
        let history = entry.conversation || [];
        for (let attempt of history) {
            if (attempt.guidance) section.append(h("div.chat-bubble.guidance", null, h("b", null, "You"), h("p", null, attempt.guidance)));
            for (let turn of attempt.exchanges) section.append(this.drawExchange(turn));
        }
        if (entry.state !== "applied" && entry.pageCount) section.append(this.drawReply(entry));
        return section;
    },

    drawExchange(turn) {
        let provider = MF.LLM.PROVIDERS[turn.provider].label;
        let messages = turn.request.messages || [];
        let instructions = turn.request.instructions ?? turn.request.system ?? messages.find(m => m.role === "system")?.content;
        let user = messages.find(m => m.role === "user")?.content;
        let prompt = turn.request.prompt ?? (typeof user === "string" ? user : user?.find(p => p.type === "text")?.text) ?? turn.request.document;
        let textPages = turn.pages.filter(p => p.characters > 0);
        let counts = `${plural(textPages.length, "page")} of text · ${plural(turn.pages.filter(p => p.ocr).length, "page")} OCR’d · ${plural(turn.images.length, "page image")}`;
        let sources = turn.pages.map(p => `Page ${p.number} · ${p.source} · ${p.characters ? plural(p.characters, "character") : "no text"}${p.clipped ? " (truncated)" : ""}`);
        let request = h("details", { open: turn.open, ontoggle: (e) => { turn.open = e.currentTarget.open; } });
        request.append(...[h("summary", null, "Prompt and page inputs"), h("b", null, "Instructions"), h("pre", null, instructions),
            h("b", null, "Prompt"), h("pre", null, prompt),
            turn.request.note && h("p.note", null, turn.request.note),
            sources.length && h("ul", null, sources.map(line => h("li", null, line))),
            turn.images.length && h("div.chat-images", null, turn.images.map(({ data, number }) =>
                h("figure", null, h("img", { src: "data:image/jpeg;base64," + data, alt: `Page ${number}`, loading: "lazy" }), h("figcaption", null, `Page ${number}`)))),
            this.requestDetails(turn)].filter(Boolean));
        let sent = h("div.chat-bubble.sent", null, h("b", null, "Sent to " + provider + (turn.model ? ` · ${turn.model}` : "")),
            h("div.note", null, counts), request);
        let response = turn.response;
        let message = typeof response === "string" ? response : response?.content ?? response;
        let raw = Array.isArray(message) && message.every(b => b.type === "text") ? message.map(b => b.text).join("")
            : typeof message === "string" ? message : message === undefined ? "" : JSON.stringify(message, null, 2);
        let other = response && !Array.isArray(response) && typeof response === "object" && typeof response.content === "string"
            ? Object.fromEntries(Object.entries(response).filter(([key]) => !["role", "content"].includes(key))) : null;
        return h("div.chat-exchange", null, sent,
            h("div.chat-bubble.received", null, h("b", null, "Model response"),
                raw && h("pre", null, raw), other && Object.keys(other).length ? h("pre", null, JSON.stringify(other, null, 2)) : null,
                turn.error && h("div.note", null, turn.error),
                !raw && !turn.error && h("div.note", null, response === undefined ? "Waiting for response" : "Empty response")));
    },

    requestDetails(turn) {
        let details = h("details", null, h("summary", null, "Exact request JSON"));
        details.addEventListener("toggle", () => {
            if (details.open && !details.querySelector("pre")) details.append(h("pre", null, JSON.stringify(turn.request, null, 2)));
        });
        return details;
    },

    drawReply(entry) {
        let configured = Object.keys(MF.LLM.PROVIDERS).filter(id =>
            id === "apple" ? MF.Apple.supported : id === "custom" || MF.Prefs.hasKey(id));
        let last = entry.conversation?.at(-1)?.exchanges.at(0);
        let provider = last?.provider || MF.LLM.provider;
        if (!configured.includes(provider)) provider = configured.find(p => p !== "custom" || MF.LLM.model(p)) || configured[0];
        let model = last?.provider === provider ? last.model : MF.LLM.model(provider);
        let defaultPages = MF.Pdf.defaultPages(entry.pageCount);
        let reply = entry.reply ||= { provider, model, pageCount: defaultPages, images: !!last?.images.length, reOCR: false, guidance: "" };
        if (!configured.includes(reply.provider)) Object.assign(reply, { provider, model });
        let busy = ["busy", "queued"].includes(entry.state);
        let capabilities = MF.LLM.knownImageSupport(reply), ocr = this.ocrStatus;
        let limit = Math.min(entry.pageCount, MF.Pdf.MAX_RETRY_PAGES);
        reply.pageCount = Math.min(reply.pageCount, limit);
        let models = MF.LLM.cachedModels(reply.provider);
        let ids = [...new Set([reply.model, MF.LLM.model(reply.provider), ...models.map(m => m.id)].filter(Boolean))];
        let selectModel = h("select", { "aria-label": "Retry model", disabled: busy, value: reply.model, onchange: (e) => {
            reply.model = e.target.value; this.drawDetail();
        } }, h("option", { value: "" }, "Choose a model"), ids.map(id => h("option", { value: id }, id)));
        selectModel.value = reply.model;
        let selectProvider = h("select", { "aria-label": "Retry provider", disabled: busy, onchange: (e) => {
            reply.provider = e.target.value; reply.model = MF.LLM.model(reply.provider); reply.listStatus = ""; this.drawDetail();
        } }, configured.map(id => h("option", { value: id }, MF.LLM.PROVIDERS[id].label)));
        selectProvider.value = reply.provider;
        return h("form.reply", { onsubmit: (e) => {
            e.preventDefault();
            if (!reply.model || busy) return;
            let { provider, model, pageCount, images, reOCR, guidance } = reply;
            let priorGuidance = entry.conversation?.filter(attempt => attempt.completed && attempt.guidance)
                .map(attempt => attempt.guidance).join("\n").slice(-600);
            this.check([entry], { selection: { provider, model }, pageCount, images: images && capabilities !== false,
                reOCR: reOCR && !!ocr?.name, guidance: guidance.trim(), earlier: entry.result?.answers?.data, priorGuidance });
        } },
        entry.retryError && h("p.note", { role: "alert" }, entry.retryError),
        h("label", null, "Reply to guide another check", h("textarea", { rows: 3, maxlength: 1500, value: reply.guidance,
            disabled: busy, oninput: (e) => { reply.guidance = e.target.value; } })),
        h("div.reply-models", null, selectProvider, selectModel,
            h("button", { type: "button", disabled: busy || reply.loading || reply.provider === "apple", onclick: async () => {
                let provider = reply.provider;
                reply.loading = true; reply.listStatus = "Loading models…"; this.drawDetail();
                try {
                    let models = await MF.LLM.listModels(provider);
                    if (reply.provider === provider) reply.listStatus = models.length ? "" : "This provider returned no models";
                }
                catch (e) { if (reply.provider === provider) reply.listStatus = e.message; }
                finally { reply.loading = false; if (entry === this.selected) this.drawDetail(); }
            } }, "List models")),
        reply.listStatus && h("div.note", { role: "status" }, reply.listStatus),
        h("div.reply-options", null,
            h("label", null, "First ", h("select", { "aria-label": "Number of PDF pages to read", disabled: busy,
                onchange: (e) => { reply.pageCount = Number(e.target.value); } },
                Array.from({ length: limit }, (_, i) => h("option", { value: i + 1, selected: i + 1 === reply.pageCount },
                    `${plural(i + 1, "page")}${i + 1 === defaultPages ? " (default)" : ""}`)))),
            h("label", null, h("input", { type: "checkbox", checked: reply.images && capabilities !== false, disabled: busy || capabilities === false,
                onchange: (e) => { reply.images = e.target.checked; if (reply.images) reply.reOCR = false; this.drawDetail(); } }),
                " Send page images" + (capabilities === false ? " (unsupported)" : capabilities === null ? " (model support unknown)" : "")),
            h("label", null, h("input", { type: "checkbox", checked: reply.reOCR && !!ocr?.name, disabled: busy || !ocr?.name,
                onchange: (e) => { reply.reOCR = e.target.checked; if (reply.reOCR) reply.images = false; this.drawDetail(); } }),
                " Re-OCR pages from scratch" + (ocr?.name ? ` (${ocr.name})` : "")),
            !ocr?.name && h("div.note", null, ocr?.reason || "Checking OCR availability…")),
        h("button", { type: "submit", disabled: busy || !reply.model }, "Run model again"));
    },

    drawChange(entry, p) {
        let choice = entry.choices.get(p.field), id = "c-" + p.field;
        let people = p.field === "creators", manual = p.status === "manual";
        let text = choice.text ?? (people ? MF.Engine.creatorLines(choice.value).join("\n") : MF.Engine.display(p.field, choice.value));
        let update = () => {
            row.classList.toggle("on", choice.on);
            box.checked = choice.on;
            let n = this.changes(entry).length, button = $("detail").querySelector(".actions .primary");
            button.disabled = !n;
            button.textContent = this.applyLabel(entry, n);
            this.refreshRow(entry); this.drawBatch();
        };
        let box = h("input", { type: "checkbox", id, checked: choice.on, disabled: manual && !choice.edited, onchange: () => {
            choice.on = box.checked; choice.touched = true;
            if (p.field === "itemType") this.retype(entry, choice.on ? p.value : null);
            else update();
        } });
        const LABEL = { verified: "Verified", found: p.where ? `On page ${p.where.page}` : "In the PDF", file: "File Metadata", check: "Please check", tidy: p.field === "language" ? "Inferred" : "Tidy-up", model: "Model Suggestion", manual: p.fills ? "Empty" : "Unchanged" };
        let label = choice.edited ? "Edited by you" : LABEL[p.status], kind = choice.edited ? "edited" : p.status;
        let badge = p.where && !choice.edited
            ? h("button.badge." + kind, { title: "Show this on the page", onclick: () => this.showEvidence(p) }, label)
            : h("span.badge." + kind, null, label);
        let editable = p.field !== "itemType";
        let value = editable
            ? h("textarea.new", { rows: "1", "aria-label": p.label, value: text, onfocus: () => this.showEvidence(p, true),
                placeholder: people ? 'Surname, given names or "Organisation"' : manual ? "Type here" : undefined,
                oninput: () => {
                    choice.text = value.value;
                    choice.value = people ? MF.Engine.parseCreators(value.value, this.typeNow(entry), Array.isArray(p.value) ? p.value : []) : value.value.trim();
                    choice.on = !!choice.value.length; choice.edited = true; box.disabled = false;
                    if (people) reading.lastElementChild.textContent = this.readBack(choice.value);
                    badge.textContent = "Edited by you"; badge.className = "badge edited"; update();
                } })
            : h("div.new", null, text);
        let reading = people && h("div.note", null,
            h("div", null, 'One creator per line. Use surname, given names for people and double quotes for a single-field name.'),
            h("div", { "aria-live": "polite" }, choice.edited ? this.readBack(choice.value) : ""));
        let old = !p.fills && !manual && h("div.old" + (p.field === "abstractNote" ? ".long" : ""), null, MF.Engine.display(p.field, p.now));
        let row = h("div.change", { "data-field": p.field }, box,
            h("div.head", null, h("label", { htmlFor: id }, p.label), badge),
            old, value, reading, p.note && h("div.note", null, p.note));
        row.classList.toggle("on", choice.on);
        return row;
    },

    // How typed-in creators were understood
    readBack(list) {
        if (!list.length) return "";
        return "Will save " + list.map(c => c.fieldMode === 1 ? `${c.lastName} (one name)` : `${c.firstName} / ${c.lastName}`).join("; ");
    },

    // Rebuild the proposals for another item type, keeping what you've decided.
    retype(entry, type) {
        if (entry.result.ctx) {
            MF.Engine.retype(entry.result, type);
            entry.choices = this.choicesFor(entry.result, entry.choices);
        }
        this.drawDetail(); this.refreshRow(entry); this.drawBatch();
    },

    // The item type as currently chosen
    typeNow(entry) {
        if (entry.result.newType) return entry.typeChoice || entry.result.newType;
        let change = entry.choices.get("itemType");
        return change?.on ? change.value : entry.result.ctx.original;
    },

    changes(entry) {
        if (!entry.result || entry.state !== "ready") return [];
        let list = [...entry.result.proposals, ...(entry.result.manual || [])]
            .filter((p) => { let c = entry.choices.get(p.field); return c.on && c.value?.length && (p.status !== "manual" || c.edited); })
            .map(p => ({ field: p.field, value: entry.choices.get(p.field).value }));
        if (entry.result.newType) {
            // A new parent item needs a title before it can be made
            if (!list.some(c => c.field === "title")) return [];
            list.unshift({ field: "itemType", value: entry.typeChoice || entry.result.newType });
        }
        return list;
    },

    applyLabel(entry, n) {
        if (n) return `Apply ${plural(n, "change")}`;
        return entry.result.newType && [...entry.choices.values()].some(c => c.on) ? "Tick a title first" : "Nothing ticked";
    },

    async _apply(entry, batch) {
        let changes = this.changes(entry);
        if (entry.applying || !changes.length) return false;
        entry.applying = true;
        try {
            entry.item = await MF.Engine.apply(entry.result, changes, batch);
            entry.state = "applied";
            entry.issues = [];
            this.refreshRow(entry);
            return true;
        }
        finally { entry.applying = false; }
    },

    async applyOne() {
        let entry = this.selected;
        if (!this.changes(entry).length) return;
        let list = this.visible(), next = list[list.indexOf(entry) + 1];
        try {
            if (!(await this._apply(entry))) return;
            this.toast("Changes applied");
            this.drawUndo(); this.drawBatch();
            this.select(next || entry);
            $("rows").focus();
        }
        catch (e) { Zotero.logError(e); this.toast("Couldn't apply: " + e.message); }
    },

    async applyAll(entries) {
        let batch = Date.now().toString(36), done = 0, failed = 0;
        for (let entry of entries) {
            try { if (await this._apply(entry, batch)) done++; }
            catch (e) { Zotero.logError(e); failed++; entry.state = "error"; entry.error = "Couldn't apply: " + e.message; this.refreshRow(entry); }
        }
        this.drawUndo(); this.drawBatch(); this.drawDetail();
        this.toast(`Updated ${plural(done, "item")}` + (failed ? `. ${plural(failed, "item")} couldn't be updated` : ""));
    },

    async undo() {
        try {
            let n = await MF.Engine.undo();
            this.toast(n ? `Put back ${plural(n, "item")}` : "Nothing to put back");
            this.drawUndo();
            await this.scan();
        }
        catch (e) { Zotero.logError(e); this.toast("Couldn't undo: " + e.message); }
    },

    async drawUndo() { $("undo").hidden = !(await MF.State.load()).history.length; },

    async dismiss(entry) {
        let state = await MF.State.load(), list = this.visible();
        let next = list[list.indexOf(entry) + 1] || list[list.indexOf(entry) - 1];
        state.dismissed[MF.State.key(entry.item)] = 1;
        await MF.State.save();
        this.entries = this.entries.filter(e => e !== entry);
        this.selected = null;
        this.drawQueue();
        this.select(next);
    },

    reveal(item) {
        let tab = [...MF.tabs].find(t => t.browser.contentWindow === window);
        tab.window.Zotero_Tabs.selectLibraryTab();
        tab.window.ZoteroPane.selectItem(item.id);
    },

    // ── The page ─────────────────────────────────────────────
    closePDF() { this.pdf?.loadingTask?.destroy(); this.pdf = null; this.pageNumber = 1; },

    async openPDF() {
        let request = ++this.pageRequest;
        this.closePDF();
        let attachment = this.selected && MF.Health.pdf(this.selected.item);
        this.pageError = this.selected && !attachment ? "This item has no PDF." : null;
        if (attachment) {
            this.drawPage("Opening the PDF…");
            try {
                let pdf = await MF.Pdf.open(window, attachment);
                if (request !== this.pageRequest) { pdf.loadingTask.destroy(); return; }
                this.pdf = pdf;
            }
            catch (e) { if (request !== this.pageRequest) return; this.pageError = e.message; }
        }
        if (this.selected?.state === "ready") this.showFirstEvidence();
        else await this.drawPage();
    },

    async drawPage(message) {
        let box = $("page");
        if (!this.pdf) {
            box.replaceChildren(h("div.empty", null, h("p", null, message || this.pageError || "")));
            return;
        }
        let n = this.pageNumber, count = this.pdf.numPages, pdf = this.pdf;
        let go = d => { this.pageNumber = Math.max(1, Math.min(count, n + d)); this.active = null; this.drawPage(); };
        let width = Math.max(240, Math.min(box.clientWidth - 34, 1000));
        let token = this._drawing = {};
        let canvas;
        try { canvas = await MF.Pdf.render(window, pdf, n, width * window.devicePixelRatio); }
        catch (e) {
            if (pdf !== this.pdf) return;
            Zotero.logError(e);
            box.replaceChildren(h("div.empty", null, h("p", null, "Couldn't draw this page.")));
            return;
        }
        if (token !== this._drawing || pdf !== this.pdf) return;
        let sheet = h("div.sheet", { style: `width:${width}px` }, canvas);
        let where = this.active?.where;
        if (where?.page === n) {
            let page = this.selected.result.doc.pages.find(p => p.number === n), k = 100 / page.width, v = 100 / page.height;
            for (let r of where.rects) sheet.append(h("div.mark", { style: `left:${r.x * k}%;top:${r.y * v}%;width:${r.w * k}%;height:${r.h * v}%` }));
        }
        let wrap = h("div.sheetwrap", null, sheet);
        box.replaceChildren(h("div.pager", null,
            h("button", { disabled: n <= 1, "aria-label": "Previous page", onclick: () => go(-1) }, "‹"),
            h("span", null, `Page ${n} of ${count}`),
            h("button", { disabled: n >= count, "aria-label": "Next page", onclick: () => go(1) }, "›"), h("span.grow"),
            h("button.quiet", { onclick: () => Zotero.Reader.open(MF.Health.pdf(this.selected.item).id, { pageIndex: n - 1 }) }, "Open PDF")), wrap);
        sheet.querySelector(".mark")?.scrollIntoView({ block: "center" });
    },

    showEvidence(p, quiet) {
        for (let el of $("detail").querySelectorAll(".change")) el.classList.toggle("active", el.dataset.field === p.field);
        if (!p.where) return;
        if (quiet && this.active === p) return;
        this.active = p;
        this.pageNumber = p.where.page;
        return this.drawPage();
    },

    showFirstEvidence() {
        let result = this.selected?.result;
        let p = result?.proposals.find(x => x.field === "title" && x.where)
            || (result?.titleWhere && { field: null, where: result.titleWhere }) || result?.proposals.find(x => x.where);
        return p ? this.showEvidence(p) : this.drawPage();
    },

    // ── Odds and ends ────────────────────────────────────────
    async refreshOCR() {
        this.ocrStatus = await MF.OCR.status();
        if (this.selected) this.drawDetail();
    },

    async drawModel() {
        let p = MF.LLM.provider, ready = await MF.LLM.ready();
        let name = !p ? "Choose a model" : p === "none" ? "Registries only" : p === "apple" ? "Apple Intelligence" : MF.LLM.model() || MF.LLM.PROVIDERS[p].label;
        $("model").textContent = name + (p && p !== "none" && !ready.ok ? " (not ready)" : "");
        $("model").title = (ready.ok ? "" : ready.reason + ". ") + "Settings";
    },

    toast(text) {
        $("toast").textContent = text;
        $("toast").classList.add("show");
        clearTimeout(this._toast);
        this._toast = setTimeout(() => $("toast").classList.remove("show"), 4000);
    },
};
window.App = App;
window.addEventListener("load", () => App.init().catch(e => { Zotero.logError(e); document.getElementById("detail").textContent = "Something went wrong: " + e.message; }));
window.addEventListener("unload", () => App.stop());
