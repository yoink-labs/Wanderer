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
    @Environment(\.dynamicTypeSize) private var typeSize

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
            ScrollView {
                LazyVStack(alignment: .leading, spacing: LiggaSpace.l) {
                    header
                    atlasCard
                    historyActions
                    historySection
                    if !countries.isEmpty { countrySection }
                    planningSection
                    if let error = store.error ?? savedPlaces.errorMessage {
                        Text(error)
                            .font(.ligga(.footnote))
                            .foregroundStyle(WandererTheme.signal)
                    }
                }
                .padding(.horizontal, WandererTheme.gutter)
                .padding(.top, LiggaSpace.xs)
                .padding(.bottom, LiggaSpace.xl)
                .frame(maxWidth: 860)
                .frame(maxWidth: .infinity)
            }
            .background(WandererBackdrop())
            .contentMargins(.bottom, 96, for: .scrollContent)
            .toolbar(.hidden, for: .navigationBar)
            .onChange(of: filterYear) { shareImage = nil }
            .onChange(of: countries) { shareImage = nil }
            .onChange(of: datedVisits) { shareImage = nil }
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

    private var header: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: LiggaSpace.s))
            : AnyLayout(HStackLayout(alignment: .center, spacing: LiggaSpace.s))
        return layout {
            Text("Travel history")
                .wandererHeading(.screen)
                .foregroundStyle(WandererTheme.ink)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(action: add) {
                Label("Log a visit", systemImage: "plus")
                    .font(.ligga(.footnote, weight: .bold))
                    .padding(.horizontal, LiggaSpace.s)
                    .frame(minHeight: WandererTheme.minimumTarget)
                    .foregroundStyle(WandererTheme.onPrimary)
                    .background(WandererTheme.primaryFill, in: Capsule())
            }
            .buttonStyle(.liggaPressable)
        }
    }

    private var atlasCard: some View {
        let codes = countries
        let regions = Set(codes.compactMap { CountryAtlas.byCode[$0]?.region }).count
        return VStack(alignment: .leading, spacing: LiggaSpace.m) {
            ViewThatFits(in: .horizontal) {
                HStack {
                    atlasTitle
                    Spacer(minLength: LiggaSpace.xs)
                    yearMenu
                }
                VStack(alignment: .leading, spacing: LiggaSpace.xs) {
                    atlasTitle
                    yearMenu
                }
            }

            TravelMap(visited: Set(codes)) { selection = $0 }
            HStack(spacing: LiggaSpace.xxs) {
                Circle()
                    .fill(WandererTheme.route)
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                Text("Visited")
                    .font(.ligga(.caption, weight: .medium))
                Spacer(minLength: LiggaSpace.xs)
                Text("Natural Earth")
                    .font(.ligga(.caption))
            }
            .foregroundStyle(.white.opacity(0.72))

            Rectangle()
                .fill(.white.opacity(0.16))
                .frame(height: 1)
                .accessibilityHidden(true)

            let statsLayout = typeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: LiggaSpace.s))
                : AnyLayout(HStackLayout(alignment: .top, spacing: LiggaSpace.s))
            statsLayout {
                stat(codes.count, label: "Destinations")
                stat(regions, label: "Regions")
                stat(loggedDays, label: "Travel days")
            }
        }
        .padding(LiggaSpace.m)
        .foregroundStyle(.white)
        .background {
            RoundedRectangle(cornerRadius: WandererTheme.postcardRadius)
                .fill(WandererTheme.charcoal)
        }
    }

    private var atlasTitle: some View {
        Text("Your world map")
            .wandererHeading(.section)
    }

    private var yearMenu: some View {
        Menu {
            Picker("Year", selection: $filterYear) {
                Text("All time").tag(nil as Int?)
                ForEach(years, id: \.self) { year in
                    Text(year.formatted(.number.grouping(.never))).tag(Optional(year))
                }
            }
        } label: {
            HStack(spacing: LiggaSpace.xs) {
                Text(filterYear?.formatted(.number.grouping(.never)) ?? "All time")
                Image(systemName: "chevron.down")
                    .font(.caption2.weight(.bold))
            }
            .font(.ligga(.footnote, weight: .semibold))
            .padding(.horizontal, LiggaSpace.s)
            .frame(minHeight: WandererTheme.minimumTarget)
            .foregroundStyle(.white)
            .background(.white.opacity(0.13), in: Capsule())
            .fixedSize()
        }
        .accessibilityLabel("Year")
        .accessibilityValue(filterYear?.formatted(.number.grouping(.never)) ?? "All time")
    }

    private func stat(_ count: Int, label: String) -> some View {
        VStack(alignment: .leading, spacing: LiggaSpace.xxs) {
            Text(count, format: .number)
                .font(.wanderer(.section))
                .monospacedDigit()
                .foregroundStyle(WandererTheme.route)
            Text(label)
                .font(.ligga(.caption, weight: .medium))
                .foregroundStyle(.white.opacity(0.80))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .accessibilityValue(count.formatted())
    }

    private var historySection: some View {
        VStack(alignment: .leading, spacing: LiggaSpace.s) {
            SectionHeader(title: "Visit timeline")

            if datedVisits.isEmpty {
                VStack(alignment: .leading, spacing: LiggaSpace.xxs) {
                    Text(filterYear == nil ? "Your first visit starts here" : "No visits this year")
                        .wandererHeading(.card)
                        .foregroundStyle(WandererTheme.ink)
                    Text(filterYear == nil
                         ? "Log a past trip or import photos to fill in your map."
                         : "Choose another year or log a visit.")
                        .font(.ligga(.subheadline))
                        .foregroundStyle(WandererTheme.muted)
                }
                .padding(LiggaSpace.m)
                .frame(maxWidth: .infinity, alignment: .leading)
                .liggaCard()
            }

            ForEach(datedVisits.sorted(by: { $0.start > $1.start })) { visit in
                Button { editing = visit } label: {
                    historyRow(
                        icon: "mappin.circle.fill",
                        title: [visit.city, visit.region, name(visit.countryCode)]
                            .filter { !$0.isEmpty }.joined(separator: ", "),
                        detail: visit.dates,
                        trailing: "pencil"
                    )
                    .liggaCard()
                }
                .buttonStyle(.liggaPressable)
                .contextMenu {
                    Button("Edit visit", systemImage: "pencil") { editing = visit }
                    Button("Delete visit", systemImage: "trash", role: .destructive) { deleting = visit }
                }
                .accessibilityAction(named: Text("Delete visit")) { deleting = visit }
            }
        }
    }

    private var historyActions: some View {
        let layout = typeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: LiggaSpace.xs))
            : AnyLayout(HStackLayout(alignment: .top, spacing: LiggaSpace.xs))
        return layout {
            Button { showPhotoImport = true } label: {
                quickAction("Import from Photos", icon: "photo.on.rectangle")
            }
            if !datedVisits.isEmpty {
                NavigationLink {
                    TravelRecapCalendar(visits: datedVisits, initialYear: filterYear)
                        .toolbar(.visible, for: .navigationBar)
                } label: {
                    quickAction("Travel calendar", icon: "calendar")
                }
            }
            if !countries.isEmpty {
                if let shareImage {
                    ShareLink(item: shareImage, preview: SharePreview("My travel map", image: shareImage)) {
                        quickAction("Share image", icon: "square.and.arrow.up")
                    }
                } else {
                    Button(action: makeShareCard) {
                        quickAction("Make a share card", icon: "square.and.arrow.up")
                    }
                }
            }
        }
        .buttonStyle(.liggaPressable)
    }

    private func quickAction(_ title: String, icon: String) -> some View {
        VStack(alignment: .leading, spacing: LiggaSpace.xxs) {
            Image(systemName: icon)
                .font(.ligga(.subheadline, weight: .semibold))
                .foregroundStyle(WandererTheme.accentText)
                .accessibilityHidden(true)
            Text(title)
                .font(.ligga(.footnote, weight: .semibold))
                .foregroundStyle(WandererTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, LiggaSpace.s)
        .padding(.vertical, LiggaSpace.xs)
        .frame(maxWidth: .infinity, minHeight: 76, alignment: .topLeading)
        .contentShape(Rectangle())
        .liggaCard(radius: WandererTheme.controlRadius)
    }

    private var countrySection: some View {
        VStack(alignment: .leading, spacing: LiggaSpace.s) {
            SectionHeader(title: "Destinations visited")
            VStack(spacing: 0) {
                let codes = countries
                let daysByCode = totals
                ForEach(codes, id: \.self) { code in
                    if code != codes.first { rowDivider }
                    let detail = daysByCode[code].map { "\($0) \($0 == 1 ? "day" : "days")" }
                    if let country = CountryAtlas.byCode[code] {
                        historyLink("globe", title: name(code), detail: detail) {
                            DestinationDetails(country: country, store: store)
                        }
                    } else {
                        historyRow(icon: "globe", title: name(code), detail: detail)
                    }
                }
            }
            .liggaCard()
        }
    }

    private var planningSection: some View {
        VStack(alignment: .leading, spacing: LiggaSpace.s) {
            SectionHeader(title: "Plan a destination")
            VStack(spacing: 0) {
                historyLink("globe", title: "Country guide") { DestinationBrowser(store: store) }
                rowDivider
                historyLink("bookmark", title: "Destination lists") { DestinationListsView(store: store) }
                rowDivider
                historyLink("person.text.rectangle", title: "Passport origins") { PassportOriginsView(store: store) }
                if accountID != nil {
                    rowDivider
                    historyLink("person.2", title: "Travel friends") { TravelFriendsView(destinations: countriesForSharing) }
                    rowDivider
                    historyLink("tray", title: "Places saved to your account") { VisitedPlacesView(store: savedPlaces) }
                }
            }
            .liggaCard()
            if accountID != nil {
                Text("Dated visits, saved destinations, and passport origins stay on this device.")
                    .font(.ligga(.footnote))
                    .foregroundStyle(WandererTheme.muted)
            }
        }
    }

    private var rowDivider: some View {
        Divider().overlay(WandererTheme.line).padding(.leading, 64)
    }

    private func historyLink<Destination: View>(
        _ icon: String, title: String, detail: String? = nil,
        @ViewBuilder destination: @escaping () -> Destination
    ) -> some View {
        NavigationLink {
            destination().toolbar(.visible, for: .navigationBar)
        } label: {
            historyRow(icon: icon, title: title, detail: detail, trailing: "chevron.right")
        }
        .buttonStyle(.plain)
    }

    private func historyRow(
        icon: String, title: String, detail: String? = nil, trailing: String? = nil
    ) -> some View {
        HStack(spacing: LiggaSpace.s) {
            Image(systemName: icon)
                .font(.ligga(.subheadline, weight: .semibold))
                .foregroundStyle(WandererTheme.accentText)
                .frame(width: 36, height: 36)
                .background(WandererTheme.routeSoft, in: .rect(cornerRadius: 10))
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: LiggaSpace.xxs) {
                Text(title)
                    .font(.ligga(.subheadline, weight: .semibold))
                    .foregroundStyle(WandererTheme.ink)
                if let detail {
                    Text(detail)
                        .font(.ligga(.footnote))
                        .foregroundStyle(WandererTheme.muted)
                }
            }
            Spacer(minLength: LiggaSpace.xxs)
            if let trailing {
                Image(systemName: trailing)
                    .font(.ligga(.caption, weight: .semibold))
                    .foregroundStyle(WandererTheme.muted)
                    .accessibilityHidden(true)
            }
        }
        .padding(.horizontal, LiggaSpace.m)
        .padding(.vertical, LiggaSpace.s)
        .frame(minHeight: 52)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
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
