import PhotosUI
import QuickLook
import QuickLookThumbnailing
import SwiftUI
import UniformTypeIdentifiers

struct TripAttachmentsView: View {
    let trip: Trip
    /// The open trip: its bookings and expenses are what files link to, and
    /// it re-reads its own file list when this sheet closes.
    @ObservedObject var detailStore: TripDetailStore

    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @StateObject private var store = AttachmentsStore()
    @State private var showImporter = false
    @State private var errorText: String?
    @State private var didLoad = false
    @State private var pendingDelete: AttachmentRecord?
    @State private var photoItem: PhotosPickerItem?
    @State private var showPhotos = false
    @State private var previewURL: URL?
    @State private var kindFilter: AttachmentKind?
    @AppStorage("wanderer.isGuest") private var isGuest = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    /// Two or more tiles a row normally; one full-width tile at large sizes
    /// so file names have room to read.
    private var columns: [GridItem] {
        dynamicTypeSize.isAccessibilitySize
            ? [GridItem(.flexible())]
            : [GridItem(.adaptive(minimum: 150), spacing: 12)]
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if !didLoad {
                        ProgressView()
                            .frame(maxWidth: .infinity, minHeight: 160)
                    } else if store.attachments.isEmpty {
                        TripToolEmptyState(
                            icon: "doc.on.doc",
                            title: "No files yet",
                            message: "Keep booking PDFs, tickets and confirmation screenshots with the trip.",
                            actionTitle: "Add a file"
                        ) {
                            showImporter = true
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

                    if didLoad {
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
            .quickLookPreview($previewURL)
            .photosPicker(isPresented: $showPhotos, selection: $photoItem, matching: .images)
            .onChange(of: photoItem) { _, item in
                guard let item else { return }
                Task { await uploadPhoto(item) }
            }
            .navigationTitle("Files")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        Button {
                            showPhotos = true
                        } label: {
                            Label("From Photos", systemImage: "photo.on.rectangle")
                        }
                        Button {
                            showImporter = true
                        } label: {
                            Label("From Files", systemImage: "folder")
                        }
                    } label: {
                        Image(systemName: "plus")
                            .fontWeight(.semibold)
                    }
                    .accessibilityLabel("Add file")
                    .accessibilityIdentifier("attachments-add")
                    .disabled(store.isUploading)
                }
            }
            .fileImporter(
                isPresented: $showImporter,
                allowedContentTypes: [.pdf, .image, .plainText, .data],
                allowsMultipleSelection: false
            ) { result in
                switch result {
                case .success(let urls):
                    if let url = urls.first {
                        Task { await upload(url) }
                    }
                case .failure(let error):
                    errorText = error.localizedDescription
                }
            }
            .task {
                await store.load(tripID: trip.id)
                didLoad = true
            }
            .onDisappear {
                Task { await detailStore.refreshAttachments() }
            }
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
                    Task { await store.delete(attachment) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { attachment in
                Text("\(attachment.name) will be removed for everyone on this trip.")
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
            open(attachment, url: url)
        } label: {
            VStack(alignment: .leading, spacing: 0) {
                FileThumbnail(url: url, glyph: glyph(for: attachment), isImage: attachment.icon == "photo")
                    .frame(height: dynamicTypeSize.isAccessibilitySize ? 160 : 118)
                    .frame(maxWidth: .infinity)
                    .clipped()
                    .overlay(alignment: .bottomLeading) {
                        Text(kindLabel(for: attachment))
                            .font(.ligga(.caption2, weight: .heavy))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(Color(hex: 0x10283A).opacity(0.85), in: Capsule())
                            .padding(8)
                            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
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
        .disabled(url == nil)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityLabel(for: attachment))
        .accessibilityHint(url == nil ? "Not available right now" : "Opens the file")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction(named: "Delete") { pendingDelete = attachment }
        .contextMenu {
            if let url {
                Button {
                    open(attachment, url: url)
                } label: {
                    Label("Open", systemImage: "eye")
                }
                ShareLink(item: url) {
                    Label("Share", systemImage: "square.and.arrow.up")
                }
            }
            if supportsLinks {
                kindMenu(for: attachment)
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
    private var supportsLinks: Bool {
        detailStore.supportsLinkedFiles || store.attachments.contains { $0.kindRaw != nil }
    }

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

    /// What the file belongs to: a booking or an expense.
    private func linkedLabel(for attachment: AttachmentRecord) -> (text: String, icon: String)? {
        if let id = attachment.reservationId {
            let reservation = detailStore.reservations.first { $0.id == id }
            return (reservation?.title ?? "A booking", reservation?.type.icon ?? "ticket")
        }
        if let id = attachment.expenseId {
            let expense = detailStore.expenses.first { $0.id == id }
            return (expense?.title ?? "An expense", "creditcard")
        }
        return nil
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

    private func kindMenu(for attachment: AttachmentRecord) -> some View {
        Menu {
            ForEach(AttachmentKind.allCases) { kind in
                Button {
                    Task { await store.update(attachment, body: ["kind": .string(kind.rawValue)]) }
                } label: {
                    if kind == attachment.kind {
                        Label(kind.title, systemImage: "checkmark")
                    } else {
                        Text(kind.title)
                    }
                }
            }
        } label: {
            Label("Kind", systemImage: "tag")
        }
    }

    /// Link to one booking or expense, or to nothing. One link at a time.
    private func linkMenu(for attachment: AttachmentRecord) -> some View {
        let unlinked = attachment.reservationId == nil && attachment.expenseId == nil
        return Menu {
            Button {
                relink(attachment, reservation: nil, expense: nil)
            } label: {
                if unlinked {
                    Label("Not linked", systemImage: "checkmark")
                } else {
                    Text("Not linked")
                }
            }
            if !detailStore.reservations.isEmpty {
                Section("Bookings") {
                    ForEach(detailStore.reservations) { reservation in
                        Button {
                            relink(attachment, reservation: reservation.id, expense: nil)
                        } label: {
                            Label(reservation.title, systemImage: attachment.reservationId == reservation.id ? "checkmark" : reservation.type.icon)
                        }
                    }
                }
            }
            if !detailStore.expenses.isEmpty {
                Section("Expenses") {
                    ForEach(detailStore.expenses) { expense in
                        Button {
                            relink(attachment, reservation: nil, expense: expense.id)
                        } label: {
                            Label(expense.title, systemImage: attachment.expenseId == expense.id ? "checkmark" : expense.category.icon)
                        }
                    }
                }
            }
        } label: {
            Label("Link to", systemImage: "link")
        }
    }

    private func relink(_ attachment: AttachmentRecord, reservation: UUID?, expense: UUID?) {
        var body: [String: JSONValue] = [
            "reservation_id": .optional(reservation.map { $0.uuidString.lowercased() }),
            "expense_id": .optional(expense.map { $0.uuidString.lowercased() })
        ]
        // A file moved onto an expense is a receipt unless it was filed as
        // something more specific.
        if expense != nil, attachment.kind == .document { body["kind"] = .string(AttachmentKind.receipt.rawValue) }
        Task { await store.update(attachment, body: body) }
    }

    /// Device files open in Quick Look in place; account files open their
    /// short-lived signed link.
    private func open(_ attachment: AttachmentRecord, url: URL?) {
        guard let url else { return }
        LiggaHaptics.tap()
        if url.isFileURL {
            previewURL = url
        } else {
            openURL(url)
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

    private func uploadPhoto(_ item: PhotosPickerItem) async {
        defer { photoItem = nil }
        guard let data = try? await item.loadTransferable(type: Data.self) else {
            errorText = "That photo couldn't be read. Try another one."
            return
        }
        let type = item.supportedContentTypes.first ?? .jpeg
        let ext = type.preferredFilenameExtension ?? "jpg"
        let stamp = Date().formatted(.dateTime.year().month().day().hour().minute())
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: ":", with: ".")
        await store.upload(
            tripID: trip.id,
            data: data,
            fileName: "Photo \(stamp).\(ext)",
            mimeType: type.preferredMIMEType ?? "image/jpeg"
        )
    }

    private func upload(_ url: URL) async {
        let access = url.startAccessingSecurityScopedResource()
        defer {
            if access { url.stopAccessingSecurityScopedResource() }
        }

        do {
            let data = try Data(contentsOf: url)
            let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
            await store.upload(
                tripID: trip.id,
                data: data,
                fileName: url.lastPathComponent,
                mimeType: mime
            )
        } catch {
            errorText = "Couldn't read that file: \(error.localizedDescription)"
        }
    }
}

#Preview {
    TripAttachmentsView(trip: Trip.samples[0], detailStore: TripDetailStore(trip: Trip.samples[0]))
}

/// Thumbnail for a file tile: Quick Look for files on the device, the image
/// itself for remote photos, and a large glyph otherwise.
struct FileThumbnail: View {
    let url: URL?
    let glyph: String
    let isImage: Bool
    var glyphSize: CGFloat = 34

    @State private var image: UIImage?
    @Environment(\.displayScale) private var displayScale

    var body: some View {
        ZStack {
            WandererTheme.fillMuted
            if let image {
                // Documents read from the top, so crop from there.
                GeometryReader { proxy in
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                        .frame(width: proxy.size.width, height: proxy.size.height, alignment: .top)
                        .clipped()
                }
            } else if let url, !url.isFileURL, isImage {
                AsyncImage(url: url) { phase in
                    if let loaded = phase.image {
                        loaded.resizable().scaledToFill()
                    } else {
                        placeholder
                    }
                }
            } else {
                placeholder
            }
        }
        .accessibilityHidden(true)
        .task(id: url) {
            guard let url, url.isFileURL else { return }
            let request = QLThumbnailGenerator.Request(
                fileAt: url,
                size: CGSize(width: 360, height: 360),
                scale: displayScale,
                representationTypes: .thumbnail
            )
            image = try? await QLThumbnailGenerator.shared.generateBestRepresentation(for: request).uiImage
        }
    }

    private var placeholder: some View {
        Image(systemName: glyph)
            .font(.system(size: glyphSize, weight: .semibold))
            .foregroundStyle(WandererTheme.muted)
    }
}
