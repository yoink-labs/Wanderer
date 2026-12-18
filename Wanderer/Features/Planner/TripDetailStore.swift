import Combine
import CoreLocation
import Foundation
import Network

/// What the trip's server can do beyond the original API. Installed builds
/// can meet an older server, so newer features stay hidden until the server
/// shows it has them. Everything that decides this lives in
/// `TripDetailStore.learn(_:)`.
struct ServerCapabilities: Equatable {
    /// Files can link to a booking or an expense and carry a kind.
    var linkedFiles: Bool
    /// `GET /v1/updates` exists. An unmatched-route 404 turns it off for the
    /// app session.
    var updatesFeed: Bool
}

/// Everything inside one trip, loaded from the Wanderer API.
@MainActor
final class TripDetailStore: ObservableObject {
    let trip: Trip

    @Published private(set) var days: [TripDayRecord] = []
    @Published private(set) var suggestions: [PlaceRecord] = []
    @Published private(set) var places: [PlaceRecord] = []
    @Published private(set) var reservations: [ReservationRecord] = []
    @Published private(set) var expenses: [ExpenseRecord] = []
    @Published private(set) var expenseSplits: [ExpenseSplitRecord] = []
    @Published private(set) var settlements: [SettlementRecord] = []
    private var membershipRevision = 0
    @Published private(set) var members: [TripMemberProfile] = []
    @Published private(set) var checklist: [ChecklistRecord] = []
    @Published private(set) var lists: [TripListRecord] = []
    /// What other people see: the shared rows exactly as stored.
    @Published private(set) var personal: PersonalLayerRecord = .empty
    /// Keyed by reservation id; missing when no live status is available.
    @Published private(set) var flightStatuses: [String: FlightLookupEnvelope] = [:]
    @Published private(set) var flightAttribution: String?
    @Published private(set) var flightBudget: FlightBudget?
    /// `GET /v1/updates` for this trip, newest first. Empty hides the list.
    @Published private(set) var updates: [TripUpdateRecord] = []
    @Published private(set) var capabilities: ServerCapabilities
    @Published private(set) var isLoading = false
    @Published private(set) var cloudUserId: UUID?
    @Published private(set) var isChangingDays = false
    @Published var selectedDayHint: UUID?
    @Published var errorMessage: String?

    /// Every file on the trip: the Files screen, receipts and booking files.
    let attachments: AttachmentsStore

    /// Set only by tests, to run the store against an isolated local server.
    private let apiOverride: WandererAPI?
    private var pathMonitor: NWPathMonitor?
    @Published private var connected = false
    private var attachmentsChange: AnyCancellable?
    /// Remembered for the app session so a server without the feed is not
    /// asked again on every refresh.
    private static var updatesFeedMissing = false

    init(trip: Trip, api: WandererAPI? = nil) {
        self.trip = trip
        self.apiOverride = api
        self.attachments = AttachmentsStore(tripID: trip.id, api: api)
        // Guest trips (and tests) run on the device's local server, which
        // stores links and has no feed.
        let onDevice = api != nil || LocalTrips.isActive
        self.capabilities = ServerCapabilities(
            linkedFiles: onDevice,
            updatesFeed: !onDevice && !Self.updatesFeedMissing
        )
        if !onDevice {
            let monitor = NWPathMonitor()
            monitor.pathUpdateHandler = { [weak self] path in
                Task { @MainActor in self?.connected = path.status == .satisfied }
            }
            monitor.start(queue: .main)
            pathMonitor = monitor
        }
        // Expense and booking rows show file counts: re-render with the files.
        attachmentsChange = attachments.objectWillChange.sink { [weak self] _ in
            self?.objectWillChange.send()
        }
    }

    deinit { pathMonitor?.cancel() }

    // MARK: - Undo / redo

    /// One reversible planner edit.
    struct PlannerChange {
        let label: String
        let undo: @MainActor () async -> Void
        let redo: @MainActor () async -> Void
    }

    @Published private(set) var undoStack: [PlannerChange] = []
    @Published private(set) var redoStack: [PlannerChange] = []
    /// The latest change, for the "Undo" toast. Cleared when undone.
    @Published private(set) var lastChange: PlannerChange?
    @Published private(set) var changeCount = 0
    private var isReplaying = false
    /// A removed place comes back with a new id; older undo steps follow
    /// this map so they still find it.
    private var idAliases: [UUID: UUID] = [:]
    static let undoLimit = 30

    var canUndo: Bool { !undoStack.isEmpty }
    var canRedo: Bool { !redoStack.isEmpty }

    private func resolve(_ id: UUID) -> UUID {
        var current = id
        var hops = 0
        while let next = idAliases[current], hops < 64 {
            current = next
            hops += 1
        }
        return current
    }

    private func record(_ change: PlannerChange) {
        guard !isReplaying else { return }
        undoStack.append(change)
        if undoStack.count > Self.undoLimit { undoStack.removeFirst(undoStack.count - Self.undoLimit) }
        redoStack.removeAll()
        lastChange = change
        changeCount += 1
    }

    func undo() async {
        guard let change = undoStack.popLast() else { return }
        isReplaying = true
        await change.undo()
        isReplaying = false
        redoStack.append(change)
        lastChange = nil
        changeCount += 1
    }

    func redo() async {
        guard let change = redoStack.popLast() else { return }
        isReplaying = true
        await change.redo()
        isReplaying = false
        undoStack.append(change)
        lastChange = nil
        changeCount += 1
    }

    func dismissLastChange() {
        lastChange = nil
    }

    /// Puts the given places, in order, at positions 0... within their day.
    private func applyOrder(_ ids: [UUID]) async {
        guard let cloud else { return }
        for (index, original) in ids.enumerated() {
            let id = resolve(original)
            _ = try? await cloud.updatePlace(tripID: trip.id, placeID: id, body: ["position": .integer(index)])
        }
        await reloadPlaces()
    }

    /// Re-creates a removed place with every field it had, and returns its new id.
    private func recreate(_ place: PlaceRecord) async -> UUID? {
        guard let cloud else { return nil }
        let body: [String: JSONValue] = [
            "day_id": .optional(place.dayId.map(resolve)),
            "list_id": .optional(place.listId),
            "name": .string(place.name),
            "address": .optional(place.address),
            "lat": .optional(place.lat),
            "lng": .optional(place.lng),
            "category": .string(place.category.rawValue),
            "notes": .optional(place.notes),
            "website": .optional(place.website),
            "phone": .optional(place.phone),
            "price_level": .optional(place.priceLevel),
            "rating": .optional(place.rating),
            "photo_url": .optional(place.photoUrl),
            "start_time": .optional(place.startTime),
            "end_time": .optional(place.endTime),
            "position": .integer(place.position)
        ]
        guard let created = try? await cloud.addPlace(tripID: trip.id, body: body) else { return nil }
        if let visitedAt = place.visitedAt {
            _ = try? await cloud.setPlaceVisited(tripID: trip.id, placeID: created.id, visitedAt: visitedAt)
        }
        idAliases[resolve(place.id)] = created.id
        return created.id
    }

    /// Guest trips live on the device and go through the local server; signed
    /// in, the same calls go to the Worker.
    private var cloud: WandererAPI? {
        if let apiOverride { return apiOverride }
        return LocalTrips.isActive ? LocalTripServer.api() : CloudSession.shared.api
    }

    var currentUserId: UUID? { cloudUserId }

    /// Share and Expenses must see the same set of active members.
    func refreshAttributions() async throws {
        guard let cloud else { throw APIError.notConfigured }
        async let payments = cloud.expenses(tripID: trip.id)
        async let shares = cloud.expenseSplits(tripID: trip.id)
        async let transfers = cloud.settlements(tripID: trip.id)
        (expenses, expenseSplits, settlements) = try await (payments, shares, transfers)
    }

    func refreshMembers() async throws {
        guard let cloud else { throw APIError.notConfigured }
        let revision = membershipRevision
        let latest = try await cloud.members(tripID: trip.id)
        if membershipRevision == revision {
            membershipRevision += 1
            members = latest
        }
        if cloudUserId == nil { cloudUserId = try await cloud.profile().id }
    }

    func removeMember(_ member: TripMemberProfile) async throws {
        guard let cloud, !LocalTrips.isActive else { throw APIError.notConfigured }
        try await cloud.removeMember(tripID: trip.id, userID: member.userId)
        membershipRevision += 1
        members.removeAll { $0.userId == member.userId }
    }

    // MARK: - Personal layer

    private static func personalKey(_ id: UUID) -> String {
        id.uuidString.lowercased()
    }

    private func overrideMap() -> [String: PersonalOverrideRecord] {
        Dictionary(personal.overrides.map { ($0.itemId.lowercased(), $0) }, uniquingKeysWith: { first, _ in first })
    }

    /// Shared places with this member's replacements applied, plus the places
    /// only they added. Everyone else's view is untouched.
    var visiblePlaces: [PlaceRecord] {
        let overrides = overrideMap()
        let hidden = Set(personal.overrides.filter(\.hidden).map { $0.itemId.lowercased() })
        let shared = places
            .filter { !hidden.contains(Self.personalKey($0.id)) }
            .map { apply(overrides[Self.personalKey($0.id)], to: $0) }
        return shared + personal.privatePlaces
    }

    /// Shared reservations with replacements and this member's private
    /// bookings. Used everywhere the planner lists bookings.
    var visibleReservations: [ReservationRecord] {
        let overrides = overrideMap()
        let hidden = Set(personal.overrides.filter(\.hidden).map { $0.itemId.lowercased() })
        let shared = reservations
            .filter { !hidden.contains(Self.personalKey($0.id)) }
            .map { apply(overrides[Self.personalKey($0.id)], to: $0) }
        return shared + personal.privateReservations
    }

    func isPrivate(_ place: PlaceRecord) -> Bool {
        personal.privatePlaces.contains { $0.id == place.id }
    }

    func isPrivate(_ reservation: ReservationRecord) -> Bool {
        personal.privateReservations.contains { $0.id == reservation.id }
    }

    /// The active replacement for a shared row, if the member made one.
    func personalOverride(for id: UUID) -> PersonalOverrideRecord? {
        let key = Self.personalKey(id)
        return personal.overrides.first { $0.itemId.lowercased() == key }
    }

    func flightStatus(for reservationID: UUID) -> FlightStatusRecord? {
        flightStatuses[Self.personalKey(reservationID)]?.flight
    }

    private func apply(_ override: PersonalOverrideRecord?, to place: PlaceRecord) -> PlaceRecord {
        guard let data = override?.data, !data.isEmpty else { return place }
        var updated = place
        if let value = data["name"]?.stringValue { updated.name = value }
        if let value = data["address"] { updated.address = value.stringValue }
        if let value = data["category"]?.stringValue.flatMap(PlaceCategory.init(rawValue:)) {
            updated.category = value
        }
        if let value = data["notes"] { updated.notes = value.stringValue }
        if let value = data["website"] { updated.website = value.stringValue }
        if let value = data["phone"] { updated.phone = value.stringValue }
        if let value = data["start_time"] { updated.startTime = value.stringValue }
        if let value = data["end_time"] { updated.endTime = value.stringValue }
        return updated
    }

    private func apply(_ override: PersonalOverrideRecord?, to reservation: ReservationRecord) -> ReservationRecord {
        guard let data = override?.data, !data.isEmpty else { return reservation }
        var updated = reservation
        if let value = data["title"]?.stringValue { updated.title = value }
        if let value = data["provider"] { updated.provider = value.stringValue }
        if let value = data["confirmation_code"] { updated.confirmationCode = value.stringValue }
        if let value = data["start_at"] { updated.startAt = value.stringValue }
        if let value = data["end_at"] { updated.endAt = value.stringValue }
        if let value = data["start_location"] { updated.startLocation = value.stringValue }
        if let value = data["end_location"] { updated.endLocation = value.stringValue }
        if let value = data["notes"] { updated.notes = value.stringValue }
        if let value = data["cost"]?.doubleValue { updated.cost = value }
        if let value = data["currency"]?.stringValue { updated.currency = value }
        return updated
    }

    func hideForMe(_ place: PlaceRecord) async {
        await setOverride(for: place, hidden: true, data: [:])
    }

    func hideReservationForMe(_ reservation: ReservationRecord) async {
        guard let cloud else { return }
        do {
            _ = try await cloud.setPersonalOverride(
                tripID: trip.id,
                itemType: "reservation",
                itemID: reservation.id,
                hidden: true,
                data: [:]
            )
            await reloadPersonal()
        } catch {
            errorMessage = "Couldn't hide that booking: \(error.localizedDescription)"
        }
    }

    func restoreReservationForMe(_ reservation: ReservationRecord) async {
        guard let cloud else { return }
        do {
            try await cloud.clearPersonalOverride(tripID: trip.id, itemType: "reservation", itemID: reservation.id)
            await reloadPersonal()
        } catch {
            errorMessage = "Couldn't restore that booking: \(error.localizedDescription)"
        }
    }

    func restoreForMe(_ place: PlaceRecord) async {
        guard let cloud else { return }
        do {
            try await cloud.clearPersonalOverride(tripID: trip.id, itemType: "place", itemID: place.id)
            await reloadPersonal()
        } catch {
            errorMessage = "Couldn't restore that stop: \(error.localizedDescription)"
        }
    }

    /// Saves a replacement that only this member sees.
    func updateForMe(_ place: PlaceRecord, name: String, notes: String?, category: PlaceCategory) async {
        var data: [String: JSONValue] = ["name": .string(name), "category": .string(category.rawValue)]
        data["notes"] = .optional(notes)
        await setOverride(for: place, hidden: false, data: data)
    }

    func setOverride(for place: PlaceRecord, hidden: Bool, data: [String: JSONValue]) async {
        guard let cloud else { return }
        do {
            _ = try await cloud.setPersonalOverride(
                tripID: trip.id,
                itemType: "place",
                itemID: place.id,
                hidden: hidden,
                data: data
            )
            await reloadPersonal()
        } catch {
            errorMessage = "Couldn't update your private view: \(error.localizedDescription)"
        }
    }

    /// A stop only this member sees. Private stops can sit on a day like any
    /// other stop but never appear in another member's itinerary.
    func addPrivatePlace(
        name: String,
        address: String?,
        latitude: Double?,
        longitude: Double?,
        category: PlaceCategory,
        dayID: UUID?
    ) async {
        guard let cloud else { return }
        do {
            _ = try await cloud.addPrivatePlace(tripID: trip.id, body: [
                "name": .string(name),
                "address": .optional(address),
                "lat": .optional(latitude),
                "lng": .optional(longitude),
                "category": .string(category.rawValue),
                "day_id": .optional(dayID),
                "position": .integer(places(for: dayID).count)
            ])
            await reloadPersonal()
        } catch {
            errorMessage = "Couldn't add your private stop: \(error.localizedDescription)"
        }
    }

    func deletePrivatePlace(_ place: PlaceRecord) async {
        guard let cloud else { return }
        do {
            try await cloud.deletePrivatePlace(tripID: trip.id, placeID: place.id)
            await reloadPersonal()
        } catch {
            errorMessage = "Couldn't remove that private stop: \(error.localizedDescription)"
        }
    }

    func addPrivateReservation(
        type: ReservationType,
        title: String,
        provider: String?,
        confirmationCode: String?,
        startAt: Date?,
        endAt: Date?,
        startLocation: String?,
        endLocation: String?,
        cost: Double?,
        currency: String,
        notes: String?,
        flightNumber: String?,
        flightDate: String?
    ) async {
        guard let cloud else { return }
        var metadata: [String: JSONValue] = [:]
        if let flightNumber { metadata["flight_number"] = .string(flightNumber) }
        if let flightDate { metadata["flight_date"] = .string(flightDate) }
        do {
            _ = try await cloud.addPrivateReservation(tripID: trip.id, body: [
                "type": .string(type.rawValue),
                "title": .string(title),
                "provider": .optional(provider),
                "confirmation_code": .optional(confirmationCode),
                "start_at": .optional(Self.timestamp(startAt)),
                "end_at": .optional(Self.timestamp(endAt)),
                "start_location": .optional(startLocation),
                "end_location": .optional(endLocation),
                "cost": .optional(cost),
                "currency": .string(currency),
                "notes": .optional(notes),
                "metadata": .object(metadata)
            ])
            await reloadPersonal()
            await refreshFlights()
        } catch {
            errorMessage = "Couldn't add your private booking: \(error.localizedDescription)"
        }
    }

    func deletePrivateReservation(_ reservation: ReservationRecord) async {
        guard let cloud else { return }
        do {
            try await cloud.deletePrivateReservation(tripID: trip.id, reservationID: reservation.id)
            await reloadPersonal()
        } catch {
            errorMessage = "Couldn't remove that private booking: \(error.localizedDescription)"
        }
    }

    private func reloadPersonal() async {
        guard let cloud else { return }
        if let loaded = try? await cloud.personal(tripID: trip.id) {
            personal = loaded
        }
    }

    /// Quietly re-reads the collaborative parts of the trip. Used by the
    /// planner's 30-second refresh and pull-to-refresh, so a tripmate's edit
    /// appears without closing and reopening the trip.
    func refreshCollaboration() async {
        guard let cloud else { return }
        async let daysTask = try? cloud.days(tripID: trip.id)
        async let placesTask = try? cloud.allPlaces(tripID: trip.id)
        async let reservationsTask = try? cloud.reservations(tripID: trip.id)
        async let listsTask = try? cloud.lists(tripID: trip.id)
        async let personalTask = try? cloud.personal(tripID: trip.id)
        // Booking and expense rows show file counts; a tripmate's upload
        // should reach them too. Publishes only when the list changed.
        async let filesTask: Void = refreshAttachments()

        if let loaded = await daysTask { days = loaded }
        if let loaded = await placesTask { splitPlaces(loaded) }
        if let loaded = await reservationsTask { reservations = loaded }
        if let loaded = await listsTask { lists = loaded }
        if let loaded = await personalTask { personal = loaded }
        await filesTask
    }

    /// Pulls live status for this trip's flights, and the updates feed
    /// alongside it. Failure is silent: the itinerary still works without it.
    func refreshFlights() async {
        guard let cloud else { return }
        async let feed: Void = refreshUpdates()
        if reservations.contains(where: { $0.type == .flight })
            || personal.privateReservations.contains(where: { $0.type == .flight }),
           let envelope = try? await cloud.tripFlights(tripID: trip.id) {
            flightStatuses = envelope.flights
            flightAttribution = envelope.attribution
            flightBudget = envelope.budget
            FlightAlerts.process(tripTitle: trip.title, statuses: envelope.flights)
        }
        await feed
    }

    // MARK: - Linked files and updates

    var supportsLinkedFiles: Bool { capabilities.linkedFiles }

    func receipts(for expense: ExpenseRecord) -> [AttachmentRecord] {
        attachments.files(forExpense: expense.id)
    }

    func files(for reservation: ReservationRecord) -> [AttachmentRecord] {
        attachments.files(forReservation: reservation.id)
    }

    /// Re-reads the trip's files: on open, when a files screen opens, and
    /// with every collaboration refresh (30-second and pull-to-refresh).
    func refreshAttachments(reportingErrors: Bool = false) async {
        if let loaded = await attachments.refresh(reportingErrors: reportingErrors) {
            learn(.attachmentsListed(loaded))
        }
    }

    /// Reads the updates feed for this trip. Guest trips have no feed.
    func refreshUpdates() async {
        guard capabilities.updatesFeed, let cloud else { return }
        do {
            let envelope = try await cloud.updates(tripID: trip.id)
            updates = envelope.updates.sorted { ($0.createdAt ?? "") > ($1.createdAt ?? "") }
            learn(.updatesFeedAnswered)
        } catch let error as APIError where error.isNotFound && error.code == "not_found" {
            // Only an unmatched route ("No such route.") means the server has
            // no feed. `trip_not_found` (deleted trip, removed member) does not.
            updates = []
            learn(.updatesFeedMissing)
        } catch let error as APIError where error.isNotFound {
            updates = []
        } catch {
            // Offline or a blip: keep the last list.
        }
    }

    private enum CapabilityEvidence {
        case attachmentsListed([AttachmentRecord])
        case updatesFeedAnswered
        case updatesFeedMissing
    }

    /// The one place that infers what the server supports.
    private func learn(_ evidence: CapabilityEvidence) {
        var next = capabilities
        switch evidence {
        case .attachmentsListed(let files):
            // Only servers that store links return `kind`.
            if files.contains(where: { $0.kindRaw != nil }) { next.linkedFiles = true }
        case .updatesFeedAnswered:
            // The feed shipped in the same release as file links.
            next.linkedFiles = true
        case .updatesFeedMissing:
            Self.updatesFeedMissing = true
            next.updatesFeed = false
        }
        if next != capabilities { capabilities = next }
    }

    func places(for dayID: UUID?) -> [PlaceRecord] {
        visiblePlaces
            .filter { $0.dayId == dayID }
            .sorted { $0.position < $1.position }
    }

    var unassignedPlaces: [PlaceRecord] {
        places(for: nil)
    }

    /// Total recorded cost for a stop, from expenses tagged with its id.
    func cost(for place: PlaceRecord) -> Double {
        expenses
            .filter { $0.placeId == place.id }
            .reduce(0) { $0 + $1.amount }
    }

    /// Unscheduled places grouped by list, ordered by list position. Loose
    /// places (no list) come last.
    var unscheduledGroups: [(list: TripListRecord?, places: [PlaceRecord])] {
        let loose = unassignedPlaces
        var groups = lists
            .sorted { $0.position < $1.position }
            .map { list in
                (list: list as TripListRecord?, places: loose.filter { $0.listId == list.id })
            }
        let withoutList = loose.filter { $0.listId == nil }
        if !withoutList.isEmpty {
            groups.append((list: nil, places: withoutList))
        }
        return groups
    }

    var visitedPlaces: [PlaceRecord] {
        visiblePlaces.filter(\.isVisited).sorted { ($0.visitedAt ?? "") < ($1.visitedAt ?? "") }
    }

    // MARK: - Load

    func load() async {
        guard let cloud else {
            errorMessage = APIError.notConfigured.message
            return
        }
        isLoading = true
        defer { isLoading = false }
        do {
            async let daysTask = cloud.days(tripID: trip.id)
            async let placesTask = cloud.allPlaces(tripID: trip.id)
            async let reservationsTask = cloud.reservations(tripID: trip.id)
            async let expensesTask = cloud.expenses(tripID: trip.id)
            async let checklistTask = cloud.checklist(tripID: trip.id)
            let revision = membershipRevision
            async let membersTask = cloud.members(tripID: trip.id)
            async let splitsTask = cloud.expenseSplits(tripID: trip.id)
            async let settlementsTask = cloud.settlements(tripID: trip.id)
            async let listsTask = cloud.lists(tripID: trip.id)
            // The personal layer is optional: guest trips and older servers
            // simply have none, and that must not fail the whole load.
            async let personalTask = try? cloud.personal(tripID: trip.id)

            let (loadedDays, loadedPlaces, loadedReservations, loadedExpenses, loadedChecklist, loadedMembers, loadedSplits, loadedSettlements, loadedLists, loadedPersonal) =
                try await (daysTask, placesTask, reservationsTask, expensesTask, checklistTask, membersTask, splitsTask, settlementsTask, listsTask, personalTask)

            days = loadedDays
            splitPlaces(loadedPlaces)
            reservations = loadedReservations
            expenses = loadedExpenses
            checklist = loadedChecklist
            // Share can finish a newer refresh or removal while the other requests run.
            if membershipRevision == revision { members = loadedMembers }
            expenseSplits = loadedSplits
            settlements = loadedSettlements
            lists = loadedLists
            personal = loadedPersonal ?? .empty
            if let id = try? await cloud.profile().id { cloudUserId = id }
            errorMessage = nil

            // Sample trips ship as an itinerary you can read, not an empty
            // shell: fill them in the first time one is opened.
            if LocalTrips.isActive, places.isEmpty, SampleItinerary.isSample(trip) {
                await SampleItinerary.seedIfNeeded(trip: trip, api: cloud)
                if let seededPlaces = try? await cloud.allPlaces(tripID: trip.id), !seededPlaces.isEmpty {
                    splitPlaces(seededPlaces)
                    reservations = (try? await cloud.reservations(tripID: trip.id)) ?? reservations
                }
            }

            // Live flight status is a background nicety; never block opening
            // a trip on a paid lookup. Files load the same way.
            Task { await refreshFlights() }
            Task { await refreshAttachments() }
        } catch {
            errorMessage = "Couldn't load this trip: \(error.localizedDescription)"
        }
    }

    // MARK: - Places

    /// Adds a place unless the same one is already in this trip, so a slow
    /// search or a double tap can't produce two identical stops.
    /// Returns false when it was already there.
    @discardableResult
    func addPlaceIfNew(
        name: String,
        address: String?,
        latitude: Double?,
        longitude: Double?,
        category: PlaceCategory,
        dayID: UUID?,
        website: String? = nil,
        phone: String? = nil
    ) async -> Bool {
        if isDuplicate(name: name, latitude: latitude, longitude: longitude) {
            return false
        }
        await addPlace(
            name: name,
            address: address,
            latitude: latitude,
            longitude: longitude,
            category: category,
            dayID: dayID,
            website: website,
            phone: phone
        )
        return true
    }

    @discardableResult
    func addPrivatePlaceIfNew(
        name: String,
        address: String?,
        latitude: Double?,
        longitude: Double?,
        category: PlaceCategory,
        dayID: UUID?
    ) async -> Bool {
        if isPrivateDuplicate(name: name, latitude: latitude, longitude: longitude) {
            return false
        }
        await addPrivatePlace(
            name: name,
            address: address,
            latitude: latitude,
            longitude: longitude,
            category: category,
            dayID: dayID
        )
        return true
    }

    /// Same name, or within ~75 m of an existing stop, counts as the same
    /// place. Search results for one museum differ by a few metres, so the
    /// distance check catches "Museo X" vs "Museo X, Av. del Libertador".
    private func isDuplicate(name: String, latitude: Double?, longitude: Double?) -> Bool {
        places.contains(where: { place in
            matches(place.name, place.lat, place.lng, name, latitude, longitude)
        })
    }

    private func isPrivateDuplicate(name: String, latitude: Double?, longitude: Double?) -> Bool {
        personal.privatePlaces.contains(where: { place in
            matches(place.name, place.lat, place.lng, name, latitude, longitude)
        })
    }

    private func matches(
        _ existingName: String,
        _ existingLat: Double?,
        _ existingLng: Double?,
        _ name: String,
        _ latitude: Double?,
        _ longitude: Double?
    ) -> Bool {
        if existingName.compare(name, options: [.caseInsensitive, .diacriticInsensitive]) == .orderedSame {
            return true
        }
        guard let existingLat, let existingLng, let latitude, let longitude else { return false }
        let metres = CLLocation(latitude: existingLat, longitude: existingLng)
            .distance(from: CLLocation(latitude: latitude, longitude: longitude))
        return metres < 75
    }

    func addPlace(
        name: String,
        address: String?,
        latitude: Double?,
        longitude: Double?,
        category: PlaceCategory,
        dayID: UUID?,
        website: String? = nil,
        phone: String? = nil
    ) async {
        guard let cloud else { return }
        do {
            let position = (places(for: dayID).map(\.position).max() ?? -1) + 1
            _ = try await cloud.addPlace(tripID: trip.id, body: [
                "day_id": .optional(dayID),
                "name": .string(name),
                "address": .optional(address),
                "lat": .optional(latitude),
                "lng": .optional(longitude),
                "category": .string(category.rawValue),
                "website": .optional(website),
                "phone": .optional(phone),
                "position": .integer(position)
            ])
            await reloadPlaces()
        } catch {
            errorMessage = "Couldn't add that place: \(error.localizedDescription)"
        }
    }

    func updatePlace(_ place: PlaceRecord, name: String, notes: String?, category: PlaceCategory) async {
        guard let cloud else { return }
        do {
            if isPrivate(place) {
                _ = try await cloud.updatePrivatePlace(tripID: trip.id, placeID: place.id, body: [
                    "name": .string(name),
                    "notes": .optional(notes),
                    "category": .string(category.rawValue)
                ])
                await reloadPersonal()
                return
            }
            _ = try await cloud.updatePlace(tripID: trip.id, placeID: place.id, body: [
                "name": .string(name),
                "notes": .optional(notes),
                "category": .string(category.rawValue)
            ])
            await reloadPlaces()
        } catch {
            errorMessage = "Couldn't save that place: \(error.localizedDescription)"
        }
    }

    func deletePlace(_ place: PlaceRecord) async {
        guard let cloud else { return }
        if isPrivate(place) {
            await deletePrivatePlace(place)
            return
        }
        do {
            try await cloud.deletePlace(tripID: trip.id, placeID: place.id)
            places.removeAll { $0.id == place.id }
            // Neighbours keep their order; the restored stop goes back to its slot.
            let snapshot = place
            let neighbours = places(for: place.dayId).map(\.id)
            record(PlannerChange(
                label: "Removed \(place.name)",
                undo: { [weak self] in
                    guard let self, let restored = await self.recreate(snapshot) else { return }
                    var order = neighbours.map(self.resolve)
                    order.insert(restored, at: min(max(0, snapshot.position), order.count))
                    await self.applyOrder(order)
                },
                redo: { [weak self] in
                    guard let self, let cloud = self.cloud else { return }
                    let current = self.resolve(snapshot.id)
                    try? await cloud.deletePlace(tripID: self.trip.id, placeID: current)
                    await self.reloadPlaces()
                }
            ))
        } catch {
            errorMessage = "Couldn't remove that place: \(error.localizedDescription)"
        }
    }

    func movePlaces(in dayID: UUID?, fromOffsets: IndexSet, toOffset: Int) async {
        var items = places(for: dayID)
        let before = items.map(\.id)
        items.move(fromOffsets: fromOffsets, toOffset: toOffset)
        let after = items.map(\.id)
        if before != after {
            record(PlannerChange(
                label: "Reordered stops",
                undo: { [weak self] in await self?.applyOrder(before) },
                redo: { [weak self] in await self?.applyOrder(after) }
            ))
        }
        places = places.filter { $0.dayId != dayID } + items
        guard let cloud else { return }

        for (index, item) in items.enumerated() where item.position != index {
            do {
                _ = try await cloud.updatePlace(
                    tripID: trip.id,
                    placeID: item.id,
                    body: ["position": .integer(index)]
                )
            } catch {
                errorMessage = "Couldn't reorder places: \(error.localizedDescription)"
                return
            }
        }
        await reloadPlaces()
    }

    func optimizeRoute(for dayID: UUID?) async {
        let items = places(for: dayID)
        guard items.count > 1, let cloud else { return }

        let withCoordinates = items.filter { $0.coordinate != nil }
        guard withCoordinates.count > 1 else { return }

        var remaining = withCoordinates
        var ordered: [PlaceRecord] = []
        var current = remaining.removeFirst()
        ordered.append(current)

        while !remaining.isEmpty {
            guard let nearestIndex = remaining.indices.min(by: {
                distance(current, remaining[$0]) < distance(current, remaining[$1])
            }) else { break }
            current = remaining.remove(at: nearestIndex)
            ordered.append(current)
        }

        let finalOrder = ordered + items.filter { $0.coordinate == nil }
        let before = items.map(\.id)
        let after = finalOrder.map(\.id)
        if before != after {
            record(PlannerChange(
                label: "Optimized the route",
                undo: { [weak self] in await self?.applyOrder(before) },
                redo: { [weak self] in await self?.applyOrder(after) }
            ))
        }

        do {
            for (index, place) in finalOrder.enumerated() {
                _ = try await cloud.updatePlace(
                    tripID: trip.id,
                    placeID: place.id,
                    body: ["position": .integer(index)]
                )
            }
            await reloadPlaces()
        } catch {
            errorMessage = "Couldn't optimize the route: \(error.localizedDescription)"
        }
    }

    private func distance(_ lhs: PlaceRecord, _ rhs: PlaceRecord) -> Double {
        guard let a = lhs.coordinate, let b = rhs.coordinate else {
            return .greatestFiniteMagnitude
        }
        let earthRadius = 6_371_000.0
        let lat1 = a.latitude * .pi / 180
        let lat2 = b.latitude * .pi / 180
        let deltaLat = (b.latitude - a.latitude) * .pi / 180
        let deltaLon = (b.longitude - a.longitude) * .pi / 180
        let h = sin(deltaLat / 2) * sin(deltaLat / 2)
            + cos(lat1) * cos(lat2) * sin(deltaLon / 2) * sin(deltaLon / 2)
        return 2 * earthRadius * asin(min(1, sqrt(h)))
    }

    /// Sets (or clears) a stop's start time, which is what the AI day plan
    /// writes when it schedules a day.
    @discardableResult
    func setStartTime(_ place: PlaceRecord, to time: String?) async -> Bool {
        guard let cloud else { return false }
        do {
            _ = try await cloud.updatePlace(tripID: trip.id, placeID: place.id, body: [
                "start_time": .optional(time)
            ])
            if let index = places.firstIndex(where: { $0.id == place.id }) {
                places[index].startTime = time
            }
            return true
        } catch {
            errorMessage = "Couldn't set the time for \(place.name): \(error.localizedDescription)"
            return false
        }
    }

    private func splitPlaces(_ rows: [PlaceRecord]) {
        places = rows.filter { ($0.status ?? "planned") == "planned" }
        suggestions = rows.filter { ($0.status ?? "planned") != "planned" }
    }

    func canDelete(_ comment: PlaceCommentRecord) -> Bool {
        LocalTrips.isActive || comment.userId == currentUserId ||
            members.contains { $0.userId == currentUserId && $0.role == .owner }
    }

    func vote(on place: PlaceRecord, value: Int) async throws {
        guard let cloud else { throw APIError.notConfigured }
        let summary = try await cloud.votePlace(tripID: trip.id, placeID: place.id, value: value)
        guard let i = suggestions.firstIndex(where: { $0.id == place.id }) else { return }
        var updated = suggestions[i]
        updated.upvotes = summary.upvotes
        updated.downvotes = summary.downvotes
        updated.myVote = summary.myVote
        updated.score = summary.score
        suggestions[i] = updated
    }

    func comments(for place: PlaceRecord) async throws -> [PlaceCommentRecord] {
        guard let cloud else { throw APIError.notConfigured }
        let rows = try await cloud.placeComments(tripID: trip.id, placeID: place.id)
        if let i = suggestions.firstIndex(where: { $0.id == place.id }) {
            suggestions[i].commentCount = rows.count
        }
        return rows
    }

    func addComment(to place: PlaceRecord, body: String) async throws -> PlaceCommentRecord {
        guard let cloud else { throw APIError.notConfigured }
        let row = try await cloud.addPlaceComment(tripID: trip.id, placeID: place.id, body: body)
        adjustCount(place, by: 1)
        return row
    }

    func deleteComment(_ comment: PlaceCommentRecord, on place: PlaceRecord) async throws {
        guard let cloud else { throw APIError.notConfigured }
        try await cloud.deletePlaceComment(tripID: trip.id, placeID: place.id, commentID: comment.id)
        adjustCount(place, by: -1)
    }

    private func adjustCount(_ place: PlaceRecord, by delta: Int) {
        if let i = suggestions.firstIndex(where: { $0.id == place.id }) {
            suggestions[i].commentCount = max(0, (suggestions[i].commentCount ?? 0) + delta)
        }
    }

    var canInteract: Bool {
        if LocalTrips.isActive || apiOverride?.session is LocalTripServer { return true }
        return connected && cloud != nil && members.contains { $0.userId == currentUserId }
    }

    var canEditSuggestions: Bool {
        LocalTrips.isActive || members.contains { $0.userId == currentUserId && $0.role != .viewer }
    }

    func addSuggestion(_ result: MapSearchResult, tags: [String]) async throws -> Bool {
        guard canEditSuggestions, let cloud else { throw APIError.notConfigured }
        guard !(places + suggestions).contains(where: { $0.name.caseInsensitiveCompare(result.name) == .orderedSame }) else {
            return false
        }
        let place = try await cloud.addPlace(tripID: trip.id, body: [
            "status": .string("suggested"), "tags": .array(tags.map(JSONValue.string)),
            "name": .string(result.name), "category": .string(result.category.rawValue),
            "lat": .number(result.latitude), "lng": .number(result.longitude),
            "address": .optional(result.address), "website": .optional(result.website),
            "phone": .optional(result.phone), "position": .integer((suggestions.map(\.position).max() ?? -1) + 1)
        ])
        suggestions.append(place)
        return true
    }

    func promote(_ place: PlaceRecord, to dayID: UUID?) async {
        let position = (places.filter { $0.dayId == dayID }.map(\.position).max() ?? -1) + 1
        await changeSuggestion(place, status: "planned", fields: [
            "day_id": .optional(dayID), "position": .integer(position)
        ])
    }

    func setSuggestionTags(_ place: PlaceRecord, tags: [String]) async {
        await changeSuggestion(place, fields: ["tags": .array(tags.map(JSONValue.string))])
    }

    func saveToIdeas(_ place: PlaceRecord) async { await promote(place, to: nil) }
    func maybe(_ place: PlaceRecord) async { await changeSuggestion(place, status: "maybe") }
    func dismiss(_ place: PlaceRecord) async { await changeSuggestion(place, status: "dismissed") }
    func restore(_ place: PlaceRecord) async { await changeSuggestion(place, status: "suggested") }

    private func changeSuggestion(_ place: PlaceRecord, status: String? = nil, fields: [String: JSONValue] = [:]) async {
        guard canEditSuggestions, let cloud else { return }
        do {
            var body = fields
            if let status { body["status"] = .string(status) }
            if status == "planned", case .null = body["day_id"] {
                body["start_time"] = .null
                body["end_time"] = .null
            }
            _ = try await cloud.updatePlace(tripID: trip.id, placeID: place.id, body: body)
            await reloadPlaces()
        } catch {
            errorMessage = "Couldn't update suggestion: \(error.localizedDescription)"
        }
    }

    func assign(_ place: PlaceRecord, to dayID: UUID?) async {
        guard let cloud else { return }
        do {
            let position = (places(for: dayID).map(\.position).max() ?? -1) + 1
            let originalDay = place.dayId
            let originalOrder = places(for: originalDay).map(\.id)
            _ = try await cloud.updatePlace(tripID: trip.id, placeID: place.id, body: [
                "day_id": .optional(dayID),
                "position": .integer(position)
            ])
            await reloadPlaces()
            let placeID = place.id
            let dayName = dayID.flatMap { id in days.first { $0.id == id } }.map { "Day \($0.dayIndex + 1)" } ?? "Ideas"
            record(PlannerChange(
                label: "Moved \(place.name) to \(dayName)",
                undo: { [weak self] in
                    guard let self, let cloud = self.cloud else { return }
                    _ = try? await cloud.updatePlace(tripID: self.trip.id, placeID: self.resolve(placeID), body: [
                        "day_id": .optional(originalDay.map(self.resolve))
                    ])
                    await self.applyOrder(originalOrder)
                },
                redo: { [weak self] in
                    guard let self, let cloud = self.cloud else { return }
                    let end = (self.places(for: dayID).map(\.position).max() ?? -1) + 1
                    _ = try? await cloud.updatePlace(tripID: self.trip.id, placeID: self.resolve(placeID), body: [
                        "day_id": .optional(dayID), "position": .integer(end)
                    ])
                    await self.reloadPlaces()
                }
            ))
        } catch {
            errorMessage = "Couldn't move that place: \(error.localizedDescription)"
        }
    }

    func setVisited(_ place: PlaceRecord, visited: Bool) async {
        guard let cloud else { return }
        let stamp = visited ? Self.timestamp(Date()) : nil
        do {
            _ = try await cloud.setPlaceVisited(tripID: trip.id, placeID: place.id, visitedAt: stamp)
            await reloadPlaces()
            let previous = place.visitedAt
            let placeID = place.id
            record(PlannerChange(
                label: visited ? "Marked \(place.name) visited" : "Unmarked \(place.name)",
                undo: { [weak self] in
                    guard let self, let cloud = self.cloud else { return }
                    _ = try? await cloud.setPlaceVisited(tripID: self.trip.id, placeID: self.resolve(placeID), visitedAt: previous)
                    await self.reloadPlaces()
                },
                redo: { [weak self] in
                    guard let self, let cloud = self.cloud else { return }
                    _ = try? await cloud.setPlaceVisited(tripID: self.trip.id, placeID: self.resolve(placeID), visitedAt: stamp)
                    await self.reloadPlaces()
                }
            ))
        } catch {
            errorMessage = "Couldn't update that place: \(error.localizedDescription)"
        }
    }

    func addCost(for place: PlaceRecord, amount: Double, currency: String) async {
        guard amount > 0, let cloud else { return }
        do {
            _ = try await cloud.addExpense(tripID: trip.id, body: [
                "title": .string(place.name),
                "amount": .number(amount),
                "currency": .string(currency),
                "category": .string(ExpenseCategory.activities.rawValue),
                "paid_by": .optional(currentUserId),
                "split_with": .array(currentUserId.map { [.string($0.uuidString)] } ?? []),
                "split_mode": .string(ExpenseSplitMode.equal.rawValue),
                "spent_at": .string(Self.dayString(Date())),
                "place_id": .optional(place.id),
                "splits": .array([])
            ])
            await reloadExpenses()
            await reloadSplits()
        } catch {
            errorMessage = "Couldn't add that cost: \(error.localizedDescription)"
        }
    }

    private func reloadPlaces() async {
        guard let cloud else { return }
        do {
            splitPlaces(try await cloud.allPlaces(tripID: trip.id))
        } catch {
            errorMessage = "Couldn't refresh places: \(error.localizedDescription)"
        }
    }

    // MARK: - Lists

    func addList(title: String) async {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let cloud else { return }
        let position = (lists.map(\.position).max() ?? -1) + 1
        do {
            _ = try await cloud.addList(tripID: trip.id, title: trimmed, position: position)
            await reloadLists()
        } catch {
            errorMessage = "Couldn't create that list: \(error.localizedDescription)"
        }
    }

    func deleteList(_ list: TripListRecord) async {
        guard let cloud else { return }
        do {
            try await cloud.deleteList(tripID: trip.id, listID: list.id)
            await reloadLists()
            await reloadPlaces()
        } catch {
            errorMessage = "Couldn't delete that list: \(error.localizedDescription)"
        }
    }

    func assign(_ place: PlaceRecord, toList listID: UUID?) async {
        guard let cloud else { return }
        do {
            _ = try await cloud.updatePlace(tripID: trip.id, placeID: place.id, body: ["list_id": .optional(listID)])
            await reloadPlaces()
        } catch {
            errorMessage = "Couldn't move that place: \(error.localizedDescription)"
        }
    }

    private func reloadLists() async {
        guard let cloud else { return }
        lists = (try? await cloud.lists(tripID: trip.id)) ?? lists
    }

    // MARK: - Days

    /// Returns whether the save landed, so the sheet can stay open on failure
    /// instead of dismissing and losing what was typed.
    @discardableResult
    func updateDayNotes(_ day: TripDayRecord, notes: String) async -> Bool {
        guard let cloud else { return false }
        do {
            let updated = try await cloud.updateDay(
                tripID: trip.id,
                dayID: day.id,
                notes: notes.isEmpty ? nil : notes
            )
            if let index = days.firstIndex(where: { $0.id == day.id }) {
                days[index] = updated
            }
            errorMessage = nil
            return true
        } catch {
            errorMessage = "Couldn't save the day note: \(error.localizedDescription)"
            return false
        }
    }

    /// Inserts an empty day after `day`, shifting later days (and their dates)
    /// by one. The trip's end date grows with it so the range stays truthful.
    func insertDay(after day: TripDayRecord) async {
        guard !isChangingDays,
              let cloud,
              let newDate = Self.shifted(day.date, by: 1) else { return }
        isChangingDays = true
        defer { isChangingDays = false }

        do {
            let later = days
                .filter { $0.dayIndex > day.dayIndex }
                .sorted { $0.dayIndex > $1.dayIndex }
            for item in later {
                guard let date = Self.shifted(item.date, by: 1) else { continue }
                _ = try await cloud.updateDay(
                    tripID: trip.id,
                    dayID: item.id,
                    body: ["day_index": .integer(item.dayIndex + 1), "date": .string(date)]
                )
            }
            _ = try await cloud.addDay(tripID: trip.id, index: day.dayIndex + 1, date: newDate)
            await syncTripEndDate()
            await load()
            selectedDayHint = days.first(where: { $0.dayIndex == day.dayIndex + 1 })?.id
        } catch {
            errorMessage = "Couldn't insert a day: \(error.localizedDescription)"
        }
    }

    /// Removes a day. Its places become unscheduled rather than deleted.
    func deleteDay(_ day: TripDayRecord) async {
        guard !isChangingDays, days.count > 1, let cloud else { return }
        isChangingDays = true
        defer { isChangingDays = false }

        do {
            try await cloud.deleteDay(tripID: trip.id, dayID: day.id)
            for item in days.filter({ $0.dayIndex > day.dayIndex }).sorted(by: { $0.dayIndex < $1.dayIndex }) {
                guard let date = Self.shifted(item.date, by: -1) else { continue }
                _ = try await cloud.updateDay(
                    tripID: trip.id,
                    dayID: item.id,
                    body: ["day_index": .integer(item.dayIndex - 1), "date": .string(date)]
                )
            }
            await syncTripEndDate()
            await load()
        } catch {
            errorMessage = "Couldn't delete that day: \(error.localizedDescription)"
        }
    }

    private func syncTripEndDate() async {
        guard let cloud,
              let start = trip.startDate,
              let startDate = TripDayRecord.date(from: start) else { return }
        let count = max(1, (days.map(\.dayIndex).max() ?? 0) + 1)
        let end = Calendar.current.date(byAdding: .day, value: count - 1, to: startDate) ?? startDate
        _ = try? await cloud.updateTripEndDate(tripID: trip.id, endDate: Self.dayString(end))
    }

    private static func shifted(_ value: String?, by days: Int) -> String? {
        guard let date = TripDayRecord.date(from: value) else { return nil }
        guard let shifted = Calendar.current.date(byAdding: .day, value: days, to: date) else { return nil }
        return dayString(shifted)
    }

    // MARK: - Reservations

    func addReservation(
        type: ReservationType,
        title: String,
        provider: String?,
        confirmationCode: String?,
        startAt: Date?,
        endAt: Date?,
        startLocation: String?,
        endLocation: String?,
        cost: Double?,
        currency: String,
        notes: String?,
        flightNumber: String? = nil,
        flightDate: String? = nil
    ) async {
        guard let cloud else { return }
        var metadata: [String: JSONValue] = [:]
        if let flightNumber, !flightNumber.isEmpty { metadata["flight_number"] = .string(flightNumber) }
        if let flightDate, !flightDate.isEmpty { metadata["flight_date"] = .string(flightDate) }
        do {
            _ = try await cloud.addReservation(tripID: trip.id, body: [
                "type": .string(type.rawValue),
                "title": .string(title),
                "provider": .optional(provider),
                "confirmation_code": .optional(confirmationCode),
                "start_at": .optional(Self.timestamp(startAt)),
                "end_at": .optional(Self.timestamp(endAt)),
                "start_location": .optional(startLocation),
                "end_location": .optional(endLocation),
                "cost": .optional(cost),
                "currency": .string(currency),
                "notes": .optional(notes),
                "metadata": .object(metadata)
            ])
            await reloadReservations()
            await refreshFlights()
        } catch {
            errorMessage = "Couldn't add that reservation: \(error.localizedDescription)"
        }
    }

    func deleteReservation(_ reservation: ReservationRecord) async {
        guard let cloud else { return }
        if isPrivate(reservation) {
            await deletePrivateReservation(reservation)
            return
        }
        do {
            try await cloud.deleteReservation(tripID: trip.id, reservationID: reservation.id)
            reservations.removeAll { $0.id == reservation.id }
            attachments.unlink(reservationID: reservation.id)
        } catch {
            errorMessage = "Couldn't remove that reservation: \(error.localizedDescription)"
        }
    }

    private func reloadReservations() async {
        guard let cloud else { return }
        do {
            reservations = try await cloud.reservations(tripID: trip.id)
        } catch {
            errorMessage = "Couldn't refresh reservations: \(error.localizedDescription)"
        }
    }

    // MARK: - Expenses

    @discardableResult
    func addExpense(
        title: String,
        amount: Double,
        currency: String,
        category: ExpenseCategory,
        payers: [ExpensePayer],
        reservationIds: [UUID] = [],
        flights: Bool = false,
        splitMode: ExpenseSplitMode,
        splitAmounts: [UUID: Double],
        weights: [UUID: Double] = [:],
        spentAt: Date,
        notes: String?
    ) async -> ExpenseRecord? {
        guard let cloud else { return nil }
        do {
            let participants = splitAmounts.keys.map { $0.uuidString }
            let splitRows: [JSONValue] = splitAmounts.map { userId, share in
                .object([
                    "user_id": .string(userId.uuidString),
                    "amount": .number(share),
                    "weight": .optional(weights[userId])
                ])
            }
            var body: [String: JSONValue] = [
                "title": .string(title),
                "amount": .number(amount),
                "currency": .string(currency),
                "category": .string(category.rawValue),
                "split_with": .array(participants.map { .string($0) }),
                "split_mode": .string(splitMode.rawValue),
                "spent_at": .string(Self.dayString(spentAt)),
                "notes": .optional(notes),
                "splits": .array(splitRows)
            ]
            payers.writePayments(to: &body)
            if !reservationIds.isEmpty { body["reservation_ids"] = .array(reservationIds.map { .optional($0) }) }
            if flights { body["subcategory"] = .string("flights") }
            let created = try await cloud.addExpense(tripID: trip.id, body: body)
            await reloadExpenses()
            await reloadSplits()
            return created
        } catch {
            errorMessage = "Couldn't add that expense: \(error.localizedDescription)"
            return nil
        }
    }

    func deleteExpense(_ expense: ExpenseRecord) async {
        guard let cloud else { return }
        do {
            try await cloud.deleteExpense(tripID: trip.id, expenseID: expense.id)
            expenses.removeAll { $0.id == expense.id }
            expenseSplits.removeAll { $0.expenseId == expense.id }
            // Receipts stay on the trip, unlinked, like the server.
            attachments.unlink(expenseID: expense.id)
        } catch {
            errorMessage = "Couldn't remove that expense: \(error.localizedDescription)"
        }
    }

    func settleUp(from: UUID, to: UUID, amount: Double, currency: String, note: String?) async {
        guard let cloud else { return }
        do {
            _ = try await cloud.addSettlement(tripID: trip.id, body: [
                "from_user": .string(from.uuidString),
                "to_user": .string(to.uuidString),
                "amount": .number(amount),
                "currency": .string(currency),
                "settled_at": .string(Self.dayString(Date())),
                "note": .optional(note)
            ])
            await reloadSettlements()
        } catch {
            errorMessage = "Couldn't record that payment: \(error.localizedDescription)"
        }
    }

    func deleteSettlement(_ settlement: SettlementRecord) async {
        guard let cloud else { return }
        do {
            try await cloud.deleteSettlement(tripID: trip.id, settlementID: settlement.id)
            settlements.removeAll { $0.id == settlement.id }
        } catch {
            errorMessage = "Couldn't remove that payment: \(error.localizedDescription)"
        }
    }

    private func reloadExpenses() async {
        guard let cloud else { return }
        do {
            expenses = try await cloud.expenses(tripID: trip.id)
        } catch {
            errorMessage = "Couldn't refresh expenses: \(error.localizedDescription)"
        }
    }

    private func reloadSplits() async {
        guard let cloud else { return }
        do {
            expenseSplits = try await cloud.expenseSplits(tripID: trip.id)
        } catch {
            errorMessage = "Couldn't refresh the split details: \(error.localizedDescription)"
        }
    }

    private func reloadSettlements() async {
        guard let cloud else { return }
        do {
            settlements = try await cloud.settlements(tripID: trip.id)
        } catch {
            errorMessage = "Couldn't refresh the payments: \(error.localizedDescription)"
        }
    }

    // MARK: - Checklist

    func addChecklistItem(title: String) async {
        guard let cloud else { return }
        do {
            let position = (checklist.map(\.position).max() ?? -1) + 1
            _ = try await cloud.addChecklistItem(tripID: trip.id, title: title, position: position)
            await reloadChecklist()
        } catch {
            errorMessage = "Couldn't add that item: \(error.localizedDescription)"
        }
    }

    func toggleChecklist(_ item: ChecklistRecord) async {
        guard let cloud else { return }
        do {
            _ = try await cloud.updateChecklistItem(tripID: trip.id, itemID: item.id, isChecked: !item.isChecked)
            await reloadChecklist()
        } catch {
            errorMessage = "Couldn't update that item: \(error.localizedDescription)"
        }
    }

    func deleteChecklistItem(_ item: ChecklistRecord) async {
        guard let cloud else { return }
        do {
            try await cloud.deleteChecklistItem(tripID: trip.id, itemID: item.id)
            checklist.removeAll { $0.id == item.id }
        } catch {
            errorMessage = "Couldn't remove that item: \(error.localizedDescription)"
        }
    }

    private func reloadChecklist() async {
        guard let cloud else { return }
        do {
            checklist = try await cloud.checklist(tripID: trip.id)
        } catch {
            errorMessage = "Couldn't refresh the checklist: \(error.localizedDescription)"
        }
    }

    // MARK: - Helpers

    private static func timestamp(_ date: Date?) -> String? {
        guard let date else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    private static func dayString(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }
}
