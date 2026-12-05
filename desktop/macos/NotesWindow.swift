// Notes' own app on macOS: a window showing the local Notes server in WebKit.
// It is the program inside Notes.app, so it has its own Dock icon.
//
//   NotesWindow              start the server if needed (Info.plist says how), show the window
//   NotesWindow <url>        show the window for a server that is already running
//
// Compiled on the Mac by installer/install.sh (needs the command line tools).

import AppKit
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private var window: NSWindow!
    private var web: WKWebView!
    private var appURL: URL?
    private var loaded = false
    private var signals: DispatchSourceSignal?
    /// Notes' own extra windows (the popped-out terminal), kept until they close.
    private var popups: [NSWindow] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.mainMenu = makeMenu()

        let config = WKWebViewConfiguration()
        // The page asks for native things by name (IDE → Add folder): see userContentController below.
        config.userContentController.add(self, name: "notes")
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        window.title = "Notes"
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.contentView = web
        window.center()
        window.setFrameAutosaveName("NotesWindow")
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)

        // The installer asks an open app to quit before replacing it.
        signal(SIGTERM, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        source.setEventHandler { NSApp.terminate(nil) }
        source.resume()
        signals = source

        if let argument = CommandLine.arguments.dropFirst().first(where: { $0.hasPrefix("http://localhost:") }),
           let url = URL(string: argument) {
            open(url)
        } else {
            startServer()
        }
    }

    private func open(_ url: URL) {
        appURL = url
        web.load(URLRequest(url: url))
    }

    /// Runs "launch --no-window", which starts the server if needed and prints its address.
    private func startServer() {
        guard let node = Bundle.main.object(forInfoDictionaryKey: "NotesNode") as? String,
              let server = Bundle.main.object(forInfoDictionaryKey: "NotesServer") as? String
        else { return fail("Notes doesn't know how to start its server. Install Notes again.") }
        DispatchQueue.global().async {
            let process = Process()
            let output = Pipe()
            process.executableURL = URL(fileURLWithPath: node)
            process.arguments = [server, "launch", "--no-window"]
            process.standardOutput = output
            process.standardError = output
            // Apps get a short PATH: add where git is usually installed.
            var env = ProcessInfo.processInfo.environment
            env["PATH"] = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"
            process.environment = env
            do { try process.run() } catch {
                DispatchQueue.main.async { self.fail(error.localizedDescription) }
                return
            }
            process.waitUntilExit()
            let text = String(data: output.fileHandleForReading.availableData, encoding: .utf8) ?? ""
            let address = text.range(of: "http://localhost:[0-9]+/", options: .regularExpression).map { String(text[$0]) }
            DispatchQueue.main.async {
                if process.terminationStatus == 0, let address = address, let url = URL(string: address) {
                    self.open(url)
                } else {
                    self.fail(text.isEmpty ? "Notes didn't start." : text)
                }
            }
        }
    }

    private func fail(_ message: String) {
        let alert = NSAlert()
        alert.messageText = "Notes couldn't start"
        alert.informativeText = message
        alert.runModal()
        NSApp.terminate(nil)
    }

    // MARK: closing

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if sender !== window {
            // A popped-out window: drop its page, so the main window sees it closed.
            popups.removeAll { $0 === sender }
            sender.contentView = nil
            return true
        }
        NSApp.terminate(nil)
        return false
    }

    /// Let the page save unsaved text before the app goes away.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard loaded else { return .terminateNow }
        loaded = false
        var replied = false
        let reply = {
            if !replied {
                replied = true
                NSApp.reply(toApplicationShouldTerminate: true)
            }
        }
        let script = "window.dispatchEvent(new Event('beforeunload', {cancelable: true}));"
            + "window.dispatchEvent(new Event('pagehide')); true"
        web.evaluateJavaScript(script) { _, _ in
            // A moment for the save to leave and for storage to be written.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { reply() }
        }
        // A frozen page must not keep the app open.
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { reply() }
        return .terminateLater
    }

    @objc func reload(_ sender: Any?) {
        if web.url != nil { web.reload() } else if let url = appURL { open(url) }
    }

    // MARK: page

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loaded = true }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        loaded = false
        webView.reload()
    }

    private func isApp(_ url: URL) -> Bool {
        url.absoluteString == "about:blank" || (url.scheme == appURL?.scheme && url.host == appURL?.host && url.port == appURL?.port)
    }

    private func openOutside(_ url: URL) {
        if ["http", "https", "mailto"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
    }

    /// Never leave Notes inside this window; other sites open in the browser.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if action.targetFrame != nil && isApp(url) { return decisionHandler(.allow) }
        decisionHandler(.cancel)
        openOutside(url)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = action.request.url else { return nil }
        guard isApp(url), url.absoluteString != "about:blank" else {
            openOutside(url)
            return nil
        }
        // Notes' own window (the popped-out terminal).
        let popupView = WKWebView(frame: .zero, configuration: configuration)
        popupView.navigationDelegate = self
        popupView.uiDelegate = self
        let popup = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 900, height: 560),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        popup.title = "Terminal · Notes"
        popup.isReleasedWhenClosed = false
        popup.delegate = self
        popup.contentView = popupView
        popup.center()
        popup.makeKeyAndOrderFront(nil)
        popups.append(popup)
        return popupView
    }

    /// window.close() from a popped-out window.
    func webViewDidClose(_ webView: WKWebView) {
        if let i = popups.firstIndex(where: { $0.contentView === webView }) {
            popups[i].close()
            popups.remove(at: i)
        }
    }

    /// Messages from the page: "pickFolder:<id>" shows the folder chooser and
    /// answers through window.__notesNative.reply(id, path or null);
    /// "pickFolders:<id>" lets several be chosen and answers with a list of paths (or null).
    /// "setIcon:<name>" (Appearance -> App icon) sets the Dock icon from the server's /icons/<name>-256.png.
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? String, let url = message.frameInfo.request.url, isApp(url) else { return }
        if body.hasPrefix("setIcon:") {
            let name = String(body.dropFirst("setIcon:".count))
            guard name.range(of: "^[a-z]{1,20}(-hue[0-9]{1,3})?$", options: .regularExpression) != nil,
                  let app = appURL, let icon = URL(string: "/icons/\(name)-256.png", relativeTo: app) else { return }
            URLSession.shared.dataTask(with: icon) { data, _, _ in
                guard let data = data, let image = NSImage(data: data) else { return } // keep the icon it has
                DispatchQueue.main.async { NSApp.applicationIconImage = image }
            }.resume()
            return
        }
        guard body.hasPrefix("pickFolder:") || body.hasPrefix("pickFolders:") else { return }
        let many = body.hasPrefix("pickFolders:")
        let id = String(body.drop(while: { $0 != ":" }).dropFirst()).filter { $0.isLetter || $0.isNumber }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = many
        panel.prompt = many ? "Add folders" : "Add folder"
        panel.beginSheetModal(for: window) { response in
            var value = "null"
            if response == .OK {
                if many {
                    let paths = panel.urls.map { $0.path }
                    value = (try? JSONSerialization.data(withJSONObject: paths)).flatMap { String(data: $0, encoding: .utf8) } ?? "null"
                } else if let path = panel.url?.path {
                    value = (try? JSONSerialization.data(withJSONObject: [path])).flatMap { String(data: $0, encoding: .utf8) }.map { String($0.dropFirst().dropLast()) } ?? "null"
                }
            }
            self.web.evaluateJavaScript("window.__notesNative && window.__notesNative.reply(\"\(id)\", \(value))", completionHandler: nil)
        }
    }

    /// The image button's file chooser.
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.runModal()
        completionHandler()
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        completionHandler(alert.runModal() == .alertFirstButtonReturn)
    }

    // MARK: menu (without an Edit menu, Cmd+C and Cmd+V do nothing)

    private func makeMenu() -> NSMenu {
        let main = NSMenu()
        func menu(_ title: String, _ items: [NSMenuItem]) {
            let holder = NSMenuItem()
            let sub = NSMenu(title: title)
            items.forEach { sub.addItem($0) }
            holder.submenu = sub
            main.addItem(holder)
        }
        func item(_ title: String, _ action: String, _ key: String, _ modifiers: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let i = NSMenuItem(title: title, action: Selector((action)), keyEquivalent: key)
            i.keyEquivalentModifierMask = modifiers
            return i
        }
        menu("Notes", [
            item("Hide Notes", "hide:", "h"),
            item("Hide Others", "hideOtherApplications:", "h", [.command, .option]),
            NSMenuItem.separator(),
            item("Quit Notes", "terminate:", "q"),
        ])
        menu("Edit", [
            item("Undo", "undo:", "z"),
            item("Redo", "redo:", "z", [.command, .shift]),
            NSMenuItem.separator(),
            item("Cut", "cut:", "x"),
            item("Copy", "copy:", "c"),
            item("Paste", "paste:", "v"),
            item("Select All", "selectAll:", "a"),
        ])
        menu("View", [item("Reload", "reload:", "r")])
        menu("Window", [
            item("Minimise", "performMiniaturize:", "m"),
            item("Zoom", "performZoom:", ""),
            item("Close", "performClose:", "w"),
        ])
        return main
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
