import QuickLook
import SwiftUI

// MARK: - Viewing a file

enum FilePreviewLoader {
    private static var previewsFolder: URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("previews", isDirectory: true)
    }

    /// Quick Look needs a file on disk. Device files already are; account
    /// files are fetched from their short-lived link into
    /// `previews/<attachment id>/<name>`, so two files with the same name
    /// never overwrite each other. Runs off the main actor.
    static func localURL(for url: URL, attachmentID: UUID, name: String) async throws -> URL {
        if url.isFileURL { return url }
        let (data, response) = try await URLSession.shared.data(from: url)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw APIError(status: http.statusCode, code: "download_failed", message: "That file couldn't be opened right now.")
        }
        let folder = previewsFolder.appendingPathComponent(attachmentID.uuidString.lowercased(), isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let target = folder.appendingPathComponent(LocalTripStore.safeFileName(name))
        try data.write(to: target, options: .atomic)
        return target
    }

    /// Deletes a temporary preview copy. Device files are left alone.
    static func discard(_ url: URL?) {
        guard let url, url.isFileURL else { return }
        let folder = url.deletingLastPathComponent()
        guard folder.deletingLastPathComponent().standardizedFileURL == previewsFolder.standardizedFileURL else { return }
        try? FileManager.default.removeItem(at: folder)
    }
}

extension View {
    /// Quick Look for a trip file, removing the temporary copy once the
    /// preview closes or the screen goes away.
    func attachmentPreview(_ url: Binding<URL?>) -> some View {
        quickLookPreview(url)
            .onChange(of: url.wrappedValue) { old, _ in
                FilePreviewLoader.discard(old)
            }
            .onDisappear {
                FilePreviewLoader.discard(url.wrappedValue)
            }
    }
}

/// The one "Kind" menu for a trip file.
struct AttachmentKindMenu: View {
    let current: AttachmentKind
    var choices: [AttachmentKind] = AttachmentKind.allCases
    let choose: (AttachmentKind) -> Void

    var body: some View {
        Menu {
            ForEach(choices) { kind in
                Button {
                    choose(kind)
                } label: {
                    if kind == current {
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
}

/// A small square preview of one trip file, loaded lazily.
struct AttachmentThumbnail: View {
    @ObservedObject var files: AttachmentsStore
    let file: AttachmentRecord
    var side: CGFloat = 44

    var body: some View {
        FileThumbnail(
            url: files.signedURLs[file.id],
            glyph: file.isImage ? "photo" : file.kind.icon,
            isImage: file.isImage,
            glyphSize: side * 0.4,
            cacheKey: file.id
        )
        .frame(width: side, height: side)
        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        .task(id: file.id) {
            // Only photos draw a remote preview; other files keep the glyph.
            // Guest files are on the phone, where Quick Look can draw any file.
            if file.isImage || LocalTrips.isActive, FileThumbnailCache.image(for: file.id.uuidString) == nil {
                _ = await files.url(for: file)
            }
        }
    }
}

// MARK: - Files for one expense or booking

/// Receipts for an expense, or files for a booking: add from the camera,
/// Photos or Files, tap to view, swipe to remove.
struct LinkedFilesSheet: View {
    enum Target {
        case expense(ExpenseRecord)
        case reservation(ReservationRecord)
    }

    @ObservedObject var files: AttachmentsStore
    let target: Target

    @Environment(\.dismiss) private var dismiss
    @State private var source: FilePickSource?
    @State private var openingID: UUID?
    @State private var previewURL: URL?
    @State private var pendingDelete: AttachmentRecord?
    @State private var errorText: String?
    @State private var openTask: Task<Void, Never>?

    private var linked: [AttachmentRecord] {
        switch target {
        case .expense(let expense): return files.files(forExpense: expense.id)
        case .reservation(let reservation): return files.files(forReservation: reservation.id)
        }
    }

    private func unlinkBody(_ file: AttachmentRecord) -> [String: JSONValue]? {
        let ids = file.linkedExpenseIds
        guard ids.count + (file.reservationId == nil ? 0 : 1) + (file.placeId == nil ? 0 : 1) > 1 else { return nil }
        switch target {
        case .expense(let expense): return AttachmentRecord.expenseLinks(ids.filter { $0 != expense.id })
        case .reservation: return ["reservation_id": .null]
        }
    }

    private var title: String {
        switch target {
        case .expense: return "Receipts"
        case .reservation: return "Booking files"
        }
    }

    private var subject: String {
        switch target {
        case .expense(let expense): return expense.title
        case .reservation(let reservation): return reservation.title
        }
    }

    /// What a new file is filed as.
    private var newKind: AttachmentKind {
        switch target {
        case .expense: return .receipt
        case .reservation(let reservation): return reservation.type == .flight ? .ticket : .confirmation
        }
    }

    private var kindChoices: [AttachmentKind] {
        switch target {
        case .expense: return [.receipt, .document]
        case .reservation: return AttachmentKind.allCases.filter { $0 != .receipt }
        }
    }

    var body: some View {
        NavigationStack {
            List {
                Text(subject)
                    .font(.ligga(.subheadline))
                    .foregroundStyle(WandererTheme.muted)
                    .tripToolListRow()

                if linked.isEmpty {
                    TripToolEmptyState(
                        icon: newKind.icon,
                        title: newKind == .receipt ? "No receipts yet" : "No files yet",
                        message: newKind == .receipt
                            ? "Snap the receipt or pick it from Photos or Files. Everyone on the trip can see it."
                            : "Keep the confirmation, ticket or boarding pass with this booking."
                    )
                    .tripToolListRow()
                } else {
                    ForEach(linked) { file in
                        row(file)
                            .tripToolListRow()
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                Button(role: .destructive) {
                                    pendingDelete = file
                                } label: {
                                    Label("Remove", systemImage: "trash")
                                }
                                .tint(WandererTheme.coralDeep)
                            }
                    }
                }
            }
            .tripToolList()
            .safeAreaInset(edge: .bottom, spacing: 0) {
                TripToolBottomBar {
                    Menu {
                        FileSourceMenuItems { source = $0 }
                    } label: {
                        Label(newKind == .receipt ? "Add receipt" : "Add file", systemImage: "plus")
                            .font(.ligga(.headline, weight: .semibold))
                            .foregroundStyle(WandererTheme.onPrimary)
                            .frame(maxWidth: .infinity, minHeight: WandererTheme.buttonHeight)
                            .background(WandererTheme.primaryFill, in: RoundedRectangle(cornerRadius: WandererTheme.controlRadius, style: .continuous))
                    }
                    .disabled(files.isUploading)
                    .accessibilityIdentifier("linked-files-add")
                }
            }
            .overlay {
                if files.isUploading {
                    ProgressView("Uploading…")
                        .padding(20)
                        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(WandererTheme.platinum, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .fileSources($source) { file in
                upload(file)
            } onError: { message in
                errorText = message
            }
            .attachmentPreview($previewURL)
            .confirmationDialog(
                "Remove this file?",
                isPresented: Binding(
                    get: { pendingDelete != nil },
                    set: { if !$0 { pendingDelete = nil } }
                ),
                titleVisibility: .visible,
                presenting: pendingDelete
            ) { file in
                if let body = unlinkBody(file) {
                    Button("Unlink") {
                        run("Couldn't unlink that file") { try await files.update(file, body: body) }
                    }
                } else {
                    Button("Remove", role: .destructive) {
                        run("Couldn't remove that file") { try await files.delete(file) }
                    }
                }
                Button("Cancel", role: .cancel) {}
            } message: { file in
                if unlinkBody(file) != nil {
                    Text("\(file.name) will stay on the trip and only be unlinked from \(subject).")
                } else {
                    Text("\(file.name) will be removed for everyone on this trip.")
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
            .task { await files.refresh() }
            .onDisappear { openTask?.cancel() }
        }
        .tint(WandererTheme.controlTint)
    }

    private func row(_ file: AttachmentRecord) -> some View {
        Button {
            open(file)
        } label: {
            HStack(spacing: 12) {
                AttachmentThumbnail(files: files, file: file, side: 56)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(file.name)
                        .font(.ligga(.subheadline, weight: .semibold))
                        .foregroundStyle(WandererTheme.ink)
                        .lineLimit(2)
                        .truncationMode(.middle)
                        .multilineTextAlignment(.leading)
                    Text([file.kind.title, file.sizeLabel].filter { !$0.isEmpty }.joined(separator: " · "))
                        .font(.ligga(.caption))
                        .monospacedDigit()
                        .foregroundStyle(WandererTheme.muted)
                }
                Spacer(minLength: 6)
                if openingID == file.id {
                    ProgressView()
                } else {
                    Image(systemName: "chevron.right")
                        .font(.ligga(.caption, weight: .bold))
                        .foregroundStyle(WandererTheme.muted)
                        .accessibilityHidden(true)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, minHeight: WandererTheme.minimumTarget, alignment: .leading)
            .liggaCard()
            .contentShape(RoundedRectangle(cornerRadius: WandererTheme.cardRadius, style: .continuous))
        }
        .buttonStyle(.liggaPressable)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(file.name), \(file.kind.title)")
        .accessibilityHint("Opens the file")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction(named: "Remove") { pendingDelete = file }
        .contextMenu {
            AttachmentKindMenu(current: file.kind, choices: kindChoices) { kind in
                run("Couldn't change that file") {
                    try await files.update(file, body: ["kind": .string(kind.rawValue)])
                }
            }
            Button(role: .destructive) {
                pendingDelete = file
            } label: {
                Label("Remove", systemImage: "trash")
            }
        }
    }

    private func upload(_ picked: PickedFile) {
        guard !files.isUploading else { return }
        let reservationID: UUID?
        let expenseID: UUID?
        switch target {
        case .expense(let expense): (reservationID, expenseID) = (nil, expense.id)
        case .reservation(let reservation): (reservationID, expenseID) = (reservation.id, nil)
        }
        let kind = newKind
        Task {
            do {
                try await files.upload(
                    data: picked.data,
                    fileName: picked.fileName,
                    mimeType: picked.mimeType,
                    reservationID: reservationID,
                    expenseID: expenseID,
                    kind: kind
                )
                LiggaHaptics.success()
            } catch {
                errorText = "Couldn't upload that file: \(error.localizedDescription)"
            }
        }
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

    private func open(_ file: AttachmentRecord) {
        guard openingID == nil else { return }
        LiggaHaptics.tap()
        openingID = file.id
        openTask = Task {
            defer { openingID = nil }
            do {
                let local = try await files.previewCopy(of: file)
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
}
