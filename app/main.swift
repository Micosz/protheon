// Protheon.app: a window for the local Protheon server. It starts the server, shows its page, and stops it on quit.
import Carbon.HIToolbox
import Cocoa
import UserNotifications
import WebKit

/** The page fills the whole window, so this strip at the top is what moves it. */
final class DragStrip: NSView {
  override var mouseDownCanMoveWindow: Bool { true }
  override func mouseDown(with event: NSEvent) {
    if event.clickCount == 2 { window?.performZoom(nil) }
    else { window?.performDrag(with: event) }
  }
}

final class App: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandlerWithReply,
  UNUserNotificationCenterDelegate {
  let server = Process()
  let log = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/Protheon.log")
  var output = Data()
  var origin: URL?
  var ready = false
  var waitingFolder: String?
  var waitingChat: String?
  var quitting = false
  var window: NSWindow!
  var web: WKWebView!
  var statusItem: NSStatusItem!
  var quickPanel: NSPanel!
  var quickInput: NSTextField!
  var hotKeyRef: EventHotKeyRef?

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSWindow.allowsAutomaticWindowTabbing = false
    NSApp.mainMenu = makeMenu()
    UNUserNotificationCenter.current().delegate = self

    let settings = WKWebViewConfiguration()
    settings.websiteDataStore = .nonPersistent() // The session cookie must not outlive the server.
    settings.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "samut")
    web = WKWebView(frame: .zero, configuration: settings)
    web.navigationDelegate = self
    web.uiDelegate = self
    web.loadHTMLString("<body style='background:#e4f5ec;color:#0e1512'><p style='font:16px system-ui;text-align:center;margin-top:45vh'>Opening Protheon", baseURL: nil)

    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1240, height: 820),
                      styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
    window.title = "Protheon"
    window.minSize = NSSize(width: 480, height: 400)
    window.isReleasedWhenClosed = false // Closing the window keeps the runs going.
    window.titlebarAppearsTransparent = true
    window.titleVisibility = .hidden
    window.backgroundColor = NSColor(red: 0.894, green: 0.961, blue: 0.925, alpha: 1)
    let content = NSView(frame: NSRect(x: 0, y: 0, width: 1240, height: 820))
    web.frame = content.bounds
    web.autoresizingMask = [.width, .height]
    let strip = DragStrip(frame: NSRect(x: 0, y: content.bounds.height - 28, width: content.bounds.width, height: 28))
    strip.autoresizingMask = [.width, .minYMargin]
    content.addSubview(web)
    content.addSubview(strip)
    window.contentView = content
    window.center()
    window.setFrameAutosaveName("main")
    setupMenuBarAndQuickCapture()
    showWindow()
    startServer()
  }

  func showWindow() {
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
  }

  func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool {
    showWindow()
    return false
  }

  // MARK: Server

  func startServer() {
    do {
      try FileManager.default.createDirectory(at: log.deletingLastPathComponent(), withIntermediateDirectories: true)
      FileManager.default.createFile(atPath: log.path, contents: nil, attributes: [.posixPermissions: 0o600])
      let pipe = Pipe()
      server.executableURL = URL(fileURLWithPath: "/bin/sh")
      server.arguments = [Bundle.main.path(forResource: "start", ofType: "sh")!]
      // Protheon stops by itself if this app is killed.
      server.environment = ProcessInfo.processInfo.environment.merging(["SAMUT_APP_PID": String(getpid())]) { $1 }
      server.standardInput = FileHandle.nullDevice
      server.standardOutput = pipe
      server.standardError = try FileHandle(forWritingTo: log)
      server.terminationHandler = { _ in DispatchQueue.main.async { self.serverEnded() } }
      pipe.fileHandleForReading.readabilityHandler = { handle in
        let data = handle.availableData
        if data.isEmpty { handle.readabilityHandler = nil }
        DispatchQueue.main.async { self.read(data) }
      }
      try server.run()
    } catch {
      fail(error.localizedDescription)
    }
  }

  /// The server prints "login <url>" once it is ready. The URL holds a one-time token, so it is never logged.
  func read(_ data: Data) {
    output.append(data)
    while let end = output.firstIndex(of: 10) {
      let line = String(decoding: output[output.startIndex..<end], as: UTF8.self)
      output.removeSubrange(output.startIndex...end)
      if line.hasPrefix("login "), let url = URL(string: String(line.dropFirst(6))) {
        origin = url
        web.load(URLRequest(url: url))
      } else if line.hasPrefix("done "), let run = try? JSONDecoder().decode([String: String].self, from: Data(line.utf8.dropFirst(5))) {
        notify(run)
      }
    }
  }

  /// Tells the user that a run ended while they were in another app.
  func notify(_ run: [String: String]) {
    guard !NSApp.isActive, !quitting, let status = run["status"], status != "stopped", let chat = run["chatId"] else { return }
    NSApp.requestUserAttention(.informationalRequest)
    let content = UNMutableNotificationContent()
    content.title = run["title"] ?? "Protheon"
    content.body = ["succeeded": "Finished", "quota_exhausted": "Limit reached before it finished"][status] ?? "It did not finish"
    content.sound = .default
    content.userInfo = ["chat": chat]
    let center = UNUserNotificationCenter.current()
    center.requestAuthorization(options: [.alert, .sound]) { allowed, _ in
      if allowed { center.add(UNNotificationRequest(identifier: chat, content: content, trigger: nil)) }
    }
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                              withCompletionHandler done: @escaping () -> Void) {
    let chat = response.notification.request.content.userInfo["chat"] as? String
    DispatchQueue.main.async {
      self.showWindow()
      self.waitingChat = chat
      self.openWaiting()
      done()
    }
  }

  func serverEnded() {
    if quitting { return NSApp.reply(toApplicationShouldTerminate: true) }
    let text = (try? String(contentsOf: log, encoding: .utf8)) ?? ""
    fail(text.split(separator: "\n").suffix(3).joined(separator: "\n"))
  }

  func fail(_ reason: String) {
    let alert = NSAlert()
    alert.messageText = "Protheon stopped"
    alert.informativeText = "\(reason)\n\nThe full log is at ~/Library/Logs/Protheon.log"
    alert.runModal()
    NSApp.terminate(nil)
  }

  func applicationShouldTerminate(_ app: NSApplication) -> NSApplication.TerminateReply {
    guard server.isRunning, !quitting else { return .terminateNow }
    quitting = true
    window.orderOut(nil)
    server.terminate() // Protheon stops its runs and makes a last backup first.
    DispatchQueue.main.asyncAfter(deadline: .now() + 30) { app.reply(toApplicationShouldTerminate: true) }
    return .terminateLater
  }

  // MARK: Page

  func isProtheon(_ scheme: String?, _ host: String?, _ port: Int?) -> Bool {
    origin != nil && scheme == "http" && host == origin?.host && port == origin?.port
  }

  func isExportURL(_ url: URL?) -> Bool {
    guard let url, isProtheon(url.scheme, url.host, url.port) else { return false }
    let parts = url.pathComponents
    return parts.count == 5 && parts[1] == "api" && parts[2] == "chats" && parts[4] == "export"
  }

  func webView(_ web: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    let url = action.request.url
    if action.shouldPerformDownload {
      decisionHandler(action.sourceFrame.isMainFrame && isExportURL(url) ? .download : .cancel)
      return
    }
    let ours = url?.absoluteString == "about:blank" || isProtheon(url?.scheme, url?.host, url?.port)
    if ours && action.sourceFrame.isMainFrame && isExportURL(url) {
      decisionHandler(.download)
      return
    }
    decisionHandler(ours && action.targetFrame != nil ? .allow : .cancel)
    // A preview is a page made by an agent, so only the main page may ask to open a link.
    guard !ours, let url, ["http", "https"].contains(url.scheme), action.navigationType == .linkActivated, action.sourceFrame.isMainFrame else { return }
    let alert = NSAlert()
    alert.messageText = "Open this link in your browser?"
    alert.informativeText = url.absoluteString
    alert.addButton(withTitle: "Open")
    alert.addButton(withTitle: "Cancel")
    alert.beginSheetModal(for: window) { if $0 == .alertFirstButtonReturn { NSWorkspace.shared.open(url) } }
  }

  func webView(_ web: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
    if !response.canShowMIMEType || isExportURL(response.response.url) {
      decisionHandler(response.isForMainFrame && isExportURL(response.response.url) ? .download : .cancel)
      return
    }
    decisionHandler(.allow)
  }

  func webView(_ web: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
    download.delegate = self
  }

  func webView(_ web: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
    download.delegate = self
  }

  func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                completionHandler: @escaping (URL?) -> Void) {
    let panel = NSSavePanel()
    panel.nameFieldStringValue = suggestedFilename.isEmpty ? "chat.md" : suggestedFilename
    panel.canCreateDirectories = true
    panel.beginSheetModal(for: window) { choice in
      guard choice == .OK, let dest = panel.url else {
        download.cancel()
        return completionHandler(nil)
      }
      // WKDownload refuses to overwrite an existing file even after NSSavePanel asked the user.
      if FileManager.default.fileExists(atPath: dest.path) { try? FileManager.default.removeItem(at: dest) }
      completionHandler(dest)
    }
  }

  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    let ns = error as NSError
    if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
    let alert = NSAlert()
    alert.messageText = "Could not save the file"
    alert.informativeText = error.localizedDescription
    alert.beginSheetModal(for: window)
  }

  func webViewWebContentProcessDidTerminate(_ web: WKWebView) { web.reload() }

  /// The page says when it is ready, and may ask only for a folder the user picks, a file or folder to link, showing a path in Finder, and moving or zooming the window.
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                             replyHandler: @escaping (Any?, String?) -> Void) {
    let from = message.frameInfo.securityOrigin
    guard message.frameInfo.isMainFrame, isProtheon(from.protocol, from.host, from.port),
          let body = message.body as? [String: String] else { return replyHandler(nil, "refused") }
    if body["do"] == "ready" {
      ready = true
      replyHandler("", nil)
      openWaiting()
    } else if body["do"] == "pickFolder" {
      pickFolder { replyHandler($0 ?? "", nil) }
    } else if body["do"] == "pickLink" {
      pickFolder(orFile: true) { replyHandler($0 ?? "", nil) }
    } else if body["do"] == "reveal", let path = body["path"] {
      NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) // Shows it, never runs it.
      replyHandler("", nil)
    } else if body["do"] == "drag" {
      // The message arrives late, so the user may have let go already.
      if NSEvent.pressedMouseButtons & 1 == 1, let event = NSApp.currentEvent { window.performDrag(with: event) }
      replyHandler("", nil)
    } else if body["do"] == "zoom" {
      window.performZoom(nil)
      replyHandler("", nil)
    } else {
      replyHandler(nil, "refused")
    }
  }

  func pickFolder(orFile: Bool = false, _ done: @escaping (String?) -> Void) {
    let panel = NSOpenPanel()
    panel.canChooseFiles = orFile
    panel.canChooseDirectories = true
    panel.canCreateDirectories = true
    panel.prompt = "Choose"
    panel.message = orFile ? "The agents read copies, unless you tick “Agents work here” on a folder" : "The agent can only change files inside the folder you choose"
    panel.beginSheetModal(for: window) { done($0 == .OK ? panel.url?.path : nil) }
  }

  func open(folder: String) {
    showWindow()
    waitingFolder = folder
    openWaiting()
  }

  func openWaiting() {
    guard ready else { return }
    for (name, value) in [("samut-folder", waitingFolder), ("samut-chat", waitingChat)] {
      guard let value else { continue }
      web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent(name, { detail: value }))",
                              arguments: ["name": name, "value": value], in: nil, in: .page)
    }
    waitingFolder = nil
    waitingChat = nil
  }

  /// A folder dropped on the Dock icon, or opened with Protheon from Finder.
  func application(_ app: NSApplication, open urls: [URL]) {
    guard let folder = urls.first(where: { $0.isFileURL && $0.hasDirectoryPath }) else { return }
    if window == nil { waitingFolder = folder.path } else { open(folder: folder.path) }
  }

  func webView(_ web: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping ([URL]?) -> Void) {
    let panel = NSOpenPanel()
    panel.allowsMultipleSelection = parameters.allowsMultipleSelection
    panel.canChooseDirectories = parameters.allowsDirectories
    panel.canChooseFiles = !parameters.allowsDirectories
    panel.prompt = "Attach"
    panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
  }

  func webView(_ web: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
               completionHandler: @escaping (Bool) -> Void) {
    let alert = NSAlert()
    alert.messageText = message
    alert.addButton(withTitle: "OK")
    alert.addButton(withTitle: "Cancel")
    alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
  }

  // MARK: Menu

  func press(_ id: String) {
    showWindow()
    guard ready else { return }
    web.callAsyncJavaScript("document.getElementById(id).click()", arguments: ["id": id], in: nil, in: .page)
  }
  @objc func newChat() { press("new-chat") }
  @objc func openSettings() { press("open-settings") }
  @objc func search() { press("open-search") }
  @objc func find() { press("open-find") }
  @objc func toggleSidebar() { press("toggle-nav") }
  @objc func toggleFiles() { press("toggle-files") }
  @objc func larger() { web.pageZoom = min(2, web.pageZoom + 0.1) }
  @objc func smaller() { web.pageZoom = max(0.6, web.pageZoom - 0.1) }
  @objc func normalSize() { web.pageZoom = 1 }
  @objc func reload() { if ready { web.reload() } }

  // MARK: Menu Bar & Quick Capture (#35)

  func setupMenuBarAndQuickCapture() {
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    if let button = statusItem.button {
      if let icon = NSImage(systemSymbolName: "bubble.left.and.text.bubble.right", accessibilityDescription: "Protheon") {
        icon.isTemplate = true
        button.image = icon
      } else {
        button.title = "P"
      }
      button.toolTip = "Protheon Quick Ask (⌥Space)"
    }
    let menu = NSMenu()
    menu.addItem(NSMenuItem(title: "Quick Ask… (⌥Space)", action: #selector(toggleQuickCapture), keyEquivalent: ""))
    menu.addItem(NSMenuItem(title: "Open Protheon", action: #selector(openMainWindow), keyEquivalent: ""))
    menu.addItem(.separator())
    menu.addItem(NSMenuItem(title: "Quit Protheon", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
    statusItem.menu = menu

    let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 460, height: 64),
                        styleMask: [.titled, .closable, .nonactivatingPanel, .utilityWindow],
                        backing: .buffered, defer: false)
    panel.title = "Quick Ask"
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
    panel.hidesOnDeactivate = true
    panel.isReleasedWhenClosed = false

    let input = NSTextField(frame: NSRect(x: 14, y: 16, width: 356, height: 32))
    input.placeholderString = "Ask Protheon…"
    input.font = .systemFont(ofSize: 14)
    input.target = self
    input.action = #selector(submitQuickCapture)

    let send = NSButton(frame: NSRect(x: 378, y: 14, width: 68, height: 36))
    send.title = "Send"
    send.bezelStyle = .rounded
    send.keyEquivalent = "\r"
    send.target = self
    send.action = #selector(submitQuickCapture)

    let holder = NSView(frame: NSRect(x: 0, y: 0, width: 460, height: 64))
    holder.addSubview(input)
    holder.addSubview(send)
    panel.contentView = holder
    quickPanel = panel
    quickInput = input

    registerQuickHotKey()
  }

  func registerQuickHotKey() {
    let hotKeyID = EventHotKeyID(signature: 0x50525448, id: 1) // "PRTH"
    let status = RegisterEventHotKey(UInt32(kVK_Space), UInt32(optionKey), hotKeyID, GetApplicationEventTarget(), 0, &hotKeyRef)
    guard status == noErr else { return }
    var eventSpec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    InstallEventHandler(GetApplicationEventTarget(), { _, _, userData in
      guard let userData else { return noErr }
      let app = Unmanaged<App>.fromOpaque(userData).takeUnretainedValue()
      DispatchQueue.main.async { app.toggleQuickCapture() }
      return noErr
    }, 1, &eventSpec, Unmanaged.passUnretained(self).toOpaque(), nil)
  }

  @objc func openMainWindow() { showWindow() }

  @objc func toggleQuickCapture() {
    if quickPanel.isVisible {
      quickPanel.orderOut(nil)
      return
    }
    if let screen = NSScreen.main?.visibleFrame {
      let x = screen.midX - quickPanel.frame.width / 2
      let y = screen.midY + screen.height * 0.2
      quickPanel.setFrameOrigin(NSPoint(x: x, y: y))
    } else {
      quickPanel.center()
    }
    quickInput.stringValue = ""
    quickPanel.makeKeyAndOrderFront(nil)
    quickPanel.makeFirstResponder(quickInput)
    NSApp.activate(ignoringOtherApps: true)
  }

  @objc func submitQuickCapture() {
    let prompt = quickInput.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !prompt.isEmpty else { return }
    quickPanel.orderOut(nil)
    showWindow()
    guard ready else { return }
    web.callAsyncJavaScript(
      """
      const newBtn = document.getElementById('new-chat');
      if (newBtn) newBtn.click();
      setTimeout(() => {
        const box = document.querySelector('#desk .composer textarea') || document.querySelector('textarea');
        if (!box) return;
        box.value = text;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.focus();
      }, 150);
      """,
      arguments: ["text": prompt], in: nil, in: .page
    )
  }
  @objc func openFolder() {
    showWindow()
    if window.attachedSheet == nil { pickFolder { if let folder = $0 { self.open(folder: folder) } } }
  }
  @objc func printChat() {
    showWindow()
    guard ready, window.attachedSheet == nil else { return }
    web.callAsyncJavaScript(
      "return document.getElementById('desk')?.dataset.page === 'chat' ? (document.getElementById('title')?.textContent?.trim() || 'Chat') : ''",
      arguments: [:], in: nil, in: .page
    ) { result in
      guard case .success(let value) = result, let title = value as? String, !title.isEmpty else { return }
      let info = NSPrintInfo.shared.copy() as! NSPrintInfo
      info.isHorizontallyCentered = false
      info.isVerticallyCentered = false
      let op = self.web.printOperation(with: info)
      op.view?.frame = self.web.bounds // A web view prints blank pages while this view has no size.
      op.jobTitle = title
      op.showsPrintPanel = true
      op.showsProgressPanel = true
      op.runModal(for: self.window, delegate: nil, didRun: nil, contextInfo: nil)
    }
  }

  func makeMenu() -> NSMenu {
    let bar = NSMenu()
    func add(_ title: String, _ items: [NSMenuItem]) {
      let menu = NSMenu(title: title)
      menu.items = items
      let holder = NSMenuItem()
      holder.submenu = menu
      bar.addItem(holder)
    }
    func item(_ title: String, _ action: Selector, _ key: String, _ modifiers: NSEvent.ModifierFlags = .command) -> NSMenuItem {
      let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
      item.keyEquivalentModifierMask = modifiers
      return item
    }
    add("Protheon", [
      item("About Protheon", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""), .separator(),
      item("Settings…", #selector(openSettings), ","), .separator(),
      item("Hide Protheon", #selector(NSApplication.hide(_:)), "h"),
      item("Quit Protheon", #selector(NSApplication.terminate(_:)), "q"),
    ])
    add("File", [
      item("New Chat", #selector(newChat), "n"),
      item("Open Folder…", #selector(openFolder), "o"), .separator(),
      item("Print…", #selector(printChat), "p"), .separator(),
      item("Close Window", #selector(NSWindow.performClose(_:)), "w"),
    ])
    // Without these items the usual shortcuts do nothing in the page.
    add("Edit", [
      item("Undo", Selector(("undo:")), "z"), item("Redo", Selector(("redo:")), "z", [.command, .shift]), .separator(),
      item("Cut", #selector(NSText.cut(_:)), "x"), item("Copy", #selector(NSText.copy(_:)), "c"),
      item("Paste", #selector(NSText.paste(_:)), "v"), item("Select All", #selector(NSText.selectAll(_:)), "a"),
    ])
    add("View", [
      item("Search Chats", #selector(search), "k"),
      item("Find in Chat", #selector(find), "f"),
      item("Sidebar", #selector(toggleSidebar), "\\"),
      item("Files", #selector(toggleFiles), "j"), .separator(),
      item("Zoom In", #selector(larger), "+"), item("Zoom Out", #selector(smaller), "-"), item("Actual Size", #selector(normalSize), "0"),
    ])
    add("Window", [
      item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
      item("Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]),
      item("Reload", #selector(reload), "r"),
    ])
    return bar
  }
}

let delegate = App()
NSApplication.shared.delegate = delegate
NSApplication.shared.setActivationPolicy(.regular)
NSApplication.shared.run()
