/* global MF, Zotero, IOUtils, PathUtils, Services, ChromeUtils */
"use strict";

// The bundled macOS helper: Apple Intelligence and on-device text recognition.
MF.Apple = {
    _install: null,
    _probe: null,
    _queue: Promise.resolve(),

    get supported() {
        return Zotero.isMac && Services.appinfo.XPCOMABI.startsWith("aarch64")
            && parseInt(Services.sysinfo.getProperty("version")) >= 25;   // Darwin 25 = macOS 26
    },

    _path() {
        return this._install ||= (async () => {
            let dir = PathUtils.join(Zotero.Profile.dir, "metadata-filler-for-zotero");
            let path = PathUtils.join(dir, "mf-helper-" + MF.version);
            let response = await fetch(MF.rootURI + "bin/mf-helper").catch(() => null);
            if (!response?.ok) throw new Error("This build doesn't include the Mac helper");
            let bytes = new Uint8Array(await response.arrayBuffer());
            let current = await IOUtils.read(path).catch(() => null);
            if (!current || current.length !== bytes.length || current.some((b, i) => b !== bytes[i])) {
                await IOUtils.makeDirectory(dir, { ignoreExisting: true });
                await IOUtils.write(path, bytes, { tmpPath: path + ".tmp" });
            }
            await IOUtils.setPermissions(path, 0o755);
            return path;
        })().catch((e) => { this._install = null; throw e; });
    },

    async _run(request, signal, timeout = 120000) {
        if (signal?.aborted) throw new MF.Stopped();
        const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
        let proc = await Subprocess.call({ command: await this._path(), arguments: [] });
        let killed = false;
        let kill = () => { killed = true; proc.kill(500); };
        let timer = setTimeout(kill, timeout);
        signal?.addEventListener("abort", kill, { once: true });
        try {
            await proc.stdin.write(JSON.stringify(request));
            await proc.stdin.close();
            let out = "", chunk;
            while ((chunk = await proc.stdout.readString())) out += chunk;
            await proc.wait();
            if (signal?.aborted) throw new MF.Stopped();
            if (killed) throw new Error("Apple's model took too long");
            let data;
            try { data = JSON.parse(out); }
            catch (e) { throw new Error("The Mac helper stopped unexpectedly"); }
            if (data.error) throw Object.assign(new Error(data.error), { code: data.code });
            return data;
        }
        finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", kill);
        }
    },

    // { available, reason }
    async probe(refresh) {
        if (!this.supported) return { available: false, reason: "Needs an Apple silicon Mac with macOS 26 or later" };
        if (refresh) this._probe = null;
        return this._probe ||= this._run({ cmd: "probe" }, null, 15000)
            .catch(e => ({ available: false, reason: e.message }));
    },

    // One at a time: the system model rejects parallel requests.
    extract(request, signal) {
        let run = this._queue.then(() => this._run({ cmd: "extract", ...request }, signal));
        this._queue = run.catch(() => {});
        return run;
    },

    // Recognise text in a page image. Returns lines with 0–1 boxes from the top left.
    async ocr(pngBytes, signal) {
        let path = PathUtils.join(PathUtils.tempDir, `mf-page-${Zotero.Utilities.randomString(12)}.png`);
        try {
            await IOUtils.write(path, pngBytes);
            return (await this._run({ cmd: "ocr", path }, signal, 60000)).lines;
        }
        finally { await IOUtils.remove(path, { ignoreAbsent: true }); }
    },
};
