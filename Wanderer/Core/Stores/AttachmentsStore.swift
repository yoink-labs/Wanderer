import Foundation

/// The one owner of a trip's files. `TripDetailStore` holds it; the Files
/// screen, receipts and booking files all read and change files through it.
@MainActor
final class AttachmentsStore: ObservableObject {
    let tripID: UUID

    @Published private(set) var attachments: [AttachmentRecord] = []
    @Published private(set) var didLoad = false
    /// Uploads in flight. A count, so one finishing does not clear another's spinner.
    @Published private(set) var uploadsInFlight = 0
    var isUploading: Bool { uploadsInFlight > 0 }
    /// Short-lived links already fetched, for Share and thumbnails.
    @Published private(set) var signedURLs: [UUID: URL] = [:]
    @Published var errorMessage: String?

    /// Set only by tests, to run against an isolated local server.
    private let apiOverride: WandererAPI?
    private var urlFetchedAt: [UUID: Date] = [:]
    /// Bumped whenever a change lands in `attachments`, so a refresh that
    /// started before it does not put the older list back.
    private var mutations = 0
    /// Signed links last a few minutes on the server; reuse them for less.
    private static let urlLifetime: TimeInterval = 240

    init(tripID: UUID, api: WandererAPI? = nil) {
        self.tripID = tripID
        self.apiOverride = api
    }

    /// Guest trips keep files on the device; signed in, files go to R2.
    private var api: WandererAPI? {
        if let apiOverride { return apiOverride }
        return LocalTrips.isActive ? LocalTripServer.api() : CloudSession.shared.api
    }

    // MARK: - Reading

    func files(forExpense id: UUID) -> [AttachmentRecord] {
        attachments.filter { $0.linkedExpenseIds.contains(id) }
    }

    func files(forReservation id: UUID) -> [AttachmentRecord] {
        attachments.filter { $0.reservationId == id }
    }

    /// Re-reads the list. Quiet by default: a failure keeps what is on
    /// screen. Returns the loaded list, or nil when it failed.
    @discardableResult
    func refresh(reportingErrors: Bool = false) async -> [AttachmentRecord]? {
        guard let api else {
            if !didLoad { didLoad = true }
            return nil
        }
        let started = mutations
        do {
            let loaded = try await api.attachments(tripID: tripID)
            // A change landed while this read was in flight: it is newer.
            // Unchanged lists are not re-published, so the planner's 30-second
            // refresh does not re-render every file badge.
            if mutations == started, attachments != loaded { attachments = loaded }
            if !didLoad { didLoad = true }
            return loaded
        } catch {
            if !didLoad { didLoad = true }
            if reportingErrors {
                errorMessage = "Couldn't load attachments: \(error.localizedDescription)"
            }
            return nil
        }
    }

    /// A short-lived link to the file, cached for a few minutes so a list of
    /// thumbnails does not ask the server once per row each time.
    func url(for file: AttachmentRecord) async -> URL? {
        if let cached = signedURLs[file.id],
           let fetched = urlFetchedAt[file.id],
           Date().timeIntervalSince(fetched) < Self.urlLifetime {
            return cached
        }
        guard let api,
              let url = try? await api.attachmentURL(tripID: tripID, attachmentID: file.id) else { return nil }
        signedURLs[file.id] = url
        urlFetchedAt[file.id] = Date()
        return url
    }

    /// A local copy Quick Look can open. Remove it with
    /// `FilePreviewLoader.discard(_:)` once the preview closes.
    func previewCopy(of file: AttachmentRecord) async throws -> URL {
        guard let remote = await url(for: file) else {
            throw APIError(status: 404, code: "file_unavailable", message: "That file isn't available right now.")
        }
        return try await FilePreviewLoader.localURL(for: remote, attachmentID: file.id, name: file.name)
    }

    // MARK: - Changing

    /// Uploads a file, optionally linked to a booking or an expense.
    @discardableResult
    func upload(
        data: Data,
        fileName: String,
        mimeType: String,
        reservationID: UUID? = nil,
        expenseID: UUID? = nil,
        kind: AttachmentKind? = nil
    ) async throws -> AttachmentRecord {
        guard let api else { throw APIError.notConfigured }
        uploadsInFlight += 1
        defer { uploadsInFlight -= 1 }
        var created = try await api.uploadAttachment(
            tripID: tripID,
            data: data,
            fileName: fileName,
            mimeType: mimeType,
            reservationID: reservationID,
            expenseID: expenseID,
            kind: kind
        )
        // The upload header is ASCII only ("領収書.jpg" arrives as "___.jpg"):
        // put the real name back. Non-fatal; the file is already saved.
        let original = fileName.trimmingCharacters(in: .whitespaces)
        if !original.isEmpty, created.name != original, WandererAPI.headerSafeFileName(fileName) != original,
           let renamed = try? await api.updateAttachment(
               tripID: tripID, attachmentID: created.id, body: ["name": .string(original)]
           ) {
            created = renamed
        }
        mutations += 1
        attachments.removeAll { $0.id == created.id }
        attachments.insert(created, at: 0)
        return created
    }

    /// Relinks a file or changes its kind (`PATCH .../attachments/:id`).
    /// Send only the fields that change; `.null` clears a link.
    func update(_ file: AttachmentRecord, body: [String: JSONValue]) async throws {
        guard let api else { throw APIError.notConfigured }
        let updated = try await api.updateAttachment(tripID: tripID, attachmentID: file.id, body: body)
        mutations += 1
        if let index = attachments.firstIndex(where: { $0.id == file.id }) {
            attachments[index] = updated
        }
    }

    func delete(_ file: AttachmentRecord) async throws {
        guard let api else { throw APIError.notConfigured }
        try await api.deleteAttachment(tripID: tripID, attachmentID: file.id)
        mutations += 1
        attachments.removeAll { $0.id == file.id }
        signedURLs[file.id] = nil
        urlFetchedAt[file.id] = nil
    }

    /// Files outlive the booking or expense they were linked to, as on the
    /// server (ON DELETE SET NULL).
    func unlink(reservationID: UUID) {
        guard attachments.contains(where: { $0.reservationId == reservationID }) else { return }
        mutations += 1
        attachments = attachments.map { file in
            var file = file
            if file.reservationId == reservationID { file.reservationId = nil }
            return file
        }
    }

    func unlink(expenseID: UUID) {
        guard attachments.contains(where: { $0.linkedExpenseIds.contains(expenseID) }) else { return }
        mutations += 1
        attachments = attachments.map { file in
            var file = file
            if file.linkedExpenseIds.contains(expenseID) {
                file.expenseIds = file.linkedExpenseIds.filter { $0 != expenseID }
                file.expenseId = file.expenseIds?.first
            }
            return file
        }
    }
}
