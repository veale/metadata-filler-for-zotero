// One JSON request on stdin, one JSON response on stdout. No network, no files
// written. Requests:
//   {"cmd":"probe"}
//   {"cmd":"extract","instructions":…,"document":…,"question":…,"fields":[…]}
//   {"cmd":"ocr","path":"/tmp/page.png"}
// Failures come back as {"error":…,"code":…} with exit status 1.

import Foundation
import FoundationModels
import ImageIO
import Vision

struct Field: Decodable {
    let name: String
    let description: String
    let kind: String          // "string" | "people" | "choice"
    let choices: [String]?
}

struct Request: Decodable {
    let cmd: String
    let instructions: String?
    let document: String?
    let question: String?
    let fields: [Field]?
    let path: String?
}

struct Failure: Error { let code: String; let message: String }

func emit(_ object: Any) {
    let data = (try? JSONSerialization.data(withJSONObject: object)) ?? Data("{}".utf8)
    FileHandle.standardOutput.write(data)
}

// MARK: Language model

func requireModel(_ model: SystemLanguageModel) throws {
    guard case .unavailable(let reason) = model.availability else { return }
    switch reason {
    case .appleIntelligenceNotEnabled:
        throw Failure(code: "not-enabled", message: "Apple Intelligence is turned off. Turn it on in System Settings.")
    case .modelNotReady:
        throw Failure(code: "not-ready", message: "The Apple Intelligence model is still downloading. Try again later.")
    case .deviceNotEligible:
        throw Failure(code: "not-eligible", message: "This Mac does not support Apple Intelligence.")
    @unknown default:
        throw Failure(code: "unavailable", message: "Apple Intelligence is unavailable: \(reason)")
    }
}

func schema(for fields: [Field]) throws -> GenerationSchema {
    let person = DynamicGenerationSchema(
        name: "Person",
        properties: [
            .init(name: "firstName", description: "Given names or initials; empty for an organisation",
                  schema: .init(type: String.self)),
            .init(name: "lastName", description: "Family name, or the full organisation name",
                  schema: .init(type: String.self)),
        ])
    let properties = fields.map { field -> DynamicGenerationSchema.Property in
        let inner: DynamicGenerationSchema
        switch field.kind {
        case "people":
            inner = .init(arrayOf: .init(referenceTo: "Person"), minimumElements: 0, maximumElements: 25)
        case "choice":
            inner = .init(name: "Choice_" + field.name, anyOf: field.choices ?? [])
        default:
            inner = .init(type: String.self)
        }
        return .init(name: field.name, description: field.description, schema: inner)
    }
    let root = DynamicGenerationSchema(name: "Metadata", properties: properties)
    return try GenerationSchema(root: root, dependencies: [person])
}

func extract(_ request: Request) async throws {
    let model = SystemLanguageModel(guardrails: .permissiveContentTransformations)
    try requireModel(model)
    let fields = request.fields ?? []
    let schema = try schema(for: fields)
    let instructions = request.instructions ?? ""
    let question = request.question ?? ""
    let wantsAbstract = fields.contains { $0.name == "abstractNote" }
    let reserve = wantsAbstract ? 1300 : 700
    var document = request.document ?? ""

    func prompt() -> String { "<document>\n\(document)\n</document>\n\n\(question)" }

    // Fit the document to the model's real context window instead of guessing.
    if #available(macOS 26.4, *) {
        let overhead = try await model.tokenCount(for: Instructions(instructions))
            + model.tokenCount(for: schema)
        let budget = model.contextSize - reserve - overhead - 60
        for _ in 0..<6 {
            let used = try await model.tokenCount(for: Prompt(prompt()))
            if used <= budget { break }
            let keep = Double(max(budget, 200)) / Double(used) * 0.95
            document = String(document.prefix(Int(Double(document.count) * keep)))
        }
    } else {
        document = String(document.prefix(6500))
    }

    let options = GenerationOptions(sampling: .greedy, maximumResponseTokens: reserve)
    for attempt in 0..<3 {
        do {
            let session = LanguageModelSession(model: model, instructions: instructions)
            let response = try await session.respond(to: prompt(), schema: schema, options: options)
            let json = try JSONSerialization.jsonObject(with: Data(response.content.jsonString.utf8))
            emit(["data": json, "characters": document.count])
            return
        } catch let error as LanguageModelSession.GenerationError {
            switch error {
            case .exceededContextWindowSize where attempt < 2,
                 .decodingFailure where attempt < 2:
                document = String(document.prefix(document.count * 6 / 10))
            case .guardrailViolation, .refusal:
                throw Failure(code: "refused", message: "Apple's model declined to read this document. Try another model for it.")
            case .unsupportedLanguageOrLocale:
                throw Failure(code: "language", message: "Apple's model does not support this document's language.")
            case .rateLimited, .concurrentRequests:
                if attempt == 2 { throw Failure(code: "busy", message: "Apple's model is busy. Try again shortly.") }
                try await Task.sleep(for: .seconds(2))
            default:
                throw Failure(code: "generation", message: error.localizedDescription)
            }
        }
    }
}

// MARK: Text recognition

func ocr(_ path: String) throws {
    let url = URL(fileURLWithPath: path)
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        throw Failure(code: "image", message: "Could not read the page image.")
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    request.automaticallyDetectsLanguage = true
    try VNImageRequestHandler(cgImage: image).perform([request])
    // Boxes are normalised with a bottom-left origin; flip to top-left.
    let lines = (request.results ?? []).compactMap { observation -> [String: Any]? in
        guard let best = observation.topCandidates(1).first else { return nil }
        let box = observation.boundingBox
        return ["text": best.string, "confidence": Double(best.confidence),
                "x": box.minX, "y": 1 - box.maxY, "w": box.width, "h": box.height]
    }
    emit(["lines": lines])
}

// MARK: Entry point

do {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    let request = try JSONDecoder().decode(Request.self, from: input)
    switch request.cmd {
    case "probe":
        do {
            try requireModel(.default)
            emit(["available": true])
        } catch let failure as Failure {
            emit(["available": false, "code": failure.code, "reason": failure.message])
        }
    case "extract": try await extract(request)
    case "ocr": try ocr(request.path ?? "")
    default: throw Failure(code: "request", message: "Unknown command")
    }
} catch let failure as Failure {
    emit(["error": failure.message, "code": failure.code])
    exit(1)
} catch {
    emit(["error": error.localizedDescription, "code": "internal"])
    exit(1)
}
