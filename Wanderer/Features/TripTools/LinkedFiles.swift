import PhotosUI
import QuickLook
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - Picking a file

/// Bytes ready to upload, from the camera, the photo library or Files.
struct PickedFile: Equatable {
    let data: Data
    let fileName: String
    let mimeType: String

    /// "Photo Dec 8, 2026 at 14.05.jpg": readable and path-safe.
    static func stampedName(prefix: String, ext: String) -> String {
        let stamp = Date().formatted(.dateTime.year().month().day().hour().minute())
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: ":", with: ".")
        return "\(prefix) \(stamp).\(ext)"
    }

    static func read(_ url: URL) throws -> PickedFile {
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        let data = try Data(contentsOf: url)
        let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        return PickedFile(data: data, fileName: url.lastPathComponent, mimeType: mime)
    }

    static func photo(_ item: PhotosPickerItem) async -> PickedFile? {
        guard let data = try? await item.loadTransferable(type: Data.self) else { return nil }
        let type = item.supportedContentTypes.first ?? .jpeg
        return PickedFile(
            data: data,
            fileName: stampedName(prefix: "Photo", ext: type.preferredFilenameExtension ?? "jpg"),
            mimeType: type.preferredMIMEType ?? "image/jpeg"
        )
    }

    /// Camera shots are scaled to a readable receipt size and sent as JPEG,
    /// well under the 10 MB upload limit.
    static func camera(_ image: UIImage) -> PickedFile? {
        let longest = max(image.size.width, image.size.height)
        let scale = longest > 2400 ? 2400 / longest : 1
        let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let resized = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: size))
        }
        guard let data = resized.jpegData(compressionQuality: 0.8) else { return nil }
        return PickedFile(data: data, fileName: stampedName(prefix: "Photo", ext: "jpg"), mimeType: "image/jpeg")
    }
}

enum FilePickSource: Identifiable {
    case camera, photos, files
    var id: Self { self }

    static var cameraAvailable: Bool {
        UIImagePickerController.isSourceTypeAvailable(.camera)
    }
}

/// The three add-a-file choices, for a `Menu`.
struct FileSourceMenuItems: View {
    let choose: (FilePickSource) -> Void

    var body: some View {
        if FilePickSource.cameraAvailable {
            Button { choose(.camera) } label: {
                Label("Take photo", systemImage: "camera")
            }
        }
        Button { choose(.photos) } label: {
            Label("Choose from Photos", systemImage: "photo.on.rectangle")
        }
        Button { choose(.files) } label: {
            Label("Choose from Files", systemImage: "folder")
        }
    }
}

/// Presents the picker for `source` and hands back the chosen file.
private struct FileSourcesModifier: ViewModifier {
    @Binding var source: FilePickSource?
    let onPick: (PickedFile) -> Void
    let onError: (String) -> Void

    @State private var photoItem: PhotosPickerItem?

    private func isShowing(_ kind: FilePickSource) -> Binding<Bool> {
        Binding(
            get: { source == kind },
            set: { if !$0, source == kind { source = nil } }
        )
    }

    func body(content: Content) -> some View {
        content
            .photosPicker(isPresented: isShowing(.photos), selection: $photoItem, matching: .images)
            .onChange(of: photoItem) { _, item in
                guard let item else { return }
                Task {
                    defer { photoItem = nil }
                    if let file = await PickedFile.photo(item) {
                        onPick(file)
                    } else {
                        onError("That photo couldn't be read. Try another one.")
                    }
                }
            }
            .fileImporter(
                isPresented: isShowing(.files),
                allowedContentTypes: [.pdf, .image, .plainText, .data],
                allowsMultipleSelection: false
            ) { result in
                switch result {
                case .success(let urls):
                    guard let url = urls.first else { return }
                    do {
                        onPick(try PickedFile.read(url))
                    } catch {
                        onError("Couldn't read that file: \(error.localizedDescription)")
                    }
                case .failure(let error):
                    onError(error.localizedDescription)
                }
            }
            .fullScreenCover(isPresented: isShowing(.camera)) {
                CameraPicker { image in
                    source = nil
                    guard let image else { return }
                    if let file = PickedFile.camera(image) {
                        onPick(file)
                    } else {
                        onError("That photo couldn't be saved. Try again.")
                    }
                }
                .ignoresSafeArea()
            }
    }
}

extension View {
    func fileSources(
        _ source: Binding<FilePickSource?>,
        onPick: @escaping (PickedFile) -> Void,
        onError: @escaping (String) -> Void
    ) -> some View {
        modifier(FileSourcesModifier(source: source, onPick: onPick, onError: onError))
    }
}

/// The system camera. Calls back once with the photo, or nil on cancel.
struct CameraPicker: UIViewControllerRepresentable {
    let completion: (UIImage?) -> Void

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(completion: completion) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let completion: (UIImage?) -> Void

        init(completion: @escaping (UIImage?) -> Void) {
            self.completion = completion
        }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            completion(info[.originalImage] as? UIImage)
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            completion(nil)
        }
    }
}

// MARK: - Viewing a file

enum FilePreviewLoader {
    /// Quick Look needs a file on disk. Device files already are; account
    /// files are fetched from their short-lived link into a temporary copy.
    static func localURL(for url: URL, name: String) async throws -> URL {
        if url.isFileURL { return url }
        let (data, response) = try await URLSession.shared.data(from: url)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw APIError(status: http.statusCode, code: "download_failed", message: "That file couldn't be opened right now.")
        }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("previews", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let target = folder.appendingPathComponent(LocalTripStore.safeFileName(name))
        try data.write(to: target, options: .atomic)
        return target
    }
}

/// A small square preview of one trip file, loaded lazily.
struct AttachmentThumbnail: View {
    @ObservedObject var store: TripDetailStore
    let file: AttachmentRecord
    var side: CGFloat = 44

    @State private var url: URL?

    var body: some View {
        FileThumbnail(url: url, glyph: file.isImage ? "photo" : file.kind.icon, isImage: file.isImage, glyphSize: side * 0.4)
            .frame(width: side, height: side)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .task(id: file.id) {
                url = await store.fileURL(for: file)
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

    @ObservedObject var store: TripDetailStore
    let target: Target

    @Environment(\.dismiss) private var dismiss
    @State private var source: FilePickSource?
    @State private var isUploading = false
    @State private var openingID: UUID?
    @State private var previewURL: URL?
    @State private var pendingDelete: AttachmentRecord?
    @State private var errorText: String?
    @State private var openTask: Task<Void, Never>?

    private var files: [AttachmentRecord] {
        switch target {
        case .expense(let expense): return store.receipts(for: expense)
        case .reservation(let reservation): return store.files(for: reservation)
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

                if files.isEmpty {
                    TripToolEmptyState(
                        icon: newKind.icon,
                        title: newKind == .receipt ? "No receipts yet" : "No files yet",
                        message: newKind == .receipt
                            ? "Snap the receipt or pick it from Photos or Files. Everyone on the trip can see it."
                            : "Keep the confirmation, ticket or boarding pass with this booking."
                    )
                    .tripToolListRow()
                } else {
                    ForEach(files) { file in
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
                    .disabled(isUploading)
                    .accessibilityIdentifier("linked-files-add")
                }
            }
            .overlay {
                if isUploading {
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
            .quickLookPreview($previewURL)
            .confirmationDialog(
                "Remove this file?",
                isPresented: Binding(
                    get: { pendingDelete != nil },
                    set: { if !$0 { pendingDelete = nil } }
                ),
                titleVisibility: .visible,
                presenting: pendingDelete
            ) { file in
                Button("Remove", role: .destructive) {
                    run("Couldn't remove that file") { try await store.deleteFile(file) }
                }
                Button("Cancel", role: .cancel) {}
            } message: { file in
                Text("\(file.name) will be removed for everyone on this trip.")
            }
            .alert("Something went wrong", isPresented: Binding(
                get: { errorText != nil },
                set: { if !$0 { errorText = nil } }
            )) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(errorText ?? "")
            }
            .onDisappear { openTask?.cancel() }
        }
        .tint(WandererTheme.controlTint)
    }

    private func row(_ file: AttachmentRecord) -> some View {
        Button {
            open(file)
        } label: {
            HStack(spacing: 12) {
                AttachmentThumbnail(store: store, file: file, side: 56)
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
            Menu {
                ForEach(kindChoices) { kind in
                    Button {
                        run("Couldn't change that file") {
                            try await store.updateFile(file, body: ["kind": .string(kind.rawValue)])
                        }
                    } label: {
                        if kind == file.kind {
                            Label(kind.title, systemImage: "checkmark")
                        } else {
                            Text(kind.title)
                        }
                    }
                }
            } label: {
                Label("Kind", systemImage: "tag")
            }
            Button(role: .destructive) {
                pendingDelete = file
            } label: {
                Label("Remove", systemImage: "trash")
            }
        }
    }

    private func upload(_ picked: PickedFile) {
        guard !isUploading else { return }
        isUploading = true
        let reservationID: UUID?
        let expenseID: UUID?
        switch target {
        case .expense(let expense): (reservationID, expenseID) = (nil, expense.id)
        case .reservation(let reservation): (reservationID, expenseID) = (reservation.id, nil)
        }
        Task {
            defer { isUploading = false }
            do {
                try await store.uploadFile(
                    data: picked.data,
                    fileName: picked.fileName,
                    mimeType: picked.mimeType,
                    reservationID: reservationID,
                    expenseID: expenseID,
                    kind: newKind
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
            guard let remote = await store.fileURL(for: file) else {
                errorText = "That file isn't available right now."
                return
            }
            do {
                let local = try await FilePreviewLoader.localURL(for: remote, name: file.name)
                guard !Task.isCancelled else { return }
                previewURL = local
            } catch {
                if !Task.isCancelled { errorText = "That file couldn't be opened right now." }
            }
        }
    }
}
