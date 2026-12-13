import MapKit
import SwiftUI

struct TravelMap: View {
    let visited: Set<String>
    var cities: Set<CountryAtlas.City> = []
    var onSelect: ((AtlasCountry) -> Void)?

    private static let paths: [(String, Path, Color)] = CountryAtlas.countries.map { country in
        let path = Path { path in
            for polygon in country.polygons {
                for ring in polygon where !ring.isEmpty {
                    path.move(to: project(ring[0]))
                    for sample in ring.dropFirst() { path.addLine(to: project(sample)) }
                    path.closeSubpath()
                }
            }
        }
        return (country.code, path, tint(country.region))
    }

    private static func project(_ point: [Double]) -> CGPoint {
        CGPoint(x: (point[0] + 180) / 360, y: (90 - point[1]) / 180)
    }

    private static func tint(_ region: String) -> Color {
        let hex: UInt32 = switch region {
        case "Northern America": 0x96D7C0
        case "Caribbean", "Central America", "South America": 0xB6DB91
        case "Eastern Asia", "Central Asia", "South-Eastern Asia": 0xF2B4A0
        case "Southern Asia", "Western Asia": 0xEDCA97
        case "Northern Africa", "Eastern Africa", "Western Africa", "Middle Africa", "Southern Africa": 0xF3D89F
        case "Northern Europe", "Southern Europe", "Eastern Europe", "Western Europe": 0xC5BFEA
        case "Antarctica": 0xE1F3FA
        default: 0x92CFDA
        }
        return Color(hex: hex)
    }

    var body: some View {
        Canvas { context, size in
            var globe = context
            globe.scaleBy(x: size.width, y: size.height)
            let pixel = 1 / size.width
            var grid = Path()
            for index in 1..<12 {
                let x = CGFloat(index) / 12
                grid.move(to: CGPoint(x: x, y: 0))
                grid.addLine(to: CGPoint(x: x, y: 1))
            }
            for index in 1..<6 {
                let y = CGFloat(index) / 6
                grid.move(to: CGPoint(x: 0, y: y))
                grid.addLine(to: CGPoint(x: 1, y: y))
            }
            globe.stroke(grid, with: .color(.white.opacity(0.18)), lineWidth: pixel)
            for (code, path, tint) in Self.paths {
                globe.fill(path, with: .color(visited.contains(code) ? WandererTheme.route : tint),
                           style: FillStyle(eoFill: true))
                globe.stroke(path, with: .color(.white.opacity(0.82)), lineWidth: pixel * 0.65)
            }
            for (code, path, _) in Self.paths where visited.contains(code) {
                globe.stroke(path, with: .color(WandererTheme.charcoal), lineWidth: pixel * 1.4)
            }
            for city in cities {
                let point = Self.project([city.longitude, city.latitude])
                let dot = Path(ellipseIn: CGRect(x: point.x * size.width - 3.5,
                                                 y: point.y * size.height - 3.5, width: 7, height: 7))
                context.fill(dot, with: .color(WandererTheme.charcoal))
                context.stroke(dot, with: .color(.white), lineWidth: 1.5)
            }
        }
        .aspectRatio(2, contentMode: .fit)
        .background(LinearGradient(colors: [Color(hex: 0x306987), Color(hex: 0x429DAA)],
                                   startPoint: .topLeading, endPoint: .bottomTrailing))
        .clipShape(.rect(cornerRadius: 14))
        .contentShape(.rect)
        .overlay {
            if let onSelect {
                GeometryReader { proxy in
                    Color.clear
                        .contentShape(.rect)
                        .gesture(SpatialTapGesture().onEnded { event in
                            let longitude = Double(event.location.x / proxy.size.width) * 360 - 180
                            let latitude = 90 - Double(event.location.y / proxy.size.height) * 180
                            if let code = CountryAtlas.countryCode(latitude: latitude, longitude: longitude),
                               let country = CountryAtlas.byCode[code] {
                                onSelect(country)
                            }
                        })
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("World map with visited destinations highlighted")
    }
}

struct TravelShareCard: View {
    let countryCodes: Set<String>
    let dayCount: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 8) {
                WandererMark(size: 34)
                Text("Wanderer").font(.system(.title3, design: .serif, weight: .bold))
            }
            Text("My travel map")
                .font(.system(.largeTitle, design: .serif, weight: .bold))
            TravelMap(visited: countryCodes)
            Text("\(countryCodes.count) destinations · \(dayCount) logged travel days")
                .font(.system(.body, design: .rounded, weight: .semibold))
        }
        .padding(24)
        .foregroundStyle(.white)
        .background(WandererTheme.charcoal)
        .environment(\.colorScheme, .dark)
    }
}

/// The overview stays entirely local. Only this detailed, user-opened map uses Apple Maps.
struct HistoryDetailMap: View {
    let countries: [String]
    let visits: [TravelVisit]
    let year: Int?
    @ObservedObject var store: TravelHistoryStore
    @State private var position: MapCameraPosition = .automatic
    @State private var focused: CountryAtlas.City?
    @State private var selection: AtlasCountry?
    @Environment(\.dismiss) private var dismiss

    private var cityVisits: [CountryAtlas.City: [TravelVisit]] {
        var result: [CountryAtlas.City: [TravelVisit]] = [:]
        for visit in visits {
            if let city = CountryAtlas.city(for: visit) {
                result[city, default: []].append(visit)
            }
        }
        return result
    }

    private func zoom(to city: CountryAtlas.City) {
        focused = city
        position = .region(MKCoordinateRegion(center: city.coordinate,
                                             latitudinalMeters: 24_000, longitudinalMeters: 24_000))
    }

    private func reset() {
        focused = nil
        position = countries.isEmpty ? .rect(.world) : .automatic
    }

    var body: some View {
        let grouped = cityVisits
        let cities = grouped.keys.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        return NavigationStack {
            MapReader { reader in
                Map(position: $position) {
                    ForEach(countries, id: \.self) { code in
                        if let country = CountryAtlas.byCode[code] {
                            ForEach(country.polygons.indices, id: \.self) { index in
                                MapPolygon(Self.polygon(country.polygons[index]))
                                    .foregroundStyle(WandererTheme.route.opacity(0.17))
                                    .stroke(WandererTheme.accentText, lineWidth: 1)
                            }
                        }
                    }
                    ForEach(cities, id: \.self) { city in
                        Annotation(city.name, coordinate: city.coordinate) {
                            Button { selection = CountryAtlas.byCode[city.code] } label: {
                                Image(systemName: "mappin.circle.fill")
                                    .font(.title)
                                    .symbolRenderingMode(.palette)
                                    .foregroundStyle(.white, WandererTheme.charcoal)
                                    .background(.white, in: Circle())
                                    .frame(width: 44, height: 44)
                                    .contentShape(.circle)
                            }
                            .accessibilityLabel(city.name)
                        }
                    }
                }
                .mapStyle(.standard(elevation: .realistic, pointsOfInterest: .excludingAll))
                .onAppear {
                    if let recent = visits.sorted(by: { $0.end > $1.end }).lazy.compactMap(CountryAtlas.city(for:)).first {
                        zoom(to: recent)
                    } else {
                        reset()
                    }
                }
                .onTapGesture { point in
                    guard let coordinate = reader.convert(point, from: .local),
                          let code = CountryAtlas.countryCode(latitude: coordinate.latitude, longitude: coordinate.longitude)
                    else { return }
                    selection = CountryAtlas.byCode[code]
                }
                .safeAreaInset(edge: .bottom) {
                    VStack(spacing: 8) {
                        if let focused, let entries = grouped[focused] {
                            let days = TravelVisit.distinctDays(entries, year: year)
                            Button {
                                selection = CountryAtlas.byCode[focused.code]
                            } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(entries[0].locationName)
                                            .wandererHeading(.section)
                                        Text("\(entries.count) \(entries.count == 1 ? "visit" : "visits") · \(days) \(days == 1 ? "day" : "days")")
                                            .font(.subheadline)
                                            .foregroundStyle(WandererTheme.muted)
                                    }
                                    Spacer()
                                    Image(systemName: "chevron.right")
                                }
                                .multilineTextAlignment(.leading)
                                .padding(.horizontal)
                                .foregroundStyle(WandererTheme.ink)
                            }
                        } else {
                            Text("Tap a country to see or log visits")
                                .font(.footnote.weight(.medium))
                        }
                        if !countries.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack {
                                    ForEach(cities, id: \.self) { city in
                                        Button {
                                            zoom(to: city)
                                        } label: {
                                            Label(city.name, systemImage: "mappin")
                                        }
                                        .tint(focused == city ? WandererTheme.sea : WandererTheme.muted)
                                        .accessibilityHint("Zoom to city")
                                    }
                                    ForEach(countries, id: \.self) { code in
                                        Button(AtlasCountry.name(for: code)) {
                                            selection = CountryAtlas.byCode[code]
                                        }
                                    }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.large)
                                .padding(.horizontal)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                    .background(.regularMaterial)
                }
            }
            .navigationTitle("Travel map")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Fit map", systemImage: "arrow.up.left.and.arrow.down.right", action: reset)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .sheet(item: $selection) { country in
                NavigationStack {
                    DestinationDetails(country: country, store: store)
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Done") { selection = nil }
                            }
                        }
                }
            }
        }
    }

    private static func polygon(_ rings: [[[Double]]]) -> MKPolygon {
        func coordinates(_ ring: [[Double]]) -> [CLLocationCoordinate2D] {
            ring.map { CLLocationCoordinate2D(latitude: $0[1], longitude: $0[0]) }
        }
        let holes = rings.dropFirst().map { MKPolygon(coordinates: coordinates($0), count: $0.count) }
        let outer = coordinates(rings[0])
        return MKPolygon(coordinates: outer, count: outer.count, interiorPolygons: holes)
    }
}

private extension CountryAtlas.City {
    var coordinate: CLLocationCoordinate2D {
        CLLocationCoordinate2D(latitude: latitude, longitude: longitude)
    }
}
