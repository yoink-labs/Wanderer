import SwiftUI

struct TravelRecapCalendar: View {
    let visits: [TravelVisit]
    @State private var month: Date

    init(visits: [TravelVisit], initialYear: Int?) {
        self.visits = visits
        let calendar = TravelVisit.calendar
        let latest = visits.map(\.end).max() ?? Date()
        let year = initialYear ?? calendar.component(.year, from: latest)
        let december = calendar.date(from: DateComponents(year: year, month: 12, day: 31)) ?? latest
        let end = min(latest, december)
        _month = State(initialValue: calendar.dateInterval(of: .month, for: end)?.start ?? end)
    }

    private var calendar: Calendar { TravelVisit.calendar }

    var body: some View {
        List {
            Section {
                HStack {
                    Button("Previous month", systemImage: "chevron.left") { move(-1) }
                        .labelStyle(.iconOnly)
                        .buttonStyle(.borderless)
                        .frame(minWidth: 44, minHeight: 44)
                    Spacer()
                    Text(month, format: monthFormat)
                        .font(.headline)
                        .accessibilityAddTraits(.isHeader)
                    Spacer()
                    Button("Next month", systemImage: "chevron.right") { move(1) }
                        .labelStyle(.iconOnly)
                        .buttonStyle(.borderless)
                        .frame(minWidth: 44, minHeight: 44)
                }
                calendarGrid
            }
            Section("Visits this month") {
                let monthVisits = visits.filter { visit in
                    guard let interval = calendar.dateInterval(of: .month, for: month) else { return false }
                    return visit.start < interval.end && visit.end >= interval.start
                }
                if monthVisits.isEmpty {
                    Text("No recorded travel").foregroundStyle(.secondary)
                }
                ForEach(monthVisits.sorted(by: { $0.start < $1.start })) { visit in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(CountryAtlas.byCode[visit.countryCode]?.displayName ?? CountryOption.name(for: visit.countryCode))
                        Text(visit.dates)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
        .navigationTitle("Travel calendar")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var monthFormat: Date.FormatStyle {
        var format = Date.FormatStyle.dateTime.month(.wide).year()
        format.timeZone = calendar.timeZone
        return format
    }

    private var calendarGrid: some View {
        let symbols = calendar.veryShortStandaloneWeekdaySymbols
        let first = calendar.firstWeekday - 1
        let weekday = calendar.component(.weekday, from: month) - 1
        let offset = (weekday - first + 7) % 7
        let count = calendar.range(of: .day, in: .month, for: month)?.count ?? 0
        return LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 4), count: 7), spacing: 6) {
            ForEach(0..<7) { column in
                Text(symbols[(first + column) % 7])
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
            ForEach(0..<(offset + count), id: \.self) { index in
                if index < offset {
                    Color.clear
                } else if let day = calendar.date(byAdding: .day, value: index - offset, to: month) {
                    let traveled = visits.contains { $0.start <= day && $0.end >= day }
                    let number = index - offset + 1
                    Text(number, format: .number)
                        .font(.caption)
                        .frame(maxWidth: .infinity, minHeight: 28)
                        .background(traveled ? WandererTheme.coralSoft : .clear, in: .rect(cornerRadius: 5))
                        .accessibilityLabel(traveled ? "\(number), traveled" : "\(number)")
                }
            }
        }
    }

    private func move(_ amount: Int) {
        if let newMonth = calendar.date(byAdding: .month, value: amount, to: month) {
            month = newMonth
        }
    }
}
