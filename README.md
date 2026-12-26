# Metadata Filler for Zotero

Finds items in your Zotero library with missing or wrong metadata, and fixes them from registries and from the PDFs themselves. You see every change next to the page it came from before anything is saved.

Requires Zotero 11. This is an independent plugin and is not affiliated with Zotero.

## Install

1. Download the `.xpi` file from the [latest release](https://github.com/veale/metadata-filler-for-zotero/releases/latest). In Firefox, right-click it and choose **Save Link As**, or Firefox will try to install it itself.
2. In Zotero, open **Tools → Plugins**, click the gear icon and choose **Install Plugin From File**.

If you have version 1.3.7 or earlier, install 2.0 this way too. The old versions looked for updates at an address that doesn't exist, so they can't update themselves.

## Use

Choose **Tools → Fix Metadata**. The plugin opens in a tab and lists the items most worth fixing. You can also right-click items or a collection.

- **Check** an item, or the top 25, to see proposed changes.
- Click a label such as **On page 1** to see the words highlighted on the page.
- Edit, tick or untick anything, then **Apply**. **Undo last change** puts things back.
- With the list focused, the arrow keys (or J and K) move between items, and Return checks or applies.

## How it finds items

The list is made on your computer, without a model or the network. It looks for PDFs with no parent item, file names used as titles, placeholder or garbled creators, dates with no year, likely wrong item types, and missing fields that matter for that type. Worse problems come first, and recent, annotated or noted items are moved up. Small gaps, such as a missing page range, stay under their own filters.

## How it decides what to believe

Language models invent plausible details, so an answer is never used just because a model gave it.

1. **Registries first.** A DOI, arXiv ID or ISBN from the item or PDF is looked up as **Add by Identifier** does. The address a PDF was downloaded from is used too, when the PDF, Zotero's attachment or macOS records one. If none of these work, the title is searched in Crossref. A record is used only if its title, and normally an author, match the PDF or item.
2. **A model fills the gaps.** It is asked to copy what is printed, using a fixed form. Small models get simpler questions, a few fields at a time.
3. **Every answer is looked for in the PDF.** Names, numbers and titles that aren't printed there are rejected. A date is cut back to the part that is printed.

Models are never asked for URLs, DOIs, ISBNs or ISSNs. Those come only from the item, the PDF or a registry.

| Label | Meaning | Ticked for you |
|---|---|---|
| Verified | From a registry record matched to this PDF or item | Yes, if the field is empty or clearly wrong |
| On page *n* | A model's answer, found in the PDF | Yes, if the field is empty or clearly wrong |
| From the file | The address or DOI recorded in the PDF, or by Zotero or macOS when it was saved | Yes, for new items |
| Tidy-up | Follows from the item's own data | Yes |
| Please check | Plausible, but not certain | Never |

If a scanned PDF has no readable text and only a page image could be sent to a model, its answers can't be checked this way. They are all marked **Please check**.

## Models

A model is optional. Without one, registries and tidy-ups still work.

- **Apple Intelligence**: free, and nothing leaves your Mac. Needs Apple silicon, macOS 26 and Apple Intelligence turned on. The helper is included, so there is nothing to build. It is good at titles, authors and dates, and weaker at publishers.
- **OpenRouter**: one key for many models. Settings lists those that can fill in the form, with an estimated price per 100 PDFs, and marks the best value.
- **OpenAI, Anthropic or Google Gemini**, with your own key.
- **Local or other server**: LM Studio, Ollama, or anything else that speaks the OpenAI format.

On a Mac with macOS 26, scanned PDFs are read on-device with Apple's text recognition.

## Privacy

- Registry lookups send identifiers and titles to services such as Crossref, and may open the web page a PDF came from. You can turn them off.
- Addresses that look private or temporary, such as webmail, cloud drives, library proxies and links with access tokens, are never opened or saved.
- A cloud model receives text from the PDF's first few pages. Page images are sent only for scans with no readable text, unless you change that in Settings.
- With OpenRouter, the default is to use only hosts that don't keep or train on what you send.
- On a Mac, the plugin keeps macOS's record of where a PDF was downloaded from when you add the file to Zotero. The record stays on your Mac and isn't synced.
- API keys are encrypted with your computer's key store. Keys saved by version 1 are moved there and the plain-text copies are removed.

## Build

```bash
npm test
npm run build    # writes the .xpi and update.json to dist/
```

The Mac helper in `native/` is built when you run this on an Apple silicon Mac with the macOS 26 SDK. Elsewhere the build leaves it out.

To release, set the version in `manifest.json` and push a matching tag, such as `v2.0.0`. GitHub Actions runs the tests, builds the plugin and publishes the release.

| Folder | Contents |
|---|---|
| `src/` | Finding, reading, looking up, checking and applying |
| `ui/` | The tab and its settings |
| `native/` | The Swift helper for Apple Intelligence and text recognition |
| `tests/` | Tests that run in Node without Zotero |

## License

MIT
