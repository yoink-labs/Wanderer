import MapKit

/// Scheduled route illustration. No live positions or extra status lookups.
struct FlightPath: Identifiable {
    let id: UUID
    let origin: String
    let destination: String
    let points: [CLLocationCoordinate2D]

    // Public-domain IATA coordinates from https://ourairports.com/data/
    private static let airports: [String: [Double]] = {
        guard let url = Bundle.main.url(forResource: "airportCoordinates", withExtension: "json"),
              let data = try? Data(contentsOf: url) else { return [:] }
        return (try? JSONDecoder().decode([String: [Double]].self, from: data)) ?? [:]
    }()

    private static let zones: [String: String] = {
        guard let url = Bundle.main.url(forResource: "airportZones", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let groups = try? JSONDecoder().decode([String: String].self, from: data) else { return [:] }
        var result: [String: String] = [:]
        for (zone, codes) in groups {
            for code in codes.split(separator: " ") { result[String(code)] = zone }
        }
        return result
    }()

    func departureDay(_ date: Date, fallback: String) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: Self.zones[origin] ?? fallback)
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }

    private static func code(_ location: String?) -> String? {
        let value = location?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if value.count == 3 { return value.uppercased() }
        if let match = value.firstMatch(of: #/\(([A-Z]{3})\)/#) { return String(match.1) }
        return value.firstMatch(of: #/^([A-Z]{3})\b/#).map { String($0.1) }
    }

    static func airportPoint(_ label: String) -> CLLocationCoordinate2D? {
        guard let code = code(label), let pair = airports[code] else { return nil }
        return CLLocationCoordinate2D(latitude: pair[0], longitude: pair[1])
    }

    init?(_ booking: ReservationRecord, status: FlightStatusRecord? = nil) {
        guard booking.type == .flight else { return nil }
        let route = booking.title.firstMatch(of: #/\b([A-Z]{3})\s*(?:→|->|–|-|to)\s*([A-Z]{3})\b/#)
        guard let from = Self.code(status?.departure.airport) ?? Self.code(booking.startLocation) ?? route.map({ String($0.1) }),
              let to = Self.code(status?.arrival.airport) ?? Self.code(booking.endLocation) ?? route.map({ String($0.2) }),
              from != to, let start = Self.airports[from], let end = Self.airports[to] else { return nil }
        id = booking.id
        origin = from
        destination = to
        let endpoints = [CLLocationCoordinate2D(latitude: start[0], longitude: start[1]),
                         CLLocationCoordinate2D(latitude: end[0], longitude: end[1])]
        let arc = MKGeodesicPolyline(coordinates: endpoints, count: 2)
        guard arc.pointCount > 1 else { return nil }
        points = (0..<arc.pointCount).map { arc.points()[$0].coordinate }
    }

    func position(at progress: Double) -> (coordinate: CLLocationCoordinate2D, heading: Double) {
        let offset = progress * Double(points.count - 1)
        let i = min(Int(offset), points.count - 2)
        let a = MKMapPoint(points[i]), b = MKMapPoint(points[i + 1])
        let width = MKMapRect.world.width
        var dx = b.x - a.x
        if abs(dx) > width / 2 { dx += dx > 0 ? -width : width }
        let dy = b.y - a.y
        let t = offset - Double(i)
        let x = (a.x + t * dx + width).truncatingRemainder(dividingBy: width)
        return (MKMapPoint(x: x, y: a.y + t * dy).coordinate, atan2(dy, dx))
    }
}
