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

    /// What the item is about. Newer servers may add types; those read as
    /// `.unknown` and get a neutral row.
    enum ItemType: String {
        case flight
        case startsSoon = "starts_soon"
        case checkout
        case unknown
    }

    /// For flights: what changed (`flight_events.kind` on the Worker).
    enum FlightChange: String {
        case status, delay, gate, terminal, time, cancelled, diverted, landed
        case unknown
    }

    let id: String
    let type: ItemType
    /// Only flights carry one.
    let kind: FlightChange?
    let tripId: String?
    let tripTitle: String?
    let reservationId: String?
    let title: String?
    let summary: String
    let changes: [Change]
    let createdAt: String?

    enum CodingKeys: String, CodingKey {
        case id, type, kind, title, summary, changes
        case tripId = "trip_id"
        case tripTitle = "trip_title"
        case reservationId = "reservation_id"
        case createdAt = "created_at"
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        type = (try? container.decode(String.self, forKey: .type)).flatMap(ItemType.init(rawValue:)) ?? .unknown
        kind = (try? container.decodeIfPresent(String.self, forKey: .kind))
            .map { FlightChange(rawValue: $0) ?? .unknown }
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

    var date: Date? { ISODate.parse(createdAt) }

    /// Cancellations and diversions read as trouble.
    var isWarning: Bool {
        type == .flight && (kind == .cancelled || kind == .diverted)
    }

    var icon: String {
        switch type {
        case .flight:
            switch kind {
            case .cancelled, .diverted: return "exclamationmark.triangle.fill"
            case .landed: return "airplane.arrival"
            case .delay, .time: return "clock.badge.exclamationmark"
            case .gate, .terminal: return "signpost.right"
            case .status, .unknown, nil: return "airplane"
            }
        case .startsSoon: return "clock"
        case .checkout: return "bed.double.fill"
        case .unknown: return "bell"
        }
    }
}

/// Called without `since`, the server returns the newest updates of the
/// last week, newest first, and `has_more` is false.
struct TripUpdatesEnvelope: Decodable {
    let updates: [TripUpdateRecord]
    let hasMore: Bool?

    enum CodingKeys: String, CodingKey {
        case updates
        case hasMore = "has_more"
    }
}

// MARK: - Connected computers and bot tokens

/// What a device or bot token may do. Unknown scopes never read as read-only
/// so the UI does not understate access.
enum DeviceTokenScope: String, Decodable, Hashable {
    case read, write, unknown

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Self(rawValue: raw) ?? .unknown
    }
}

/// A computer signed in with `wanderer login`, or a named bot token.
struct DeviceTokenRecord: Decodable, Identifiable, Hashable {
    enum Kind: String, Hashable {
        case device, bot, unknown
    }

    let id: String
    let name: String
    let kind: Kind
    let scope: DeviceTokenScope
    let createdAt: Date?
    let lastUsed: Date?

    enum CodingKeys: String, CodingKey {
        case id, name, kind, scope
        case createdAt = "created_at"
        case lastUsed = "last_used"
    }

    init(id: String, name: String, kind: Kind, scope: DeviceTokenScope, createdAt: Date?, lastUsed: Date?) {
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
        kind = (try? container.decode(String.self, forKey: .kind)).map { Kind(rawValue: $0) ?? .unknown } ?? .device
        scope = (try? container.decode(DeviceTokenScope.self, forKey: .scope)) ?? .write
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
            return ISODate.parse(text)
        default:
            return nil
        }
    }

    var isBot: Bool { kind == .bot }
    var isReadOnly: Bool { scope == .read }
}

/// What `POST /v1/device/review` says about a pending terminal login.
struct DeviceReviewRecord: Decodable, Equatable {
    let name: String
    let scope: DeviceTokenScope?

    var isReadOnly: Bool { scope == .read }
}

/// A new bot token. `token` is returned exactly once.
struct CreatedBotToken: Decodable, Identifiable, Equatable {
    let id: String
    let name: String
    let scope: DeviceTokenScope?
    let token: String
}
