import MapKit
import SwiftUI

/// A location can still appear in the index before it has a usable map pin.
struct TripMapLocation: Identifiable {
    let id: String
    let dayID: UUID?
    let name: String
    let label: String
    let symbol: String
    let point: CLLocationCoordinate2D?
    let bookingPin: Bool
    var number: Int?

    var lookupKey: String { id + "|" + label }

    static func resolve(_ label: String, places: [PlaceRecord]) -> CLLocationCoordinate2D? {
        let parts = label.components(separatedBy: ",").map { $0.trimmingCharacters(in: .whitespaces) }
        if parts.count == 2, let lat = Double(parts[0]), let lng = Double(parts[1]) {
            let point = CLLocationCoordinate2D(latitude: lat, longitude: lng)
            if CLLocationCoordinate2DIsValid(point) { return point }
        }
        guard !label.isEmpty else { return nil }
        var match: CLLocationCoordinate2D?
        for place in places {
            guard let point = place.mapCoordinate,
                  [place.name, place.address].contains(where: {
                      $0?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == label.lowercased()
                  }) else { continue }
            if let match, match.latitude != point.latitude || match.longitude != point.longitude { return nil }
            match = point
        }
        return match
    }

    static func build(
        places: [PlaceRecord], bookings: [ReservationRecord], days: [TripDayRecord],
        flights: [FlightPath], zone: String, personal: [String: CLLocationCoordinate2D]
    ) -> [Self] {
        var rows: [Self] = []
        func append(_ id: String, day: UUID?, name: String, label: String, symbol: String,
                    point: CLLocationCoordinate2D?, booking: Bool) {
            let coordinate = point ?? personal[id + "|" + label] ?? resolve(label, places: places)
            rows.append(Self(id: id, dayID: day, name: name, label: label, symbol: symbol,
                             point: coordinate, bookingPin: booking))
        }
        var number = 0
        for place in places where place.category != .note || place.address != nil || place.mapCoordinate != nil {
            let address = place.address?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            append(place.id.uuidString, day: place.dayId, name: place.name, label: address.isEmpty ? place.name : address,
                   symbol: "mappin", point: place.mapCoordinate, booking: false)
            number += 1
            rows[rows.count - 1].number = number
        }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: zone)
        formatter.dateFormat = "yyyy-MM-dd"
        for booking in bookings {
            let path = flights.first { $0.id == booking.id }
            let from = path?.origin ?? booking.startLocation?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let to = path?.destination ?? booking.endLocation?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let symbol: String = switch booking.type {
            case .flight: "airplane"
            case .lodging: "bed.double.fill"
            case .restaurant: "fork.knife"
            case .car: "car.fill"
            case .train: "tram.fill"
            case .other: "ticket.fill"
            }
            for end in [false, true] {
                if end && (to.isEmpty || from == to) { continue }
                if !end && from.isEmpty && !to.isEmpty { continue }
                let label = end ? to : from.isEmpty ? booking.title : from
                let date = end && path == nil ? booking.parsedEnd ?? booking.parsedStart : booking.parsedStart
                let dateKey = date.map { path?.departureDay($0, fallback: zone) ?? formatter.string(from: $0) }
                let day = days.first { dateKey != nil && $0.date == dateKey }?.id
                let suffix = !from.isEmpty && !to.isEmpty && from != to ? (end ? " · To" : " · From") : ""
                let airport = booking.type == .flight || booking.type == .car ? FlightPath.airportPoint(label) : nil
                append(booking.id.uuidString + (end ? ".end" : ".start"), day: day, name: booking.title + suffix,
                       label: label, symbol: symbol, point: airport, booking: path == nil)
            }
        }
        let order = Dictionary(uniqueKeysWithValues: days.map { ($0.id, $0.dayIndex) })
        return rows.sorted { ($0.dayID.flatMap { order[$0] } ?? .max) < ($1.dayID.flatMap { order[$0] } ?? .max) }
    }
}

struct TripLocationList: View {
    let rows: [TripMapLocation]
    let days: [TripDayRecord]
    let personal: [String: CLLocationCoordinate2D]
    let select: (TripMapLocation, CLLocationCoordinate2D) -> Void
    let setPin: (TripMapLocation, CLLocationCoordinate2D?) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List(rows) { row in
                HStack {
                    if let point = row.point {
                        Button { select(row, point) } label: { label(row) }
                            .buttonStyle(.borderless)
                        if personal[row.lookupKey] != nil {
                            Button("Clear pin") { setPin(row, nil) }.buttonStyle(.borderless)
                        }
                    } else {
                        NavigationLink {
                            LocateStop(row: row) { point in
                                setPin(row, point)
                                select(row, point)
                            }
                        } label: { label(row) }
                    }
                }
            }
            .navigationTitle("Stops and locations")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
        }
    }

    private func label(_ row: TripMapLocation) -> some View {
        HStack {
            if let number = row.number {
                Text(String(number)).font(.caption.bold()).foregroundStyle(WandererTheme.charcoal)
                    .frame(width: 28, height: 28).background(WandererTheme.route, in: Circle())
            } else {
                Image(systemName: row.symbol).frame(width: 28)
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(row.name).font(.headline)
                let day = days.first { $0.id == row.dayID }.map { "Day \($0.dayIndex + 1)" } ?? "Unscheduled"
                Text(row.name == row.label ? day : "\(day) · \(row.label)").font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            if row.point == nil { Text("Locate").font(.subheadline) }
        }
        .contentShape(Rectangle())
    }
}

private struct LocateStop: View {
    let row: TripMapLocation
    let select: (CLLocationCoordinate2D) -> Void
    @State private var query = ""
    @State private var hits: [MapSearchResult] = []
    @State private var busy = false
    @State private var message = ""

    var body: some View {
        List {
            Section {
                TextField("Address or coordinates", text: $query)
                    .onSubmit(search)
                    .disabled(busy)
                    .onChange(of: query) { hits = []; message = "" }
                Button("Find on map", action: search).disabled(busy || query.isEmpty)
                if busy { ProgressView() }
                if !message.isEmpty { Text(message) }
            } footer: {
                Text("Pins you choose stay on your map while this trip is open.")
            }
            ForEach(hits) { hit in
                Button { select(hit.coordinate) } label: {
                    VStack(alignment: .leading) {
                        Text(hit.name)
                        if let address = hit.address { Text(address).font(.caption) }
                    }
                }
            }
        }
        .navigationTitle(row.name)
        .onAppear { query = row.label }
    }

    private func search() {
        guard !busy, !query.isEmpty else { return }
        if let point = TripMapLocation.resolve(query, places: []) { select(point); return }
        busy = true
        message = ""
        hits = []
        Task {
            defer { busy = false }
            do {
                hits = try await MapSearchService.search(query, near: nil)
                if hits.isEmpty { message = "No matches. Try adding the city." }
            } catch { message = error.localizedDescription }
        }
    }
}
