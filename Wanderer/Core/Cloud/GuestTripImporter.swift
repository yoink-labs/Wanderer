import Foundation

/// Copies what a guest planned on the device into a trip on their account
/// after they sign in: days' notes, lists, places (kept on the same day
/// number and list), bookings, costs and the checklist. Costs are re-paid by
/// the signed-in person because the local "You" has no account.
enum GuestTripImporter {
    struct Summary: Equatable {
        var places = 0
        var reservations = 0
        var expenses = 0
        var checklist = 0
        var files = 0
    }

    /// Check local files before creating anything in the account.
    static func checkFiles(
        for tripID: UUID,
        local: WandererAPI = LocalTripServer.api(),
        store: LocalTripStore = LocalTripServer.shared.store
    ) async throws {
        for file in try await local.attachments(tripID: tripID) {
            guard await store.canReadFile(storagePath: file.storagePath) else { throw CocoaError(.fileReadNoSuchFile) }
        }
    }

    static func copy(
        localTripID: UUID,
        into tripID: UUID,
        from local: WandererAPI = LocalTripServer.api(),
        to cloud: WandererAPI,
        payer: UUID,
        localStore: LocalTripStore = LocalTripServer.shared.store
    ) async throws -> Summary {
        var summary = Summary()
        let localDays = try await local.days(tripID: localTripID)
        let remoteDays = try await cloud.days(tripID: tripID)
        var dayMap: [UUID: UUID] = [:]
        for day in localDays {
            guard let remote = remoteDays.first(where: { $0.dayIndex == day.dayIndex }) else { continue }
            dayMap[day.id] = remote.id
            if let notes = day.notes, !notes.isEmpty {
                _ = try await cloud.updateDay(tripID: tripID, dayID: remote.id, notes: notes)
            }
        }

        var listMap: [UUID: UUID] = [:]
        for list in try await local.lists(tripID: localTripID) {
            listMap[list.id] = try await cloud.addList(tripID: tripID, title: list.title, position: list.position).id
        }

        var placeMap: [UUID: UUID] = [:]
        for place in try await local.allPlaces(tripID: localTripID) {
            // A promoted suggestion still owns its discussion. Replay it before scheduling.
            let comments = await localStore.commentBodies(tripID: localTripID, placeID: place.id)
            let promote = (place.status ?? "planned") == "planned" && (!comments.isEmpty || (place.myVote ?? 0) != 0)
            var fields: [String: JSONValue] = [
                "day_id": .optional(place.dayId.flatMap { dayMap[$0] }),
                "list_id": .optional(place.listId.flatMap { listMap[$0] }),
                "name": .string(place.name),
                "status": .string(place.status ?? "planned"),
                "tags": .array((place.tags ?? []).map(JSONValue.string)),
                "source": .optional(place.source),
                "recommended_by": .optional(place.recommendedBy),
                "address": .optional(place.address),
                "lat": .optional(place.lat),
                "lng": .optional(place.lng),
                "category": .string(place.category.rawValue),
                "notes": .optional(place.notes),
                "website": .optional(place.website),
                "phone": .optional(place.phone),
                "start_time": .optional(place.startTime),
                "end_time": .optional(place.endTime),
                "position": .integer(place.position)
            ]
            let schedule = fields.filter { ["status", "day_id", "start_time", "end_time"].contains($0.key) }
            if promote {
                fields["status"] = .string("suggested")
                fields["day_id"] = .null
                fields["start_time"] = .null
                fields["end_time"] = .null
            }
            let created = try await cloud.addPlace(tripID: tripID, body: fields)
            if let value = place.myVote, value != 0 {
                _ = try await cloud.votePlace(tripID: tripID, placeID: created.id, value: value)
            }
            for body in comments {
                _ = try await cloud.addPlaceComment(tripID: tripID, placeID: created.id, body: body)
            }
            if promote {
                _ = try await cloud.updatePlace(tripID: tripID, placeID: created.id, body: schedule)
            }
            if let visitedAt = place.visitedAt {
                _ = try await cloud.setPlaceVisited(tripID: tripID, placeID: created.id, visitedAt: visitedAt)
            }
            placeMap[place.id] = created.id
            if (place.status ?? "planned") == "planned" { summary.places += 1 }
        }

        var reservationMap: [UUID: UUID] = [:]
        for reservation in try await local.reservations(tripID: localTripID) {
            reservationMap[reservation.id] = try await cloud.addReservation(tripID: tripID, body: [
                "type": .string(reservation.type.rawValue),
                "title": .string(reservation.title),
                "provider": .optional(reservation.provider),
                "confirmation_code": .optional(reservation.confirmationCode),
                "start_at": .optional(reservation.startAt),
                "end_at": .optional(reservation.endAt),
                "start_location": .optional(reservation.startLocation),
                "end_location": .optional(reservation.endLocation),
                "cost": .optional(reservation.cost),
                "currency": .optional(reservation.currency),
                "notes": .optional(reservation.notes)
            ]).id
            summary.reservations += 1
        }

        var expenseMap: [UUID: UUID] = [:]
        for expense in try await local.expenses(tripID: localTripID) {
            var body: [String: JSONValue] = [
                "title": .string(expense.title),
                "amount": .number(expense.amount),
                "currency": .string(expense.currency),
                "category": .string(expense.category.rawValue),
                "paid_by": .optional(payer),
                "split_with": .array(expense.splitWith.isEmpty ? [] : [.optional(payer)]),
                "split_mode": .string(ExpenseSplitMode.equal.rawValue),
                "spent_at": .string(expense.spentAt),
                "notes": .optional(expense.notes),
                "place_id": .optional(expense.placeId.flatMap { placeMap[$0] }),
                "splits": .array([])
            ]
            if let payments = expense.payers {
                let mapped = payments.map { payment in
                    var mapped = payment
                    if mapped.userId != nil { mapped.userId = payer }
                    return mapped
                }
                mapped.writePayments(to: &body)
            } else if let outside = expense.externalPayer {
                body["paid_by"] = .null
                body["external_payer"] = .string(outside)
            }
            if let ids = expense.reservationIds {
                body["reservation_ids"] = .array(ids.compactMap { reservationMap[$0] }.map { .optional($0) })
            }
            if let subcategory = expense.subcategory { body["subcategory"] = .string(subcategory) }
            expenseMap[expense.id] = try await cloud.addExpense(tripID: tripID, body: body).id
            summary.expenses += 1
        }

        for item in try await local.checklist(tripID: localTripID) {
            let created = try await cloud.addChecklistItem(tripID: tripID, title: item.title, position: item.position)
            if item.isChecked {
                _ = try await cloud.updateChecklistItem(tripID: tripID, itemID: created.id, isChecked: true)
            }
            summary.checklist += 1
        }
        // Files: read the stored bytes on the device and upload them.
        for file in try await local.attachments(tripID: localTripID) {
            guard let data = await localStore.fileData(storagePath: file.storagePath) else { throw CocoaError(.fileReadNoSuchFile) }
            let ids = file.linkedExpenseIds.compactMap { expenseMap[$0] }
            let uploaded = try await cloud.uploadAttachment(
                tripID: tripID,
                data: data,
                fileName: file.name,
                mimeType: file.mimeType ?? "application/octet-stream",
                reservationID: file.reservationId.flatMap { reservationMap[$0] },
                expenseID: ids.first,
                kind: file.kindRaw == nil ? nil : file.kind
            )
            if ids.count > 1 {
                _ = try await cloud.updateAttachment(tripID: tripID, attachmentID: uploaded.id, body: AttachmentRecord.expenseLinks(ids))
            }
            summary.files += 1
        }
        return summary
    }
}
