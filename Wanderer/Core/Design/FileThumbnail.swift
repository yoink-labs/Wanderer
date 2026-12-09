import ImageIO
import QuickLookThumbnailing
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// ImageIO decoding that never builds the full-size bitmap. Synchronous;
/// call it from a nonisolated async function so it runs off the main actor.
enum ImageDownsampler {
    /// A decoded image no larger than `maxPixel` on its longest side, with
    /// the EXIF orientation applied.
    static func image(from data: Data, maxPixel: CGFloat) -> CGImage? {
        let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions) else { return nil }
        let options = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: max(1, maxPixel)
        ] as CFDictionary
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options)
    }

    /// Re-encodes any readable image as a JPEG at most `maxPixel` long.
    static func jpeg(from data: Data, maxPixel: CGFloat, quality: CGFloat = 0.8) -> Data? {
        guard let image = image(from: data, maxPixel: maxPixel) else { return nil }
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return output as Data
    }
}

/// Small decoded previews, shared by every list that shows trip files.
enum FileThumbnailCache {
    private static let cache: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 200
        return cache
    }()

    static func image(for key: String) -> UIImage? {
        cache.object(forKey: key as NSString)
    }

    static func store(_ image: UIImage, for key: String) {
        cache.setObject(image, forKey: key as NSString)
    }

    /// Downloads a remote image and downsamples it, off the main actor.
    static func remoteImage(_ url: URL, maxPixel: CGFloat) async -> UIImage? {
        guard let (data, response) = try? await URLSession.shared.data(from: url) else { return nil }
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) { return nil }
        return ImageDownsampler.image(from: data, maxPixel: maxPixel).map { UIImage(cgImage: $0) }
    }
}

/// Thumbnail for a file tile: Quick Look for files on the device, a
/// downsampled copy for remote photos, and a large glyph otherwise.
struct FileThumbnail: View {
    let url: URL?
    let glyph: String
    let isImage: Bool
    var glyphSize: CGFloat = 34
    /// Caches the decoded preview across rows and screens. Signed links
    /// change every few minutes, so the attachment id is the stable key.
    var cacheKey: UUID?

    @State private var image: UIImage?
    @Environment(\.displayScale) private var displayScale

    /// Tiles are at most ~180 pt; this stays sharp without full decoding.
    private static let pointSize: CGFloat = 180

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
            } else {
                Image(systemName: glyph)
                    .font(.system(size: glyphSize, weight: .semibold))
                    .foregroundStyle(WandererTheme.muted)
            }
        }
        .accessibilityHidden(true)
        // Re-runs when the link arrives; the cache makes repeats cheap.
        .task(id: "\(cacheKey?.uuidString ?? "")|\(url?.absoluteString ?? "")") {
            await load()
        }
    }

    private var key: String? {
        cacheKey?.uuidString ?? url?.absoluteString
    }

    private func load() async {
        if let key, let cached = FileThumbnailCache.image(for: key) {
            image = cached
            return
        }
        guard let url else { return }
        let maxPixel = Self.pointSize * displayScale
        let loaded: UIImage?
        if url.isFileURL {
            let request = QLThumbnailGenerator.Request(
                fileAt: url,
                size: CGSize(width: Self.pointSize, height: Self.pointSize),
                scale: displayScale,
                representationTypes: .thumbnail
            )
            loaded = try? await QLThumbnailGenerator.shared.generateBestRepresentation(for: request).uiImage
        } else if isImage {
            loaded = await FileThumbnailCache.remoteImage(url, maxPixel: maxPixel)
        } else {
            loaded = nil
        }
        guard !Task.isCancelled, let loaded else { return }
        if let key { FileThumbnailCache.store(loaded, for: key) }
        image = loaded
    }
}
