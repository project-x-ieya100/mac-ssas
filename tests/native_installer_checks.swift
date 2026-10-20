import Foundation

@main
struct InstallerChecks {
    static func main() throws {
        let manager = FileManager.default
        let base = manager.temporaryDirectory.appendingPathComponent("MacSSAS-installer-checks-\(UUID().uuidString)")
        try manager.createDirectory(at: base, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: base) }
        func documents(_ name: String) throws -> URL {
            let url = base.appendingPathComponent(name).appendingPathComponent("Documents")
            try manager.createDirectory(at: url, withIntermediateDirectories: true)
            return url
        }
        func xml(_ id: String = AddinInstaller.addinID, version: String = "new") -> Data {
            Data("<OfficeApp xmlns=\"http://schemas.microsoft.com/office/appforoffice/1.1\"><Id>\(id)</Id><Version>\(version)</Version></OfficeApp>".utf8)
        }
        func require(_ value: Bool, _ message: String) throws {
            if !value { throw NSError(domain: "NativeInstallerTest", code: 1, userInfo: [NSLocalizedDescriptionKey: message]) }
        }
        func rejected(_ body: () throws -> Void) throws {
            do { try body() } catch { return }
            try require(false, "Unsafe install unexpectedly succeeded")
        }
        let data = CommandLine.arguments.count > 1
            ? try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])) : xml()
        let preparation = try documents("prepare")
        let prepared = try AddinInstaller.initialDirectory(documentsDirectory: preparation)
        try require(prepared.path == preparation.appendingPathComponent("wef").path, "Installer did not target wef directly")
        try require(try manager.contentsOfDirectory(atPath: prepared.path).isEmpty, "Preparation wrote a manifest before confirmation")
        let unrelated = prepared.appendingPathComponent("another-addin.xml")
        try Data("preserve".utf8).write(to: unrelated)
        let reused = try AddinInstaller.initialDirectory(documentsDirectory: preparation)
        try require(reused.path == prepared.path && (try Data(contentsOf: unrelated)) == Data("preserve".utf8), "Preparation changed existing add-ins")

        let restricted = try documents("restricted")
        try manager.setAttributes([.posixPermissions: 0o500], ofItemAtPath: restricted.path)
        defer { try? manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: restricted.path) }
        let fallback = try AddinInstaller.initialDirectory(documentsDirectory: restricted)
        try require(fallback.path == restricted.deletingLastPathComponent().path, "Denied preparation did not open the Excel parent folder")
        try require(!manager.fileExists(atPath: restricted.appendingPathComponent("wef").path), "Denied preparation unexpectedly modified the folder")
        try manager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: restricted.path)

        let missing = base.appendingPathComponent("Excel-not-opened/Documents", isDirectory: true)
        do {
            _ = try AddinInstaller.initialDirectory(documentsDirectory: missing)
            try require(false, "Uninitialized Excel container was accepted")
        } catch AddinInstallationError.excelNotReady { }
        try require(!manager.fileExists(atPath: missing.path), "Installer created an uninitialized Excel container")
        let first = try documents("first")
        let installed = try AddinInstaller.install(manifest: data, selectedDirectory: first, documentsDirectory: first)
        try require(installed.changed && (try Data(contentsOf: installed.destination)) == data, "First install did not create wef/manifest")
        let preservedDate = Date(timeIntervalSince1970: 100)
        try manager.setAttributes([.modificationDate: preservedDate], ofItemAtPath: installed.destination.path)
        let same = try AddinInstaller.install(manifest: data, selectedDirectory: first.appendingPathComponent("wef"), documentsDirectory: first)
        let sameDate = try manager.attributesOfItem(atPath: same.destination.path)[.modificationDate] as? Date
        try require(!same.changed && sameDate == preservedDate, "Identical manifest was unnecessarily rewritten")
        // NSOpenPanel can return a folder URL without the directory hint / slash.
        let documentsWithoutSlash = URL(fileURLWithPath: first.path, isDirectory: false)
        let pickedDocuments = try AddinInstaller.install(manifest: data, selectedDirectory: documentsWithoutSlash, documentsDirectory: first)
        try require(!pickedDocuments.changed, "Picker Documents URL without a trailing slash was rejected")
        let wefWithoutSlash = URL(fileURLWithPath: first.appendingPathComponent("wef").path, isDirectory: false)
        let pickedWef = try AddinInstaller.install(manifest: data, selectedDirectory: wefWithoutSlash, documentsDirectory: first)
        try require(!pickedWef.changed, "Picker wef URL without a trailing slash was rejected")
        try xml(version: "old").write(to: installed.destination)
        let updated = try AddinInstaller.install(manifest: data, selectedDirectory: first, documentsDirectory: first)
        try require(updated.changed && (try Data(contentsOf: installed.destination)) == data, "Own old manifest was not updated")

        for (name, previous) in [("foreign", xml("another-addin")), ("malformed", Data("foreign contents".utf8))] {
            let folder = try documents(name)
            let wef = folder.appendingPathComponent("wef")
            try manager.createDirectory(at: wef, withIntermediateDirectories: false)
            let target = wef.appendingPathComponent(AddinInstaller.filename)
            try previous.write(to: target)
            try rejected { _ = try AddinInstaller.install(manifest: data, selectedDirectory: folder, documentsDirectory: folder) }
            try require(try Data(contentsOf: target) == previous, "Foreign or damaged existing manifest was overwritten")
        }
        for (name, invalid) in [("bad-source", Data("not XML".utf8)), ("wrong-source-id", xml("not-mac-ssas"))] {
            let folder = try documents(name)
            try rejected { _ = try AddinInstaller.install(manifest: invalid, selectedDirectory: folder, documentsDirectory: folder) }
            try require(!manager.fileExists(atPath: folder.appendingPathComponent("wef").path), "Invalid source modified destination")
        }
        let expected = try documents("expected")
        let other = try documents("other")
        try rejected { _ = try AddinInstaller.install(manifest: data, selectedDirectory: other, documentsDirectory: expected) }
        try require(!manager.fileExists(atPath: other.appendingPathComponent("wef").path), "Wrong folder was modified")
        let nested = expected.appendingPathComponent("wef/other")
        try rejected { try AddinInstaller.validateDirectory(nested, documentsDirectory: expected) }
        try rejected { try AddinInstaller.validateDirectory(URL(string: "https://localhost/Documents")!, documentsDirectory: expected) }

        let linkFolder = try documents("folder-link")
        let outside = try documents("outside")
        try manager.createSymbolicLink(at: linkFolder.appendingPathComponent("wef"), withDestinationURL: outside)
        try rejected { _ = try AddinInstaller.initialDirectory(documentsDirectory: linkFolder) }
        try rejected { _ = try AddinInstaller.install(manifest: data, selectedDirectory: linkFolder, documentsDirectory: linkFolder) }
        try require(!manager.fileExists(atPath: outside.appendingPathComponent(AddinInstaller.filename).path), "Folder symlink escaped installation directory")

        let fileFolder = try documents("file-link")
        let fileWef = fileFolder.appendingPathComponent("wef")
        try manager.createDirectory(at: fileWef, withIntermediateDirectories: false)
        let outsideFile = outside.appendingPathComponent("original.xml")
        let original = xml(version: "preserve")
        try original.write(to: outsideFile)
        try manager.createSymbolicLink(at: fileWef.appendingPathComponent(AddinInstaller.filename), withDestinationURL: outsideFile)
        try rejected { _ = try AddinInstaller.install(manifest: data, selectedDirectory: fileFolder, documentsDirectory: fileFolder) }
        try require(try Data(contentsOf: outsideFile) == original, "File symlink target was overwritten")

        let conflict = try documents("folder-conflict")
        try manager.createDirectory(at: conflict.appendingPathComponent("wef/mac-ssas.xml"), withIntermediateDirectories: true)
        try rejected { _ = try AddinInstaller.install(manifest: data, selectedDirectory: conflict, documentsDirectory: conflict) }
        print("Native installer: 20 filesystem checks passed")
    }
}
