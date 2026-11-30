import WebKit

#if os(iOS)
import UIKit
typealias PlatformViewController = UIViewController
#elseif os(macOS)
import Cocoa
import SafariServices
typealias PlatformViewController = NSViewController
#endif

private let extensionBundleIdentifier = "com.ieasybooks.musicless.Extension"

#if os(macOS)
// Breaks the WKUserContentController -> handler retain cycle.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: ViewController?
    init(_ target: ViewController) { self.target = target }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.handleMessage(message)
    }
}
#endif

class ViewController: PlatformViewController, WKNavigationDelegate {

    @IBOutlet var webView: WKWebView!

#if os(macOS)
    private var didFinishLoading = false
#endif

    override func viewDidLoad() {
        super.viewDidLoad()

        webView.navigationDelegate = self

#if os(iOS)
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.isScrollEnabled = true
        webView.scrollView.alwaysBounceVertical = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        view.backgroundColor = .systemBackground
#elseif os(macOS)
        webView.configuration.userContentController.add(WeakScriptMessageHandler(self), name: "controller")
        webView.setValue(false, forKey: "drawsBackground")
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(applicationDidBecomeActive),
            name: NSApplication.didBecomeActiveNotification,
            object: nil
        )
#endif

        if let url = Bundle.main.url(forResource: "Main", withExtension: "html") {
            webView.loadFileURL(url, allowingReadAccessTo: Bundle.main.resourceURL!)
        }
    }

#if os(macOS)
    @objc private func applicationDidBecomeActive() {
        if didFinishLoading {
            refreshExtensionState()
        }
    }

    fileprivate func handleMessage(_ message: WKScriptMessage) {
        guard (message.body as? String) == "open-preferences" else { return }
        SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) { _ in }
    }
#endif

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
#if os(macOS)
        didFinishLoading = true
        refreshExtensionState()
#else
        pushState(enabled: nil)
#endif
    }

    private func preferredLanguageCode() -> String {
        let primary = Locale.preferredLanguages.first?.lowercased() ?? "en"
        return primary.hasPrefix("ar") ? "ar" : "en"
    }

    private func platformName() -> String {
#if os(iOS)
        return "ios"
#elseif os(macOS)
        return "mac"
#endif
    }

    private func pushState(enabled: Bool?) {
        var payload: [String: Any] = [
            "platform": platformName(),
            "lang": preferredLanguageCode(),
            "version": (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "",
        ]
        payload["enabled"] = enabled ?? NSNull()
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("window.musiclessInit(\(json));", completionHandler: nil)
    }

#if os(macOS)
    private func refreshExtensionState() {
        SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: extensionBundleIdentifier) { [weak self] state, error in
            DispatchQueue.main.async {
                guard let self else { return }
                self.pushState(enabled: error == nil ? state?.isEnabled : nil)
            }
        }
    }
#endif

}
