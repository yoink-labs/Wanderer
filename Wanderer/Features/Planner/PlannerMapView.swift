import MapKit
import SwiftUI

extension PlaceRecord {
    /// The place's location bridged to MapKit, or `nil` when it has no pin yet.
    var mapCoordinate: CLLocationCoordinate2D? {
        guard let coordinate else { return nil }
        let point = CLLocationCoordinate2D(latitude: coordinate.latitude, longitude: coordinate.longitude)
        return CLLocationCoordinate2DIsValid(point) ? point : nil
    }
}

/// The full-bleed itinerary map. The selected day gets numbered pins and a
/// dotted route; the rest of the trip is a quiet layer of charcoal dots.
struct PlannerMapView: View {
    let selectedPlaces: [PlaceRecord]
    let otherPlaces: [PlaceRecord]
    @Binding var cameraPosition: MapCameraPosition
    /// The stop highlighted in both the map and the itinerary.
    let focusedPlaceID: UUID?
    var flights: [FlightPath] = []
    var wholeTrip = false
    var suggestions: [PlaceRecord] = []
    var bookingPins: [TripMapLocation] = []
    @State private var selectedBooking: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var onSelectPlace: (PlaceRecord) -> Void = { _ in }
    var onRegionChange: (MKCoordinateRegion) -> Void = { _ in }

    @State private var metersPerPoint: Double = 0
    @State private var mapHeight: CGFloat = 0

    /// Stop number comes from the itinerary order, including places with no pin,
    /// so map numbers always match the list.
    private var locatedSelected: [PlannerPinItem] {
        selectedPlaces.enumerated().compactMap { index, place in
            guard let coordinate = place.mapCoordinate else { return nil }
            return PlannerPinItem(number: index + 1, place: place, coordinate: coordinate)
        }
    }

    private var locatedOthers: [PlaceRecord] {
        otherPlaces.filter { $0.mapCoordinate != nil }
    }

    private func legs(for pins: [PlannerPinItem]) -> [(start: CLLocationCoordinate2D, end: CLLocationCoordinate2D)] {
        let route = pins.filter { !wholeTrip || $0.place.dayId != nil }.map(\.coordinate)
        guard route.count > 1 else { return [] }
        return (1..<route.count).map { (route[$0 - 1], route[$0]) }
    }

    /// Pin positions, spread apart when stops overlap at the current zoom.
    private func displayCoordinates(for pins: [PlannerPinItem]) -> [String: CLLocationCoordinate2D] {
        let stops = pins.map { (id: $0.id.uuidString, coordinate: $0.coordinate) }
        let bookings = bookingPins.compactMap { row in row.point.map { (id: row.id, coordinate: $0) } }
        return PlannerGeometry.displayCoordinates(
            for: stops + bookings,
            metersPerPoint: metersPerPoint
        )
    }

    var body: some View {
        let pins = locatedSelected
        let display = displayCoordinates(for: pins)
        let trails = legs(for: pins)

        TimelineView(.animation(minimumInterval: 1.0 / 20, paused: flights.isEmpty || reduceMotion)) { tick in
            let phase = tick.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 9) / 9
            map(pins: pins, legs: trails, display: display, progress: reduceMotion ? 0.5 : phase)
        }
    }

    private func map(
        pins: [PlannerPinItem], legs: [(start: CLLocationCoordinate2D, end: CLLocationCoordinate2D)],
        display: [String: CLLocationCoordinate2D], progress: Double
    ) -> some View {
        Map(position: $cameraPosition) {
            ForEach(flights) { flight in
                MapPolyline(coordinates: flight.points)
                    .stroke(WandererTheme.ink, style: StrokeStyle(lineWidth: 2.5, lineCap: .round, dash: [1, 6]))
                Annotation(flight.origin, coordinate: flight.points[0]) {
                    Text(flight.origin).font(.caption.bold()).padding(5).background(.regularMaterial, in: Capsule())
                }.annotationTitles(.hidden)
                Annotation(flight.destination, coordinate: flight.points[flight.points.count - 1]) {
                    Text(flight.destination).font(.caption.bold()).padding(5).background(.regularMaterial, in: Capsule())
                }.annotationTitles(.hidden)
                let plane = flight.position(at: progress)
                Annotation("Flight", coordinate: plane.coordinate) {
                    Image(systemName: "airplane")
                        .rotationEffect(.radians(plane.heading))
                        .foregroundStyle(WandererTheme.charcoal)
                        .padding(6).background(WandererTheme.route, in: Circle())
                        .accessibilityLabel("Flight from \(flight.origin) to \(flight.destination)")
                }.annotationTitles(.hidden)
            }

            ForEach(suggestions) { place in
                if let coordinate = place.mapCoordinate {
                    Annotation(place.name, coordinate: coordinate) {
                        Image(systemName: "sparkles")
                            .foregroundStyle(WandererTheme.ink)
                            .padding(5)
                            .background(.thinMaterial, in: Circle())
                            .accessibilityLabel("Suggestion: \(place.name)")
                    }
                }
            }

            ForEach(locatedOthers) { place in
                if let coordinate = place.mapCoordinate {
                    Annotation("", coordinate: coordinate, anchor: .center) {
                        Circle()
                            .fill(WandererTheme.charcoal.opacity(0.28))
                            .frame(width: 7, height: 7)
                            .overlay(Circle().stroke(.white.opacity(0.7), lineWidth: 1))
                            .accessibilityHidden(true)
                    }
                    .annotationTitles(.hidden)
                }
            }

            // Routes always use exact coordinates, never the spread display ones.
            ForEach(Array(legs.enumerated()), id: \.offset) { _, leg in
                MapPolyline(coordinates: [leg.start, leg.end])
                    .stroke(
                        WandererTheme.peach.opacity(isLongTransfer(leg) ? 0.55 : 1),
                        style: StrokeStyle(
                            lineWidth: isLongTransfer(leg) ? 2 : 3,
                            lineCap: .round,
                            lineJoin: .round,
                            dash: isLongTransfer(leg) ? [2, 7] : [1, 6]
                        )
                    )
            }

            ForEach(bookingPins) { row in
                if let point = display[row.id] {
                    Annotation(row.name, coordinate: point) {
                        Button {
                            selectedBooking = selectedBooking == row.id ? nil : row.id
                        } label: {
                            Image(systemName: row.symbol)
                                .font(.subheadline.bold())
                                .foregroundStyle(WandererTheme.charcoal)
                                .frame(width: 30, height: 30)
                                .background(WandererTheme.route, in: Circle())
                                .overlay(Circle().stroke(.white, lineWidth: 2))
                                .shadow(radius: 2)
                                .overlay(alignment: .top) {
                                    if selectedBooking == row.id {
                                        PlannerPinCallout(name: row.name).offset(y: -32)
                                    }
                                }
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("\(row.name), \(row.label)")
                    }
                    .annotationTitles(.hidden)
                }
            }

            ForEach(pins) { item in
                Annotation(
                    item.place.name,
                    coordinate: display[item.place.id.uuidString] ?? item.coordinate,
                    anchor: .center
                ) {
                    Button {
                        onSelectPlace(item.place)
                    } label: {
                        PlannerMapPin(number: item.number, isSelected: focusedPlaceID == item.id)
                            .frame(width: 44, height: 44)
                            .contentShape(Circle())
                            .overlay(alignment: .top) {
                                if focusedPlaceID == item.id {
                                    PlannerPinCallout(name: item.place.name)
                                        .offset(y: -30)
                                        .allowsHitTesting(false)
                                }
                            }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Stop \(item.number), \(item.place.name), \(item.place.category.title)")
                    .accessibilityHint(focusedPlaceID == item.id ? "Opens place details" : "Highlights this stop in the itinerary")
                    .accessibilityAddTraits(focusedPlaceID == item.id ? .isSelected : [])
                }
                .annotationTitles(.hidden)
            }
        }
        .mapStyle(.standard(
            elevation: .realistic,
            pointsOfInterest: .including([.park, .nationalPark, .airport, .publicTransport, .museum, .beach]),
            showsTraffic: false
        ))
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.height
        } action: { height in
            mapHeight = height
        }
        .onMapCameraChange(frequency: .onEnd) { context in
            metersPerPoint = PlannerGeometry.metersPerPoint(for: context.region, height: mapHeight)
            onRegionChange(context.region)
        }
        .accessibilityIdentifier("planner-map")
    }

    /// A long leg is a transfer, not a walk. Dashed keeps it from reading as a
    /// road route while still showing the day's order.
    private func isLongTransfer(_ leg: (start: CLLocationCoordinate2D, end: CLLocationCoordinate2D)) -> Bool {
        PlannerGeometry.meters(from: leg.start, to: leg.end) > 3_000
    }
}

private struct PlannerPinItem: Identifiable {
    let number: Int
    let place: PlaceRecord
    let coordinate: CLLocationCoordinate2D

    var id: UUID { place.id }
}

/// Map pin in fixed Atlas colours so it reads on light and dark maps alike:
/// a marigold bead with an ink number, flipping to ink with a marigold ring
/// when selected.
private struct PlannerMapPin: View {
    let number: Int
    let isSelected: Bool

    private static let marigold = WandererTheme.route
    private static let ink = WandererTheme.charcoal

    var body: some View {
        let size: CGFloat = isSelected ? 38 : 30
        ZStack {
            Circle()
                .fill(isSelected ? Self.ink : Self.marigold)
                .overlay(Circle().strokeBorder(isSelected ? Self.marigold : .white, lineWidth: isSelected ? 3 : 2))
                .shadow(color: .black.opacity(0.3), radius: 5, x: 0, y: 2)
            Text("\(number)")
                .font(.system(size: isSelected ? 16 : 14, weight: .heavy, design: .rounded))
                .monospacedDigit()
                .minimumScaleFactor(0.6)
                .lineLimit(1)
                .foregroundStyle(isSelected ? Self.marigold : Self.ink)
                .padding(.horizontal, 3)
        }
        .frame(width: size, height: size)
        .animation(.spring(response: 0.28, dampingFraction: 0.72), value: isSelected)
    }
}

/// Name label above the highlighted pin.
private struct PlannerPinCallout: View {
    let name: String

    var body: some View {
        Text(name)
            .font(.ligga(.footnote, weight: .semibold))
            .foregroundStyle(WandererTheme.ink)
            .lineLimit(1)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(WandererTheme.card, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .shadow(color: WandererTheme.charcoal.opacity(0.18), radius: 8, x: 0, y: 3)
            .fixedSize()
            .accessibilityHidden(true)
    }
}

#Preview {
    PlannerMapView(
        selectedPlaces: [],
        otherPlaces: [],
        cameraPosition: .constant(.automatic),
        focusedPlaceID: nil
    )
}
