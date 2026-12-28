import Cocoa
import WebKit

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var statusItem: NSStatusItem!
    private var nodeProcess: Process?
    private let port = 7880

    private var dataDir: URL {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let dir = appSupport.appendingPathComponent("NoetrelCore/data", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMenus()
        setupStatusItem()
        setupWindow()
        startBundledServerIfNeeded()
        waitForServerAndLoad()
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopServer()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { window.makeKeyAndOrderFront(nil) }
        return true
    }

    private func setupMenus() {
        let mainMenu = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu(title: "Noetrel Core")
        appMenu.addItem(withTitle: "Reload Workbench", action: #selector(reloadPage), keyEquivalent: "r")
        appMenu.addItem(withTitle: "Open in Browser", action: #selector(openInBrowser), keyEquivalent: "b")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "Quit Noetrel Core", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        NSApp.mainMenu = mainMenu
    }

    private func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let btn = statusItem.button {
            if let img = Bundle.main.image(forResource: "TrayTemplate") {
                img.isTemplate = true
                btn.image = img
            } else {
                btn.title = "NC"
            }
        }
        let menu = NSMenu()
        menu.addItem(withTitle: "Open Noetrel Core", action: #selector(showWindow), keyEquivalent: "")
        menu.addItem(withTitle: "Open in Browser (127.0.0.1:7880)", action: #selector(openInBrowser), keyEquivalent: "")
        menu.addItem(withTitle: "Restart Core Server", action: #selector(restartServer), keyEquivalent: "")
        menu.addItem(NSMenuItem.separator())
        menu.addItem(withTitle: "Quit Noetrel Core", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        statusItem.menu = menu
    }

    private func setupWindow() {
        let frame = NSRect(x: 0, y: 0, width: 1360, height: 860)
        window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Noetrel Core — Engineering & Business Harness"
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(red: 14.0/255.0, green: 17.0/255.0, blue: 22.0/255.0, alpha: 1.0)
        window.center()
        window.delegate = self

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        webView = WKWebView(frame: window.contentView!.bounds, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.setValue(false, forKey: "drawsBackground")
        webView.loadHTMLString(
            "<html><body style='background:#0e1116;color:#e6edf3;font-family:-apple-system,sans-serif;display:grid;place-items:center;height:100vh;margin:0'><div style='text-align:center'><h2 style='color:#22d3ee;margin:0'>Noetrel Core</h2><p style='color:#8b949e'>Starting local engineering &amp; business harness on 127.0.0.1:7880...</p></div></body></html>",
            baseURL: nil
        )
        window.contentView?.addSubview(webView)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func buildWorkbenchURL() -> URL {
        let tokFile = dataDir.appendingPathComponent("desktop-session.token")
        if let raw = try? String(contentsOf: tokFile, encoding: .utf8) {
            let tok = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !tok.isEmpty, let encoded = tok.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed),
               let url = URL(string: "http://127.0.0.1:\(port)/desktop-auth?token=\(encoded)") {
                return url
            }
        }
        return URL(string: "http://127.0.0.1:\(port)/")!
    }

    private func isHealthy() -> Bool {
        let sem = DispatchSemaphore(value: 0)
        var ok = false
        var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/api/health")!)
        req.timeoutInterval = 0.8
        URLSession.shared.dataTask(with: req) { _, resp, _ in
            if let http = resp as? HTTPURLResponse, http.statusCode == 200 { ok = true }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 1.0)
        return ok
    }

    private func startBundledServerIfNeeded() {
        if isHealthy() { return }
        stopServer()
        guard let resURL = Bundle.main.resourceURL else { return }
        let nodeURL = resURL.appendingPathComponent("node/bin/node")
        let serverDir = resURL.appendingPathComponent("server")
        let entryURL = serverDir.appendingPathComponent("src/main.ts")
        guard FileManager.default.fileExists(atPath: nodeURL.path),
              FileManager.default.fileExists(atPath: entryURL.path) else { return }

        let proc = Process()
        proc.executableURL = nodeURL
        proc.arguments = [entryURL.path]
        proc.currentDirectoryURL = serverDir
        var env = ProcessInfo.processInfo.environment
        env["NOETREL_CORE_HOST"] = "127.0.0.1"
        env["NOETREL_CORE_PORT"] = "\(port)"
        env["NOETREL_CORE_DATA"] = dataDir.path
        env["NOETREL_CORE_DESKTOP_BOOTSTRAP"] = "1"
        proc.environment = env
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        try? proc.run()
        nodeProcess = proc
    }

    private func stopServer() {
        if let p = nodeProcess, p.isRunning {
            p.terminate()
            p.waitUntilExit()
        }
        nodeProcess = nil
    }

    private func waitForServerAndLoad() {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            for _ in 0..<60 {
                if self.isHealthy() { break }
                Thread.sleep(forTimeInterval: 0.25)
            }
            DispatchQueue.main.async {
                self.webView.load(URLRequest(url: self.buildWorkbenchURL()))
            }
        }
    }

    @objc private func showWindow() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func reloadPage() {
        webView.reload()
    }

    @objc private func openInBrowser() {
        NSWorkspace.shared.open(buildWorkbenchURL())
    }

    @objc private func restartServer() {
        stopServer()
        startBundledServerIfNeeded()
        waitForServerAndLoad()
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
