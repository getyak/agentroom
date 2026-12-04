import SwiftUI
import UIKit

struct RoomChatTimeDivider: View {
    let date: Date
    let previous: Date?

    @Environment(\.calendar) private var calendar

    var body: some View {
        let sameDay = previous.map { calendar.isDate($0, inSameDayAs: date) } ?? false
        Text(date.formatted(date: sameDay || calendar.isDateInToday(date) ? .omitted : .abbreviated, time: .shortened))
            .font(.caption.weight(.medium))
            .foregroundStyle(.secondary)
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(RoomTheme.secondarySurface, in: .capsule)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity)
            .accessibilityIdentifier("room-chat-time-divider")
    }
}

struct RoomChatTimestampRow<Content: View>: View {
    let date: Date?
    let reveal: CGFloat
    @ViewBuilder let content: () -> Content

    @ScaledMetric(relativeTo: .caption) private var gutter: CGFloat = 82

    var body: some View {
        content()
            .offset(x: date != nil ? -gutter * reveal : 0)
            .overlay(alignment: .trailing) {
                if let date, reveal > 0 {
                    Text(date, style: .time)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                        .frame(width: gutter - 8, alignment: .trailing)
                        .opacity(reveal * reveal)
                        .offset(x: gutter * (1 - reveal))
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
    }
}

extension View {
    func roomChatTimestampSwipe(reveal: Binding<CGFloat>) -> some View {
        modifier(RoomChatTimestampSwipe(reveal: reveal))
    }

    func roomMessageBubble(isMine: Bool) -> some View {
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: 19,
            bottomLeadingRadius: isMine ? 19 : 6,
            bottomTrailingRadius: isMine ? 6 : 19,
            topTrailingRadius: 19
        )
        return background {
            shape.fill(isMine ? RoomTheme.outgoing : RoomTheme.surface)
        }
        .overlay {
            shape.strokeBorder(isMine ? RoomTheme.outgoingOutline : RoomTheme.incomingOutline)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }
}

struct RoomSendButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduceMotion ? 0.9 : 1)
            .opacity(configuration.isPressed ? 0.86 : 1)
            .animation(reduceMotion ? nil : .spring(duration: 0.27, bounce: 0.24), value: configuration.isPressed)
    }
}

private struct RoomChatTimestampSwipe: ViewModifier {
    @Binding var reveal: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        content
            .gesture(RoomChatTimestampPan(reveal: $reveal, reduceMotion: reduceMotion))
            .onDisappear { reveal = 0 }
    }
}

private struct RoomChatTimestampPan: UIGestureRecognizerRepresentable {
    @Binding var reveal: CGFloat
    let reduceMotion: Bool

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.delegate = context.coordinator
        pan.maximumNumberOfTouches = 1
        pan.cancelsTouchesInView = false
        return pan
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
        switch recognizer.state {
        case .began, .changed:
            let distance = -recognizer.translation(in: recognizer.view).x
            reveal = min(1, max(0, distance / 82))
        case .ended, .cancelled, .failed:
            withAnimation(reduceMotion ? nil : .spring(duration: 0.33, bounce: 0.22)) { reveal = 0 }
        default:
            break
        }
    }

    @MainActor
    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return false }
            let velocity = pan.velocity(in: pan.view)
            return -velocity.x > abs(velocity.y) * 1.5
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            other.view is UIScrollView && other is UIPanGestureRecognizer
        }
    }
}

struct RoomChatInput: View {
    let placeholder: String
    @Binding var text: String
    @Binding var focused: Bool
    let isEditable: Bool
    var isComposing: Binding<Bool> = .constant(false)
    let accessibilityID: String
    let onSend: () -> Void

    var body: some View {
        RoomChatTextView(placeholder: placeholder, text: $text, focused: $focused, isEditable: isEditable,
                         isComposing: isComposing, accessibilityID: accessibilityID, onSend: onSend)
            .overlay(alignment: .topLeading) {
                if text.isEmpty {
                    Text(placeholder)
                        .foregroundStyle(.secondary)
                        .padding(.top, 10)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
    }
}

private struct RoomChatTextView: UIViewRepresentable {
    let placeholder: String
    @Binding var text: String
    @Binding var focused: Bool
    let isEditable: Bool
    @Binding var isComposing: Bool
    let accessibilityID: String
    let onSend: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> Input {
        let view = Input()
        view.delegate = context.coordinator
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.backgroundColor = .clear
        view.textColor = .label
        view.textContainerInset = UIEdgeInsets(top: 10, left: 0, bottom: 10, right: 0)
        view.textContainer.lineFragmentPadding = 0
        view.returnKeyType = .send
        view.accessibilityIdentifier = accessibilityID
        return view
    }

    func updateUIView(_ view: Input, context: Context) {
        context.coordinator.parent = self
        view.accessibilityLabel = placeholder
        view.isEditable = isEditable
        if view.markedTextRange == nil && view.text != text {
            view.text = text
            view.invalidateIntrinsicContentSize()
        }
        guard view.isFirstResponder != focused else { return }
        Task { @MainActor [weak view] in
            guard let view, view.window != nil else { return }
            if focused && view.isEditable { view.becomeFirstResponder() }
            else if !focused { view.resignFirstResponder() }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: Input, context: Context) -> CGSize? {
        guard let width = proposal.width, width > 0 else { return nil }
        let ideal = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        let lineHeight = uiView.font?.lineHeight ?? 22
        let insets = uiView.textContainerInset
        let maximum = ceil(lineHeight * 6 + insets.top + insets.bottom)
        return CGSize(width: width, height: min(maximum, max(44, ceil(ideal.height))))
    }

    final class Input: UITextView {
        fileprivate var isPasting = false

        override func paste(_ sender: Any?) {
            isPasting = true
            defer { isPasting = false }
            super.paste(sender)
        }
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: RoomChatTextView

        init(_ parent: RoomChatTextView) { self.parent = parent }

        func textViewDidBeginEditing(_ textView: UITextView) { parent.focused = true }
        func textViewDidEndEditing(_ textView: UITextView) {
            parent.focused = false
            parent.isComposing = false
        }

        func textViewDidChange(_ textView: UITextView) {
            let composing = textView.markedTextRange != nil
            if parent.isComposing != composing { parent.isComposing = composing }
            if !composing { parent.text = textView.text }
            textView.invalidateIntrinsicContentSize()
        }

        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            guard text == "\n", textView.markedTextRange == nil, (textView as? Input)?.isPasting == false else { return true }
            parent.onSend()
            return false
        }
    }
}
