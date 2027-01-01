/* global MF, Zotero, IOUtils */
"use strict";

// Reads and draws PDFs with the copy of pdf.js that ships with Zotero's reader.
// pdf.js needs a real window, so callers pass the plugin tab's.
MF.Pdf = {
    BASE: "resource://zotero/reader/pdf/",

    async _lib(win) {
        if (!win.__pdfjs) {
            win.__pdfjs = win.importModule(this.BASE + "build/pdf.mjs").then((lib) => {
                lib.GlobalWorkerOptions.workerSrc = this.BASE + "build/pdf.worker.mjs";
                return lib;
            });
            win.__pdfjs.catch(() => { win.__pdfjs = null; });
        }
        return win.__pdfjs;
    },

    async open(win, attachment) {
        let path = await attachment.getFilePathAsync();
        if (!path) throw new Error("The PDF file isn't on this computer. Open it once in Zotero to download it");
        let lib = await this._lib(win);
        let bytes = await IOUtils.read(path);
        // The buffer must belong to the tab's window for pdf.js to accept it
        let data = new win.Uint8Array(bytes.length);
        data.set(bytes);
        try {
            return await lib.getDocument({
                data, isEvalSupported: false, verbosity: 0,
                cMapUrl: this.BASE + "web/cmaps/", cMapPacked: true,
                standardFontDataUrl: this.BASE + "web/standard_fonts/",
                wasmUrl: this.BASE + "web/wasm/", iccUrl: this.BASE + "web/iccs/",
            }).promise;
        }
        catch (e) {
            if (e.name === "PasswordException") throw new Error("This PDF is password-protected");
            if (e.name === "InvalidPDFException") throw new Error("This file is damaged or isn't really a PDF");
            throw e;
        }
    },

    async render(win, pdf, number, width) {
        let page = await pdf.getPage(number);
        let base = page.getViewport({ scale: 1 });
        let viewport = page.getViewport({ scale: width / base.width });
        let canvas = win.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        await page.render({ canvas, canvasContext: canvas.getContext("2d"), viewport, background: "#fff" }).promise;
        return canvas;
    },

    async toBytes(canvas, type = "image/png", quality) {
        let blob = await new Promise(r => canvas.toBlob(r, type, quality));
        if (!blob) throw new Error("Couldn't draw this page");
        return new Uint8Array(await blob.arrayBuffer());
    },

    async toBase64(canvas) {
        let bytes = await this.toBytes(canvas, "image/jpeg", 0.85), binary = "";
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(binary);
    },

    MAX_RETRY_PAGES: 12,

    defaultPages(count) { return Math.min(count, count > 50 ? 6 : 3); },

    async _ocrPage(win, pdf, page, backend, signal) {
        if (signal?.aborted) throw new MF.Stopped();
        let canvas = await this.render(win, pdf, page.number, 1700);
        let lines = await MF.OCR.read(backend, await this.toBytes(canvas), canvas, signal);
        page.items = lines.filter(l => l.confidence > 0.3).map(l => ({
            str: l.text, x: l.x * page.width, y: l.y * page.height,
            w: l.w * page.width, h: l.h * page.height, eol: true,
        }));
        page.textSource = `OCR (${backend.name})`;
        page.ocr = true;
    },

    // Read the front of a PDF into the document form Evidence works on.
    async read(win, pdf, signal, { pageCount, reOCR = false } = {}) {
        let count = pdf.numPages;
        let selected = Number.isInteger(pageCount) ? Math.max(1, Math.min(pageCount, count, this.MAX_RETRY_PAGES)) : this.defaultPages(count);
        let ocr = reOCR ? await MF.OCR.status() : null;
        if (reOCR && !ocr.name) throw new Error(ocr.reason);
        let doc = { pageCount: count, pages: [], links: [], embedded: {}, scanned: false, ocr: false };

        try {
            let { info, metadata } = await pdf.getMetadata();
            doc.embedded = {
                title: MF.Text.tidy(metadata?.get("dc:title") || info?.Title),
                author: MF.Text.tidy(info?.Author),
                doi: null, arXiv: null, urls: [],
            };
            let values = MF.Source.embedded(info, metadata);
            for (let v of values) {
                let ids = MF.Source.identifiers(v);
                doc.embedded.doi ||= ids.DOI;
                doc.embedded.arXiv ||= ids.arXiv;
            }
            doc.embedded.doi ||= MF.Text.cleanDOI(info?.Subject);
            doc.embedded.urls = values.filter(v => /^(https?:|www\.)/i.test(v));
        }
        catch (e) { Zotero.debug("Metadata Filler: no embedded metadata: " + e); }

        for (let number = 1; number <= selected; number++) {
            if (signal?.aborted) throw new MF.Stopped();
            let page = await pdf.getPage(number);
            let viewport = page.getViewport({ scale: 1 });
            let { items } = reOCR ? { items: [] } : await page.getTextContent();
            let entry = {
                number, width: viewport.width, height: viewport.height,
                textSource: "PDF text layer",
                items: items.filter(i => typeof i.str === "string" && (i.str || i.hasEOL)).map((i) => {
                    // Baseline origin in page space, converted to a top-left box
                    let [x, y] = viewport.convertToViewportPoint(i.transform[4], i.transform[5]);
                    let h = Math.hypot(i.transform[2], i.transform[3]) || i.height;
                    return { str: i.str, x, y: y - h * 0.85, w: i.width, h: h * 1.1, eol: i.hasEOL };
                }),
            };
            if (reOCR) await this._ocrPage(win, pdf, entry, ocr, signal);
            doc.pages.push(entry);
            if (number <= 2) {
                for (let a of await page.getAnnotations()) if (a.url) doc.links.push({ page: number, url: a.url });
            }
        }

        // No usable text layer: recognise the pages on-device where we can.
        let letters = doc.pages.reduce((n, p) => n + p.items.reduce((m, i) => m + (i.str.match(/\p{L}/gu) || []).length, 0), 0);
        doc.scanned = letters < 80;
        if (!reOCR && doc.scanned) ocr = await MF.OCR.status();
        if (!reOCR && ocr?.name) {
            try {
                for (let page of doc.pages.slice(0, pageCount ? selected : 3)) await this._ocrPage(win, pdf, page, ocr, signal);
            }
            catch (e) {
                if (e instanceof MF.Stopped) throw e;
                Zotero.logError(e);
            }
        }
        doc.ocrName = ocr?.name;
        doc.ocr = doc.pages.some(p => p.ocr && p.items.some(i => /\p{L}/u.test(i.str)));
        doc.hasText = doc.pages.some(p => p.items.some(i => /\p{L}/u.test(i.str)));
        return MF.Evidence.index(doc);
    },
};
