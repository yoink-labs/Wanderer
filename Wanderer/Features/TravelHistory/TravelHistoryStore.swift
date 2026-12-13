import Foundation

struct TravelVisit: Codable, Identifiable, Hashable {
    var id = UUID()
    var countryCode: String
    var city = ""
    var region = ""
    var start: Date
    var end: Date

    static let calendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        return calendar
    }()

    var year: Int { Self.calendar.component(.year, from: start) }

    var locationName: String {
        let parts = [city, region == city ? "" : region, AtlasCountry.name(for: countryCode)]
        return parts.filter { !$0.isEmpty }.joined(separator: ", ")
    }

    // Format before passing to SwiftUI. Text(date, format:) adopts the device time
    // zone, which can move midnight UTC back into the preceding month.
    static func monthTitle(_ date: Date) -> String {
        var format = Date.FormatStyle.dateTime.month(.wide).year()
        format.calendar = calendar
        format.timeZone = calendar.timeZone
        return date.formatted(format)
    }

    var dates: String {
        let format = Date.FormatStyle.dateTime.year().month(.abbreviated).day()
        var utc = format
        utc.calendar = Self.calendar
        utc.timeZone = Self.calendar.timeZone
        if start == end { return start.formatted(utc) }
        return "\(start.formatted(utc)) – \(end.formatted(utc))"
    }

    static func days(from start: Date, through end: Date) -> Int {
        (calendar.dateComponents([.day], from: start, to: end).day ?? 0) + 1
    }

    /// Calendar days per country. Overlapping visits in the same country count
    /// once, and each year only counts dates within that year.
    static func totals(_ visits: [TravelVisit], year: Int?) -> [String: Int] {
        Dictionary(grouping: visits, by: \.countryCode)
            .mapValues { distinctDays($0, year: year) }
            .filter { $0.value > 0 }
    }

    static func distinctDays(_ visits: [TravelVisit], year: Int?) -> Int {
        let window = year.flatMap { calendar.date(from: DateComponents(year: $0, month: 1, day: 1)) }
            .flatMap { calendar.dateInterval(of: .year, for: $0) }
        let lastDay = window.flatMap { calendar.date(byAdding: .day, value: -1, to: $0.end) }

        var through: Date?
        var count = 0
        for visit in visits.sorted(by: { $0.start < $1.start }) {
            var start = max(visit.start, window?.start ?? visit.start)
            let end = min(visit.end, lastDay ?? visit.end)
            if let through, let next = calendar.date(byAdding: .day, value: 1, to: through) {
                start = max(start, next)
            }
            guard start <= end else { continue }
            count += days(from: start, through: end)
            through = end
        }
        return count
    }
}

struct DestinationList: Codable, Identifiable {
    var id = UUID()
    let name: String
    var destinations: Set<String> = []
}

struct TravelHistory: Codable {
    var visits: [TravelVisit] = []
    var wishlist: Set<String> = []
    var passports: Set<String> = []
    var lists: [DestinationList]?

}

@MainActor
final class TravelHistoryStore: ObservableObject {
    @Published private(set) var history: TravelHistory
    @Published private(set) var error: String?
    private let key: String
    private let defaults: UserDefaults

    init(accountID: String?, defaults: UserDefaults = .standard) {
        self.defaults = defaults
        key = Self.key(for: accountID)
        history = defaults.data(forKey: key)
            .flatMap { try? JSONDecoder().decode(TravelHistory.self, from: $0) } ?? TravelHistory()
    }

    private static func key(for accountID: String?) -> String {
        accountID.map { "wanderer.travelHistory.account.\($0)" } ?? "wanderer.travelHistory.guest"
    }

    static func removeAccount(_ id: String) {
        UserDefaults.standard.removeObject(forKey: key(for: id))
    }

    func save(_ visit: TravelVisit) {
        change {
            $0.visits.removeAll { $0.id == visit.id }
            $0.visits.append(visit)
        }
    }

    func delete(_ id: UUID) {
        change { $0.visits.removeAll { $0.id == id } }
    }

    func importVisits(_ visits: [TravelVisit]) {
        change { history in
            let grouped = Dictionary(grouping: history.visits, by: \.countryCode)
            history.visits.append(contentsOf: visits.filter { visit in
                !(grouped[visit.countryCode] ?? []).contains {
                    $0.start <= visit.start && $0.end >= visit.end &&
                        (visit.city.isEmpty || $0.city.caseInsensitiveCompare(visit.city) == .orderedSame)
                }
            })
        }
    }

    func toggleWish(_ code: String) {
        change { if !$0.wishlist.insert(code).inserted { $0.wishlist.remove(code) } }
    }

    func createList(_ name: String) {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        change {
            var lists = $0.lists ?? []
            lists.append(DestinationList(name: String(trimmed.prefix(80))))
            $0.lists = lists
        }
    }

    func deleteList(_ id: UUID) {
        change { $0.lists?.removeAll { $0.id == id } }
    }

    func toggleListCountry(_ code: String, listID: UUID) {
        change { history in
            guard let index = history.lists?.firstIndex(where: { $0.id == listID }) else { return }
            if history.lists?[index].destinations.contains(code) == true {
                history.lists?[index].destinations.remove(code)
            } else {
                history.lists?[index].destinations.insert(code)
            }
        }
    }

    func togglePassport(_ code: String) {
        change { if !$0.passports.insert(code).inserted { $0.passports.remove(code) } }
    }

    private func change(_ update: (inout TravelHistory) -> Void) {
        var next = history
        update(&next)
        do {
            defaults.set(try JSONEncoder().encode(next), forKey: key)
            history = next
            error = nil
        } catch {
            self.error = "Couldn't save your travel history."
        }
    }
}
