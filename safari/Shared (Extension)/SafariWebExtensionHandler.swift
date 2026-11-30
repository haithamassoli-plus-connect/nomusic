import SafariServices

// Required principal class for com.apple.Safari.web-extension; the extension
// does not use native messaging.
class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    func beginRequest(with context: NSExtensionContext) {
        let response = NSExtensionItem()
        response.userInfo = [SFExtensionMessageKey: [:]]
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }

}
