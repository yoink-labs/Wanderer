import SwiftUI

struct SuggestionsView: View {
    @ObservedObject var store: TripDetailStore
    @Binding var showSuggestions: Bool
    @State private var editing: PlaceRecord?
    @State private var tagText = ""
    @State private var adding = false
    @State private var status = "suggested"
    @State private var category: PlaceCategory?
    @State private var tags = Set<String>()
    @State private var matchAll = false

    private var candidates: [PlaceRecord] {
        store.suggestions.filter { $0.status == status }
    }

    private var counts: [String: Int] {
        candidates.flatMap { $0.tags ?? [] }.reduce(into: [:]) { $0[$1, default: 0] += 1 }
    }

    private var matches: [PlaceRecord] {
        candidates.filter { place in
            guard category == nil || category == place.category else { return false }
            let available = Set(place.tags ?? [])
            return tags.isEmpty || (matchAll ? tags.isSubset(of: available) : !tags.isDisjoint(with: available))
        }
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                if store.canEditSuggestions {
                    Button("Add suggestion", systemImage: "plus") { adding = true }
                        .sheet(isPresented: $adding) {
                            PlaceSearchView(trip: store.trip, store: store, asSuggestion: true)
                        }
                }
                Picker("Status", selection: $status) {
                    Text("Suggested").tag("suggested")
                    Text("Maybe").tag("maybe")
                    Text("Dismissed").tag("dismissed")
                }
                .pickerStyle(.segmented)
                .onChange(of: status) {
                    category = nil
                    tags.removeAll()
                }
                if store.suggestions.contains(where: { $0.status != "dismissed" && $0.mapCoordinate != nil }) {
                    Toggle("Show suggestions", isOn: $showSuggestions).font(.subheadline)
                }
                filters
                if matches.isEmpty {
                    Text(candidates.isEmpty ? "No \(status) places yet." : "No places match these filters.")
                        .foregroundStyle(WandererTheme.muted)
                }
                ForEach(matches) { place in
                    Divider()
                    VStack(alignment: .leading, spacing: 6) {
                        Label(place.name, systemImage: place.category.icon)
                            .wandererHeading(.card)
                        if let address = place.address { Text(address).font(.subheadline) }
                        if let notes = place.notes { Text(notes) }
                        let details = [place.recommendedBy, place.source].compactMap { $0 } + (place.tags ?? [])
                        if !details.isEmpty {
                            Text(details.joined(separator: " · ")).font(.footnote).foregroundStyle(WandererTheme.muted)
                        }
                        if store.canEditSuggestions { actions(place) }
                    }
                }
            }
            .padding(WandererTheme.screenPadding)
        }
        .alert("Edit tags", isPresented: Binding(
            get: { editing != nil },
            set: { if !$0 { editing = nil } }
        ), presenting: editing) { place in
            TextField("Tags, separated by commas", text: $tagText)
                .textInputAutocapitalization(.never)
            Button("Save") {
                let values = tagText.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                let updated = Set(values.filter { !$0.isEmpty }).sorted()
                Task { await store.setSuggestionTags(place, tags: updated) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { place in
            Text("Separate tags for \(place.name) with commas.")
        }
    }

    @ViewBuilder private var filters: some View {
        let categories = Set(candidates.map(\.category))
        if !categories.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack {
                    ForEach(PlaceCategory.allCases.filter(categories.contains)) { kind in
                        chip(kind.title, active: category == kind) { category = category == kind ? nil : kind }
                    }
                }
            }
        }
        let totals = counts
        if !totals.isEmpty {
            HStack {
                Picker("Match tags", selection: $matchAll) {
                    Text("Any").tag(false)
                    Text("All").tag(true)
                }.pickerStyle(.segmented).fixedSize()
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack {
                        ForEach(totals.keys.sorted(), id: \.self) { tag in
                            chip("\(tag) · \(totals[tag, default: 0])", active: tags.contains(tag)) {
                                if !tags.insert(tag).inserted { tags.remove(tag) }
                            }
                        }
                    }
                }
            }
        }
        if !tags.isEmpty || category != nil {
            Button("Clear filters") { category = nil; tags.removeAll() }.font(.footnote)
        }
    }

    private func chip(_ title: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(title, action: action)
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .tint(active ? WandererTheme.coral : WandererTheme.muted)
            .accessibilityAddTraits(active ? .isSelected : [])
    }

    @ViewBuilder private func actions(_ place: PlaceRecord) -> some View {
        if status == "dismissed" {
            Button("Restore") { Task { await store.restore(place) } }
        } else {
            Button("Edit tags") {
                tagText = (place.tags ?? []).joined(separator: ", ")
                editing = place
            }.font(.subheadline)
            Menu("Add to itinerary") {
                ForEach(store.days) { day in
                    Button("Day \(day.dayIndex + 1) · \(day.fullDateLabel)") {
                        Task { await store.promote(place, to: day.id) }
                    }
                }
            }.buttonStyle(.borderedProminent).disabled(store.days.isEmpty)
            HStack {
                Button("Save to Ideas") { Task { await store.saveToIdeas(place) } }
                if status == "maybe" {
                    Button("Suggested") { Task { await store.restore(place) } }
                } else {
                    Button("Maybe") { Task { await store.maybe(place) } }
                }
                Button("Dismiss") { Task { await store.dismiss(place) } }
            }.font(.subheadline).buttonStyle(.bordered)
        }
    }
}
