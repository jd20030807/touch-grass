import AppKit
import CoreGraphics
import Foundation
import WebKit

private struct ReminderRequest: Decodable {
    let url: String
    let variant: String?
    let rewardReceipt: UUID?
}

private struct SessionLease: Decodable {
    let schemaVersion: Int
    let active: Bool
    let host: String
    let awayResetMinutes: Double
    let updatedAt: String
}

private struct SessionContext {
    var hosts: Set<String> = []
    var awayResetMinutes: Double = 10
}

private struct TouchGrassConfiguration: Decodable {
    let idleResetMinutes: Double?
}

struct ShopDismissal {
    private var outsideSince: TimeInterval?

    mutating func opacity(at now: TimeInterval, keepOpen: Bool, reduceMotion: Bool) -> CGFloat {
        if keepOpen {
            outsideSince = nil
            return 1
        }
        if outsideSince == nil { outsideSince = now }
        let fadeElapsed = now - (outsideSince ?? now) - 5
        if fadeElapsed < 0 { return 1 }
        if reduceMotion { return 0 }
        return CGFloat(max(0, 1 - fadeElapsed / 0.22))
    }
}

@MainActor
private enum PresenceDetector {
    private static let codexBundleIdentifier = "com.openai.codex"
    private static let claudeDesktopBundleIdentifier = "com.anthropic.claudefordesktop"
    private static let recentInputSeconds: Double = 90

    // Exact identifiers, because substring matching credited any application
    // whose name merely contained "zed", "warp", or "cursor".
    private static let terminalBundleIdentifiers: Set<String> = [
        "com.apple.terminal",
        "com.googlecode.iterm2",
        "dev.warp.warp-stable",
        "dev.warp.warp-preview",
        "com.microsoft.vscode",
        "com.microsoft.vscodeinsiders",
        "com.visualstudio.code.oss",
        "com.vscodium",
        "com.todesktop.230313mzl4w4u92",
        "com.github.wez.wezterm",
        "org.alacritty",
        "io.alacritty",
        "com.mitchellh.ghostty",
        "net.kovidgoyal.kitty",
        "co.zeit.hyper",
        "org.tabby",
        "dev.zed.zed",
        "dev.zed.zed-preview",
        "dev.zed.zed-dev",
        "com.google.android.studio"
    ]

    // Claude Code ships a JetBrains plugin, and JetBrains uses one reverse-DNS
    // vendor prefix across every IDE. Anchoring on the vendor keeps this precise
    // — unlike the substring matching this replaced — without naming each product.
    private static let ideVendorPrefixes = ["com.jetbrains."]

    static func foregroundMatches(_ hosts: Set<String>) -> Bool {
        guard let application = NSWorkspace.shared.frontmostApplication else { return false }
        let bundleIdentifier = application.bundleIdentifier?.lowercased() ?? ""

        return foregroundMatches(bundleIdentifier: bundleIdentifier, hosts: hosts)
    }

    static func foregroundMatches(bundleIdentifier: String, hosts: Set<String>) -> Bool {
        let normalizedIdentifier = bundleIdentifier.lowercased()

        let isCodexDesktop = normalizedIdentifier == codexBundleIdentifier
        let isClaudeDesktop = normalizedIdentifier == claudeDesktopBundleIdentifier
        // Desktop apps are first-class hosts. The companion can recognize them
        // without reading a task, prompt, title, or plugin hook, so reopening
        // either app resumes counting automatically.
        if isCodexDesktop || isClaudeDesktop { return true }

        // A terminal counts for whichever agent holds the lease. Both Codex and
        // Claude Code are commonly run from one, and the lease already says
        // which of them is live.
        let isTerminalHost = terminalBundleIdentifiers.contains(normalizedIdentifier)
            || ideVendorPrefixes.contains { normalizedIdentifier.hasPrefix($0) }

        if isTerminalHost && !hosts.isDisjoint(with: ["codex", "claude-code", "agent"]) { return true }
        return false
    }

    static func hasRecentInput() -> Bool {
        guard let anyInputEvent = CGEventType(rawValue: UInt32.max) else { return false }
        let idleSeconds = CGEventSource.secondsSinceLastEventType(
            .combinedSessionState,
            eventType: anyInputEvent
        )
        return idleSeconds.isFinite && idleSeconds >= 0 && idleSeconds <= recentInputSeconds
    }
}

@MainActor
private final class ReminderPanel: NSPanel {
    override var canBecomeKey: Bool { true }
}

@MainActor
final class TouchGrassApp: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKScriptMessageHandlerWithReply {
    private var panel: NSPanel?
    private var webView: WKWebView?
    private var statusItem: NSStatusItem?
    private var popupVariant = ""
    private var shopAutoDismiss = false
    private var shopDismissal = ShopDismissal()
    private var shopBounds: NSRect?
    private var shopTimer: Timer?
    private var claimReceipt: String?
    private var previewReminderURL: URL?
    private var rewardsInFlight = false
    private var pollTimer: Timer?
    private var heartbeatTimer: Timer?
    private var presenceTimer: Timer?
    private var schedulerTimer: Timer?
    private var schedulerProcess: Process?
    private var isTerminating = false

    private let previewMode: Bool = {
        let environment = ProcessInfo.processInfo.environment
        return environment["TOUCH_GRASS_REWARDS_PREVIEW"] == "1"
            && !(environment["TOUCH_GRASS_BRIDGE_DIR"] ?? "").isEmpty
            && !(environment["TOUCH_GRASS_HOME"] ?? "").isEmpty
    }()

    private var rewardsBusy: Bool { popupVariant == "shop" || rewardsInFlight }

    private var bundledReminderPage: URL? {
        guard let script = Bundle.main.infoDictionary?["TouchGrassMonitorScript"] as? String,
              !script.isEmpty else { return nil }
        return URL(fileURLWithPath: script).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("ui/reminder.html")
    }

    private let helperInstanceId = UUID().uuidString
    private var stretchId = UUID().uuidString
    private var stretchEngagedMilliseconds: Double = 0
    private var lastSampleUptime = ProcessInfo.processInfo.systemUptime
    private var disengagedSince: Date?
    private var startFreshStretchOnNextEngagement = false
    private var currentAwayResetMinutes: Double = 10

    private let sessionLeaseSeconds: Double = 35 * 60
    // The "agent" fallback matches any supported terminal or editor, so a lease
    // from an unknown host that crashed without SessionEnd cleanup should stop
    // counting presence quickly instead of lingering for the full lease window.
    private let fallbackHostLeaseSeconds: Double = 5 * 60

    private func leaseLifetime(forHost host: String) -> Double {
        host == "agent" ? fallbackHostLeaseSeconds : sessionLeaseSeconds
    }

    private let queueDirectory: URL = {
        if let override = ProcessInfo.processInfo.environment["TOUCH_GRASS_BRIDGE_DIR"], !override.isEmpty {
            return URL(fileURLWithPath: override, isDirectory: true)
        }
        return FileManager.default.temporaryDirectory
            .appendingPathComponent("touch-grass-\(getuid())", isDirectory: true)
    }()

    private var requestURL: URL { queueDirectory.appendingPathComponent("reminder.json") }
    private var heartbeatURL: URL { queueDirectory.appendingPathComponent("helper.json") }
    private var presenceURL: URL { queueDirectory.appendingPathComponent("presence.json") }
    private var sessionsDirectory: URL { queueDirectory.appendingPathComponent("sessions", isDirectory: true) }

    private let fractionalDateFormatter: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private let dateFormatter = ISO8601DateFormatter()

    func applicationDidFinishLaunching(_ notification: Notification) {
        do {
            try FileManager.default.createDirectory(
                at: queueDirectory,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            try FileManager.default.setAttributes(
                [.posixPermissions: 0o700],
                ofItemAtPath: queueDirectory.path
            )
            try FileManager.default.createDirectory(
                at: sessionsDirectory,
                withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700]
            )
            if !previewMode {
                ensureScheduler()
                samplePresence()
            }
            writeHeartbeat()
        } catch {
            presentStartupError(error.localizedDescription)
            return
        }

        pollTimer = Timer.scheduledTimer(
            timeInterval: 0.25,
            target: self,
            selector: #selector(checkForReminder),
            userInfo: nil,
            repeats: true
        )
        heartbeatTimer = Timer.scheduledTimer(
            timeInterval: 1,
            target: self,
            selector: #selector(writeHeartbeat),
            userInfo: nil,
            repeats: true
        )
        if !previewMode {
            presenceTimer = Timer.scheduledTimer(
                timeInterval: 5,
                target: self,
                selector: #selector(samplePresence),
                userInfo: nil,
                repeats: true
            )
            schedulerTimer = Timer.scheduledTimer(
                timeInterval: 10,
                target: self,
                selector: #selector(ensureScheduler),
                userInfo: nil,
                repeats: true
            )
        }
        setUpMenu()
        checkForReminder()
    }

    func applicationWillTerminate(_ notification: Notification) {
        isTerminating = true
        shopTimer?.invalidate()
        schedulerProcess?.terminate()
        try? FileManager.default.removeItem(at: heartbeatURL)
        try? FileManager.default.removeItem(at: presenceURL)
    }

    @objc private func ensureScheduler() {
        guard !isTerminating, schedulerProcess?.isRunning != true else { return }
        schedulerProcess = nil
        guard
            let nodePath = Bundle.main.infoDictionary?["TouchGrassNodeExecutable"] as? String,
            let monitorScript = Bundle.main.infoDictionary?["TouchGrassMonitorScript"] as? String,
            FileManager.default.isExecutableFile(atPath: nodePath),
            FileManager.default.fileExists(atPath: monitorScript)
        else {
            writeHeartbeat()
            return
        }

        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        process.arguments = [monitorScript, "monitor"]
        var environment = ProcessInfo.processInfo.environment
        environment["TOUCH_GRASS_PARENT_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        process.environment = environment
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            schedulerProcess = process
        } catch {
            schedulerProcess = nil
        }
        writeHeartbeat()
    }

    @objc private func writeHeartbeat() {
        let heartbeat: [String: Any] = [
            "pid": ProcessInfo.processInfo.processIdentifier,
            // Lets the plugin notice it is talking to an older helper build.
            "version": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "unknown",
            "schedulerReady": schedulerProcess?.isRunning == true,
            "directAppTracking": true,
            "rewardsReady": bundledReminderPage != nil,
            "rewardsBusy": rewardsBusy,
            "updatedAt": ISO8601DateFormatter().string(from: Date())
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: heartbeat) else { return }
        try? data.write(to: heartbeatURL, options: .atomic)
        try? FileManager.default.setAttributes(
            [.posixPermissions: 0o600],
            ofItemAtPath: heartbeatURL.path
        )
    }

    private func parseDate(_ value: String) -> Date? {
        fractionalDateFormatter.date(from: value) ?? dateFormatter.date(from: value)
    }

    private func activeSessionContext(at now: Date) -> SessionContext {
        let configuredReset = configuredAwayResetMinutes()
        var context = SessionContext(awayResetMinutes: configuredReset)
        guard let leaseURLs = try? FileManager.default.contentsOfDirectory(
            at: sessionsDirectory,
            includingPropertiesForKeys: nil,
            options: [.skipsHiddenFiles]
        ) else { return context }

        for leaseURL in leaseURLs where leaseURL.pathExtension == "json" {
            guard
                let data = try? Data(contentsOf: leaseURL),
                let lease = try? JSONDecoder().decode(SessionLease.self, from: data),
                lease.schemaVersion == 1,
                lease.active,
                let updatedAt = parseDate(lease.updatedAt)
            else { continue }

            if now.timeIntervalSince(updatedAt) > leaseLifetime(forHost: lease.host.lowercased()) {
                try? FileManager.default.removeItem(at: leaseURL)
                continue
            }
            context.hosts.insert(lease.host.lowercased())
        }
        return context
    }

    private func configuredAwayResetMinutes() -> Double {
        let environment = ProcessInfo.processInfo.environment
        let dataDirectory: URL
        if let override = environment["TOUCH_GRASS_HOME"], !override.isEmpty {
            dataDirectory = URL(fileURLWithPath: override, isDirectory: true)
        } else {
            dataDirectory = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent(".touch-grass", isDirectory: true)
        }
        let configURL = dataDirectory.appendingPathComponent("config.json")
        guard
            let data = try? Data(contentsOf: configURL),
            let config = try? JSONDecoder().decode(TouchGrassConfiguration.self, from: data),
            let requested = config.idleResetMinutes,
            requested.isFinite
        else { return currentAwayResetMinutes }

        currentAwayResetMinutes = min(180, max(1, requested))
        return currentAwayResetMinutes
    }

    private func foregroundMatches(_ hosts: Set<String>) -> Bool {
        PresenceDetector.foregroundMatches(hosts)
    }

    private func hasRecentInput() -> Bool {
        PresenceDetector.hasRecentInput()
    }

    @objc private func samplePresence() {
        let now = Date()
        let uptime = ProcessInfo.processInfo.systemUptime
        let elapsedSeconds = min(10, max(0, uptime - lastSampleUptime))
        lastSampleUptime = uptime

        let sessions = activeSessionContext(at: now)
        let engaged = foregroundMatches(sessions.hosts) && hasRecentInput()

        if engaged {
            if let disengagedSince,
               now.timeIntervalSince(disengagedSince) >= sessions.awayResetMinutes * 60 {
                startFreshStretchOnNextEngagement = true
            }
            if startFreshStretchOnNextEngagement {
                stretchId = UUID().uuidString
                stretchEngagedMilliseconds = 0
                startFreshStretchOnNextEngagement = false
            }
            disengagedSince = nil
            stretchEngagedMilliseconds += elapsedSeconds * 1_000
        } else {
            if disengagedSince == nil { disengagedSince = now }
            if let disengagedSince,
               now.timeIntervalSince(disengagedSince) >= sessions.awayResetMinutes * 60 {
                startFreshStretchOnNextEngagement = true
            }
        }

        let snapshot: [String: Any] = [
            "schemaVersion": 1,
            "helperInstanceId": helperInstanceId,
            "stretchId": stretchId,
            "stretchEngagedMs": Int(stretchEngagedMilliseconds.rounded()),
            "sampledAt": dateFormatter.string(from: now),
            "engaged": engaged
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: snapshot) else { return }
        try? data.write(to: presenceURL, options: .atomic)
        try? FileManager.default.setAttributes(
            [.posixPermissions: 0o600],
            ofItemAtPath: presenceURL.path
        )
    }

    @objc private func checkForReminder() {
        guard !rewardsBusy else { return }
        guard let data = try? Data(contentsOf: requestURL) else { return }
        try? FileManager.default.removeItem(at: requestURL)
        guard
            let request = try? JSONDecoder().decode(ReminderRequest.self, from: data),
            let url = URL(string: request.url),
            url.isFileURL,
            isReminderPage(url)
        else { return }
        let variant = request.variant ?? ""
        if ["reminder", "preview", "shop"].contains(variant),
           let localPage = bundledReminderPage,
           FileManager.default.fileExists(atPath: localPage.path),
           var components = URLComponents(url: localPage, resolvingAgainstBaseURL: false) {
            // Always use the helper's own UI for the rewards bridge. The
            // installed plugin may be calling from a different checkout.
            components.percentEncodedQuery = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedQuery
            if let localURL = components.url {
                if previewMode && variant == "preview" { previewReminderURL = localURL }
                showReminder(localURL, variant: variant, rewardReceipt: request.rewardReceipt)
                return
            }
        }
        showReminder(url, variant: "")
    }

    private func setUpMenu() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        let label = previewMode ? "Touch Grass Preview" : "Touch Grass"
        item.button?.image = NSImage(systemSymbolName: previewMode ? "leaf.circle" : "leaf", accessibilityDescription: label)
        item.button?.toolTip = label
        let menu = NSMenu()
        let shop = NSMenuItem(title: "Treat Shop…", action: #selector(openShop), keyEquivalent: "")
        shop.target = self
        menu.addItem(shop)
        if previewMode {
            let replay = NSMenuItem(title: "Show Test Reminder", action: #selector(replayPreview), keyEquivalent: "")
            replay.target = self
            menu.addItem(replay)
            menu.addItem(.separator())
            let quit = NSMenuItem(title: "Quit Touch Grass Preview", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
            quit.target = NSApp
            menu.addItem(quit)
        }
        item.menu = menu
        statusItem = item
    }

    @objc private func replayPreview() {
        guard !rewardsInFlight, let url = previewReminderURL else { return }
        showReminder(url, variant: "preview")
    }

    @objc private func openShop() {
        showShop()
    }

    private func showShop(from reminderURL: URL? = nil) {
        guard !rewardsInFlight, let page = bundledReminderPage,
              var shopURL = URLComponents(url: page, resolvingAgainstBaseURL: false) else { return }
        if popupVariant == "shop", !shopAutoDismiss {
            panel?.orderFrontRegardless()
            return
        }
        shopURL.percentEncodedQuery = reminderURL.flatMap {
            URLComponents(url: $0, resolvingAgainstBaseURL: false)?.percentEncodedQuery
        }
        if let url = shopURL.url {
            showReminder(url, variant: "shop", autoDismissShop: reminderURL != nil)
        }
    }

    // The queue directory is user-only, so this crosses no privilege boundary,
    // but the request still names a page to load. Accept only the plugin's own
    // reminder page so a stray writer cannot aim the web view somewhere else.
    private func isReminderPage(_ url: URL) -> Bool {
        let standardized = url.standardizedFileURL
        let components = standardized.pathComponents
        guard components.count >= 2 else { return false }
        return components[components.count - 2] == "ui"
            && components[components.count - 1] == "reminder.html"
            && FileManager.default.fileExists(atPath: standardized.path)
    }

    @objc private func updateShopDismissal() {
        guard let panel, let webView, let shopBounds, panel.isVisible else { return }
        let pointer = webView.convert(panel.convertPoint(fromScreen: NSEvent.mouseLocation), from: nil)
        let opacity = shopDismissal.opacity(
            at: ProcessInfo.processInfo.systemUptime,
            keepOpen: shopBounds.contains(pointer) || rewardsInFlight,
            reduceMotion: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        )
        if opacity == 0 { closeReminder() }
        else if panel.alphaValue != opacity { panel.alphaValue = opacity }
    }

    private func setShopBounds(_ body: [String: Any]) {
        guard let webView,
              let x = body["x"] as? CGFloat, let y = body["y"] as? CGFloat,
              let width = body["width"] as? CGFloat, let height = body["height"] as? CGFloat,
              x.isFinite, y.isFinite, width.isFinite, height.isFinite,
              width > 0, height > 0 else { return }
        // The page measures from its top edge. Convert to the native view so
        // the transparent space around the shop is excluded.
        let top = webView.isFlipped ? y : webView.bounds.height - y - height
        let bounds = webView.bounds.intersection(NSRect(x: x, y: top, width: width, height: height))
        guard !bounds.isEmpty else { return }
        shopBounds = bounds
        if shopTimer == nil {
            let timer = Timer(timeInterval: 1.0 / 30, target: self, selector: #selector(updateShopDismissal), userInfo: nil, repeats: true)
            RunLoop.main.add(timer, forMode: .common)
            shopTimer = timer
        }
        updateShopDismissal()
    }

    private func showReminder(_ url: URL, variant: String, rewardReceipt: UUID? = nil, autoDismissShop: Bool = false) {
        closeReminder()
        popupVariant = variant
        shopAutoDismiss = autoDismissShop
        claimReceipt = variant == "reminder" ? rewardReceipt?.uuidString.lowercased() : nil

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController.add(self, name: "touchGrass")
        if !variant.isEmpty {
            let mode = variant == "shop" ? "shop" : (claimReceipt == nil ? "demo" : "earn")
            let linger = previewMode && variant == "preview"
            configuration.userContentController.addUserScript(WKUserScript(
                source: "window.touchGrassPopup = { mode: '\(mode)', linger: \(linger), autoDismissShop: \(autoDismissShop) };",
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            ))
            configuration.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "touchGrassRewards")
        }

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.setValue(false, forKey: "drawsBackground")

        let width: CGFloat = variant == "shop" ? 434 : 414
        let height: CGFloat = variant == "shop" ? 402 : (variant.isEmpty ? 124 : 152)
        let visibleFrame = NSScreen.main?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let frame = NSRect(
            x: visibleFrame.maxX - width - 14,
            y: visibleFrame.maxY - height - 14,
            width: width,
            height: height
        )

        let panel = ReminderPanel(
            contentRect: frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        panel.hidesOnDeactivate = false
        // Leave pointer events in the web view for reminders. macOS can
        // otherwise treat a click on button padding as a grab on the window.
        panel.isMovableByWindowBackground = variant != "reminder" && variant != "preview"
        panel.becomesKeyOnlyIfNeeded = true
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.contentView = webView
        panel.isReleasedWhenClosed = false

        self.webView = webView
        self.panel = panel

        // Companion art can live anywhere the user keeps it, so this cannot be
        // narrowed to the plugin directory, but the whole filesystem is more
        // than the banner ever needs.
        webView.loadFileURL(url, allowingReadAccessTo: FileManager.default.homeDirectoryForCurrentUser)
        panel.orderFrontRegardless()
        writeHeartbeat()
    }

    private func closeReminder() {
        shopTimer?.invalidate()
        shopTimer = nil
        shopBounds = nil
        shopDismissal = ShopDismissal()
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "touchGrass")
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "touchGrassRewards", contentWorld: .page)
        panel?.orderOut(nil)
        panel?.close()
        panel = nil
        webView = nil
        popupVariant = ""
        shopAutoDismiss = false
        claimReceipt = nil
        writeHeartbeat()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard message.name == "touchGrass", message.frameInfo.isMainFrame,
              message.webView === webView else { return }
        if shopAutoDismiss, let body = message.body as? [String: Any], body["action"] as? String == "shop-bounds" {
            setShopBounds(body)
            return
        }
        guard !rewardsInFlight else { return }
        if message.body as? String == "close" { closeReminder() }
        if message.body as? String == "open-shop", popupVariant == "reminder" || popupVariant == "preview" {
            showShop(from: message.frameInfo.request.url)
        }
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard message.name == "touchGrassRewards", message.frameInfo.isMainFrame,
              let source = message.webView, source === webView, !rewardsInFlight,
              let body = message.body as? [String: String], let action = body["action"] else {
            replyHandler(nil, "Try again in a moment.")
            return
        }

        let arguments: [String]
        switch action {
        case "claim":
            guard let claimReceipt else {
                replyHandler(nil, "This reminder cannot earn a coin.")
                return
            }
            arguments = ["claim", claimReceipt]
        case "shop" where popupVariant == "shop":
            arguments = ["shop"]
        case "purchase" where popupVariant == "shop", "use" where popupVariant == "shop":
            guard let key = body["receiptId"], let id = UUID(uuidString: key),
                  let item = body["itemId"], ["biscuit", "saucer", "yarn"].contains(item) else {
                replyHandler(nil, "Choose an item and a companion to continue.")
                return
            }
            if action == "use" {
                guard let companion = body["companionId"],
                      companion.range(of: "^[a-z0-9][a-z0-9-]{0,47}$", options: .regularExpression) != nil else {
                    replyHandler(nil, "Choose a companion to continue.")
                    return
                }
                arguments = [action, id.uuidString, item, companion]
            } else {
                arguments = [action, id.uuidString, item]
            }
        default:
            replyHandler(nil, "That action is unavailable.")
            return
        }

        runRewards(arguments, replyHandler: replyHandler)
    }

    private func runRewards(_ arguments: [String], replyHandler: @escaping (Any?, String?) -> Void) {
        guard let nodePath = Bundle.main.infoDictionary?["TouchGrassNodeExecutable"] as? String,
              let script = Bundle.main.infoDictionary?["TouchGrassMonitorScript"] as? String else {
            replyHandler(nil, "The treat shop could not connect to Touch Grass.")
            return
        }
        let process = Process()
        let output = Pipe()
        process.executableURL = URL(fileURLWithPath: nodePath)
        process.arguments = [script, "rewards-action"] + arguments
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        rewardsInFlight = true
        writeHeartbeat()
        // Reading off the main thread also drains replies larger than the pipe buffer.
        let reader = output.fileHandleForReading
        do {
            try process.run()
            DispatchQueue.global(qos: .userInitiated).async {
                let data = reader.readDataToEndOfFile()
                process.waitUntilExit()
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.rewardsInFlight = false
                    self.writeHeartbeat()
                    if process.terminationStatus == 0,
                       let response = try? JSONSerialization.jsonObject(with: data) {
                        replyHandler(response, nil)
                    } else {
                        replyHandler(nil, "Couldn’t save that. Try again.")
                    }
                }
            }
        } catch {
            rewardsInFlight = false
            writeHeartbeat()
            replyHandler(nil, "Couldn’t connect to the treat shop. Try again.")
        }
    }

    private func presentStartupError(_ message: String) {
        let alert = NSAlert()
        alert.messageText = "Touch Grass could not start"
        alert.informativeText = message
        alert.runModal()
        NSApp.terminate(nil)
    }
}

@main
struct TouchGrassPopupMain {
    @MainActor
    static func main() {
        let app = NSApplication.shared
        let delegate = TouchGrassApp()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        app.run()
    }
}
