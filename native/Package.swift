// swift-tools-version: 6.0
// mf-helper: gives Metadata Filler for Zotero access to two on-device macOS
// features that JavaScript can't reach: the Apple Intelligence language model
// (guided generation) and Vision text recognition for scanned PDFs.
import PackageDescription

let package = Package(
    name: "mf-helper",
    platforms: [.macOS("26.0")],
    targets: [.executableTarget(name: "mf-helper")]
)
