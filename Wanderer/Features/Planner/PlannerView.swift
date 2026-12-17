import MapKit
import SwiftUI

struct PlannerView: View {
    let trip: Trip

    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.openURL) private var openURL
    @StateObject private var store: TripDetailStore

    @State private var showSuggestions = false
    @State private var selection: PlannerSelection = .unscheduled
    @State private var showLocations = false
    @State private var personalPins: [String: CLLocationCoordinate2D] = [:]
    @State private var inspectedLocation: TripMapLocation?
    @State private var tripCamera: MapCameraPosition = .automatic
    @State private var tripMapOpen = false
    @State private var cameraPosition: MapCameraPosition = .automatic
    /// The stop highlighted on both the map and the itinerary list.
    @State private var focusedPlaceID: UUID?
    /// Set when the map picks a stop, so the list scrolls its row into view.
    @State private var listScrollTarget: UUID?
    @State private var visibleRegion: MKCoordinateRegion?
    /// Opens the map on the trip's city once, while the day has no pins.
    @State private var didCenterOnDestination = false
    @State private var viewport = PlannerViewport()
    @State private var activeSheet: PlannerSheet?
    @State private var editMode: EditMode = .inactive
    @State private var weather: WeatherService.Snapshot?
    @State private var panelFraction: CGFloat = 0.55
    @State private var panelDragStart: CGFloat?
    @State private var placePendingDelete: PlaceRecord?
    /// Deleting a day removes its stops and shifts every later date, so it
    /// asks first instead of firing from a long-press menu.
    @State private var dayPendingDelete: TripDayRecord?
    @State private var showNewListPrompt = false
    @State private var newListTitle = ""
    @State private var addedCount = 0
    @State private var removedCount = 0
    @State private var detentIndex = 1
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    /// The panel's fixed header area stops growing here so the stop list
    /// still gets room; the list itself scales without a cap.
    private static let chromeTypeCap = DynamicTypeSize.accessibility2
    @Namespace private var dayChipNamespace

    /// The smallest detent has to fit the chrome — grabber, trip title, day
    /// chips and the day header — or the bottom line gets clipped by the
    /// screen edge (see `minimumPanelHeight`).
    private static let detents: [CGFloat] = [0.34, 0.56, 0.9]
    private static let detentNames = ["Collapsed", "Half", "Expanded"]

    init(trip: Trip) {
        self.trip = trip
        _store = StateObject(wrappedValue: TripDetailStore(trip: trip))
    }

    // MARK: - Selection & sheets

    private enum PlannerSelection: Hashable {
        case day(UUID)
        case unscheduled
        case suggestions
    }

    private enum PlannerSheet: Identifiable {
        case addPlace
        case reservations
        case share
        case settings
        case notes
        case attachments
        case nearby
        case aiPlan
        case personalItems
        case dayNote(TripDayRecord)
        case place(PlaceRecord)
        case tools(TripToolTab)

        var id: String {
            switch self {
            case .tools(let tab):
                return "tools-\(tab)"
            case .addPlace:
                return "add-place"
            case .reservations:
                return "reservations"
            case .share:
                return "share"
            case .settings:
                return "settings"
            case .notes:
                return "notes"
            case .attachments:
                return "attachments"
            case .nearby:
                return "nearby"
            case .personalItems:
                return "personal-items"
            case .aiPlan:
                return "ai-plan"
            case .dayNote(let day):
                return "day-note-\(day.id.uuidString)"
            case .place(let place):
                return "place-\(place.id.uuidString)"
            }
        }
    }

    // MARK: - Derived state

    /// Places in itinerary order: assigned days first (by day index), then the
    /// unscheduled bucket, each sorted by the order the store holds them in.
    private var orderedPlaces: [PlaceRecord] {
        let dayOrder = Dictionary(
            uniqueKeysWithValues: store.days.enumerated().map { ($0.element.id, $0.offset) }
        )

        return store.visiblePlaces.sorted { lhs, rhs in
            let leftDay = lhs.dayId.flatMap { dayOrder[$0] } ?? Int.max
            let rightDay = rhs.dayId.flatMap { dayOrder[$0] } ?? Int.max
            if leftDay != rightDay { return leftDay < rightDay }
            if lhs.position != rhs.position { return lhs.position < rhs.position }
            return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
        }
    }

    private var coordinateSignature: String {
        orderedPlaces
            .compactMap { place -> String? in
                guard let coordinate = place.coordinate else { return nil }
                return "\(place.id.uuidString):\(coordinate.latitude),\(coordinate.longitude)"
            }
            .joined(separator: "|")
    }

    private func flightPaths(_ bookings: [ReservationRecord]) -> [FlightPath] {
        bookings.compactMap { FlightPath($0, status: store.flightStatus(for: $0.id)) }
    }

    private var dayFlights: [FlightPath] {
        guard let currentDay else { return [] }
        return store.visibleReservations.compactMap { booking in
            guard let start = booking.parsedStart, booking.type == .flight,
                  let path = FlightPath(booking, status: store.flightStatus(for: booking.id)),
                  path.departureDay(start, fallback: trip.timezone) == currentDay.date else { return nil }
            return path
        }
    }

    private var mapLocations: [TripMapLocation] {
        TripMapLocation.build(places: orderedPlaces, bookings: store.visibleReservations, days: store.days,
                              flights: flightPaths(store.visibleReservations), zone: trip.timezone, personal: personalPins)
    }

    private var dayBookingPins: [TripMapLocation] {
        mapLocations.filter { $0.bookingPin && $0.dayID == currentDayID && $0.point != nil }
    }

    private func mapPlaces(_ places: [PlaceRecord], locations: [TripMapLocation]) -> [PlaceRecord] {
        let points = Dictionary(uniqueKeysWithValues: locations.compactMap { row in
            row.point.map { (row.id, $0) }
        })
        return places.map { place in
            var pin = place
            if let point = points[place.id.uuidString] {
                pin.lat = point.latitude
                pin.lng = point.longitude
            }
            return pin
        }
    }

    private var dayMapPlaces: [PlaceRecord] { mapPlaces(selectedPlaces, locations: mapLocations) }

    private var suggestionPins: [PlaceRecord] {
        guard showSuggestions else { return [] }
        return store.suggestions.filter { $0.status != "dismissed" && $0.mapCoordinate != nil }
    }

    private var dayMapPoints: [CLLocationCoordinate2D] {
        (dayMapPlaces + suggestionPins).compactMap(\.mapCoordinate) + dayBookingPins.compactMap(\.point) + dayFlights.flatMap(\.points)
    }

    private var selectedPlaces: [PlaceRecord] {
        switch selection {
        case .day(let dayID):
            return store.places(for: dayID)
        case .suggestions: return []
        case .unscheduled:
            return store.unassignedPlaces
        }
    }

    private var otherPlaces: [PlaceRecord] {
        let selectedIDs = Set(selectedPlaces.map(\.id))
        return store.visiblePlaces.filter { !selectedIDs.contains($0.id) }
    }

    private var currentDayID: UUID? {
        if case .day(let dayID) = selection { return dayID }
        return nil
    }

    private var currentDay: TripDayRecord? {
        guard let currentDayID else { return nil }
        return store.days.first { $0.id == currentDayID }
    }

    private var showsUnscheduledChip: Bool {
        !store.unassignedPlaces.isEmpty || selection == .unscheduled
    }

    /// Straight-line legs between consecutive pinned stops of the selected day,
    /// keyed by the stop they arrive at. Matches the route drawn on the map.
    private var travelLegs: [UUID: PlannerTravelLeg] {
        guard case .day = selection else { return [:] }
        var legs: [UUID: PlannerTravelLeg] = [:]
        var previous: CLLocationCoordinate2D?
        for place in selectedPlaces {
            guard let coordinate = place.mapCoordinate else { continue }
            if let previous {
                legs[place.id] = PlannerTravelLeg(from: previous, to: coordinate)
            }
            previous = coordinate
        }
        return legs
    }

    private var currentDetentIndex: Int {
        Self.detents.enumerated()
            .min(by: { abs($0.element - panelFraction) < abs($1.element - panelFraction) })?
            .offset ?? 1
    }

    // MARK: - Body

    private var plannerLayout: some View {
        GeometryReader { proxy in
            // Two panes need room for two readable columns. At accessibility
            // text sizes the single-column map + sheet layout keeps every
            // label intact; same controls, same hierarchy, one pane at a time.
            let wide = proxy.size.width >= Self.wideBreakpoint && !dynamicTypeSize.isAccessibilitySize
            Group {
                if wide {
                    wideLayout(proxy)
                } else {
                    compactLayout(proxy)
                }
            }
            .onAppear { updateViewport(proxy) }
            .onChange(of: proxy.size) { _, _ in
                updateViewport(proxy)
                framePlaces()
            }
        }
        .background(WandererTheme.sand)
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.visible, for: .navigationBar)
        .toolbarBackground(.hidden, for: .navigationBar)
        .toolbar(.hidden, for: .tabBar)
        .overlay(alignment: .topTrailing) {
            VStack(spacing: 10) {
                plannerMenu
                Button { inspectedLocation = nil; tripCamera = .automatic; tripMapOpen = true } label: {
                    Label("Trip map", systemImage: "map.fill")
                        .font(.ligga(.subheadline, weight: .semibold))
                        .padding(.horizontal, 14).frame(minHeight: 44)
                        .background(.regularMaterial, in: Capsule())
                }
                .accessibilityIdentifier("planner-trip-map")
                // At the top detent the panel covers this spot and the map.
                if panelFraction < 0.8, !dayMapPoints.isEmpty {
                    fitDayButton
                }
            }
            .padding(.trailing, 16)
            .padding(.top, 8)
        }
        .fullScreenCover(isPresented: $tripMapOpen) {
            tripMap
        }
    }

    private var plannerContent: some View {
        plannerLayout
        .task { await bootstrap() }
        .task {
            // Fast-enough sync without a socket: a tripmate's edit lands
            // within half a minute while the planner is on screen.
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(30))
                if Task.isCancelled { break }
                await store.refreshCollaboration()
            }
        }
        .task {
            // Flight lookups are paid and shared-cached, so poll rarely.
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(600))
                if Task.isCancelled { break }
                await store.refreshFlights()
            }
        }
        .onAppear {
            // Large text needs the room: open the panel at its tallest.
            if dynamicTypeSize.isAccessibilitySize {
                detentIndex = Self.detents.count - 1
                panelFraction = Self.detents[detentIndex]
            }
        }
        .onChange(of: store.visibleReservations) { _, _ in framePlaces() }
        .onChange(of: personalPins.keys.sorted()) { _, _ in framePlaces() }
        .onChange(of: dayFlights.map { $0.origin + $0.destination }) { _, _ in framePlaces() }
        .onChange(of: suggestionPins) { _, _ in framePlaces() }
        .onChange(of: coordinateSignature) { _, _ in
            framePlaces()
        }
        .onChange(of: selection) { _, _ in
            editMode = .inactive
            focusedPlaceID = nil
            framePlaces()
        }
        .onChange(of: store.visiblePlaces) { _, places in
            if let focusedPlaceID, !places.contains(where: { $0.id == focusedPlaceID }) {
                self.focusedPlaceID = nil
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .tripDeleted)) { _ in
            dismiss()
        }
    }

    var body: some View {
        plannerContent
        .sheet(item: $activeSheet) { sheet in
            sheetContent(for: sheet)
        }
        .confirmationDialog(
            "Remove this place?",
            isPresented: Binding(
                get: { placePendingDelete != nil },
                set: { if !$0 { placePendingDelete = nil } }
            ),
            presenting: placePendingDelete
        ) { place in
            Button("Remove \(place.name)", role: .destructive) {
                Task { await store.deletePlace(place) }
                placePendingDelete = nil
            }
            Button("Cancel", role: .cancel) { placePendingDelete = nil }
        } message: { _ in
            Text("This removes the stop from the itinerary.")
        }
        .confirmationDialog(
            dayDeleteTitle,
            isPresented: Binding(
                get: { dayPendingDelete != nil },
                set: { if !$0 { dayPendingDelete = nil } }
            ),
            titleVisibility: .visible,
            presenting: dayPendingDelete
        ) { day in
            Button(dayDeleteTitle, role: .destructive) {
                Task {
                    await store.deleteDay(day)
                    LiggaHaptics.success()
                }
                dayPendingDelete = nil
            }
            Button("Keep it", role: .cancel) { dayPendingDelete = nil }
        } message: { day in
            Text(dayDeleteMessage(for: day))
        }
        .alert("Something went wrong", isPresented: Binding(
            get: { store.errorMessage != nil },
            set: { if !$0 { store.errorMessage = nil } }
        )) {
            Button("Try again") {
                store.errorMessage = nil
                Task { await store.load() }
            }
            Button("OK", role: .cancel) {}
        } message: {
            Text(store.errorMessage ?? "")
        }
        .sensoryFeedback(.selection, trigger: selection)
        .overlay(alignment: .bottom) {
            if let change = store.lastChange {
                UndoToast(label: change.label) {
                    Task { await store.undo() }
                } dismiss: {
                    store.dismissLastChange()
                }
                .padding(.horizontal, WandererTheme.gutter)
                .padding(.bottom, 12)
                .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                .id(store.changeCount)
            }
        }
        .animation(reduceMotion ? .easeInOut(duration: 0.15) : WandererMotion.snappy, value: store.changeCount)
        .background {
            // Hardware keyboard: ⌘Z / ⇧⌘Z.
            Group {
                Button("Undo") { Task { await store.undo() } }
                    .keyboardShortcut("z", modifiers: .command)
                    .disabled(!store.canUndo)
                Button("Redo") { Task { await store.redo() } }
                    .keyboardShortcut("z", modifiers: [.command, .shift])
                    .disabled(!store.canRedo)
            }
            .opacity(0)
            .accessibilityHidden(true)
        }
        .sensoryFeedback(.selection, trigger: focusedPlaceID)
        .sensoryFeedback(.success, trigger: addedCount)
        .sensoryFeedback(.warning, trigger: removedCount)
        .sensoryFeedback(.impact(weight: .light, intensity: 0.6), trigger: detentIndex)
        .onChange(of: store.visiblePlaces.count) { oldValue, newValue in
            if newValue > oldValue {
                addedCount += 1
            } else if newValue < oldValue {
                removedCount += 1
            }
        }
    }

    // MARK: - Layouts

    /// At or above this content width the itinerary and the map sit side by
    /// side instead of stacking. The threshold tracks available space, not a
    /// device: it is 720pt on iPhone Duo open, on iPad, and in Split View.
    private static let wideBreakpoint: CGFloat = 720

    private var isWideLayout: Bool {
        viewport.size.width >= Self.wideBreakpoint && !dynamicTypeSize.isAccessibilitySize
    }

    private func compactLayout(_ proxy: GeometryProxy) -> some View {
        ZStack(alignment: .bottom) {
            PlannerMapView(
                selectedPlaces: dayMapPlaces,
                otherPlaces: otherPlaces,
                cameraPosition: $cameraPosition,
                focusedPlaceID: focusedPlaceID,
                flights: dayFlights, suggestions: suggestionPins, bookingPins: dayBookingPins,
                onSelectPlace: { place in selectFromMap(place) },
                onRegionChange: { region in visibleRegion = region }
            )
            .ignoresSafeArea()

            panel(height: proxy.size.height)
                .frame(height: panelHeight(for: proxy.size.height))
                // On a wide canvas (large text on Duo) keep the sheet a
                // readable column instead of stretching it edge to edge.
                .frame(maxWidth: proxy.size.width >= 700 ? 760 : .infinity)
                .wandererGlass(radius: 30, tintOpacity: 0.55)
                .padding(.horizontal, 10)
                .padding(.bottom, 8)
        }
    }

    /// Two panes: the itinerary floats over the map as a glass card, while
    /// the map owns the full canvas. The card never covers an interactive
    /// control and the map stays alive underneath.
    private func wideLayout(_ proxy: GeometryProxy) -> some View {
        ZStack(alignment: .leading) {
            PlannerMapView(
                selectedPlaces: dayMapPlaces,
                otherPlaces: otherPlaces,
                cameraPosition: $cameraPosition,
                focusedPlaceID: focusedPlaceID,
                flights: dayFlights, suggestions: suggestionPins, bookingPins: dayBookingPins,
                onSelectPlace: { place in selectFromMap(place) },
                onRegionChange: { region in visibleRegion = region }
            )
            .ignoresSafeArea()

            widePanel
                .frame(width: widePanelWidth(for: proxy.size.width))
                .frame(maxHeight: .infinity)
                .wandererGlass(radius: 30, tintOpacity: 0.55)
                .padding(.leading, 18)
                .padding(.vertical, 18)
        }
    }

    private func widePanelWidth(for width: CGFloat) -> CGFloat {
        min(max(width * 0.36, 360), 460)
    }

    /// The itinerary column without the compact layout's drag handle.
    private var widePanel: some View {
        VStack(spacing: 0) {
            tripHeader
                .dynamicTypeSize(...Self.chromeTypeCap)
                .padding(.horizontal, WandererTheme.screenPadding)
                .padding(.top, 10)

            wideDayChips
                .dynamicTypeSize(...Self.chromeTypeCap)
                .padding(.horizontal, WandererTheme.screenPadding)
                .padding(.top, 10)

            Group { if selection != .suggestions { sectionHeader } }
                .dynamicTypeSize(...Self.chromeTypeCap)
                .padding(.horizontal, WandererTheme.screenPadding)
                .padding(.top, 10)
                .padding(.bottom, 3)

            if let note = currentDay?.notes, !note.isEmpty {
                dayNoteBanner(note)
                    .padding(.horizontal, WandererTheme.screenPadding)
                    .padding(.vertical, -4)
            }

            placesArea
                .frame(maxHeight: .infinity)
        }
    }

    /// The day strip wraps on a wide canvas instead of hiding days behind a
    /// horizontal scroll. Same chips, same selection.
    private var wideDayChips: some View {
        LazyVGrid(
            columns: [GridItem(.adaptive(minimum: 58, maximum: 78), spacing: 8)],
            alignment: .leading,
            spacing: 8
        ) {
            ForEach(store.days) { day in
                dayChip(for: day)
            }
            if showsUnscheduledChip {
                collectionChip(.unscheduled)
            }
            collectionChip(.suggestions)
        }
    }

    // MARK: - Panel

    private func panel(height: CGFloat) -> some View {
        VStack(spacing: 0) {
            VStack(spacing: 0) {
                panelGrabber

                tripHeader
                    .dynamicTypeSize(...Self.chromeTypeCap)
                    .padding(.horizontal, WandererTheme.screenPadding)
                    .padding(.top, 8)
            }
            .contentShape(Rectangle())
            .gesture(panelDragGesture(height: height))

            dayChips
                .dynamicTypeSize(...Self.chromeTypeCap)
                .padding(.top, 10)

            Group { if selection != .suggestions { sectionHeader } }
                .dynamicTypeSize(...Self.chromeTypeCap)
                .padding(.horizontal, WandererTheme.screenPadding)
                .padding(.top, 10)
                .padding(.bottom, 3)

            if let note = currentDay?.notes, !note.isEmpty {
                dayNoteBanner(note)
                    .padding(.horizontal, WandererTheme.screenPadding)
                    .padding(.vertical, -4)
            }

            placesArea
                .frame(maxHeight: .infinity)
        }
    }

    /// Drag handle. VoiceOver users resize the panel with swipe up/down
    /// (adjustable), everyone else can drag or tap it.
    private var panelGrabber: some View {
        Capsule()
            .fill(WandererTheme.line)
            .frame(width: 36, height: 4)
            .padding(.top, 7)
            .padding(.bottom, 2)
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
            .onTapGesture {
                stepDetent(by: currentDetentIndex == Self.detents.count - 1 ? -1 : 1)
            }
            .accessibilityElement()
            .accessibilityLabel("Itinerary panel")
            .accessibilityValue(Self.detentNames[currentDetentIndex])
            .accessibilityHint("Swipe up or down to resize")
            .accessibilityAdjustableAction { direction in
                switch direction {
                case .increment:
                    stepDetent(by: 1)
                case .decrement:
                    stepDetent(by: -1)
                @unknown default:
                    break
                }
            }
            .accessibilityIdentifier("planner-panel-handle")
    }

    /// Never shorter than the fixed chrome (a clipped title or day header looks
    /// broken), and never taller than the space above the map controls.
    private func panelHeight(for height: CGFloat) -> CGFloat {
        min(max(height * panelFraction, Self.minimumPanelHeight), height - 70)
    }

    /// Grabber + trip title + day chips + day header, with a little breathing
    /// room for Dynamic Type.
    private static var minimumPanelHeight: CGFloat {
#if os(iOS)
        UIFontMetrics(forTextStyle: .subheadline).scaledValue(for: 248)
#else
        248
#endif
    }

    private func panelDragGesture(height: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 6)
            .onChanged { value in
                if panelDragStart == nil {
                    panelDragStart = panelFraction
                }
                let delta = -value.translation.height / max(1, height)
                panelFraction = min(max((panelDragStart ?? panelFraction) + delta, 0.16), 0.92)
            }
            .onEnded { _ in
                panelDragStart = nil
                setDetent(currentDetentIndex)
            }
    }

    private func stepDetent(by delta: Int) {
        setDetent(min(max(currentDetentIndex + delta, 0), Self.detents.count - 1))
    }

    private func setDetent(_ index: Int) {
        detentIndex = index
        withAnimation(reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.86)) {
            panelFraction = Self.detents[index]
        }
        refocusCamera()
    }

    private var tripHeader: some View {
        let stacked = dynamicTypeSize.isAccessibilitySize
        let meta = "\(trip.dateRange), \(store.days.isEmpty ? trip.days : store.days.count) days, \(store.visiblePlaces.count.liggaCounted("place"))"
        return Group {
            if stacked {
                VStack(alignment: .leading, spacing: 4) {
                    Text(trip.title)
                        .wandererHeading(.title)
                        .foregroundStyle(WandererTheme.ink)
                        .lineLimit(nil)
                    Text(meta)
                        .font(.ligga(.footnote, weight: .medium))
                        .foregroundStyle(WandererTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    if let weather {
                        weatherCapsule(weather)
                            .padding(.top, 2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                HStack(alignment: .top, spacing: 10) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(trip.title)
                            .wandererHeading(.title)
                            .foregroundStyle(WandererTheme.ink)
                            .lineLimit(2)
                            .minimumScaleFactor(0.8)
                        Text(meta)
                            .font(.ligga(.footnote, weight: .medium))
                            .foregroundStyle(WandererTheme.muted)
                            .lineLimit(2)
                    }
                    Spacer(minLength: 6)
                    if let weather {
                        weatherCapsule(weather)
                    }
                }
            }
        }
    }

    private func weatherCapsule(_ snapshot: WeatherService.Snapshot) -> some View {
        let summary = WeatherService.summary(for: snapshot.code)
        return HStack(spacing: 5) {
            Image(systemName: WeatherService.symbol(for: snapshot.code))
                .font(.ligga(.footnote, weight: .semibold))
                .foregroundStyle(WandererTheme.coral)
            Text("\(Int(snapshot.temperature.rounded()))°")
                .font(.ligga(.subheadline, weight: .bold))
                .foregroundStyle(WandererTheme.ink)
        }
        .padding(.horizontal, 10)
        .frame(minHeight: 28)
        .background(.ultraThinMaterial, in: Capsule())
        .overlay(Capsule().strokeBorder(WandererTheme.line, lineWidth: 1))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(
            "Weather: \(Int(snapshot.temperature.rounded())) degrees, \(summary)"
        )
    }

    private var dayChips: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(store.days) { day in
                        dayChip(for: day)
                            .id(PlannerSelection.day(day.id))
                    }

                    if showsUnscheduledChip {
                        collectionChip(.unscheduled)
                            .id(PlannerSelection.unscheduled)
                    }
                    collectionChip(.suggestions).id(PlannerSelection.suggestions)
                }
                .padding(.horizontal, 20)
            }
            .onAppear {
                proxy.scrollTo(selection, anchor: .center)
            }
            .onChange(of: selection) { _, newValue in
                withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.25)) {
                    proxy.scrollTo(newValue, anchor: .center)
                }
            }
            .onChange(of: store.days.count) { _, _ in
                proxy.scrollTo(selection, anchor: .center)
            }
            .onChange(of: store.selectedDayHint) { _, hint in
                guard let hint, let day = store.days.first(where: { $0.id == hint }) else { return }
                selection = .day(day.id)
                store.selectedDayHint = nil
            }
        }
    }

    private func dayChip(for day: TripDayRecord) -> some View {
        let isSelected = selection == .day(day.id)
        let labels = chipLabels(for: day)
        let count = store.places(for: day.id).count

        return Button {
            withAnimation(WandererMotion.animation(WandererMotion.snappy, reduceMotion: reduceMotion)) {
                selection = .day(day.id)
            }
        } label: {
            VStack(spacing: 1) {
                Text(labels.0)
                    .font(.ligga(.caption, weight: .semibold))
                Text(labels.1)
                    .font(.ligga(.headline, weight: .heavy))
                    .monospacedDigit()
                // Dots under a day hint at how full it is (up to five).
                HStack(spacing: 2) {
                    ForEach(0..<min(count, 5), id: \.self) { _ in
                        Circle().frame(width: 4, height: 4)
                    }
                }
                .frame(height: 4)
                .opacity(count == 0 ? 0 : 1)
            }
            .foregroundStyle(isSelected ? WandererTheme.charcoal : WandererTheme.ink)
            .padding(.horizontal, LiggaSpace.xs)
            .frame(minWidth: 50, minHeight: 56)
            .background {
                if isSelected {
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(WandererTheme.route)
                        .matchedGeometryEffect(id: "day-chip", in: dayChipNamespace)
                } else {
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(WandererTheme.line, lineWidth: 1)
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("planner-day-\(day.dayIndex)")
        .accessibilityLabel("Day \(day.dayIndex + 1), \(labels.0) \(labels.1), \(count.liggaCounted("stop"))")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .contextMenu {
            Button {
                Task {
                    await store.insertDay(after: day)
                    LiggaHaptics.success()
                }
            } label: {
                Label("Insert day after", systemImage: "plus.rectangle.on.rectangle")
            }
            Button(role: .destructive) {
                dayPendingDelete = day
            } label: {
                Label("Delete day", systemImage: "trash")
            }
            .disabled(store.days.count <= 1)
        }
        .accessibilityAction(named: "Insert day after") {
            Task { await store.insertDay(after: day) }
        }
        .accessibilityAction(named: "Delete day") {
            if store.days.count > 1 { dayPendingDelete = day }
        }
    }

    private var dayDeleteTitle: String {
        guard let day = dayPendingDelete else { return "Delete day?" }
        return "Delete Day \(day.dayIndex + 1)?"
    }

    private func dayDeleteMessage(for day: TripDayRecord) -> String {
        let count = store.places(for: day.id).count
        if count == 0 { return "Later days and dates shift back by one." }
        let stops = count == 1 ? "stop moves" : "stops move"
        return "Its \(count) \(stops) to Ideas, and later days shift back by one."
    }

    private func collectionChip(_ target: PlannerSelection) -> some View {
        let isSelected = selection == target
        let ideas = target == .unscheduled
        let count = ideas ? store.unassignedPlaces.count : store.suggestions.filter { $0.status != "dismissed" }.count

        return Button {
            withAnimation(WandererMotion.animation(WandererMotion.snappy, reduceMotion: reduceMotion)) {
                selection = target
            }
        } label: {
            VStack(spacing: 1) {
                Image(systemName: ideas ? "lightbulb" : "sparkles")
                    .font(.ligga(.caption, weight: .semibold))
                Text(ideas ? "Ideas" : "Suggestions")
                    .lineLimit(1).minimumScaleFactor(0.65)
                    .font(.ligga(.subheadline, weight: .heavy))
                Text("\(count)")
                    .font(.ligga(.caption2, weight: .bold))
                    .monospacedDigit()
            }
            .foregroundStyle(isSelected ? WandererTheme.charcoal : WandererTheme.ink)
            .padding(.horizontal, 8)
            .frame(minWidth: 54, minHeight: 56)
            .background {
                if isSelected {
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(WandererTheme.route)
                        .matchedGeometryEffect(id: "day-chip", in: dayChipNamespace)
                } else {
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(WandererTheme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(ideas ? "planner-day-unassigned" : "planner-suggestions")
        .accessibilityLabel(ideas ? "Unassigned places, \(count)" : "Suggestions, \(count)")
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private func chipLabels(for day: TripDayRecord) -> (String, String) {
        guard day.date != nil, TripDayRecord.date(from: day.date) != nil else {
            return ("Day", "\(day.dayIndex + 1)")
        }
        let date = TripDayRecord.date(from: day.date) ?? Date()
        return (day.weekdayLabel, date.formatted(.dateTime.day()))
    }

    private var sectionHeader: some View {
        let stacked = dynamicTypeSize.isAccessibilitySize
        let titles = VStack(alignment: .leading, spacing: LiggaSpace.xxs) {
            Text(sectionTitle)
                .wandererHeading(.section)
                .foregroundStyle(WandererTheme.ink)
            Text(sectionSubtitle)
                .font(.ligga(.footnote))
                .foregroundStyle(WandererTheme.muted)
                .lineLimit(stacked ? nil : 2)
        }
        return Group {
            if stacked {
                VStack(alignment: .leading, spacing: 4) {
                    titles
                    HStack(spacing: 6) {
                        sectionActions
                        Spacer(minLength: 0)
                    }
                }
            } else {
                HStack(alignment: .center, spacing: 6) {
                    titles
                    Spacer(minLength: 2)
                    sectionActions
                }
            }
        }
    }

    @ViewBuilder
    private var sectionActions: some View {
            Menu {
            if selectedPlaces.count > 1 {
                Button {
                    toggleEditMode()
                } label: {
                    Label(
                        editMode.isEditing ? "Done arranging" : "Arrange places",
                        systemImage: "arrow.up.arrow.down"
                    )
                }
            }

            if let currentDay {
                Button {
                    activeSheet = .dayNote(currentDay)
                } label: {
                    Label("Day note", systemImage: "note.text")
                }
            }

            if currentDay != nil {
                Button {
                    activeSheet = .aiPlan
                } label: {
                    Label("Plan my day with AI", systemImage: "sparkles")
                }
                .accessibilityIdentifier("planner-ai-plan")
            }

            Button {
                if let url = TripExports.googleMapsURLs(places: selectedPlaces).first {
                    openURL(url)
                }
            } label: {
                Label("Open day in Google Maps", systemImage: "map")
            }
            .disabled(selectedPlaces.compactMap(\.coordinate).count < 2)

            if !store.personal.overrides.isEmpty
                || !store.personal.privatePlaces.isEmpty
                || !store.personal.privateReservations.isEmpty {
                Button {
                    activeSheet = .personalItems
                } label: {
                    Label("Hidden & private items", systemImage: "person.crop.circle.badge.checkmark")
                }
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.body.bold())
                .foregroundStyle(WandererTheme.ink)
                .frame(width: 44, height: 44)
                .background(WandererTheme.fillMuted, in: Circle())
                .contentShape(Circle())
        }
        .accessibilityLabel("Day options")

        if editMode.isEditing {
            // Arranging used to have no visible way out: the menu that started
            // it closes, so the Done has to live in the header.
            Button {
                toggleEditMode()
            } label: {
                Text("Done")
                    .font(.ligga(.subheadline, weight: .bold))
                    .foregroundStyle(WandererTheme.onPrimary)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 44)
                    .background(WandererTheme.primaryFill, in: Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("planner-arrange-done")
        }

        Button {
            activeSheet = .addPlace
        } label: {
            Label("Add", systemImage: "plus")
                .font(.ligga(.subheadline, weight: .semibold))
                .foregroundStyle(WandererTheme.onPrimary)
                .padding(.horizontal, LiggaSpace.s)
                .frame(minWidth: 44, minHeight: 44)
                .background(WandererTheme.primaryFill, in: Capsule())
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("planner-add-place")
    }

    private var sectionTitle: String {
        switch selection {
        case .day:
            guard let currentDay else { return "Places" }
            return "Day \(currentDay.dayIndex + 1)"
        case .suggestions: return "Suggestions"
        case .unscheduled:
            return "Unscheduled"
        }
    }

    private var sectionSubtitle: String {
        let count = selectedPlaces.count
        let stops = "\(count) \(count == 1 ? "stop" : "stops")"

        switch selection {
        case .day:
            guard let currentDay, currentDay.date != nil else { return stops }
            // Counts and distance live in the itinerary summary line; when the
            // list is empty there is no summary, so keep them here.
            return selectedPlaces.isEmpty ? "\(currentDay.fullDateLabel) · \(stops)" : currentDay.fullDateLabel
        case .suggestions: return "Choose what to add to your trip"
        case .unscheduled:
            return count == 0 ? "Every place has a day" : "\(stops) without a day"
        }
    }

    // MARK: - Bookings

    private var selectedReservations: [ReservationRecord] {
        guard let currentDay,
              let date = TripDayRecord.date(from: currentDay.date) else { return [] }
        let calendar = Calendar.current
        let dayStart = calendar.startOfDay(for: date)

        let departures = Set(dayFlights.map(\.id))
        return store.visibleReservations.filter { reservation in
            if departures.contains(reservation.id) { return true }
            guard let start = reservation.parsedStart else { return false }
            let end = reservation.parsedEnd ?? start
            let startDay = calendar.startOfDay(for: start)
            let endDay = calendar.startOfDay(for: end)
            return dayStart >= startDay && dayStart <= endDay
        }
    }

    private func bookingStage(_ reservation: ReservationRecord) -> String {
        guard let currentDay,
              let date = TripDayRecord.date(from: currentDay.date),
              let start = reservation.parsedStart else {
            return reservation.type.title.uppercased()
        }
        let calendar = Calendar.current
        let day = calendar.startOfDay(for: date)
        let startDay = calendar.startOfDay(for: start)
        let endDay = calendar.startOfDay(for: reservation.parsedEnd ?? start)

        if startDay == day {
            switch reservation.type {
            case .flight: return "DEPARTS"
            case .lodging: return "CHECK IN"
            default: return "STARTS"
            }
        }
        if endDay == day {
            switch reservation.type {
            case .flight: return "ARRIVES"
            case .lodging: return "CHECK OUT"
            default: return "ENDS"
            }
        }
        return "STAYING"
    }

    private func dayNoteBanner(_ note: String) -> some View {
        Button {
            if let currentDay {
                activeSheet = .dayNote(currentDay)
            }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "note.text")
                    .font(.ligga(.footnote, weight: .semibold))
                    .foregroundStyle(WandererTheme.coralDeep)
                Text(note)
                    .font(.ligga(.footnote))
                    .foregroundStyle(WandererTheme.ink)
                    .lineLimit(1)
                Spacer(minLength: 2)
                Image(systemName: "chevron.right")
                    .font(.ligga(.caption, weight: .bold))
                    .foregroundStyle(WandererTheme.coralDeep)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(WandererTheme.coralSoft.opacity(0.55), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            // Visual chip stays one slim line; the tappable area is 44pt tall.
            .padding(.vertical, 6)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Day note: \(note)")
        .accessibilityHint("Edits the day note")
        .accessibilityIdentifier("planner-day-note")
    }

    @ViewBuilder
    private var placesArea: some View {
        if store.isLoading && store.visiblePlaces.isEmpty {
            VStack(spacing: 12) {
                ProgressView()
                    .tint(WandererTheme.coral)
                Text("Loading your plans…")
                    .font(.ligga(.caption))
                    .foregroundStyle(WandererTheme.muted)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let error = store.errorMessage, store.visiblePlaces.isEmpty {
            // A trip that never loaded must not look like an empty day with an
            // "add a stop" card: that sends the tap into a trip that isn't there.
            loadFailedCard(error)
        } else if selection == .suggestions {
            SuggestionsView(store: store, showSuggestions: $showSuggestions)
        } else if selectedPlaces.isEmpty && selectedReservations.isEmpty {
            emptyPlaces
        } else {
            placesList
        }
    }

    private func loadFailedCard(_ message: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 20, weight: .semibold))
                .foregroundStyle(WandererTheme.coralDeep)
            Text("Couldn't open this trip")
                .font(.ligga(.subheadline, weight: .semibold))
                .foregroundStyle(WandererTheme.ink)
            Text(message)
                .font(.ligga(.caption))
                .foregroundStyle(WandererTheme.muted)
                .multilineTextAlignment(.center)
                .lineLimit(3)
            Button {
                store.errorMessage = nil
                Task { await store.load() }
            } label: {
                Text("Try again")
                    .font(.ligga(.subheadline, weight: .bold))
                    .foregroundStyle(WandererTheme.onPrimary)
                    .padding(.horizontal, 20)
                    .frame(minHeight: 44)
                    .background(WandererTheme.primaryFill, in: Capsule())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, WandererTheme.screenPadding)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// Compact on purpose: at the small detent there may be only enough room
    /// for one line, so this is a single row, not a full-page empty state.
    private var emptyPlaces: some View {
        Button {
            activeSheet = .addPlace
        } label: {
            HStack(spacing: 12) {
                ZStack {
                    Circle()
                        .fill(WandererTheme.coralSoft)
                    Image(systemName: selection == .unscheduled ? "tray" : "plus")
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(WandererTheme.coralDeep)
                }
                .frame(width: 38, height: 38)

                VStack(alignment: .leading, spacing: 2) {
                    Text(selection == .unscheduled ? "Nothing left unscheduled" : "Add your first stop")
                        .font(.ligga(.subheadline, weight: .semibold))
                        .foregroundStyle(WandererTheme.ink)
                        .lineLimit(1)
                    Text(
                        selection == .unscheduled
                            ? "Places you add without a day land here."
                            : "Search Apple Maps for a place in \(trip.destination)."
                    )
                    .font(.ligga(.caption))
                    .foregroundStyle(WandererTheme.muted)
                    .lineLimit(2)
                }

                Spacer(minLength: 4)

                Image(systemName: "chevron.right")
                    .font(.ligga(.footnote, weight: .semibold))
                    .foregroundStyle(WandererTheme.muted)
            }
            .padding(12)
            .background(WandererTheme.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(WandererTheme.line.opacity(0.75), lineWidth: 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
        .padding(.horizontal, WandererTheme.screenPadding)
        .padding(.top, 4)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .accessibilityIdentifier("planner-empty-add-place")
    }

    private var placesList: some View {
        ScrollViewReader { proxy in
            List {
                if selection == .unscheduled {
                    ForEach(Array(store.unscheduledGroups.enumerated()), id: \.offset) { _, group in
                        Section {
                            ForEach(Array(group.places.enumerated()), id: \.element.id) { index, place in
                                placeRow(place, number: index + 1)
                            }
                            addPlaceRow
                        } header: {
                            listGroupHeader(group.list, count: group.places.count)
                        }
                    }

                    Section {
                        Button {
                            newListTitle = ""
                            showNewListPrompt = true
                        } label: {
                            Label("New list", systemImage: "text.badge.plus")
                                .font(.ligga(.subheadline, weight: .semibold))
                                .foregroundStyle(WandererTheme.accentText)
                                .frame(minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                        .accessibilityIdentifier("planner-new-list")
                        .alert("New list", isPresented: $showNewListPrompt) {
                            TextField("List name", text: $newListTitle)
                            Button("Create") {
                                let title = newListTitle
                                newListTitle = ""
                                Task { await store.addList(title: title) }
                            }
                            Button("Cancel", role: .cancel) { newListTitle = "" }
                        } message: {
                            Text("Group places you haven't scheduled yet, like Restaurants or Day trips.")
                        }
                    }
                } else {
                    Section {
                        ForEach(Array(selectedPlaces.enumerated()), id: \.element.id) { index, place in
                            placeRow(place, number: index + 1)
                        }
                        .onMove { fromOffsets, toOffset in
                            let dayID = currentDayID
                            Task {
                                await store.movePlaces(in: dayID, fromOffsets: fromOffsets, toOffset: toOffset)
                            }
                        }

                        addPlaceRow
                    } header: {
                        if !selectedPlaces.isEmpty {
                            daySummaryHeader
                        }
                    }
                }

                if !selectedReservations.isEmpty {
                    Section {
                        ForEach(selectedReservations) { reservation in
                            Button {
                                activeSheet = .reservations
                            } label: {
                                bookingRow(reservation)
                            }
                            .buttonStyle(.plain)
                            .listRowInsets(EdgeInsets(top: 2, leading: WandererTheme.screenPadding, bottom: 2, trailing: WandererTheme.screenPadding))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                        }
                    } header: {
                        listHeader("Bookings")
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .contentMargins(.top, 0, for: .scrollContent)
            .environment(\.defaultMinListHeaderHeight, 0)
            .environment(\.editMode, $editMode)
            .scrollIndicators(.hidden)
            .refreshable {
                await store.refreshCollaboration()
                await store.refreshFlights()
            }
            .padding(.bottom, 4)
            .onChange(of: listScrollTarget) { _, target in
                guard let target else { return }
                withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.3)) {
                    proxy.scrollTo(target, anchor: .top)
                }
                listScrollTarget = nil
            }
        }
    }

    private func placeRow(_ place: PlaceRecord, number: Int) -> some View {
        let isFocused = focusedPlaceID == place.id

        return Button {
            selectFromList(place)
        } label: {
            PlannerPlaceRow(
                place: place,
                number: number,
                timeZoneIdentifier: trip.timezone,
                isFocused: isFocused,
                leg: editMode.isEditing ? nil : travelLegs[place.id],
                costLabel: costLabel(for: place),
                rail: selection == .unscheduled || editMode.isEditing
                    ? .none
                    : PlannerRail(isFirst: number == 1, isLast: number == selectedPlaces.count),
                isPrivate: store.isPrivate(place),
                hasOverride: store.personalOverride(for: place.id) != nil
            )
        }
        .buttonStyle(.plain)
        .id(place.id)
        .listRowInsets(EdgeInsets(top: 0, leading: WandererTheme.screenPadding, bottom: 0, trailing: WandererTheme.screenPadding))
        .listRowBackground(isFocused ? WandererTheme.coralSoft.opacity(0.45) : Color.clear)
        // On a day the travel connector separates stops; unscheduled keeps hairlines.
        .listRowSeparator(selection == .unscheduled ? .visible : .hidden)
        .accessibilityIdentifier("planner-place-\(place.id.uuidString)")
        .accessibilityAddTraits(isFocused ? .isSelected : [])
        .accessibilityHint(isFocused ? "Opens place details" : "Shows this stop on the map")
        .accessibilityAction(named: "Show details") {
            activeSheet = .place(place)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                placePendingDelete = place
            } label: {
                Label("Remove", systemImage: "trash")
            }
        }
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button {
                Task { await store.setVisited(place, visited: !place.isVisited) }
            } label: {
                Label(place.isVisited ? "Unvisit" : "Visited",
                      systemImage: place.isVisited ? "arrow.uturn.backward" : "checkmark")
            }
            .tint(WandererTheme.mint)
        }
        .contextMenu {
            Button {
                Task { await store.setVisited(place, visited: !place.isVisited) }
            } label: {
                Label(place.isVisited ? "Mark not visited" : "Mark visited",
                      systemImage: place.isVisited ? "circle" : "checkmark.circle")
            }
            Button {
                activeSheet = .place(place)
            } label: {
                Label("Details and cost", systemImage: "info.circle")
            }
        }
    }

    /// Cost chip label for a stop, in the currency its expenses were recorded.
    private func costLabel(for place: PlaceRecord) -> String? {
        let total = store.cost(for: place)
        guard total > 0 else { return nil }
        let currency = store.expenses.first(where: { $0.placeId == place.id })?.currency
            ?? Locale.current.currency?.identifier
            ?? "USD"
        return "\(currency) \(String(format: "%.0f", total))"
    }

    /// Unscheduled group header: list title, count and a delete action.
    private func listGroupHeader(_ list: TripListRecord?, count: Int) -> some View {
        HStack(alignment: .center, spacing: LiggaSpace.xs) {
            Text(list?.title ?? "No list")
                .wandererHeading(.group)
                .foregroundStyle(WandererTheme.ink)
                .textCase(nil)
            Text("\(count)")
                .font(.ligga(.caption, weight: .semibold))
                .foregroundStyle(WandererTheme.muted)
            Spacer(minLength: 0)
            if let list {
                Menu {
                    Button(role: .destructive) {
                        Task { await store.deleteList(list) }
                    } label: {
                        Label("Delete list", systemImage: "trash")
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.ligga(.footnote, weight: .bold))
                        .foregroundStyle(WandererTheme.muted)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Options for \(list.title)")
            }
        }
        .padding(.top, LiggaSpace.xs)
    }

    private var addPlaceRow: some View {
        HStack(spacing: 8) {
            Button {
                activeSheet = .addPlace
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "plus.circle")
                        .font(.ligga(.body, weight: .medium))
                    Text(selectedPlaces.isEmpty ? "Add a place to \(sectionTitle.lowercased())" : "Add another place")
                        .font(.ligga(.subheadline, weight: .medium))
                }
                .foregroundStyle(WandererTheme.coralDeep)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)

            Spacer(minLength: 8)

            Button {
                activeSheet = .nearby
            } label: {
                Label("Nearby", systemImage: "sparkle.magnifyingglass")
                    .font(.ligga(.subheadline, weight: .medium))
                    .foregroundStyle(WandererTheme.ink)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("Nearby ideas")
            .accessibilityIdentifier("planner-nearby")
        }
        .listRowInsets(EdgeInsets(top: 0, leading: WandererTheme.screenPadding, bottom: 6, trailing: WandererTheme.screenPadding))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .moveDisabled(true)
    }

    /// "3 STOPS · 1 BOOKING · 4.2 KM" — replaces the old ITINERARY overline.
    private var daySummaryHeader: some View {
        let stopCount = selectedPlaces.count
        let bookingCount = selectedReservations.count
        let totalMeters = travelLegs.values.reduce(0) { $0 + $1.meters }

        var parts = ["\(stopCount) \(stopCount == 1 ? "stop" : "stops")"]
        if bookingCount > 0 {
            parts.append("\(bookingCount) \(bookingCount == 1 ? "booking" : "bookings")")
        }
        if totalMeters > 0 {
            parts.append(PlannerDistanceFormat.string(totalMeters))
        }

        return listHeader(parts.joined(separator: ", "))
            .accessibilityLabel(
                parts.joined(separator: ", ") + (totalMeters > 0 ? " in a straight line" : "")
            )
            .accessibilityIdentifier("planner-day-summary")
    }

    private func listHeader(_ text: String) -> some View {
        Text(text)
            .wandererHeading(.group)
            .foregroundStyle(WandererTheme.muted)
            .lineLimit(nil)
            .textCase(nil)
            // Plain-list headers sit 4pt left of the panel gutter.
            .padding(.leading, 4)
            .padding(.top, 2)
            .padding(.bottom, 2)
    }

    private func bookingRow(_ reservation: ReservationRecord) -> some View {
        HStack(spacing: 10) {
            RoundedRectangle(cornerRadius: 1.5)
                .fill(WandererTheme.desert)
                .frame(width: 3, height: 34)

            Image(systemName: reservation.type.icon)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(WandererTheme.muted)
                .frame(width: 20)

            VStack(alignment: .leading, spacing: 1) {
                Text(bookingStage(reservation))
                    .font(.ligga(.caption2, weight: .semibold))
                    .foregroundStyle(WandererTheme.muted)
                Text(reservation.title)
                    .font(.ligga(.subheadline, weight: .semibold))
                    .foregroundStyle(WandererTheme.ink)
                    .lineLimit(1)
            }

            Spacer(minLength: 6)

            if let time = reservation.timeLabel(in: trip.timezone) {
                Text(time)
                    .font(.ligga(.footnote, weight: .medium))
                    .monospacedDigit()
                    .foregroundStyle(WandererTheme.ink)
            }
        }
        .padding(.vertical, 6)
    }

    // MARK: - Toolbar & sheets

    private var plannerMenu: some View {
        Menu {
            if store.canUndo || store.canRedo {
                Section {
                    Button {
                        Task { await store.undo() }
                    } label: {
                        Label(store.undoStack.last.map { "Undo: \($0.label)" } ?? "Undo", systemImage: "arrow.uturn.backward")
                    }
                    .disabled(!store.canUndo)
                    Button {
                        Task { await store.redo() }
                    } label: {
                        Label(store.redoStack.last.map { "Redo: \($0.label)" } ?? "Redo", systemImage: "arrow.uturn.forward")
                    }
                    .disabled(!store.canRedo)
                }
            }

            Button {
                activeSheet = .reservations
            } label: {
                Label("Bookings & expenses", systemImage: "ticket")
            }

            Button {
                Task { await store.optimizeRoute(for: currentDayID) }
            } label: {
                Label("Optimize route", systemImage: "wand.and.stars")
            }
            .disabled(selectedPlaces.count < 2)

            Button {
                activeSheet = .nearby
            } label: {
                Label("Nearby ideas", systemImage: "mappin.and.ellipse")
            }

            Button {
                activeSheet = .share
            } label: {
                Label("Share trip", systemImage: "square.and.arrow.up")
            }

            Button {
                activeSheet = .notes
            } label: {
                Label("Trip notes", systemImage: "note.text")
            }

            Button {
                activeSheet = .attachments
            } label: {
                Label("Attachments", systemImage: "paperclip")
            }

            Divider()

            Button {
                activeSheet = .settings
            } label: {
                Label("Trip settings", systemImage: "gearshape")
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(WandererTheme.ink)
                .frame(width: 44, height: 44)
                .background(.ultraThinMaterial, in: Circle())
                .shadow(color: WandererTheme.charcoal.opacity(0.18), radius: 10, x: 0, y: 4)
        }
        .accessibilityLabel("Trip tools")
        .accessibilityIdentifier("planner-tools")
    }

    private var tripMap: some View {
        let locations = mapLocations
        let missing = locations.filter { $0.point == nil }.count
        let paths = flightPaths(store.visibleReservations)
        return NavigationStack {
            PlannerMapView(
                selectedPlaces: mapPlaces(orderedPlaces.filter { $0.category != .note || $0.address != nil || $0.mapCoordinate != nil }, locations: locations),
                otherPlaces: [], cameraPosition: $tripCamera,
                focusedPlaceID: nil, flights: paths, wholeTrip: true,
                bookingPins: locations.filter { $0.bookingPin && $0.point != nil },
                onSelectPlace: { place in
                    selection = place.dayId.map(PlannerSelection.day) ?? .unscheduled
                    tripMapOpen = false
                    selectFromMap(place)
                }
            )
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 8) {
                    if let inspectedLocation {
                        Text(inspectedLocation.name).font(.headline)
                    }
                    Button { showLocations = true } label: {
                        HStack {
                            Label("Stops and locations (\(locations.count))", systemImage: "list.bullet")
                            Spacer()
                            if missing > 0 { Text("\(missing) to locate").font(.caption) }
                            Image(systemName: "chevron.up")
                        }
                        .font(.ligga(.subheadline, weight: .semibold))
                        .frame(minHeight: 44)
                    }
                    .disabled(locations.isEmpty)
                    if !paths.isEmpty { Text("Planes illustrate the planned route.").font(.caption) }
                }
                .padding(.horizontal, 16).padding(.vertical, 8)
                .background(.regularMaterial)
            }
            .sheet(isPresented: $showLocations) {
                TripLocationList(rows: locations, days: store.days, personal: personalPins) { row, point in
                    showLocations = false
                    inspectedLocation = row
                    tripCamera = .region(MKCoordinateRegion(center: point, latitudinalMeters: 750, longitudinalMeters: 750))
                } setPin: { row, point in
                    personalPins[row.lookupKey] = point
                    if point == nil { inspectedLocation = nil; tripCamera = .automatic }
                }
            }
            .navigationTitle("Whole trip")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Fit all") { inspectedLocation = nil; tripCamera = .automatic }
                }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { tripMapOpen = false } }
            }
        }
    }

    private var fitDayButton: some View {
        Button {
            withAnimation(.easeOut(duration: 0.18)) {
                focusedPlaceID = nil
            }
            framePlaces()
        } label: {
            Image(systemName: "arrow.up.left.and.arrow.down.right")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(WandererTheme.ink)
                .frame(width: 44, height: 44)
                .background(.ultraThinMaterial, in: Circle())
                .shadow(color: WandererTheme.charcoal.opacity(0.18), radius: 10, x: 0, y: 4)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(selection == .unscheduled ? "Fit unscheduled places on map" : "Fit day on map")
        .accessibilityIdentifier("planner-fit-day")
    }

    @ViewBuilder
    private func sheetContent(for sheet: PlannerSheet) -> some View {
        switch sheet {
        case .addPlace:
            PlaceSearchView(trip: trip, store: store, dayID: currentDayID, asSuggestion: selection == .suggestions)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        case .reservations:
            TripToolsView(trip: trip, store: store, initialTab: .reservations)
        case .tools(let tab):
            TripToolsView(trip: trip, store: store, initialTab: tab)
        case .share:
            TripToolsView(trip: trip, store: store, initialTab: .share)
        case .settings:
            TripSettingsView(trip: trip)
        case .notes:
            TripNotesView(trip: trip)
        case .attachments:
            TripAttachmentsView(trip: trip, detailStore: store)
        case .nearby:
            NearbyIdeasView(trip: trip, store: store, dayID: currentDayID)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        case .aiPlan:
            AIDaySheet(trip: trip, day: currentDay, store: store)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        case .personalItems:
            PersonalItemsView(store: store)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        case .dayNote(let day):
            DayNoteView(note: day.notes ?? "", day: day, store: store)
        case .place(let place):
            PlaceDetailSheet(place: place, store: store)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
    }

    // MARK: - Actions

    private func toggleEditMode() {
        withAnimation(.easeOut(duration: 0.2)) {
            editMode = editMode.isEditing ? .inactive : .active
        }
    }

    private func bootstrap() async {
        await store.load()

        if case .unscheduled = selection,
           let start = PlannerStartDay.choose(days: store.days, places: store.visiblePlaces) {
            selection = .day(start)
        }

        framePlaces()
        await frameDestinationIfNeeded()
        openDebugSheetIfRequested()
        await loadWeather()
    }

    /// DEBUG launch route (`-uiSheet`, `-uiAction removeStop`); a no-op in
    /// release builds.
    private func openDebugSheetIfRequested() {
        if DebugLaunch.value("uiAction") == "removeStop", let place = selectedPlaces.dropFirst().first {
            Task { await store.deletePlace(place) }
        }
        switch DebugLaunch.sheet {
        case "expenses": activeSheet = .tools(.expenses)
        case "bookings": activeSheet = .tools(.reservations)
        case "checklist": activeSheet = .tools(.checklist)
        case "share": activeSheet = .tools(.share)
        case "files": activeSheet = .attachments
        case "settings": activeSheet = .settings
        case "notes": activeSheet = .notes
        default: break
        }
    }

    private func updateViewport(_ proxy: GeometryProxy) {
        viewport = PlannerViewport(
            size: proxy.size,
            safeTop: proxy.safeAreaInsets.top,
            safeBottom: proxy.safeAreaInsets.bottom
        )
    }

    /// The map is full-bleed on both layouts; on the wide one the itinerary
    /// floats over it, so framing keeps that strip clear.
    private var mapSize: CGSize {
        viewport.mapSize
    }

    /// The strip of map that isn't under the nav bar or the floating panel.
    private var mapInsets: EdgeInsets {
        if isWideLayout {
            return EdgeInsets(
                top: viewport.safeTop + 28,
                leading: widePanelWidth(for: viewport.size.width) + 48,
                bottom: 32,
                trailing: 40
            )
        }
        let panelOnScreen = panelHeight(for: viewport.contentHeight) + viewport.safeBottom
        return EdgeInsets(
            top: viewport.safeTop + 16,
            leading: 40,
            bottom: panelOnScreen + 28,
            trailing: 40
        )
    }

    private func framePlaces() {
        let coordinates = dayMapPoints
        guard let region = PlannerGeometry.fittingRegion(
            for: coordinates,
            in: mapSize,
            insets: mapInsets
        ) else {
            // Nothing pinned yet: open on the trip's destination instead of a
            // world view, so the first pin lands where the trip is.
            centerOnDestinationIfNeeded()
            return
        }

        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.5)) {
            cameraPosition = .region(region)
        }
    }

    private func centerOnDestinationIfNeeded() {
        guard !didCenterOnDestination else { return }
        didCenterOnDestination = true
        Task {
            guard let coordinate = await DestinationLocator.coordinate(for: trip.destination), dayMapPoints.isEmpty else { return }
            let region = MKCoordinateRegion(
                center: coordinate,
                latitudinalMeters: 18_000,
                longitudinalMeters: 18_000
            )
            withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.4)) {
                cameraPosition = .region(region)
            }
        }
    }

    /// After the panel moves, keep the focused stop (or the whole day) in view.
    private func refocusCamera() {
        if let focusedPlaceID,
           let place = selectedPlaces.first(where: { $0.id == focusedPlaceID }),
           place.mapCoordinate != nil {
            center(on: place)
        } else {
            framePlaces()
        }
    }

    /// Pan so `place` sits in the middle of the visible strip, keeping the
    /// current zoom unless the map is zoomed far out past the day.
    private func center(on place: PlaceRecord) {
        guard let coordinate = place.mapCoordinate else { return }
        let size = mapSize
        let dayCoordinates = selectedPlaces.compactMap(\.mapCoordinate)
        let dayFit = PlannerGeometry.fittingRegion(for: dayCoordinates, in: size, insets: mapInsets)
            .map { PlannerGeometry.metersPerPoint(for: $0, height: size.height) } ?? 0
        var metersPerPoint = visibleRegion
            .map { PlannerGeometry.metersPerPoint(for: $0, height: size.height) } ?? 0

        if metersPerPoint <= 0 || (dayFit > 0 && metersPerPoint > dayFit * 1.5) {
            metersPerPoint = dayFit
        }
        guard metersPerPoint > 0 else { return }

        let region = PlannerGeometry.region(
            placing: coordinate,
            metersPerPoint: metersPerPoint,
            in: size,
            insets: mapInsets
        )
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.4)) {
            cameraPosition = .region(region)
        }
    }

    /// Row tap: first tap highlights the stop and brings its pin into view,
    /// a second tap on the highlighted row opens its details.
    private func selectFromList(_ place: PlaceRecord) {
        guard focusedPlaceID != place.id else {
            activeSheet = .place(place)
            return
        }
        withAnimation(.easeOut(duration: 0.18)) {
            focusedPlaceID = place.id
        }
        center(on: place)
    }

    /// Pin tap: highlight the stop and scroll its row into view; tapping the
    /// highlighted pin again opens its details.
    private func selectFromMap(_ place: PlaceRecord) {
        guard focusedPlaceID != place.id else {
            activeSheet = .place(place)
            return
        }
        withAnimation(.easeOut(duration: 0.18)) {
            focusedPlaceID = place.id
        }
        if currentDetentIndex == 0 {
            detentIndex = 1
            withAnimation(reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.86)) {
                panelFraction = Self.detents[1]
            }
        }
        listScrollTarget = place.id
    }

    /// When a trip has no pinned places yet, still start the map on the destination.
    private func frameDestinationIfNeeded() async {
        guard dayMapPoints.isEmpty, store.visiblePlaces.contains(where: { $0.coordinate != nil }) == false else { return }
        guard let results = try? await MapSearchService.search(trip.destination, near: nil),
              let first = results.first else {
            return
        }

        let region = MKCoordinateRegion(
            center: first.coordinate,
            latitudinalMeters: 14_000,
            longitudinalMeters: 14_000
        )
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.5)) {
            cameraPosition = .region(region)
        }
    }

    private func loadWeather() async {
        guard let coordinate = selectedPlaces.compactMap(\.coordinate).first ?? store.visiblePlaces.compactMap(\.coordinate).first else { return }
        guard let snapshot = try? await WeatherService.current(
            latitude: coordinate.latitude,
            longitude: coordinate.longitude
        ) else {
            return
        }

        withAnimation(.easeOut(duration: 0.3)) {
            weather = snapshot
        }
    }
}

// MARK: - Layout

private struct PlannerViewport: Equatable {
    /// The planner's content size (inside the safe area).
    var size: CGSize = .zero
    var safeTop: CGFloat = 0
    var safeBottom: CGFloat = 0

    /// Before the first layout pass, assume an iPhone 16-sized screen.
    var contentHeight: CGFloat {
        size.height > 0 ? size.height : 700
    }

    var mapSize: CGSize {
        guard size.width > 0, size.height > 0 else {
            return CGSize(width: 393, height: 852)
        }
        return CGSize(width: size.width, height: size.height + safeTop + safeBottom)
    }
}

// MARK: - Place row

/// Where a stop sits on the day's route line.
struct PlannerRail: Equatable {
    var isFirst: Bool
    var isLast: Bool

    static let none: PlannerRail? = nil
}

/// One stop on the day: a numbered bead threaded on the marigold route line
/// (the same line the map draws), then the stop's details.
private struct PlannerPlaceRow: View {
    let place: PlaceRecord
    let number: Int
    let timeZoneIdentifier: String
    var isFocused = false
    /// Travel from the previous pinned stop, if any.
    var leg: PlannerTravelLeg?
    /// Recorded spend for this stop, when any.
    var costLabel: String?
    /// Position on the route line; nil draws a plain bead (unscheduled ideas).
    var rail: PlannerRail?
    /// A stop only this member sees.
    var isPrivate = false
    /// This member saved their own version of a shared stop.
    var hasOverride = false

    @ScaledMetric(relativeTo: .headline) private var scaledBeadSize: CGFloat = 28
    // A decorative route marker must leave room for the full-size stop name.
    private var beadSize: CGFloat { min(scaledBeadSize, WandererTheme.minimumTarget) }
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let leg {
                PlannerLegConnector(leg: leg, showsRail: rail != nil)
            }

            HStack(alignment: .top, spacing: 12) {
                beadColumn

                VStack(alignment: .leading, spacing: 3) {
                    Text(place.name)
                        .wandererHeading(.card)
                        .foregroundStyle(WandererTheme.ink)
                        .strikethrough(false)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 4 : 2)

                    Text(subtitle)
                        .font(.ligga(.footnote))
                        .foregroundStyle(WandererTheme.muted)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 3 : 1)

                    if isPrivate || hasOverride || place.isVisited || costLabel != nil || timeLabel != nil {
                        HStack(spacing: 6) {
                            if isPrivate {
                                chip("Only you", icon: "person.fill", tint: WandererTheme.coral)
                            } else if hasOverride {
                                chip("Your version", icon: "person", tint: WandererTheme.coral)
                            }
                            if let timeLabel {
                                chip(timeLabel, icon: "clock", tint: WandererTheme.sea)
                            }
                            if place.isVisited {
                                chip("Visited", icon: "checkmark", tint: WandererTheme.lagoon)
                            }
                            if let costLabel {
                                chip(costLabel, icon: "banknote", tint: WandererTheme.accentText)
                            }
                        }
                        .padding(.top, 2)
                    }

                    if let notes = place.notes, !notes.isEmpty {
                        Text(notes)
                            .font(.ligga(.footnote))
                            .italic()
                            .foregroundStyle(WandererTheme.muted)
                            .lineLimit(2)
                    }
                }
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)

                if let photoUrl = place.photoUrl, let url = URL(string: photoUrl) {
                    AsyncImage(url: url) { phase in
                        if let image = phase.image {
                            image.resizable().scaledToFill()
                        } else {
                            WandererTheme.fillMuted
                        }
                    }
                    .frame(width: 52, height: 52)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .padding(.vertical, 10)
                    .accessibilityHidden(true)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .contentShape(Rectangle())
    }

    private var timeLabel: String? { place.timeLabel(in: timeZoneIdentifier) }

    private var subtitle: String {
        if let address = place.address, !address.isEmpty {
            return "\(place.category.title), \(address)"
        }
        return place.category.title
    }

    /// The bead, with rail segments above and below it so consecutive rows
    /// join into one continuous line.
    private var beadColumn: some View {
        VStack(spacing: 0) {
            railSegment(visible: rail.map { !$0.isFirst } ?? false)
                .frame(height: 12)
            bead
            railSegment(visible: rail.map { !$0.isLast } ?? false)
                .frame(maxHeight: .infinity)
        }
        .frame(width: max(beadSize, 28))
    }

    private func railSegment(visible: Bool) -> some View {
        Rectangle()
            .fill(visible ? WandererTheme.route : .clear)
            .frame(width: 3)
    }

    private var bead: some View {
        ZStack {
            Circle()
                .fill(isFocused ? WandererTheme.charcoal : WandererTheme.route)
            if place.isVisited {
                Image(systemName: "checkmark")
                    .font(.system(size: beadSize * 0.42, weight: .heavy))
            } else {
                Text("\(number)")
                    .font(.system(size: beadSize * 0.46, weight: .heavy, design: .rounded))
                    .monospacedDigit()
                    .minimumScaleFactor(0.6)
            }
        }
        .foregroundStyle(isFocused ? WandererTheme.route : WandererTheme.charcoal)
        .frame(width: beadSize, height: beadSize)
        .overlay(Circle().strokeBorder(isFocused ? WandererTheme.route : .clear, lineWidth: 2))
        .accessibilityHidden(true)
    }

    private func chip(_ text: String, icon: String, tint: Color) -> some View {
        Label(text, systemImage: icon)
            .font(.ligga(.caption, weight: .semibold))
            .monospacedDigit()
            .foregroundStyle(tint)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(tint.opacity(0.12), in: Capsule())
            .accessibilityLabel(text)
    }
}

/// Travel between two stops, written beside the route line.
private struct PlannerLegConnector: View {
    let leg: PlannerTravelLeg
    var showsRail = true
    @ScaledMetric(relativeTo: .headline) private var scaledBeadSize: CGFloat = 28
    // A decorative route marker must leave room for the full-size stop name.
    private var beadSize: CGFloat { min(scaledBeadSize, WandererTheme.minimumTarget) }

    var body: some View {
        HStack(spacing: 12) {
            Rectangle()
                .fill(showsRail ? WandererTheme.route : .clear)
                .frame(width: 3)
                .frame(width: max(beadSize, 28))

            Label(leg.summary, systemImage: leg.mode.symbol)
                .font(.ligga(.footnote, weight: .medium))
                .foregroundStyle(WandererTheme.muted)
                .lineLimit(1)
                .padding(.vertical, 4)
        }
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(leg.accessibilitySummary)
    }
}

#Preview {
    NavigationStack {
        PlannerView(trip: Trip.samples[0])
    }
}

/// Which day a trip opens on: today while the trip is on, otherwise the
/// first day that has stops, otherwise day one. Nil only when there are no
/// days, which leaves the planner on unscheduled ideas.
enum PlannerStartDay {
    static func choose(days: [TripDayRecord], places: [PlaceRecord], today: Date = Date()) -> UUID? {
        let todayString = Trip.isoDay(today)
        if let current = days.first(where: { $0.date == todayString }) {
            return current.id
        }
        let sorted = days.sorted { $0.dayIndex < $1.dayIndex }
        let planned = Set(places.compactMap(\.dayId))
        return (sorted.first { planned.contains($0.id) } ?? sorted.first)?.id
    }
}

/// Bottom toast after a planner edit, with one tap to take it back. Stays
/// longer when VoiceOver is running and announces itself.
private struct UndoToast: View {
    let label: String
    let undo: () -> Void
    let dismiss: () -> Void

    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: "checkmark.circle.fill")
                .foregroundStyle(Color(hex: 0x5FD0AE))
                .accessibilityHidden(true)
            Text(label)
                .font(.ligga(.subheadline, weight: .semibold))
                .foregroundStyle(.white)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                LiggaHaptics.tap()
                undo()
            } label: {
                Text("Undo")
                    .font(.ligga(.subheadline, weight: .heavy))
                    .foregroundStyle(WandererTheme.charcoal)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 34)
                    .background(WandererTheme.route, in: Capsule())
                    .frame(minHeight: 44)
                    .contentShape(Capsule())
            }
            .buttonStyle(.liggaPressable)
            .accessibilityIdentifier("planner-undo")
        }
        .padding(.leading, 16)
        .padding(.trailing, 8)
        .padding(.vertical, 6)
        .background(WandererTheme.charcoal, in: Capsule())
        .shadow(color: .black.opacity(0.25), radius: 12, x: 0, y: 6)
        .accessibilityElement(children: .contain)
        .task(id: label) {
            AccessibilityNotification.Announcement("\(label). Undo available.").post()
            try? await Task.sleep(for: .seconds(voiceOver ? 12 : 5))
            dismiss()
        }
    }
}
