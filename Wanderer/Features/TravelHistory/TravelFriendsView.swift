import SwiftUI

struct TravelFriendsView: View {
    let destinations: [FriendTravelShare.Destination]
    @State private var friends: [TravelFriend] = []
    @State private var sharing: FriendTravelShare?
    @State private var invite: String?
    @State private var incoming = ""
    @State private var busy = false
    @State private var loaded = false
    @State private var error: String?
    @State private var shareEditor = false
    @State private var removing: TravelFriend?

    var body: some View {
        List {
            if let error { Text(error).foregroundStyle(.red) }
            if !loaded {
                if busy { ProgressView("Loading friends…") }
                else { Button("Try again") { Task { await load() } } }
            } else {
                currentCountries
                connections
                invitations
                Section {
                    Button("Manage what friends see", systemImage: "lock") { shareEditor = true }
                } footer: {
                    Text("Travel details are private until you publish them. You can clear what you shared at any time.")
                }
            }
        }
        .navigationTitle("Travel friends")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task { await load() }
        .sheet(isPresented: $shareEditor) {
            TravelFriendShareEditor(shared: sharing, destinations: destinations) { updated in
                sharing = updated
            }
        }
        .confirmationDialog("Remove this friend?", isPresented: Binding(
            get: { removing != nil },
            set: { if !$0 { removing = nil } }
        ), presenting: removing) { friend in
            Button("Remove \(friend.name)", role: .destructive) {
                Task {
                    await perform { api in
                        try await api.removeTravelFriend(friend.id)
                        friends.removeAll { $0.id == friend.id }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var currentCountries: some View {
        let away = friends.filter { $0.shared?.current != nil }
        if !away.isEmpty {
            Section("Where friends are now") {
                TravelMap(visited: Set(away.compactMap { $0.shared?.current?.country }))
                ForEach(away) { friend in
                    if let stay = friend.shared?.current {
                        NavigationLink {
                            FriendTravelProfile(friend: friend, myStays: sharing?.stays ?? [])
                        } label: {
                            LabeledContent(friend.name, value: AtlasCountry.name(for: stay.country))
                        }
                    }
                }
            }
        }
    }

    private var connections: some View {
        Section("Your friends") {
            if friends.isEmpty { Text("Use an invite code to connect with a friend.").foregroundStyle(.secondary) }
            ForEach(friends) { friend in
                NavigationLink {
                    FriendTravelProfile(friend: friend, myStays: sharing?.stays ?? [])
                } label: {
                    Label(friend.name, systemImage: "person.crop.circle")
                }
                .swipeActions(allowsFullSwipe: false) {
                    Button("Remove", systemImage: "person.badge.minus", role: .destructive) { removing = friend }
                }
            }
        }
    }

    private var invitations: some View {
        Section {
            if let invite {
                ShareLink(item: "Open Wanderer → History → Travel friends and paste this invite code: \(invite)") {
                    Label("Share invite code", systemImage: "square.and.arrow.up")
                }
                Button("Copy invite code", systemImage: "document.on.document") { UIPasteboard.general.string = invite }
                Button("Revoke invite", systemImage: "xmark", role: .destructive) {
                    Task {
                        await perform {
                            try await $0.revokeTravelFriendInvite()
                            self.invite = nil
                        }
                    }
                }
                .disabled(busy)
            }
            Button(invite == nil ? "Create invite" : "Replace invite", systemImage: "person.badge.plus") {
                Task { await perform { invite = try await $0.createTravelFriendInvite() } }
            }
            .disabled(busy)
            TextField("Paste a friend's code", text: $incoming)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Accept invite") {
                guard let code = incomingCode else { return }
                Task {
                    await perform {
                        try await $0.acceptTravelFriendInvite(code.uuidString)
                        incoming = ""
                        friends = try await $0.travelFriends()
                    }
                }
            }
            .disabled(busy || incomingCode == nil)
        } header: {
            Text("Connect with a friend")
        } footer: {
            Text("An invite connects both accounts. Share it with the person you want to add. Each code can be used once within 24 hours.")
        }
    }

    private var incomingCode: UUID? {
        guard let last = incoming.split(whereSeparator: \.isWhitespace).last else { return nil }
        return UUID(uuidString: String(last))
    }

    private func load() async {
        await perform { api in
            async let fetchedFriends = api.travelFriends()
            async let fetchedSharing = api.travelFriendSharing()
            (friends, sharing) = try await (fetchedFriends, fetchedSharing)
            loaded = true
        }
    }

    private func perform(_ work: (WandererAPI) async throws -> Void) async {
        guard !busy, let api = CloudSession.shared.api else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            try await work(api)
        } catch {
            if !Task.isCancelled {
                self.error = (error as? APIError)?.status == 404 && !loaded
                    ? "Travel friends are unavailable on this server." : error.localizedDescription
            }
        }
    }
}

private struct FriendTravelProfile: View {
    let friend: TravelFriend
    let myStays: [FriendTravelShare.Stay]
    private var today: String { Trip.isoDay(Date()) }

    var body: some View {
        List {
            if let history = friend.shared?.history, !history.isEmpty {
                Section("Visited destinations") {
                    TravelMap(visited: Set(history.map(\.country)))
                    ForEach(history.sorted { $0.days > $1.days }) { entry in
                        LabeledContent(AtlasCountry.name(for: entry.country), value: entry.days == 0 ? "Visited" : "\(entry.days) days")
                    }
                }
            }
            if let stay = friend.shared?.current, stay.start <= today, stay.end >= today {
                Section("Current country") { stayRow(stay) }
            }
            let upcoming = (friend.shared?.upcoming ?? [])
                .filter { $0.end >= today }
                .sorted { $0.start < $1.start }
            if !upcoming.isEmpty {
                Section("Upcoming trips") {
                    ForEach(upcoming) { stayRow($0) }
                }
            }
            if friend.shared?.history?.isEmpty != false, upcoming.isEmpty,
               !(friend.shared?.current.map { $0.start <= today && $0.end >= today } ?? false) {
                Text("\(friend.name) hasn't shared any travel details.")
                    .foregroundStyle(.secondary)
            }
        }
        .navigationTitle(friend.name)
        .navigationBarTitleDisplayMode(.inline)
    }

    private func stayRow(_ stay: FriendTravelShare.Stay) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            LabeledContent(AtlasCountry.name(for: stay.country), value: stay.dateLabel)
            if myStays.contains(where: { stay.overlaps($0, today: today) }) {
                Label("Your travel dates overlap", systemImage: "person.2.fill")
                    .font(.caption)
                    .foregroundStyle(WandererTheme.coralDeep)
            }
        }
    }
}
