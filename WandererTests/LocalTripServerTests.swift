import XCTest
@testable import Wanderer

final class LocalTripServerTests: XCTestCase {
    private var directory: URL!
    private var api: WandererAPI!
    private let tripID = UUID()

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        api = LocalTripServer.api(LocalTripServer(store: LocalTripStore(directory: directory)))
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
    }

    func testPlacesRoundTripThroughTheRealClient() async throws {
        let place = try await api.addPlace(tripID: tripID, body: [
            "name": .string("Kinkaku-ji"), "lat": .number(35.04), "lng": .number(135.73),
            "category": .string("sight"), "position": .integer(0)
        ])
        let visited = try await api.setPlaceVisited(tripID: tripID, placeID: place.id, visitedAt: "2026-11-10T09:00:00Z")
        XCTAssertTrue(visited.isVisited)
        let all = try await api.places(tripID: tripID)
        XCTAssertEqual(all.map(\.name), ["Kinkaku-ji"])
    }

    func testSuggestionsStaySeparateUntilSavedToIdeas() async throws {
        let place = try await api.addPlace(tripID: tripID, body: [
            "name": .string("Cafe"), "status": .string("suggested"),
            "tags": .array([.string(" Tea "), .string("tea")])
        ])
        let planned = try await api.places(tripID: tripID)
        XCTAssertTrue(planned.isEmpty)
        let all = try await api.allPlaces(tripID: tripID)
        XCTAssertEqual(all.first?.tags, ["tea"])
        XCTAssertEqual(place.upvotes, 0)
        XCTAssertEqual(all.first?.upvotes, 0)
        let vote = try await api.votePlace(tripID: tripID, placeID: place.id, value: -1)
        XCTAssertEqual(vote.score, -1)
        let comment = try await api.addPlaceComment(tripID: tripID, placeID: place.id, body: " Early ")
        let updated = try await api.allPlaces(tripID: tripID)
        XCTAssertEqual(updated.first?.myVote, -1)
        XCTAssertEqual(updated.first?.commentCount, 1)
        _ = try await api.updatePlace(tripID: tripID, placeID: place.id, body: ["status": .string("planned")])
        let ideas = try await api.places(tripID: tripID)
        XCTAssertEqual(ideas.map(\.id), [place.id])
        XCTAssertNil(ideas.first?.dayId)
        _ = try await api.updatePlace(tripID: tripID, placeID: place.id, body: ["status": .string("maybe")])
        let rows = try await api.placeComments(tripID: tripID, placeID: place.id)
        XCTAssertEqual(rows.first?.body, "Early")
        try await api.deletePlaceComment(tripID: tripID, placeID: place.id, commentID: comment.id)
        let remaining = try await api.placeComments(tripID: tripID, placeID: place.id)
        XCTAssertTrue(remaining.isEmpty)
    }

    func testMaybeClearsAnExistingScheduleAndRejectsAnExplicitDay() async throws {
        let day = UUID()
        let place = try await api.addPlace(tripID: tripID, body: [
            "name": .string("Market"), "day_id": .optional(day),
            "start_time": .string("2026-11-12T12:00:00Z"), "end_time": .string("2026-11-12T13:00:00Z")
        ])
        let maybe = try await api.updatePlace(tripID: tripID, placeID: place.id, body: ["status": .string("maybe")])
        XCTAssertEqual(maybe.status, "maybe")
        XCTAssertNil(maybe.dayId)
        XCTAssertNil(maybe.startTime)
        XCTAssertNil(maybe.endTime)
        do {
            _ = try await api.addPlace(tripID: tripID, body: [
                "name": .string("Cafe"), "status": .string("maybe"), "day_id": .optional(day)
            ])
            XCTFail("A maybe cannot be scheduled")
        } catch is APIError {}
        try await api.deletePlace(tripID: tripID, placeID: place.id)
        let remaining = try await api.allPlaces(tripID: tripID)
        XCTAssertTrue(remaining.isEmpty)
    }

    func testUppercaseIdsStillMatch() async throws {
        let place = try await api.addPlace(tripID: tripID, body: ["name": .string("A")])
        // The client sends uppercase UUIDs in paths; rows are stored lowercased.
        let renamed = try await api.updatePlace(tripID: tripID, placeID: place.id, body: ["name": .string("B")])
        XCTAssertEqual(renamed.name, "B")
    }

    func testDeletingADayUnschedulesItsPlaces() async throws {
        let day = try await api.addDay(tripID: tripID, index: 0, date: "2026-12-01")
        _ = try await api.addPlace(tripID: tripID, body: ["name": .string("Stop"), "day_id": .optional(day.id)])
        try await api.deleteDay(tripID: tripID, dayID: day.id)
        let places = try await api.places(tripID: tripID)
        XCTAssertNil(places.first?.dayId)
    }

    func testExpenseSplitsAreWrittenAndCascade() async throws {
        let member = UUID(uuidString: LocalTripStore.localUserID)!
        let expense = try await api.addExpense(tripID: tripID, body: [
            "title": .string("Dinner"), "amount": .number(40), "paid_by": .optional(member),
            "split_with": .array([.string(member.uuidString)]), "split_mode": .string("equal"),
            "splits": .array([.object(["user_id": .string(member.uuidString), "amount": .number(40)])])
        ])
        XCTAssertEqual(expense.amount, 40)
        let splits = try await api.expenseSplits(tripID: tripID)
        XCTAssertEqual(splits.count, 1)
        try await api.deleteExpense(tripID: tripID, expenseID: expense.id)
        let remaining = try await api.expenseSplits(tripID: tripID)
        XCTAssertTrue(remaining.isEmpty)
    }

    func testRowsSurviveANewServerInstance() async throws {
        _ = try await api.addChecklistItem(tripID: tripID, title: "Passport", position: 0)
        let reopened = LocalTripServer.api(LocalTripServer(store: LocalTripStore(directory: directory)))
        let items = try await reopened.checklist(tripID: tripID)
        XCTAssertEqual(items.map(\.title), ["Passport"])
        XCTAssertFalse(items[0].isChecked)
    }

    func testFilesAreStoredOnTheDeviceAndRemoved() async throws {
        let data = Data("boarding pass".utf8)
        let file = try await api.uploadAttachment(tripID: tripID, data: data, fileName: "../pass.pdf", mimeType: "application/pdf")
        XCTAssertEqual(file.name, "../pass.pdf")
        XCTAssertFalse(file.storagePath.contains(".."), "Stored path must not escape the files folder")
        XCTAssertEqual(file.sizeBytes, data.count)

        let url = try await api.attachmentURL(tripID: tripID, attachmentID: file.id)
        XCTAssertTrue(url.isFileURL)
        XCTAssertEqual(try Data(contentsOf: url), data)

        try await api.deleteAttachment(tripID: tripID, attachmentID: file.id)
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        let remaining = try await api.attachments(tripID: tripID)
        XCTAssertTrue(remaining.isEmpty)
    }

    func testReceiptSurvivesDeletingOneOfTwoExpenses() async throws {
        let fare = try await api.addExpense(tripID: tripID, body: ["title": .string("Fare"), "amount": .number(306.60)])
        let bag = try await api.addExpense(tripID: tripID, body: ["title": .string("Bag"), "amount": .number(25)])
        let file = try await api.uploadAttachment(tripID: tripID, data: Data("receipt".utf8),
                                                  fileName: "receipt.pdf", mimeType: "application/pdf", expenseID: fare.id)
        let updated = try await api.updateAttachment(tripID: tripID, attachmentID: file.id,
                                                     body: AttachmentRecord.expenseLinks([fare.id, bag.id]))
        XCTAssertEqual(updated.linkedExpenseIds, [fare.id, bag.id])
        try await api.deleteExpense(tripID: tripID, expenseID: fare.id)
        let remaining = try await api.attachments(tripID: tripID)
        XCTAssertEqual(remaining.first?.linkedExpenseIds, [bag.id])
        XCTAssertEqual(remaining.first?.expenseId, bag.id)
    }

    func testOversizedFilesAreRefused() async {
        do {
            _ = try await api.uploadAttachment(tripID: tripID, data: Data(count: LocalTripStore.uploadLimitBytes + 1), fileName: "big.mov", mimeType: "video/quicktime")
            XCTFail("Over-limit files must be refused")
        } catch let error as APIError {
            XCTAssertEqual(error.code, "file_too_large")
        } catch {
            XCTFail("Unexpected \(error)")
        }
    }

    func testUnsupportedRoutesExplainThemselves() async {
        do {
            _ = try await api.invites(tripID: tripID)
            XCTFail("Invites are not available offline")
        } catch let error as APIError {
            XCTAssertEqual(error.code, "not_available_offline")
        } catch {
            XCTFail("Unexpected \(error)")
        }
    }
}

final class GuestTripImporterTests: XCTestCase {
    func testCopiesPlacesOntoTheSameDayAndCostsToThePayer() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        // Two independent local servers stand in for the device and the account.
        let localStore = LocalTripStore(directory: root.appendingPathComponent("a"))
        let local = LocalTripServer.api(LocalTripServer(store: localStore))
        let remote = LocalTripServer.api(LocalTripServer(store: LocalTripStore(directory: root.appendingPathComponent("b"))))
        let guestTrip = UUID(), accountTrip = UUID(), payer = UUID()

        for index in 0..<2 {
            _ = try await local.addDay(tripID: guestTrip, index: index, date: "2026-12-0\(index + 1)")
            _ = try await remote.addDay(tripID: accountTrip, index: index, date: "2026-12-0\(index + 1)")
        }
        let localDay2 = try await local.days(tripID: guestTrip)[1]
        let place = try await local.addPlace(tripID: guestTrip, body: ["name": .string("Ryoan-ji"), "status": .string("maybe")])
        _ = try await local.votePlace(tripID: guestTrip, placeID: place.id, value: 1)
        _ = try await local.addPlaceComment(tripID: guestTrip, placeID: place.id, body: "Go early")
        _ = try await local.updatePlace(tripID: guestTrip, placeID: place.id, body: [
            "status": .string("planned"), "day_id": .optional(localDay2.id)
        ])
        let entry = try await local.addExpense(tripID: guestTrip, body: [
            "title": .string("Entry"), "amount": .number(5), "place_id": .optional(place.id), "splits": .array([])
        ])
        _ = try await local.addChecklistItem(tripID: guestTrip, title: "Passport", position: 0)

        let leg = try await local.addReservation(tripID: guestTrip, body: ["title": .string("Return"), "type": .string("flight")])
        let fare = try await local.addExpense(tripID: guestTrip, body: [
            "title": .string("Fare"), "amount": .number(306.6), "paid_by": .null, "reservation_ids": .array([.optional(leg.id)]),
            "category": .string("transport"), "subcategory": .string("flights"),
            "payers": .array([ExpensePayer(userId: UUID(uuidString: LocalTripStore.localUserID), amount: 106.6).payment,
                              ExpensePayer(externalPayer: "Club", amount: 200).payment])
        ])
        let file = try await local.uploadAttachment(tripID: guestTrip, data: Data("pdf".utf8), fileName: "pass.pdf", mimeType: "application/pdf")
        _ = try await local.updateAttachment(tripID: guestTrip, attachmentID: file.id, body: AttachmentRecord.expenseLinks([entry.id, fare.id]))

        let summary = try await GuestTripImporter.copy(
            localTripID: guestTrip, into: accountTrip, from: local, to: remote, payer: payer, localStore: localStore
        )
        XCTAssertEqual(summary, .init(places: 1, reservations: 1, expenses: 2, checklist: 1, files: 1))
        let copiedFiles = try await remote.attachments(tripID: accountTrip)
        XCTAssertEqual(copiedFiles.map(\.name), ["pass.pdf"])

        let remoteDay2 = try await remote.days(tripID: accountTrip)[1]
        let copied = try await remote.places(tripID: accountTrip)
        XCTAssertEqual(copied.first?.dayId, remoteDay2.id)
        XCTAssertEqual(copied.first?.myVote, 1)
        XCTAssertEqual(copied.first?.commentCount, 1)
        let expenses = try await remote.expenses(tripID: accountTrip)
        let booking = try await remote.reservations(tripID: accountTrip)[0]
        let ticket = try XCTUnwrap(expenses.first { $0.title == "Fare" })
        XCTAssertEqual(ticket.reservationIds, [booking.id])
        XCTAssertEqual(ticket.subcategory, "flights")
        XCTAssertEqual(ticket.payers, [ExpensePayer(userId: payer, amount: 106.6), ExpensePayer(externalPayer: "Club", amount: 200)])
        XCTAssertEqual(Set(copiedFiles[0].linkedExpenseIds), Set(expenses.map(\.id)))
        let expense = expenses.first { $0.title == "Entry" }
        XCTAssertEqual(expense?.paidBy, payer)
        XCTAssertEqual(expense?.placeId, copied.first?.id)
    }
}

@MainActor
final class GuestTripsBackingTests: XCTestCase {
    private var root: URL!
    private var backing: GuestTripsBacking!
    private var savedTrips: [Trip] = []

    override func setUp() async throws {
        savedTrips = GuestTripsStore.load()
        GuestTripsStore.clear()
        root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let server = LocalTripServer.api(LocalTripServer(store: LocalTripStore(directory: root)))
        backing = GuestTripsBacking(server: server, coversDirectory: root.appendingPathComponent("covers"))
    }

    override func tearDown() async throws {
        GuestTripsStore.clear()
        if !savedTrips.isEmpty { GuestTripsStore.save(savedTrips) }
        try? FileManager.default.removeItem(at: root)
    }

    func testEditingASampleSavesTheSamplesAndTheChange() async throws {
        let sample = Trip.samples[1]
        let start = TripDayRecord.date(from: "2026-12-01")!
        let end = TripDayRecord.date(from: "2026-12-03")!
        let record = try await backing.update(sample, title: "Barcelona, finally", destination: "Barcelona", startDate: start, endDate: end)
        XCTAssertEqual(record.title, "Barcelona, finally")
        XCTAssertEqual(record.dayCount, 3)
        let saved = GuestTripsStore.load()
        XCTAssertEqual(saved.count, Trip.samples.count, "All samples are kept once one is edited")
        XCTAssertEqual(saved.first { $0.id == sample.id }?.days, 3)
    }

    func testChangingDatesResizesTheDaysAndKeepsStops() async throws {
        let trip = Trip.samples[0]
        let start = TripDayRecord.date(from: "2026-12-01")!
        _ = try await backing.update(trip, title: trip.title, destination: trip.destination, startDate: start,
                                     endDate: Calendar.current.date(byAdding: .day, value: 4, to: start)!)
        let days = try await backing.server.days(tripID: trip.id)
        XCTAssertEqual(days.count, 5)
        let lastDay = days.max { $0.dayIndex < $1.dayIndex }!
        _ = try await backing.server.addPlace(tripID: trip.id, body: ["name": .string("Late stop"), "day_id": .optional(lastDay.id)])

        _ = try await backing.update(trip, title: trip.title, destination: trip.destination, startDate: start,
                                     endDate: Calendar.current.date(byAdding: .day, value: 1, to: start)!)
        let shorter = try await backing.server.days(tripID: trip.id)
        XCTAssertEqual(shorter.map(\.date), ["2026-12-01", "2026-12-02"])
        let places = try await backing.server.places(tripID: trip.id)
        XCTAssertEqual(places.first?.name, "Late stop")
        XCTAssertNil(places.first?.dayId, "A stop on a removed day moves to Ideas")
    }

    func testNotesCoverAndDelete() async throws {
        let trip = Trip.samples[2]
        let noted = try await backing.updateNotes(trip, notes: "Bring the rail pass")
        XCTAssertEqual(noted.notes, "Bring the rail pass")
        let cover = try await backing.updateCover(trip, imageData: Data([0xFF, 0xD8, 0xFF]))
        XCTAssertTrue(cover?.hasPrefix("file://") == true)
        try await backing.delete(trip)
        let remaining = try await backing.load()
        XCTAssertFalse(remaining.contains { $0.id == trip.id })
    }
}
