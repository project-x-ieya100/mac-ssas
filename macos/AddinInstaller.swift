import AppKit
import Foundation

struct AddinInstallation {
    let destination: URL
    let changed: Bool
}

enum AddinInstallationError: LocalizedError {
    case invalidManifest, wrongDirectory, unsafeDestination, foreignManifest, verificationFailed, excelNotReady
    var errorDescription: String? {
        switch self {
        case .invalidManifest: return "Файл надстройки Mac SSAS повреждён. Скачай приложение заново."
        case .wrongDirectory: return "Это другая папка. Нужна Documents внутри данных Excel или её папка wef. В окне установки нажми «Скопировать путь», затем ⌘⇧G → ⌘V → Enter."
        case .unsafeDestination: return "Место установки занято ссылкой или другим объектом. Файл надстройки не изменён."
        case .foreignManifest: return "Файл mac-ssas.xml принадлежит другой надстройке или повреждён. Он не изменён."
        case .verificationFailed: return "Не удалось подтвердить запись надстройки. Повтори установку."
        case .excelNotReady: return "Папка данных Excel ещё не создана. Открой установленный Excel хотя бы один раз, затем повтори добавление надстройки."
        }
    }
}

private final class OfficeManifestID: NSObject, XMLParserDelegate {
    static let namespace = "http://schemas.microsoft.com/office/appforoffice/1.1"
    var depth = 0
    var validRoot = false
    var identifiers: [String] = []
    var collecting = false
    var value = ""

    func parser(_ parser: XMLParser, didStartElement element: String, namespaceURI: String?, qualifiedName: String?, attributes: [String: String]) {
        depth += 1
        if depth == 1 { validRoot = element == "OfficeApp" && namespaceURI == Self.namespace }
        if depth == 2 && element == "Id" && namespaceURI == Self.namespace { collecting = true; value = "" }
    }
    func parser(_ parser: XMLParser, foundCharacters string: String) { if collecting { value += string } }
    func parser(_ parser: XMLParser, didEndElement element: String, namespaceURI: String?, qualifiedName: String?) {
        if depth == 2 && collecting { identifiers.append(value.trimmingCharacters(in: .whitespacesAndNewlines)); collecting = false }
        depth -= 1
    }
}

@MainActor
private final class AddinDirectoryPicker: NSObject, NSOpenSavePanelDelegate {
    let documents: URL
    let location = NSTextField(wrappingLabelWithString: "Файл надстройки записывается только после подтверждения.")
    let copyButton = NSButton(title: "Скопировать путь", target: nil, action: nil)

    init(documents: URL) { self.documents = documents; super.init() }

    func accessoryView() -> NSView {
        let instructions = NSTextField(wrappingLabelWithString:
            "Если открылась другая папка: скопируй путь, нажми ⌘⇧G, затем ⌘V и Enter.")
        let path = NSTextField(labelWithString: documents.path)
        path.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        path.isSelectable = true
        path.lineBreakMode = .byTruncatingHead
        path.toolTip = documents.path
        copyButton.target = self; copyButton.action = #selector(copyPath)
        let row = NSStackView(views: [path, copyButton])
        row.orientation = .horizontal; row.spacing = 12
        path.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        copyButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        let stack = NSStackView(views: [instructions, row, location])
        stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 600, height: 112))
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 12),
            stack.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -12),
            stack.topAnchor.constraint(equalTo: view.topAnchor, constant: 10),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: view.bottomAnchor, constant: -10),
            row.widthAnchor.constraint(equalTo: stack.widthAnchor),
            instructions.widthAnchor.constraint(equalTo: stack.widthAnchor),
            location.widthAnchor.constraint(equalTo: stack.widthAnchor)
        ])
        return view
    }

    @objc private func copyPath() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(documents.path, forType: .string)
        copyButton.title = "Путь скопирован"
    }

    func panel(_ sender: Any, didChangeToDirectoryURL url: URL?) {
        let correct = url.map { AddinInstaller.accepts($0, documentsDirectory: documents) } ?? false
        location.stringValue = correct
            ? "Папка Excel открыта. Нажми «Установить»."
            : "Сейчас открыта другая папка. Перейди по пути выше."
        location.textColor = correct ? .secondaryLabelColor : .systemOrange
    }

    func panel(_ sender: Any, validate url: URL) throws {
        try AddinInstaller.validateDirectory(url, documentsDirectory: documents)
    }
}

enum AddinInstaller {
    static let addinID = "f392f180-dd50-4b57-8506-e9b98c595932"
    static let filename = "mac-ssas.xml"
    static var excelDocuments: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Containers/com.microsoft.Excel/Data/Documents", isDirectory: true)
    }

    static func manifestID(_ data: Data) -> String? {
        guard data.count <= 262144 else { return nil }
        let delegate = OfficeManifestID()
        let parser = XMLParser(data: data)
        parser.shouldProcessNamespaces = true
        parser.shouldResolveExternalEntities = false
        parser.delegate = delegate
        guard parser.parse(), delegate.validRoot, delegate.identifiers.count == 1 else { return nil }
        return delegate.identifiers[0]
    }

    static func accepts(_ directory: URL, documentsDirectory: URL = excelDocuments) -> Bool {
        guard directory.isFileURL else { return false }
        // A picker URL may omit the directory's trailing slash. Compare paths,
        // keeping the destination restricted to Excel Documents and its wef child.
        let path = directory.standardizedFileURL.path
        let documents = documentsDirectory.standardizedFileURL
        return path == documents.path || path == documents.appendingPathComponent("wef").path
    }

    static func validateDirectory(_ directory: URL, documentsDirectory: URL = excelDocuments) throws {
        guard accepts(directory, documentsDirectory: documentsDirectory) else {
            throw AddinInstallationError.wrongDirectory
        }
    }

    static func initialDirectory(documentsDirectory: URL = excelDocuments) throws -> URL {
        let manager = FileManager.default
        let documents = documentsDirectory.standardizedFileURL
        let directory = documents.appendingPathComponent("wef", isDirectory: true)
        if let attributes = try? manager.attributesOfItem(atPath: directory.path) {
            guard attributes[.type] as? FileAttributeType == .typeDirectory else { throw AddinInstallationError.unsafeDestination }
            return directory
        }
        let attributes: [FileAttributeKey: Any]
        do { attributes = try manager.attributesOfItem(atPath: documents.path) }
        catch let error as NSError {
            if error.domain == NSCocoaErrorDomain && error.code == CocoaError.fileReadNoSuchFile.rawValue {
                throw AddinInstallationError.excelNotReady
            }
            throw error
        }
        guard attributes[.type] as? FileAttributeType == .typeDirectory else { throw AddinInstallationError.unsafeDestination }
        do {
            // Prepare only the add-in folder, never a manifest before confirmation.
            try manager.createDirectory(at: directory, withIntermediateDirectories: false)
            return directory
        } catch let error as NSError {
            let underlying = error.userInfo[NSUnderlyingErrorKey] as? NSError
            let denied = (error.domain == NSCocoaErrorDomain && error.code == CocoaError.fileWriteNoPermission.rawValue)
                || (error.domain == NSPOSIXErrorDomain && [Int(EACCES), Int(EPERM)].contains(error.code))
                || (underlying?.domain == NSPOSIXErrorDomain && [Int(EACCES), Int(EPERM)].contains(underlying?.code ?? 0))
            if denied {
                // This Mac redirects an initial container/Documents URL to home
                // Documents. The parent listing exposes Excel's Documents so
                // the user can select it without typing a hidden path.
                return documents.deletingLastPathComponent()
            }
            throw error
        }
    }

    static func install(manifest: Data, selectedDirectory: URL, documentsDirectory: URL = excelDocuments) throws -> AddinInstallation {
        guard manifestID(manifest) == addinID else { throw AddinInstallationError.invalidManifest }
        let manager = FileManager.default
        let documents = documentsDirectory.standardizedFileURL
        let selected = selectedDirectory.standardizedFileURL
        try validateDirectory(selected, documentsDirectory: documents)
        // Work only inside the selected directory. Never follow a wef/manifest symlink.
        let destinationDirectory = selected.path == documents.path ? selected.appendingPathComponent("wef", isDirectory: true) : selected
        if let attributes = try? manager.attributesOfItem(atPath: destinationDirectory.path) {
            guard attributes[.type] as? FileAttributeType == .typeDirectory else { throw AddinInstallationError.unsafeDestination }
        } else {
            try manager.createDirectory(at: destinationDirectory, withIntermediateDirectories: false)
        }
        let target = destinationDirectory.appendingPathComponent(filename)
        if let attributes = try? manager.attributesOfItem(atPath: target.path) {
            guard attributes[.type] as? FileAttributeType == .typeRegular else { throw AddinInstallationError.unsafeDestination }
            guard ((attributes[.size] as? NSNumber)?.intValue ?? Int.max) <= 262144 else { throw AddinInstallationError.foreignManifest }
            let previous = try Data(contentsOf: target)
            guard manifestID(previous) == addinID else { throw AddinInstallationError.foreignManifest }
            if previous == manifest { return AddinInstallation(destination: target, changed: false) }
        }
        try manifest.write(to: target, options: .atomic)
        guard try Data(contentsOf: target) == manifest else { throw AddinInstallationError.verificationFailed }
        return AddinInstallation(destination: target, changed: true)
    }

    @MainActor
    static func chooseDirectoryAndInstall(manifestURL: URL, documentsDirectory: URL = excelDocuments) throws -> AddinInstallation? {
        let manifest = try Data(contentsOf: manifestURL)
        guard manifestID(manifest) == addinID else { throw AddinInstallationError.invalidManifest }
        let initial = try initialDirectory(documentsDirectory: documentsDirectory)
        let delegate = AddinDirectoryPicker(documents: documentsDirectory)
        let panel = NSOpenPanel()
        panel.title = "Добавить надстройку в Excel"
        panel.message = initial.lastPathComponent == "wef"
            ? "Папка надстройки Excel. Нажми «Установить», чтобы добавить Mac SSAS."
            : "Открой папку Documents в данных Excel, затем нажми «Установить»."
        panel.prompt = "Установить"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = false
        panel.delegate = delegate
        panel.accessoryView = delegate.accessoryView()
        panel.isAccessoryViewDisclosed = true
        // Target wef directly: AppKit can redirect the container's special
        // Documents location to the user's ordinary Documents folder.
        panel.directoryURL = initial
        let response = withExtendedLifetime(delegate) { panel.runModal() }
        guard response == .OK, let directory = panel.url else { return nil }
        let scoped = directory.startAccessingSecurityScopedResource()
        defer { if scoped { directory.stopAccessingSecurityScopedResource() } }
        // The process receiving the user's selection performs the write itself.
        return try install(manifest: manifest, selectedDirectory: directory, documentsDirectory: documentsDirectory)
    }
}
