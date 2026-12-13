import SwiftUI

struct DestinationBrowser: View {
    @ObservedObject var store: TravelHistoryStore
    var title = "Country guide"
    var listID: ListID?

    enum ListID {
        case saved
        case custom(UUID)
    }
    @State private var search = ""

    private static let catalog = CountryAtlas.countries.sorted {
        $0.displayName.localizedStandardCompare($1.displayName) == .orderedAscending
    }

    private var listedCountries: Set<String>? {
        switch listID {
        case nil: return nil
        case .saved: return store.history.wishlist
        case .custom(let id): return store.history.lists?.first { $0.id == id }?.destinations ?? []
        }
    }

    private var countries: [AtlasCountry] {
        let listedCountries = listedCountries
        return Self.catalog.filter {
            (listedCountries?.contains($0.code) ?? true) &&
                (search.isEmpty || $0.displayName.localizedStandardContains(search) ||
                 $0.region.localizedStandardContains(search) || $0.code.caseInsensitiveCompare(search) == .orderedSame)
        }
    }

    var body: some View {
        List(countries) { country in
            NavigationLink {
                DestinationDetails(country: country, store: store)
            } label: {
                CountryTitle(country: country)
            }
        }
        .overlay {
            if countries.isEmpty {
                ContentUnavailableView(
                    search.isEmpty ? "No saved destinations" : "No matching destinations",
                    systemImage: search.isEmpty ? "bookmark" : "magnifyingglass"
                )
            }
        }
        .searchable(text: $search, prompt: "Country, territory or region")
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct CountryTitle: View {
    let country: AtlasCountry

    var body: some View {
        Label {
            Text(country.displayName)
        } icon: {
            if country.code.count == 2 {
                Text(CountryOption.emojiFlag(country.code))
            } else {
                Image(systemName: "globe")
            }
        }
    }
}

struct DestinationDetailsSheet: View {
    let country: AtlasCountry
    let store: TravelHistoryStore
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            DestinationDetails(country: country, store: store)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                    }
                }
        }
    }
}

struct DestinationDetails: View {
    let country: AtlasCountry
    @ObservedObject var store: TravelHistoryStore
    @AppStorage("wanderer.units") private var units = "Metric"
    @State private var editing: TravelVisit?
    @State private var weather: WeatherService.Snapshot?
    @State private var weatherLoading = false
    @State private var weatherError = false
    @State private var weatherTask: Task<Void, Never>?

    private var currencyCode: String? {
        guard country.code.count == 2,
              let code = Locale(identifier: "en_\(country.code)").currency?.identifier,
              code != "XXX" else { return nil }
        return code
    }

    var body: some View {
        List {
            Section {
                Button {
                    let today = TravelVisit.calendar.startOfDay(for: Date())
                    editing = TravelVisit(countryCode: country.code, start: today, end: today)
                } label: {
                    Label("Log a visit", systemImage: "plus.circle.fill")
                }
                ForEach(store.history.visits.filter { $0.countryCode == country.code }
                    .sorted { $0.start > $1.start }) { visit in
                    Button { editing = visit } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(visit.locationName).font(.headline)
                            Text(visit.dates).font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                }
            } header: {
                Text("Your visits · All time")
            }
            Section("Country information") {
                LabeledContent("Region", value: country.region)
                if let capital = country.capital {
                    LabeledContent("Capital", value: capital.name)
                    if let timezone = capital.timezone, TimeZone(identifier: timezone) != nil {
                        LabeledContent("Capital time zone", value: timezone.replacingOccurrences(of: "_", with: " "))
                    }
                }
                if let currencyCode {
                    LabeledContent("Currency", value: Locale.current.localizedString(forCurrencyCode: currencyCode) ?? currencyCode)
                }
                Button {
                    store.toggleWish(country.code)
                } label: {
                    if store.history.wishlist.contains(country.code) {
                        Label("Remove from saved destinations", systemImage: "bookmark.slash")
                    } else {
                        Label("Save destination", systemImage: "bookmark")
                    }
                }
            }

            if let lists = store.history.lists, !lists.isEmpty {
                Section("Destination lists") {
                    ForEach(lists) { list in
                        Toggle(list.name, isOn: Binding(
                            get: { list.destinations.contains(country.code) },
                            set: { _ in store.toggleListCountry(country.code, listID: list.id) }
                        ))
                    }
                }
            }

            if let capital = country.capital {
                Section {
                    if let weather {
                        let value = Measurement(value: weather.temperature, unit: UnitTemperature.celsius)
                            .converted(to: units.lowercased() == "imperial" ? .fahrenheit : .celsius)
                        Label {
                            Text("\(value.value.formatted(.number.precision(.fractionLength(0))))\(value.unit.symbol) · \(WeatherService.summary(for: weather.code))")
                        } icon: {
                            Image(systemName: WeatherService.symbol(for: weather.code))
                        }
                    }
                    if weatherLoading {
                        ProgressView("Loading weather…")
                    } else {
                        Button(weather == nil ? "Check current weather" : "Refresh weather") { loadWeather(capital) }
                    }
                    if weatherError { Text("Weather is unavailable. Try again.").foregroundStyle(.secondary) }
                } header: {
                    Text("Weather in \(capital.name)")
                } footer: {
                    Link("Weather data by Open-Meteo", destination: URL(string: "https://open-meteo.com/")!)
                }
            }

            Section {
                if !store.history.passports.isEmpty {
                    LabeledContent("Passport origins", value: store.history.passports.map { CountryOption.name(for: $0) }.sorted().joined(separator: ", "))
                }
                Link(destination: URL(string: "https://www.iata.org/travel-centre")!) {
                    Label("Check entry requirements with IATA", systemImage: "arrow.up.right.square")
                }
            } header: {
                Text("Entry requirements")
            } footer: {
                Text("Select your passport origin, destination and travel dates in the IATA Travel Centre.")
            }
            if let error = store.error { Text(error).foregroundStyle(.red) }
        }
        .navigationTitle(country.displayName)
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $editing) { TravelVisitEditor(store: store, visit: $0) }
        .onDisappear { weatherTask?.cancel() }
    }

    private func loadWeather(_ capital: AtlasCountry.Capital) {
        weatherLoading = true
        weatherError = false
        weatherTask = Task {
            defer { weatherLoading = false }
            do {
                let snapshot = try await WeatherService.current(latitude: capital.latitude, longitude: capital.longitude)
                try Task.checkCancellation()
                weather = snapshot
            } catch {
                if !Task.isCancelled { weatherError = true }
            }
        }
    }
}

struct PassportOriginsView: View {
    @ObservedObject var store: TravelHistoryStore
    @State private var search = ""

    var body: some View {
        List {
            Section {
                ForEach(CountryOption.all.filter { search.isEmpty || $0.name.localizedStandardContains(search) }) { option in
                    Toggle("\(option.flag) \(option.name)", isOn: Binding(
                        get: { store.history.passports.contains(option.code) },
                        set: { _ in store.togglePassport(option.code) }
                    ))
                }
            } header: {
                Text("Issuing countries")
            } footer: {
                Text("Save the countries that issued your passports. Wanderer stores no passport numbers or documents.")
            }
        }
        .searchable(text: $search, prompt: "Find a country")
        .navigationTitle("Passport origins")
        .navigationBarTitleDisplayMode(.inline)
    }
}
