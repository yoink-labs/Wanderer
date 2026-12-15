import Foundation

/// Minimal JSON value used for request bodies, so callers can post partial
/// rows without declaring a struct for every endpoint.
enum JSONValue: Encodable, Decodable, Sendable {
    case string(String)
    case number(Double)
    case integer(Int)
    case bool(Bool)
    case null
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Int.self) {
            self = .integer(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value.")
        }
    }

    var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    var doubleValue: Double? {
        switch self {
        case .number(let value): return value
        case .integer(let value): return Double(value)
        case .string(let value): return Double(value)
        default: return nil
        }
    }

    var intValue: Int? {
        switch self {
        case .integer(let value): return value
        case .number(let value): return Int(value)
        case .string(let value): return Int(value)
        default: return nil
        }
    }

    var boolValue: Bool? {
        if case .bool(let value) = self { return value }
        return nil
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let value): try container.encode(value)
        case .number(let value): try container.encode(value)
        case .integer(let value): try container.encode(value)
        case .bool(let value): try container.encode(value)
        case .null: try container.encodeNil()
        case .array(let values): try container.encode(values)
        case .object(let values): try container.encode(values)
        }
    }

    static func optional(_ value: String?) -> JSONValue {
        value.map { .string($0) } ?? .null
    }

    static func optional(_ value: Double?) -> JSONValue {
        value.map { .number($0) } ?? .null
    }

    static func optional(_ value: Int?) -> JSONValue {
        value.map { .integer($0) } ?? .null
    }

    static func optional(_ value: UUID?) -> JSONValue {
        value.map { .string($0.uuidString) } ?? .null
    }
}

struct APIErrorBody: Decodable {
    struct Detail: Decodable {
        let code: String
        let message: String
    }

    let error: Detail
}

/// A failure from the Wanderer API. `code` is stable enough for the UI to
/// branch on (`not_authenticated`, `read_only`, `rate_limited`, ...).
struct APIError: LocalizedError, Equatable {
    let status: Int
    let code: String
    let message: String

    var errorDescription: String? { message }

    var isAuthenticationFailure: Bool {
        status == 401 || code == "not_authenticated" || code == "expired_token"
    }

    var isOffline: Bool { code == "offline" }

    /// A route this server does not have yet (or a record that is gone).
    /// New features hide themselves quietly on this.
    var isNotFound: Bool { status == 404 }

    /// This build has no server URL (or no session to reach it with).
    static let notConfigured = APIError(
        status: 503,
        code: "api_not_configured",
        message: "The Wanderer server is not configured for this build."
    )
}

protocol URLSessioning: Sendable {
    func data(for request: URLRequest) async throws -> (Data, URLResponse)
}

extension URLSession: URLSessioning {}

/// Typed client for the Wanderer Worker API.
///
/// Every call carries the Clerk session JWT. Rows are decoded into the same
/// models the app already uses, so screens did not change when the backend did.
struct WandererAPI: Sendable {
    let baseURL: URL
    let auth: APIAuth
    let session: URLSessioning
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder

    init(
        baseURL: URL,
        auth: APIAuth,
        session: URLSessioning = URLSession.shared
    ) {
        self.baseURL = baseURL
        self.auth = auth
        self.session = session
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        self.encoder = encoder
        self.decoder = JSONDecoder()
    }

    static func live(auth: APIAuth) -> WandererAPI? {
        guard let url = CloudConfiguration.apiURL else { return nil }
        return WandererAPI(baseURL: url, auth: auth, session: OfflineReadCache.shared)
    }

    // MARK: - Health / identity

    func health() async throws -> Bool {
        struct Health: Decodable { let ok: Bool }
        let response: Health = try await send("GET", "/health", authenticated: false)
        return response.ok
    }

    func profile() async throws -> ProfileRecord {
        try await send("GET", "/v1/me")
    }

    func updateProfile(locale: String, currency: String, units: String) async throws -> ProfileRecord {
        try await send("PATCH", "/v1/me", body: [
            "locale": .string(locale),
            "currency": .string(currency),
            "units": .string(units)
        ])
    }

    func uploadAvatar(_ data: Data, contentType: String = "image/jpeg") async throws -> ProfileRecord {
        try await upload("/v1/me/avatar", data: data, contentType: contentType)
    }

    /// Deletes the account and everything it owns. Irreversible.
    func deleteAccount() async throws {
        var request = try await makeRequest(
            method: "DELETE",
            path: "/v1/me",
            query: [],
            authenticated: true,
            idempotent: false
        )
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try encoder.encode(["confirm": JSONValue.string("delete")])
        let (data, response) = try await execute(request)
        try validate(response, data: data)
    }

    // MARK: - Trips

    func trips() async throws -> [TripRecord] {
        try await send("GET", "/v1/trips")
    }

    func trip(id: UUID) async throws -> TripRecord {
        try await send("GET", "/v1/trips/\(id.uuidString)")
    }

    func createTrip(_ draft: NewTripDraft) async throws -> TripRecord {
        try await send("POST", "/v1/trips", body: draft.apiBody, idempotent: true)
    }

    func updateTrip(
        id: UUID,
        title: String,
        destination: String,
        startDate: String?,
        endDate: String?
    ) async throws -> TripRecord {
        try await send("PATCH", "/v1/trips/\(id.uuidString)", body: [
            "title": .string(title),
            "destination": .string(destination),
            "start_date": .optional(startDate),
            "end_date": .optional(endDate)
        ])
    }

    func deleteTrip(id: UUID) async throws {
        try await sendEmpty("DELETE", "/v1/trips/\(id.uuidString)")
    }

    func updateTripNotes(id: UUID, notes: String) async throws -> TripRecord {
        try await send("PATCH", "/v1/trips/\(id.uuidString)", body: ["notes": .string(notes)])
    }

    func uploadTripCover(id: UUID, data: Data, contentType: String = "image/jpeg") async throws -> TripRecord {
        try await upload("/v1/trips/\(id.uuidString)/cover", data: data, contentType: contentType)
    }

    // MARK: - Trip content

    func days(tripID: UUID) async throws -> [TripDayRecord] {
        try await send("GET", "/v1/trips/\(tripID.uuidString)/days")
    }

    func updateDay(tripID: UUID, dayID: UUID, notes: String?) async throws -> TripDayRecord {
        try await send("PATCH", "/v1/trips/\(tripID.uuidString)/days/\(dayID.uuidString)", body: [
            "notes": .optional(notes)
        ])
    }

    func updateDay(tripID: UUID, dayID: UUID, body: [String: JSONValue]) async throws -> TripDayRecord {
        try await send("PATCH", "/v1/trips/\(tripID.uuidString)/days/\(dayID.uuidString)", body: body)
    }

    func addDay(tripID: UUID, index: Int, date: String) async throws -> TripDayRecord {
        try await send("POST", "/v1/trips/\(tripID.uuidString)/days", body: [
            "day_index": .integer(index),
            "date": .string(date)
        ])
    }

    func deleteDay(tripID: UUID, dayID: UUID) async throws {
        try await sendEmpty("DELETE", "/v1/trips/\(tripID.uuidString)/days/\(dayID.uuidString)")
    }

    func updateTripEndDate(tripID: UUID, endDate: String) async throws -> TripRecord {
        try await send("PATCH", "/v1/trips/\(tripID.uuidString)", body: ["end_date": .string(endDate)])
    }

    func places(tripID: UUID) async throws -> [PlaceRecord] {
        try await send("GET", "/v1/trips/\(tripID.uuidString)/places")
    }

    func addPlace(tripID: UUID, body: [String: JSONValue]) async throws -> PlaceRecord {
        try await send("POST", "/v1/trips/\(tripID.uuidString)/places", body: body)
    }

    /// Bulk insert, used when a guide's stops are copied into a trip.
    func addPlaces(tripID: UUID, rows: [[String: JSONValue]]) async throws -> [PlaceRecord] {
        try await send("POST", "/v1/trips/\(tripID.uuidString)/places", bodyArray: rows)
    }

    func updatePlace(tripID: UUID, placeID: UUID, body: [String: JSONValue]) async throws -> PlaceRecord {
        try await send("PATCH", "/v1/trips/\(tripID.uuidString)/places/\(placeID.uuidString)", body: body)
    }

    func deletePlace(tripID: UUID, placeID: UUID) async throws {
        try await sendEmpty("DELETE", "/v1/trips/\(tripID.uuidString)/places/\(placeID.uuidString)")
    }

    /// `visitedAt` is an ISO-8601 timestamp, or nil to clear the mark.
    func setPlaceVisited(tripID: UUID, placeID: UUID, visitedAt: String?) async throws -> PlaceRecord {
        try await send(
            "PATCH",
            "/v1/trips/\(tripID.uuidString)/places/\(placeID.uuidString)",
            body: ["visited_at": .optional(visitedAt)]
        )
    }

    func lists(tripID: UUID) async throws -> [TripListRecord] {
        try await send("GET", "/v1/trips/\(tripID.uuidString)/lists")
    }

    func addList(tripID: UUID, title: String, position: Int) async throws -> TripListRecord {
        try await send("POST", "/v1/trips/\(tripID.uuidString)/lists", body: [
            "title": .string(title),
            "position": .integer(position)
        ])
    }

    func updateList(tripID: UUID, listID: UUID, body: [String: JSONValue]) async throws -> TripListRecord {
        try await send("PATCH", "/v1/trips/\(tripID.uuidString)/lists/\(listID.uuidString)", body: body)
    }

    func deleteList(tripID: UUID, listID: UUID) async throws {
        try await sendEmpty("DELETE", "/v1/trips/\(tripID.uuidString)/lists/\(listID.uuidString)")
    }

    func reservations(tripID: UUID) async throws -> [ReservationRecord] {
        try await send("GET", "/v1/trips/\(tripID.uuidString)/reservations")
    }

    func addReservation(tripID: UUID, body: [String: JSONValue]) async throws -> ReservationRecord {
        try await send("POST", "/v1/trips/\(tripID.uuidString)/reservations", body: body)
    }

    func deleteReservation(tripID: UUID, reservationID: UUID) async throws {
        try await sendEmpty("DELETE", "/v1/trips/\(tripID.uuidString)/reservations/\(reservationID.uuidString)")
    }

    // MARK: - Flights

    /// Live status for a trip's flight reservations. The Worker refreshes at
    /// most a few upstream lookups and serves cache when the monthly budget
    /// is spent.
    func tripFlights(tripID: UUID) async throws -> TripFlightsEnvelope {
        try await send("GET", "/v1/trips/\(tripID.uuidString)/flights")
    }

    func flightStatus(number: String, date: String, refresh: Bool = false) async throws -> FlightLookupEnvelope {
        try await send(
            "GET",
            "/v1/flights/\(number)/\(date)",
            query: refresh ? [URLQueryItem(name: "refresh", value: "1")] : []
        )
    }

    // MARK: - Personal layer

    func personal(tripID: UUID) async throws -> PersonalLayerRecord {
        try await send("GET", "/v1/trips/\(tripID.uuidString)/personal")
    }

    /// Hides or replaces a shared row for the signed-in user only.
    func setPersonalOverride(
        tripID: UUID,
        itemType: String,
        itemID: UUID,
        hidden: Bool,
        data: [String: JSONValue]
    ) async throws -> PersonalOverrideRecord {
        try await send(
            "PUT",
            "/v1/trips/\(tripID.uuidString)/personal/overrides/\(itemType)/\(itemID.uuidString)",
            body: ["hidden": .bool(hidden), "data": .object(data)]
        )
    }

    func clearPersonalOverride(tripID: UUID, itemType: String, itemID: UUID) async throws {
        try await sendEmpty(
            "DELETE",
            "/v1/trips/\(tripID.uuidString)/personal/overrides/\(itemType)/\(itemID.uuidString)"
        )
    }

    func addPrivatePlace(tripID: UUID, body: [String: JSONValue]) async throws -> PlaceRecord {
        try await send("POST", "/v1/trips/\(tripID.uuidString)/personal/places", body: body)
    }

    func updatePrivatePlace(tripID: UUID, placeID: UUID, body: [String: JSONValue]) async throws -> PlaceRecord {
        try await send("PATCH", "/v1/trips/\(tripID.uuidString)/personal/places/\(placeID.uuidString)", body: body)
    }

    func deletePrivatePlace(tripID: UUID, placeID: UUID) async throws {
        try await sendEmpty("DELETE", "/v1/trips/\(tripID.uuidString)/personal/places/\(placeID.uuidString)")
    }

    func addPrivateReservation(tripID: UUID, body: [String: JSONValue]) async throws -> ReservationRecord {
        try await send("POST", "/v1/trips/\(tripID.uuidString)/personal/reservations", body: body)
    }

    func deletePrivateReservation(tripID: UUID, reservationID: UUID) async throws {
        try await sendEmpty(
            "DELETE",
            "/v1/trips/\(tripID.uuidString)/personal/reservations/\(reservationID.uuidString)"
        )
    }

    func expenses(tripID: UUID) async throws -> [ExpenseRecord] {
        try await send("GET", "/v1/trips/\(tripID.uuidString)/expenses")
    }

    func expenseSplits(tripID: UUID) async throws -> [ExpenseSplitRecord] {
        try await send("GET", "/v1/trips/\(tripID.uuidString)/expense-splits")
    }

    func settlements(tripID: UUID) async throws -> [SettlementRecord] {
        try await send("GET", "/v1/trips/\(tripID.uuidString)/settlements")
    }

    func addSettlement(tripID: UUID, body: [String: JSONValue]) async throws -> SettlementRecord {
        try await send("POST", "/v1/trips/\(tripID.uuidString)/settlements", body: body)
    }

    func deleteSettlement(tripID: UUID, settlementID: UUID) async throws {
        try await sendEmpty("DELETE", "/v1/trips/\(tripID.uuidString)/settlements/\(settlementID.uuidString)")
    }

    func addExpense(tripID: UUID, body: [String: JSONValue]) async throws -> ExpenseRecord {
        try await send("POST", "/v1/trips/\(tripID.uuidString)/expenses", body: body)
    }

    func deleteExpense(tripID: UUID, expenseID: UUID) async throws {
        try await sendEmpty("DELETE", "/v1/trips/\(tripID.uuidString)/expenses/\(expenseID.uuidString)")
    }

    func checklist(tripID: UUID) async throws -> [ChecklistRecord] {
        try await send("GET", "/v1/trips/\(tripID.uuidString)/checklist")
    }

    func addChecklistItem(tripID: UUID, title: String, position: Int) async throws -> ChecklistRecord {
        try await send("POST", "/v1/trips/\(tripID.uuidString)/checklist", body: [
            "title": .string(title),
            "position": .integer(position)
        ])
    }

    func updateChecklistItem(tripID: UUID, itemID: UUID, isChecked: Bool) async throws -> ChecklistRecord {
        try await send("PATCH", "/v1/trips/\(tripID.uuidString)/checklist/\(itemID.uuidString)", body: [
            "is_checked": .bool(isChecked)
        ])
    }

    func deleteChecklistItem(tripID: UUID, itemID: UUID) async throws {
        try await sendEmpty("DELETE", "/v1/trips/\(tripID.uuidString)/checklist/\(itemID.uuidString)")
    }

    func members(tripID: UUID) async throws -> [TripMemberProfile] {
        try await send("GET", "/v1/trips/\(tripID.uuidString)/members")
    }

    func updateTravelers(tripID: UUID, names: [String], previous: [String]) async throws -> TripRecord {
        try await send("PATCH", "/v1/trips/\(tripID.uuidString)", body: [
            "travelers": .array(names.map(JSONValue.string)),
            "expected_travelers": .array(previous.map(JSONValue.string))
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
    func createInvite(tripID: UUID, email: String, role: String = "editor") async throws -> (invite: TripInviteRecord, emailed: Bool) {
        struct Payload: Decodable {
            let id: UUID
            let trip_id: UUID
            let email: String
            let role: TripRole
            let accepted_at: String?
            let expires_at: String?
            let email_delivered: Bool?
        }
        let payload: Payload = try await send(
            "POST",
            "/v1/trips/\(tripID.uuidString)/invites",
            body: ["email": .string(email), "role": .string(role)],
            idempotent: true
        )
        return (
            TripInviteRecord(
                id: payload.id,
                tripId: payload.trip_id,
                email: payload.email,
                role: payload.role,
                acceptedAt: payload.accepted_at,
                expiresAt: payload.expires_at
            ),
            payload.email_delivered ?? false
        )
    }

    // MARK: - Files

    func attachments(tripID: UUID) async throws -> [AttachmentRecord] {
        try await send("GET", "/v1/trips/\(tripID.uuidString)/attachments")
    }

    /// Uploads a trip file. Links and kind travel as headers; servers older
    /// than the CLI release ignore them and store an unlinked document.
    func uploadAttachment(
        tripID: UUID,
        data: Data,
        fileName: String,
        mimeType: String,
        reservationID: UUID? = nil,
        expenseID: UUID? = nil,
        kind: AttachmentKind? = nil
    ) async throws -> AttachmentRecord {
        var headers = ["x-file-name": Self.headerSafeFileName(fileName)]
        if let reservationID { headers["x-reservation-id"] = reservationID.uuidString.lowercased() }
        if let expenseID { headers["x-expense-id"] = expenseID.uuidString.lowercased() }
        if let kind { headers["x-kind"] = kind.rawValue }
        return try await upload(
            "/v1/trips/\(tripID.uuidString)/attachments",
            data: data,
            contentType: mimeType,
            extraHeaders: headers
        )
    }

    /// HTTP header values must be ASCII: fold accents ("Café" -> "Cafe") and
    /// replace anything else, like the web client's `headerSafeFileName`.
    static func headerSafeFileName(_ name: String) -> String {
        let scalars = name.decomposedStringWithCompatibilityMapping.unicodeScalars
            .filter { !(0x300...0x36F).contains($0.value) }
            .map { (0x20...0x7E).contains($0.value) ? Character($0) : "_" }
        let cleaned = String(scalars).trimmingCharacters(in: .whitespaces)
        return cleaned.isEmpty ? "file" : cleaned
    }

    /// Relinks a file or changes its kind. Send `.null` to clear a link.
    func updateAttachment(tripID: UUID, attachmentID: UUID, body: [String: JSONValue]) async throws -> AttachmentRecord {
        try await send("PATCH", "/v1/trips/\(tripID.uuidString)/attachments/\(attachmentID.uuidString)", body: body)
    }

    func attachmentURL(tripID: UUID, attachmentID: UUID) async throws -> URL {
        struct Payload: Decodable { let url: String }
        let payload: Payload = try await send(
            "GET",
            "/v1/trips/\(tripID.uuidString)/attachments/\(attachmentID.uuidString)/url"
        )
        guard let url = URL(string: payload.url, relativeTo: baseURL) else {
            throw APIError(status: 500, code: "bad_url", message: "The server returned an invalid file link.")
        }
        return url
    }

    func deleteAttachment(tripID: UUID, attachmentID: UUID) async throws {
        try await sendEmpty("DELETE", "/v1/trips/\(tripID.uuidString)/attachments/\(attachmentID.uuidString)")
    }

    // MARK: - Guides / visited

    func guides(query: String? = nil) async throws -> [GuideRecord] {
        let items = query.map { [URLQueryItem(name: "q", value: $0)] } ?? []
        return try await send("GET", "/v1/guides", query: items, authenticated: false)
    }

    func guidePlaces(guideID: UUID) async throws -> [GuidePlaceRecord] {
        try await send("GET", "/v1/guides/\(guideID.uuidString)/places", authenticated: false)
    }

    func visitedPlaces() async throws -> [VisitedPlaceRecord] {
        try await send("GET", "/v1/visited")
    }

    func addVisited(countryCode: String, city: String?, year: Int?) async throws -> VisitedPlaceRecord {
        try await send("POST", "/v1/visited", body: [
            "country_code": .string(countryCode),
            "city": .optional(city),
            "year": .optional(year)
        ])
    }

    func deleteVisited(id: UUID) async throws {
        try await sendEmpty("DELETE", "/v1/visited/\(id.uuidString)")
    }

    // MARK: - Travel friends

    func travelFriends() async throws -> [TravelFriend] {
        try await send("GET", "/v1/travel-friends")
    }

    func createTravelFriendInvite() async throws -> String {
        struct Invite: Decodable { let code: String }
        let invite: Invite = try await send("PUT", "/v1/travel-friends/invite")
        return invite.code
    }

    func revokeTravelFriendInvite() async throws {
        try await sendEmpty("DELETE", "/v1/travel-friends/invite")
    }

    func acceptTravelFriendInvite(_ code: String) async throws {
        struct Acceptance: Decodable { let connected: Bool }
        let _: Acceptance = try await send("POST", "/v1/travel-friends/accept", body: ["code": .string(code)], idempotent: true)
    }

    func removeTravelFriend(_ id: UUID) async throws {
        try await sendEmpty("DELETE", "/v1/travel-friends/connections/\(id.uuidString.lowercased())")
    }

    func travelFriendSharing() async throws -> FriendTravelShare? {
        struct Result: Decodable { let shared: FriendTravelShare? }
        let result: Result = try await send("GET", "/v1/travel-friends/sharing")
        return result.shared
    }

    func updateTravelFriendSharing(_ share: FriendTravelShare) async throws {
        struct Result: Decodable { let shared: FriendTravelShare }
        let _: Result = try await send("PUT", "/v1/travel-friends/sharing", body: share.body)
    }

    func stopTravelFriendSharing() async throws {
        try await sendEmpty("DELETE", "/v1/travel-friends/sharing")
    }

    // MARK: - Transport

    /// Internal (not private) so feature extensions such as
    /// `WandererAPI+Connect.swift` can use the same transport.
    func send<T: Decodable>(
        _ method: String,
        _ path: String,
        query: [URLQueryItem] = [],
        body: [String: JSONValue]? = nil,
        authenticated: Bool = true,
        idempotent: Bool = false
    ) async throws -> T {
        let data = try await perform(
            method,
            path,
            query: query,
            body: body,
            authenticated: authenticated,
            idempotent: idempotent
        )
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw APIError(
                status: 500,
                code: "decode_failed",
                message: "The server sent a response Wanderer could not read."
            )
        }
    }

    private func send<T: Decodable>(
        _ method: String,
        _ path: String,
        bodyArray: [[String: JSONValue]]
    ) async throws -> T {
        var request = try await makeRequest(
            method: method,
            path: path,
            query: [],
            authenticated: true,
            idempotent: true
        )
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = try encoder.encode(bodyArray)
        let (data, response) = try await execute(request)
        try validate(response, data: data)
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw APIError(
                status: 500,
                code: "decode_failed",
                message: "The server sent a response Wanderer could not read."
            )
        }
    }

    private func sendEmpty(
        _ method: String,
        _ path: String,
        query: [URLQueryItem] = []
    ) async throws {
        _ = try await perform(
            method,
            path,
            query: query,
            body: nil,
            authenticated: true,
            idempotent: false
        )
    }

    private func upload<T: Decodable>(
        _ path: String,
        data: Data,
        contentType: String,
        extraHeaders: [String: String] = [:]
    ) async throws -> T {
        var request = try await makeRequest(
            method: "POST",
            path: path,
            query: [],
            authenticated: true,
            idempotent: true
        )
        request.setValue(contentType, forHTTPHeaderField: "content-type")
        for (key, value) in extraHeaders {
            request.setValue(value, forHTTPHeaderField: key)
        }
        request.httpBody = data
        let (responseData, response) = try await execute(request)
        try validate(response, data: responseData)
        do {
            return try decoder.decode(T.self, from: responseData)
        } catch {
            throw APIError(
                status: 500,
                code: "decode_failed",
                message: "The server sent a response Wanderer could not read."
            )
        }
    }

    private func perform(
        _ method: String,
        _ path: String,
        query: [URLQueryItem],
        body: [String: JSONValue]?,
        authenticated: Bool,
        idempotent: Bool
    ) async throws -> Data {
        var request = try await makeRequest(
            method: method,
            path: path,
            query: query,
            authenticated: authenticated,
            idempotent: idempotent
        )
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = try encoder.encode(body)
        }
        let (data, response) = try await execute(request)
        try validate(response, data: data)
        return data
    }

    private func makeRequest(
        method: String,
        path: String,
        query: [URLQueryItem],
        authenticated: Bool,
        idempotent: Bool
    ) async throws -> URLRequest {
        guard var components = URLComponents(
            url: baseURL.appendingPathComponent(path),
            resolvingAgainstBaseURL: false
        ) else {
            throw APIError(status: 500, code: "bad_url", message: "The API URL is invalid.")
        }
        if !query.isEmpty {
            components.queryItems = query
        }
        guard let url = components.url else {
            throw APIError(status: 500, code: "bad_url", message: "The API URL is invalid.")
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 30
        request.setValue("application/json", forHTTPHeaderField: "accept")
        request.setValue("Wanderer/\(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0")", forHTTPHeaderField: "user-agent")
        if idempotent {
            request.setValue(UUID().uuidString, forHTTPHeaderField: "idempotency-key")
        }
        if authenticated {
            guard let token = await auth.token(), !token.isEmpty else {
                throw APIError(status: 401, code: "not_authenticated", message: "Sign in to continue.")
            }
            request.setValue("Bearer \(token)", forHTTPHeaderField: "authorization")
        }
        return request
    }

    private func execute(_ request: URLRequest) async throws -> (Data, URLResponse) {
        do {
            return try await session.data(for: request)
        } catch let error as URLError {
            let offline = error.code == .notConnectedToInternet
                || error.code == .networkConnectionLost
                || error.code == .timedOut
                || error.code == .cannotConnectToHost
            throw APIError(
                status: 0,
                code: offline ? "offline" : "network_error",
                message: offline
                    ? "You're offline. Wanderer will try again when the connection is back."
                    : "The server could not be reached."
            )
        }
    }

    private func validate(_ response: URLResponse, data: Data) throws {
        guard let http = response as? HTTPURLResponse else { return }
        guard (200..<300).contains(http.statusCode) else {
            if let body = try? decoder.decode(APIErrorBody.self, from: data) {
                throw APIError(status: http.statusCode, code: body.error.code, message: body.error.message)
            }
            throw APIError(
                status: http.statusCode,
                code: "http_\(http.statusCode)",
                message: "The server rejected that request."
            )
        }
    }
}
