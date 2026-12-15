import AppKit

// A disposable target for real Accessibility tests. No networking, files,
// clipboard, automatic activation, or event injection. Closing both windows exits.
final class Lab: NSObject, NSApplicationDelegate {
    var windows: [NSWindow] = []
    var timer: Timer?
    var fields: [(NSTextField, NSTextField, NSTextField)] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        let area = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1000, height: 800)
        for (i, label) in ["A", "B"].enumerated() {
            let box = NSRect(x: area.midX - 396 + CGFloat(i) * 402, y: area.midY - 130,
                             width: 390, height: 260)
            let window = NSWindow(contentRect: box, styleMask: [.titled, .closable, .miniaturizable],
                                  backing: .buffered, defer: false)
            window.title = "Skydive Lab " + label
            window.isReleasedWhenClosed = false
            let title = NSTextField(labelWithString: i == 0 ? "窗口 A · 操作目标" : "窗口 B · 对照")
            title.font = .systemFont(ofSize: 20, weight: .semibold)
            let description = NSTextField(labelWithString: i == 0 ? "仅接受测试算式或草稿" : "助手不应修改此窗口")
            description.textColor = .secondaryLabelColor
            let input = NSTextField(string: "")
            input.setAccessibilityIdentifier("skydive.input." + label)
            input.font = .systemFont(ofSize: 20)
            input.cell?.usesSingleLineMode = true
            let answer = NSTextField(labelWithString: "—")
            answer.setAccessibilityIdentifier("skydive.answer." + label)
            answer.font = .monospacedDigitSystemFont(ofSize: 32, weight: .medium)
            answer.lineBreakMode = .byTruncatingTail
            let draft = NSTextField(string: i == 0 ? "" : "保持原样")
            draft.cell?.usesSingleLineMode = true
            draft.setAccessibilityIdentifier("skydive.draft." + label)
            draft.font = .systemFont(ofSize: 18)
            for (view, y, height) in [(title,210,30), (description,184,22), (input,138,34),
                                      (answer,88,46), (NSTextField(labelWithString:"草稿"),58,22), (draft,20,31)] {
                view.frame = NSRect(x: 22, y: y, width: 346, height: height)
                window.contentView?.addSubview(view)
            }
            fields.append((input,answer,draft))
            windows.append(window)
            window.orderFront(nil)
        }
        timer = Timer.scheduledTimer(withTimeInterval: 0.08, repeats: true) { [weak self] _ in
            guard let self else { return }
            for (field, label, _) in self.fields {
                let terms = field.stringValue.components(separatedBy: " × ")
                var value = "—"
                if terms.count == 2, let left = Int(terms[0]), let right = Int(terms[1]),
                   (0...9999).contains(left), (0...9999).contains(right) {
                    value = String(left * right)
                }
                if value != label.stringValue { label.stringValue = value }
            }
        }
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
let app = NSApplication.shared
let lab = Lab()
app.delegate = lab
app.setActivationPolicy(.regular)
app.run()
