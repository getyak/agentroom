import AVFoundation
import Observation
import Speech
import SwiftUI
import UIKit

struct RoomChatDictationButton: View {
    let isEnabled: Bool
    let onTranscript: @MainActor (String) -> Void
    let onFailure: @MainActor (String) -> Void

    @Environment(\.scenePhase) private var scenePhase
    @State private var dictation = RoomChatDictation()

    var body: some View {
        Button(action: toggle) {
            Group {
                switch dictation.phase {
                case .idle:
                    Image(systemName: "mic.fill")
                case .authorizing, .finishing:
                    ProgressView().tint(RoomTheme.onAccent)
                case .recording:
                    Image(systemName: "stop.fill")
                }
            }
            .font(.body.weight(.semibold))
            .frame(width: 44, height: 44)
            .foregroundStyle(dictation.phase == .recording ? .white : RoomTheme.onAccent)
            .background(dictation.phase == .recording ? Color.red : RoomTheme.actionFill, in: .circle)
            .opacity(isEnabled ? 1 : 0.38)
        }
        .buttonStyle(.plain)
        .disabled(!isEnabled || scenePhase != .active || dictation.phase == .finishing)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityIdentifier("room-chat-dictation")
        .contextMenu {
            if dictation.phase == .idle {
                Button("Dictate in English") { start(locale: Locale(identifier: "en-US")) }
                Button("Dictate in Mandarin") { start(locale: Locale(identifier: "zh-CN")) }
            }
        }
        .onChange(of: isEnabled) { _, enabled in
            if !enabled { dictation.cancel() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background {
                dictation.cancel()
            } else if phase == .inactive {
                dictation.interrupt()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification).receive(on: RunLoop.main)) { notice in
            guard let value = notice.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: value) == .began else { return }
            dictation.interrupt()
        }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.mediaServicesWereResetNotification).receive(on: RunLoop.main)) { _ in
            dictation.interrupt()
        }
        .onReceive(NotificationCenter.default.publisher(for: .AVAudioEngineConfigurationChange).receive(on: RunLoop.main)) { notice in
            if let engine = notice.object as? AVAudioEngine { dictation.handleConfigurationChange(engine) }
        }
        .onDisappear { dictation.cancel() }
    }

    private var accessibilityLabel: LocalizedStringKey {
        switch dictation.phase {
        case .idle: "Start dictation"
        case .authorizing: "Cancel dictation"
        case .recording: "Stop dictation"
        case .finishing: "Finishing dictation"
        }
    }

    private func toggle() {
        switch dictation.phase {
        case .idle: start(locale: Self.preferredLocale)
        case .authorizing: dictation.cancel()
        case .recording: dictation.stop()
        case .finishing: break
        }
    }

    private func start(locale: Locale) {
        guard isEnabled, scenePhase == .active else { return }
        dictation.start(locale: locale, onTranscript: onTranscript, onFailure: onFailure)
    }

    private static var preferredLocale: Locale {
        let keyboard = UIApplication.shared.connectedScenes.lazy
            .compactMap { $0 as? UIWindowScene }
            .filter { $0.activationState == .foregroundActive }
            .compactMap { $0.keyWindow?.dictationInputLanguage }
            .first
        if let keyboard, let code = Locale.Language(identifier: keyboard).languageCode?.identifier,
           (2...3).contains(code.count) {
            return Locale(identifier: keyboard)
        }
        return Locale.preferredLanguages.first.map { Locale(identifier: $0) } ?? .autoupdatingCurrent
    }
}

private extension UIView {
    var dictationInputLanguage: String? {
        if isFirstResponder { return textInputMode?.primaryLanguage }
        return subviews.lazy.compactMap { $0.dictationInputLanguage }.first
    }
}

@MainActor
@Observable
private final class RoomChatDictation {
    enum Phase {
        case idle, authorizing, recording, finishing
    }

    private enum Failure {
        case microphonePermission, speechPermission, unsupported, unavailable
        case noInput, interrupted, noSpeech, recognition

        var message: String {
            switch self {
            case .microphonePermission: String(localized: "Allow microphone access in Settings to dictate messages.")
            case .speechPermission: String(localized: "Allow speech recognition in Settings to dictate messages.")
            case .unsupported: String(localized: "On-device dictation is unavailable for this language.")
            case .unavailable: String(localized: "On-device dictation is temporarily unavailable.")
            case .noInput: String(localized: "Couldn’t start the microphone.")
            case .interrupted: String(localized: "Dictation was interrupted.")
            case .noSpeech: String(localized: "No speech was recognized.")
            case .recognition: String(localized: "Couldn’t recognize speech on this device.")
            }
        }
    }

    private struct AudioConfiguration {
        let category: AVAudioSession.Category
        let mode: AVAudioSession.Mode
        let policy: AVAudioSession.RouteSharingPolicy
        let options: AVAudioSession.CategoryOptions
    }

    private static weak var activeCapture: RoomChatDictation?
    private(set) var phase: Phase = .idle
    @ObservationIgnored private var sessionID: UUID?
    @ObservationIgnored private var onTranscript: (@MainActor (String) -> Void)?
    @ObservationIgnored private var onFailure: (@MainActor (String) -> Void)?
    @ObservationIgnored private var latestTranscript = ""
    @ObservationIgnored private var authorization: Task<Void, Never>?
    @ObservationIgnored private var finishDeadline: Task<Void, Never>?
    @ObservationIgnored private var recognizer: SFSpeechRecognizer?
    @ObservationIgnored private var recognition: SFSpeechRecognitionTask?
    @ObservationIgnored private var input: RoomDictationAudioInput?
    @ObservationIgnored private var engine: AVAudioEngine?
    @ObservationIgnored private var previousAudioConfiguration: AudioConfiguration?
    @ObservationIgnored private var activatedAudioSession = false

    isolated deinit { releaseResources() }

    func start(locale: Locale, onTranscript: @escaping @MainActor (String) -> Void, onFailure: @escaping @MainActor (String) -> Void) {
        guard phase == .idle else { return }
        let id = UUID()
        sessionID = id
        self.onTranscript = onTranscript
        self.onFailure = onFailure
        phase = .authorizing
        authorization = Task { [weak self] in
            let microphoneAllowed = await AVAudioApplication.requestRecordPermission()
            guard !Task.isCancelled, self?.sessionID == id else { return }
            guard microphoneAllowed else {
                self?.complete(id, failure: .microphonePermission)
                return
            }
            let speechStatus = await withCheckedContinuation { continuation in
                SFSpeechRecognizer.requestAuthorization { @Sendable status in
                    continuation.resume(returning: status)
                }
            }
            guard !Task.isCancelled, self?.sessionID == id else { return }
            guard speechStatus == .authorized else {
                self?.complete(id, failure: .speechPermission)
                return
            }
            self?.beginCapture(id, locale: locale)
        }
    }

    func stop() {
        guard phase == .recording, let sessionID else { return }
        phase = .finishing
        stopMicrophone()
        recognition?.finish()
        finishDeadline = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            self?.complete(sessionID, failure: .noSpeech)
        }
    }

    func interrupt() {
        guard phase == .recording, let sessionID else { return }
        complete(sessionID, failure: .interrupted)
    }

    func handleConfigurationChange(_ engine: AVAudioEngine) {
        if engine === self.engine, !engine.isRunning { interrupt() }
    }

    func cancel() {
        sessionID = nil
        releaseResources()
        latestTranscript = ""
        onTranscript = nil
        onFailure = nil
        phase = .idle
    }

    private func releaseResources() {
        authorization?.cancel()
        authorization = nil
        finishDeadline?.cancel()
        finishDeadline = nil
        stopMicrophone()
        recognition?.cancel()
        recognition = nil
        recognizer = nil
        if Self.activeCapture === self { Self.activeCapture = nil }
    }

    private func beginCapture(_ id: UUID, locale: Locale) {
        guard Self.activeCapture == nil else {
            complete(id, failure: .unavailable)
            return
        }
        Self.activeCapture = self
        let language = locale.language.languageCode
        let fallback: String?
        switch language?.identifier {
        case "en": fallback = "en-US"
        case "zh": fallback = locale.language.script?.identifier == "Hant" ? "zh-TW" : "zh-CN"
        default: fallback = nil
        }
        let requested = locale.identifier(.bcp47)
        let candidates = [requested, fallback == requested ? nil : fallback].compactMap { $0 }
            .compactMap { SFSpeechRecognizer(locale: Locale(identifier: $0)) }
            .filter { $0.supportsOnDeviceRecognition && $0.locale.language.languageCode == language }
        guard let recognizer = candidates.first(where: \.isAvailable) else {
            complete(id, failure: candidates.isEmpty ? .unsupported : .unavailable)
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        request.taskHint = .dictation
        let input = RoomDictationAudioInput(request: request)
        do {
            try configureAudioSession()
            let engine = AVAudioEngine()
            let node = engine.inputNode
            let format = node.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else {
                complete(id, failure: .noInput)
                return
            }
            let bufferSize = AVAudioFrameCount(format.sampleRate / 5)
            if #available(iOS 27, *) {
                try node.installAudioTap(onBus: 0, bufferSize: bufferSize, format: nil) { buffer, _ in
                    input.append(AVAudioPCMBuffer(copying: buffer))
                }
            } else {
                node.installTap(onBus: 0, bufferSize: bufferSize, format: nil) { @Sendable buffer, _ in
                    input.append(buffer)
                }
            }
            self.recognizer = recognizer
            self.input = input
            self.engine = engine
            recognition = recognizer.recognitionTask(with: request) { @Sendable [weak self] result, error in
                let transcript = result?.bestTranscription.formattedString
                let isFinal = result?.isFinal ?? false
                let failed = error != nil
                DispatchQueue.main.async { self?.receive(id, transcript: transcript, isFinal: isFinal, failed: failed) }
            }
            try engine.start()
            phase = .recording
        } catch {
            complete(id, failure: .noInput)
        }
    }

    private func configureAudioSession() throws {
        let audio = AVAudioSession.sharedInstance()
        let previous = AudioConfiguration(category: audio.category, mode: audio.mode, policy: audio.routeSharingPolicy, options: audio.categoryOptions)
        try audio.setCategory(.record, mode: .measurement)
        previousAudioConfiguration = previous
        try audio.setActive(true)
        activatedAudioSession = true
    }

    private func stopMicrophone() {
        if let engine {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
            self.engine = nil
        }
        input?.finish()
        input = nil
        if let previousAudioConfiguration {
            let audio = AVAudioSession.sharedInstance()
            if activatedAudioSession { try? audio.setActive(false, options: .notifyOthersOnDeactivation) }
            try? audio.setCategory(previousAudioConfiguration.category, mode: previousAudioConfiguration.mode,
                                   policy: previousAudioConfiguration.policy, options: previousAudioConfiguration.options)
            self.previousAudioConfiguration = nil
            activatedAudioSession = false
        }
    }

    private func receive(_ id: UUID, transcript: String?, isFinal: Bool, failed: Bool) {
        guard id == sessionID else { return }
        if let transcript = transcript?.trimmingCharacters(in: .whitespacesAndNewlines), !transcript.isEmpty {
            latestTranscript = transcript
        }
        if isFinal || failed {
            complete(id, failure: isFinal ? .noSpeech : .recognition)
        }
    }

    private func complete(_ id: UUID, failure: Failure) {
        guard id == sessionID else { return }
        let transcript = latestTranscript
        let onTranscript = onTranscript
        let onFailure = onFailure
        cancel()
        if transcript.isEmpty {
            onFailure?(failure.message)
        } else {
            onTranscript?(transcript)
        }
    }
}

// The tap runs on an audio thread. Stop accepting buffers before telling Speech that audio has ended.
private final class RoomDictationAudioInput: @unchecked Sendable {
    private let request: SFSpeechAudioBufferRecognitionRequest
    private let lock = NSLock()
    private var acceptingAudio = true

    init(request: SFSpeechAudioBufferRecognitionRequest) { self.request = request }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.withLock {
            if acceptingAudio { request.append(buffer) }
        }
    }

    func finish() {
        lock.withLock {
            acceptingAudio = false
            request.endAudio()
        }
    }
}
