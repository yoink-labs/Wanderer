import Foundation

// MARK: - Attachments

struct AttachmentRecord: Codable, Identifiable, Hashable {
    let id: UUID
    let tripId: UUID
    var reservationId: UUID?
    var placeId: UUID?
    var name: String
    var storagePath: String
    var mimeType: String?
    var sizeBytes: Int?
    /// Newer servers link a file to an expense (a receipt) and say what kind
    /// of file it is. All three are optional so older responses still decode.
    var expenseId: UUID?
    var kindRaw: String?
    var note: String?

    enum CodingKeys: String, CodingKey {
        case id
        case tripId = "trip_id"
        case reservationId = "reservation_id"
        case placeId = "place_id"
        case name
        case storagePath = "storage_path"
        case mimeType = "mime_type"
        case sizeBytes = "size_bytes"
        case expenseId = "expense_id"
        case kindRaw = "kind"
        case note
    }

    /// Unknown or missing kinds read as a plain document.
    var kind: AttachmentKind {
        kindRaw.flatMap(AttachmentKind.init(rawValue:)) ?? .document
    }

    var isImage: Bool { icon == "photo" }

    var sizeLabel: String {
        guard let sizeBytes else { return "" }
        return ByteCountFormatter.string(fromByteCount: Int64(sizeBytes), countStyle: .file)
    }

    var icon: String {
        let lower = (mimeType ?? name).lowercased()
        if lower.contains("pdf") { return "doc.richtext" }
        if lower.contains("image") || lower.hasSuffix(".png") || lower.hasSuffix(".jpg") || lower.hasSuffix(".jpeg") { return "photo" }
        return "paperclip"
    }
}

/// What a trip file is. Mirrors the Worker's allowlist.
enum AttachmentKind: String, CaseIterable, Identifiable, Codable {
    case receipt
    case confirmation
    case ticket
    case boardingPass = "boarding_pass"
    case insurance
    case id
    case document

    var id: String { rawValue }

    var title: String {
        switch self {
        case .receipt: return "Receipt"
        case .confirmation: return "Confirmation"
        case .ticket: return "Ticket"
        case .boardingPass: return "Boarding pass"
        case .insurance: return "Insurance"
        case .id: return "ID"
        case .document: return "Document"
        }
    }

    var icon: String {
        switch self {
        case .receipt: return "receipt"
        case .confirmation: return "checkmark.seal"
        case .ticket: return "ticket"
        case .boardingPass: return "airplane"
        case .insurance: return "cross.case"
        case .id: return "person.text.rectangle"
        case .document: return "doc.text"
        }
    }
}
