import Foundation

enum AttributionChoice: Hashable {
    case keep, orphan, assign(UUID), transfer(String)
}

enum TripRemoval: Identifiable {
    var id: String {
        switch self {
        case .traveler(let name): return "name-" + name
        case .member(let member): return member.userId.uuidString
        case .invite(let invite): return invite.id.uuidString
        }
    }

    var memberID: UUID? {
        if case .member(let member) = self { return member.userId }
        return nil
    }

    var travelerName: String? {
        if case .traveler(let name) = self { return name }
        return nil
    }

    case member(TripMemberProfile)
    case traveler(String)
    case invite(TripInviteRecord)

    var action: String {
        switch self {
        case .member: return "Remove member"
        case .traveler: return "Remove traveler"
        case .invite: return "Withdraw invite"
        }
    }

    var message: String {
        switch self {
        case .member(let member):
            let email = member.profiles?.email
            let label = email.map { $0.isEmpty || $0 == member.displayName ? member.displayName : "\(member.displayName) (\($0))" }
            return "\(label ?? member.displayName) will lose access to this trip. The public link will still work."
        case .traveler(let name):
            return "\(name) will leave the traveler list."
        case .invite(let invite):
            return "\(invite.email) won’t be able to join with this invitation."
        }
    }
}

@MainActor
final class ShareStore: ObservableObject {
    @Published private(set) var travelers: [String] = []
    @Published private(set) var invites: [TripInviteRecord] = []
    @Published private(set) var isLoading = false
    @Published private(set) var isSaving = false
    @Published private(set) var role: TripRole?
    @Published var errorMessage: String?
    @Published private(set) var shareToken: String?
    @Published private(set) var isResettingLink = false

    private var api: WandererAPI? { LocalTrips.isActive ? nil : CloudSession.shared.api }
    var canWrite: Bool { role == .owner || role == .editor }
    var busy: Bool { isSaving || isLoading || isResettingLink }

    func shareURL(for token: String) -> URL? {
        api?.sharePageURL(token: token)
    }

    func resetLink(tripID: UUID) async -> Bool {
        guard let api, role == .owner, !busy else { return false }
        isResettingLink = true
        defer { isResettingLink = false }
        do {
            shareToken = try await api.resetShareLink(tripID: tripID)
            NotificationCenter.default.post(name: .tripsChanged, object: nil)
            return true
        } catch {
            errorMessage = "Couldn't make a new link. \(error.localizedDescription)"
            return false
        }
    }

    func load(_ detail: TripDetailStore) async {
        guard !busy else { return }
        isLoading = true
        defer { isLoading = false }
        let trip = detail.trip
        do {
            try await detail.refreshMembers()
            try await detail.refreshAttributions()
            if LocalTrips.isActive {
                let saved = GuestTripsStore.load().first { $0.id == trip.id }
                travelers = saved?.travelers ?? trip.travelers ?? []
                role = .owner
                return
            }
            guard let api else { throw APIError.notConfigured }
            let record = try await api.trip(id: trip.id)
            travelers = record.travelers
            shareToken = record.shareToken
            role = record.ownerId == detail.currentUserId ? .owner
                : detail.members.first { $0.userId == detail.currentUserId }?.role
            invites = []
            if canWrite {
                do {
                    invites = try await api.invites(tripID: trip.id).filter(\.isPending)
                } catch {
                    guard !Task.isCancelled else { return }
                    errorMessage = "Couldn't load pending invites. \(error.localizedDescription)"
                }
            }
        } catch {
            guard !Task.isCancelled else { return }
            role = nil
            errorMessage = "Couldn't load the people on this trip. \(error.localizedDescription)"
        }
    }

    private func saveTravelers(_ names: [String], trip: Trip) async throws {
        if LocalTrips.isActive {
            try GuestTripsBacking().updateTravelers(trip, names: names)
            travelers = names
        } else {
            guard let api else { throw APIError.notConfigured }
            travelers = try await api.updateTravelers(tripID: trip.id, names: names, previous: travelers).travelers
        }
        NotificationCenter.default.post(name: .tripsChanged, object: nil)
    }

    func addTraveler(_ name: String, trip: Trip) async -> Bool {
        guard canWrite, !busy, !name.isEmpty else { return false }
        guard travelers.count < 100, name.utf16.count <= 100 else {
            errorMessage = "Add up to 100 travelers, with up to 100 characters per name."
            return false
        }
        guard !travelers.contains(where: { $0.caseInsensitiveCompare(name) == .orderedSame }) else {
            errorMessage = "That name is already on the trip. Use a last name or initial to tell two people apart."
            return false
        }
        isSaving = true
        defer { isSaving = false }
        do {
            try await saveTravelers(travelers + [name], trip: trip)
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    /// The Worker emails the invitation. A saved invitation can still need Mail.
    func invite(tripID: UUID, email: String, role: TripRole, traveler: String?) async -> Bool? {
        guard let api, canWrite, !busy else { return nil }
        guard !invites.contains(where: { $0.isPending && $0.email.lowercased() == email }) else {
            errorMessage = "An invitation is already pending for this address."
            return nil
        }
        isSaving = true
        defer { isSaving = false }
        do {
            let result = try await api.createInvite(tripID: tripID, email: email, role: role.rawValue, traveler: traveler)
            invites.removeAll { $0.id == result.invite.id }
            invites.insert(result.invite, at: 0)
            return result.emailed
        } catch {
            errorMessage = "Couldn't save that invite. \(error.localizedDescription)"
            return nil
        }
    }

    func remove(_ target: TripRemoval, from detail: TripDetailStore, choice: AttributionChoice) async -> Bool {
        guard canWrite, !busy else { return false }
        isSaving = true
        defer { isSaving = false }
        do {
            if choice != .keep {
                guard let api else { throw APIError.notConfigured }
                var destination: UUID?
                var replacement: String?
                if case .transfer(let name) = choice { replacement = name }
                if case .assign(let id) = choice { destination = id }
                try await api.transferEntries(tripID: detail.trip.id, member: target.memberID,
                                              traveler: target.travelerName, destination: destination, replacement: replacement)
                NotificationCenter.default.post(name: .tripsChanged, object: nil)
                isSaving = false
                await load(detail)
                return true
            }
            switch target {
            case .member(let member):
                guard role == .owner, member.role != .owner, member.userId != detail.currentUserId else { return false }
                try await detail.removeMember(member)
                invites.removeAll { $0.email.lowercased() == member.profiles?.email?.lowercased() }
            case .traveler(let name):
                try await saveTravelers(travelers.filter { $0 != name }, trip: detail.trip)
                for index in invites.indices where invites[index].traveler == name { invites[index].traveler = nil }
            case .invite(let invite):
                guard let api else { throw APIError.notConfigured }
                try await api.withdrawInvite(tripID: detail.trip.id, inviteID: invite.id)
                invites.removeAll { $0.id == invite.id }
            }
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }
}
