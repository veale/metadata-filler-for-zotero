/* global MF, Zotero, IOUtils */
"use strict";

// Where a PDF came from, according to the file itself: the address Zotero saved
// with the attachment, addresses embedded by the publisher, and the record
// macOS keeps for downloads (Zotero drops that one when it copies a file into
// its storage, so in practice it helps with linked files). These are facts about the file, not guesses.
MF.Source = {
    // Returns [{ url, via }], most trustworthy first.
    async gather(attachment, doc) {
        let out = [];
        let add = (url, via) => {
            url = String(url || "").trim();
            if (/^(https?:\/\/|www\.)\S+$/i.test(url) && !out.some(s => s.url === url)) out.push({ url: url.replace(/^www\./i, "https://www."), via });
        };
        add(attachment.getField("url"), "Zotero's record of the attachment");
        for (let url of doc?.embedded.urls || []) add(url, "the PDF's own metadata");
        if (Zotero.isMac) {
            let path = await attachment.getFilePathAsync();
            for (let url of path ? await this.whereFroms(path) : []) add(url, "the Mac's record of the download");
        }
        return out;
    },

    // Embedded properties that say where a file is from. Others hold addresses
    // too (licences, ORCID, software), so only these are read.
    embedded(info, metadata) {
        let values = ["prism:url", "dc:source", "dc:identifier", "prism:doi", "pdfx:doi", "pdfx:url", "xmp:baseurl"].map(k => metadata?.get(k));
        for (let [k, v] of Object.entries({ ...info, ...info?.Custom })) {
            if (/^(wps-)?(article)?(doi|url|source|sourceurl|arxivid|weblink)$/i.test(k)) values.push(/^arxivid$/i.test(k) && !/arxiv/i.test(v) ? "arXiv:" + v : v);
        }
        return values.flat().filter(v => typeof v === "string" && v.trim());
    },

    // com.apple.metadata:kMDItemWhereFroms is a binary property list of strings
    async whereFroms(path) {
        try { return this.plistStrings(await IOUtils.getMacXAttr(path, "com.apple.metadata:kMDItemWhereFroms")); }
        catch (e) { return []; }
    },

    plistStrings(bytes) {
        let n = bytes.length, out = [];
        if (n < 40 || String.fromCharCode(...bytes.slice(0, 6)) !== "bplist") return out;
        let int = (at, size) => { let v = 0; for (let i = 0; i < size; i++) v = v * 256 + bytes[at + i]; return v; };
        let offsetSize = bytes[n - 26], count = int(n - 24, 8), table = int(n - 8, 8);
        for (let i = 0; i < Math.min(count, 50); i++) {
            let at = int(table + i * offsetSize, offsetSize), kind = bytes[at] >> 4, length = bytes[at] & 15;
            if (kind !== 5 && kind !== 6) continue;
            at++;
            if (length === 15) { let size = 1 << (bytes[at] & 15); length = int(at + 1, size); at += 1 + size; }
            let s = "";
            for (let k = 0; k < length && at < n; k++, at += kind - 4 === 2 ? 2 : 1) s += String.fromCharCode(kind === 6 ? int(at, 2) : bytes[at]);
            out.push(s);
        }
        return out;
    },

    // Identifiers written into an address, e.g. …/doi/pdf/10.1080/123?download=true
    identifiers(url) {
        let s = url;
        try { s = decodeURIComponent(url); } catch (e) {}
        let doi = null;
        for (let part of s.split(/[?&#=]/)) {
            doi ||= MF.Text.cleanDOI(part)?.replace(/(\/(e?pdf|pdfdirect|full(-?text)?|abstract|download|html|meta))+$/i, "")
                .replace(/(v\d+)?(\.full(-text)?)?(\.pdf|\.html?|\.full)$/i, "");
        }
        let nature = s.match(/nature\.com\/articles\/([a-z]*\d[\w-]+)/i);
        return { DOI: doi || (nature && "10.1038/" + nature[1].replace(/\.pdf$/i, "")) || null, arXiv: MF.Text.findArXiv(s) };
    },

    // An address fit to store in a library, or null. Drops private and temporary
    // ones, which would be dead links or could give away an account.
    clean(url) {
        try { url = Zotero.Proxies?.proxyToProper(url) || url; } catch (e) {}
        let u;
        try { u = new URL(url); } catch (e) { return null; }
        let host = u.hostname.toLowerCase();
        if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
        if (!/\.[a-z][a-z\d-]+$/.test(host) || /\.(local|internal|lan|home|corp)$/.test(host) || /proxy/.test(host)) return null;
        if (/(^|\.)(mail|webmail|outlook|drive|docs|dropbox|dropboxusercontent|googleusercontent|sharepoint|onedrive|1drv|icloud|slack|slack-edge|whatsapp|wetransfer|box|teams|moodle|notion)\.[a-z.]+$/.test(host)) return null;
        if (/^(www\.|scholar\.)?(google|bing|duckduckgo|ecosia|yahoo)\./.test(host)) return null;
        if (/(^|[?&;])(x-amz-[\w-]*|x-goog-[\w-]*|awsaccesskeyid|[\w-]*token|[\w-]*signature|sig|auth\w*|expires|session\w*|sid|jsessionid|key|api_?key|hmac|ticket|code|password)=/i.test(u.search + ";" + u.pathname.split(";").slice(1).join(";"))) return null;
        if (u.pathname === "/" && !u.search) return null;
        for (let k of [...u.searchParams.keys()]) if (/^(utm_\w+|fbclid|gclid)$/i.test(k)) u.searchParams.delete(k);
        u.hash = "";
        return u.href;
    },
};
