import SwiftUI

struct TravelMap: View {
    let visited: Set<String>
    var onSelect: ((AtlasCountry) -> Void)?

    private static let paths: [(String, Path)] = CountryAtlas.countries.map { country in
        let path = Path { path in
            for polygon in country.polygons {
                for ring in polygon where !ring.isEmpty {
                    path.move(to: project(ring[0]))
                    for sample in ring.dropFirst() { path.addLine(to: project(sample)) }
                    path.closeSubpath()
                }
            }
        }
        return (country.code, path)
    }

    private static func project(_ point: [Double]) -> CGPoint {
        CGPoint(x: (point[0] + 180) / 360, y: (90 - point[1]) / 180)
    }

    var body: some View {
        Canvas { context, size in
            context.scaleBy(x: size.width, y: size.height)
            for (code, path) in Self.paths {
                let color = visited.contains(code) ? WandererTheme.coral : .white.opacity(0.24)
                context.fill(path, with: .color(color), style: FillStyle(eoFill: true))
            }
        }
        .aspectRatio(2, contentMode: .fit)
        .background(WandererTheme.charcoal)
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
            Label("Wanderer", systemImage: "suitcase")
                .font(.system(.headline, design: .rounded, weight: .bold))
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
