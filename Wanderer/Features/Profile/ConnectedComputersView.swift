import SwiftUI
import UIKit

/// Computers signed in with `wanderer login` and named bot tokens, plus the
/// approve-a-terminal-code flow. Account only: these routes accept the
/// Clerk session, never a device token.
@MainActor
final class ConnectedComputersStore: ObservableObject {
    @Published private(set) var tokens: [DeviceTokenRecord] = []
    /// False until the server answers; stays false on a 404 (a server that
    /// predates the CLI), which hides the Profile entry.
    @Published private(set) var isAvailable = false
    @Published private(set) var isLoading = false
    @Published var errorMessage: String?

    private let apiOverride: WandererAPI?

    init(api: WandererAPI? = nil) {
        apiOverride = api
    }

    private var api: WandererAPI? { apiOverride ?? CloudSession.shared.api }

    /// `quietly` keeps background re-reads from flashing "Loading…" or
    /// raising an alert.
    func load(quietly: Bool = false) async {
        guard let api, !LocalTrips.isActive else { return }
        if !quietly { isLoading = true }
        defer { if !quietly { isLoading = false } }
        do {
            tokens = try await api.deviceTokens()
            isAvailable = true
            errorMessage = nil
        } catch let error as APIError where error.isNotFound {
            isAvailable = false
            tokens = []
        } catch _ where quietly {
            // A background re-read; keep what is on screen.
        } catch let error as APIError where error.isOffline {
            // Keep the entry if it was there; the screen retries.
            errorMessage = error.message
        } catch {
            errorMessage = "Couldn't load connected computers: \(error.localizedDescription)"
        }
    }

    /// The approved computer appears once its terminal next polls (every
    /// 5 seconds), which creates its token. Re-read a few times over about
    /// 12 seconds and stop as soon as the list changes. Cancel the calling
    /// task to stop early.
    func watchForNewComputer(knownCount: Int) async {
        for _ in 0..<4 {
            if tokens.count != knownCount || Task.isCancelled { return }
            try? await Task.sleep(for: .seconds(3))
            if Task.isCancelled { return }
            await load(quietly: true)
        }
    }

    func review(code: String) async throws -> DeviceReviewRecord {
        guard let api else { throw APIError.notConfigured }
        return try await api.reviewDevice(code: code)
    }

    func approve(code: String) async throws -> DeviceReviewRecord {
        guard let api else { throw APIError.notConfigured }
        let approved = try await api.approveDevice(code: code)
        await load()
        return approved
    }

    func createBot(name: String, readOnly: Bool) async throws -> CreatedBotToken {
        guard let api else { throw APIError.notConfigured }
        let created = try await api.createBotToken(name: name, readOnly: readOnly)
        await load()
        return created
    }

    func revoke(_ token: DeviceTokenRecord) async {
        guard let api else { return }
        do {
            try await api.revokeDeviceToken(id: token.id)
            tokens.removeAll { $0.id == token.id }
        } catch {
            errorMessage = "Couldn't revoke \(token.name): \(error.localizedDescription)"
        }
    }

    /// Terminal codes look like ABCD-EFGH; people type them any old way.
    nonisolated static func normalizedCode(_ raw: String) -> String {
        let letters = raw.uppercased().filter { $0.isLetter || $0.isNumber }
        guard letters.count == 8 else { return letters }
        return "\(letters.prefix(4))-\(letters.suffix(4))"
    }

    nonisolated static func isCompleteCode(_ raw: String) -> Bool {
        raw.uppercased().filter { $0.isLetter || $0.isNumber }.count == 8
    }
}

enum ConnectLinks {
    /// Where the CLI sends people, and the remote MCP endpoint for assistants.
    static let webConnect = "https://wanderer.yoinklabs.dev/ai"
    static let remoteMCP = "https://wanderer-api.yoinklabs.dev/mcp"
}

struct ConnectedComputersView: View {
    @ObservedObject var store: ConnectedComputersStore

    @State private var code = ""
    @State private var reviewed: DeviceReviewRecord?
    @State private var reviewedCode: String?
    @State private var isWorking = false
    @State private var notice: String?
    @State private var errorText: String?
    @State private var pendingRevoke: DeviceTokenRecord?
    @State private var showCreateBot = false
    @State private var copiedMCP = false
    /// Re-reads the list after an approval until the new computer shows.
    @State private var watchTask: Task<Void, Never>?
    @FocusState private var codeFocused: Bool
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var computers: [DeviceTokenRecord] { store.tokens.filter { !$0.isBot } }
    private var bots: [DeviceTokenRecord] { store.tokens.filter(\.isBot) }

    var body: some View {
        List {
            Text("Let Wanderer's terminal app or your AI assistant plan with your trips. Each one gets its own access you can take back here.")
                .font(.ligga(.subheadline))
                .foregroundStyle(WandererTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
                .tripToolListRow()

            connectCard
                .tripToolListRow()

            if let notice {
                Label(notice, systemImage: "checkmark.circle.fill")
                    .font(.ligga(.subheadline, weight: .semibold))
                    .foregroundStyle(WandererTheme.lagoon)
                    .fixedSize(horizontal: false, vertical: true)
                    .tripToolListRow()
            }

            TripToolGroupLabel(title: "Computers", trailing: computers.isEmpty ? nil : "\(computers.count)")
                .tripToolListRow()
            if computers.isEmpty {
                emptyLine(store.isLoading ? "Loading…" : "No computers connected yet.")
            } else {
                ForEach(computers) { tokenRow($0) }
            }

            TripToolGroupLabel(title: "Bot tokens", trailing: bots.isEmpty ? nil : "\(bots.count)")
                .tripToolListRow()
            if bots.isEmpty {
                emptyLine("For a bot or a server that can't open a browser.")
            } else {
                ForEach(bots) { tokenRow($0) }
            }
            TripToolSecondaryButton(title: "Create bot token", icon: "key") {
                showCreateBot = true
            }
            .accessibilityIdentifier("connect-create-bot")
            .tripToolListRow()

            mcpCard
                .tripToolListRow()
        }
        .tripToolList()
        .navigationTitle("Computers & AI")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await store.load() }
        .task { await store.load() }
        .onDisappear { watchTask?.cancel() }
        .disabled(isWorking)
        .sheet(isPresented: $showCreateBot) {
            CreateBotTokenSheet(store: store)
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
        }
        .confirmationDialog(
            pendingRevoke.map { "Revoke \($0.name)?" } ?? "Revoke access?",
            isPresented: Binding(
                get: { pendingRevoke != nil },
                set: { if !$0 { pendingRevoke = nil } }
            ),
            titleVisibility: .visible,
            presenting: pendingRevoke
        ) { token in
            Button("Revoke access", role: .destructive) {
                Task { await store.revoke(token) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { token in
            Text(token.isBot
                 ? "Anything using this token stops working straight away."
                 : "\(token.name) will need a new code to reconnect.")
        }
        .onChange(of: store.errorMessage) { _, message in
            guard let message else { return }
            errorText = message
            store.errorMessage = nil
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

    // MARK: - Connect a computer

    private var connectCard: some View {
        VStack(alignment: .leading, spacing: LiggaSpace.s) {
            Text("Connect a computer")
                .wandererHeading(.card)
                .foregroundStyle(WandererTheme.ink)
                .accessibilityAddTraits(.isHeader)
            Text("Run wanderer login in Terminal, then enter the code it shows.")
                .font(.ligga(.subheadline))
                .foregroundStyle(WandererTheme.muted)
                .fixedSize(horizontal: false, vertical: true)

            TextField("ABCD-EFGH", text: $code)
                .font(.system(.title3, design: .monospaced).weight(.semibold))
                .foregroundStyle(WandererTheme.ink)
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
                .textContentType(.oneTimeCode)
                .focused($codeFocused)
                .padding(.horizontal, 12)
                .frame(minHeight: WandererTheme.minimumTarget)
                .background(WandererTheme.platinum, in: RoundedRectangle(cornerRadius: WandererTheme.controlRadius, style: .continuous))
                .accessibilityLabel("Code from your terminal")
                .accessibilityIdentifier("device-code")
                .onChange(of: code) { _, newCode in
                    reviewed = nil
                    reviewedCode = nil
                    // Approving clears the field; keep its success notice.
                    if !newCode.isEmpty { notice = nil }
                }
                .onSubmit { review() }

            if let reviewed {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Allow \(reviewed.name)?")
                        .font(.ligga(.headline, weight: .semibold))
                        .foregroundStyle(WandererTheme.ink)
                    Label(
                        reviewed.isReadOnly
                            ? "Read only: it can see your trips but can't change them."
                            : "Read and change: it can see and edit your trips, bookings, expenses and files.",
                        systemImage: reviewed.isReadOnly ? "eye" : "pencil"
                    )
                    .font(.ligga(.subheadline))
                    .foregroundStyle(WandererTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    Text("Only approve a code you started yourself.")
                        .font(.ligga(.caption))
                        .foregroundStyle(WandererTheme.muted)
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(WandererTheme.routeSoft, in: RoundedRectangle(cornerRadius: WandererTheme.controlRadius, style: .continuous))

                let layout = dynamicTypeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(spacing: 8))
                    : AnyLayout(HStackLayout(spacing: 8))
                layout {
                    TripToolSecondaryButton(title: "Cancel") {
                        self.reviewed = nil
                        code = ""
                    }
                    TripToolPrimaryButton(title: "Approve", icon: "checkmark") { approve() }
                        .accessibilityIdentifier("device-approve")
                }
            } else {
                TripToolPrimaryButton(
                    title: isWorking ? "Checking…" : "Review code",
                    isEnabled: ConnectedComputersStore.isCompleteCode(code) && !isWorking
                ) { review() }
                .accessibilityIdentifier("device-review")
            }
        }
        .padding(16)
        .liggaCard()
    }

    private func review() {
        guard ConnectedComputersStore.isCompleteCode(code), !isWorking else { return }
        let submitted = ConnectedComputersStore.normalizedCode(code)
        isWorking = true
        codeFocused = false
        Task {
            defer { isWorking = false }
            do {
                let result = try await store.review(code: submitted)
                // Ignore a late answer for a code that was edited meanwhile.
                guard ConnectedComputersStore.normalizedCode(code) == submitted else { return }
                reviewed = result
                reviewedCode = submitted
            } catch {
                errorText = Self.codeError(error)
            }
        }
    }

    private func approve() {
        guard let reviewedCode, !isWorking else { return }
        isWorking = true
        Task {
            defer { isWorking = false }
            do {
                let knownCount = store.tokens.count
                let approved = try await store.approve(code: reviewedCode)
                LiggaHaptics.success()
                reviewed = nil
                self.reviewedCode = nil
                code = ""
                notice = "\(approved.name) is connected. Go back to your terminal."
                watchTask?.cancel()
                watchTask = Task { await store.watchForNewComputer(knownCount: knownCount) }
            } catch {
                errorText = Self.codeError(error)
            }
        }
    }

    private static func codeError(_ error: Error) -> String {
        if let error = error as? APIError, error.isNotFound || error.status == 400 || error.status == 410 {
            return "That code isn't valid or has expired. Run wanderer login again for a new one."
        }
        return error.localizedDescription
    }

    // MARK: - Rows

    private func emptyLine(_ text: String) -> some View {
        Text(text)
            .font(.ligga(.subheadline))
            .foregroundStyle(WandererTheme.muted)
            .frame(maxWidth: .infinity, minHeight: WandererTheme.minimumTarget, alignment: .leading)
            .tripToolListRow()
    }

    private func tokenRow(_ token: DeviceTokenRecord) -> some View {
        HStack(spacing: 12) {
            Image(systemName: token.isBot ? "cpu" : "laptopcomputer")
                .font(.ligga(.subheadline, weight: .semibold))
                .foregroundStyle(WandererTheme.ink)
                .frame(width: 36, height: 36)
                .background(WandererTheme.platinum, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(token.name)
                    .font(.ligga(.subheadline, weight: .semibold))
                    .foregroundStyle(WandererTheme.ink)
                    .lineLimit(2)
                Text(detail(for: token))
                    .font(.ligga(.caption))
                    .foregroundStyle(WandererTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 6)
            Button {
                pendingRevoke = token
            } label: {
                Text("Revoke")
                    .font(.ligga(.subheadline, weight: .semibold))
                    .foregroundStyle(WandererTheme.coralDeep)
                    .frame(minWidth: WandererTheme.minimumTarget, minHeight: WandererTheme.minimumTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Revoke \(token.name)")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .liggaCard()
        .tripToolListRow()
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button(role: .destructive) {
                pendingRevoke = token
            } label: {
                Label("Revoke", systemImage: "xmark.circle")
            }
            .tint(WandererTheme.coralDeep)
        }
    }

    private func detail(for token: DeviceTokenRecord) -> String {
        var parts = [token.isReadOnly ? "Read only" : "Read and change"]
        if let used = token.lastUsed {
            parts.append("used \(used.formatted(.relative(presentation: .named)))")
        } else {
            parts.append("never used")
        }
        if let created = token.createdAt {
            parts.append("added \(created.formatted(date: .abbreviated, time: .omitted))")
        }
        return parts.joined(separator: " · ")
    }

    // MARK: - MCP

    private var mcpCard: some View {
        VStack(alignment: .leading, spacing: LiggaSpace.xs) {
            Text("Use with an AI assistant")
                .wandererHeading(.card)
                .foregroundStyle(WandererTheme.ink)
                .accessibilityAddTraits(.isHeader)
            Text("Claude, Cursor or Codex on your computer: run wanderer mcp install. A remote assistant or bot: point it at this address with a bot token as the bearer.")
                .font(.ligga(.subheadline))
                .foregroundStyle(WandererTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
            Button {
                UIPasteboard.general.string = ConnectLinks.remoteMCP
                LiggaHaptics.success()
                copiedMCP = true
            } label: {
                HStack(spacing: 8) {
                    Text(ConnectLinks.remoteMCP)
                        .font(.system(.footnote, design: .monospaced).weight(.semibold))
                        .foregroundStyle(WandererTheme.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 4)
                    Image(systemName: copiedMCP ? "checkmark" : "doc.on.doc")
                        .foregroundStyle(WandererTheme.ink)
                }
                .padding(.horizontal, 12)
                .frame(minHeight: WandererTheme.minimumTarget)
                .background(WandererTheme.platinum, in: RoundedRectangle(cornerRadius: WandererTheme.controlRadius, style: .continuous))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copiedMCP ? "Copied MCP address" : "Copy MCP address")
            if let url = URL(string: ConnectLinks.webConnect) {
                Link(destination: url) {
                    Text("Setup guides on the web")
                        .font(.ligga(.subheadline, weight: .semibold))
                        .foregroundStyle(WandererTheme.accentText)
                        .frame(minHeight: WandererTheme.minimumTarget)
                }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .liggaCard()
    }
}

// MARK: - Create a bot token

private struct CreateBotTokenSheet: View {
    @ObservedObject var store: ConnectedComputersStore
    @Environment(\.dismiss) private var dismiss

    @State private var name = ""
    @State private var readOnly = true
    @State private var isSaving = false
    @State private var created: CreatedBotToken?
    @State private var copied = false
    @State private var errorText: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let created {
                        tokenCard(created)
                    } else {
                        form
                    }
                }
                .padding(.horizontal, TripToolsLayout.gutter)
                .padding(.vertical, 12)
            }
            .background(WandererTheme.platinum.ignoresSafeArea())
            .navigationTitle(created == nil ? "New bot token" : "Your token")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: created == nil ? .cancellationAction : .confirmationAction) {
                    Button(created == nil ? "Cancel" : "Done") { dismiss() }
                }
            }
            // Once shown, the token can't be shown again; don't lose it to a swipe.
            .interactiveDismissDisabled(created != nil && !copied)
            .alert("Something went wrong", isPresented: Binding(
                get: { errorText != nil },
                set: { if !$0 { errorText = nil } }
            )) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(errorText ?? "")
            }
        }
        .tint(WandererTheme.controlTint)
    }

    private var form: some View {
        VStack(alignment: .leading, spacing: 14) {
            TripToolFormCard {
                TripToolField(label: "Name", icon: "textformat", placeholder: "Trip bot", text: $name)
                Divider().overlay(WandererTheme.line)
                Toggle(isOn: $readOnly) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Read only")
                            .font(.ligga(.subheadline, weight: .semibold))
                            .foregroundStyle(WandererTheme.ink)
                        Text(readOnly
                             ? "It can read your trips but not change anything."
                             : "It can add and change trips, bookings, expenses and files.")
                            .font(.ligga(.caption))
                            .foregroundStyle(WandererTheme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .tint(WandererTheme.coral)
            }
            TripToolPrimaryButton(
                title: isSaving ? "Creating…" : "Create token",
                icon: "key",
                isEnabled: !name.tripToolsTrimmed.isEmpty && !isSaving
            ) { create() }
        }
    }

    private func tokenCard(_ created: CreatedBotToken) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("This is the only time Wanderer shows this token. Copy it now and keep it somewhere safe.", systemImage: "exclamationmark.triangle.fill")
                .font(.ligga(.subheadline, weight: .semibold))
                .foregroundStyle(WandererTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
                .padding(12)
                .background(WandererTheme.routeSoft, in: RoundedRectangle(cornerRadius: WandererTheme.controlRadius, style: .continuous))

            TripToolFormCard {
                Text(created.name)
                    .font(.ligga(.headline, weight: .semibold))
                    .foregroundStyle(WandererTheme.ink)
                Text(created.token)
                    .font(.system(.footnote, design: .monospaced))
                    .foregroundStyle(WandererTheme.ink)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel("Token")
                TripToolPrimaryButton(title: copied ? "Copied" : "Copy token", icon: copied ? "checkmark" : "doc.on.doc") {
                    UIPasteboard.general.setItems(
                        [[UIPasteboard.typeAutomatic: created.token]],
                        options: [.expirationDate: Date().addingTimeInterval(600)]
                    )
                    LiggaHaptics.success()
                    copied = true
                }
                .accessibilityIdentifier("bot-token-copy")
            }
            Text("Send it as Authorization: Bearer <token>. Revoke it from this screen at any time. The copy clears from the clipboard in 10 minutes.")
                .font(.ligga(.caption))
                .foregroundStyle(WandererTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func create() {
        let trimmed = name.tripToolsTrimmed
        guard !trimmed.isEmpty, !isSaving else { return }
        isSaving = true
        Task {
            defer { isSaving = false }
            do {
                created = try await store.createBot(name: trimmed, readOnly: readOnly)
            } catch {
                errorText = error.localizedDescription
            }
        }
    }
}
