/* global MF, Zotero */
"use strict";

// Which fields matter for each item type, and which of them a language model
// may be asked for. `core` fields drive the "needs attention" list; the number
// is how much a gap hurts when you cite the item.
//
// Identifiers and web addresses are never in `ask`. A model that invents a
// plausible DOI or URL does real damage, so those only ever come from the item,
// the PDF itself or a registry record.
MF.Fields = {
    TYPES: {
        journalArticle: { core: { title: 5, creators: 4, date: 3, publicationTitle: 3, volume: 1, pages: 1, DOI: 1 },
            ask: ["title", "authors", "date", "publicationTitle", "volume", "issue", "pages", "abstractNote", "language"] },
        magazineArticle: { core: { title: 5, creators: 2, date: 3, publicationTitle: 3 },
            ask: ["title", "authors", "date", "publicationTitle", "volume", "issue", "pages", "language"] },
        newspaperArticle: { core: { title: 5, creators: 2, date: 3, publicationTitle: 3 },
            ask: ["title", "authors", "date", "publicationTitle", "section", "pages", "language"] },
        book: { core: { title: 5, creators: 4, date: 3, publisher: 2, place: 1, ISBN: 1 },
            ask: ["title", "authors", "editors", "date", "publisher", "place", "edition", "series", "language"] },
        bookSection: { core: { title: 5, creators: 4, date: 3, bookTitle: 3, publisher: 2, pages: 1 },
            ask: ["title", "authors", "editors", "bookTitle", "date", "publisher", "place", "pages", "language"] },
        conferencePaper: { core: { title: 5, creators: 4, date: 3, proceedingsTitle: 2 },
            ask: ["title", "authors", "date", "proceedingsTitle", "conferenceName", "publisher", "pages", "abstractNote", "language"] },
        thesis: { core: { title: 5, creators: 4, date: 3, university: 3, thesisType: 1 },
            ask: ["title", "authors", "date", "university", "thesisType", "abstractNote", "language"] },
        report: { core: { title: 5, creators: 3, date: 3, institution: 3 },
            ask: ["title", "authors", "date", "institution", "reportNumber", "reportType", "place", "abstractNote", "language"] },
        preprint: { core: { title: 5, creators: 4, date: 3, repository: 2 },
            ask: ["title", "authors", "date", "repository", "abstractNote", "language"] },
        webpage: { core: { title: 5, creators: 1, date: 2, websiteTitle: 1, url: 3 },
            ask: ["title", "authors", "date", "websiteTitle", "language"] },
        blogPost: { core: { title: 5, creators: 3, date: 3, blogTitle: 1, url: 3 },
            ask: ["title", "authors", "date", "blogTitle", "language"] },
        document: { core: { title: 5, creators: 2, date: 3 },
            ask: ["title", "authors", "date", "publisher", "abstractNote", "language"] },
        presentation: { core: { title: 5, creators: 4, date: 3 },
            ask: ["title", "authors", "date", "place", "language"] },
        case: { core: { caseName: 5, dateDecided: 3, court: 3 },
            ask: ["title", "date", "court", "docketNumber", "language"] },
        statute: { core: { nameOfAct: 5, dateEnacted: 3 }, ask: ["title", "date", "language"] },
        patent: { core: { title: 5, creators: 3, issueDate: 3, patentNumber: 3 },
            ask: ["title", "authors", "date", "patentNumber", "abstractNote", "language"] },
    },

    // Types a model may choose between for a PDF with no parent item.
    IDENTIFIABLE: ["journalArticle", "conferencePaper", "preprint", "book", "bookSection", "thesis",
        "report", "newspaperArticle", "magazineArticle", "webpage", "case", "statute", "patent",
        "presentation", "document"],

    // What the model is told about each field. Plain words; small models read these.
    ASK: {
        title: "Full title of the document, including any subtitle",
        authors: "People or organisations who wrote the document. Not editors, officials, funders or people thanked",
        editors: "People named as editors",
        date: "Date of publication, exactly as printed. Not the date it was downloaded, accessed or received",
        publicationTitle: "Name of the journal, magazine or newspaper it appeared in",
        bookTitle: "Title of the whole book that this chapter is in",
        proceedingsTitle: "Title of the conference proceedings",
        conferenceName: "Name of the conference",
        websiteTitle: "Name of the website",
        blogTitle: "Name of the blog",
        volume: "Volume number only",
        issue: "Issue number only",
        pages: "Page range of this article within the publication, for example 101-120",
        publisher: "Name of the publishing company. Not a city or a printer",
        institution: "Organisation that issued the report",
        university: "University that awarded the degree",
        thesisType: "Kind of thesis, for example PhD thesis",
        reportType: "Kind of report, for example Working Paper",
        reportNumber: "Report or document number, exactly as printed",
        repository: "Name of the preprint server",
        place: "City of publication",
        edition: "Edition, for example 2nd",
        series: "Name of the book series",
        section: "Newspaper section",
        court: "Name of the court",
        docketNumber: "Case or docket number, exactly as printed",
        patentNumber: "Patent number, exactly as printed",
        abstractNote: "The abstract, copied word for word. Empty if there is no abstract",
        language: "Language the document is written in, as a two-letter code such as en, fr or de",
    },

    // Fields that need an understanding of who did what. Small models get these
    // wrong even when they copy real words, so they are never ticked for them.
    RELATIONAL: new Set(["publisher", "institution", "university", "place", "publicationTitle", "bookTitle",
        "proceedingsTitle", "conferenceName", "websiteTitle", "blogTitle", "series", "repository", "court",
        "editors", "reportType", "section"]),

    // What small models are asked for at all, in small groups.
    SIMPLE_GROUPS: [["title", "authors", "date"], ["publicationTitle", "volume", "issue", "pages"],
        ["publisher", "institution", "university"], ["bookTitle", "editors"], ["reportNumber", "edition"]],

    spec(type) {
        return this.TYPES[type] || null;
    },

    // Generic names in `ask` map to type-specific Zotero fields (a statute's
    // title is nameOfAct). Returns null when the type has no such field.
    resolve(type, field) {
        if (field === "authors" || field === "editors" || field === "creators") return "creators";
        let typeID = Zotero.ItemTypes.getID(type);
        let fieldID = Zotero.ItemFields.getID(field);
        if (!typeID || !fieldID) return null;
        if (Zotero.ItemFields.isValidForType(fieldID, typeID)) return field;
        let specific = Zotero.ItemFields.getFieldIDFromTypeAndBase(typeID, fieldID);
        if (specific) return Zotero.ItemFields.getName(specific);
        // A type-specific source field, e.g. bookTitle on a journalArticle record
        let base = Zotero.ItemFields.getBaseIDFromTypeAndField
            && Zotero.ItemTypes.getTypes().map(t => {
                try { return Zotero.ItemFields.getBaseIDFromTypeAndField(t.id, fieldID); }
                catch (e) { return false; }
            }).find(Boolean);
        if (base && base !== fieldID) return this.resolve(type, Zotero.ItemFields.getName(base));
        return null;
    },

    label(field) {
        if (field === "creators") return "Creators";
        if (field === "itemType") return "Item type";
        try { return Zotero.ItemFields.getLocalizedString(field); }
        catch (e) { return field; }
    },

    typeLabel(type) {
        try { return Zotero.ItemTypes.getLocalizedString(type); }
        catch (e) { return type; }
    },
};
