import SwiftUI

/// "Updates" from `GET /v1/updates`: flight changes the server noticed and
/// bookings coming up. Callers hide it when there is nothing to show.
struct TripUpdatesCard: View {
    let updates: [TripUpdateRecord]

    @State private var showsAll = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private static let collapsedCount = 3

    private var shown: [TripUpdateRecord] {
        showsAll ? updates : Array(updates.prefix(Self.collapsedCount))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: LiggaSpace.s) {
            HStack(alignment: .firstTextBaseline) {
                Text("Updates")
                    .wandererHeading(.card)
                    .foregroundStyle(WandererTheme.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 8)
                Text("\(updates.count)")
                    .font(.ligga(.footnote))
                    .monospacedDigit()
                    .foregroundStyle(WandererTheme.muted)
                    .accessibilityHidden(true)
            }

            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(shown.enumerated()), id: \.element.id) { index, update in
                    row(update)
                    if index < shown.count - 1 {
                        Divider().overlay(WandererTheme.line).padding(.leading, 40)
                    }
                }
            }

            if updates.count > Self.collapsedCount {
                Button {
                    withAnimation(WandererMotion.animation(WandererMotion.snappy, reduceMotion: reduceMotion)) { showsAll.toggle() }
                } label: {
                    Text(showsAll ? "Show fewer" : "Show all \(updates.count)")
                        .font(.ligga(.subheadline, weight: .semibold))
                        .foregroundStyle(WandererTheme.accentText)
                        .frame(maxWidth: .infinity, minHeight: WandererTheme.minimumTarget, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .liggaCard()
        .accessibilityIdentifier("trip-updates")
    }

    private func row(_ update: TripUpdateRecord) -> some View {
        let tint = update.isTrouble ? WandererTheme.signal : WandererTheme.sea
        return HStack(alignment: .top, spacing: 12) {
            Image(systemName: update.icon)
                .font(.ligga(.footnote, weight: .bold))
                .foregroundStyle(tint)
                .frame(width: 28, height: 28)
                .background(tint.opacity(0.14), in: Circle())
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                if let title = update.title?.tripToolsNilIfEmpty {
                    Text(title)
                        .font(.ligga(.subheadline, weight: .semibold))
                        .foregroundStyle(WandererTheme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Text(update.summary)
                    .font(.ligga(.subheadline))
                    .foregroundStyle(update.title == nil ? WandererTheme.ink : WandererTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
                if let date = update.date {
                    Text(Self.relative(date))
                        .font(.ligga(.caption))
                        .foregroundStyle(WandererTheme.muted)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, 8)
        .accessibilityElement(children: .combine)
    }

    private static func relative(_ date: Date) -> String {
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .full
        return formatter.localizedString(for: date, relativeTo: Date())
    }
}
