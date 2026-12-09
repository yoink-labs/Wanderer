import Foundation

// Routes added with the CLI and MCP release: the updates feed and connected
// computers. Older servers answer 404; callers hide the feature then.
extension WandererAPI {
    // MARK: - Updates feed

    /// Flight changes and upcoming items the caller can see. A 404 means the
    /// server predates the feed.
    func updates(tripID: UUID?, since: String? = nil, limit: Int = 50) async throws -> TripUpdatesEnvelope {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let tripID { query.append(URLQueryItem(name: "trip", value: tripID.uuidString.lowercased())) }
        if let since { query.append(URLQueryItem(name: "since", value: since)) }
        return try await send("GET", "/v1/updates", query: query)
    }

    // MARK: - Connected computers (Clerk session only)

    func reviewDevice(code: String) async throws -> DeviceReviewRecord {
        try await send("POST", "/v1/device/review", body: ["code": .string(code)])
    }

    func approveDevice(code: String) async throws -> DeviceReviewRecord {
        try await send("POST", "/v1/device/approve", body: ["code": .string(code)], idempotent: true)
    }

    func deviceTokens() async throws -> [DeviceTokenRecord] {
        try await send("GET", "/v1/device/tokens")
    }

    /// No idempotency key on purpose: the server's replay cache would keep
    /// the response, and this response holds the plaintext token.
    func createBotToken(name: String, readOnly: Bool) async throws -> CreatedBotToken {
        try await send("POST", "/v1/device/tokens", body: [
            "name": .string(name),
            "scope": .string((readOnly ? DeviceTokenScope.read : .write).rawValue)
        ])
    }

    func revokeDeviceToken(id: String) async throws {
        struct Payload: Decodable { let revoked: Bool? }
        let _: Payload = try await send("POST", "/v1/device/revoke", body: ["id": .string(id)], idempotent: true)
    }
}
