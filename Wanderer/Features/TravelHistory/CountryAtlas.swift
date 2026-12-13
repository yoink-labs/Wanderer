import CoreLocation
import Foundation

/// Simplified public-domain boundaries from Natural Earth 1:50m (v5.1.2).
struct AtlasCountry: Decodable, Identifiable, Sendable {
    var id: String { code }
    let code: String
    let name: String
    let region: String
    struct Capital: Decodable, Sendable {
        let name: String
        let latitude: Double
        let longitude: Double
        let timezone: String?
    }

    let capital: Capital?
    let polygons: [[[[Double]]]]

    var displayName: String { code.count == 2 ? CountryOption.name(for: code) : name }

    static func name(for code: String) -> String {
        CountryAtlas.byCode[code]?.displayName ?? CountryOption.name(for: code)
    }
}

enum CountryAtlas {
    struct City: Decodable, Sendable, Hashable {
        let code: String
        let name: String
        let region: String
        let latitude: Double
        let longitude: Double
    }

    private static let citiesByCountry: [String: [City]] = {
        guard let file = Bundle.main.url(forResource: "AtlasCities", withExtension: "json"),
              let data = try? Data(contentsOf: file),
              let cities = try? JSONDecoder().decode([City].self, from: data) else { return [:] }
        return Dictionary(grouping: cities, by: \.code)
    }()

    static func suggestions(in code: String, matching query: String) -> [City] {
        let prefix = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prefix.isEmpty else { return [] }
        return (citiesByCountry[code] ?? []).filter {
            $0.name.range(of: prefix, options: [.anchored, .caseInsensitive, .diacriticInsensitive]) != nil
        }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    private static let cityIndex = citiesByCountry.mapValues { cities in
        Dictionary(grouping: cities) { normalized($0.name) }
    }

    private static func normalized(_ value: String) -> String {
        value.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: Locale(identifier: "en_US_POSIX"))
    }

    // Resolve only unambiguous matches. A country-only visit is never a visit to its capital.
    static func city(for visit: TravelVisit) -> City? {
        guard !visit.city.isEmpty else { return nil }
        let candidates = cityIndex[visit.countryCode]?[normalized(visit.city)] ?? []
        let matches = candidates.filter { visit.region.isEmpty || normalized($0.region) == normalized(visit.region) }
        return matches.count == 1 ? matches.first : nil
    }

    /// Only suggest a city when a mapped community in the same country is
    /// within 10 km. A rural photo can still produce a country-only visit.
    static func nearbyCity(in code: String, latitude: Double, longitude: Double) -> City? {
        guard let cities = citiesByCountry[code] else { return nil }
        let origin = CLLocation(latitude: latitude, longitude: longitude)
        var nearest: City?
        var distance = 10_000.0
        for city in cities where abs(latitude - city.latitude) < 0.1 {
            let candidate = origin.distance(from: CLLocation(latitude: city.latitude, longitude: city.longitude))
            if candidate < distance {
                nearest = city
                distance = candidate
            }
        }
        return nearest
    }

    static let countries: [AtlasCountry] = {
        guard let url = Bundle.main.url(forResource: "CountryBoundaries", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let countries = try? JSONDecoder().decode([AtlasCountry].self, from: data) else {
            return []
        }
        return countries
    }()

    static let byCode = Dictionary(uniqueKeysWithValues: countries.map { ($0.code, $0) })

    private struct Boundary: Sendable {
        let code: String
        let rings: [[[Double]]]
        let longitude: ClosedRange<Double>
        let latitude: ClosedRange<Double>

        func contains(longitude x: Double, latitude y: Double) -> Bool {
            guard longitude.contains(x), latitude.contains(y), let outer = rings.first,
                  Self.contains(x, y, in: outer) else { return false }
            return !rings.dropFirst().contains { Self.contains(x, y, in: $0) }
        }

        private static func contains(_ x: Double, _ y: Double, in ring: [[Double]]) -> Bool {
            var inside = false
            for (a, b) in zip(ring, ring.dropFirst()) where (a[1] > y) != (b[1] > y) {
                if x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0] {
                    inside.toggle()
                }
            }
            return inside
        }
    }

    private static let boundaries: [Boundary] = countries.flatMap { country in
        country.polygons.compactMap { rings in
            guard let outer = rings.first,
                  let west = outer.map({ $0[0] }).min(), let east = outer.map({ $0[0] }).max(),
                  let south = outer.map({ $0[1] }).min(), let north = outer.map({ $0[1] }).max() else { return nil }
            return Boundary(code: country.code, rings: rings, longitude: west...east, latitude: south...north)
        }
    }

    static func countryCode(latitude: Double, longitude: Double) -> String? {
        boundaries.first { $0.contains(longitude: longitude, latitude: latitude) }?.code
    }
}
