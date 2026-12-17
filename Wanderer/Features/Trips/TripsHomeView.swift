import SwiftUI
import OSLog

struct TripsHomeView: View {
    @EnvironmentObject private var auth: AuthStore
    @Environment(\.openURL) private var openURL

    @StateObject private var store = TripsStore()
    @StateObject private var exploreStore = ExploreStore()
    @StateObject private var visitedStore = VisitedStore()

    @AppStorage(RecentTrips.storageKey) private var recentTripIDsRaw = ""

    @State private var guestTrips = GuestTripsStore.load()
    @State private var didImportGuestTrips = false
    @State private var searchText = ""
    @State private var showPlanner = false
    @State private var showTipJar = DebugLaunch.route == "tipSheet"
    @State private var errorText: String?

    /// True once the first trip fetch for this session has finished, so Home
    /// shows a skeleton instead of a blank or "No trips yet" flash.
    @State private var hasLoadedTrips = false
    @State private var isFetchingTrips = false
    /// Set when the latest trip fetch failed. Shown inline with Retry.
    @State private var tripLoadError: String?

    @FocusState private var searchFocused: Bool
    @Namespace private var tripTransition
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    @AppStorage("wanderer.appearance") private var appearanceRaw = WandererAppearance.system.rawValue
    @State private var path = NavigationPath()
    @State private var didApplyDebugRoute = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    /// Regular width means iPhone Duo open, iPad, or Split View — never a
    /// specific device. It only changes the arrangement, not the content.
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    private var memberInitials: [String] {
        let email = auth.userEmail
        guard let prefix = email.split(separator: "@").first, !prefix.isEmpty else {
            return ["LG"]
        }
        let letters = prefix.prefix(2).uppercased()
        return [String(letters)]
    }

    /// Signed in: the account trips. Guest: the trips kept on this device,
    /// with the sample trips only as a first-run starting point.
    private var allTrips: [Trip] {
        if auth.isAuthenticated {
            return store.trips.map { $0.asTrip(memberInitials: memberInitials) }
        }
        return guestTrips.isEmpty ? Trip.samples : guestTrips
    }

    private var ordering: HomeTripOrdering {
        HomeTripOrdering(trips: allTrips, recentIDs: RecentTrips.decode(recentTripIDsRaw))
    }

    private var query: String {
        searchText.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var isSearching: Bool { !query.isEmpty }

    private var showsTripSkeleton: Bool {
        auth.isAuthenticated
            && store.trips.isEmpty
            && tripLoadError == nil
            && (!hasLoadedTrips || isFetchingTrips)
    }

    var body: some View {
        NavigationStack(path: $path) {
            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: LiggaSpace.l) {
                    VStack(alignment: .leading, spacing: LiggaSpace.m) {
                        header
                        searchBar
                    }

                    if isSearching {
                        searchResults
                    } else {
                        homeContent
                    }
                }
                .padding(.horizontal, WandererTheme.gutter)
                .padding(.top, LiggaSpace.xs)
                .padding(.bottom, LiggaSpace.xl)
                // Keep the reading column comfortable on a wide canvas
                // instead of letting a phone layout stretch edge to edge.
                .frame(maxWidth: 1080, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .center)
                .animation(.easeOut(duration: 0.2), value: isSearching)
            }
            .scrollDismissesKeyboard(.immediately)
            .background(WandererBackdrop())
            .contentMargins(.bottom, LiggaSpace.l, for: .scrollContent)
            .refreshable {
                await refresh()
            }
            .navigationDestination(for: Trip.self) { trip in
                PlannerView(trip: trip)
                    .onAppear { recordOpened(trip) }
                    .modifier(TripZoomTransition(id: trip.id, namespace: tripTransition, enabled: !reduceMotion))
            }
            .navigationDestination(for: GuideRecord.self) { guide in
                GuideDetailView(guide: guide, store: exploreStore)
            }
            .toolbar(.hidden, for: .navigationBar)
        }
        .sheet(isPresented: $showTipJar) {
            NavigationStack {
                TipJarView(store: .shared)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Done") { showTipJar = false }
                                .accessibilityIdentifier("tip-jar-done")
                        }
                    }
            }
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showPlanner) {
            PlanTripSheet { draft in
                createTrip(draft)
            }
            .presentationDetents([.large])
            .presentationDragIndicator(.visible)
        }
        .task(id: auth.userID) {
            hasLoadedTrips = false
            tripLoadError = nil
            guard auth.isAuthenticated else { return }
            await importGuestTripsIfNeeded()
            await loadTrips()
            #if DEBUG
            await DebugSeed.runIfRequested()
            #endif
            if visitedStore.visited.isEmpty {
                await visitedStore.load()
            }
        }
        .task {
            if exploreStore.guides.isEmpty {
                await exploreStore.load()
            }
        }
        .task {
            // Debug launch route: open the featured trip without a tap.
            #if DEBUG
            await DemoTripSeed.runIfRequested()
            #endif
            guard DebugLaunch.opensFirstTrip, !didApplyDebugRoute else { return }
            didApplyDebugRoute = true
            try? await Task.sleep(for: .milliseconds(600))
            if let trip = ordering.featured ?? allTrips.first {
                path.append(trip)
            }
        }
        .onChange(of: store.errorMessage) { _, message in
            // Load failures are shown inline with Retry; only surface other
            // failures (create, update) as an alert.
            if let message, message != tripLoadError, !isFetchingTrips {
                errorText = message
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .tripsChanged)) { _ in
            // Guests: pick up edits saved on the phone (rename, dates, cover, delete).
            guestTrips = GuestTripsStore.load()
            Task { await loadTrips() }
        }
        .onReceive(NotificationCenter.default.publisher(for: .tripDeleted)) { _ in
            // Guests: pick up edits saved on the phone (rename, dates, cover, delete).
            guestTrips = GuestTripsStore.load()
            Task { await loadTrips() }
        }
        .alert("Something went wrong", isPresented: Binding(
            get: { errorText != nil },
            set: { if !$0 { errorText = nil } }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(errorText ?? "")
        }
    }

    // MARK: - Header and search

    /// Keep the actions together when Dynamic Type needs a separate row.
    private var header: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: LiggaSpace.xs) {
                headerTitle
                Spacer(minLength: 4)
                headerActions(compact: false)
            }
            HStack(spacing: LiggaSpace.xs) {
                headerTitle
                Spacer(minLength: 4)
                headerActions(compact: true)
            }
            VStack(alignment: .leading, spacing: LiggaSpace.xs) {
                headerTitle
                HStack(spacing: LiggaSpace.s) {
                    headerActions(compact: true)
                }
            }
        }
    }

    private var headerTitle: some View {
        HStack(spacing: LiggaSpace.xs) {
            WandererMark(size: 38)
            Text("Trips")
                .wandererHeading(.screen)
        }
            .foregroundStyle(WandererTheme.ink)
            .accessibilityAddTraits(.isHeader)
            .fixedSize()
    }

    /// The optional tip jar, for guests and signed-in users alike.
    private var tipButton: some View {
        Button {
            LiggaHaptics.tap()
            showTipJar = true
        } label: {
            Image(systemName: "heart.fill")
                .font(.ligga(.subheadline, weight: .bold))
                .lineLimit(1)
                .fixedSize()
                .foregroundStyle(.pink)
                .frame(width: 44, height: 44)
                .background(Color.pink.opacity(0.1), in: Circle())
                .contentShape(Capsule())
        }
        .buttonStyle(.liggaPressable)
        .accessibilityLabel("Tip the devs")
        .accessibilityHint("Opens the optional tip jar")
        .accessibilityIdentifier("home-tip-the-devs")
    }

    @ViewBuilder
    private func headerActions(compact: Bool) -> some View {
        tipButton
        Button {
            LiggaHaptics.tap()
            appearanceRaw = colorScheme == .dark
                ? WandererAppearance.light.rawValue
                : WandererAppearance.dark.rawValue
        } label: {
            Image(systemName: colorScheme == .dark ? "sun.max.fill" : "moon.stars.fill")
                .font(.system(size: 20, weight: .semibold))
                .foregroundStyle(WandererTheme.ink)
                .frame(width: 44, height: 44)
                .background {
                    Circle().fill(.ultraThinMaterial)
                }
                .overlay {
                    Circle().strokeBorder(WandererTheme.line, lineWidth: 1)
                }
                .contentShape(Circle())
        }
        .buttonStyle(.liggaPressable)
        .accessibilityLabel(colorScheme == .dark ? "Switch to light appearance" : "Switch to dark appearance")
        .accessibilityIdentifier("home-appearance")

        Button {
            LiggaHaptics.tap()
            showPlanner = true
        } label: {
            Group {
                if compact {
                    Image(systemName: "plus")
                        .font(.system(size: 20, weight: .semibold))
                } else {
                    Label("Plan a trip", systemImage: "plus")
                        .font(.ligga(.subheadline, weight: .bold))
                        .padding(.horizontal, LiggaSpace.m)
                        .fixedSize()
                }
            }
            .foregroundStyle(WandererTheme.onAccent)
            .frame(minWidth: 44, minHeight: 44)
            .background(WandererTheme.route, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.liggaPressable)
        .accessibilityLabel("Plan a trip")
        .accessibilityIdentifier("home-plan-trip")
    }

    private var searchBar: some View {
        HStack(spacing: LiggaSpace.xs) {
            HStack(spacing: LiggaSpace.xs) {
                Image(systemName: "magnifyingglass")
                    .font(.ligga(.body, weight: .semibold))
                    .foregroundStyle(WandererTheme.muted)
                    .accessibilityHidden(true)

                TextField("Search trips and guides", text: $searchText)
                    .font(.ligga(.body))
                    .foregroundStyle(WandererTheme.ink)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .focused($searchFocused)
                    .accessibilityIdentifier("home-search")

                if !searchText.isEmpty {
                    Button {
                        searchText = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(WandererTheme.muted.opacity(0.7))
                            .frame(width: 32, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear search")
                }
            }
            .padding(.horizontal, LiggaSpace.s)
            .frame(minHeight: 48)
            .background(WandererTheme.card, in: Capsule())
            .overlay(Capsule().strokeBorder(searchFocused ? WandererTheme.sea : WandererTheme.line))

            if searchFocused || isSearching {
                Button("Cancel") {
                    searchText = ""
                    searchFocused = false
                }
                .font(.ligga(.body))
                .foregroundStyle(WandererTheme.ink)
                .frame(minHeight: 44)
                .transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .animation(.easeOut(duration: 0.2), value: searchFocused)
    }

    // MARK: - Home content

    @ViewBuilder
    private var homeContent: some View {
        if tripLoadError != nil, allTrips.isEmpty {
            LiggaRetryCard(
                title: "Couldn't load your trips",
                message: "Check your connection and try again.",
                isRetrying: isFetchingTrips
            ) {
                Task { await loadTrips() }
            }
        } else if showsTripSkeleton {
            HomeTripsSkeleton()
                .transition(.opacity)
        } else if allTrips.isEmpty {
            firstTripState
        } else {
            if tripLoadError != nil {
                LiggaRetryCard(
                    title: "Couldn't refresh your trips",
                    message: "Showing what we had. Pull down or retry.",
                    isRetrying: isFetchingTrips
                ) {
                    Task { await loadTrips() }
                }
            }
            tripsSection(ordering)
        }

        guidesSection

        if let stayTrip = ordering.featured, stayTrip.phase != .past {
            stayCard(for: stayTrip)
        }

        if auth.isAuthenticated && !allTrips.isEmpty {
            travelStats
        }
    }

    @ViewBuilder
    private func tripsSection(_ ordering: HomeTripOrdering) -> some View {
        if let featured = ordering.featured {
            VStack(alignment: .leading, spacing: LiggaSpace.xs) {
                HomeFeaturedTripCard(trip: featured, overline: ordering.overline, transitionNamespace: tripTransition)
            }
        }

        let active = ordering.others.filter { $0.phase == .inProgress }
        let upcoming = ordering.others.filter { $0.phase == .upcoming }
            .sorted { ($0.startDate ?? "9999") < ($1.startDate ?? "9999") }
        let past = ordering.others.filter { $0.phase == .past }
            .sorted { ($0.endDate ?? "") > ($1.endDate ?? "") }
        tripGroup("Happening now", trips: active)
        tripGroup("Upcoming trips", trips: upcoming)
        tripGroup("Past trips", trips: past)
    }

    @ViewBuilder
    private func tripGroup(_ title: String, trips: [Trip]) -> some View {
        if !trips.isEmpty {
            VStack(alignment: .leading, spacing: LiggaSpace.s) {
                SectionHeader(title: title, subtitle: trips.count.liggaCounted("trip"))

                if horizontalSizeClass == .regular {
                    LazyVGrid(
                        columns: [GridItem(.adaptive(minimum: 280, maximum: 420), spacing: LiggaSpace.m)],
                        alignment: .leading,
                        spacing: LiggaSpace.m
                    ) {
                        ForEach(trips) { trip in
                            HomeTripTile(trip: trip)
                                .modifier(TripTransitionSource(id: trip.id, namespace: tripTransition))
                        }
                    }
                    .padding(.top, LiggaSpace.xxs)
                } else {
                    HomeGroupedCard(items: trips) { trip in
                        NavigationLink(value: trip) {
                            HomeTripRow(trip: trip)
                                .modifier(TripTransitionSource(id: trip.id, namespace: tripTransition))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var guidesSection: some View {
        if !exploreStore.guides.isEmpty || exploreStore.isLoading {
            VStack(alignment: .leading, spacing: LiggaSpace.s) {
                SectionHeader(
                    title: "Guides for you",
                    subtitle: "Curated starting points for your next trip"
                )

                ScrollView(.horizontal, showsIndicators: false) {
                    if exploreStore.guides.isEmpty {
                        HomeGuidesSkeleton()
                            .padding(.vertical, LiggaSpace.xs)
                    } else {
                        LazyHStack(spacing: LiggaSpace.s) {
                            ForEach(exploreStore.guides.prefix(6)) { guide in
                                NavigationLink(value: guide) {
                                    HomeGuideTile(guide: guide)
                                }
                                .buttonStyle(.liggaPressable)
                            }
                        }
                        // Room for the card shadow, which a scroll view clips.
                        .padding(.vertical, LiggaSpace.xs)
                    }
                }
                .scrollDisabled(exploreStore.guides.isEmpty)
                .scrollClipDisabled()
                .padding(.vertical, -LiggaSpace.xs)
            }
        }
    }

    // MARK: - Search results

    @ViewBuilder
    private var searchResults: some View {
        let trips = HomeSearch.trips(allTrips, matching: query)
        let guides = HomeSearch.guides(exploreStore.guides, matching: query)

        if trips.isEmpty && guides.isEmpty {
            if showsTripSkeleton || (exploreStore.isLoading && exploreStore.guides.isEmpty) {
                HomeTripsSkeleton()
            } else {
                LiggaEmptyState(
                    icon: "magnifyingglass",
                    title: "No results for “\(query)”",
                    message: "Check the spelling, or try a city or country. You can also start a new trip there.",
                    actionTitle: "Plan a new trip"
                ) {
                    searchFocused = false
                    showPlanner = true
                }
                .accessibilityIdentifier("home-search-empty")
            }
        } else {
            Text("\((trips.count + guides.count).liggaCounted("result"))")
                .liggaOverline()
                .accessibilityAddTraits(.isHeader)

            if !trips.isEmpty {
                VStack(alignment: .leading, spacing: LiggaSpace.s) {
                    SectionHeader(title: "Your trips", subtitle: trips.count.liggaCounted("trip"))
                    HomeGroupedCard(items: trips) { trip in
                        NavigationLink(value: trip) {
                            HomeTripRow(trip: trip)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            if !guides.isEmpty {
                VStack(alignment: .leading, spacing: LiggaSpace.s) {
                    SectionHeader(title: "Guides", subtitle: guides.count.liggaCounted("guide"))
                    HomeGroupedCard(items: guides) { guide in
                        NavigationLink(value: guide) {
                            HomeGuideResultRow(guide: guide)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    // MARK: - Stays and stats

    private func hotelSearchURL(for trip: Trip) -> URL? {
        var components = URLComponents(string: "https://www.booking.com/searchresults.html")
        var items = [
            URLQueryItem(name: "ss", value: trip.destination),
            URLQueryItem(name: "group_adults", value: "\(max(1, trip.members.count))"),
            URLQueryItem(name: "no_rooms", value: "1"),
            URLQueryItem(name: "group_children", value: "0")
        ]
        if let start = trip.startDate, !start.isEmpty {
            items.append(URLQueryItem(name: "checkin", value: start))
        }
        if let end = trip.endDate, !end.isEmpty {
            items.append(URLQueryItem(name: "checkout", value: end))
        }
        components?.queryItems = items
        return components?.url
    }

    private func stayCard(for trip: Trip) -> some View {
        VStack(alignment: .leading, spacing: LiggaSpace.xs) {
            Button {
                LiggaHaptics.tap()
                if let url = hotelSearchURL(for: trip) { openURL(url) }
            } label: {
                HStack(spacing: LiggaSpace.s) {
                    Image(systemName: "bed.double")
                        .font(.ligga(.title3, weight: .semibold))
                        .foregroundStyle(WandererTheme.ink)
                        .frame(width: 48, height: 48)
                        .background(WandererTheme.fillMuted, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .accessibilityHidden(true)

                    VStack(alignment: .leading, spacing: 2) {
                        Text("Find a stay in \(Self.city(from: trip.destination))")
                            .wandererHeading(.card)
                            .foregroundStyle(WandererTheme.ink)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                        Text("\(trip.dateRange) · \(max(1, trip.members.count).liggaCounted("traveller"))")
                            .font(.ligga(.footnote))
                            .foregroundStyle(WandererTheme.muted)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    Image(systemName: "arrow.up.right")
                        .font(.ligga(.footnote, weight: .semibold))
                        .foregroundStyle(WandererTheme.muted)
                        .accessibilityHidden(true)
                }
                .padding(LiggaSpace.m)
                .liggaCard()
                .contentShape(RoundedRectangle(cornerRadius: WandererTheme.cardRadius, style: .continuous))
            }
            .buttonStyle(.liggaPressable)
            .accessibilityHint("Opens Booking.com")
            .accessibilityIdentifier("home-stay-search")

            Text("Opens Booking.com with your dates. Wanderer doesn't sell stays.")
                .font(.ligga(.caption))
                .foregroundStyle(WandererTheme.muted)
                .padding(.horizontal, LiggaSpace.xxs)
        }
    }

    private var travelStats: some View {
        VStack(alignment: .leading, spacing: LiggaSpace.s) {
            SectionHeader(title: "Travel stats")

            HStack(spacing: 0) {
                statTile(value: visitedStore.countryCount, label: visitedStore.countryCount == 1 ? "country" : "countries")
                Divider().frame(height: 40)
                statTile(value: visitedStore.cityCount, label: visitedStore.cityCount == 1 ? "city" : "cities")
                Divider().frame(height: 40)
                statTile(value: allTrips.count, label: allTrips.count == 1 ? "trip" : "trips")
            }
            .padding(.vertical, LiggaSpace.m)
            .liggaCard()
        }
    }

    private func statTile(value: Int, label: String) -> some View {
        VStack(spacing: 2) {
            Text("\(value)")
                .font(.ligga(.title2, weight: .bold))
                .foregroundStyle(WandererTheme.ink)
                .monospacedDigit()
            Text(label)
                .font(.ligga(.footnote))
                .foregroundStyle(WandererTheme.muted)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }

    private var firstTripState: some View {
        VStack(spacing: LiggaSpace.m) {
            WandererMark(size: 52)
            VStack(spacing: LiggaSpace.xs) {
                Text("No trips yet")
                    .wandererHeading(.section)
                    .foregroundStyle(WandererTheme.ink)
                Text("Pick a destination and Wanderer will lay out the days. You can add places, bookings and notes as you go.")
                    .font(.ligga(.subheadline))
                    .foregroundStyle(WandererTheme.muted)
                    .multilineTextAlignment(.center)
            }

            PrimaryButton(title: "Plan your first trip", icon: "plus") {
                showPlanner = true
            }
            .padding(.top, LiggaSpace.xxs)
            .accessibilityIdentifier("home-first-trip")
        }
        .frame(maxWidth: .infinity)
        .padding(LiggaSpace.l)
        .liggaCard()
    }

    // MARK: - Actions

    private func loadTrips() async {
        guard auth.isAuthenticated, !isFetchingTrips else { return }
        isFetchingTrips = true
        store.errorMessage = nil
        await store.load()
        tripLoadError = store.errorMessage
        hasLoadedTrips = true
        isFetchingTrips = false
    }

    private func refresh() async {
        if auth.isAuthenticated {
            await loadTrips()
            await visitedStore.load()
        }
        await exploreStore.load()
    }

    /// Copies trips made before signing in into the account, then clears the
    /// device copy so a second sign-in cannot duplicate them.
    private func importGuestTripsIfNeeded() async {
        guard !didImportGuestTrips else { return }
        didImportGuestTrips = true
        let pending = guestTrips
        guard !pending.isEmpty, let cloud = CloudSession.shared.api else { return }

        for trip in pending.reversed() {
            do {
                try await GuestTripImporter.checkFiles(for: trip.id)
                guard let created = await store.create(trip.guestDraft) else {
                    errorText = store.errorMessage
                    return
                }
                // The account that just created the trip is its owner.
                _ = try await GuestTripImporter.copy(localTripID: trip.id, into: created.id, to: cloud, payer: created.ownerId)
                let remaining = guestTrips.filter { $0.id != trip.id }
                guard GuestTripsStore.save(remaining) else { throw CocoaError(.fileWriteUnknown) }
                guestTrips = remaining
            } catch {
                Logger(subsystem: "com.wanderer.ios", category: "import").error("Could not finish copying a guest trip")
                errorText = "The transfer didn’t finish. Your trip is still on this device. A partial copy may appear in your account."
            }
        }
    }

    private func recordOpened(_ trip: Trip) {
        let updated = RecentTrips.recording(trip.id, in: recentTripIDsRaw)
        if updated != recentTripIDsRaw {
            recentTripIDsRaw = updated
        }
    }

    private func createTrip(_ draft: NewTripDraft) {
        if auth.isAuthenticated {
            Task {
                await store.create(draft)
                if store.errorMessage == nil {
                    if let created = store.trips.first {
                        recordOpened(created.asTrip(memberInitials: memberInitials))
                    }
                    LiggaHaptics.success()
                }
            }
        } else {
            let trip = draft.asLocalTrip(memberInitials: memberInitials)
            withAnimation(.spring(response: 0.45, dampingFraction: 0.85)) {
                guestTrips.insert(trip, at: 0)
            }
            GuestTripsStore.save(guestTrips)
            recordOpened(trip)
            LiggaHaptics.success()
        }
    }

    /// "Rio de Janeiro, Brazil" → "Rio de Janeiro".
    private static func city(from destination: String) -> String {
        destination.split(separator: ",").first.map {
            String($0).trimmingCharacters(in: .whitespaces)
        } ?? destination
    }
}

#Preview {
    TripsHomeView()
        .environmentObject(AuthStore())
}

/// Zooms the planner out of the card it was opened from. Off with Reduce
/// Motion, where the standard push is used.
private struct TripZoomTransition: ViewModifier {
    let id: UUID
    let namespace: Namespace.ID
    let enabled: Bool

    func body(content: Content) -> some View {
        if enabled {
            content.navigationTransition(.zoom(sourceID: id, in: namespace))
        } else {
            content
        }
    }
}
