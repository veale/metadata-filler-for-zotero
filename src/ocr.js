/* global MF, Zotero, ChromeUtils, IOUtils, PathUtils */
"use strict";

MF.OCR = {
    async status() {
        let configured = MF.Prefs.get("tesseractPath");
        if (!configured && MF.Apple.supported) {
            try {
                await MF.Apple._path();
                return { name: "Apple Vision" };
            }
            catch (e) { Zotero.debug("Metadata Filler: Apple OCR unavailable: " + e.message); }
        }
        try {
            const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
            if (!configured) configured = await Subprocess.pathSearch("tesseract").catch(() => "");
            let candidates = configured ? [configured] : [];
            if (!configured && Zotero.isMac) candidates.push("/opt/homebrew/bin/tesseract", "/usr/local/bin/tesseract");
            if (!configured && Zotero.isWin) {
                for (let [key, value] of Object.entries(Subprocess.getEnvironment())) {
                    if (/^ProgramFiles(\(x86\))?$/i.test(key) && value) {
                        candidates.push(PathUtils.join(value, "Tesseract-OCR", "tesseract.exe"));
                    }
                }
            }
            for (let path of candidates) {
                if (PathUtils.isAbsolute(path) && await IOUtils.exists(path)) return { name: "Tesseract", path };
            }
        }
        catch (e) { Zotero.debug("Metadata Filler: OCR detection failed: " + e.message); }
        return { reason: configured ? "Tesseract executable unavailable. Check its path in Settings"
            : "Install Tesseract and set its path in Settings" };
    },

    async read(backend, png, { width, height }, signal) {
        if (signal?.aborted) throw new MF.Stopped();
        if (backend.name === "Apple Vision") return MF.Apple.ocr(png, signal);

        const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
        let language = MF.Prefs.get("tesseractLanguages") || "eng";
        let path = PathUtils.join(PathUtils.tempDir, `mf-ocr-${Zotero.Utilities.randomString(12)}.png`);
        try {
            await IOUtils.write(path, png);
            if (signal?.aborted) throw new MF.Stopped();
            let proc = await Subprocess.call({ command: backend.path, arguments: [path, "stdout", "-l", language, "tsv"], stderr: "pipe" });
            let timeout = false;
            let stop = () => proc.kill(500);
            let timer = setTimeout(() => { timeout = true; stop(); }, 60000);
            signal?.addEventListener("abort", stop, { once: true });
            if (signal?.aborted) stop();
            try {
                async function readPipe(pipe) {
                    let out = "", chunk;
                    while ((chunk = await pipe.readString())) out += chunk;
                    return out;
                }
                let [tsv, error, { exitCode }] = await Promise.all([readPipe(proc.stdout), readPipe(proc.stderr), proc.wait()]);
                if (signal?.aborted) throw new MF.Stopped();
                if (timeout) throw new Error("Tesseract OCR timed out");
                if (exitCode !== 0) {
                    let reason = error.split(/\r?\n/).find(line => line.trim()) || "Exit code " + exitCode;
                    throw new Error("Tesseract OCR: " + reason);
                }
                return this._lines(tsv, width, height);
            }
            finally {
                clearTimeout(timer);
                signal?.removeEventListener("abort", stop);
            }
        }
        finally { await IOUtils.remove(path, { ignoreAbsent: true }); }
    },

    _lines(tsv, width, height) {
        let lines = new Map();
        for (let row of tsv.split(/\r?\n/)) {
            let cells = row.split("\t");
            if (cells[0] !== "5" || cells.length < 12) continue;
            let [x, y, w, h, confidence] = cells.slice(6, 11).map(Number);
            let word = cells.slice(11).join("\t").trim();
            if (!word || ![x, y, w, h, confidence].every(Number.isFinite) || confidence <= 30) continue;
            let key = cells.slice(1, 5).join("/");
            if (!lines.has(key)) lines.set(key, { words: [], left: x, top: y, right: x + w, bottom: y + h });
            let line = lines.get(key);
            line.words.push(word);
            line.left = Math.min(line.left, x);
            line.top = Math.min(line.top, y);
            line.right = Math.max(line.right, x + w);
            line.bottom = Math.max(line.bottom, y + h);
        }
        return [...lines.values()].map(line => ({
            text: line.words.join(" "), confidence: 1,
            x: line.left / width, y: line.top / height,
            w: (line.right - line.left) / width, h: (line.bottom - line.top) / height,
        }));
    },
};
