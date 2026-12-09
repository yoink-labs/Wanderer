import SwiftUI
import UIKit

// Shared building blocks for list screens: trip tools, Profile and the trip
// files screen all use them. Names keep their historical `TripTool` prefix.

extension String {
    var tripToolsTrimmed: String {
        trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var tripToolsNilIfEmpty: String? {
        let trimmed = tripToolsTrimmed
        return trimmed.isEmpty ? nil : trimmed
    }
}

// MARK: - Layout

enum TripToolsLayout {
    /// Horizontal page gutter shared by every trip tool screen.
    static let gutter = WandererTheme.gutter
    /// Height of the fade that sits above sticky bottom actions.
    static let fadeHeight: CGFloat = 24
}

// MARK: - Shared row chrome

extension View {
    /// Standard list-row chrome for the white cards used across trip tools.
    func tripToolListRow() -> some View {
        listRowInsets(EdgeInsets(top: 5, leading: 0, bottom: 5, trailing: 0))
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
    }

    /// Plain list styling shared by the trip tool lists: platinum canvas,
    /// Shared gutters and no system section chrome.
    func tripToolList() -> some View {
        listStyle(.plain)
            .scrollContentBackground(.hidden)
            .listSectionSpacing(12)
            .contentMargins(.horizontal, TripToolsLayout.gutter, for: .scrollContent)
            .contentMargins(.top, 4, for: .scrollContent)
            .contentMargins(.bottom, 16, for: .scrollContent)
            .background(WandererTheme.platinum)
    }
}

/// Small uppercase group label rendered as a list row so it lines up with
/// the card edge instead of the system's inset section header.
struct TripToolGroupLabel: View {
    let title: String
    var trailing: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title)
                .wandererHeading(.group)
                .foregroundStyle(WandererTheme.ink)
            Spacer(minLength: 8)
            if let trailing {
                Text(trailing)
                    .font(.ligga(.footnote))
                    .foregroundStyle(WandererTheme.muted)
                    .monospacedDigit()
            }
        }
        .padding(.top, LiggaSpace.s)
        .padding(.bottom, LiggaSpace.xxs)
        .accessibilityAddTraits(.isHeader)
    }
}

/// Sticky bottom action with a short platinum fade so content scrolling
/// underneath dissolves instead of being cut at a hard edge.
struct TripToolBottomBar<Content: View>: View {
    private let content: Content

    init(@ViewBuilder content: () -> Content) {
        self.content = content()
    }

    var body: some View {
        VStack(spacing: 0) {
            LinearGradient(
                colors: [WandererTheme.platinum.opacity(0), WandererTheme.platinum],
                startPoint: .top,
                endPoint: .bottom
            )
            .frame(height: TripToolsLayout.fadeHeight)
            .allowsHitTesting(false)

            content
                .padding(.horizontal, TripToolsLayout.gutter)
                .padding(.bottom, 8)
                .background(WandererTheme.platinum)
        }
    }
}

/// Compact charcoal primary action used by trip tools.
struct TripToolPrimaryButton: View {
    let title: String
    var icon: String?
    var isEnabled: Bool = true
    let action: () -> Void

    var body: some View {
        PrimaryButton(title: title, icon: icon, isEnabled: isEnabled, action: action)
    }
}

/// Secondary action: white surface, charcoal label, 44pt minimum height.
struct TripToolSecondaryButton: View {
    let title: String
    var icon: String?
    var fillsWidth = true
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            TripToolSecondaryLabel(title: title, icon: icon, fillsWidth: fillsWidth)
        }
        .buttonStyle(.plain)
    }
}

struct TripToolSecondaryLabel: View {
    let title: String
    var icon: String?
    var fillsWidth = true

    var body: some View {
        HStack(spacing: 7) {
            if let icon {
                Image(systemName: icon)
                    .font(.ligga(.subheadline, weight: .semibold))
            }
            Text(title)
                .font(.ligga(.subheadline, weight: .semibold))
                .lineLimit(3)
                .multilineTextAlignment(.leading)
        }
        .foregroundStyle(WandererTheme.ink)
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .frame(maxWidth: fillsWidth ? .infinity : nil, minHeight: 44)
        .background(WandererTheme.platinum, in: RoundedRectangle(cornerRadius: WandererTheme.controlRadius, style: .continuous))
        .contentShape(RoundedRectangle(cornerRadius: WandererTheme.controlRadius, style: .continuous))
    }
}

/// Empty state card with one clear next step.
struct TripToolEmptyState: View {
    let icon: String
    let title: String
    let message: String
    var actionTitle: String?
    var actionIcon: String = "plus"
    var action: (() -> Void)?

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: icon)
                .font(.ligga(.title2, weight: .semibold))
                .foregroundStyle(WandererTheme.ink)
                .frame(width: 56, height: 56)
                .background(WandererTheme.platinum, in: Circle())
                .accessibilityHidden(true)

            VStack(spacing: 4) {
                Text(title)
                    .wandererHeading(.section)
                    .multilineTextAlignment(.center)
                    .foregroundStyle(WandererTheme.ink)
                Text(message)
                    .font(.ligga(.subheadline))
                    .foregroundStyle(WandererTheme.muted)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let actionTitle, let action {
                TripToolPrimaryButton(title: actionTitle, icon: actionIcon, action: action)
                    .frame(maxWidth: 260)
                    .padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, LiggaSpace.xl)
        .padding(.horizontal, WandererTheme.gutter)
        .liggaCard()
    }
}

// MARK: - Shared form pieces

struct TripToolFormCard<Content: View>: View {
    private let content: Content

    init(@ViewBuilder content: () -> Content) {
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .liggaCard()
    }
}

struct TripToolField: View {
    let label: String
    let icon: String
    let placeholder: String
    @Binding var text: String
    var keyboard: UIKeyboardType = .default
    var capitalization: TextInputAutocapitalization = .sentences
    var autocorrectionDisabled = false

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.ligga(.subheadline, weight: .semibold))
                .foregroundStyle(WandererTheme.muted)
                .frame(width: 24)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
                Text(label)
                    .font(.ligga(.caption))
                    .foregroundStyle(WandererTheme.muted)
                TextField(placeholder, text: $text)
                    .font(.ligga(.body, weight: .medium))
                    .foregroundStyle(WandererTheme.ink)
                    .keyboardType(keyboard)
                    .textInputAutocapitalization(capitalization)
                    .autocorrectionDisabled(autocorrectionDisabled)
                    .accessibilityLabel(label)
            }
        }
        .frame(minHeight: 44)
    }
}

struct TripToolCurrencyField: View {
    @Binding var currency: String

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text("Currency")
                .font(.ligga(.caption))
                .foregroundStyle(WandererTheme.muted)
            TextField("USD", text: $currency)
                .font(.ligga(.body, weight: .semibold))
                .foregroundStyle(WandererTheme.ink)
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
                .frame(minWidth: 56, maxWidth: 72)
                .accessibilityLabel("Currency")
        }
    }
}

struct TripToolChip: View {
    let title: String
    let icon: String
    let isSelected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.ligga(.caption, weight: .semibold))
                Text(title)
                    .font(.ligga(.footnote, weight: .semibold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            .padding(.horizontal, 8)
            .frame(maxWidth: .infinity, minHeight: 44)
            .foregroundStyle(isSelected ? WandererTheme.onPrimary : WandererTheme.ink)
            .background(
                RoundedRectangle(cornerRadius: WandererTheme.controlRadius, style: .continuous)
                    .fill(isSelected ? WandererTheme.primaryFill : WandererTheme.platinum)
            )
            .contentShape(RoundedRectangle(cornerRadius: WandererTheme.controlRadius, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? [.isSelected] : [])
    }
}

/// Capsule filter chip used above lists.
struct TripToolFilterChip: View {
    let title: String
    var icon: String?
    let isSelected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let icon {
                    Image(systemName: icon)
                        .font(.ligga(.caption, weight: .semibold))
                }
                Text(title)
                    .font(.ligga(.footnote, weight: .semibold))
                    .lineLimit(1)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 34)
            .foregroundStyle(isSelected ? WandererTheme.onPrimary : WandererTheme.ink)
            .background(isSelected ? WandererTheme.primaryFill : WandererTheme.card, in: Capsule())
            .overlay(Capsule().stroke(isSelected ? Color.clear : WandererTheme.line, lineWidth: 1))
            .padding(.vertical, 5)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? [.isSelected] : [])
    }
}

struct TripToolOptionalDate: View {
    let title: String
    @Binding var isEnabled: Bool
    @Binding var date: Date

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Toggle(isOn: $isEnabled) {
                Text(title)
                    .font(.ligga(.subheadline, weight: .semibold))
                    .foregroundStyle(WandererTheme.ink)
            }
            .tint(WandererTheme.controlTint)

            if isEnabled {
                DatePicker(title, selection: $date, displayedComponents: [.date, .hourAndMinute])
                    .labelsHidden()
                    .datePickerStyle(.compact)
                    .tint(WandererTheme.controlTint)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}
