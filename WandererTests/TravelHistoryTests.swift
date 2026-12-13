import XCTest
@testable import Wanderer

final class TravelHistoryTests: XCTestCase {
    func testAtlasContainsJapanAndSeparatesCoastalWater() throws {
        XCTAssertGreaterThan(CountryAtlas.countries.count, 200)
        XCTAssertEqual(CountryAtlas.countryCode(latitude: 35.687, longitude: 139.7495), "JP")
        XCTAssertEqual(CountryAtlas.nearbyCity(in: "JP", latitude: 35.687, longitude: 139.7495)?.name, "Tokyo")
        XCTAssertNil(CountryAtlas.countryCode(latitude: 0, longitude: 0))
        XCTAssertEqual(CountryAtlas.byCode["JP"]?.capital?.timezone, "Asia/Tokyo")
    }

    func testCityPinsRequireAnUnambiguousLocalMatch() {
        var entry = visit("US", 2026, 1, 1, days: 1)
        XCTAssertNil(CountryAtlas.city(for: entry))
        entry.city = "springfield"
        XCTAssertNil(CountryAtlas.city(for: entry))
        entry.region = "Illinois"
        XCTAssertEqual(CountryAtlas.city(for: entry)?.region, "Illinois")
        entry.countryCode = "GB"
        XCTAssertNil(CountryAtlas.city(for: entry))
    }

    func testRecapClipsYearAndDeduplicatesOverlap() {
        let visits = [
            visit("JP", 2025, 12, 30, days: 5),
            visit("JP", 2026, 1, 2, days: 3),
            visit("PH", 2026, 1, 4, days: 1)
        ]
        XCTAssertEqual(TravelVisit.totals(visits, year: 2025), ["JP": 2])
        XCTAssertEqual(TravelVisit.totals(visits, year: 2026), ["JP": 4, "PH": 1])
        XCTAssertEqual(TravelVisit.distinctDays(visits, year: 2026), 4)
    }

    func testPhotoDaysOnlyMergeWhenConsecutiveAndKeepDetailedEvidence() {
        let tokyo = PhotoTravelImport.Destination(country: "JP", city: "Tokyo")
        let country = PhotoTravelImport.Destination(country: "JP")
        let visits = PhotoTravelImport.visits(from: [
            tokyo: [date(2025, 2, 1), date(2025, 2, 2), date(2025, 2, 6)],
            country: [date(2025, 2, 2), date(2025, 2, 3)]
        ])
        XCTAssertEqual(visits.count, 3)
        XCTAssertEqual(visits.last?.city, "Tokyo")
        XCTAssertEqual(visits.last?.end, date(2025, 2, 2))
        XCTAssertEqual(visits[1].city, "")
        XCTAssertEqual(visits[1].start, date(2025, 2, 3))
    }

    @MainActor
    func testImportIsRepeatableAndScoped() throws {
        let suite = "travel-history-test.\(UUID())"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = TravelHistoryStore(accountID: "one", defaults: defaults)
        let visit = visit("JP", 2025, 2, 1, days: 3)
        store.importVisits([visit])
        store.importVisits([visit])
        XCTAssertEqual(TravelHistoryStore(accountID: "one", defaults: defaults).history.visits, [visit])
        XCTAssertTrue(TravelHistoryStore(accountID: "two", defaults: defaults).history.visits.isEmpty)
        XCTAssertTrue(TravelHistoryStore(accountID: nil, defaults: defaults).history.visits.isEmpty)
    }

    func testFriendOverlapUsesCountryAndInclusiveDates() {
        let a = FriendTravelShare.Stay(country: "JP", start: "2026-12-01", end: "2026-12-07")
        let b = FriendTravelShare.Stay(country: "JP", start: "2026-12-07", end: "2026-12-10")
        XCTAssertTrue(a.overlaps(b, today: "2026-12-07"))
        XCTAssertFalse(a.overlaps(b, today: "2026-12-08"))
        let otherCountry = FriendTravelShare.Stay(country: "MX", start: b.start, end: b.end)
        XCTAssertFalse(a.overlaps(otherCountry, today: "2026-12-07"))
    }

    private func date(_ year: Int, _ month: Int, _ day: Int) -> Date {
        TravelVisit.calendar.date(from: DateComponents(year: year, month: month, day: day))!
    }

    private func visit(_ code: String, _ year: Int, _ month: Int, _ day: Int, days: Int) -> TravelVisit {
        let start = date(year, month, day)
        let end = TravelVisit.calendar.date(byAdding: .day, value: days - 1, to: start)!
        return TravelVisit(countryCode: code, start: start, end: end)
    }
}
