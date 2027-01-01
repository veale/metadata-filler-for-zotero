# Metadata Filler for Zotero

This is a plugin for Zotero 11 that looks through your library for items with missing or incorrect metadata and helps you to correct them. It takes details from registries such as Crossref where it can, and otherwise from the PDF itself, optionally using a language model to read the first few pages. Proposed changes are shown beside the relevant page of the PDF. Nothing is saved to your library until applied explicitly.

The plugin is independent and is not affiliated with Zotero.

If you have a recent Mac, this plugin can work entirely offline using the built-in local models (with some lesser functionality). You can also connect it to more powerful local models (eg ones you run using Ollama) or any API. Before using any model it also checks DOI and ISBN databases if it finds one Zotero has missed to avoid unnecessary AI use. Please check all outputs, this is designed to save you time typing (especially long author lists!) and will not always get everything right first time. (you can add a follow up prompt though to encourage it).

## Screenshots
<img width="500" height="297" alt="screenshot1" src="https://github.com/user-attachments/assets/5ddb2b79-f4a5-42f7-95c6-46ddd9862e76" />
<img width="450" height="484" alt="screenshot2" src="https://github.com/user-attachments/assets/2916cdb7-d93b-4d8a-9afd-ff6a01ca9bbf" />

## Installation

Download the `.xpi` file from the [latest release](https://github.com/veale/metadata-filler-for-zotero/releases/latest). If you use Firefox, right-click the link and choose Save Link As, because Firefox will otherwise try to install the file as a browser extension. Then open Tools → Plugins in Zotero, click the gear icon and choose Install Plugin From File.

If you are using version 1.3.7 or earlier you will need to install version 2 by hand in the same way, as those versions checked for updates at an address that does not exist.

## Using the plugin

Choose Fix Metadata from the Tools menu, or right-click some items or a collection. The plugin opens in a Zotero tab with a list of items on the left, ordered roughly by how much they need attention. When you check an item, or a batch of up to 25, the changes it suggests appear in the middle and the PDF appears on the right. Clicking the label beside a value, such as "On page 1", shows where that value is printed.

You can edit any of the suggestions and choose which ones to apply. If nothing was suggested for one of the main fields, such as the creators or publisher, it is listed underneath so that you can type it in. Enter one creator per line. Use `Surname, Given names` for a person or double quotes around a single-field name such as `"Smith, Jones & Co."`. The most recent change, or batch of changes, can be undone from the top of the tab. If you don't want to be shown an item again you can hide it, and hidden items can be restored from the settings, which you open by clicking the name of the current model in the top right corner.

The list is put together on your own computer without using a model or the internet. The plugin looks for PDFs that have no parent item, titles that are really file names, creators that are placeholders or garbled, dates without a year, items that seem to have the wrong type, and gaps in the fields that matter for that type of item. Items you have added recently, annotated or written notes on are moved up the list. Smaller gaps, such as a missing page range, are left out of the main list but can be found using the filters above it. There is also a filter for small corrections that can be made without looking anything up, such as removing stray HTML codes from a title.

## Where the metadata comes from

The plugin first looks for a DOI, arXiv ID or ISBN in the item or the PDF and looks it up in the same way as Zotero's Add Item by Identifier. If that doesn't produce a record it tries the web page that the PDF came from, where this is known, and then searches Crossref for the title. PDFs often contain the DOIs of other works, so a record is only used if its title, and in most cases an author, can be matched to the PDF or to what is already in the item. You will also be told if the DOI already saved in an item belongs to a different work.

If there are still important gaps and you have chosen a model, the model is asked to copy the missing details from the text of the first few pages. Language models, and smaller ones in particular, will sometimes make up plausible details, so the plugin searches the PDF for each answer and rejects names, numbers and titles that are not printed there. If a model gives a full date but only the year is printed, only the year is kept. Models are never asked for URLs, DOIs, ISBNs or ISSNs.

The plugin also questions what is already in the item, since imported details are often wrong. If none of the existing creators appear in the PDF, or some of the authors are missing, the correct ones are suggested as a replacement and ticked in advance. The same goes for a title or year that isn't printed in the PDF. Small models only make suggestions here, and nothing of theirs is ticked over an existing value. If neither the title nor the creators appear, the wrong PDF may be attached, so you are warned and nothing taken from it is ticked in advance.

Each suggestion has a label showing where it came from. "Verified" means that it comes from a matched record, "On page 1" that it was found in the PDF, "File Metadata" that it was recorded with the file when it was saved or published, and "Tidy-up" that it was worked out from the item's own data. These are ticked in advance if the field is empty or its current value is clearly wrong. Anything less certain is labelled "Please check" and is left for you to tick. This includes everything read by a model from an image of a scanned page, since there is no text to compare it with.

A model can also suggest that an item should be a different type, for example a report that was imported as a web page. This is limited to more capable models, so it doesn't apply to Apple Intelligence or, unless you change the setting, to small or local models. The change is only ticked in advance if no existing details would be lost by making it.

### Model conversation

Below the suggestions, **Model conversation** shows each model request and response for the item. Expand a request to see its instructions, prompt, page text, and any page images. Page counts reflect the text and images actually included. The request also shows which pages were OCR’d and where text was truncated. The conversation stays in the open plugin tab.

Use the reply box to guide another check, or leave it blank for a fresh run. You can choose another configured provider or use **List models** to pick a model it currently offers. Each retry can read up to the first 12 pages. **Send page images** attaches the selected pages when the model supports images. **Re-OCR pages from scratch** renders the selected pages and uses fresh text recognition in place of their existing text layer. The retry control shows which local OCR engine is available.

### Titles

Models are instructed to preserve sensible casing and convert all-capitals titles. English titles are put into title case when an item is checked. You can choose sentence case in the settings instead, or have titles left as they are. Zotero's citation styles can turn sentence case into title case but not the reverse, so sentence case is the more flexible choice if you cite in several styles.

If a title is in another language, an English translation is added after it in square brackets. The translation comes from the model you have chosen, so it is worth a glance before you apply it. This can also be turned off.

### PDFs saved without metadata

When the Zotero Connector saves a PDF without any metadata, Zotero still keeps the address it was saved from. Some publishers also put an address inside the PDF, and macOS keeps its own record of where files were downloaded from. Zotero normally loses the macOS record when it copies a file into its storage, so the plugin puts it back.

The plugin looks for a DOI or arXiv ID in these addresses. For many repositories, journals and conference proceedings it can also work out the address of the page describing the PDF and take the metadata from there. If it can't find a record, it will still suggest the address for the new item's URL field. For PDFs saved with the Connector, it will also suggest the day the PDF was saved as the access date.

## Choosing a model

You don't need a model to use the plugin, and many published articles can be dealt with using registries alone. A model is more useful for things like reports, which are often not registered anywhere.

On a Mac with Apple silicon and macOS 26 you can use Apple Intelligence, provided it is turned on in System Settings. It is free and runs on your computer. It copes well with titles, authors and dates but is less reliable for publishers and institutions, so its answers for those are always left for you to check.

You can also use OpenRouter, OpenAI, Anthropic or Google Gemini with your own API key. For OpenRouter, the settings list the models that are able to do the job, with an estimate of what each would cost for a hundred PDFs. Many of them come to a few cents or less. Models running in LM Studio, Ollama or another server that uses the OpenAI format will work too.

## Platform support

| Feature | Windows | Linux | macOS |
| --- | --- | --- | --- |
| Registry lookups, PDF text layers, model conversations, cloud and compatible local models | Yes | Yes | Yes |
| Page images and image-based metadata extraction | Image-capable model | Image-capable model | Image-capable model |
| Apple Intelligence | — | — | Apple silicon, macOS 26+, Apple Intelligence enabled |
| Local OCR for scans and fresh OCR retries | Tesseract | Tesseract | Bundled Apple Vision on Apple silicon with macOS 26+, or Tesseract |

Tesseract is a separate installation. The plugin checks Zotero's executable search path and common install locations on Windows and macOS. In **Settings → Local OCR**, enter the full executable path if it is elsewhere, or to select Tesseract on a Mac that also supports Apple Vision. Tesseract defaults to English (`eng`). Install the language data you need and enter codes such as `fra` or `eng+fra` in the same settings section.

## Privacy

Looking items up sends identifiers and titles to services such as Crossref, and may involve opening the web page a PDF came from. This can be turned off in the settings. The plugin won't open or save addresses that appear to be private or temporary, such as links to webmail, cloud storage or a library proxy, although it may look up a DOI that it finds in one.

If you use a cloud model, text from the first few pages of the PDF is sent to that provider. Images of pages are only sent for scans that have no readable text, unless you change this. When using OpenRouter, the plugin asks for your text to go only to hosts that don't store it or use it for training, which is also a setting you can change.

API keys are encrypted using your computer's key store. Keys saved by version 1 were kept as plain text, and are moved across and removed from their old location when you upgrade. The macOS download record stays on your computer and is not synced.

## Development

`npm test` runs the tests, which don't need Zotero. `npm run build` writes the `.xpi` and `update.json` to `dist/`. On an Apple silicon Mac with the macOS 26 SDK, this also builds the small Swift program in `native/` that provides Apple Intelligence and text recognition. Builds made on other systems leave it out.

The main code is in `src/` and the interface is in `ui/`. To publish a release, set the version in `manifest.json` and push a tag that matches it, such as `v2.1.0`. GitHub Actions will then run the tests, build the plugin and create the release.

## Licence

This plugin is available under the [MIT licence](LICENSE).
