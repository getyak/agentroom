import Foundation

@main
struct RoomLiveActivityModelsTest {
    static func main() throws {
        let freshPresentations = AgentRunPhase.allCases.map { AgentRunActivityPresentation(phase: $0, isStale: false) }
        precondition(Set(freshPresentations.map(\.symbol)).count == AgentRunPhase.allCases.count)
        for phase in AgentRunPhase.allCases {
            let fresh = AgentRunActivityPresentation(phase: phase, isStale: false)
            precondition(String(localized: fresh.title) == String(localized: phase.title))

            let stale = AgentRunActivityPresentation(phase: phase, isStale: true)
            precondition(String(localized: stale.title) == String(localized: "Waiting for a status update"))
            precondition(!freshPresentations.contains { $0.symbol == stale.symbol })
        }

        let decoder = JSONDecoder()
        let oldFriends = try decoder.decode(FriendState.self, from: Data(#"{}"#.utf8))
        let newFriends = try decoder.decode(FriendState.self, from: Data(#"{"liveActivityRegistration":true}"#.utf8))
        precondition(oldFriends.liveActivityRegistration == nil && newFriends.liveActivityRegistration == true)
        let oldSource = try decoder.decode(SourceState.self, from: Data(
            #"{"sourceId":"mac","sourceName":"Mac","agents":[],"threads":[],"approvals":[]}"#.utf8))
        let newSource = try decoder.decode(SourceState.self, from: Data(
            #"{"sourceId":"mac","sourceName":"Mac","agents":[],"threads":[],"approvals":[],"liveActivityBinding":true}"#.utf8))
        precondition(oldSource.liveActivityBinding == nil && newSource.liveActivityBinding == true)
        precondition(RoomActivityPushEnvironment.forBuild(nil) == nil)
        precondition(RoomActivityPushEnvironment.forBuild("sandbox") == nil)
        precondition(RoomActivityPushEnvironment.forBuild("development") == .sandbox)
        precondition(RoomActivityPushEnvironment.forBuild("production") == .production)

        let legacyRoute = #"""
            {"id":"4C883AF6-54BB-4EC6-8284-C0C929481724","accountOrigin":"https://friends.example","accountCode":"owner",
             "sourceOrigin":"https://mac.example","sourceID":"mac","threadID":"thread","runID":"run"}
            """#
        var route = try decoder.decode(RoomAgentRunActivityRoute.self, from: Data(legacyRoute.utf8))
        precondition(route.push == nil)
        let profile = RoomAccount(name: "Owner", code: route.accountCode)
        let account = AccountCredentials(origin: route.accountOrigin, token: "old-credential", profile: profile)
        let signedInAgain = AccountCredentials(origin: route.accountOrigin, token: "new-credential", profile: profile)
        let device = SourceCredentials(url: route.sourceOrigin, sourceId: route.sourceID, sourceName: "Mac",
            deviceToken: "paired-credential", accountCode: route.accountCode, accountOrigin: route.accountOrigin)
        let pairedAgain = SourceCredentials(url: device.url, sourceId: device.sourceId, sourceName: device.sourceName,
            deviceToken: "new-paired-credential", accountCode: device.accountCode, accountOrigin: device.accountOrigin)
        var push = RoomAgentRunPushRegistration(id: UUID().uuidString.lowercased(), environment: .production,
            accountFingerprint: RoomAgentRunPushRegistration.fingerprint(account.token),
            deviceFingerprint: RoomAgentRunPushRegistration.fingerprint(device.deviceToken))
        precondition(push.matches(account, source: device))
        precondition(!push.matches(signedInAgain, source: device))
        precondition(!push.matches(account, source: pairedAgain))
        let stop = RoomAgentRunPushStop(id: push.id, accountOrigin: route.accountOrigin, accountCode: route.accountCode,
            accountFingerprint: push.accountFingerprint, expiresAt: Date.distantFuture)
        precondition(stop.matches(account) && !stop.matches(signedInAgain))

        let initial = Data(repeating: 1, count: 32)
        let rotated = Data(repeating: 2, count: 32)
        precondition(push.stage(initial) && push.tokenVersion == 1)
        precondition(!push.stage(initial) && push.tokenVersion == 1)
        precondition(push.acknowledge(version: 1) && push.acknowledgedVersion == 1)
        precondition(push.stage(rotated) && push.tokenVersion == 2 && push.acknowledgedVersion == 1)
        precondition(!push.acknowledge(version: 1) && !push.acknowledge(version: 3))
        route.push = push
        let encoded = try JSONEncoder().encode(route)
        let payload = String(decoding: encoded, as: UTF8.self)
        for secret in [account.token, device.deviceToken, RoomAgentRunPushRegistration.hexadecimal(rotated)] {
            precondition(!payload.contains(secret))
        }
        let restored = try decoder.decode(RoomAgentRunActivityRoute.self, from: encoded)
        precondition(restored == route)
        precondition(push.acknowledge(version: 2) && push.acknowledgedVersion == 2)

        var preparation = stop
        preparation.preparedRouteID = route.id
        let journal = try decoder.decode([RoomAgentRunPushStop].self, from: JSONEncoder().encode([preparation]))
        precondition(journal == [preparation])
        let now = Date()
        precondition(!preparation.canStop(for: account, now: now))
        let beforeRouteSave = RoomAgentRunPushStop.recover(journal, saved: nil, activityRouteID: nil, now: now)
        precondition(beforeRouteSave.route == nil && beforeRouteSave.stops == [stop])
        precondition(beforeRouteSave.stops[0].canStop(for: account, now: now))
        let beforeActivityRequest = RoomAgentRunPushStop.recover(journal, saved: route, activityRouteID: nil, now: now)
        precondition(beforeActivityRequest.route == nil && beforeActivityRequest.stops == [stop])
        let afterActivityRequest = RoomAgentRunPushStop.recover(journal, saved: route, activityRouteID: route.id, now: now)
        precondition(afterActivityRequest.route == route && afterActivityRequest.stops.isEmpty)

        let explicitStop = try decoder.decode(RoomAgentRunPushStop.self, from: JSONEncoder().encode(stop))
        let afterStop = RoomAgentRunPushStop.recover([explicitStop], saved: route, activityRouteID: route.id, now: now)
        precondition(afterStop.route == nil && afterStop.stops == [stop])
        var anotherPreparation = preparation
        anotherPreparation.preparedRouteID = UUID()
        let wrongActivity = RoomAgentRunPushStop.recover([anotherPreparation], saved: route, activityRouteID: route.id, now: now)
        precondition(wrongActivity.route == nil && wrongActivity.stops == [stop])

        let anotherSession = RoomAgentRunPushStop(id: stop.id, accountOrigin: stop.accountOrigin,
            accountCode: stop.accountCode, accountFingerprint: RoomAgentRunPushRegistration.fingerprint(signedInAgain.token),
            expiresAt: stop.expiresAt, preparedRouteID: route.id)
        let underDifferentSession = RoomAgentRunPushStop.recover([anotherSession], saved: route, activityRouteID: route.id, now: now)
        precondition(underDifferentSession.route == route && underDifferentSession.stops.count == 1)
        precondition(underDifferentSession.stops[0].canStop(for: signedInAgain, now: now) &&
            !underDifferentSession.stops[0].canStop(for: account, now: now))
    }
}
