import SwiftUI

struct TravelHistoryTab: View {
    @EnvironmentObject private var auth: AuthStore

    var body: some View {
        TravelHistoryView(accountID: auth.userID)
            .id(auth.userID)
    }
}

private struct TravelHistoryView: View {
    let accountID: String?
    @StateObject private var store: TravelHistoryStore
    @StateObject private var savedPlaces = VisitedStore()
    @State private var filterYear: Int?
    @State private var editing: TravelVisit?
    @State private var deleting: TravelVisit?
    @State private var showPhotoImport = false
    @State private var selection: AtlasCountry?
    @State private var shareImage: Image?
    @State private var shareFailed = false

    private let yearNow = TravelVisit.calendar.component(.year, from: Date())

    init(accountID: String?) {
        self.accountID = accountID
        _store = StateObject(wrappedValue: TravelHistoryStore(accountID: accountID))
    }

    private var datedVisits: [TravelVisit] {
        store.history.visits.filter { visit in
            guard let filterYear else { return true }
            return visit.year <= filterYear && TravelVisit.calendar.component(.year, from: visit.end) >= filterYear
        }
    }

    private var totals: [String: Int] {
        TravelVisit.totals(datedVisits, year: filterYear)
    }

    private var countries: [String] {
        var codes = Set(totals.keys)
        for place in savedPlaces.visited where filterYear == nil || place.year == filterYear {
            codes.insert(place.countryCode.uppercased())
        }
        let daysByCode = totals
        return codes.sorted { left, right in
            let leftDays = daysByCode[left, default: 0]
            let rightDays = daysByCode[right, default: 0]
            if leftDays != rightDays { return leftDays > rightDays }
            return name(left).localizedStandardCompare(name(right)) == .orderedAscending
        }
    }

    private var years: [Int] {
        let visitYears = store.history.visits.flatMap { visit in
            visit.year...TravelVisit.calendar.component(.year, from: visit.end)
        }
        let savedYears = savedPlaces.visited.compactMap(\.year)
        return Set(visitYears + savedYears + [yearNow]).sorted(by: >)
    }

    var body: some View {
        NavigationStack {
            List {
                mapSection
                Section("Plan a destination") {
                    NavigationLink { DestinationBrowser(store: store) } label: {
                        Label("Country guide", systemImage: "globe")
                    }
                    NavigationLink { DestinationListsView(store: store) } label: {
                        Label("Destination lists", systemImage: "bookmark")
                    }
                    NavigationLink { PassportOriginsView(store: store) } label: {
                        Label("Passport origins", systemImage: "person.text.rectangle")
                    }
                }
                if !countries.isEmpty { countrySection }
                historySection
                if accountID != nil {
                    Section("Friends") {
                        NavigationLink {
                            TravelFriendsView(
                                destinations: countriesForSharing
                            )
                        } label: {
                            Label("Travel friends", systemImage: "person.2")
                        }
                    }
                    Section {
                        NavigationLink("Places saved to your account") {
                            VisitedPlacesView(store: savedPlaces)
                        }
                        if let error = savedPlaces.errorMessage { Text(error).foregroundStyle(.secondary) }
                    } footer: {
                        Text("Dated visits, saved destinations and passport origins are kept on this device.")
                    }
                }
                if let error = store.error { Text(error).foregroundStyle(.red) }
            }
            .navigationTitle("Travel history")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        Button("Log a visit", systemImage: "plus", action: add)
                        Button("Import from Photos", systemImage: "photo.on.rectangle") { showPhotoImport = true }
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel("Add travel history")
                }
            }
            .sheet(item: $editing) { TravelVisitEditor(store: store, visit: $0) }
            .sheet(isPresented: $showPhotoImport) { PhotoTravelImportView(store: store) }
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
            .confirmationDialog("Delete this visit?", isPresented: Binding(
                get: { deleting != nil },
                set: { if !$0 { deleting = nil } }
            ), presenting: deleting) { visit in
                Button("Delete visit", role: .destructive) { store.delete(visit.id) }
            }
            .alert("Couldn't create your share card", isPresented: $shareFailed) {
                Button("OK", role: .cancel) {}
            }
            .task {
                if accountID != nil { await savedPlaces.load() }
            }
        }
    }

    private var mapSection: some View {
        Section {
            Picker("Year", selection: $filterYear) {
                Text("All time").tag(nil as Int?)
                ForEach(years, id: \.self) { year in
                    Text(year.formatted(.number.grouping(.never))).tag(Optional(year))
                }
            }
            .onChange(of: filterYear) { shareImage = nil }
            TravelMap(visited: Set(countries)) { selection = $0 }
                .listRowInsets(EdgeInsets(top: 8, leading: 8, bottom: 8, trailing: 8))

            LabeledContent("Destinations", value: countries.count.formatted())
            let regions = Set(countries.compactMap { CountryAtlas.byCode[$0]?.region })
            if !regions.isEmpty {
                LabeledContent("World regions", value: regions.count.formatted())
            }
            LabeledContent("Logged travel days", value: loggedDays.formatted())

            if !datedVisits.isEmpty {
                NavigationLink("Travel calendar") {
                    TravelRecapCalendar(visits: datedVisits, initialYear: filterYear)
                }
            }

            if !countries.isEmpty {
                if let shareImage {
                    ShareLink(item: shareImage, preview: SharePreview("My travel map", image: shareImage)) {
                        Label("Share image", systemImage: "square.and.arrow.up")
                    }
                } else {
                    Button("Make a share card", systemImage: "square.and.arrow.up", action: makeShareCard)
                }
            }
        } header: {
            Text("Your world map")
        } footer: {
            Text("Tap a country on the map or open the country guide. Map data from Natural Earth.")
        }
        .onChange(of: countries) { shareImage = nil }
        .onChange(of: datedVisits) { shareImage = nil }
    }

    private var countrySection: some View {
        Section("Destinations visited") {
            ForEach(countries, id: \.self) { code in
                if let country = CountryAtlas.byCode[code] {
                    NavigationLink { DestinationDetails(country: country, store: store) } label: {
                        countryRow(code)
                    }
                } else {
                    countryRow(code)
                }
            }
        }
    }

    private func countryRow(_ code: String) -> some View {
        HStack {
            if let country = CountryAtlas.byCode[code] {
                CountryTitle(country: country)
            } else {
                Text(name(code))
            }
            if let days = totals[code] {
                Spacer()
                Text("\(days) \(days == 1 ? "day" : "days")")
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var historySection: some View {
        Section("Visit timeline") {
            if datedVisits.isEmpty {
                Text(filterYear == nil ? "Log a visit or scan your photos to start your timeline." : "No dated visits this year.")
                    .foregroundStyle(.secondary)
            }
            ForEach(datedVisits.sorted(by: { $0.start > $1.start })) { visit in
                Button { editing = visit } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(([visit.city, visit.region, name(visit.countryCode)].filter { !$0.isEmpty }).joined(separator: ", "))
                            .foregroundStyle(.primary)
                        Text(visit.dates)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
                .swipeActions(allowsFullSwipe: false) {
                    Button("Delete", systemImage: "trash", role: .destructive) { deleting = visit }
                }
            }
            Button("Log a visit", systemImage: "plus", action: add)
            Button("Import from Photos", systemImage: "photo.on.rectangle") { showPhotoImport = true }
        }
    }

    private func name(_ code: String) -> String {
        CountryAtlas.byCode[code]?.displayName ?? CountryOption.name(for: code)
    }

    private func add() {
        let today = TravelVisit.calendar.startOfDay(for: Date())
        editing = TravelVisit(countryCode: "", start: today, end: today)
    }

    private func makeShareCard() {
        let renderer = ImageRenderer(content: TravelShareCard(countryCodes: Set(countries), dayCount: loggedDays))
        renderer.proposedSize = ProposedViewSize(width: 480, height: nil)
        renderer.scale = 2
        if let image = renderer.uiImage {
            shareImage = Image(uiImage: image)
        } else {
            shareFailed = true
        }
    }

    private var countriesForSharing: [FriendTravelShare.Destination] {
        let totals = TravelVisit.totals(store.history.visits, year: nil)
        let codes = Set(totals.keys).union(savedPlaces.visited.map { $0.countryCode.uppercased() })
        return codes.sorted().map { .init(country: $0, days: totals[$0, default: 0]) }
    }

    private var loggedDays: Int {
        TravelVisit.distinctDays(datedVisits, year: filterYear)
    }
}
