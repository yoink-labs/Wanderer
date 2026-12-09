import XCTest
@testable import Wanderer

/// The CLI release adds fields and routes the app must read, while older
/// servers (without them) must keep decoding.
final class ConnectPayloadTests: XCTestCase {
    func testAttachmentDecodesWithAndWithoutLinkFields() throws {
        let old = """
        {"id":"33333333-3333-4333-8333-333333333333","trip_id":"11111111-1111-4111-8111-111111111111",
         "reservation_id":null,"place_id":null,"name":"a.pdf","storage_path":"t/a.pdf",
         "mime_type":"application/pdf","size_bytes":10}
        """
        let legacy = try JSONDecoder().decode(AttachmentRecord.self, from: Data(old.utf8))
        XCTAssertNil(legacy.expenseId)
        XCTAssertNil(legacy.kindRaw)
        XCTAssertEqual(legacy.kind, .document)

        let new = """
        {"id":"33333333-3333-4333-8333-333333333333","trip_id":"11111111-1111-4111-8111-111111111111",
         "reservation_id":null,"place_id":null,"expense_id":"44444444-4444-4444-8444-444444444444",
         "kind":"receipt","note":"Dinner","name":"r.jpg","storage_path":"t/r.jpg",
         "mime_type":"image/jpeg","size_bytes":10}
        """
        let linked = try JSONDecoder().decode(AttachmentRecord.self, from: Data(new.utf8))
        XCTAssertEqual(linked.expenseId, UUID(uuidString: "44444444-4444-4444-8444-444444444444"))
        XCTAssertEqual(linked.kind, .receipt)
        XCTAssertEqual(linked.note, "Dinner")

        let unknownKind = new.replacingOccurrences(of: "\"receipt\"", with: "\"menu\"")
        XCTAssertEqual(try JSONDecoder().decode(AttachmentRecord.self, from: Data(unknownKind.utf8)).kind, .document)
    }

    func testUpdatesEnvelopeDecodes() throws {
        let json = """
        {"updates":[
          {"id":"e1","type":"delay","trip_id":"t","trip_title":"Japan","reservation_id":"r",
           "title":"BA123","summary":"BA123 now departs 14:55 (40 min late)",
           "changes":[{"field":"departure_delay","from":0,"to":40},{"field":"gate","from":null,"to":"B12"}],
           "created_at":"2026-12-20T10:00:00.000Z"},
          {"id":"soon:r2","type":"reservation_soon","trip_id":"t","trip_title":"Japan","reservation_id":null,
           "title":null,"summary":"Hotel check-in tomorrow","changes":"[]","created_at":"2026-12-20T09:00:00Z"}
        ],"cursor":"2026-12-20T10:00:00.000Z"}
        """
        let envelope = try JSONDecoder().decode(TripUpdatesEnvelope.self, from: Data(json.utf8))
        XCTAssertEqual(envelope.updates.count, 2)
        XCTAssertEqual(envelope.updates[0].changes.map(\.to), ["40", "B12"])
        XCTAssertNotNil(envelope.updates[0].date)
        XCTAssertTrue(envelope.updates[1].changes.isEmpty)
        XCTAssertEqual(envelope.cursor, "2026-12-20T10:00:00.000Z")
    }

    func testDeviceTokensDecodeEpochMillis() throws {
        let json = """
        [{"id":"d1","name":"MacBook","kind":"device","scope":"write","created_at":1800000000000,"last_used":null},
         {"id":"b1","name":"Trip bot","kind":"bot","scope":"read","created_at":1800000000000,"last_used":1800000060000}]
        """
        let tokens = try JSONDecoder().decode([DeviceTokenRecord].self, from: Data(json.utf8))
        XCTAssertEqual(tokens[0].createdAt, Date(timeIntervalSince1970: 1_800_000_000))
        XCTAssertNil(tokens[0].lastUsed)
        XCTAssertTrue(tokens[1].isBot)
        XCTAssertTrue(tokens[1].isReadOnly)
        XCTAssertEqual(tokens[1].lastUsed, Date(timeIntervalSince1970: 1_800_000_060))
    }

    func testTerminalCodeNormalizes() {
        XCTAssertEqual(ConnectedComputersStore.normalizedCode("abcd efgh"), "ABCD-EFGH")
        XCTAssertTrue(ConnectedComputersStore.isCompleteCode("ABCD-EFGH"))
        XCTAssertFalse(ConnectedComputersStore.isCompleteCode("ABC-EFGH"))
    }

    /// Guest trips keep receipts on the device with the same headers and
    /// PATCH the Worker takes, and deleting the expense unlinks the file.
    func testLocalServerLinksAndRelinksFiles() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let api = LocalTripServer.api(LocalTripServer(store: LocalTripStore(directory: directory)))
        let tripID = UUID()

        let expense = try await api.addExpense(tripID: tripID, body: ["title": .string("Dinner"), "amount": .number(20)])
        let receipt = try await api.uploadAttachment(
            tripID: tripID, data: Data("jpeg".utf8), fileName: "r.jpg", mimeType: "image/jpeg",
            expenseID: expense.id, kind: .receipt
        )
        XCTAssertEqual(receipt.expenseId, expense.id)
        XCTAssertEqual(receipt.kind, .receipt)

        let relinked = try await api.updateAttachment(
            tripID: tripID, attachmentID: receipt.id, body: ["kind": .string("document")]
        )
        XCTAssertEqual(relinked.kind, .document)
        XCTAssertEqual(relinked.expenseId, expense.id)

        try await api.deleteExpense(tripID: tripID, expenseID: expense.id)
        let files = try await api.attachments(tripID: tripID)
        XCTAssertEqual(files.count, 1)
        XCTAssertNil(files[0].expenseId)
    }
}
