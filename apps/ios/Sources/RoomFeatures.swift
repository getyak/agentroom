import PhotosUI
import QuickLook
import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct RoomChatView: View {
    let store: RoomStore
    let chat: RoomChat
    let isActiveChat: Bool
    let allowReadObservation: Bool
    let manualUnreadAtOpen: RoomConversationOpenRead?
    let openContact: (() -> Void)?
    let stageForward: (RoomChat, String) -> Bool
    let excerpt: RoomAgentExcerptRoute?
    let stageExcerpt: (RoomAgentExcerptRoute, String) -> Bool
    let isExcerptActive: (RoomAgentExcerptRoute) -> Bool
    let clearExcerpt: (RoomAgentExcerptRoute) -> Void
    @Binding var excerptSubmission: RoomAgentExcerptSubmission?
    let draftActions: RoomDraftActions
    @Binding var draft: String

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.calendar) private var calendar
    @State private var sending = false
    @State private var sendingAgentID: String?
    @State private var uncertainAgentRemoval: String?
    @State private var uncertainTextRemoval: String?
    @State private var nearBottom = true
    @State private var timestampReveal: CGFloat = 0
    @State private var composerSheet: RoomChatComposerSheet?
    @State private var opensFilesAfterPanel = false
    @State private var dictationError: String?
    @State private var visibleTailID: String?
    @State private var visibleAgentReplies: Set<String> = []
    @State private var timelineReadGeneration = 0
    @State private var topVisibleMessageID: String?
    @State private var olderHistoryRequest: OlderHistoryRequest?
    @State private var olderHistoryError: OlderHistoryRequest?
    @State private var attemptedLoad = false
    @State private var groupTarget: String?
    @State private var showsGroupRoster = false
    @State private var replyTarget: RoomMessage?
    @State private var photoSelection: RoomChatPhotoSelection?
    @State private var photoSelectionScope: RoomFriendImageScope?
    @State private var photoDraft: RoomFriendPhoto?
    @State private var photoDraftScope: RoomFriendImageScope?
    @State private var photoCaption = ""
    @State private var photoSend = RoomChatPhotoSend()
    @State private var photoViewer = RoomChatPhotoViewer()
    @State private var photoError: String?
    @State private var mediaPreviewURL: URL?
    @State private var mediaPreviewTask: Task<Void, Never>?
    @State private var mediaPreviewError: String?
    @State private var textAttachmentDraft = RoomOwnedTextAttachmentDraft()
    @State private var textAttachmentDraftScope: RoomOwnedTextAttachmentScope?
    @State private var showsTextFileImporter = false
    @State private var textFilePickerID: UUID?
    @State private var textFileImport: RoomTextFileImport?
    @State private var textAttachmentSendAttempt: UUID?
    @State private var textAttachmentError: String?
    @State private var confirmsDiscardingAttachmentRetry = false
    @State private var reactionAttempt: ReactionAttempt?
    @State private var excerptReview: RoomAgentExcerptReview?
    @State private var excerptAttempt: ExcerptAttempt?
    @State private var composerFocused = false
    @State private var sendFeedback = 0
    @State private var isComposing = false

    private struct TimelineRow: Identifiable {
        let message: RoomMessage
        let previous: RoomMessage?
        let previousTime: Date?
        var pending: RoomStore.PendingFriendsText? = nil
        var waitingForAgentReceipt = false

        var id: String { message.timelineID }
    }

    private struct TimelineLoad: Equatable {
        let phase: ScenePhase
        let friendsGeneration: Int?
        let agentActivity: Date?
    }

    private struct VisibleRead: Equatable {
        let messageId: String
        let sessionID: UUID
        let generation: Int
        let synchronizes: Bool
    }

    private struct VisibleAgentRead: Equatable {
        let tail: RoomStore.AgentReadTail
        let sessionID: UUID
    }

    private struct OpenRead: Equatable {
        let ticket: RoomConversationOpenRead
        let generation: Int
    }

    private struct OlderHistoryRequest: Equatable {
        let context: RoomFriendsHistoryContext
        let replyID: String?
        let attempt = UUID()
    }

    private var historyContext: RoomFriendsHistoryContext? {
        guard isActiveChat, scenePhase == .active else { return nil }
        return store.friendsHistoryContext(in: chat)
    }

    private var activeHistoryRequest: OlderHistoryRequest? {
        guard let olderHistoryRequest, olderHistoryRequest.context == historyContext else { return nil }
        return olderHistoryRequest
    }

    private struct ReactionAttempt: Equatable {
        let context: RoomFriendReactionContext
        let messageID: String
        let choice: RoomFriendReactionChoice
    }

    private struct ExcerptAttempt: Equatable {
        let id = UUID()
        let submission: RoomAgentExcerptSubmission
    }

    private var reactionAccess: RoomFriendReactionContext? {
        guard isActiveChat, allowReadObservation, scenePhase == .active, !showsGroupRoster, viewingPhoto == nil else { return nil }
        return store.friendReactionContext(in: chat)
    }

    private var photoScope: RoomFriendImageScope? {
        isActiveChat ? store.friendImageScope(in: chat) : nil
    }

    private var photoWriteEligible: Bool {
        guard let photoScope else { return false }
        return store.canSendFriendImage(in: chat, scope: photoScope)
    }

    private var textAttachmentScope: RoomOwnedTextAttachmentScope? {
        isActiveChat ? store.ownedTextAttachmentScope(in: chat) : nil
    }

    private var textAttachmentsAvailable: Bool {
        guard let scope = textAttachmentScope else { return false }
        return store.canSendOwnedTextAttachments(in: chat, scope: scope)
    }

    private var viewingPhoto: RoomMessage? {
        guard let photoScope, photoViewer.scope == photoScope,
              scenePhase != .background, let id = photoViewer.messageID else { return nil }
        return messages.first { $0.id == id && $0.friendImage != nil }
    }

    private var canObserveTimeline: Bool {
        allowReadObservation && scenePhase == .active && !showsGroupRoster && viewingPhoto == nil && composerSheet == nil
            && excerptReview == nil && !showsTextFileImporter && !confirmsDiscardingAttachmentRetry && uncertainTextRemoval == nil
    }

    private var visibleRead: VisibleRead? {
        guard canObserveTimeline, timelineReadGeneration > 0,
              let tail = store.friendsReadTailID(in: chat), visibleTailID == tail else { return nil }
        return VisibleRead(messageId: tail, sessionID: store.accountSessionID,
                           generation: store.friendsTimelineGeneration,
                           synchronizes: store.supportsPrivateReadPositions)
    }

    private var visibleAgentRead: VisibleAgentRead? {
        guard canObserveTimeline, timelineReadGeneration > 0, let tail = store.agentReadTail(in: chat),
              visibleAgentReplies.contains(tail.messageID) else { return nil }
        return .init(tail: tail, sessionID: store.accountSessionID)
    }

    private var openRead: OpenRead? {
        guard canObserveTimeline, timelineReadGeneration > 0, let ticket = manualUnreadAtOpen,
              store.hasFreshReadTimeline(in: chat), store.canClearManualUnread(ticket, in: chat) else { return nil }
        return .init(ticket: ticket, generation: timelineReadGeneration)
    }

    private var groupDetail: FriendGroupDetail? { store.groupDetails[chat.id] }

    private var messages: [RoomMessage] {
        store.messages[chat.id] ?? []
    }

    private var canReviewExcerpt: Bool {
        guard let excerptReview else { return false }
        return allowReadObservation && scenePhase == .active && store.isCurrentAgentExcerptOrigin(excerptReview.origin)
    }

    private var replyTargetIsVisible: Bool {
        guard let replyTarget else { return false }
        return messages.contains { $0.id == replyTarget.id }
    }

    private var pending: [RoomApproval] {
        store.approvals.filter { $0.threadId == chat.id && $0.isRoomPending }
    }

    var body: some View {
        let tailID = messages.last?.id
        let pendingText = store.pendingFriendsText(in: chat)
        let rows = timelineRows(pendingText: pendingText)
        let read = visibleRead
        let agentRead = visibleAgentRead
        let opened = openRead
        let olderRequest = activeHistoryRequest
        let pickerID = textFilePickerID
        let reaction = reactionAttempt?.context == reactionAccess ? reactionAttempt : nil
        ScrollViewReader { scroll in
            VStack(spacing: 0) {
                ScrollView {
                    timeline(scroll: scroll, tailID: tailID, loadingOlder: olderRequest != nil, rows: rows)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 12)
                        .frame(maxWidth: 820)
                        .frame(maxWidth: .infinity)
                }
                .scrollPosition(id: $topVisibleMessageID, anchor: .top)
                .defaultScrollAnchor(.bottom, for: .initialOffset)
                .defaultScrollAnchor(.bottom, for: .alignment)
                .defaultScrollAnchor(nearBottom ? .bottom : .top, for: .sizeChanges)
                .roomChatTimestampSwipe(reveal: $timestampReveal)
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: rows.last?.id) { _, latest in
                    if nearBottom, latest != nil {
                        withAnimation(reduceMotion ? nil : .snappy) { scroll.scrollTo("timeline-bottom", anchor: .bottom) }
                    }
                }
                .confirmationDialog("Remove this pending message?", isPresented: Binding(
                    get: { uncertainTextRemoval != nil },
                    set: { if !$0 { uncertainTextRemoval = nil } }
                ), titleVisibility: .visible) {
                    Button("Remove from queue", role: .destructive) {
                        if let id = uncertainTextRemoval { store.removePendingFriendsText(in: chat, id: id) }
                        uncertainTextRemoval = nil
                    }
                } message: {
                    Text("The message may already have reached the conversation. Removing it only clears this iPhone’s pending copy.")
                }
                .confirmationDialog("Remove this pending message?", isPresented: Binding(
                    get: { uncertainAgentRemoval != nil },
                    set: { if !$0 { uncertainAgentRemoval = nil } }
                ), titleVisibility: .visible) {
                    Button("Remove from queue", role: .destructive) {
                        if let id = uncertainAgentRemoval { store.discardAgentMessage(in: chat, id: id) }
                        uncertainAgentRemoval = nil
                    }
                } message: {
                    Text("The message may already have reached the conversation. Removing it only clears this iPhone’s pending copy.")
                }
                .accessibilityIdentifier("room-chat-detail")
                .overlay(alignment: .bottomTrailing) {
                    if !nearBottom, tailID != nil {
                        Button {
                            withAnimation(reduceMotion ? nil : .snappy) { scroll.scrollTo("timeline-bottom", anchor: .bottom) }
                        } label: {
                            Label("Jump to latest message", systemImage: "arrow.down")
                                .labelStyle(.iconOnly)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(RoomTheme.accent)
                                .frame(width: 44, height: 44)
                                .contentShape(.circle)
                                .glassEffect(.regular.interactive(), in: .circle)
                        }
                        .buttonStyle(.plain)
                        .transition(reduceMotion ? .identity : .scale(scale: 0.86, anchor: .bottomTrailing).combined(with: .opacity))
                        .accessibilityIdentifier("room-chat-latest")
                        .padding(.trailing, 17)
                        .padding(.bottom, 8)
                    }
                }
                .animation(reduceMotion ? nil : .smooth(duration: 0.22), value: nearBottom)
                if let notice = store.sharedReadOnlyNotice(chat) {
                    let expired = store.isExpiredSharedChat(chat)
                    VStack(alignment: .leading, spacing: 0) {
                        Label(notice, systemImage: expired ? "clock" : "lock")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .accessibilityIdentifier(expired ? "room-shared-chat-expired" : "room-shared-chat-approval-state")
                        if let requestId = store.pendingSharedRequest(in: chat) {
                            Button {
                                Task { await store.withdrawSharedRequest(requestId, in: chat) }
                            } label: {
                                Text("Withdraw request").font(.subheadline.weight(.medium)).frame(minHeight: 44)
                            }
                            .disabled(store.busy)
                            .accessibilityIdentifier("room-shared-chat-withdraw-request")
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
                    .background(.bar)
                } else {
                    VStack(spacing: 0) {
                        if draftActions.hasConflict {
                            draftConflict
                        }
                        composer
                    }
                    .background(RoomTheme.page)
                }
            }
            .task(id: RoomChatPhotoTaskKey(scope: photoScope, attempt: photoSend.attempt)) { await sendPhoto(scroll: scroll) }
            .task(id: textAttachmentSendAttempt) { await sendTextAttachments(scroll: scroll) }
            .task(id: excerptAttempt) {
                guard let attempt = excerptAttempt else { return }
                let submission = attempt.submission
                defer {
                    if excerptAttempt == attempt {
                        excerptAttempt = nil
                        sending = false
                    }
                }
                let outcome = await store.sendAgentExcerpt(submission) {
                    excerptAttempt == attempt && isExcerptActive(submission.route)
                }
                guard !Task.isCancelled, excerptAttempt == attempt else { return }
                excerptSubmission = outcome.pending(after: submission, previous: excerptSubmission)
                if case .sent = outcome {
                    clearExcerpt(submission.route)
                }
            }
        }
        .background(RoomTheme.page.ignoresSafeArea())
        .navigationTitle(chat.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarVisibility(.hidden, for: .tabBar)
        .toolbar {
            if let openContact {
                ToolbarItem(placement: .principal) {
                    titleDisclosure(purpose: "View contact details", action: openContact)
                        .accessibilityIdentifier("room-chat-contact")
                }
            } else if groupDetail != nil {
                ToolbarItem(placement: .principal) {
                    titleDisclosure(purpose: "View group members") { showsGroupRoster = true }
                        .accessibilityIdentifier("room-group-roster-button")
                }
            } else {
                ToolbarItem(placement: .principal) {
                    HStack(spacing: 8) {
                        RoomAvatar(name: chat.title, kind: chat.avatarKind, size: 30, content: store.avatar(for: chat), store: store)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(chat.title).font(.headline).lineLimit(1)
                            if let workspace = store.directoryWorkspace(for: chat), !workspace.isEmpty {
                                Text(workspace).font(.caption2.weight(.medium))
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            if store.tracksAgentRun(in: chat) {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Stop tracking run", systemImage: "xmark.circle") { store.stopTrackingAgentRun() }
                        .accessibilityIdentifier("room-stop-tracking-run")
                }
            }
        }
        .sheet(item: $composerSheet, onDismiss: {
            if opensFilesAfterPanel {
                opensFilesAfterPanel = false
                if isActiveChat { chooseTextFiles() }
            }
        }) { sheet in
            switch sheet {
            case .attachments:
                if isActiveChat { attachmentPanel(sessionID: store.accountSessionID) }
            case .share(let request):
                if let text = shareableText(for: request) {
                    RoomChatSharePanel(text: text, destinations: forwardDestinations) { destination in
                        guard let current = shareableText(for: request) else { return false }
                        return stageForward(destination, current)
                    }
                }
            }
        }
        .onChange(of: isActiveChat) { _, active in
            if !active {
                opensFilesAfterPanel = false
                composerSheet = nil
            }
        }
        .onChange(of: store.accountSessionID) { _, _ in
            sendingAgentID = nil
            uncertainAgentRemoval = nil
            opensFilesAfterPanel = false
            composerSheet = nil
        }
        .onChange(of: composerSheet != nil) { _, presented in
            if presented { composerFocused = false }
        }
        .sheet(isPresented: $showsGroupRoster) {
            if let groupDetail { RoomGroupRoster(detail: groupDetail, store: store) }
        }
        .sheet(isPresented: Binding(get: { viewingPhoto != nil }, set: { if !$0 { photoViewer = RoomChatPhotoViewer() } })) {
            RoomFriendPhotoPreview(photo: photoViewer.photo, image: photoViewer.image, error: photoViewer.error) {
                photoViewer.error = nil
                photoViewer.attempt = UUID()
            }
        }
        .sheet(item: $excerptReview) { review in
            if canReviewExcerpt {
                RoomAgentExcerptView(review: review, store: store) { route, text in
                    guard canReviewExcerpt, excerptReview?.id == review.id else { return false }
                    return stageExcerpt(route, text)
                }
            }
        }
        .onChange(of: canReviewExcerpt) { _, available in
            if !available { excerptReview = nil }
        }
        .onChange(of: excerpt) { previous, next in
            guard let previous, previous != next else { return }
            discardExcerptSubmission(previous)
        }
        .quickLookPreview($mediaPreviewURL)
        .onChange(of: mediaPreviewURL) { previous, _ in
            if let previous { try? FileManager.default.removeItem(at: previous.deletingLastPathComponent()) }
        }
        .onChange(of: store.friendMediaScope(in: chat)) { _, _ in clearMediaPreview() }
        .onChange(of: store.accountSessionID) { _, _ in clearMediaPreview() }
        .alert("Couldn’t open attachment", isPresented: Binding(
            get: { mediaPreviewError != nil }, set: { if !$0 { mediaPreviewError = nil } }
        )) { Button("OK", role: .cancel) { mediaPreviewError = nil } }
        message: { Text(mediaPreviewError ?? "") }
        .onChange(of: photoScope) { _, _ in clearPhotoAccess() }
        .onChange(of: textAttachmentScope) { _, scope in
            if textAttachmentDraftScope != nil && textAttachmentDraftScope != scope {
                clearTextAttachmentDraft()
            }
        }
        .task(id: photoScope) {
            guard let scope = photoScope, photoDraft == nil, let request = store.pendingPhoto(in: chat, scope: scope) else { return }
            photoDraft = request.photo
            photoDraftScope = scope
            photoSend.request = request
        }
        .task(id: textAttachmentScope) {
            guard let scope = textAttachmentScope, textAttachmentDraft.files.isEmpty,
                  let pending = store.pendingTextAttachmentDraft(in: chat, scope: scope) else { return }
            textAttachmentDraft = pending
            textAttachmentDraftScope = scope
        }
        .onDisappear {
            clearMediaPreview()
            clearTextAttachmentDraft()
            excerptReview = nil
            if let excerpt, excerptSubmission == nil { discardExcerptSubmission(excerpt) }
        }
        .fileImporter(isPresented: $showsTextFileImporter, allowedContentTypes: [.text], allowsMultipleSelection: true) {
            receiveTextFiles($0, pickerID: pickerID)
        } onCancellation: {
            if textFilePickerID == pickerID { textFilePickerID = nil }
        }
        .task(id: textFileImport?.id) { await importTextFiles() }
        .confirmationDialog("Discard attachment retry?", isPresented: $confirmsDiscardingAttachmentRetry) {
            Button("Discard files", role: .destructive) {
                if let id = textAttachmentDraft.pending?.clientId { store.finishPendingTextAttachments(id, in: chat) }
                clearTextAttachmentDraft()
            }
        } message: {
            Text("The previous send may already have reached the Agent.")
        }
        .onChange(of: reactionAccess) { _, _ in reactionAttempt = nil }
        .onChange(of: viewingPhoto?.friendImage) { previous, image in
            if image == nil || (previous != nil && previous != image) { photoViewer = RoomChatPhotoViewer() }
        }
        .task(id: RoomChatPhotoTaskKey(scope: photoScope, attempt: photoSelection)) { await preparePhoto(photoSelection) }
        .task(id: RoomChatPhotoTaskKey(scope: photoScope,
                                      attempt: RoomChatPhotoReadKey(messageID: viewingPhoto?.id, attempt: photoViewer.attempt))) { await readPhoto() }
        .refreshable { await refreshTimeline() }
        .task(id: olderRequest) {
            guard let olderRequest else { return }
            await loadOlderHistory(olderRequest)
        }
        .task(id: reaction) {
            guard let reaction, reactionAccess == reaction.context else { return }
            await store.updateFriendReaction(reaction.choice, to: reaction.messageID,
                                             in: chat, context: reaction.context)
            if !Task.isCancelled, reactionAttempt == reaction { reactionAttempt = nil }
        }
        .task(id: read) {
            guard let read else { return }
            await store.observeFriendsRead(chat, messageId: read.messageId, sessionID: read.sessionID)
        }
        .onChange(of: agentRead, initial: true) { _, agentRead in
            guard let agentRead else { return }
            store.observeAgentRead(chat, tail: agentRead.tail, sessionID: agentRead.sessionID)
        }
        .task(id: opened) {
            guard let opened else { return }
            await store.clearManualUnread(opened.ticket, in: chat)
        }
        .onChange(of: store.messages[chat.id] == nil) { _, unavailable in
            if unavailable {
                replyTarget = nil
                clearPhotoAccess()
            }
        }
        .onChange(of: replyTargetIsVisible) { _, visible in
            if !visible { replyTarget = nil }
        }
        .task(id: TimelineLoad(phase: isActiveChat ? scenePhase : .inactive,
                               friendsGeneration: chat.kind == .agent ? nil : store.friendsTimelineGeneration,
                               agentActivity: chat.kind == .agent ? chat.time : nil)) {
            guard isActiveChat, scenePhase == .active else { return }
            await refreshTimeline()
            if !Task.isCancelled { store.startFriendsText(in: chat) }
            while !Task.isCancelled {
                do {
                    // Friends timelines also refresh on a new account revision.
                    try await Task.sleep(for: .seconds(chat.kind == .agent ? 3 : 20))
                } catch {
                    return
                }
                guard !Task.isCancelled else { return }
                await refreshTimeline()
            }
        }
    }

    private func refreshTimeline() async {
        let loaded = await store.loadMessages(chat: chat)
        guard !Task.isCancelled else { return }
        attemptedLoad = true
        if loaded { timelineReadGeneration += 1 }
    }

    private func titleDisclosure(purpose: LocalizedStringKey, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                RoomAvatar(name: chat.title, kind: chat.avatarKind, size: 24, content: store.avatar(for: chat), store: store)
                Text(chat.title)
                    .font(.headline)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
            .foregroundStyle(.primary)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityValue(Text(purpose))
    }

    private func timeline(scroll: ScrollViewProxy, tailID: String?, loadingOlder: Bool,
                          rows: [TimelineRow]) -> some View {
        let firstPendingID = rows.first { $0.pending != nil }?.pending?.id
        return LazyVStack(spacing: 9) {
            if let context = historyContext { olderHistoryControl(context, loading: loadingOlder) }
            if rows.isEmpty && pending.isEmpty {
                emptyChat
                if let guide = store.sharedOnboarding(in: chat),
                   guide.hasContent || guide.motion?.avatar != nil || guide.motion?.entrance != nil {
                    sharedChatWelcome(guide)
                }
            }
            ForEach(rows) { entry in
                VStack(spacing: 5) {
                    if let date = entry.message.time,
                       RoomChatTimeGrouping.startsGroup(at: date, after: entry.previousTime, calendar: calendar) {
                        RoomChatTimeDivider(date: date, previous: entry.previousTime)
                    }
                    if let send = entry.pending {
                        pendingTextBubble(send, row: entry.message,
                                          isFirst: send.id == firstPendingID,
                                          scroll: scroll)
                    } else if entry.waitingForAgentReceipt {
                        Text(entry.message.text)
                            .padding(.horizontal, 13)
                            .padding(.vertical, 9)
                            .roomMessageBubble(isMine: true)
                            .accessibilityIdentifier("room-message-" + entry.message.id)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                        if sendingAgentID == entry.message.id {
                            Text("Sending…")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .frame(maxWidth: .infinity, alignment: .trailing)
                        } else {
                            HStack {
                                Text("Send unconfirmed")
                                Button("Retry") { transmitAgentMessage(entry.message) }
                                    .accessibilityIdentifier("room-agent-send-retry")
                                Button("Remove") { uncertainAgentRemoval = entry.message.id }
                            }
                            .font(.footnote)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                        }
                    } else {
                        messageRow(entry.message, previous: entry.previous, scroll: scroll)
                        if entry.message.id == tailID {
                            Color.clear.frame(height: 1)
                                .onScrollVisibilityChange(threshold: 0.5) { visible in
                                    guard messages.last?.id == tailID else { return }
                                    visibleTailID = visible ? tailID : nil
                                }
                                .id("timeline-read-" + entry.message.id)
                                .accessibilityHidden(true)
                        }
                    }
                }
                .id(entry.id)
                .transition(.asymmetric(
                    insertion: entry.message.isMine ? .offset(x: 12, y: 8).combined(with: .opacity) : .opacity,
                    removal: .identity
                ))
                .onScrollVisibilityChange(threshold: 0.001) { visible in
                    guard chat.kind == .agent, entry.pending == nil, !entry.waitingForAgentReceipt, !entry.message.isMine else { return }
                    if visible { visibleAgentReplies.insert(entry.message.id) }
                    else { visibleAgentReplies.remove(entry.message.id) }
                }
            }
            pendingAttachmentAndExcerptRows
            ForEach(pending, id: \.id) { approval in
                NavigationLink {
                    RoomApprovalView(store: store, initialApproval: approval)
                } label: {
                    RoomIdentityRow(name: approval.displayTitle, detail: String(localized: "Review request"), kind: .inbox)
                        .padding(12)
                        .background(RoomTheme.surface, in: .rect(cornerRadius: 20))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("room-chat-approval-\(approval.id)")
            }
            Color.clear.frame(height: 1)
                .onScrollVisibilityChange(threshold: 0.5) { nearBottom = $0 }
                .id("timeline-bottom")
                .accessibilityHidden(true)
        }
        .scrollTargetLayout()
        .animation(reduceMotion ? nil : .spring(duration: 0.29, bounce: 0.16), value: sendFeedback)
    }

    @ViewBuilder
    private var pendingAttachmentAndExcerptRows: some View {
        if let scope = photoScope, photoDraftScope == scope, let request = photoSend.request,
           !messages.contains(where: { $0.outgoingClientID == request.clientID }) {
            localSendPreview(status: sending ? "Sending…" : "Send unconfirmed") {
                if let preview = UIImage(data: request.photo.jpeg) {
                    Image(uiImage: preview).resizable().scaledToFit().frame(maxWidth: 180, maxHeight: 180)
                        .accessibilityLabel("Pending photo")
                }
                if !request.caption.isEmpty { Text(request.caption) }
            }
        }
        if let scope = textAttachmentScope, textAttachmentDraftScope == scope, let request = textAttachmentDraft.pending {
            localSendPreview(status: sending ? "Sending…" : "Send unconfirmed") {
                Text(request.text)
                ForEach(request.files, id: \.name) { file in RoomTextAttachmentLabel(file: file.summary) }
            }
        }
        if let submission = excerptAttempt?.submission ?? excerptSubmission, isExcerptActive(submission.route) {
            localSendPreview(status: sending ? "Sending…" : "Send unconfirmed") {
                Text(submission.text)
            }
        }
    }

    private func localSendPreview<Content: View>(status: LocalizedStringKey, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .trailing, spacing: 4) {
            VStack(alignment: .trailing, spacing: 6, content: content)
                .padding(10)
                .background(RoomTheme.accent.opacity(0.12), in: .rect(cornerRadius: 16))
            Text(status).font(.footnote).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    private func timelineRows(pendingText: [RoomStore.PendingFriendsText]) -> [TimelineRow] {
        var previous: RoomMessage?
        var previousTime: Date?
        var rows = messages.map { message in
            let entry = TimelineRow(message: message, previous: previous, previousTime: previousTime)
            previous = message
            if let date = message.time { previousTime = date }
            return entry
        }
        if let preview = store.pendingAgentMessage(in: chat), !rows.contains(where: { $0.id == preview.timelineID }) {
            rows.append(TimelineRow(message: preview, previous: previous, previousTime: previousTime,
                                    waitingForAgentReceipt: true))
        }
        if !pendingText.isEmpty {
            let confirmed = Set(rows.map(\.id))
            for pending in pendingText {
                let item = pending.submission
                let target = item.targetAgentID.map { id in
                    groupDetail?.agents.first { $0.id == id }?.name ?? String(localized: "Group Agent")
                }
                let message = RoomMessage(id: pending.id, text: item.text, sender: store.session?.name ?? "",
                                          isMine: true, time: item.createdAt, outgoingClientID: pending.id,
                                          targetAgentName: target, replyTo: item.replyTo)
                guard !confirmed.contains(message.timelineID) else { continue }
                rows.append(TimelineRow(message: message, previous: previous, previousTime: previousTime, pending: pending))
                previous = message
                previousTime = item.createdAt
            }
        }
        return rows
    }

    private func pendingTextBubble(_ pending: RoomStore.PendingFriendsText, row: RoomMessage, isFirst: Bool,
                                   scroll: ScrollViewProxy) -> some View {
        let item = pending.submission
        let quote = item.replyTo.flatMap { id in messages.first { $0.id == id } }
        return VStack(alignment: .trailing, spacing: 4) {
            RoomMessageBubble(message: row, showsSender: false, quote: quote,
                              avatar: store.avatar(for: row, in: chat), senderKind: .person, store: store,
                              usesMarkdownBlocks: false, onJump: {
                                  if let quote { scroll.scrollTo(quote.timelineID, anchor: .center) }
                              }, onReply: nil, onCopy: { UIPasteboard.general.string = row.text },
                              onShare: nil, reactions: nil, onOpenPhoto: nil)
            if pending.isSending {
                Text("Sending…")
                    .accessibilityIdentifier("room-friends-text-sending")
            } else if let rejection = item.rejection {
                Text(rejection)
                Button("Restore to draft") {
                    guard draft.isEmpty, let item = store.removePendingFriendsText(in: chat, id: pending.id) else { return }
                    draft = item.text
                    groupTarget = item.targetAgentID
                    replyTarget = item.replyTo.flatMap { id in messages.first { $0.id == id } }
                    composerFocused = true
                }
                .disabled(!draft.isEmpty)
                Button("Remove from queue", role: .destructive) {
                    store.removePendingFriendsText(in: chat, id: pending.id)
                }
            } else if pending.requiresReview || item.attempted {
                Text(pending.requiresReview ? "Review before sending" : "Delivery unconfirmed")
                if isFirst {
                    Button(item.attempted ? "Retry sending" : "Send now") {
                        store.startFriendsText(in: chat, retryID: pending.id)
                    }
                    .accessibilityIdentifier("room-friends-text-retry")
                    Button("Remove from queue", role: .destructive) {
                        if item.attempted { uncertainTextRemoval = pending.id }
                        else { store.removePendingFriendsText(in: chat, id: pending.id) }
                    }
                }
            } else {
                Text("Queued to send").accessibilityIdentifier("room-friends-text-queued")
            }
        }
        .font(.footnote)
        .foregroundStyle(.secondary)
    }

    private func olderHistoryControl(_ context: RoomFriendsHistoryContext, loading: Bool) -> some View {
        VStack(spacing: 4) {
            Button {
                requestOlderHistory(context)
            } label: {
                Group {
                    if loading {
                        ProgressView().accessibilityLabel("Loading older messages")
                    } else {
                        Label("Load older messages", systemImage: "arrow.up")
                    }
                }
                .frame(minHeight: 44)
            }
            .buttonStyle(.bordered)
            .disabled(loading)
            .accessibilityIdentifier("room-chat-load-older")
            if olderHistoryError?.context == context, olderHistoryError?.replyID == nil {
                Text("Couldn’t load older messages. Try again.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("room-chat-load-older-error")
            }
        }
        .frame(maxWidth: .infinity)
    }

    private func requestOlderHistory(_ context: RoomFriendsHistoryContext, replyID: String? = nil) {
        guard historyContext == context, activeHistoryRequest == nil else { return }
        olderHistoryError = nil
        olderHistoryRequest = OlderHistoryRequest(context: context, replyID: replyID)
    }

    private func loadOlderHistory(_ request: OlderHistoryRequest) async {
        defer { if olderHistoryRequest == request { olderHistoryRequest = nil } }
        do {
            try await store.loadOlderFriendsMessages(in: chat, context: request.context)
            if !Task.isCancelled, olderHistoryRequest == request, topVisibleMessageID == nil {
                topVisibleMessageID = messages.first { $0.id == request.context.cursor }?.timelineID
            }
        } catch {
            if !Task.isCancelled, !(error is CancellationError), historyContext == request.context {
                olderHistoryError = request
            }
        }
    }

    private func sharedChatWelcome(_ guide: RoomShareOnboarding) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            RoomAvatar(name: chat.title, kind: .agent, size: 42, content: store.avatar(for: chat), store: store)
                .modifier(RoomShareMotionEffect(value: guide.motion?.avatar))
                .frame(maxWidth: .infinity, alignment: .leading)
            if guide.hasContent {
                RoomShareGuideContent(guide: guide, disabled: sending || draftActions.hasConflict || excerpt != nil || !draft.isEmpty) { question in
                    guard isActiveChat, !sending, !draftActions.hasConflict, excerpt == nil, draft.isEmpty else { return }
                    draft = question
                    composerFocused = true
                }
            }
        }
        .padding(16)
        .background(RoomTheme.surface, in: .rect(cornerRadius: 16))
        .modifier(RoomShareMotionEffect(value: guide.motion?.entrance))
    }

    @ViewBuilder
    private var emptyChat: some View {
        if store.messages[chat.id] == nil {
            Group {
                if attemptedLoad {
                    Text("Messages unavailable. Pull down to try again.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                } else {
                    ProgressView()
                        .accessibilityLabel("Loading messages")
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 16)
        } else if chat.kind == .agent, store.sharedOnboarding(in: chat)?.hasContent != true {
            VStack(spacing: 9) {
                RoomAvatar(name: chat.title, kind: .agent, size: 52, content: store.avatar(for: chat), store: store)
                Text(chat.title).font(.title3.weight(.semibold))
            }
            .padding(.vertical, 18)
            .frame(maxWidth: .infinity)
        }
    }

    private func clearMediaPreview() {
        mediaPreviewTask?.cancel()
        mediaPreviewTask = nil
        if let url = mediaPreviewURL { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        mediaPreviewURL = nil
    }

    private func openMedia(_ file: RoomFriendMediaFile, for message: RoomMessage) {
        clearMediaPreview()
        mediaPreviewTask = Task {
            do {
                let url = try await store.previewFriendMedia(file, messageID: message.id, chat: chat)
                if Task.isCancelled {
                    try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
                } else {
                    mediaPreviewURL = url
                }
            } catch is CancellationError {
            } catch {
                if !Task.isCancelled { mediaPreviewError = error.localizedDescription }
            }
        }
    }

    @ViewBuilder
    private func messageRow(_ message: RoomMessage, previous: RoomMessage?, scroll: ScrollViewProxy) -> some View {
        let startsGroup = previous.map { !message.hasSameAuthor(as: $0) } ?? true
        let quote = message.replyTo.flatMap { target in messages.first { $0.id == target } }
        let quoteHistory = quote == nil && message.replyTo != nil ? historyContext : nil
        let reactions = reactionControls(for: message)
        let request = RoomChatShareRequest(messageID: message.id, sessionID: store.accountSessionID, text: message.text)
        RoomChatTimestampRow(date: message.time, reveal: timestampReveal) {
            RoomMessageBubble(message: message, showsSender: startsGroup && !message.isMine, quote: quote,
                avatar: startsGroup ? store.avatar(for: message, in: chat) : nil,
                senderKind: message.isAgent || (chat.kind == .agent && !message.isMine) ? .agent : .person, store: store,
                usesMarkdownBlocks: message.isAgent || (chat.kind == .agent && !message.isMine),
                onJump: {
                    if let quote {
                        withAnimation(reduceMotion ? nil : .snappy) { scroll.scrollTo(quote.timelineID, anchor: .center) }
                    }
                }, onReply: canQuote(message) ? {
                    guard canQuote(message), messages.contains(where: { $0.id == message.id && $0.text == message.text }) else { return }
                    if chat.kind == .agent {
                        let quoted = message.text.split(separator: "\n", omittingEmptySubsequences: false).map { "> " + $0 }.joined(separator: "\n")
                        draft = draft.isEmpty ? quoted + "\n\n" : draft + "\n\n" + quoted + "\n\n"
                    } else {
                        replyTarget = message
                    }
                    composerFocused = true
                } : nil, onCopy: !message.text.isEmpty ? {
                    guard isActiveChat, scenePhase == .active, request.sessionID == store.accountSessionID,
                          messages.contains(where: { $0.id == request.messageID && $0.text == request.text }) else { return }
                    UIPasteboard.general.string = request.text
                } : nil, onShare: !message.text.isEmpty || message.friendImage != nil ? {
                    if let photoScope, message.friendImage != nil {
                        photoViewer = RoomChatPhotoViewer(scope: photoScope, messageID: message.id)
                    } else if shareableText(for: request) != nil {
                        composerSheet = .share(request)
                    }
                } : nil, reactions: reactions, onOpenPhoto: message.friendImage != nil && photoScope != nil ? {
                    photoViewer = RoomChatPhotoViewer(scope: photoScope, messageID: message.id)
                } : nil, onOpenMedia: store.friendMediaScope(in: chat) != nil ? { file in
                    openMedia(file, for: message)
                } : nil, quoteHistory: quoteHistory.map { context in
                    .init(isLoading: activeHistoryRequest?.replyID == message.id, isBusy: activeHistoryRequest != nil,
                          canRetry: olderHistoryError?.context == context && olderHistoryError?.replyID == message.id,
                          load: { requestOlderHistory(context, replyID: message.id) })
                })
                .accessibilityIdentifier("room-message-\(message.id)")
        }
        if let reactions, reactions.summary.total > 0 || reactions.unconfirmed {
            reactions
                .disabled(reactionsDisabled)
        }
        if allowReadObservation, scenePhase == .active,
           let origin = store.agentExcerptOrigin(chat: chat, message: message) {
            Button {
                guard store.isCurrentAgentExcerptOrigin(origin) else { return }
                excerptReview = RoomAgentExcerptReview(origin: origin, text: message.text)
            } label: {
                Label("Choose excerpt for Agent", systemImage: "text.quote")
                    .font(.subheadline)
                    .frame(minHeight: 44)
            }
            .buttonStyle(.borderless)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("room-agent-excerpt-open-\(message.id)")
        }
        if message.isMine, let run = message.trackableRun, run.phase?.isTerminal == false,
           store.canTrackAgentRun(in: chat) {
            Button {
                Task { await store.trackAgentRun(run, in: chat) }
            } label: {
                Label {
                    Text("Track run")
                } icon: {
                    Image(systemName: "waveform")
                        .symbolEffect(.variableColor.iterative, isActive: !reduceMotion && run.phase == .running)
                }
                .font(.footnote.weight(.semibold))
                .padding(.horizontal, 9)
                .frame(minHeight: 44)
            }
            .buttonStyle(.borderless)
            .disabled(store.isStartingAgentRunActivity)
            .frame(maxWidth: .infinity, alignment: .trailing)
            .accessibilityValue(run.phase.map { Text($0.title) } ?? Text(""))
            .accessibilityIdentifier("room-track-run-\(run.runId)")
        }
    }

    private var reactionsDisabled: Bool { reactionAccess == nil || reactionAttempt != nil }

    private func reactionControls(for message: RoomMessage) -> RoomFriendReactionMenu? {
        guard let context = store.friendReactionContext(in: chat), store.canReact(to: message.id) else { return nil }
        return RoomFriendReactionMenu(message: message,
                                      summary: RoomFriendReactionSummary(message.friendReactions, actorCode: context.actorCode),
                                      unconfirmed: reactionAttempt?.messageID != message.id &&
                                          store.hasUnconfirmedFriendReaction(message.id, in: context),
                                      isDisabled: reactionsDisabled) { choice in
            guard reactionAccess == context, reactionAttempt == nil else { return }
            reactionAttempt = ReactionAttempt(context: context, messageID: message.id, choice: choice)
        }
    }

    private func canQuote(_ message: RoomMessage) -> Bool {
        guard isActiveChat, !sending, photoSend.request == nil, store.sharedReadOnlyNotice(chat) == nil else { return false }
        if chat.kind != .agent { return store.supportsFriendReplies }
        return excerpt == nil && textAttachmentDraft.pending == nil && !message.text.isEmpty
    }

    private var composer: some View {
        VStack(spacing: 2) {
            if let excerpt, isExcerptActive(excerpt) {
                HStack {
                    Text(excerptSubmission == nil ? "Agent excerpt draft" : "Agent excerpt send unconfirmed")
                        .font(.caption.weight(.medium))
                    Spacer()
                    Button("Discard", role: .destructive) { discardExcerptSubmission(excerpt) }
                        .frame(minHeight: 44)
                        .disabled(sending)
                        .accessibilityIdentifier("room-agent-excerpt-discard")
                }
                .padding(.horizontal, 19)
                .accessibilityIdentifier("room-agent-excerpt-draft")
            }
            if let groupDetail {
                RoomGroupAgentPicker(detail: groupDetail, store: store, target: $groupTarget)
                    .disabled(sending)
            }
            if let replyTarget {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Replying").font(.caption.weight(.medium))
                        RoomReplyExcerpt(text: replyTarget.text)
                        if !store.supportsFriendReplies {
                            Text("Replies are unavailable on this server. Remove the quote to send.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    Spacer(minLength: 0)
                    Button {
                        self.replyTarget = nil
                        composerFocused = true
                    } label: {
                        Image(systemName: "xmark").frame(width: 44, height: 44)
                    }
                    .buttonStyle(.plain)
                    .disabled(sending || photoSend.request != nil)
                    .accessibilityLabel("Remove quote")
                    .accessibilityIdentifier("room-cancel-reply")
                }
                .padding(.horizontal, 19)
                .accessibilityIdentifier("room-reply-preview")
            }
            if photoDraft != nil { photoDraftRow }
            if textAttachmentDraftScope == textAttachmentScope, !textAttachmentDraft.files.isEmpty {
                textAttachmentDraftRows
            }
            if let textAttachmentStatus {
                Text(textAttachmentStatus).font(.caption).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 19)
                    .accessibilityIdentifier("room-owned-text-attachment-status")
            }
            if let photoStatus {
                Text(photoStatus).font(.caption).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 19)
                    .accessibilityIdentifier("room-friend-photo-error")
            }
            if let dictationError {
                Text(dictationError).font(.caption).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 19)
                    .accessibilityIdentifier("room-chat-dictation-error")
            }
            messageComposer
        }
    }

    private var photoStatus: String? {
        if photoDraft != nil && !photoWriteEligible {
            return String(localized: "Photo sending is unavailable. Remove the photo to send text.")
        }
        if photoDraft != nil && photoCaption.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count > 3990 {
            return String(localized: "Shorten the caption to send this photo.")
        }
        return photoError
    }

    private var textAttachmentStatus: String? {
        if !textAttachmentDraft.files.isEmpty, textAttachmentDraftScope == textAttachmentScope, !textAttachmentsAvailable {
            return String(localized: "The workspace can’t send attachments right now.")
        }
        if textFileImport != nil { return String(localized: "Reading text files…") }
        return textAttachmentError
    }

    private var textAttachmentDraftRows: some View {
        VStack(spacing: 2) {
            ForEach(Array(textAttachmentDraft.files.enumerated()), id: \.offset) { index, file in
                HStack(spacing: 8) {
                    RoomTextAttachmentLabel(file: file.summary)
                    Spacer(minLength: 4)
                    Button {
                        textAttachmentDraft.remove(at: index)
                        textAttachmentError = nil
                    } label: {
                        Image(systemName: "xmark").frame(width: 44, height: 44)
                    }
                    .buttonStyle(.plain)
                    .disabled(sending || textFileImport != nil || textAttachmentDraft.pending != nil)
                    .accessibilityLabel("Remove \(file.name)")
                    .accessibilityIdentifier("room-owned-text-attachment-remove-\(index)")
                }
            }
            if textAttachmentDraft.pending != nil && !sending {
                Button("Discard attachment retry") { confirmsDiscardingAttachmentRetry = true }
                    .frame(minHeight: 44)
            }
        }
        .padding(.horizontal, 19)
        .accessibilityIdentifier("room-owned-text-attachment-draft")
    }

    private var photoDraftRow: some View {
        HStack(spacing: 8) {
            Label("Photo attached", systemImage: "photo")
                .font(.subheadline)
            Spacer(minLength: 4)
            Button {
                // An explicit removal restores the caption to the ordinary draft.
                draft = photoSend.request?.caption ?? photoCaption
                if let id = photoSend.request?.clientID { store.finishPendingPhoto(id, in: chat) }
                discardPhotoDraft()
                composerFocused = true
            } label: {
                Image(systemName: "xmark").frame(width: 44, height: 44)
            }
            .buttonStyle(.plain)
            .disabled(sending)
            .accessibilityLabel("Remove photo")
            .accessibilityIdentifier("room-friend-photo-remove")
        }
        .padding(.horizontal, 19)
        .accessibilityIdentifier("room-friend-photo-draft")
    }

    private var draftConflict: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("The draft changed on another device.").font(.footnote).foregroundStyle(.secondary)
            ViewThatFits(in: .horizontal) {
                HStack { draftConflictActions }
                VStack(alignment: .leading, spacing: 0) { draftConflictActions }
            }
        }
        .padding(.horizontal, 18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.bar)
        .accessibilityIdentifier("room-account-draft-conflict")
    }

    @ViewBuilder
    private var draftConflictActions: some View {
        Button(action: draftActions.keepLocal) { Text("Keep this draft").frame(minHeight: 44) }
            .accessibilityIdentifier("room-account-draft-keep-local")
        Button(action: draftActions.useRemote) { Text("Use the other draft").frame(minHeight: 44) }
            .accessibilityIdentifier("room-account-draft-use-remote")
    }

    private var messageComposer: some View {
        let sessionID = store.accountSessionID
        let excerptSending = excerptAttempt != nil || excerptSubmission != nil
        let text = excerptSending ? Binding.constant("") : photoDraft == nil ? $draft : $photoCaption
        let editable = photoSend.request == nil && textAttachmentDraft.pending == nil && excerptSubmission == nil && excerptAttempt == nil
        return HStack(alignment: .bottom, spacing: 6) {
            if showsAttachmentOffers {
                Button {
                    composerFocused = false
                    composerSheet = .attachments
                } label: {
                    Image(systemName: "plus")
                        .font(.body.weight(.medium))
                        .frame(width: 44, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .disabled(sending || !editable || store.messages[chat.id] == nil)
                .accessibilityLabel("Add to message")
                .accessibilityIdentifier("room-chat-add")
            }
            RoomChatInput(placeholder: photoDraft == nil ? String(localized: "Message") : String(localized: "Caption (optional)"),
                          text: text, focused: $composerFocused, isEditable: editable, isComposing: $isComposing,
                          accessibilityID: "room-message-composer", onSend: send)
                .padding(.leading, showsAttachmentOffers ? 0 : 14)
            if sending || photoDraft != nil || !textAttachmentDraft.files.isEmpty || !text.wrappedValue.isEmpty || !editable || isComposing {
                Button(action: send) {
                    Group {
                        if sending {
                            ProgressView().tint(RoomTheme.onAccent)
                        } else {
                            Image(systemName: editable ? "arrow.up" : "arrow.clockwise")
                                .font(.body.weight(.semibold))
                        }
                    }
                    .frame(width: 44, height: 44)
                    .foregroundStyle(RoomTheme.onAccent)
                    .background(RoomTheme.actionFill, in: .circle)
                    .opacity(canSend || sending ? 1 : 0.38)
                }
                .buttonStyle(RoomSendButtonStyle())
                .disabled(!canSend || isComposing)
                .accessibilityLabel(sendAccessibilityLabel)
                .accessibilityIdentifier("room-message-send")
            } else {
                RoomChatDictationButton(isEnabled: isActiveChat && store.messages[chat.id] != nil, onTranscript: { transcript in
                    guard isActiveChat, store.accountSessionID == sessionID,
                          store.sharedReadOnlyNotice(chat) == nil, photoDraft == nil else { return }
                    draft = draft.isEmpty ? transcript : draft + " " + transcript
                    dictationError = nil
                    composerFocused = true
                }, onFailure: { dictationError = $0 })
                .id(sessionID)
            }
        }
        .padding(5)
        .roomComposerSurface()
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .sensoryFeedback(.impact(weight: .light), trigger: sendFeedback)
        .onChange(of: composerFocused) { _, focused in
            if focused { dictationError = nil }
        }
    }

    private var contactOffers: [RoomFriend] {
        guard excerpt == nil else { return [] }
        return store.friends.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    private var canPickPhoto: Bool {
        photoWriteEligible && photoDraft == nil && photoSelection == nil
    }

    private var canPickFiles: Bool {
        textAttachmentsAvailable && textFileImport == nil && textAttachmentDraft.pending == nil &&
            textAttachmentDraft.files.count < RoomOwnedTextAttachment.fileLimit
    }

    private var showsAttachmentOffers: Bool {
        canPickPhoto || canPickFiles || !contactOffers.isEmpty
    }

    private func attachmentPanel(sessionID: UUID) -> some View {
        RoomChatAttachmentPanel(
            allowPhotos: canPickPhoto,
            allowFiles: canPickFiles,
            contacts: contactOffers,
            selectPhoto: { item in
                guard isActiveChat, store.accountSessionID == sessionID, canPickPhoto else { return }
                photoSelectionScope = photoScope
                photoSelection = item
                composerSheet = nil
            },
            selectFiles: {
                guard isActiveChat, store.accountSessionID == sessionID, canPickFiles else { return }
                opensFilesAfterPanel = true
                composerSheet = nil
            },
            selectContact: { contact in
                guard isActiveChat, store.accountSessionID == sessionID, contactOffers.contains(where: { $0.id == contact.id }),
                      let link = store.contactShareURL(RoomContactRoute(code: contact.id, sessionID: sessionID)) else { return }
                let card = contact.name + "\n" + link.absoluteString
                if photoDraft != nil {
                    photoCaption = photoCaption.isEmpty ? card : photoCaption + "\n\n" + card
                } else {
                    draft = draft.isEmpty ? card : draft + "\n\n" + card
                }
                composerSheet = nil
            }
        )
    }

    private var forwardDestinations: [RoomChat] {
        let direct = store.friends.map { friend in
            store.chats.first(where: { $0.kind == .friend && $0.id == friend.id })
                ?? RoomChat(id: friend.id, title: friend.name, summary: "", kind: .friend, time: nil, unreadCount: 0)
        }
        return (direct + store.chats.filter { $0.kind == .group })
            .filter { $0.id != chat.id && store.canStageForward(to: $0) }
            .sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
    }

    private func shareableText(for request: RoomChatShareRequest) -> String? {
        guard isActiveChat, request.sessionID == store.accountSessionID,
              let current = messages.first(where: { $0.id == request.messageID }), current.text == request.text,
              current.friendImage == nil, !current.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return current.text
    }

    private var sendAccessibilityLabel: String {
        if !sending {
            if excerptSubmission != nil { return String(localized: "Retry sending Agent excerpt") }
            if textAttachmentDraft.pending != nil { return String(localized: "Retry message with attachments") }
            if photoSend.request != nil { return String(localized: "Retry photo") }
        }
        return String(localized: "Send")
    }

    private var canSend: Bool {
        let targetAvailable = groupTarget.map { store.canTargetGroupAgent($0, in: chat.id) } ?? true
        guard !sending, photoSelection == nil, textFilePickerID == nil, textFileImport == nil,
              targetAvailable, store.messages[chat.id] != nil,
              replyTarget == nil || store.supportsFriendReplies else { return false }
        if let excerpt {
            return isExcerptActive(excerpt) && (excerptSubmission != nil ||
                (1...RoomAgentExcerptDraft.maximumDraftLength).contains(draft.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count))
        }
        if photoDraft != nil {
            return photoWriteEligible && photoScope == photoDraftScope &&
                photoCaption.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count <= 3990
        }
        if !textAttachmentDraft.files.isEmpty {
            guard textAttachmentsAvailable, textAttachmentDraftScope == textAttachmentScope else { return false }
            if textAttachmentDraft.pending != nil { return true }
        }
        return store.pendingAgentMessage(in: chat) == nil &&
            !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func send() {
        guard canSend, !isComposing else { return }
        if let excerpt {
            sending = true
            let submission = excerptSubmission ?? RoomAgentExcerptSubmission(route: excerpt, text: draft)
            excerptSubmission = submission
            excerptAttempt = ExcerptAttempt(submission: submission)
            sendFeedback += 1
            return
        }
        if let photoDraft, let scope = photoScope {
            sending = true
            photoError = nil
            if photoSend.request == nil {
                let request = RoomFriendImageSend(photo: photoDraft,
                    caption: photoCaption.trimmingCharacters(in: .whitespacesAndNewlines), replyTo: replyTarget?.id)
                store.retainPendingPhoto(request, in: chat, scope: scope)
                photoSend.request = request
                photoCaption = ""
                replyTarget = nil
            }
            photoSend.attempt = UUID()
            sendFeedback += 1
            return
        }
        if !textAttachmentDraft.files.isEmpty {
            guard let scope = textAttachmentScope, textAttachmentDraft.request(text: draft) != nil else { return }
            store.retainPendingTextAttachments(textAttachmentDraft, in: chat, scope: scope)
            draft = ""
            sending = true
            textAttachmentError = nil
            textAttachmentSendAttempt = UUID()
            sendFeedback += 1
            return
        }
        let outgoing = draft
        if chat.kind != .agent {
            if store.queueFriendsText(outgoing, in: chat, targetAgentID: groupTarget, replyTo: replyTarget?.id) {
                sendFeedback += 1
                draft = ""
                groupTarget = nil
                replyTarget = nil
            }
            return
        }
        guard let preview = store.prepareAgentMessage(chat: chat, text: outgoing) else { return }
        sendFeedback += 1
        draft = ""
        transmitAgentMessage(preview)
    }

    private func transmitAgentMessage(_ preview: RoomMessage) {
        guard isActiveChat, sendingAgentID == nil, store.pendingAgentMessage(in: chat)?.id == preview.id else { return }
        sendingAgentID = preview.id
        let accountSession = store.accountSessionID
        Task {
            _ = await store.sendAgentMessage(chat: chat, text: preview.text, proposedID: preview.id)
            if store.accountSessionID == accountSession, sendingAgentID == preview.id { sendingAgentID = nil }
        }
    }

    private func discardExcerptSubmission(_ route: RoomAgentExcerptRoute) {
        if excerptAttempt?.submission.route == route || excerptSubmission?.route == route {
            excerptAttempt = nil
            excerptSubmission = nil
            sending = false
        }
        clearExcerpt(route)
    }

    private func chooseTextFiles() {
        guard let scope = textAttachmentScope, textAttachmentsAvailable else { return }
        textAttachmentError = nil
        textAttachmentDraftScope = scope
        textFilePickerID = UUID()
        showsTextFileImporter = true
    }

    private func receiveTextFiles(_ result: Result<[URL], any Error>, pickerID: UUID?) {
        guard let pickerID, pickerID == textFilePickerID, let scope = textAttachmentDraftScope,
              textAttachmentScope == scope else { return }
        textFilePickerID = nil
        switch result {
        case .success(let files):
            textFileImport = RoomTextFileImport(id: pickerID, scope: scope, urls: files)
        case .failure:
            textAttachmentError = String(localized: "Couldn’t read these text files.")
        }
    }

    private func importTextFiles() async {
        guard let request = textFileImport, textAttachmentScope == request.scope else { return }
        defer { if textFileImport?.id == request.id { textFileImport = nil } }
        do {
            let files = try await RoomOwnedTextAttachment.importFiles(request.urls, after: textAttachmentDraft.files)
            guard !Task.isCancelled, textAttachmentScope == request.scope, textFileImport?.id == request.id else { return }
            try textAttachmentDraft.add(files)
        } catch {
            guard !Task.isCancelled, textAttachmentScope == request.scope, textFileImport?.id == request.id else { return }
            switch error as? RoomOwnedTextAttachmentError {
            case .limit: textAttachmentError = String(localized: "Choose up to 3 text files, 8 KB per file and 16 KB total.")
            case .invalid: textAttachmentError = String(localized: "Choose nonempty UTF-8 files with valid names.")
            default: textAttachmentError = String(localized: "Couldn’t read these text files.")
            }
        }
    }

    private func sendTextAttachments(scroll: ScrollViewProxy) async {
        guard let attempt = textAttachmentSendAttempt, let request = textAttachmentDraft.pending,
              let scope = textAttachmentDraftScope, textAttachmentScope == scope else { return }
        defer {
            if textAttachmentSendAttempt == attempt {
                textAttachmentSendAttempt = nil
                sending = false
            }
        }
        do {
            try await store.sendOwnedTextAttachments(request, chat: chat, scope: scope)
            store.finishPendingTextAttachments(request.clientId, in: chat)
            guard !Task.isCancelled, textAttachmentScope == scope, textAttachmentSendAttempt == attempt else { return }
            clearTextAttachmentDraft()
            withAnimation(reduceMotion ? nil : .snappy) { scroll.scrollTo("timeline-bottom", anchor: .bottom) }
        } catch {
            guard !Task.isCancelled, textAttachmentScope == scope, textAttachmentSendAttempt == attempt else { return }
            textAttachmentError = String(localized: "The attachment send couldn’t be confirmed. Retry the same message.")
        }
    }

    private func clearTextAttachmentDraft() {
        if textAttachmentSendAttempt != nil { sending = false }
        showsTextFileImporter = false
        textFilePickerID = nil
        textFileImport = nil
        textAttachmentSendAttempt = nil
        confirmsDiscardingAttachmentRetry = false
        textAttachmentDraft = RoomOwnedTextAttachmentDraft()
        textAttachmentDraftScope = nil
        textAttachmentError = nil
    }

    private func preparePhoto(_ selected: RoomChatPhotoSelection?) async {
        guard let selected, let scope = photoScope, photoSelectionScope == scope else { return }
        photoError = nil
        defer {
            if photoSelection == selected && photoSelectionScope == scope {
                photoSelection = nil
                photoSelectionScope = nil
            }
        }
        do {
            let photo: RoomFriendPhoto
            switch selected {
            case .picker(let item):
                guard let result = try await item.loadTransferable(type: RoomFriendPhoto.self) else { throw RoomFriendPhoto.unreadable }
                photo = result
            case .recent(let assetID):
                photo = try await RoomFriendPhoto.loadRecent(assetID: assetID)
            }
            guard !Task.isCancelled, photoScope == scope, photoSelection == selected else { return }
            photoCaption = draft
            draft = ""
            photoDraftScope = scope
            photoDraft = photo
        } catch {
            guard !Task.isCancelled, photoScope == scope, photoSelection == selected else { return }
            photoError = (error as? RoomServerError)?.message ?? RoomFriendPhoto.unreadable.message
        }
    }

    private func sendPhoto(scroll: ScrollViewProxy) async {
        guard let scope = photoScope, photoDraftScope == scope,
              let request = photoSend.request, let attempt = photoSend.attempt else { return }
        defer {
            if photoSend.attempt == attempt {
                photoSend.attempt = nil
                sending = false
            }
        }
        do {
            try await store.sendFriendImage(request, chat: chat, scope: scope)
            store.finishPendingPhoto(request.clientID, in: chat)
            guard !Task.isCancelled, photoScope == scope, photoSend.attempt == attempt else { return }
            discardPhotoDraft()
            replyTarget = nil
            sending = false
            withAnimation(reduceMotion ? nil : .snappy) { scroll.scrollTo("timeline-bottom", anchor: .bottom) }
        } catch {
            guard !Task.isCancelled, photoScope == scope, photoSend.attempt == attempt else { return }
            photoError = error.localizedDescription
        }
    }

    private func readPhoto() async {
        guard let scope = photoScope, let message = viewingPhoto, let descriptor = message.friendImage else { return }
        let attempt = photoViewer.attempt
        do {
            let photo = try await store.readFriendImage(message, chat: chat, scope: scope)
            guard !Task.isCancelled, photoScope == scope, viewingPhoto?.id == message.id, photoViewer.attempt == attempt else { return }
            photoViewer.image = try photo.preview(matching: descriptor)
            photoViewer.photo = photo
        } catch {
            guard !Task.isCancelled, photoScope == scope, viewingPhoto?.id == message.id, photoViewer.attempt == attempt else { return }
            photoViewer.error = error.localizedDescription
        }
    }

    private func clearPhotoAccess() {
        if photoDraft != nil { replyTarget = nil }
        if photoSend.attempt != nil { sending = false }
        photoSelection = nil
        photoSelectionScope = nil
        photoViewer = RoomChatPhotoViewer()
        discardPhotoDraft()
    }

    private func discardPhotoDraft() {
        photoDraft = nil
        photoDraftScope = nil
        photoCaption = ""
        photoSend = RoomChatPhotoSend()
        photoError = nil
    }
}

private struct RoomTextFileImport {
    let id: UUID
    let scope: RoomOwnedTextAttachmentScope
    let urls: [URL]
}

private struct RoomTextAttachmentLabel: View {
    let file: RoomOwnedTextAttachmentSummary

    var body: some View {
        Label {
            VStack(alignment: .leading, spacing: 1) {
                Text(file.name).font(.subheadline)
                Text(ByteCountFormatter.string(fromByteCount: Int64(file.byteSize), countStyle: .binary))
                    .font(.caption).foregroundStyle(.secondary)
            }
        } icon: {
            Image(systemName: "doc.text").accessibilityHidden(true)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct RoomFriendReactionMenu: View {
    let message: RoomMessage
    let summary: RoomFriendReactionSummary
    let unconfirmed: Bool
    let isDisabled: Bool
    let choose: (RoomFriendReactionChoice) -> Void

    private var usedEmoji: [RoomFriendReactionEmoji] {
        RoomFriendReactionEmoji.allCases.filter { summary.counts[$0, default: 0] > 0 }
    }

    private var accessibilitySummary: String {
        let counts = usedEmoji.map { emoji in
            let name = emoji.name
            let count = summary.counts[emoji, default: 0]
            return String(localized: "\(name), \(count)")
        }
        var values = counts
        if let own = summary.ownEmoji {
            values.append(String(localized: "Your reaction: \(own.name)"))
        }
        if unconfirmed { values.append(String(localized: "Reaction unconfirmed")) }
        return values.formatted(.list(type: .and))
    }

    @ViewBuilder var actions: some View {
        if unconfirmed {
            Button("Retry reaction", systemImage: "arrow.clockwise") { choose(.retry) }
                .accessibilityIdentifier("room-friend-reaction-retry")
        } else {
            ForEach(RoomFriendReactionEmoji.allCases, id: \.self) { emoji in
                Button { choose(.select(emoji)) } label: {
                    if summary.ownEmoji == emoji {
                        Label("\(emoji.rawValue) \(emoji.name)", systemImage: "checkmark")
                    } else {
                        Text("\(emoji.rawValue) \(emoji.name)")
                    }
                }
                .accessibilityLabel(Text(emoji.name))
                .accessibilityAddTraits(summary.ownEmoji == emoji ? .isSelected : [])
                .accessibilityIdentifier("room-friend-reaction-choice-\(emoji.rawValue)")
                .disabled(summary.ownEmoji == emoji)
            }
            if summary.ownEmoji != nil {
                Button("Remove reaction", systemImage: "minus.circle") { choose(.remove) }
                    .accessibilityIdentifier("room-friend-reaction-remove")
            }
        }
    }

    var body: some View {
        Menu {
            actions
        } label: {
            HStack(spacing: 5) {
                if summary.total == 0 {
                    Image(systemName: "face.smiling")
                } else {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 3) {
                            ForEach(usedEmoji, id: \.self) { emoji in
                                Text("\(emoji.rawValue) \(summary.counts[emoji, default: 0])")
                                    .padding(.horizontal, 4)
                                    .background(summary.ownEmoji == emoji ? RoomTheme.accent.opacity(0.16) : .clear, in: .capsule)
                            }
                        }
                        Label(summary.total.formatted(), systemImage: summary.ownEmoji == nil ? "face.smiling" : "checkmark.circle")
                    }
                }
                if unconfirmed { Image(systemName: "exclamationmark.circle") }
            }
            .font(.caption.weight(.medium))
            .lineLimit(1)
            .foregroundStyle(summary.ownEmoji != nil ? RoomTheme.accent : .secondary)
            .padding(.horizontal, 9)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Message reactions")
        .accessibilityValue(Text(accessibilitySummary))
        .accessibilityIdentifier("room-friend-reactions-\(message.id)")
        .frame(maxWidth: .infinity, alignment: message.isMine ? .trailing : .leading)
    }
}

private extension RoomFriendReactionEmoji {
    var name: String {
        switch self {
        case .thumbsUp: String(localized: "Thumbs up")
        case .heart: String(localized: "Heart")
        case .laugh: String(localized: "Laugh")
        case .celebrate: String(localized: "Celebrate")
        case .think: String(localized: "Thinking")
        case .eyes: String(localized: "Eyes")
        case .check: String(localized: "Check mark")
        }
    }
}

private struct RoomChatPhotoSend {
    var request: RoomFriendImageSend?
    var attempt: UUID?
}

private struct RoomChatPhotoViewer {
    var scope: RoomFriendImageScope?
    var messageID: String?
    var attempt = UUID()
    var photo: RoomFriendPhoto?
    var image: UIImage?
    var error: String?
}

private struct RoomChatPhotoReadKey: Equatable {
    let messageID: String?
    let attempt: UUID
}

private struct RoomChatPhotoTaskKey<Attempt: Equatable>: Equatable {
    let scope: RoomFriendImageScope?
    let attempt: Attempt
}

private struct RoomReplyExcerpt: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.caption)
            .lineLimit(2)
            .multilineTextAlignment(.leading)
            .padding(.leading, 7)
            .overlay(alignment: .leading) {
                Capsule().fill(RoomTheme.accent).frame(width: 2)
            }
    }
}

private struct RoomMessageBubble: View {
    struct QuoteHistory {
        let isLoading: Bool
        let isBusy: Bool
        let canRetry: Bool
        let load: () -> Void
    }

    let message: RoomMessage
    let showsSender: Bool
    let quote: RoomMessage?
    let avatar: RoomAvatarContent?
    let senderKind: RoomAvatar.Kind
    let store: RoomStore
    let usesMarkdownBlocks: Bool
    let onJump: () -> Void
    let onReply: (() -> Void)?
    let onCopy: (() -> Void)?
    let onShare: (() -> Void)?
    let reactions: RoomFriendReactionMenu?
    let onOpenPhoto: (() -> Void)?
    var onOpenMedia: ((RoomFriendMediaFile) -> Void)? = nil
    var quoteHistory: QuoteHistory? = nil

    @ScaledMetric(relativeTo: .body) private var oppositeInset = 35

    private var timestampAccessibilityValue: String {
        guard let timestamp = message.formattedTimestamp else { return "" }
        return String(localized: "Message time \(timestamp)")
    }

    var body: some View {
        let blocks = usesMarkdownBlocks ? RoomAgentMarkdownBlock.parse(message.text) : nil
        let combinesAccessibilityChildren = message.replyTo == nil && onOpenPhoto == nil && message.friendWebLink == nil && message.friendMedia == nil && blocks == nil
        HStack {
            if message.isMine { Spacer(minLength: min(oppositeInset, 76)) }
            VStack(alignment: .leading, spacing: 4) {
                if showsSender, !message.sender.isEmpty {
                    HStack(spacing: 5) {
                        if let avatar {
                            RoomAvatar(name: message.sender, kind: senderKind,
                                       size: 22, content: avatar, store: store)
                        }
                        if senderKind == .agent {
                            Text(message.sender).accessibilityLabel("\(message.sender), Agent")
                                .foregroundStyle(RoomTheme.accent)
                        } else {
                            Text(message.sender).foregroundStyle(.secondary)
                        }
                    }
                    .font(.caption.weight(.medium))
                    .padding(.leading, 3)
                }
                if let target = message.targetAgentName {
                    Label(target, systemImage: "at")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(RoomTheme.accent)
                        .accessibilityLabel("Sent to \(target)")
                }
                bubbleContent(blocks: blocks)
                    .font(.body)
                    .lineSpacing(3)
                    .multilineTextAlignment(.leading)
                    .padding(.horizontal, usesMarkdownBlocks ? 15 : 13)
                    .padding(.vertical, usesMarkdownBlocks ? 12 : 9)
                    .roomMessageBubble(isMine: message.isMine)
                    .contextMenu {
                        if let reactions {
                            Menu("React", systemImage: "face.smiling") { reactions.actions }
                                .disabled(reactions.isDisabled)
                                .accessibilityIdentifier("room-message-react")
                        }
                        if let onReply {
                            Button("Reply", systemImage: "arrowshape.turn.up.left", action: onReply)
                                .accessibilityIdentifier("room-message-reply")
                        }
                        if let onCopy {
                            Button("Copy", systemImage: "doc.on.doc", action: onCopy)
                                .accessibilityIdentifier("room-message-copy")
                        }
                        if let onShare {
                            Button("Forward or share", systemImage: "square.and.arrow.up", action: onShare)
                                .accessibilityIdentifier("room-message-share")
                        }
                    }
                if let job = message.agentJobState {
                    groupJobLabel(job)
                }
                if message.sharedRequestWithdrawn {
                    Label("Request withdrawn", systemImage: "arrow.uturn.backward")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .accessibilityElement(children: combinesAccessibilityChildren ? .combine : .contain)
            .accessibilityValue(timestampAccessibilityValue, isEnabled: combinesAccessibilityChildren && message.time != nil)
            .accessibilityActions {
                if let onReply { Button("Reply", action: onReply) }
                if let onCopy { Button("Copy", action: onCopy) }
                if let onShare { Button("Forward or share", action: onShare) }
            }
            if message.isMine {
                if let avatar {
                    RoomAvatar(name: message.sender, kind: .person, size: 22, content: avatar)
                } else {
                    Color.clear.frame(width: 22, height: 1).accessibilityHidden(true)
                }
            } else {
                Spacer(minLength: min(oppositeInset, 76))
            }
        }
        .frame(maxWidth: .infinity)
    }

    private func bubbleContent(blocks: [RoomAgentMarkdownBlock]?) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            if let quote {
                Button(action: onJump) { RoomReplyExcerpt(text: quote.text) }
                    .buttonStyle(.plain)
                    .accessibilityHint("Go to the quoted message")
                    .accessibilityValue(timestampAccessibilityValue, isEnabled: onOpenPhoto == nil && message.time != nil)
                    .accessibilityIdentifier("room-reply-quote")
            } else if let quoteHistory {
                Button(action: quoteHistory.load) {
                    Group {
                        if quoteHistory.isLoading {
                            ProgressView().accessibilityLabel("Loading earlier messages")
                        } else if quoteHistory.canRetry {
                            Label("Retry loading quoted message", systemImage: "arrow.clockwise")
                        } else {
                            Label("Find quoted message", systemImage: "arrow.up")
                        }
                    }
                    .frame(minHeight: 44, alignment: .leading)
                }
                .buttonStyle(.plain)
                .font(.caption)
                .disabled(quoteHistory.isBusy)
                .accessibilityHint(quoteHistory.canRetry ? Text("Couldn’t load older messages. Try again.") : Text(""))
                .accessibilityIdentifier("room-reply-load-\(message.id)")
            } else if message.replyTo != nil {
                Text("Replied to an earlier message")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityValue(timestampAccessibilityValue, isEnabled: onOpenPhoto == nil && message.time != nil)
                    .accessibilityIdentifier("room-reply-quote")
            }
            if let onOpenPhoto {
                Button(action: onOpenPhoto) {
                    Label("Open photo", systemImage: "photo")
                        .frame(minHeight: 44)
                }
                .buttonStyle(.plain)
                .accessibilityValue(timestampAccessibilityValue, isEnabled: message.time != nil)
                .accessibilityIdentifier("room-friend-photo-open-\(message.id)")
                if message.text.hasPrefix("[图片]\n") {
                    rendered(String(message.text.dropFirst("[图片]\n".count)))
                }
            } else if let url = message.friendWebLink {
                Link(destination: url) {
                    Label(url.host() ?? message.text, systemImage: "globe")
                        .frame(minHeight: 44)
                }
                .accessibilityValue(timestampAccessibilityValue, isEnabled: message.time != nil)
                .accessibilityIdentifier("room-friend-link-open-\(message.id)")
            } else if let blocks {
                let timestampBlock = blocks.firstIndex { $0.style != .divider }
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                        RoomAgentMarkdownBlockView(block: block)
                            .accessibilityValue(timestampAccessibilityValue, isEnabled:
                                index == timestampBlock && message.replyTo == nil && message.time != nil)
                    }
                }
            } else {
                rendered(message.text)
            }
            if let onOpenMedia, let files = message.friendMedia {
                ForEach(files) { file in
                    Button { onOpenMedia(file) } label: {
                        Label(file.name, systemImage: file.icon)
                            .frame(minHeight: 44)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("room-friend-media-open-\(file.id)")
                }
            }
            ForEach(Array(message.textAttachments.enumerated()), id: \.offset) { index, file in
                RoomTextAttachmentLabel(file: file)
                    .accessibilityIdentifier("room-owned-text-attachment-\(message.id)-\(index)")
            }
        }
    }

    @ViewBuilder
    private func groupJobLabel(_ state: String) -> some View {
        switch state {
        case "queued":
            Text("Agent queued").font(.caption).foregroundStyle(.secondary)
        case "running":
            Text("Agent working").font(.caption).foregroundStyle(.secondary)
        case "failed":
            Text("Agent did not respond").font(.caption).foregroundStyle(.secondary)
        default:
            EmptyView()
        }
    }

    private func rendered(_ text: String) -> Text {
        let hasMarkdown = text.contains(where: { "*_[".contains($0) }) || text.utf8.contains(96)
        guard hasMarkdown,
              let markdown = try? AttributedString(
                markdown: text,
                options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
              ) else { return Text(text) }
        return Text(markdown)
    }
}

private struct RoomAgentMarkdownBlockView: View {
    let block: RoomAgentMarkdownBlock

    var body: some View {
        Group {
            if let item = block.listItem {
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    Text(verbatim: item.marker)
                        .monospacedDigit()
                        .foregroundStyle(item.showsMarker ? Color.secondary : .clear)
                        .accessibilityHidden(!item.showsMarker)
                    content
                }
                .padding(.leading, CGFloat(min(item.depth, 4)) * 12)
            } else {
                content
            }
        }
        .padding(.leading, block.isQuote ? 11 : 0)
        .overlay(alignment: .leading) {
            if block.isQuote {
                Capsule().fill(RoomTheme.accent.opacity(0.45)).frame(width: 2)
                    .accessibilityHidden(true)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(blockIdentifier)
    }

    private var blockIdentifier: String {
        if block.isQuote { return "room-agent-markdown-quote" }
        if block.listItem != nil { return "room-agent-markdown-list-item" }
        switch block.style {
        case .paragraph: return "room-agent-markdown-paragraph"
        case .heading: return "room-agent-markdown-heading"
        case .code: return "room-agent-markdown-code"
        case .divider: return "room-agent-markdown-divider"
        }
    }

    @ViewBuilder
    private var content: some View {
        switch block.style {
        case .paragraph:
            Text(block.text)
        case .heading(let level):
            Text(block.text)
                .font(level <= 2 ? .title3.weight(.semibold) : .headline)
                .accessibilityAddTraits(.isHeader)
        case .code:
            ScrollView(.horizontal) {
                Text(verbatim: String(block.text.characters))
                    .font(.system(.footnote, design: .monospaced))
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
            }
            .background(RoomTheme.secondarySurface, in: .rect(cornerRadius: 9))
        case .divider:
            Divider().accessibilityHidden(true)
        }
    }
}

private extension View {
    @ViewBuilder
    func roomComposerSurface() -> some View {
        if #available(iOS 26, *) {
            glassEffect(.regular, in: .capsule)
        } else {
            background(.regularMaterial, in: .capsule)
        }
    }
}

struct RoomAgentDetailView: View {
    let store: RoomStore
    let agent: RoomAgent
    let openChat: (RoomChat) -> Void

    @State private var sheet: Sheet?
    @State private var opening = false
    @State private var cardProfile: RoomAgentCardProfile?

    private enum Sheet: String, Identifiable {
        case share
        case manage
        case group

        var id: String { rawValue }
    }

    private var currentAgent: RoomAgent? { store.agents.first { $0.id == agent.id } }

    var body: some View {
        let current = currentAgent
        let agent = current ?? self.agent
        ScrollView {
            VStack(spacing: 16) {
                RoomAgentCardIdentityView(name: agent.name, description: agent.summary, profile: cardProfile,
                    avatar: agent.appearance.map { _ in store.agentAvatar(agent.id) }, store: store)
                VStack(spacing: 13) {
                    if current == nil {
                        Text("This workspace conversation is unavailable.")
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    } else if let origin = agent.workspaceToPair {
                        NavigationLink {
                            RoomSourceView(store: store, openChat: openChat, embedded: true, pairingOrigin: origin,
                                           sourceId: agent.id.split(separator: "/", maxSplits: 1).first.map(String.init))
                        } label: {
                            Label("Pair workspace", systemImage: "laptopcomputer.and.iphone")
                        }
                        .accessibilityIdentifier("room-agent-pair-workspace")
                    } else if agent.discoveredWithoutConnection {
                        Text("Set up iPhone access in Pile In on this Mac to message its Agents.")
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    } else {
                        if agent.accountWorkspaceOnline == false {
                            Text("The Mac is offline. Try again when it reconnects.")
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                                .accessibilityIdentifier("room-account-workspace-offline")
                        }
                        RoomPrimaryButton(title: "Message", systemImage: "bubble.left.fill") { startChat() }
                            .disabled(opening || agent.accountWorkspaceOnline == false)
                            .accessibilityIdentifier("room-open-agent-chat")
                    }
                }
                if !agent.source.isEmpty || !agent.status.isEmpty {
                    VStack(spacing: 0) {
                        if !agent.source.isEmpty {
                            RoomInfoRow(label: "Workspace", value: agent.source)
                        }
                        if !agent.source.isEmpty && !agent.status.isEmpty {
                            Divider().padding(.horizontal, 16)
                        }
                        if !agent.status.isEmpty {
                            RoomInfoRow(label: "Status", value: RoomAgent.directoryStatusTitle(agent.status))
                        }
                    }
                    .background(RoomTheme.surface, in: .rect(cornerRadius: 20))
                }
                if current != nil {
                    sharingActions(agent)
                }
            }
            .padding(24)
            .frame(maxWidth: 560)
            .frame(maxWidth: .infinity)
        }
        .background(RoomTheme.page.ignoresSafeArea())
        .navigationTitle("Agent")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarVisibility(.hidden, for: .tabBar)
        .refreshable { await store.refreshCompanions() }
        .task(id: current) {
            cardProfile = nil
            guard let current else { return }
            let profile = await store.ownedAgentCard(current)
            if !Task.isCancelled { cardProfile = profile }
        }
        .sheet(item: $sheet) { item in
            switch item {
            case .share: RoomAgentSharingView(store: store, agent: agent)
            case .manage: RoomManageSharesView(store: store, agent: agent)
            case .group: NavigationStack { RoomGroupSharingView(store: store, agent: agent, showsDone: true) }
            }
        }
    }

    private func sharingActions(_ agent: RoomAgent) -> some View {
        VStack(spacing: 0) {
            Button("Share Agent", systemImage: "square.and.arrow.up") { sheet = .share }
                .accessibilityIdentifier("room-share-agent")
            if store.canManageShares(agent) {
                Divider()
                Button("Manage sharing", systemImage: "person.2.badge.gearshape") { sheet = .manage }
                    .accessibilityIdentifier("room-manage-shares")
            }
            if store.canManageGroupShares(agent) {
                Divider()
                Button("Group sharing", systemImage: "person.3.sequence") { sheet = .group }
                    .accessibilityIdentifier("room-agent-group-sharing")
            }
        }
        .buttonStyle(RoomAgentCardActionStyle())
        .padding(.horizontal, 15)
        .background(RoomTheme.surface, in: .rect(cornerRadius: 20))
    }

    private func startChat() {
        guard !opening, let agent = currentAgent else { return }
        opening = true
        Task {
            if let chat = await store.openAgent(agent) { openChat(chat) }
            opening = false
        }
    }
}

private struct RoomAgentCardActionStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.medium))
            .foregroundStyle(RoomTheme.accent)
            .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
            .contentShape(.rect)
            .opacity(configuration.isPressed ? 0.65 : 1)
    }
}

struct RoomApprovalView: View {
    let store: RoomStore
    let initialApproval: RoomApproval
    let openChat: ((RoomChat) -> Void)?

    @Environment(\.dynamicTypeSize) private var dynamicType
    @State private var openedSessionID: UUID
    @State private var selected: RoomApprovalConsent?
    @State private var submission: RoomApprovalConsent?
    @State private var reviewChanged = false
    @State private var recordedFriendDecision: RoomApprovalChoice?

    init(store: RoomStore, initialApproval: RoomApproval, openChat: ((RoomChat) -> Void)? = nil) {
        self.store = store
        self.initialApproval = initialApproval
        self.openChat = openChat
        _openedSessionID = State(initialValue: store.accountSessionID)
    }

    private var currentApproval: RoomApproval? {
        guard store.accountSessionID == openedSessionID else { return nil }
        return store.approvals.first { $0.id == initialApproval.id }
    }

    var body: some View {
        ScrollView {
            if reviewChanged, currentApproval?.isRoomPending != false {
                Label("This request changed. Review the latest details before deciding.", systemImage: "arrow.clockwise")
                    .font(.subheadline)
                    .frame(maxWidth: 560, alignment: .leading)
                    .padding(.horizontal, 24)
                    .padding(.top, 16)
                    .accessibilityIdentifier("room-approval-changed")
            }
            if let approval = currentApproval {
                approvalContent(approval)
            } else if let recordedFriendDecision, store.accountSessionID == openedSessionID {
                RoomEmptyView(title: recordedFriendDecision.id == "accept" ? "Friend added" : "Friend request declined",
                              symbol: "checkmark.circle", detail: LocalizedStringKey(initialApproval.summary))
                    .accessibilityIdentifier("room-approval-resolved-state")
            } else {
                RoomEmptyView(title: "Request unavailable", symbol: "tray", detail: "Refresh when the source is reachable.")
            }
        }
        .background(RoomTheme.page.ignoresSafeArea())
        .navigationTitle("Request")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("Confirm your decision", isPresented: Binding(
            get: { selected != nil },
            set: { if !$0 { selected = nil } }
        ), titleVisibility: .visible, presenting: selected) { consent in
            Button(consent.approval.displayTitle(for: consent.choice), role: decisionRole(consent.choice, for: consent.approval)) {
                submit(consent)
            }
            .disabled(!store.isCurrentApprovalConsent(consent))
            .accessibilityIdentifier("room-confirm-choice")
            Button("Cancel", role: .cancel) {}
        } message: { consent in
            Text(verbatim: [consent.approval.displayTitle, consent.approval.source].filter { !$0.isEmpty }.joined(separator: "\n"))
        }
        .onChange(of: selected.map { store.isCurrentApprovalConsent($0) }) { _, current in
            if current == false { markReviewChanged() }
        }
        .task(id: submission?.id) {
            guard let consent = submission else { return }
            let result = await store.decide(consent)
            guard !Task.isCancelled, submission?.id == consent.id, store.accountSessionID == openedSessionID else { return }
            if case .recorded = result, case .friend = consent.scope { recordedFriendDecision = consent.choice }
            submission = nil
            if case .changed = result { markReviewChanged() }
            if case .recorded = result, case .group(let id) = consent.scope, consent.choice.id == "join",
               let chat = store.chats.first(where: { $0.id == id && $0.kind == .group }) {
                openChat?(chat)
            }
        }
        .onDisappear {
            selected = nil
            submission = nil
        }
        .refreshable { await store.refresh() }
        .accessibilityIdentifier("room-approval-detail")
    }

    private func approvalContent(_ approval: RoomApproval) -> some View {
        VStack(alignment: .leading, spacing: 22) {
            VStack(alignment: .leading, spacing: 8) {
                RoomAvatar(name: approval.displayTitle, kind: .inbox, size: 54)
                Text(approval.displayTitle)
                    .font(.title2.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("room-approval-title")
                if !approval.source.isEmpty {
                    Text(approval.source)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }
            if !approval.summary.isEmpty {
                Text(approval.summary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
                    .background(RoomTheme.surface, in: .rect(cornerRadius: 17))
                    .textSelection(.enabled)
            }
            if let preview = approval.preview, !preview.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Request details").font(.headline)
                    Text(verbatim: preview).textSelection(.enabled)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
                .background(RoomTheme.surface, in: .rect(cornerRadius: 17))
            }
            if approval.sourceConsent == .unavailable {
                Label("Request unavailable", systemImage: "tray")
                    .font(.subheadline)
            } else if approval.isRoomPending && !approval.choices.isEmpty {
                approvalActions(approval)
                    .disabled(submission != nil)
            } else {
                Label(approval.roomStateTitle, systemImage: "info.circle")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("room-approval-resolved-state")
            }
            if !approval.isRoomPending {
                if let response = approval.responseTitle {
                    LabeledContent("Response", value: response)
                        .accessibilityIdentifier("room-approval-response")
                }
                if let execution = approval.executionTitle {
                    LabeledContent("Execution", value: execution)
                        .accessibilityIdentifier("room-approval-execution")
                }
                if let verification = approval.verificationTitle {
                    LabeledContent("Verification", value: verification)
                        .accessibilityIdentifier("room-approval-verification")
                }
            }
            if submission != nil { ProgressView("Recording decision") }
        }
        .padding(24)
        .frame(maxWidth: 560)
        .frame(maxWidth: .infinity)
    }

    @ViewBuilder
    private func approvalActions(_ approval: RoomApproval) -> some View {
        if approval.isCardAccessRequest {
            let durations: Set<String> = ["1d", "7d", "30d"]
            let timed = approval.choices.filter { durations.contains($0.id) }
            let directActions = dynamicType.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
            directActions {
                ForEach(approval.choices.filter { !durations.contains($0.id) }) { choice in
                    approvalButton(choice, for: approval)
                }
            }
            if !timed.isEmpty {
                Menu {
                    ForEach(timed) { choice in
                        Button(approval.displayTitle(for: choice)) { review(choice, for: approval) }
                            .accessibilityIdentifier("room-choice-\(choice.id)")
                    }
                } label: {
                    Label("Choose access duration", systemImage: "clock")
                        .frame(minHeight: 44)
                }
                .accessibilityIdentifier("room-approval-duration")
            }
        } else {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(approval.choices) { choice in approvalButton(choice, for: approval) }
            }
        }
    }

    private func approvalButton(_ choice: RoomApprovalChoice, for approval: RoomApproval) -> some View {
        Button(role: decisionRole(choice, for: approval)) {
            review(choice, for: approval)
        } label: {
            Text(approval.displayTitle(for: choice))
                .font(.headline)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .padding(.horizontal, 13)
        }
        .buttonStyle(.bordered)
        .accessibilityIdentifier("room-choice-\(choice.id)")
    }

    private func decisionRole(_ choice: RoomApprovalChoice, for approval: RoomApproval) -> ButtonRole? {
        approval.isCardAccessRequest && choice.id == "deny" ? .destructive : nil
    }

    private func review(_ choice: RoomApprovalChoice, for approval: RoomApproval) {
        guard let consent = store.approvalConsent(for: approval, choice: choice),
              consent.sessionID == openedSessionID else { markReviewChanged(); return }
        reviewChanged = false
        selected = consent
    }

    private func submit(_ consent: RoomApprovalConsent) {
        guard submission == nil else { return }
        guard consent.sessionID == openedSessionID, store.isCurrentApprovalConsent(consent) else { markReviewChanged(); return }
        selected = nil
        submission = consent
    }

    private func markReviewChanged() {
        selected = nil
        guard !reviewChanged else { return }
        reviewChanged = true
        AccessibilityNotification.Announcement(String(localized: "This request changed. Review the latest details before deciding.")).post()
    }
}

private extension RoomShareAudience {
    var title: LocalizedStringResource {
        switch self {
        case .friend: "One friend"
        case .email: "Verified email"
        case .publicLink: "Anyone with the link"
        }
    }

    var symbol: String {
        switch self {
        case .friend: "person"
        case .email: "envelope"
        case .publicLink: "link"
        }
    }

    var accessDescription: LocalizedStringResource {
        switch self {
        case .friend: "Only the selected friend can start a chat after signing in."
        case .email: "Only someone signed in with the matching verified email can start a chat."
        case .publicLink: "Guests can open the card without signing in. You approve each guest’s first message."
        }
    }
}

struct RoomAgentSharingView: View {
    let store: RoomStore
    let agent: RoomAgent

    @Environment(\.dismiss) private var dismiss
    @State private var sessionID: UUID
    @State private var sharingAccess: Bool

    init(store: RoomStore, agent: RoomAgent) {
        self.store = store
        self.agent = agent
        _sessionID = State(initialValue: store.accountSessionID)
        _sharingAccess = State(initialValue: store.canShareAgent(agent))
    }

    var body: some View {
        Group {
            if sessionID != store.accountSessionID {
                Color.clear
            } else if sharingAccess {
                RoomShareAgentView(store: store, agent: agent)
            } else {
                NavigationStack {
                    List {
                        if let current = store.agents.first(where: { $0.id == agent.id }) {
                            Section {
                                RoomIdentityRow(name: current.name, detail: "", kind: .agent,
                                                avatar: store.agentAvatar(current.id), store: store)
                            }
                            .listRowBackground(Color.clear)
                            let ownerURL = store.agentOwnerShareURL(current)
                            Section {
                                ShareLink(item: ownerURL.map { current.name + "\n" + $0.absoluteString } ?? current.name) {
                                    Label("Share Agent profile", systemImage: "square.and.arrow.up")
                                }
                                .accessibilityIdentifier("room-agent-share-identity")
                            } footer: {
                                if ownerURL != nil {
                                    Text("Share the Agent’s name and a link to its owner. The recipient can ask the owner for access.")
                                } else {
                                    Text("Share the Agent’s name. Its owner can invite someone to chat.")
                                }
                            }
                        }
                    }
                    .roomList()
                    .navigationTitle("Share Agent")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Done") { dismiss() }
                                .accessibilityIdentifier("room-agent-share-done")
                        }
                    }
                }
            }
        }
        .onChange(of: store.accountSessionID) { dismiss() }
    }
}

struct RoomShareAgentView: View {
    let store: RoomStore
    let agent: RoomAgent

    @Environment(\.dismiss) private var dismiss
    @State private var audience = RoomShareAudience.friend
    @State private var friendID: String?
    @State private var email = ""
    @State private var legacyName = ""
    @State private var legacyDescription = ""
    @State private var editedDescription: String?
    @State private var welcome = ""
    @State private var starters = ["", "", ""]
    @State private var entrance: RoomShareEffect?
    @State private var avatarEffect: RoomShareEffect?
    @State private var cue: RoomShareEffect?
    @State private var previewPlayback = 0
    @State private var retryEarlierShare = false
    @State private var shareDuration = ""
    @State private var requireApproval = false
    @State private var share: RoomShare?
    @State private var generating = false
    @State private var problem: String?

    private var selectedFriend: RoomFriend? {
        store.acceptedFriends.first { $0.id == friendID }
    }

    private var target: RoomShareTarget? {
        switch audience {
        case .friend: selectedFriend.map(RoomShareTarget.friend)
        case .email: store.supportsEmailSharing(agent) ? RoomShareTarget.normalizedEmail(email).map(RoomShareTarget.email) : nil
        case .publicLink: .publicLink
        }
    }

    private var pendingDraft: RoomAgentShareDraft? { target.flatMap { store.pendingShareDraft(agent, target: $0) } }
    private var canRetryEarlierShare: Bool { target.map { store.canRetryEarlierShare(agent, target: $0) } ?? false }
    private var retryingEarlierShare: Bool { canRetryEarlierShare && retryEarlierShare }
    private var needsLegacyDraft: Bool {
        retryingEarlierShare || (target.map { store.needsLegacyShareDraft(agent, target: $0) } ?? false)
    }
    private var trimmedName: String {
        (pendingDraft?.name ?? (needsLegacyDraft ? legacyName : agent.name)).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    private var canEditGuide: Bool {
        store.supportsShareOnboarding(agent) && pendingDraft == nil && !needsLegacyDraft
    }

    private var trimmedDescription: String {
        let current = canEditGuide ? editedDescription ?? agent.summary : agent.summary
        return (pendingDraft?.description ?? (needsLegacyDraft ? legacyDescription : current))
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var guide: RoomShareOnboarding? {
        if let pendingDraft { return pendingDraft.onboarding }
        guard canEditGuide else { return nil }
        return RoomShareOnboarding(welcome: welcome, starters: starters,
            motion: .init(entrance: entrance?.rawValue, avatar: avatarEffect?.rawValue, cue: cue?.rawValue))
    }

    private var guideIsValid: Bool {
        let prompts = guide?.starters ?? []
        return welcome.utf16.count <= 200 && starters.allSatisfy { $0.utf16.count <= 160 } &&
            Set(prompts).count == prompts.count
    }

    private var canCreate: Bool {
        !generating && !store.busy && store.canShareAgent(agent) && target != nil &&
            (1...80).contains(trimmedName.utf16.count) && trimmedDescription.utf16.count <= 400 &&
            (!canEditGuide || guideIsValid)
    }

    var body: some View {
        NavigationStack {
            Form {
                if let share {
                    receiptSection(share)
                } else {
                    audienceSection
                    recipientSection
                    detailsSection
                    if canEditGuide { advancedSection }
                    if canEditGuide || guide != nil { guidePreview }
                    if let pendingDraft {
                        Section {
                            LabeledContent("Link expires",
                                value: pendingDraft.duration.flatMap(RoomShareRenewalDuration.init(rawValue:))?.title ?? String(localized: "No deadline"))
                            if audience != .publicLink {
                                LabeledContent("First message",
                                    value: pendingDraft.requireApproval ? String(localized: "Requires approval") : String(localized: "Can start immediately"))
                            }
                        }
                        .listRowBackground(RoomTheme.surface)
                    }
                    if pendingDraft == nil && !retryingEarlierShare && audience != .publicLink && store.supportsShareApproval(agent) {
                        Section {
                            Toggle("Require approval for the first message", isOn: $requireApproval)
                                .listRowBackground(RoomTheme.surface)
                                .accessibilityIdentifier("room-agent-share-require-approval")
                        } footer: {
                            Text("Recipients can accept the invitation before you approve their first message.")
                        }
                        .disabled(generating)
                    }
                    if pendingDraft == nil && !retryingEarlierShare && store.supportsShareExpiration(agent) {
                        Section {
                            Picker("Link expires", selection: $shareDuration) {
                                Text("No deadline").tag("")
                                Text("1 day").tag("1d")
                                Text("7 days").tag("7d")
                                Text("30 days").tag("30d")
                            }
                            .listRowBackground(RoomTheme.surface)
                            .accessibilityIdentifier("room-agent-share-duration")
                        } footer: {
                            Text("After expiration, recipients can still read existing conversations.")
                        }
                        .disabled(generating)
                    }
                    if let problem {
                        Text(problem)
                            .foregroundStyle(.red)
                            .listRowBackground(RoomTheme.surface)
                    }
                    if generating {
                        ProgressView("Creating link")
                            .listRowBackground(RoomTheme.surface)
                    }
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .scrollContentBackground(.hidden)
            .background(RoomTheme.page.ignoresSafeArea())
            .navigationTitle("Share Agent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done", role: .cancel) { dismiss() }
                        .disabled(generating)
                        .accessibilityIdentifier("room-agent-share-done")
                }
                if share == nil {
                    ToolbarItem(placement: .confirmationAction) {
                        Button(action: createLink) {
                            Text(pendingDraft != nil || needsLegacyDraft ? "Retry link" : "Create link")
                        }
                        .disabled(!canCreate)
                        .accessibilityIdentifier("room-create-agent-share")
                    }
                }
            }
        }
        .interactiveDismissDisabled(generating)
    }

    private var audienceSection: some View {
        Section("Who can start a chat") {
            ForEach(RoomShareAudience.allCases, id: \.self) { option in
                Button {
                    audience = option
                    problem = nil
                } label: {
                    HStack(alignment: .top, spacing: 12) {
                        Image(systemName: option.symbol)
                            .foregroundStyle(RoomTheme.accent)
                            .frame(width: 24)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(option.title).font(.headline)
                            Text(option.accessDescription).font(.footnote).foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 0)
                        Image(systemName: audience == option ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(audience == option ? RoomTheme.accent : Color.secondary)
                            .accessibilityHidden(true)
                    }
                    .foregroundStyle(.primary)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(.rect)
                    .accessibilityElement(children: .combine)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(audience == option ? .isSelected : [])
                .accessibilityIdentifier("room-agent-share-audience-\(option.rawValue)")
            }
            .listRowBackground(RoomTheme.surface)
        }
        .disabled(generating)
    }

    @ViewBuilder private var recipientSection: some View {
        switch audience {
        case .friend:
            Section("Recipient") {
                if store.acceptedFriends.isEmpty {
                    let hint: LocalizedStringKey = store.supportsEmailSharing(agent)
                        ? "You can share with a verified email before you add friends." : "No accepted friends"
                    Text(hint)
                        .foregroundStyle(.secondary)
                        .listRowBackground(RoomTheme.surface)
                } else {
                    NavigationLink {
                        RoomShareFriendPicker(store: store, friendID: $friendID)
                    } label: {
                        if let selectedFriend {
                            RoomIdentityRow(name: selectedFriend.name, detail: selectedFriend.id, kind: .person, avatar: .init(personID: selectedFriend.id))
                        } else {
                            Label("Choose a friend", systemImage: "person.crop.circle")
                        }
                    }
                    .listRowBackground(RoomTheme.surface)
                    .accessibilityIdentifier("room-agent-share-choose-friend")
                }
            }
            .disabled(generating)
        case .email:
            Section("Recipient") {
                if store.supportsEmailSharing(agent) {
                    TextField("Recipient email address", text: $email)
                        .keyboardType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .listRowBackground(RoomTheme.surface)
                        .accessibilityIdentifier("room-agent-share-email")
                } else {
                    Text("Update the source Mac to share by email.")
                        .foregroundStyle(.secondary)
                        .listRowBackground(RoomTheme.surface)
                }
            }
            .disabled(generating)
        case .publicLink:
            EmptyView()
        }
    }

    private var detailsSection: some View {
        Section {
            if canRetryEarlierShare {
                Toggle("Retry an earlier link", isOn: $retryEarlierShare)
                    .listRowBackground(RoomTheme.surface)
            }
            if needsLegacyDraft {
                TextField("Original Agent name", text: $legacyName)
                    .accessibilityIdentifier("room-share-agent-name")
                    .listRowBackground(RoomTheme.surface)
                TextField("Original description", text: $legacyDescription, axis: .vertical)
                    .accessibilityIdentifier("room-share-agent-description")
                    .listRowBackground(RoomTheme.surface)
            } else {
                Text(trimmedName)
                    .accessibilityIdentifier("room-share-agent-name")
                    .listRowBackground(RoomTheme.surface)
                if canEditGuide {
                    TextField("What this Agent helps with", text: Binding(
                        get: { editedDescription ?? agent.summary }, set: { editedDescription = $0 }), axis: .vertical)
                        .accessibilityIdentifier("room-share-agent-description")
                        .listRowBackground(RoomTheme.surface)
                    TextField("Welcome message", text: $welcome, axis: .vertical)
                        .accessibilityIdentifier("room-share-agent-welcome")
                        .listRowBackground(RoomTheme.surface)
                    ForEach(starters.indices, id: \.self) { index in
                        TextField("Starter question \(index + 1)", text: $starters[index])
                            .accessibilityIdentifier("room-share-agent-starter-\(index)")
                            .listRowBackground(RoomTheme.surface)
                    }
                    if !guideIsValid || trimmedDescription.utf16.count > 400 {
                        Text("Use distinct questions. Limits: 400 for the description, 200 for the welcome, and 160 per question.")
                            .font(.footnote).foregroundStyle(.red)
                    }
                } else if !trimmedDescription.isEmpty {
                    Text(trimmedDescription)
                        .accessibilityIdentifier("room-share-agent-description")
                        .listRowBackground(RoomTheme.surface)
                }
            }
        } header: {
            Text(canEditGuide ? "Basic settings" : "Card details")
        } footer: {
            if needsLegacyDraft {
                Text("Enter the original card details to retry the unconfirmed link.")
            } else if pendingDraft != nil {
                Text("Retrying the previous link with its saved card details.")
            } else if canEditGuide {
                if audience == .publicLink {
                    Text("Anyone with the link can see the description, welcome message, and starter questions.")
                } else {
                    Text("Anyone with the link can see the description. Only invited recipients see the welcome message and starter questions.")
                }
            } else {
                Text("Anyone with the link can see the Agent name, description, and your display name.")
            }
        }
        .disabled(generating)
    }

    private var advancedSection: some View {
        Section {
            DisclosureGroup("Advanced animations") {
                effectPicker("Card entrance", selection: $entrance, effects: [.fade, .rise])
                    .accessibilityIdentifier("room-share-motion-entrance")
                effectPicker("Avatar motion", selection: $avatarEffect, effects: [.float, .pulse])
                    .accessibilityIdentifier("room-share-motion-avatar")
                effectPicker("Start button", selection: $cue, effects: [.glow])
                    .accessibilityIdentifier("room-share-motion-cue")
            }
            .accessibilityIdentifier("room-share-advanced")
            .listRowBackground(RoomTheme.surface)
        }
        .disabled(generating)
    }

    private func effectPicker(_ title: LocalizedStringKey, selection: Binding<RoomShareEffect?>,
                              effects: [RoomShareEffect]) -> some View {
        Picker(title, selection: selection) {
            Text("Off").tag(nil as RoomShareEffect?)
            ForEach(effects) { effect in
                Text(effect.label).tag(Optional(effect))
            }
        }
    }

    private var guidePreview: some View {
        Section {
            DisclosureGroup("Recipient preview") {
                VStack(alignment: .leading, spacing: 12) {
                    RoomAgentCardIdentityView(name: trimmedName, description: trimmedDescription,
                                              profile: nil, size: 52, avatar: store.agentAvatar(agent.id),
                                              store: store, shareAvatarEffect: guide?.motion?.avatar)
                        .frame(maxWidth: .infinity)
                    if let guide { RoomShareGuideContent(guide: guide) }
                    Label("Open conversation", systemImage: "bubble.left")
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .foregroundStyle(RoomTheme.accent)
                        .modifier(RoomShareMotionEffect(value: guide?.motion?.cue))
                }
                .modifier(RoomShareMotionEffect(value: guide?.motion?.entrance))
                .id(previewPlayback)
                if guide?.motion != nil {
                    Button("Replay animations") { previewPlayback += 1 }
                        .accessibilityIdentifier("room-share-replay")
                }
            }
            .accessibilityIdentifier("room-share-preview")
            .listRowBackground(RoomTheme.surface)
        }
    }

    private func receiptSection(_ share: RoomShare) -> some View {
        Section {
            RoomShareAccessRow(share: share, friends: store.friends)
                .accessibilityIdentifier("room-agent-share-receipt-\(share.audience ?? "")")
                .listRowBackground(RoomTheme.surface)
            if !share.isExpired {
                RoomLinkShareActions(url: share.url, name: share.name ?? trimmedName,
                                     shareIdentifier: "room-agent-share-link")
                    .id(share.id)
            }
        } header: {
            Text("Link created")
        } footer: {
            if let audience = share.resolvedAudience {
                Text(audience.accessDescription)
            }
        }
    }

    private func createLink() {
        guard canCreate, let target else { return }
        let displayName = trimmedName
        let displayDescription = trimmedDescription
        let retryEarlier = retryingEarlierShare
        let duration = pendingDraft == nil && !retryEarlier ? (shareDuration.isEmpty ? nil : shareDuration) : pendingDraft?.duration
        let approval = pendingDraft?.requireApproval ?? (!retryEarlier && audience != .publicLink && requireApproval)
        let onboarding = guide
        generating = true
        problem = nil
        Task {
            share = await store.shareAgent(agent, target: target, name: displayName, description: displayDescription,
                shareDuration: duration, requireApproval: approval, onboarding: onboarding, retryEarlierShare: retryEarlier) {
                problem = $0
            }
            generating = false
        }
    }
}

private struct RoomShareFriendPicker: View {
    let store: RoomStore
    @Binding var friendID: String?

    @Environment(\.dismiss) private var dismiss
    @State private var search = ""

    private var results: [RoomFriend] {
        guard !search.isEmpty else { return store.acceptedFriends }
        return store.acceptedFriends.filter { $0.name.localizedStandardContains(search) || $0.id.localizedStandardContains(search) }
    }

    var body: some View {
        List {
            if results.isEmpty {
                if search.isEmpty {
                    Text("No accepted friends")
                        .foregroundStyle(.secondary)
                } else {
                    ContentUnavailableView.search(text: search)
                        .listRowBackground(Color.clear)
                }
            }
            ForEach(results) { friend in
                Button {
                    friendID = friend.id
                    dismiss()
                } label: {
                    HStack {
                        RoomIdentityRow(name: friend.name, detail: friend.id, kind: .person, avatar: .init(personID: friend.id))
                        if friendID == friend.id {
                            Image(systemName: "checkmark")
                                .foregroundStyle(RoomTheme.accent)
                                .accessibilityHidden(true)
                        }
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(friendID == friend.id ? .isSelected : [])
                .accessibilityIdentifier("room-agent-share-friend-\(friend.id)")
                .listRowBackground(RoomTheme.surface)
            }
        }
        .roomList()
        .navigationTitle("Choose a friend")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $search, prompt: "Search friends")
    }
}

private struct RoomShareAccessRow: View {
    let share: RoomShare
    let friends: [RoomFriend]

    private var recipient: String? {
        if let label = share.management?.recipientName ?? share.management?.recipientHint { return label }
        guard let recipient = share.recipient else { return nil }
        switch share.resolvedAudience {
        case .friend:
            guard let friend = friends.first(where: { $0.id == recipient }) else { return recipient }
            return "\(friend.name) · \(recipient)"
        case .email:
            return recipient
        case .publicLink, nil:
            return nil
        }
    }

    private var shareStatus: LocalizedStringKey? {
        switch share.management?.status {
        case "awaiting_recipient": "Invitation unclaimed"
        case "accepted": "Invitation claimed"
        case "awaiting_approval": "Awaiting first message approval"
        case "authorized": "Conversation access granted"
        case "denied": "Conversation access refused"
        case "declined": "Invitation declined"
        case "access_expired": "Conversation access expired"
        case "link_expired": "Sharing link expired"
        case "revoked": "Sharing link revoked"
        case "public_link": "Link ready to share"
        case "relationship_ended": "Friendship ended"
        case "recipient_unavailable": "Recipient no longer has access"
        default: nil
        }
    }

    var body: some View {
        let audience = share.resolvedAudience
        Label {
            VStack(alignment: .leading, spacing: 4) {
                if let name = share.name, !name.isEmpty {
                    Text(name).font(.headline)
                }
                Text(audience?.title ?? "Share audience unavailable")
                    .font(share.name == nil ? .headline : .subheadline)
                if let recipient {
                    Text(recipient)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                } else if audience == nil {
                    Text("Check access on the source Mac.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                if share.requiresApproval == true {
                    Text("First message requires owner approval")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                if let shareStatus {
                    Text(shareStatus)
                        .font(.footnote.weight(.medium))
                        .accessibilityIdentifier("room-agent-share-management-status")
                }
                if let acceptedAt = share.management?.acceptedAt {
                    Text("Claimed \(acceptedAt.formatted(date: .abbreviated, time: .shortened))")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                if let authorizedUntil = share.management?.authorizedUntil {
                    Text("Chat access until \(authorizedUntil.formatted(date: .abbreviated, time: .shortened))")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                if let count = share.management?.pendingRequests {
                    Text("Visitor requests waiting: \(count)")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                if let expiresAt = share.expiresAt {
                    let date = expiresAt.formatted(date: .abbreviated, time: .shortened)
                    Text(share.isExpired ? String(localized: "Link expired on \(date)") : String(localized: "Link expires on \(date)"))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("room-agent-share-expiration")
                }
            }
        } icon: {
            Image(systemName: audience?.symbol ?? "questionmark.circle")
                .foregroundStyle(RoomTheme.accent)
                .accessibilityHidden(true)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct RoomManageSharesView: View {
    let store: RoomStore
    let agent: RoomAgent

    private enum Review {
        case revoke(RoomShare)
        case renew(RoomShare)

        var title: LocalizedStringKey {
            switch self {
            case .revoke: "Revoke this share?"
            case .renew: "Extend this link?"
            }
        }
    }

    @Environment(\.dismiss) private var dismiss
    @State private var shares: [RoomShare]?
    @State private var sharesVerified = false
    @State private var review: Review?
    @State private var changing = false
    @State private var loading = false
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            List {
                if let problem {
                    Text(problem)
                        .foregroundStyle(.red)
                        .listRowBackground(RoomTheme.surface)
                    if shares == nil {
                        Button("Try again") { Task { await reload() } }
                            .listRowBackground(RoomTheme.surface)
                    }
                }
                if let shares {
                    if shares.isEmpty {
                        RoomEmptyView(title: "No active shares", symbol: "link", detail: "Links you create for this Agent appear here.")
                            .listRowBackground(Color.clear)
                    } else {
                        ForEach(shares) { share in
                            VStack(alignment: .leading, spacing: 8) {
                                RoomShareAccessRow(share: share, friends: store.friends)
                                    .accessibilityIdentifier("room-agent-share-active-\(share.resolvedAudience?.rawValue ?? "unknown")-\(share.id)")
                                if sharesVerified, share.resolvedAudience != nil && !share.isExpired {
                                    RoomLinkShareActions(url: share.url, name: share.name ?? agent.name)
                                        .id(share.id)
                                }
                                if store.hasPendingShareRenewal(share, agent: agent) {
                                    Button { renew(share) } label: {
                                        Label("Retry link extension", systemImage: "arrow.clockwise").frame(minHeight: 44)
                                    }
                                    .disabled(changing || loading)
                                    .accessibilityIdentifier("room-retry-share-renew-\(share.id)")
                                } else if sharesVerified, share.renewable == true, share.expiresAt != nil {
                                    Button { review = .renew(share) } label: {
                                        Label("Extend link", systemImage: "calendar.badge.plus").frame(minHeight: 44)
                                    }
                                    .disabled(changing || loading)
                                    .accessibilityIdentifier("room-renew-share-\(share.id)")
                                }
                                if sharesVerified {
                                    Button("Revoke", role: .destructive) { review = .revoke(share) }
                                        .disabled(changing || loading)
                                        .accessibilityIdentifier("room-revoke-share-\(share.id)")
                                }
                            }
                            .buttonStyle(.borderless)
                            .listRowBackground(RoomTheme.surface)
                        }
                    }
                } else if problem == nil {
                    RoomLoadingView(title: "Loading shares")
                        .listRowBackground(Color.clear)
                }
            }
            .roomList()
            .navigationTitle("Sharing")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done", role: .cancel) { dismiss() }
                        .disabled(changing)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await reload() }
                    } label: {
                        Label("Refresh shares", systemImage: "arrow.clockwise")
                    }
                    .disabled(loading || changing)
                    .accessibilityIdentifier("room-refresh-agent-shares")
                }
            }
            .task {
                await reload()
                while store.ownedShareStatusesRevision != nil && !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(30)) } catch { return }
                    await reload()
                }
            }
            .refreshable { await reload() }
            .onChange(of: store.ownedShareStatusesRevision) { _, _ in
                Task { await reload() }
            }
            .onChange(of: store.accountSessionID) { _, _ in
                shares = nil
                sharesVerified = false
                review = nil
                dismiss()
            }
            .confirmationDialog(review?.title ?? "Sharing", isPresented: Binding(
                get: { review != nil },
                set: { if !$0 { review = nil } }
            ), titleVisibility: .visible, presenting: review) { selection in
                switch selection {
                case .revoke(let share):
                    Button("Revoke", role: .destructive) { revoke(share) }
                        .accessibilityIdentifier("room-confirm-share-revoke")
                case .renew(let share):
                    if let expiresAt = share.expiresAt {
                        ForEach(RoomShareRenewalDuration.allCases, id: \.rawValue) { duration in
                            let end = expiresAt.addingTimeInterval(Double(duration.days) * 86_400)
                            let date = end.formatted(date: .abbreviated, time: .shortened)
                            Button("\(duration.title) · \(date)") { renew(share, duration: duration) }
                                .accessibilityIdentifier("room-confirm-share-renew-\(duration.rawValue)")
                        }
                    }
                }
                Button("Cancel", role: .cancel) {}
            } message: { selection in
                switch selection {
                case .revoke:
                    Text("The link stops granting access to this Agent.")
                case .renew:
                    Text("The extension starts at the current deadline. Conversation grants follow their own deadlines.")
                }
            }
        }
        .interactiveDismissDisabled(changing)
    }

    private func reload() async {
        guard !loading, !changing, !Task.isCancelled else { return }
        let session = store.accountSessionID
        loading = true
        defer { loading = false }
        problem = nil
        let current = await store.listShares(agent, reportError: { error in
            if store.accountSessionID == session && !Task.isCancelled { problem = error }
        })
        guard store.accountSessionID == session, !Task.isCancelled else { return }
        sharesVerified = current != nil
        if let current {
            shares = current
        } else {
            let pending = shares?.filter { store.hasPendingShareRenewal($0, agent: agent) } ?? []
            shares = pending.isEmpty ? nil : pending
            review = nil
        }
    }

    private func revoke(_ share: RoomShare) {
        guard !loading, !changing else { return }
        changing = true
        problem = nil
        Task {
            if await store.revokeShare(share, agent: agent, reportError: { problem = $0 }) {
                shares?.removeAll { $0.id == share.id }
            }
            changing = false
        }
    }

    private func renew(_ share: RoomShare, duration: RoomShareRenewalDuration? = nil) {
        guard !loading, !changing else { return }
        let session = store.accountSessionID
        changing = true
        problem = nil
        Task {
            let updated = await store.renewShare(share, agent: agent, duration: duration, reportError: { error in
                if store.accountSessionID == session { problem = error }
            })
            changing = false
            guard store.accountSessionID == session else { return }
            let renewalFailure = updated ? nil : problem
            await reload()
            if problem == nil { problem = renewalFailure }
        }
    }
}

struct RoomInfoRow: View {
    let label: LocalizedStringKey
    let value: String

    var body: some View {
        LabeledContent {
            Text(value)
                .multilineTextAlignment(.trailing)
                .foregroundStyle(.secondary)
        } label: {
            Text(label)
        }
        .padding(14)
    }
}
