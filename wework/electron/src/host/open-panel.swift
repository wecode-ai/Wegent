// Operate only on the native Go to Folder field. No keyboard events or window activation.
import AppKit
import ApplicationServices
import CryptoKit

@_silgen_name("_AXUIElementGetWindow")
private func windowID(_ element: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

struct Request: Decodable {
    let pid: pid_t
    let window_id: CGWindowID
    let digest: String
    let edit: String?
}

func stop(_ reason: String) -> Never {
    FileHandle.standardError.write(Data(reason.utf8))
    exit(1)
}

func read(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else {
        return nil
    }
    return value
}

func unique(_ parent: AXUIElement, _ key: String, _ role: String,
            _ matches: (AXUIElement) -> Bool) -> AXUIElement {
    guard let elements = read(parent, key) as? [AXUIElement], elements.count <= 512 else {
        stop("Cannot inspect " + role)
    }
    let candidates = elements.filter { read($0, "AXRole") as? String == role && matches($0) }
    guard candidates.count == 1 else { stop("Missing or ambiguous " + role) }
    return candidates[0]
}

func child(_ parent: AXUIElement, _ role: String, _ identifier: String) -> AXUIElement {
    unique(parent, "AXChildren", role) { read($0, "AXIdentifier") as? String == identifier }
}

func navigate(_ request: Request) {
    guard request.pid > 0, request.window_id > 0, AXIsProcessTrusted() else { stop("AX unavailable") }
    let app = AXUIElementCreateApplication(request.pid)
    let window = unique(app, "AXWindows", "AXWindow") {
        var id: CGWindowID = 0
        return windowID($0, &id) == .success && id == request.window_id
            && read($0, "AXSubrole") as? String == "AXStandardWindow"
    }
    let panel = child(window, "AXSheet", "open-panel")
    let sheet = child(panel, "AXSheet", "GoToWindow")
    let field = child(sheet, "AXTextField", "PathTextField")
    var actions: CFArray?
    guard read(field, "AXEnabled") as? Bool == true,
          AXUIElementCopyActionNames(field, &actions) == .success,
          (actions as? [String])?.contains("AXConfirm") == true,
          let old = read(field, "AXValue") as? String, old.hasPrefix("/"),
          SHA256.hash(data: Data(old.utf8)).map({ String(format: "%02x", $0) }).joined() == request.digest
    else { stop("Path field changed") }

    if let value = request.edit {
        var writable = DarwinBoolean(false)
        guard value.hasPrefix("/"), value.utf16.count <= 4096,
              !value.contains(where: { $0.isNewline || $0 == "\0" }),
              AXUIElementIsAttributeSettable(field, kAXValueAttribute as CFString, &writable) == .success,
              writable.boolValue else { stop("Path field not writable") }
        guard AXUIElementSetAttributeValue(field, "AXValue" as CFString, value as CFString) == .success,
              (read(field, "AXValue") as? String)?.utf8.elementsEqual(value.utf8) == true
        else { stop("Path write could not be verified") }
    } else {
        guard AXUIElementPerformAction(field, "AXConfirm" as CFString) == .success else {
            stop("Path confirmation failed")
        }
    }
}

guard let request = try? JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile()) else {
    stop("Invalid path request")
}
navigate(request)
