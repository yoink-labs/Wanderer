import Foundation

// MARK: - Updates feed

/// One item from `GET /v1/updates`: a flight change the server noticed, or a
/// cheap derived reminder (a booking starting soon, check-out today).
struct TripUpdateRecord: Decodable, Identifiable, Hashable {
    struct Change: Decodable, Hashable {
        let field: String
        let from: String?
        let to: String?

        enum CodingKeys: String, CodingKey { case field, from, to }

        init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            field = (try? container.decode(String.self, forKey: .field)) ?? ""
            from = Self.text(container, .from)
            to = Self.text(container, .to)
        }

        /// Values may be strings, numbers or null; show them as text.
        private static func text(_ container: KeyedDecodingContainer<CodingKeys>, _ key: CodingKeys) -> String? {
            guard let value = try? container.decodeIfPresent(JSONValue.self, forKey: key) else { return nil }
            switch value {
            case .string(let text): return text
            case .integer(let number): return String(number)
            case .number(let number): return String(number)
            case .bool(let flag): return flag ? "yes" : "no"
            default: return nil
            }
        }
    }

    let id: String
    let type: String
    let tripId: String?
    let tripTitle: String?
    let reservationId: String?
    let title: String?
    let summary: String
    let changes: [Change]
    let createdAt: String?

    enum CodingKeys: String, CodingKey {
        case id, type, title, summary, changes
        case tripId = "trip_id"
        case tripTitle = "trip_title"
        case reservationId = "reservation_id"
        case createdAt = "created_at"
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        type = (try? container.decode(String.self, forKey: .type)) ?? "update"
        tripId = try? container.decodeIfPresent(String.self, forKey: .tripId)
        tripTitle = try? container.decodeIfPresent(String.self, forKey: .tripTitle)
        reservationId = try? container.decodeIfPresent(String.self, forKey: .reservationId)
        title = try? container.decodeIfPresent(String.self, forKey: .title)
        summary = (try? container.decode(String.self, forKey: .summary)) ?? ""
        // `changes` is a JSON array; tolerate a JSON-encoded string or nothing.
        if let list = try? container.decode([Change].self, forKey: .changes) {
            changes = list
        } else if let raw = try? container.decode(String.self, forKey: .changes),
                  let list = try? JSONDecoder().decode([Change].self, from: Data(raw.utf8)) {
            changes = list
        } else {
            changes = []
        }
        createdAt = try? container.decodeIfPresent(String.self, forKey: .createdAt)
    }

    var date: Date? { TripToolsFormat.date(fromISO: createdAt) }

    /// Cancellations and diversions read as trouble.
    var isTrouble: Bool {
        let text = "\(type) \(summary)".lowercased()
        return text.contains("cancel") || text.contains("divert")
    }

    var icon: String {
        let kind = type.lowercased()
        if isTrouble { return "exclamationmark.triangle.fill" }
        if kind.contains("check") { return "bed.double.fill" }
        if kind.contains("flight") || ["delay", "gate", "terminal", "time", "status", "landed"].contains(kind) {
            return kind == "landed" ? "airplane.arrival" : "airplane"
        }
        return "clock"
    }
}

struct TripUpdatesEnvelope: Decodable {
    let updates: [TripUpdateRecord]
    let cursor: String?
}

// MARK: - Connected computers and bot tokens

/// A computer signed in with `wanderer login`, or a named bot token.
struct DeviceTokenRecord: Decodable, Identifiable, Hashable {
    let id: String
    let name: String
    let kind: String
    let scope: String
    let createdAt: Date?
    let lastUsed: Date?

    enum CodingKeys: String, CodingKey {
        case id, name, kind, scope
        case createdAt = "created_at"
        case lastUsed = "last_used"
    }

    init(id: String, name: String, kind: String, scope: String, createdAt: Date?, lastUsed: Date?) {
        self.id = id
        self.name = name
        self.kind = kind
        self.scope = scope
        self.createdAt = createdAt
        self.lastUsed = lastUsed
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        name = (try? container.decode(String.self, forKey: .name)) ?? "Computer"
        kind = (try? container.decode(String.self, forKey: .kind)) ?? "device"
        scope = (try? container.decode(String.self, forKey: .scope)) ?? "write"
        createdAt = Self.timestamp(container, .createdAt)
        lastUsed = Self.timestamp(container, .lastUsed)
    }

    /// The Worker stores epoch milliseconds; accept seconds or ISO text too.
    static func timestamp(_ container: KeyedDecodingContainer<CodingKeys>, _ key: CodingKeys) -> Date? {
        guard let value = try? container.decodeIfPresent(JSONValue.self, forKey: key) else { return nil }
        switch value {
        case .integer, .number:
            guard let number = value.doubleValue, number > 0 else { return nil }
            return Date(timeIntervalSince1970: number > 10_000_000_000 ? number / 1000 : number)
        case .string(let text):
            return TripToolsFormat.date(fromISO: text)
        default:
            return nil
        }
    }

    var isBot: Bool { kind == "bot" }
    var isReadOnly: Bool { scope == "read" }
}

/// What `POST /v1/device/review` says about a pending terminal login.
struct DeviceReviewRecord: Decodable, Equatable {
    let name: String
    let scope: String?

    var isReadOnly: Bool { scope == "read" }
}

/// A new bot token. `token` is returned exactly once.
struct CreatedBotToken: Decodable, Identifiable, Equatable {
    let id: String
    let name: String
    let scope: String?
    let token: String
}
