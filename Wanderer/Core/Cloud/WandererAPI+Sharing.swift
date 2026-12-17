import Foundation

extension WandererAPI {
    func members(tripID: UUID) async throws -> [TripMemberProfile] {
        try await send("GET", "/v1/trips/\(tripID.uuidString)/members")
    }

    func updateTravelers(tripID: UUID, names: [String], previous: [String]) async throws -> TripRecord {
        try await send("PATCH", "/v1/trips/\(tripID.uuidString)", body: [
            "travelers": .array(names.map(JSONValue.string)),
            "expected_travelers": .array(previous.map(JSONValue.string))
        ])
    }

    func transferEntries(tripID: UUID, member: UUID?, traveler: String?, destination: UUID?, replacement: String?) async throws {
        struct Result: Decodable { let deleted: Bool }
        let _: Result = try await send("POST", "/v1/trips/\(tripID.uuidString)/attribution", body: [
            "member": .optional(member), "traveler": .optional(traveler), "destination": .optional(destination),
            "replacement": .optional(replacement)
        ])
    }

    func removeMember(tripID: UUID, userID: UUID) async throws {
        try await sendEmpty("DELETE", "/v1/trips/\(tripID.uuidString)/members/\(userID.uuidString)")
    }

    /// Replaces the trip's share token, which turns the old public link off.
    func resetShareLink(tripID: UUID) async throws -> String {
        struct Payload: Decodable { let share_token: String }
        let payload: Payload = try await send("POST", "/v1/trips/\(tripID.uuidString)/share-link")
        return payload.share_token
    }

    /// Accepts pending invites sent to the signed-in person's email.
    func claimInvites() async throws -> [UUID] {
        struct Payload: Decodable { let claimed: [UUID] }
        let payload: Payload = try await send("POST", "/v1/invites/claim")
        return payload.claimed
    }

    /// The public, read-only page for a share token.
    func sharePageURL(token: String) -> URL {
        baseURL.appendingPathComponent("s").appendingPathComponent(token.lowercased())
    }

    func invites(tripID: UUID) async throws -> [TripInviteRecord] {
        try await send("GET", "/v1/trips/\(tripID.uuidString)/invites")
    }

    func withdrawInvite(tripID: UUID, inviteID: UUID) async throws {
        try await sendEmpty("DELETE", "/v1/trips/\(tripID.uuidString)/invites/\(inviteID.uuidString)")
    }

    /// Creates the invite and asks the server to email it. `emailed` is false
    /// when Resend is not configured, so the UI can offer the Mail sheet.
    func createInvite(tripID: UUID, email: String, role: String = "editor", traveler: String? = nil) async throws -> (invite: TripInviteRecord, emailed: Bool) {
        struct Payload: Decodable {
            let id: UUID
            let trip_id: UUID
            let email: String
            let role: TripRole
            let accepted_at: String?
            let expires_at: String?
            let traveler: String?
            let email_delivered: Bool?
        }
        let payload: Payload = try await send(
            "POST",
            "/v1/trips/\(tripID.uuidString)/invites",
            body: ["email": .string(email), "role": .string(role), "traveler": .optional(traveler)],
            idempotent: true
        )
        return (
            TripInviteRecord(
                id: payload.id,
                tripId: payload.trip_id,
                email: payload.email,
                role: payload.role,
                acceptedAt: payload.accepted_at,
                expiresAt: payload.expires_at,
                traveler: payload.traveler
            ),
            payload.email_delivered ?? false
        )
    }
}
