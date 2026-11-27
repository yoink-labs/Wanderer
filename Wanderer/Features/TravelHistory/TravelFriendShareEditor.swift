import SwiftUI

struct TravelFriendShareEditor: View {
    let destinations: [FriendTravelShare.Destination]
    let onSave: (FriendTravelShare?) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var shareHistory: Bool
    @State private var current: FriendTravelShare.Stay?
    @State private var upcoming: [FriendTravelShare.Stay]
    @State private var originallyPublished: Bool
    @State private var adding: StayKind?
    @State private var busy = false
    @State private var error: String?
    @State private var confirmPublish = false

    private enum StayKind: String, Identifiable {
        case current, upcoming
        var id: Self { self }
    }

    init(shared: FriendTravelShare?, destinations: [FriendTravelShare.Destination], onSave: @escaping (FriendTravelShare?) -> Void) {
        self.destinations = destinations
        self.onSave = onSave
        _shareHistory = State(initialValue: shared?.history != nil)
        _current = State(initialValue: shared?.current)
        _upcoming = State(initialValue: shared?.upcoming ?? [])
        _originallyPublished = State(initialValue: shared != nil)
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Toggle("Share visited countries and day totals", isOn: $shareHistory)
                        .disabled(destinations.isEmpty && !shareHistory)
                    if shareHistory {
                        Text("\(destinations.count) destinations from your travel history")
                            .foregroundStyle(.secondary)
                    }
                } header: {
                    Text("Where you've been")
                }
                Section("Current country") {
                    if let current {
                        row(current)
                            .swipeActions {
                                Button("Remove", role: .destructive) { self.current = nil }
                            }
                    }
                    Button(current == nil ? "Add current country" : "Replace current country", systemImage: "location") {
                        adding = .current
                    }
                }
                Section("Upcoming trips") {
                    ForEach(upcoming) { row($0) }
                        .onDelete { upcoming.remove(atOffsets: $0) }
                    Button("Add upcoming trip", systemImage: "plus") { adding = .upcoming }
                        .disabled(upcoming.count >= 20)
                }
                if originallyPublished {
                    Section {
                        Button("Stop sharing", role: .destructive) { submit(nil) }
                    }
                }
                if let error { Text(error).foregroundStyle(.red) }
            }
            .disabled(busy)
            .navigationTitle("Share with friends")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Publish") { confirmPublish = true }
                        .disabled(busy || (!shareHistory && current == nil && upcoming.isEmpty))
                }
            }
            .sheet(item: $adding) { kind in
                SharedStayEditor(current: kind == .current) { stay in
                    if kind == .current {
                        current = stay
                    } else if !upcoming.contains(stay) {
                        upcoming.append(stay)
                    }
                }
            }
            .confirmationDialog("Publish these travel details to your friends?", isPresented: $confirmPublish, titleVisibility: .visible) {
                Button("Publish to friends") {
                    submit(FriendTravelShare(
                        history: shareHistory ? destinations : nil,
                        current: current,
                        upcoming: upcoming.isEmpty ? nil : upcoming
                    ))
                }
            } message: {
                Text("Friends can see the countries, dates and totals you selected. Your photos, coordinates, cities and itinerary details stay private.")
            }
            .interactiveDismissDisabled(busy)
        }
    }

    private func row(_ stay: FriendTravelShare.Stay) -> some View {
        LabeledContent(AtlasCountry.name(for: stay.country), value: stay.dateLabel)
    }

    private func submit(_ value: FriendTravelShare?) {
        guard let api = CloudSession.shared.api else { return }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                if let value {
                    try await api.updateTravelFriendSharing(value)
                } else {
                    try await api.stopTravelFriendSharing()
                }
                onSave(value)
                dismiss()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

private struct SharedStayEditor: View {
    let current: Bool
    let onSave: (FriendTravelShare.Stay) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var country = ""
    @State private var trips: [TripRecord] = []
    @State private var start = Calendar.current.startOfDay(for: Date())
    @State private var end = Calendar.current.startOfDay(for: Date())
    private let today = Calendar.current.startOfDay(for: Date())

    var body: some View {
        NavigationStack {
            Form {
                if !current, !trips.isEmpty {
                    Menu("Use dates from a Wanderer trip") {
                        ForEach(trips) { trip in
                            Button(trip.title) {
                                if let arrival = TripDayRecord.date(from: trip.startDate),
                                   let departure = TripDayRecord.date(from: trip.endDate) {
                                    start = max(today, arrival)
                                    end = departure
                                }
                            }
                        }
                    }
                }
                NavigationLink {
                    AtlasCountryPicker(code: $country)
                } label: {
                    LabeledContent("Country", value: country.isEmpty ? "Choose" : AtlasCountry.name(for: country))
                }
                if current {
                    DatePicker("Arrival", selection: $start, in: ...today, displayedComponents: .date)
                    DatePicker("Departure", selection: $end, in: today..., displayedComponents: .date)
                } else {
                    DatePicker("Arrival", selection: $start, in: today..., displayedComponents: .date)
                    DatePicker("Departure", selection: $end, in: start..., displayedComponents: .date)
                }
            }
            .onChange(of: start) { _, date in if end < date { end = date } }
            .task {
                guard !current, let api = CloudSession.shared.api,
                      let fetched = try? await api.trips() else { return }
                let day = Trip.isoDay(today)
                trips = fetched.filter { trip in
                    guard let startDate = trip.startDate, let endDate = trip.endDate else { return false }
                    return endDate >= day && endDate >= startDate
                }.sorted { ($0.startDate ?? "") < ($1.startDate ?? "") }
            }
            .navigationTitle(current ? "Current country" : "Upcoming trip")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Add") {
                        onSave(.init(country: country, start: Trip.isoDay(start), end: Trip.isoDay(end)))
                        dismiss()
                    }
                    .disabled(country.isEmpty || end < start)
                }
            }
        }
    }
}
