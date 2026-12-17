import Foundation
import SwiftUI
import UIKit

struct ShareTripView: View {
    @ObservedObject var detail: TripDetailStore
    private var trip: Trip { detail.trip }

    @EnvironmentObject private var auth: AuthStore
    @Environment(\.openURL) private var openURL
    @StateObject private var store = ShareStore()

    @State private var copied = false
    @State private var byName = false
    @State private var travelerName = ""
    @State private var inviteEmail = ""
    @State private var inviteRole = TripRole.editor
    @State private var linkedTraveler = ""
    @State private var choice = AttributionChoice.keep
    @State private var removal: TripRemoval?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var delivery: InviteDelivery?
    @State private var inviteError: String?
    @FocusState private var fieldFocused: Bool

    @AppStorage("wanderer.isGuest") private var isGuest = false
    @State private var confirmReset = false
    @State private var linkReset = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// The public, read-only page for this trip on api.yoinklabs.dev.
    private var shareURL: URL? {
        store.shareToken.flatMap { store.shareURL(for: $0) }
    }

    /// Short, readable form of the link; the full URL is what's copied.
    private var displayLink: String {
        guard let shareURL else { return "" }
        let text = (shareURL.host() ?? "") + shareURL.path()
        return text.count > 34 ? String(text.prefix(33)) + "…" : text
    }

    private var guest: Bool { LocalTrips.isActive }
    private var addingName: Bool { guest || byName }
    private var canSubmit: Bool {
        guard store.canWrite, !store.busy else { return false }
        return !(addingName ? travelerName : inviteEmail).tripToolsTrimmed.isEmpty
    }

    var body: some View {
        ScrollView(showsIndicators: false) {
            VStack(alignment: .leading, spacing: 12) {
                if store.canWrite {
                    TripToolGroupLabel(title: guest ? "Add a traveler" : "Add people")
                    addCard
                }

                TripToolGroupLabel(title: "On this trip", trailing: "\(people.count)")
                if !people.isEmpty {
                    peopleCard(people)
                }
                if store.isLoading {
                    ProgressView("Loading people…")
                } else if store.role == nil {
                    TripToolSecondaryButton(title: "Reload people", icon: "arrow.clockwise") {
                        Task { await store.load(detail) }
                    }
                } else if store.role == .viewer {
                    Text("You have view-only access.")
                        .font(.ligga(.footnote))
                        .foregroundStyle(WandererTheme.muted)
                }

                if store.canWrite && !pending.isEmpty {
                    TripToolGroupLabel(title: "Pending invites", trailing: "\(pending.count)")
                    peopleCard(pending)
                }
                if guest {
                    guestCard
                } else if shareURL != nil {
                    TripToolGroupLabel(title: "Public link")
                    linkCard
                }
            }
            .padding(.horizontal, TripToolsLayout.gutter)
            .padding(.top, 4)
            .padding(.bottom, 30)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(WandererTheme.platinum.ignoresSafeArea())
        .task { await store.load(detail) }
        .refreshable { await store.load(detail) }
        .onChange(of: store.travelers) { _, names in
            if !names.contains(linkedTraveler) { linkedTraveler = "" }
        }
        .sheet(item: $removal) { target in
            review(target)
        }
        .onChange(of: store.errorMessage) { _, message in
            if let message {
                inviteError = message
                store.errorMessage = nil
            }
        }
        .confirmationDialog("Make a new link?", isPresented: $confirmReset, titleVisibility: .visible) {
            Button("Make a new link", role: .destructive) {
                Task {
                    guard await store.resetLink(tripID: trip.id) else { return }
                    LiggaHaptics.success()
                    withAnimation(WandererMotion.animation(WandererMotion.snappy, reduceMotion: reduceMotion)) {
                        linkReset = true
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The current link stops working for everyone who has it.")
        }
        .alert("Something went wrong", isPresented: Binding(
            get: { inviteError != nil },
            set: { if !$0 { inviteError = nil } }
        )) {
            Button("OK", role: .cancel) {}
            Button("Refresh people") { Task { await store.load(detail) } }
        } message: {
            Text(inviteError ?? "")
        }
    }

    // MARK: - Guest

    private var guestCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            Image(systemName: "person.2.fill")
                .font(.ligga(.title2, weight: .bold))
                .foregroundStyle(WandererTheme.route)
                .accessibilityHidden(true)
            Text("Plan this trip together")
                .wandererHeading(.section)
                .foregroundStyle(.white)
            Text("Sharing a link and inviting people need a free Yoink Labs account. Everything you've planned on this phone comes with you.")
                .font(.ligga(.subheadline))
                .foregroundStyle(.white.opacity(0.88))
                .fixedSize(horizontal: false, vertical: true)
            Button {
                LiggaHaptics.tap()
                withAnimation { isGuest = false }
            } label: {
                Text("Create a free account")
                    .font(.ligga(.headline, weight: .bold))
                    .foregroundStyle(WandererTheme.charcoal)
                    .frame(maxWidth: .infinity)
                    .frame(minHeight: 50)
                    .background(WandererTheme.route, in: RoundedRectangle(cornerRadius: WandererTheme.controlRadius, style: .continuous))
            }
            .buttonStyle(.liggaPressable)
            .accessibilityIdentifier("share-guest-create-account")
            Text("You can still send the itinerary as a PDF with the share button at the top.")
                .font(.ligga(.footnote))
                .foregroundStyle(.white.opacity(0.75))
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(WandererTheme.charcoal, in: RoundedRectangle(cornerRadius: WandererTheme.postcardRadius, style: .continuous))
    }

    // MARK: - People

    private struct Person: Identifiable {
        let id: String
        let name: String
        let detail: String?
        let badge: String
        let initials: String?
        let removal: TripRemoval?
    }

    private var people: [Person] {
        let members = detail.members.map { member in
            let isYou = member.userId == detail.currentUserId
            let email = member.profiles?.email?.tripToolsNilIfEmpty ?? (isYou && !guest ? auth.userEmail.tripToolsNilIfEmpty : nil)
            let name = member.displayName
            let canRemove = store.role == .owner && member.role != .owner && !isYou
            return Person(
                id: member.id.uuidString,
                name: name,
                detail: name == email ? nil : email,
                badge: isYou && !guest ? "\(member.role.title) · Your account" : member.role.title,
                initials: member.initials,
                removal: canRemove ? .member(member) : nil
            )
        }
        return members + store.travelers.map { name in
            Person(
                id: "name-\(name)", name: name, detail: store.canWrite && !guest ? "Placeholder · Tap … to link" : "Placeholder", badge: "No access",
                initials: String(name.split(separator: " ").prefix(2).compactMap(\.first)).uppercased(),
                removal: store.canWrite ? .traveler(name) : nil
            )
        }
    }

    private var pending: [Person] {
        store.invites.filter(\.isPending).map { invite in
            let expiry = ReservationRecord.date(from: invite.expiresAt)?.formatted(date: .abbreviated, time: .omitted)
            return Person(
                id: invite.id.uuidString, name: invite.traveler.map { "\($0) · \(invite.email)" } ?? invite.email, detail: expiry.map { "Expires \($0)" },
                badge: invite.role.title, initials: nil, removal: .invite(invite)
            )
        }
    }

    private func peopleCard(_ rows: [Person]) -> some View {
        VStack(spacing: 0) {
            ForEach(rows) { person in
                if person.id != rows.first?.id {
                    Divider().overlay(WandererTheme.line).padding(.leading, 66)
                }
                personRow(person)
            }
        }
        .liggaCard()
    }

    private func personRow(_ person: Person) -> some View {
        HStack(spacing: 10) {
            if !dynamicTypeSize.isAccessibilitySize {
                ZStack {
                    Circle().fill(WandererTheme.platinum)
                    if let initials = person.initials {
                        Text(initials)
                            .font(.ligga(.caption, weight: .bold))
                            .foregroundStyle(WandererTheme.ink)
                    } else {
                        Image(systemName: "envelope")
                            .foregroundStyle(WandererTheme.muted)
                    }
                }
                .frame(width: 40, height: 40)
                .accessibilityHidden(true)
            }

            VStack(alignment: .leading, spacing: 3) {
                Text(person.name)
                    .font(.ligga(.subheadline, weight: .semibold))
                    .foregroundStyle(WandererTheme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Text([person.detail, person.badge].compactMap { $0 }.joined(separator: " · "))
                    .font(.ligga(.caption))
                    .foregroundStyle(WandererTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)

            if let target = person.removal {
                Button {
                    fieldFocused = false
                    choice = .keep
                    removal = target
                } label: {
                    Image(systemName: person.initials == nil ? "xmark.circle" : "ellipsis.circle")
                        .font(.ligga(.body, weight: .medium))
                        .foregroundStyle(WandererTheme.coralDeep)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(store.busy)
                .accessibilityLabel("Manage \(person.name)")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .frame(minHeight: 62)
    }

    private func entries(for target: TripRemoval) -> [String] {
        let member = target.memberID
        var passengerLabel = target.travelerName
        if case .member(let person) = target, let name = person.profiles?.displayName?.tripToolsTrimmed.lowercased(),
           !store.travelers.contains(where: { $0.lowercased() == name }),
           !detail.members.contains(where: { $0.userId != member && $0.displayName.lowercased() == name }) {
            passengerLabel = name
        }
        func matches(_ text: String?) -> Bool {
            guard let name = target.travelerName, !name.isEmpty else { return false }
            return text?.tripToolsTrimmed.lowercased() == name.lowercased()
        }
        var rows: [String] = []
        for expense in detail.expenses {
            var roles: [String] = []
            let paid = expense.payers?.contains { payer in
                member.map { $0 == payer.userId } ?? matches(payer.externalPayer)
            } ?? false
            if paid || (member.map { $0 == expense.paidBy } ?? matches(expense.externalPayer)) {
                roles.append("Payer")
            }
            if expense.passengerId.map({ $0 == member }) ?? (
                passengerLabel?.isEmpty == false && expense.passenger?.tripToolsTrimmed.lowercased() == passengerLabel?.lowercased()
            ) {
                roles.append("Passenger")
            }
            if let member, expense.splitWith.contains(member) || detail.expenseSplits.contains(where: {
                $0.expenseId == expense.id && $0.userId == member
            }) { roles.append("Split") }
            if !roles.isEmpty {
                rows.append("\(expense.title) · \(roles.joined(separator: ", ")) · \(expense.amount.formatted(.currency(code: expense.currency)))")
            }
        }
        if let member {
            for payment in detail.settlements where payment.fromUser == member || payment.toUser == member {
                rows.append("Settlement · \(payment.settledAt.prefix(10)) · \(payment.amount.formatted(.currency(code: payment.currency)))")
            }
        }
        return rows
    }

    private func review(_ target: TripRemoval) -> some View {
        let rows = entries(for: target)
        let canTransfer = !guest && (target.travelerName != nil || target.memberID != nil)
        let action: String
        switch choice {
        case .assign where target.travelerName != nil: action = "Link account"
        case .transfer: action = "Transfer and remove"
        default: action = target.action
        }
        return NavigationStack {
            List {
                Section {
                    Text(target.message)
                    if let name = target.travelerName, let invite = store.invites.first(where: { $0.traveler == name }) {
                        Text("The invitation to \(invite.email) stays active unless you withdraw it.")
                    }
                }
                if target.travelerName != nil || target.memberID != nil {
                    Section("Tagged entries · \(rows.count)") {
                        if rows.isEmpty { Text("No tagged entries").foregroundStyle(.secondary) }
                        ForEach(rows.indices, id: \.self) { Text(rows[$0]) }
                    }
                }
                if canTransfer {
                    Section {
                        Picker("Entries", selection: $choice) {
                            Text("Keep history unchanged").tag(AttributionChoice.keep)
                            if !rows.isEmpty { Text("Leave unassigned").tag(AttributionChoice.orphan) }
                            if let source = target.travelerName, !rows.isEmpty {
                                ForEach(store.travelers.filter { $0 != source }, id: \.self) { name in
                                    Text("Transfer to \(name) · Placeholder").tag(AttributionChoice.transfer(name))
                                }
                            }
                            ForEach(detail.members.filter { $0.userId != target.memberID }) { member in
                                Text(member.displayName + (member.userId == detail.currentUserId ? " (your account)" : member.profiles?.email.map { " · \($0)" } ?? ""))
                                    .tag(AttributionChoice.assign(member.userId))
                            }
                        }
                        .pickerStyle(.inline)
                    } footer: {
                        Text("Choose an account to move all listed entries to it. Unassigned payments stay in the trip totals.")
                    }
                }
                Button(action, role: .destructive) {
                    let selected = choice
                    removal = nil
                    Task {
                        if await store.remove(target, from: detail, choice: selected) {
                            if case .invite = target { delivery = nil }
                            LiggaHaptics.success()
                        }
                    }
                }
                .disabled(store.busy)
            }
            .navigationTitle(target.travelerName ?? target.action)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { removal = nil } }
            }
        }
    }

    // MARK: - Add people

    private var addCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !guest {
                Picker("How to add people", selection: $byName) {
                    Text("Invite by email").tag(false)
                    Text("Add by name").tag(true)
                }
                .pickerStyle(.segmented)
                .onChange(of: byName) { fieldFocused = false }
            }

            Text(addingName
                ? "Add a traveler without sending an email or giving them access to the trip."
                : "They can join by signing in with this email, even if they don’t have an account yet.")
                .font(.ligga(.footnote))
                .foregroundStyle(WandererTheme.muted)
                .fixedSize(horizontal: false, vertical: true)

            Group {
                if addingName {
                    TextField("Traveler name", text: $travelerName)
                        .textInputAutocapitalization(.words)
                        .submitLabel(.done)
                        .accessibilityIdentifier("share-traveler-name")
                } else {
                    TextField("friend@example.com", text: $inviteEmail)
                        .textInputAutocapitalization(.never)
                        .keyboardType(.emailAddress)
                        .textContentType(.emailAddress)
                        .submitLabel(.send)
                        .accessibilityLabel("Email address to invite")
                        .accessibilityIdentifier("share-invite-email")
                }
            }
            .font(.ligga(.body))
            .foregroundStyle(WandererTheme.ink)
            .autocorrectionDisabled()
            .onSubmit(addPerson)
            .focused($fieldFocused)
            .padding(.horizontal, 12)
            .frame(minHeight: 44)
            .background(WandererTheme.platinum, in: RoundedRectangle(cornerRadius: WandererTheme.controlRadius))

            if !addingName {
                Picker("Access", selection: $inviteRole) {
                    Text("Can edit").tag(TripRole.editor)
                    Text("View only").tag(TripRole.viewer)
                }
                .pickerStyle(.segmented)
            }

            if !addingName && !store.travelers.isEmpty {
                Picker("Link on acceptance", selection: $linkedTraveler) {
                    Text("New member").tag("")
                    ForEach(store.travelers, id: \.self) { Text($0).tag($0) }
                }
                .pickerStyle(.menu)
            }
            let preview = addingName ? travelerName.tripToolsTrimmed : linkedTraveler
            if !preview.isEmpty {
                let rows = entries(for: .traveler(preview))
                if !rows.isEmpty {
                    Text(addingName ? "Matching entries" : "Moves to this account on acceptance")
                        .font(.ligga(.subheadline, weight: .semibold))
                    ForEach(rows.indices, id: \.self) { Text(rows[$0]).font(.ligga(.footnote)) }
                }
            }

            TripToolPrimaryButton(
                title: addingName ? "Add traveler" : "Send invite",
                icon: addingName ? "person.badge.plus" : "paperplane",
                isEnabled: canSubmit, action: addPerson
            )
            .accessibilityIdentifier(addingName ? "share-add-traveler" : "share-send-invite")

            if !addingName, let delivery { deliveryStatus(delivery) }
        }
        .disabled(store.busy)
        .padding(16)
        .liggaCard()
    }

    @ViewBuilder
    private func deliveryStatus(_ delivery: InviteDelivery) -> some View {
        switch delivery {
        case .sending(let email):
            HStack(spacing: 8) {
                ProgressView()
                Text("Saving invite and emailing \(email)…")
                    .font(.ligga(.footnote))
                    .foregroundStyle(WandererTheme.muted)
            }
            .accessibilityElement(children: .combine)

        case .sent(let email):
            Label("Invite emailed to \(email).", systemImage: "checkmark.circle")
                .font(.ligga(.footnote, weight: .medium))
                .foregroundStyle(WandererTheme.ink)
                .fixedSize(horizontal: false, vertical: true)

        case .notSent(let email):
            VStack(alignment: .leading, spacing: 10) {
                Label(
                    "Invite saved for \(email), but the email didn't go out. Send it yourself so they know to join.",
                    systemImage: "exclamationmark.circle"
                )
                .font(.ligga(.footnote, weight: .medium))
                .foregroundStyle(WandererTheme.coralDeep)
                .fixedSize(horizontal: false, vertical: true)

                HStack(spacing: 8) {
                    TripToolSecondaryButton(title: "Open Mail", icon: "envelope") {
                        openMail(to: email)
                    }
                    ShareLink(
                        item: inviteMessage(for: email),
                        subject: Text("Join \(trip.title) on Wanderer")
                    ) {
                        TripToolSecondaryLabel(title: "Share invite", icon: "square.and.arrow.up")
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func addPerson() {
        guard canSubmit else { return }
        fieldFocused = false
        if addingName {
            let name = travelerName.tripToolsTrimmed
            guard !detail.members.contains(where: { $0.displayName.lowercased() == name.lowercased() }) else {
                inviteError = "That name is already on an account here. Use a different name or initial for another traveler."
                return
            }
            Task {
                if await store.addTraveler(name, trip: trip) {
                    travelerName = ""
                    LiggaHaptics.success()
                }
            }
            return
        }
        let email = inviteEmail.tripToolsTrimmed.lowercased()
        guard email.wholeMatch(of: #/^[^@\s]+@[^@\s]+\.[^@\s]+$/#) != nil else {
            inviteError = "Enter a valid email address."
            return
        }
        guard !detail.members.contains(where: { $0.profiles?.email?.lowercased() == email }) else {
            inviteError = "That person already has access to this trip."
            return
        }
        delivery = .sending(email)
        Task {
            guard let sent = await store.invite(tripID: trip.id, email: email, role: inviteRole, traveler: linkedTraveler.tripToolsNilIfEmpty) else {
                delivery = nil
                return
            }
            inviteEmail = ""
            linkedTraveler = ""
            delivery = sent ? .sent(email) : .notSent(email)
            LiggaHaptics.success()
        }
    }

    /// Invites are claimed by signing in with the invited email, so the
    /// message says exactly that; the read-only link is added when there is one.
    private func inviteMessage(for email: String) -> String {
        var text = "I added you to \(trip.title) on Wanderer. Install Wanderer and sign in with \(email), and the trip shows up in your Trips."
        if let shareURL {
            text += "\n\nPreview the plan: \(shareURL.absoluteString)"
        }
        return text
    }

    private func openMail(to email: String) {
        let subject = "Join my trip on Wanderer: \(trip.title)"
        let body = inviteMessage(for: email)
        let encodedSubject = subject.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
        let encodedBody = body.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? ""
        guard let url = URL(string: "mailto:\(email)?subject=\(encodedSubject)&body=\(encodedBody)") else {
            return
        }
        openURL(url)
    }

    // MARK: - Link

    private var linkCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: "link")
                    .font(.ligga(.headline, weight: .bold))
                    .foregroundStyle(WandererTheme.onAccent)
                    .frame(width: 36, height: 36)
                    .background(WandererTheme.route, in: Circle())
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Anyone with the link can view the plan")
                        .wandererHeading(.card)
                        .foregroundStyle(WandererTheme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    Text("Days and stops only. People, notes, costs, bookings and files stay private.")
                        .font(.ligga(.footnote))
                        .foregroundStyle(WandererTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            Text(verbatim: displayLink)
                .font(.system(.footnote, design: .monospaced).weight(.semibold))
                .foregroundStyle(WandererTheme.ink)
                .lineLimit(1)
                .padding(.horizontal, 12)
                .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
                .background(WandererTheme.fillMuted, in: RoundedRectangle(cornerRadius: WandererTheme.controlRadius, style: .continuous))
                .accessibilityLabel("Trip link")
                .accessibilityValue(shareURL?.absoluteString ?? "")

            if linkReset {
                Label("New link made. The old one no longer works.", systemImage: "checkmark.circle.fill")
                    .font(.ligga(.footnote, weight: .semibold))
                    .foregroundStyle(WandererTheme.lagoon)
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }

            HStack(spacing: 8) {
                TripToolSecondaryButton(
                    title: copied ? "Copied" : "Copy link",
                    icon: copied ? "checkmark" : "doc.on.doc"
                ) {
                    copyLink()
                }
                .accessibilityIdentifier("share-copy-link")

                if let shareURL {
                    ShareLink(
                        item: shareURL,
                        subject: Text(trip.title),
                        message: Text("Here's the plan for \(trip.title).")
                    ) {
                        TripToolSecondaryLabel(title: "Share", icon: "square.and.arrow.up")
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("share-link")
                }
            }
            .sensoryFeedback(.success, trigger: copied) { _, new in new }

            if store.role == .owner {
                Button {
                    confirmReset = true
                } label: {
                    Text(store.isResettingLink ? "Making a new link…" : "Make a new link")
                        .font(.ligga(.subheadline, weight: .semibold))
                        .foregroundStyle(WandererTheme.accentText)
                        .frame(minHeight: 44)
                }
                .buttonStyle(.plain)
                .disabled(store.busy)
                .accessibilityHint("The current link stops working")
                .accessibilityIdentifier("share-reset-link")
            }
        }
        .padding(16)
        .liggaCard()
    }

    private func copyLink() {
        guard let shareURL else { return }
        UIPasteboard.general.string = shareURL.absoluteString
        withAnimation(WandererMotion.animation(WandererMotion.snappy, reduceMotion: reduceMotion)) {
            copied = true
        }
        Task {
            try? await Task.sleep(for: .seconds(2))
            withAnimation(.easeOut(duration: 0.18)) {
                copied = false
            }
        }
    }
}

private enum InviteDelivery: Equatable {
    case sending(String)
    case sent(String)
    case notSent(String)
}
