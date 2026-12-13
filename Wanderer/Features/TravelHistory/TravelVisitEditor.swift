import SwiftUI

struct TravelVisitEditor: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var store: TravelHistoryStore
    @State var visit: TravelVisit
    @FocusState private var enteringCity: Bool
    private let today = TravelVisit.calendar.startOfDay(for: Date())

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    NavigationLink {
                        AtlasCountryPicker(code: $visit.countryCode)
                    } label: {
                        LabeledContent("Destination", value: visit.countryCode.isEmpty ? "Choose" : AtlasCountry.name(for: visit.countryCode))
                    }
                    TextField("City (optional)", text: $visit.city)
                        .focused($enteringCity)
                    if enteringCity && !visit.countryCode.isEmpty {
                        ForEach(CountryAtlas.suggestions(in: visit.countryCode, matching: visit.city).prefix(5), id: \.self) { city in
                            Button {
                                visit.city = city.name
                                visit.region = city.region
                                enteringCity = false
                            } label: {
                                Label([city.name, city.region].filter { !$0.isEmpty }.joined(separator: ", "),
                                      systemImage: "mappin.and.ellipse")
                            }
                        }
                    }
                    TextField("State or region (optional)", text: $visit.region)
                }
                Section {
                    DatePicker("Arrival", selection: $visit.start, in: ...today, displayedComponents: .date)
                    DatePicker("Departure", selection: $visit.end, in: visit.start...today, displayedComponents: .date)
                }
                .environment(\.timeZone, TravelVisit.calendar.timeZone)
                .environment(\.calendar, TravelVisit.calendar)
                if let error = store.error { Text(error).foregroundStyle(.red) }
            }
            .onChange(of: visit.start) { _, start in
                if visit.end < start { visit.end = start }
            }
            .navigationTitle("Log a visit")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        visit.city = visit.city.trimmingCharacters(in: .whitespacesAndNewlines)
                        visit.region = visit.region.trimmingCharacters(in: .whitespacesAndNewlines)
                        store.save(visit)
                        if store.error == nil { dismiss() }
                    }
                    .disabled(visit.countryCode.isEmpty)
                }
            }
        }
    }
}

struct AtlasCountryPicker: View {
    @Environment(\.dismiss) private var dismiss
    @Binding var code: String
    @State private var search = ""

    private static let options: [CountryOption] = {
        var options = CountryOption.all
        let standard = Set(options.map(\.code))
        options += CountryAtlas.countries.filter { !standard.contains($0.code) }
            .map { CountryOption(code: $0.code, name: $0.displayName) }
        return options.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }()

    var body: some View {
        List(Self.options.filter {
            search.isEmpty || $0.name.localizedStandardContains(search) || $0.code.caseInsensitiveCompare(search) == .orderedSame
        }) { option in
            Button {
                code = option.code
                dismiss()
            } label: {
                HStack {
                    Text(option.name)
                    Spacer()
                    if option.code == code { Image(systemName: "checkmark").accessibilityLabel("Selected") }
                }
            }
        }
        .searchable(text: $search, prompt: "Find a destination")
        .navigationTitle("Destination")
    }
}
