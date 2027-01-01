/* global Zotero, Services, Cc, Ci, IOUtils, PathUtils, ChromeUtils */
"use strict";

// Metadata Filler for Zotero: startup, menus and the plugin's tab.
var MF;
var chromeHandle;
const TAB_TYPE = "metadata-filler";
const FTL = "metadata-filler-for-zotero.ftl";
const SCRIPTS = ["core", "text", "language", "fields", "evidence", "apple", "ocr", "source", "pdf", "lookup", "llm", "health", "engine"];

function install() {}
function uninstall() {}

async function startup({ id, version, rootURI }) {
    // An update without a restart would otherwise keep the old stylesheet
    ChromeUtils.clearResourceCache({ types: ["stylesheet"], chrome: true });
    chromeHandle = Cc["@mozilla.org/addons/addon-manager-startup;1"].getService(Ci.amIAddonManagerStartup)
        .registerChrome(Services.io.newURI(rootURI + "manifest.json"), [["content", "metadata-filler", "ui/"]]);

    let win = Services.appShell.hiddenDOMWindow;
    MF = { id, version, rootURI, tabs: new Set() };
    let scope = {
        MF, Zotero, Services, IOUtils, PathUtils, ChromeUtils,
        fetch: win.fetch.bind(win), setTimeout: win.setTimeout.bind(win), clearTimeout: win.clearTimeout.bind(win),
        AbortSignal: win.AbortSignal, URL: win.URL, URLSearchParams: win.URLSearchParams, btoa: win.btoa.bind(win),
    };
    for (let name of SCRIPTS) Services.scriptloader.loadSubScriptWithOptions(rootURI + `src/${name}.js`, { target: scope, ignoreCache: true });

    MF.open = openTab;
    Zotero.MetadataFiller = MF;
    for (let window of Zotero.getMainWindows()) onMainWindowLoad({ window });
    registerMenus(id);
    await Zotero.uiReadyPromise;
    MF?.Source.keepRecords();
    await MF?.Prefs.migrate();
}

function shutdown() {
    MF?.Source?.stopKeepingRecords();
    for (let { window, tabID } of MF?.tabs || []) {
        try { window.Zotero_Tabs.close(tabID); } catch (e) {}
    }
    for (let window of Zotero.getMainWindows()) window.document.querySelector(`[href="${FTL}"]`)?.remove();
    delete Zotero.MetadataFiller;
    MF = null;
    chromeHandle?.destruct();
    chromeHandle = null;
}

function onMainWindowLoad({ window }) {
    window.MozXULElement.insertFTLIfNeeded(FTL);
}

function onMainWindowUnload({ window }) {
    for (let tab of [...(MF?.tabs || [])]) if (tab.window === window) MF.tabs.delete(tab);
}

function registerMenus(pluginID) {
    let usable = item => item.isRegularItem() || (item.isPDFAttachment() && !item.parentItemID);
    // A selected child attachment means its parent
    let resolve = items => [...new Set((items || []).map(i => (i.isRegularItem() ? i : i.parentItem || i)))].filter(usable);

    Zotero.MenuManager.registerMenu({
        menuID: "metadata-filler-tools", pluginID, target: "main/menubar/tools",
        menus: [{ menuType: "menuitem", l10nID: "metadata-filler-tools", icon: "chrome://metadata-filler/content/icon.svg",
            onCommand: () => openTab({}) }],
    });
    Zotero.MenuManager.registerMenu({
        menuID: "metadata-filler-items", pluginID, target: "main/library/item",
        menus: [{ menuType: "menuitem", l10nID: "metadata-filler-items", icon: "chrome://metadata-filler/content/icon.svg",
            onShowing: (event, context) => context.setVisible(resolve(context.items).length > 0),
            onCommand: (event, context) => openTab({ itemIDs: resolve(context.items).map(i => i.id) }) }],
    });
    Zotero.MenuManager.registerMenu({
        menuID: "metadata-filler-collection", pluginID, target: "main/library/collection",
        menus: [{ menuType: "menuitem", l10nID: "metadata-filler-collection", icon: "chrome://metadata-filler/content/icon.svg",
            onShowing: (event, context) => context.setVisible(!!context.collectionTreeRow?.isCollection?.()),
            onCommand: (event, context) => openTab({ collectionID: context.collectionTreeRow.ref.id }) }],
    });
}

// One tab per window. Opening it again brings it forward with the new source.
function openTab(source) {
    let window = Zotero.getMainWindow();
    let existing = [...MF.tabs].find(t => t.window === window);
    if (existing) {
        window.Zotero_Tabs.select(existing.tabID);
        existing.browser.contentWindow?.App?.setSource(source);
        return existing;
    }
    let tab = { window, source };
    let { id, container } = window.Zotero_Tabs.add({
        type: TAB_TYPE, title: "Fix Metadata", data: {}, select: true,
        onClose: () => { tab.browser.contentWindow?.App?.stop(); MF?.tabs.delete(tab); },
    });
    tab.tabID = id;
    let browser = tab.browser = window.document.createXULElement("browser");
    browser.setAttribute("type", "chrome");
    browser.setAttribute("flex", "1");
    browser.setAttribute("src", "chrome://metadata-filler/content/app.xhtml");
    container.appendChild(browser);
    MF.tabs.add(tab);
    return tab;
}
