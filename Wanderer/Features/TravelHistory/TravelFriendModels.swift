import Foundation

struct FriendTravelShare: Codable, Sendable {
    struct Destination: Codable, Sendable, Identifiable {
        let country: String
        let days: Int

        var id: String { country }

        var body: JSONValue { .object(["country": .string(country), "days": .integer(days)]) }
    }

    struct Stay: Codable, Sendable, Hashable, Identifiable {
        let country: String
        let start: String
        let end: String

        var id: Self { self }

        var dateLabel: String {
            guard let start = TripDayRecord.date(from: start),
                  let end = TripDayRecord.date(from: end) else { return "" }
            return Trip.rangeLabel(start, end)
        }

        var body: JSONValue { .object(["country": .string(country), "start": .string(start), "end": .string(end)]) }

        func overlaps(_ other: Self, today: String) -> Bool {
            country == other.country && max(start, other.start, today) <= min(end, other.end)
        }
    }

    var history: [Destination]?
    var current: Stay?
    var upcoming: [Stay]?

    var body: [String: JSONValue] {
        [
            "history": history.map { .array($0.map(\.body)) } ?? .null,
            "current": current?.body ?? .null,
            "upcoming": upcoming.map { .array($0.map(\.body)) } ?? .null
        ]
    }

    var stays: [Stay] {
        [current].compactMap { $0 } + (upcoming ?? [])
    }
}

struct TravelFriend: Decodable, Identifiable, Sendable {
    let id: UUID
    let displayName: String?
    let shared: FriendTravelShare?

    enum CodingKeys: String, CodingKey {
        case id, shared
        case displayName = "display_name"
    }

    var name: String {
        guard let displayName, !displayName.isEmpty else { return "Traveler" }
        return displayName
    }
}
