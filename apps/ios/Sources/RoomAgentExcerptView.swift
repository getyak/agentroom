import SwiftUI
import UIKit

struct RoomAgentExcerptReview: Identifiable {
    let id = UUID()
    let origin: RoomAgentExcerptOrigin
    let text: String
}

struct RoomAgentExcerptView: View {
    let review: RoomAgentExcerptReview
    let store: RoomStore
    let stage: (RoomAgentExcerptRoute, String) -> Bool

    @Environment(\.dismiss) private var dismiss
    @State private var selection = NSRange(location: 0, length: 0)
    @State private var target: RoomAgentExcerptTarget?
    @State private var pending: RoomAgentExcerptDraft?
    @State private var error: LocalizedStringKey?

    private var excerpt: String? { RoomAgentExcerptDraft.excerpt(from: review.text, selection: selection) }
    private var options: [RoomAgentExcerptOption] { store.agentExcerptOptions }

    var body: some View {
        NavigationStack {
            Form {
                Section("Select text from the reply") {
                    SelectableReply(text: review.text, selection: $selection)
                        .frame(minHeight: 150)
                        .accessibilityIdentifier("room-agent-excerpt-text")
                    if review.text.utf16.count <= RoomAgentExcerptDraft.maximumSelectionLength {
                        Button("Select whole reply") { selection = NSRange(location: 0, length: review.text.utf16.count) }
                            .accessibilityIdentifier("room-agent-excerpt-select-all")
                    }
                }
                .disabled(pending != nil)
                Section("Choose an Agent conversation") {
                    if options.isEmpty {
                        Text("No approved Friends Agent conversations are available.")
                            .foregroundStyle(.secondary)
                    }
                    ForEach(options) { option in
                        Button {
                            target = option.target
                            error = nil
                        } label: {
                            HStack {
                                VStack(alignment: .leading) {
                                    Text(verbatim: option.agentName)
                                    Text(verbatim: option.ownerName).foregroundStyle(.secondary)
                                    Text(verbatim: option.target.ownerCode).font(.caption).foregroundStyle(.secondary)
                                }
                                Spacer()
                                if target == option.target { Image(systemName: "checkmark").accessibilityHidden(true) }
                            }
                            .frame(minHeight: 44)
                        }
                        .accessibilityAddTraits(target == option.target ? .isSelected : [])
                        .accessibilityIdentifier("room-agent-excerpt-target-\(option.id)")
                    }
                }
                .disabled(pending != nil)
                if let error { Text(error).foregroundStyle(.secondary) }
            }
            .navigationTitle("Share an Agent excerpt")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        pending = nil
                        dismiss()
                    }
                    .accessibilityIdentifier("room-agent-excerpt-cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Use as draft") {
                        guard let target, options.contains(where: { $0.target == target }), let excerpt else { return }
                        let route = RoomAgentExcerptRoute(origin: review.origin, target: target)
                        pending = RoomAgentExcerptDraft(route: route, excerpt: excerpt, previousDraft: "")
                        error = nil
                    }
                    .disabled(pending != nil || excerpt == nil || !options.contains { $0.target == target })
                    .accessibilityIdentifier("room-agent-excerpt-insert")
                }
            }
            .onChange(of: options.map(\.target)) { _, current in
                if let target, !current.contains(target) {
                    self.target = nil
                    pending = nil
                }
            }
            .task(id: pending?.route.id) {
                guard let draft = pending else { return }
                defer { if pending?.route == draft.route { pending = nil } }
                do {
                    try await store.verifyAgentExcerptRoute(draft.route)
                    guard !Task.isCancelled, pending?.route == draft.route else { return }
                    if stage(draft.route, draft.text) { dismiss() }
                    else { error = "Couldn’t use this draft. The conversation may already have a draft." }
                } catch {
                    guard !Task.isCancelled, pending?.route == draft.route else { return }
                    self.error = "Couldn’t verify this Agent conversation. Refresh and try again."
                }
            }
        }
    }
}

private struct SelectableReply: UIViewRepresentable {
    let text: String
    @Binding var selection: NSRange

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.delegate = context.coordinator
        view.isEditable = false
        view.isSelectable = true
        view.adjustsFontForContentSizeCategory = true
        view.font = .preferredFont(forTextStyle: .body)
        view.backgroundColor = .clear
        view.textColor = .label
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.selection = $selection
        if view.text != text { view.text = text }
        if view.selectedRange != selection { view.selectedRange = selection }
    }

    func makeCoordinator() -> Coordinator { Coordinator(selection: $selection) }

    final class Coordinator: NSObject, UITextViewDelegate {
        var selection: Binding<NSRange>

        init(selection: Binding<NSRange>) { self.selection = selection }

        func textViewDidChangeSelection(_ textView: UITextView) {
            if selection.wrappedValue != textView.selectedRange { selection.wrappedValue = textView.selectedRange }
        }
    }
}
