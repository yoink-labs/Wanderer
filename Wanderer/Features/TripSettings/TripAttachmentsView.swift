import SwiftUI

struct TripAttachmentsView: View {
    let trip: Trip
    /// The open trip: its bookings and expenses are what files link to.
    @ObservedObject var detailStore: TripDetailStore
    /// The trip's files, owned by `detailStore`.
    @ObservedObject private var store: AttachmentsStore

    @Environment(\.dismiss) private var dismiss
    @State private var source: FilePickSource?
    @State private var errorText: String?
    @State private var pendingDelete: AttachmentRecord?
    @State private var previewURL: URL?
    @State private var openingID: UUID?
    @State private var openTask: Task<Void, Never>?
    @State private var kindFilter: AttachmentKind?
    /// A freshly signed link for the share sheet.
    @State private var shareURL: URL?
    @AppStorage("wanderer.isGuest") private var isGuest = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    /// Two or more tiles a row normally; one full-width tile at large sizes
    /// so file names have room to read.
    private var columns: [GridItem] {
        dynamicTypeSize.isAccessibilitySize
            ? [GridItem(.flexible())]
            : [GridItem(.adaptive(minimum: 150), spacing: 12)]
    }

    init(trip: Trip, detailStore: TripDetailStore) {
        self.trip = trip
        self.detailStore = detailStore
        _store = ObservedObject(wrappedValue: detailStore.attachments)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if !store.didLoad {
                        ProgressView()
                            .frame(maxWidth: .infinity, minHeight: 160)
                    } else if store.attachments.isEmpty {
                        TripToolEmptyState(
                            icon: "doc.on.doc",
                            title: "No files yet",
                            message: "Keep booking PDFs, tickets and confirmation screenshots with the trip.",
                            actionTitle: "Add a file"
                        ) {
                            source = .files
                        }
                    } else {
                        if showsKindFilter {
                            kindFilterRow
                        }
                        LazyVGrid(columns: columns, spacing: 12) {
                            ForEach(filteredAttachments) { attachment in
                                tile(attachment)
                            }
                        }
                    }

                    if store.didLoad {
                        Label(
                            isGuest ? "Saved on this phone. Sign in to share files with your trip." : "Private to trip members",
                            systemImage: isGuest ? "iphone" : "lock"
                        )
                        .font(.ligga(.footnote))
                        .foregroundStyle(WandererTheme.muted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(.horizontal, TripToolsLayout.gutter)
                .padding(.vertical, 12)
            }
            .background(WandererTheme.platinum.ignoresSafeArea())
            .attachmentPreview($previewURL)
            .fileSources($source) { file in
                upload(file)
            } onError: { message in
                errorText = message
            }
            .navigationTitle("Files")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        FileSourceMenuItems { source = $0 }
                    } label: {
                        Image(systemName: "plus")
                            .fontWeight(.semibold)
                    }
                    .accessibilityLabel("Add file")
                    .accessibilityIdentifier("attachments-add")
                    .disabled(store.isUploading)
                }
            }
            .task {
                // Fresh on open; uploads and edits update the list in place.
                await detailStore.refreshAttachments(reportingErrors: true)
            }
            .onDisappear { openTask?.cancel() }
            .onChange(of: store.attachments.map(\.kind)) { _, kinds in
                if let kindFilter, !kinds.contains(kindFilter) { self.kindFilter = nil }
            }
            .overlay {
                if store.isUploading {
                    ProgressView("Uploading…")
                        .padding(20)
                        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
            }
            .onChange(of: store.errorMessage) { _, message in
                if let message {
                    errorText = message
                    store.errorMessage = nil
                }
            }
            .confirmationDialog(
                "Delete this file?",
                isPresented: Binding(
                    get: { pendingDelete != nil },
                    set: { if !$0 { pendingDelete = nil } }
                ),
                titleVisibility: .visible,
                presenting: pendingDelete
            ) { attachment in
                Button("Delete", role: .destructive) {
                    run("Couldn't remove that attachment") { try await store.delete(attachment) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { attachment in
                Text("\(attachment.name) will be removed for everyone on this trip.")
            }
            .sheet(isPresented: Binding(
                get: { shareURL != nil },
                set: { if !$0 { shareURL = nil } }
            )) {
                if let shareURL {
                    ActivityShareSheet(items: [shareURL])
                        .presentationDetents([.medium, .large])
                }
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
        .tint(WandererTheme.controlTint)
    }

    // MARK: - Tiles

    private func tile(_ attachment: AttachmentRecord) -> some View {
        let url = store.signedURLs[attachment.id]
        return Button {
            open(attachment)
        } label: {
            VStack(alignment: .leading, spacing: 0) {
                FileThumbnail(url: url, glyph: glyph(for: attachment), isImage: attachment.isImage, cacheKey: attachment.id)
                    .frame(height: dynamicTypeSize.isAccessibilitySize ? 160 : 118)
                    .frame(maxWidth: .infinity)
                    .clipped()
                    .overlay(alignment: .bottomLeading) {
                        Text(kindLabel(for: attachment))
                            .font(.ligga(.caption2, weight: .heavy))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(WandererTheme.charcoal.opacity(0.85), in: Capsule())
                            .padding(8)
                            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
                    }
                    .overlay {
                        if openingID == attachment.id {
                            ProgressView()
                        }
                    }
                    .task(id: attachment.id) {
                        // Only photos draw a remote preview; guest files are on
                        // the phone, where Quick Look can draw any file.
                        if attachment.isImage || LocalTrips.isActive { _ = await store.url(for: attachment) }
                    }

                VStack(alignment: .leading, spacing: 2) {
                    Text(attachment.name)
                        .font(.ligga(.subheadline, weight: .semibold))
                        .foregroundStyle(WandererTheme.ink)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 4 : 2, reservesSpace: !dynamicTypeSize.isAccessibilitySize)
                        .truncationMode(.middle)
                        .multilineTextAlignment(.leading)
                    if supportsLinks, let linked = linkedLabel(for: attachment) {
                        Label(linked.text, systemImage: linked.icon)
                            .font(.ligga(.caption, weight: .medium))
                            .foregroundStyle(WandererTheme.ink)
                            .lineLimit(2)
                    }
                    Text(supportsLinks
                         ? [attachment.kind.title, attachment.sizeLabel].filter { !$0.isEmpty }.joined(separator: " · ")
                         : attachment.sizeLabel)
                        .font(.ligga(.caption))
                        .monospacedDigit()
                        .foregroundStyle(WandererTheme.muted)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .liggaCard()
            .clipShape(RoundedRectangle(cornerRadius: WandererTheme.cardRadius, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: WandererTheme.cardRadius, style: .continuous))
        }
        .buttonStyle(.liggaPressable)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabel(for: attachment))
        .accessibilityHint("Opens the file")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction(named: "Delete") { pendingDelete = attachment }
        .contextMenu {
            Button {
                open(attachment)
            } label: {
                Label("Open", systemImage: "eye")
            }
            Button {
                share(attachment)
            } label: {
                Label("Share", systemImage: "square.and.arrow.up")
            }
            if supportsLinks {
                AttachmentKindMenu(current: attachment.kind) { kind in
                    run("Couldn't change that file") {
                        try await store.update(attachment, body: ["kind": .string(kind.rawValue)])
                    }
                }
                linkMenu(for: attachment)
            }
            Button(role: .destructive) {
                pendingDelete = attachment
            } label: {
                Label("Delete", systemImage: "trash")
            }
        }
    }

    // MARK: - Kinds and links

    /// Older servers return no `kind`; then the file is just a file.
    private var supportsLinks: Bool { detailStore.capabilities.linkedFiles }

    private var presentKinds: [AttachmentKind] {
        let kinds = Set(store.attachments.map(\.kind))
        return AttachmentKind.allCases.filter { kinds.contains($0) }
    }

    private var showsKindFilter: Bool {
        supportsLinks && presentKinds.count > 1
    }

    private var filteredAttachments: [AttachmentRecord] {
        guard let kindFilter, showsKindFilter else { return store.attachments }
        return store.attachments.filter { $0.kind == kindFilter }
    }

    private var kindFilterRow: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                TripToolFilterChip(title: "All", isSelected: kindFilter == nil) {
                    kindFilter = nil
                }
                ForEach(presentKinds) { kind in
                    TripToolFilterChip(
                        title: "\(kind.title) · \(store.attachments.filter { $0.kind == kind }.count)",
                        icon: kind.icon,
                        isSelected: kindFilter == kind
                    ) {
                        kindFilter = kindFilter == kind ? nil : kind
                    }
                }
            }
        }
        .sensoryFeedback(.selection, trigger: kindFilter)
    }

    /// What the file belongs to: a booking, expenses and/or a place.
    private func linkedLabel(for attachment: AttachmentRecord) -> (text: String, icon: String)? {
        var links: [(text: String, icon: String)] = []
        if let id = attachment.reservationId {
            let reservation = detailStore.reservations.first { $0.id == id }
            links.append((reservation?.title ?? "A booking", reservation?.type.icon ?? "ticket"))
        }
        for id in attachment.linkedExpenseIds {
            let expense = detailStore.expenses.first { $0.id == id }
            links.append((expense?.title ?? "An expense", "creditcard"))
        }
        if let id = attachment.placeId {
            let place = detailStore.places.first { $0.id == id }
            links.append((place?.name ?? "A place", "mappin.and.ellipse"))
        }
        guard let first = links.first else { return nil }
        return (links.map(\.text).joined(separator: " · "), first.icon)
    }

    private func accessibilityLabel(for attachment: AttachmentRecord) -> String {
        var parts = [attachment.name]
        if supportsLinks {
            parts.append(attachment.kind.title)
            if let linked = linkedLabel(for: attachment) { parts.append("linked to \(linked.text)") }
        }
        let meta = metaLine(for: attachment)
        if !meta.isEmpty { parts.append(meta) }
        return parts.joined(separator: ", ")
    }

    /// Link to a booking and/or expenses. Each choice sends only the field
    /// it changes, so a link made elsewhere (the CLI, the web) survives.
    private func linkMenu(for attachment: AttachmentRecord) -> some View {
        let reservation = attachment.reservationId.flatMap { id in detailStore.reservations.first { $0.id == id } }
        let expenseIds = attachment.linkedExpenseIds
        let place = attachment.placeId.flatMap { id in detailStore.places.first { $0.id == id } }
        return Menu {
            if attachment.reservationId != nil || !expenseIds.isEmpty || attachment.placeId != nil {
                Section {
                    if attachment.reservationId != nil {
                        Button {
                            relink(attachment, ["reservation_id": .null])
                        } label: {
                            Label("Unlink from \(reservation?.title ?? "booking")", systemImage: "link.badge.minus")
                        }
                    }
                    ForEach(expenseIds, id: \.self) { id in
                        let expense = detailStore.expenses.first { $0.id == id }
                        Button {
                            relink(attachment, AttachmentRecord.expenseLinks(expenseIds.filter { $0 != id }))
                        } label: {
                            Label("Unlink from \(expense?.title ?? "expense")", systemImage: "link.badge.minus")
                        }
                    }
                    if attachment.placeId != nil {
                        Button {
                            relink(attachment, ["place_id": .null])
                        } label: {
                            Label("Unlink from \(place?.name ?? "place")", systemImage: "link.badge.minus")
                        }
                    }
                }
            }
            if !detailStore.reservations.isEmpty {
                Section("Bookings") {
                    ForEach(detailStore.reservations) { reservation in
                        Button {
                            relink(attachment, ["reservation_id": .string(reservation.id.uuidString.lowercased())])
                        } label: {
                            Label(reservation.title, systemImage: attachment.reservationId == reservation.id ? "checkmark" : reservation.type.icon)
                        }
                        .disabled(attachment.reservationId == reservation.id)
                    }
                }
            }
            if !detailStore.expenses.isEmpty {
                Section("Expenses") {
                    ForEach(detailStore.expenses) { expense in
                        Button {
                            var body = AttachmentRecord.expenseLinks(expenseIds + [expense.id])
                            // A file moved onto an expense is a receipt unless
                            // it was filed as something more specific.
                            if attachment.kind == .document { body["kind"] = .string(AttachmentKind.receipt.rawValue) }
                            relink(attachment, body)
                        } label: {
                            Label(expense.title, systemImage: expenseIds.contains(expense.id) ? "checkmark" : expense.category.icon)
                        }
                        .disabled(expenseIds.contains(expense.id))
                    }
                }
            }
        } label: {
            Label("Link to", systemImage: "link")
        }
    }

    private func relink(_ attachment: AttachmentRecord, _ body: [String: JSONValue]) {
        run("Couldn't change that file") { try await store.update(attachment, body: body) }
    }

    private func run(_ failure: String, _ work: @escaping () async throws -> Void) {
        Task {
            do {
                try await work()
            } catch {
                errorText = "\(failure): \(error.localizedDescription)"
            }
        }
    }

    /// Signs a link when Share is tapped: one fetched for a thumbnail may
    /// have expired while the screen stayed open.
    private func share(_ attachment: AttachmentRecord) {
        Task {
            if let url = await store.url(for: attachment) {
                shareURL = url
            } else {
                errorText = "That file couldn't be shared right now."
            }
        }
    }

    /// Opens in Quick Look, the same way as receipts and booking files.
    private func open(_ attachment: AttachmentRecord) {
        guard openingID == nil else { return }
        LiggaHaptics.tap()
        openingID = attachment.id
        openTask = Task {
            defer { openingID = nil }
            do {
                let local = try await store.previewCopy(of: attachment)
                guard !Task.isCancelled else {
                    FilePreviewLoader.discard(local)
                    return
                }
                previewURL = local
            } catch {
                if !Task.isCancelled { errorText = "That file couldn't be opened right now." }
            }
        }
    }

    private func kindLabel(for attachment: AttachmentRecord) -> String {
        let ext = (attachment.name as NSString).pathExtension.uppercased()
        if !ext.isEmpty, ext.count <= 4 { return ext }
        return attachment.icon == "photo" ? "Photo" : "File"
    }

    private func glyph(for attachment: AttachmentRecord) -> String {
        switch attachment.icon {
        case "paperclip": return "doc.text"
        default: return attachment.icon
        }
    }

    private func metaLine(for attachment: AttachmentRecord) -> String {
        let ext = (attachment.name as NSString).pathExtension.uppercased()
        return [ext.isEmpty ? nil : ext, attachment.sizeLabel.isEmpty ? nil : attachment.sizeLabel]
            .compactMap { $0 }
            .joined(separator: " · ")
    }

    private func upload(_ picked: PickedFile) {
        guard !store.isUploading else { return }
        run("Couldn't upload that file") {
            try await store.upload(data: picked.data, fileName: picked.fileName, mimeType: picked.mimeType)
        }
    }
}

#Preview {
    TripAttachmentsView(trip: Trip.samples[0], detailStore: TripDetailStore(trip: Trip.samples[0]))
}
