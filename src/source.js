/* global MF, Zotero, IOUtils */
"use strict";

// Where a PDF came from, according to the file itself: the address Zotero saved
// with the attachment, addresses embedded by the publisher, and the record
// macOS keeps for downloads (see keepRecords). These are facts about the file, not guesses.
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

    WHERE_FROMS: "com.apple.metadata:kMDItemWhereFroms",

    // Zotero's file copy takes the contents but not the attributes macOS adds, so
    // the download record is lost on import. Put it back on the stored copy. It
    // stays on this Mac: nothing in the library changes, so nothing is synced.
    keepRecords() {
        if (!Zotero.isMac || this._original) return;
        let original = this._original = Zotero.Attachments.importFromFile;
        this._wrapped = Zotero.Attachments.importFromFile = async function (options) {
            let record = null;
            try { record = await IOUtils.getMacXAttr(Zotero.File.pathToFile(options.file).path, MF.Source.WHERE_FROMS); }
            catch (e) {}        // most files have none
            let item = await original.apply(this, arguments);
            if (record) {
                try { await IOUtils.setMacXAttr(await item.getFilePathAsync(), MF.Source.WHERE_FROMS, record); }
                catch (e) { Zotero.debug("Metadata Filler: couldn't keep the download record: " + e); }
            }
            return item;
        };
    },

    stopKeepingRecords() {
        // Leave it alone if another plugin has wrapped it since
        if (this._original && Zotero.Attachments.importFromFile === this._wrapped) Zotero.Attachments.importFromFile = this._original;
        this._original = this._wrapped = null;
    },

    // The record is a binary property list of strings
    async whereFroms(path) {
        try { return this.plistStrings(await IOUtils.getMacXAttr(path, this.WHERE_FROMS)); }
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
        let ssrn = /ssrn\.com|SSRN/.test(s) && s.match(/(?:abstract_?id=|SSRN_ID|ssrn-)(\d{5,8})/i);
        let jstor = s.match(/jstor\.org\/stable\/(?:pdf\/)?(\d{4,10})\b/i);
        doi ||= nature ? "10.1038/" + nature[1].replace(/\.pdf$/i, "") : ssrn ? "10.2139/ssrn." + ssrn[1] : jstor ? "10.2307/" + jstor[1] : null;
        return { DOI: doi || null, arXiv: MF.Text.findArXiv(s) };
    },

    // The page describing a PDF, worked out from the PDF's own address. Covers the
    // common repository systems and proceedings sites. A wrong guess does no harm:
    // the page's record is only used if it matches the PDF.
    PAGES: [
        [/\/article\/(?:download|viewFile)\/(\d+)(?:\/.*)?$/i, "/article/view/$1"],                       // Open Journal Systems
        [/^(https?:\/\/[^/]+(?:\/[a-z]+)?)\/bitstreams?\/(?:handle\/)?(\d[\d.]*\/\d+)\/.*$/i, "$1/handle/$2"],   // DSpace
        [/\/((?:id\/eprint\/)?\d+)\/\d+\/[^/]+\.pdf$/i, "/$1/"],                                        // EPrints
        [/\/((?:hal|tel|halshs|inria)-\d+)(v\d+)?\/(?:document|file\/.*)$/i, "/$1$2"],
        [/(zenodo\.org\/records?\/\d+)\/files\/.*$/i, "$1"],
        [/(openreview\.net)\/(?:pdf|attachment)\?id=/i, "$1/forum?id="],
        [/(aclanthology\.org\/[\w.-]+?)(?:v\d+)?\.pdf$/i, "$1/"],
        [/(proceedings\.mlr\.press\/v\d+\/)([\w-]+)\/\2\.pdf$/i, "$1$2.html"],
        [/((?:neurips|nips)\.cc\/.*)\/file\/(\w+)-Paper(.*)\.pdf$/i, "$1/hash/$2-Abstract$3.html"],
        [/(openaccess\.thecvf\.com\/.*)\/papers\/(.*)\.pdf$/i, "$1/html/$2.html"],
        [/(ncbi\.nlm\.nih\.gov\/(?:pmc\/)?articles\/PMC\d+)\/pdf\b.*$/i, "$1/"],
        [/(eur-lex\.europa\.eu\/legal-content\/\w\w\/)TXT\/PDF\//i, "$1ALL/"],
    ],

    // Which page to read for metadata, or null
    page(url) {
        url = this.clean(url);
        if (!url) return null;
        for (let [from, to] of this.PAGES) if (from.test(url)) return url.replace(from, to);
        return /\.pdf\b|\/e?pdf\b|\/download\b|10\.\d{4,9}\//i.test(url) ? null : url;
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
