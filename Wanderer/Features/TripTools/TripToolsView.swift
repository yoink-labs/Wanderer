import Foundation
import SwiftUI
import UIKit

// MARK: - Tabs

enum TripToolTab: Hashable, CaseIterable {
    case reservations
    case expenses
    case checklist
    case share

    var title: String {
        switch self {
        case .reservations: return "Bookings"
        case .expenses: return "Expenses"
        case .checklist: return "Checklist"
        case .share: return "Share"
        }
    }

    var icon: String {
        switch self {
        case .reservations: return "ticket.fill"
        case .expenses: return "creditcard.fill"
        case .checklist: return "checkmark.circle.fill"
        case .share: return "person.2.fill"
        }
    }
}

// MARK: - Trip tools

/// Sheet that gathers the practical parts of a trip: bookings, spending,
/// the packing checklist and sharing.
struct TripToolsView: View {
    let trip: Trip
    @ObservedObject var store: TripDetailStore
    var initialTab: TripToolTab = .reservations

    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var selectedTab: TripToolTab
    @State private var errorText: String?
    @State private var didRequestLoad = false
    @Namespace private var tabNamespace
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme
    @State private var exportURL: URL?
    @State private var showShareSheet = false
    @State private var showJournal = false

    init(trip: Trip, store: TripDetailStore, initialTab: TripToolTab = .reservations) {
        self.trip = trip
        self.store = store
        self.initialTab = initialTab
        _selectedTab = State(initialValue: initialTab)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                header
                    .padding(.horizontal, TripToolsLayout.gutter)
                    .padding(.top, 8)
                    .padding(.bottom, LiggaSpace.xs)

                tabBar
                    .padding(.horizontal, TripToolsLayout.gutter)
                    .padding(.bottom, 8)

                selectedContent
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .background(WandererTheme.platinum.ignoresSafeArea())
            .toolbar(.hidden, for: .navigationBar)
        }
        .tint(WandererTheme.controlTint)
        .task {
            consumePendingError()
            guard !didRequestLoad else { return }
            didRequestLoad = true
            if store.reservations.isEmpty && store.expenses.isEmpty && store.checklist.isEmpty {
                await store.load()
            }
        }
        .onChange(of: store.errorMessage) { _, message in
            guard let message else { return }
            errorText = message
            store.errorMessage = nil
        }
        .sheet(isPresented: $showShareSheet) {
            if let exportURL {
                ActivityShareSheet(items: [exportURL])
                    .presentationDetents([.medium, .large])
            }
        }
        .sheet(isPresented: $showJournal) {
            TripJournalView(trip: trip, store: store)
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

    private var header: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: LiggaSpace.xxs))
            : AnyLayout(HStackLayout(spacing: LiggaSpace.xs))
        return layout {
            Text("Trip tools")
                .wandererHeading(.title)
                .foregroundStyle(WandererTheme.ink)
                .layoutPriority(1)
                .accessibilityAddTraits(.isHeader)
            if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: LiggaSpace.xs) }
            HStack(spacing: LiggaSpace.xs) {
                Button {
                    showJournal = true
                } label: {
                    Image(systemName: "map")
                        .font(.ligga(.body, weight: .semibold))
                        .foregroundStyle(WandererTheme.ink)
                        .frame(minWidth: WandererTheme.minimumTarget, minHeight: WandererTheme.minimumTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Trip journal")

                Menu {
                    Button {
                        exportPDF()
                    } label: {
                        Label("PDF itinerary", systemImage: "doc.richtext")
                    }
                    Button {
                        exportCalendar()
                    } label: {
                        Label("Calendar file (.ics)", systemImage: "calendar.badge.plus")
                    }
                    let routes = TripExports.googleMapsURLs(places: store.visiblePlaces)
                    if !routes.isEmpty {
                        ForEach(Array(routes.prefix(4).enumerated()), id: \.offset) { index, url in
                            Button {
                                openURL(url)
                            } label: {
                                Label(
                                    routes.count == 1
                                        ? "Open route in Google Maps"
                                        : "Google Maps route \(index + 1)",
                                    systemImage: "map"
                                )
                            }
                        }
                    }
                } label: {
                    Image(systemName: "square.and.arrow.up")
                        .font(.ligga(.body, weight: .semibold))
                        .foregroundStyle(WandererTheme.ink)
                        .frame(minWidth: WandererTheme.minimumTarget, minHeight: WandererTheme.minimumTarget)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Export trip")
                .accessibilityIdentifier("trip-export-pdf")

                Button { dismiss() } label: {
                    Text("Done")
                        .font(.ligga(.body, weight: .semibold))
                        .foregroundStyle(WandererTheme.ink)
                        .frame(minWidth: WandererTheme.minimumTarget, minHeight: WandererTheme.minimumTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("trip-tools-done")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func exportPDF() {
        guard let url = TripPDFExporter.writeTemporaryFile(
            trip: trip,
            days: store.days,
            places: store.visiblePlaces,
            reservations: store.visibleReservations,
            expenses: store.expenses
        ) else {
            errorText = "Couldn't build the PDF. Try again."
            return
        }
        exportURL = url
        showShareSheet = true
        LiggaHaptics.success()
    }

    private func exportCalendar() {
        guard let url = TripExports.writeCalendarFile(
            trip: trip,
            days: store.days,
            places: store.visiblePlaces,
            reservations: store.visibleReservations
        ) else {
            errorText = "Couldn't build the calendar file. Try again."
            return
        }
        exportURL = url
        showShareSheet = true
        LiggaHaptics.success()
    }

    private var tabBar: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                // Large text: full-width labels that scroll instead of truncating.
                ScrollViewReader { proxy in
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 2) { tabButtons(equalWidth: false) }
                    }
                    .onChange(of: selectedTab) { _, tab in
                        withAnimation(reduceMotion ? nil : WandererMotion.snappy) { proxy.scrollTo(tab, anchor: .center) }
                    }
                }
            } else {
                HStack(spacing: 2) { tabButtons(equalWidth: true) }
            }
        }
        .padding(3)
        .background(WandererTheme.fillMuted, in: RoundedRectangle(cornerRadius: WandererTheme.controlRadius, style: .continuous))
        .sensoryFeedback(.selection, trigger: selectedTab)
    }

    @ViewBuilder
    private func tabButtons(equalWidth: Bool) -> some View {
        ForEach(TripToolTab.allCases, id: \.self) { tab in
            let isSelected = selectedTab == tab
            Button {
                withAnimation(WandererMotion.animation(WandererMotion.snappy, reduceMotion: reduceMotion)) {
                    selectedTab = tab
                }
            } label: {
                Text(tab.title)
                    .font(.ligga(.subheadline, weight: .semibold))
                    .lineLimit(1)
                    .fixedSize(horizontal: !equalWidth, vertical: false)
                    .minimumScaleFactor(equalWidth ? 0.8 : 1)
                    .padding(.horizontal, equalWidth ? 4 : 14)
                    .frame(maxWidth: equalWidth ? .infinity : nil, minHeight: WandererTheme.minimumTarget)
                    .foregroundStyle(isSelected ? WandererTheme.ink : WandererTheme.muted)
                    .background {
                        if isSelected {
                            // One pill that slides between tabs.
                            RoundedRectangle(cornerRadius: 9, style: .continuous)
                                .fill(WandererTheme.cardElevated)
                                .shadow(color: WandererTheme.cardShadow(colorScheme), radius: 3, x: 0, y: 1)
                                .matchedGeometryEffect(id: "tool-tab", in: tabNamespace)
                        }
                    }
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .id(tab)
            .accessibilityLabel(tab.title)
            .accessibilityAddTraits(isSelected ? [.isSelected] : [])
        }
    }

    @ViewBuilder
    private var selectedContent: some View {
        switch selectedTab {
        case .reservations:
            ReservationsView(store: store)
        case .expenses:
            ExpensesView(store: store, tripID: trip.id)
        case .checklist:
            ChecklistView(store: store)
        case .share:
            ShareTripView(trip: trip, profiles: store.members, currentUserId: store.currentUserId)
        }
    }

    private func consumePendingError() {
        guard let message = store.errorMessage else { return }
        errorText = message
        store.errorMessage = nil
    }
}

// MARK: - Formatting helpers

enum TripToolsFormat {
    static func money(_ amount: Double, code: String) -> String {
        let resolvedCode = code.tripToolsTrimmed.isEmpty ? "USD" : code.tripToolsTrimmed.uppercased()
        let formatter = NumberFormatter()
        formatter.numberStyle = .currency
        formatter.currencyCode = resolvedCode
        formatter.locale = Locale.current
        formatter.maximumFractionDigits = abs(amount.rounded() - amount) < 0.005 ? 0 : 2
        return formatter.string(from: NSNumber(value: amount))
            ?? "\(resolvedCode) \(String(format: "%.2f", amount))"
    }

    static func date(fromISO value: String?) -> Date? {
        ISODate.parse(value)
    }

    static func parseDay(_ value: String) -> Date? {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.date(from: value)
    }

    static func dayKey(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }

    static func dayHeader(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.dateFormat = "EEEE, MMM d"
        return formatter.string(from: date)
    }

    static func shortDate(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.dateFormat = "MMM d"
        return formatter.string(from: date)
    }
}

// MARK: - Parsing

enum TripToolsParse {
    /// Lenient decimal parsing for money and split inputs: accepts comma
    /// decimals and strips common currency symbols, spaces and percent signs.
    static func decimal(_ text: String) -> Double? {
        var cleaned = text.tripToolsTrimmed
        for symbol in ["$", "€", "£", "¥", "%", " "] {
            cleaned = cleaned.replacingOccurrences(of: symbol, with: "")
        }
        cleaned = cleaned.replacingOccurrences(of: ",", with: ".")
        guard !cleaned.isEmpty else { return nil }
        return Double(cleaned)
    }
}
