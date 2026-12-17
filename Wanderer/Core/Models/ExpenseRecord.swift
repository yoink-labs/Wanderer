import Foundation

struct ExpensePayer: Codable, Hashable {
    var userId: UUID?
    var externalPayer: String?
    var amount: Double

    var payment: JSONValue {
        var fields: [String: JSONValue] = ["amount": .number(amount)]
        if let userId { fields["user_id"] = .optional(userId) }
        else { fields["external_payer"] = .optional(externalPayer) }
        return .object(fields)
    }

    enum CodingKeys: String, CodingKey {
        case userId = "user_id"
        case externalPayer = "external_payer"
        case amount
    }
}

struct ExpenseRecord: Codable, Identifiable, Hashable {
    let id: UUID
    let tripId: UUID
    var title: String
    var amount: Double
    var currency: String
    var category: ExpenseCategory
    var paidBy: UUID?
    var payers: [ExpensePayer]?
    var externalPayer: String?
    var reimbursement: String?
    var passenger: String?
    var passengerId: UUID?
    var subcategory: String?
    var reservationIds: [UUID]?
    var splitWith: [UUID]
    var splitMode: ExpenseSplitMode
    var spentAt: String
    var notes: String?
    var placeId: UUID?

    enum CodingKeys: String, CodingKey {
        case id
        case tripId = "trip_id"
        case title
        case amount
        case currency
        case category
        case paidBy = "paid_by"
        case payers, reimbursement, subcategory, passenger
        case passengerId = "passenger_id"
        case externalPayer = "external_payer"
        case reservationIds = "reservation_ids"
        case splitWith = "split_with"
        case splitMode = "split_mode"
        case spentAt = "spent_at"
        case notes
        case placeId = "place_id"
    }
}

struct ExpenseSplitRecord: Codable, Identifiable, Hashable {
    let id: UUID
    let tripId: UUID
    let expenseId: UUID
    let userId: UUID
    var amount: Double
    var weight: Double?

    enum CodingKeys: String, CodingKey {
        case id
        case tripId = "trip_id"
        case expenseId = "expense_id"
        case userId = "user_id"
        case amount
        case weight
    }
}

extension Array where Element == ExpensePayer {
    func writePayments(to body: inout [String: JSONValue]) {
        if count > 1 {
            body["paid_by"] = .null
            body["payers"] = .array(map(\.payment))
        } else if let outside = first?.externalPayer {
            body["paid_by"] = .null
            body["external_payer"] = .string(outside)
        } else if let member = first?.userId {
            body["paid_by"] = .optional(member)
        }
    }
}
