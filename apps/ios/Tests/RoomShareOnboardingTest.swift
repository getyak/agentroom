import Foundation

@main enum RoomShareOnboardingTest {
    static func main() throws {
        let motion = RoomShareOnboarding.Motion(entrance: "rise", avatar: nil, cue: "glow")
        let configured = RoomShareOnboarding(welcome: "\u{FEFF}Welcome\u{2000}",
                                             starters: ["\u{2029}First question?\u{FEFF}", ""], motion: motion)
        guard let configured else { preconditionFailure("The configured guide must be present") }
        precondition(configured.welcome == "Welcome")
        precondition(configured.starters == ["First question?"])

        let body = try JSONSerialization.data(withJSONObject: configured.fields)
        let echoed = try JSONDecoder().decode(RoomShareOnboarding.self, from: body)
        precondition(echoed == configured)
        precondition(RoomShareOnboarding(welcome: "\u{FEFF}", starters: [], motion: .init(entrance: nil, avatar: nil, cue: nil)) == nil)

        let old = try JSONDecoder().decode(RoomAgentShareDraft.self,
            from: Data(#"{"name":"Agent","description":"Existing","requireApproval":false}"#.utf8))
        precondition(old.onboarding == nil)
        let draft = RoomAgentShareDraft(name: old.name, description: old.description, duration: nil,
                                        requireApproval: old.requireApproval, onboarding: configured)
        let saved = try JSONDecoder().decode(RoomAgentShareDraft.self, from: JSONEncoder().encode(draft))
        precondition(saved.onboarding == configured)
        print("Agent share onboarding: normalization, wire echo and persisted receipt passed")
    }
}
