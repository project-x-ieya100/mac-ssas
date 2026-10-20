import AppKit
import SwiftUI

@MainActor
final class ConnectorModel: ObservableObject {
    @Published var needsSetup = true
    @Published var loaded = false
    @Published var theme = "system"
    @Published var running = false
    @Published var busy = false
    @Published var message = ""
    @Published var error = ""
    private var child: Process?
    private var launchID = UUID()
    private var stopping = false

    var dataDirectory: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/Mac SSAS")
    }
    var colorScheme: ColorScheme? { theme == "dark" ? .dark : theme == "light" ? .light : nil }
    static var helper: URL {
        Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/MacSSASConnector.app/Contents/MacOS/mac-ssas-connector")
    }

    nonisolated static func command(_ arguments: [String]) async throws -> [String: Any] {
        let executable = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/MacSSASConnector.app/Contents/MacOS/mac-ssas-connector")
        return try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let process = Process()
                process.executableURL = executable
                process.arguments = arguments
                let pipe = Pipe()
                process.standardOutput = pipe
                process.standardError = FileHandle.nullDevice
                do {
                    try process.run()
                    let data = pipe.fileHandleForReading.readDataToEndOfFile()
                    process.waitUntilExit()
                    let result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                    if process.terminationStatus != 0 {
                        let text = result?["error"] as? String ?? "Не удалось выполнить действие. Попробуй перезапустить приложение."
                        throw NSError(domain: "MacSSAS", code: 1, userInfo: [NSLocalizedDescriptionKey: text])
                    }
                    guard let result else {
                        throw NSError(domain: "MacSSAS", code: 2, userInfo: [NSLocalizedDescriptionKey: "Встроенный коннектор вернул неполный ответ."])
                    }
                    continuation.resume(returning: result)
                } catch { continuation.resume(throwing: error) }
            }
        }
    }

    func load() {
        busy = true
        Task {
            do {
                let settings = try await Self.command(["settings"])
                theme = settings["appearance"] as? String ?? "system"
                needsSetup = settings["needs_setup"] as? Bool ?? false
                busy = false; loaded = true
                if !needsSetup { start() }
            } catch { self.error = error.localizedDescription; busy = false; loaded = true }
        }
    }

    func configure(firstLaunch: Bool) {
        guard !busy else { return }
        busy = true; error = ""
        Task {
            do {
                _ = try await Self.command(["configure", "--theme", theme])
                needsSetup = false
                message = firstLaunch ? "Настройка сохранена. Теперь подключим надстройку Excel." : "Тема сохранена. В панели Excel можно выбрать собственную тему."
                busy = false
                if firstLaunch { start() }
            } catch { self.error = error.localizedDescription; busy = false }
        }
    }

    func start() {
        guard child == nil, !busy, !needsSetup else { return }
        busy = true; error = ""; stopping = false
        let process = Process()
        let id = UUID(); launchID = id
        process.executableURL = Self.helper
        process.arguments = ["serve", "--parent-pid", String(ProcessInfo.processInfo.processIdentifier)]
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { [weak self] process in
            let data = output.fileHandleForReading.readDataToEndOfFile()
            let result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            Task { @MainActor in
                guard let self, self.launchID == id else { return }
                self.child = nil; self.running = false; self.busy = false
                if !self.stopping {
                    self.error = result?["error"] as? String ?? "Локальный сервис остановился. Нажми «Запустить сервис», чтобы попробовать снова."
                }
            }
        }
        do { try process.run(); child = process }
        catch { self.error = error.localizedDescription; busy = false; return }
        Task {
            for _ in 0..<24 {
                guard launchID == id, child != nil, !stopping else { return }
                if let result = try? await Self.command(["probe"]), result["state"] as? String == "ready" {
                    guard launchID == id, child != nil, !stopping else { return }
                    running = true; busy = false; return
                }
                try? await Task.sleep(nanoseconds: 250_000_000)
            }
            guard launchID == id, child != nil, !stopping else { return }
            await stop()
            error = "Сервис не ответил. Проверь, не запущен ли прежний Start Excel.command, и попробуй ещё раз."
        }
    }

    func stop() async {
        guard let process = child else { running = false; busy = false; return }
        stopping = true; busy = true
        if process.isRunning { process.terminate() }
        for _ in 0..<40 {
            if !process.isRunning { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        // Only the exact child owned by this application can be stopped.
        if process.isRunning { Darwin.kill(process.processIdentifier, SIGKILL) }
        child = nil; running = false; busy = false
        message = "Сервис остановлен. Данные и сводные в книге сохранены."
    }

    func installAddin() {
        guard !busy else { return }
        busy = true; error = ""; message = ""
        defer { busy = false }
        do {
            guard let manifest = Bundle.main.url(forResource: "manifest", withExtension: "xml") else {
                throw AddinInstallationError.invalidManifest
            }
            guard let result = try AddinInstaller.chooseDirectoryAndInstall(manifestURL: manifest) else {
                message = "Установка отменена."; return
            }
            message = (result.changed ? "Надстройка добавлена." : "Актуальная надстройка уже установлена.")
                + " Сохрани книги, перезапусти Excel и открой «Главная → Надстройки → Mac SSAS»."
        } catch {
            if error is AddinInstallationError { self.error = error.localizedDescription }
            else { self.error = "macOS не разрешила завершить установку. Нажми кнопку ещё раз и подтверди папку Excel в системном окне. Если доступ ограничен политикой компьютера, используй ручную установку из инструкции." }
        }
    }

    func importCertificate() {
        guard !running, !busy else { return }
        let picker = NSOpenPanel()
        picker.title = "Выбери папку прежнего прототипа Mac SSAS"
        picker.message = "Будет перенесена только пара localhost.crt / localhost.key из папки .runtime."
        picker.canChooseDirectories = true; picker.canChooseFiles = false
        picker.allowsMultipleSelection = false
        guard picker.runModal() == .OK, let folder = picker.url else { return }
        busy = true; error = ""
        Task {
            defer { busy = false }
            do {
                _ = try await Self.command(["import-certificate", folder.path])
                message = "Сертификат прототипа перенесён. Существующее доверие macOS сохранится, если оно уже было настроено. Теперь можно запустить сервис."
            } catch { self.error = error.localizedDescription }
        }
    }

    func openExcel() {
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.microsoft.Excel") else {
            error = "Microsoft Excel не найден. Для работы надстройки установи Excel для Mac."; return
        }
        NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
    }
    func openCertificate() {
        NSWorkspace.shared.open(dataDirectory.appendingPathComponent("localhost.crt"))
    }
    func renewCertificate() {
        guard !running, !busy else { return }
        let alert = NSAlert()
        alert.messageText = "Создать новый сертификат localhost?"
        alert.informativeText = "После обновления нужно заново открыть сертификат и подтвердить доверие SSL в Связке ключей. Данные книги и настройки сохранятся."
        alert.addButton(withTitle: "Обновить"); alert.addButton(withTitle: "Отмена")
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        busy = true; error = ""
        Task {
            defer { busy = false }
            do {
                _ = try await Self.command(["renew-certificate"])
                message = "Сертификат обновлён. Открой его и заново подтверди доверие SSL в Связке ключей."
            } catch { self.error = error.localizedDescription }
        }
    }
    func openGuide() {
        if let url = Bundle.main.url(forResource: "Getting Started", withExtension: "html") { NSWorkspace.shared.open(url) }
    }
}

struct MainView: View {
    @ObservedObject var model: ConnectorModel
    private let green = Color(red: 0.09, green: 0.42, blue: 0.33)
    var body: some View {
        ScrollView { VStack(alignment: .leading, spacing: 20) {
            HStack(spacing: 14) {
                Image(nsImage: NSApplication.shared.applicationIconImage).resizable().frame(width: 64, height: 64)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Mac SSAS").font(.largeTitle.weight(.semibold))
                    Text("Ваши кубы — в Excel для Mac").foregroundStyle(.secondary)
                }
                Spacer()
            }
            if !model.loaded {
                ProgressView("Открываем настройки…").padding(.vertical)
            } else if model.needsSetup {
                Text("Выбери тему оформления").font(.title2.weight(.semibold))
                Text("Запомним выбор для приложения и первого открытия панели Excel. Тему можно будет изменить.")
                    .foregroundStyle(.secondary)
                themePicker
                Button("Продолжить") { model.configure(firstLaunch: true) }
                    .buttonStyle(.borderedProminent).controlSize(.large).disabled(model.busy)
                Text("Python и коннектор уже включены в приложение. Пароль от куба вводится только в Excel и не сохраняется.")
                    .font(.callout).foregroundStyle(.secondary)
            } else {
                HStack(spacing: 10) {
                    if model.busy { ProgressView().controlSize(.small) }
                    else { Circle().fill(model.running ? green : Color.secondary).frame(width: 10, height: 10) }
                    VStack(alignment: .leading, spacing: 3) {
                        Text(model.busy ? "Выполняем действие…" : model.running ? "Локальный сервис запущен" : "Локальный сервис остановлен").font(.headline)
                        Text("Состояние соединения с кубом видно в панели Excel.").font(.callout).foregroundStyle(.secondary)
                    }
                    Spacer()
                }.padding(16).background(green.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
                HStack {
                    Button("Открыть Excel") { model.openExcel() }.buttonStyle(.borderedProminent).disabled(!model.running || model.busy)
                    if model.running {
                        Button("Остановить сервис") { Task { await model.stop() } }.disabled(model.busy)
                    } else {
                        Button("Запустить сервис") { model.start() }.disabled(model.busy)
                    }
                }.controlSize(.large)
                GroupBox("Подключение надстройки") {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("При первой установке добавь надстройку и подтверди доверие сертификату localhost в Связке ключей.")
                        HStack {
                            Button("Добавить надстройку в Excel") { model.installAddin() }.disabled(model.busy)
                            Button("Открыть сертификат") { model.openCertificate() }.disabled(model.busy)
                        }
                        Text("При добавлении надстройки откроется её папка wef в данных Excel. Нажми «Установить». Для сертификата: Доверие → SSL → Всегда доверять. Затем перезапусти Excel.")
                            .font(.callout).foregroundStyle(.secondary)
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(8)
                }
                DisclosureGroup("Оформление и перенос прототипа") {
                    VStack(alignment: .leading, spacing: 12) {
                        themePicker
                        Button("Сохранить тему") { model.configure(firstLaunch: false) }.disabled(model.busy)
                        Text("Выбор задаёт тему при следующем запуске сервиса. Сохранённая тема панели Excel имеет приоритет.")
                            .font(.callout).foregroundStyle(.secondary)
                        Button("Перенести сертификат прототипа…") { model.importCertificate() }.disabled(model.running || model.busy)
                        Button("Обновить сертификат…") { model.renewCertificate() }.disabled(model.running || model.busy)
                        Text("Для переноса сначала останови сервис. Прежний сервер в Terminal также нужно остановить через Ctrl+C.")
                            .font(.callout).foregroundStyle(.secondary)
                    }.padding(.top, 8)
                }
                Text("Закрытие окна оставляет сервис в работе. «Mac SSAS → Завершить» останавливает его и закрывает соединение с кубом.")
                    .font(.callout).foregroundStyle(.secondary)
            }
            if !model.error.isEmpty { Text(model.error).foregroundStyle(.red).textSelection(.enabled) }
            if !model.message.isEmpty { Text(model.message).foregroundStyle(.secondary).textSelection(.enabled) }
            Spacer(minLength: 0)
            HStack {
                Button("Инструкция") { model.openGuide() }
                Spacer()
                Text("0.1.21 beta · Apple Silicon").font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(28).frame(maxWidth: .infinity, alignment: .topLeading)
        }.frame(width: 630, height: 690)
        .tint(green).preferredColorScheme(model.colorScheme)
    }
    private var themePicker: some View {
        Picker("Тема", selection: $model.theme) {
            Text("Авто").tag("system")
            Text("Светлая").tag("light")
            Text("Тёмная").tag("dark")
        }.pickerStyle(.segmented).disabled(model.busy)
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let model = ConnectorModel()
    var window: NSWindow!
    var statusItem: NSStatusItem!
    func applicationDidFinishLaunching(_ notification: Notification) {
        if let id = Bundle.main.bundleIdentifier,
           let existing = NSRunningApplication.runningApplications(withBundleIdentifier: id)
            .first(where: { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }) {
            existing.activate(options: [.activateAllWindows]); NSApp.terminate(nil); return
        }
        let menu = NSMenu()
        let item = NSMenuItem(); menu.addItem(item)
        let application = NSMenu(); item.submenu = application
        application.addItem(withTitle: "Открыть Mac SSAS", action: #selector(showWindow), keyEquivalent: "0").target = self
        application.addItem(.separator())
        application.addItem(withTitle: "Завершить Mac SSAS", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let editItem = NSMenuItem(); editItem.title = "Правка"; menu.addItem(editItem)
        let edit = NSMenu(title: "Правка"); editItem.submenu = edit
        edit.addItem(withTitle: "Копировать", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Вставить", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Выделить всё", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        NSApp.mainMenu = menu
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem.button?.image = NSImage(systemSymbolName: "cube", accessibilityDescription: "Mac SSAS")
        statusItem.button?.toolTip = "Mac SSAS — открыть управление сервисом"
        statusItem.menu = application.copy() as? NSMenu
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 630, height: 690),
                          styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "Mac SSAS"; window.isReleasedWhenClosed = false
        let host = NSHostingView(rootView: MainView(model: model))
        window.contentView = host; window.center(); showWindow()
        model.load()
    }
    @objc func showWindow() { window?.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps: true) }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { showWindow(); return true }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        Task { await model.stop(); sender.reply(toApplicationShouldTerminate: true) }
        return .terminateLater
    }
}

@main
struct MacSSASApplication {
    @MainActor static func main() {
        let application = NSApplication.shared
        let delegate = AppDelegate()
        application.delegate = delegate
        application.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { application.run() }
    }
}
