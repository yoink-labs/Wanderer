import AVFoundation
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - Picked file

/// Bytes ready to upload, from the camera, the photo library or Files.
/// The static readers are nonisolated and async, so decoding, resizing and
/// file reads run off the main actor.
struct PickedFile: Equatable, Sendable {
    let data: Data
    let fileName: String
    let mimeType: String

    /// The server's upload limit (`UPLOAD_LIMIT_BYTES` in the Worker).
    static let maxBytes = 10_000_000
    /// Photos are scaled to a readable receipt size before upload.
    static let maxPixel: CGFloat = 2400

    enum PickError: LocalizedError {
        case unreadable
        case tooLarge(bytes: Int)

        var errorDescription: String? {
            switch self {
            case .unreadable:
                return "That file couldn't be read. Try another one."
            case .tooLarge(let bytes):
                let size = ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
                let limit = ByteCountFormatter.string(fromByteCount: Int64(PickedFile.maxBytes), countStyle: .file)
                return "That file is \(size). Files can be up to \(limit); try a smaller copy or a PDF export."
            }
        }
    }

    /// "Photo 2026-12-08 at 14.05.33.jpg": the same on every device and
    /// locale, ASCII only, and safe in a path or an HTTP header.
    static func stampedName(prefix: String, ext: String, at date: Date = Date()) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.dateFormat = "yyyy-MM-dd 'at' HH.mm.ss"
        return "\(prefix) \(formatter.string(from: date)).\(ext)"
    }

    /// Refuses anything over the server limit, before it is kept or sent.
    func checked() throws -> PickedFile {
        guard data.count <= Self.maxBytes else { throw PickError.tooLarge(bytes: data.count) }
        return self
    }

    /// A file from the Files app.
    static func read(_ url: URL) async throws -> PickedFile {
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        // Refuse a huge file before reading it into memory.
        if let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > maxBytes {
            throw PickError.tooLarge(bytes: size)
        }
        let data = try Data(contentsOf: url)
        let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        return try PickedFile(data: data, fileName: url.lastPathComponent, mimeType: mime).checked()
    }

    /// A library photo, downscaled and re-encoded as JPEG like a camera shot.
    static func photo(_ data: Data) async throws -> PickedFile {
        guard let jpeg = ImageDownsampler.jpeg(from: data, maxPixel: maxPixel) else { throw PickError.unreadable }
        return try PickedFile(data: jpeg, fileName: stampedName(prefix: "Photo", ext: "jpg"), mimeType: "image/jpeg").checked()
    }

    /// A camera shot, scaled and sent as JPEG.
    static func camera(_ image: UIImage) async throws -> PickedFile {
        let longest = max(image.size.width, image.size.height)
        let scale = longest > maxPixel ? maxPixel / longest : 1
        let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let resized = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: size))
        }
        guard let data = resized.jpegData(compressionQuality: 0.8) else { throw PickError.unreadable }
        return try PickedFile(data: data, fileName: stampedName(prefix: "Photo", ext: "jpg"), mimeType: "image/jpeg").checked()
    }
}

// MARK: - Sources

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

/// Presents the picker for `source` and hands back the chosen file, already
/// resized and checked against the upload limit.
private struct FileSourcesModifier: ViewModifier {
    @Binding var source: FilePickSource?
    let onPick: (PickedFile) -> Void
    let onError: (String) -> Void

    @State private var photoItem: PhotosPickerItem?
    @State private var showCamera = false
    @State private var cameraBlocked = false
    /// Parental controls or a profile turned the camera off: there is no
    /// Settings toggle to send the person to.
    @State private var cameraRestricted = false
    @Environment(\.openURL) private var openURL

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
                photoItem = nil
                process {
                    guard let data = try await item.loadTransferable(type: Data.self) else {
                        throw PickedFile.PickError.unreadable
                    }
                    return try await PickedFile.photo(data)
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
                    process { try await PickedFile.read(url) }
                case .failure(let error):
                    onError(error.localizedDescription)
                }
            }
            .onChange(of: source) { _, new in
                guard new == .camera else { return }
                Task { await openCamera() }
            }
            .fullScreenCover(isPresented: $showCamera, onDismiss: {
                if source == .camera { source = nil }
            }) {
                CameraPicker { image in
                    showCamera = false
                    guard let image else { return }
                    process { try await PickedFile.camera(image) }
                }
                .ignoresSafeArea()
            }
            .alert("Camera access is off", isPresented: $cameraBlocked) {
                Button("Open Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Wanderer uses the camera to photograph receipts and booking documents. Turn on Camera for Wanderer in Settings, or choose a photo or file instead.")
            }
            .alert("Camera isn't available", isPresented: $cameraRestricted) {
                Button("OK", role: .cancel) {}
            } message: {
                Text("The camera is restricted on this iPhone, for example by Screen Time. Choose a photo or file instead.")
            }
    }

    /// Asks once, then explains how to turn the camera back on.
    private func openCamera() async {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            showCamera = true
        case .notDetermined:
            if await AVCaptureDevice.requestAccess(for: .video) {
                showCamera = true
            } else {
                source = nil
            }
        case .denied:
            source = nil
            cameraBlocked = true
        case .restricted:
            source = nil
            cameraRestricted = true
        @unknown default:
            source = nil
        }
    }

    /// Reads and resizes off the main actor, then reports back on it.
    private func process(_ work: @escaping () async throws -> PickedFile) {
        Task {
            do {
                onPick(try await work())
            } catch let error as PickedFile.PickError {
                onError(error.localizedDescription)
            } catch {
                onError("Couldn't read that file: \(error.localizedDescription)")
            }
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
