import XCTest
@testable import Wanderer

final class SplitMathTests: XCTestCase {
    private let a = UUID()
    private let b = UUID()
    private let c = UUID()

    func testEqualSplit() {
        let amounts = SplitMath.amounts(
            total: 90,
            mode: .equal,
            participants: [a, b, c],
            inputs: [:]
        )
        XCTAssertEqual(amounts[a] ?? 0, 30, accuracy: 0.001)
        XCTAssertEqual(amounts[b] ?? 0, 30, accuracy: 0.001)
        XCTAssertEqual(amounts[c] ?? 0, 30, accuracy: 0.001)
    }

    func testExactSplit() {
        let amounts = SplitMath.amounts(
            total: 90,
            mode: .exact,
            participants: [a, b],
            inputs: [a: 50, b: 40]
        )
        XCTAssertEqual(amounts[a] ?? 0, 50, accuracy: 0.001)
        XCTAssertEqual(amounts[b] ?? 0, 40, accuracy: 0.001)
    }

    func testPercentSplit() {
        let amounts = SplitMath.amounts(
            total: 90,
            mode: .percent,
            participants: [a, b],
            inputs: [a: 50, b: 50]
        )
        XCTAssertEqual(amounts[a] ?? 0, 45, accuracy: 0.001)
        XCTAssertEqual(amounts[b] ?? 0, 45, accuracy: 0.001)
    }

    func testShareSplit() {
        let amounts = SplitMath.amounts(
            total: 90,
            mode: .shares,
            participants: [a, b],
            inputs: [a: 1, b: 2]
        )
        XCTAssertEqual(amounts[a] ?? 0, 30, accuracy: 0.001)
        XCTAssertEqual(amounts[b] ?? 0, 60, accuracy: 0.001)
    }

    func testBalancesAndSettlement() {
        let expenses = [
            SplitMathExpense(
                payments: [a: 90],
                splits: [a: 30, b: 30, c: 30]
            )
        ]
        let settlements = [
            SplitMathSettlement(from: b, to: a, amount: 30)
        ]

        // The payer has left the trip. Their original credit and the payment to them still count.
        let balances = SplitMath.balances(
            members: [b, c],
            expenses: expenses,
            settlements: settlements
        )

        XCTAssertEqual(balances[a] ?? 0, 30, accuracy: 0.001)
        XCTAssertEqual(balances[b] ?? 0, 0, accuracy: 0.001)
        XCTAssertEqual(balances[c] ?? 0, -30, accuracy: 0.001)
    }

    func testOnlyMemberPaymentsCreateDebts() throws {
        let data = """
        {"id":"\(UUID())","trip_id":"\(UUID())","title":"Flights","category":"transport","amount":306.60,
         "currency":"USD","spent_at":"2026-09-30","split_mode":"equal","split_with":["\(a)","\(b)"],
         "payers":[{"user_id":"\(a)","amount":80},{"user_id":"\(b)","amount":26.60},{"external_payer":"Club","amount":200}]}
        """
        var expense = try JSONDecoder().decode(ExpenseRecord.self, from: Data(data.utf8))
        let item = try XCTUnwrap(SplitMathExpense(expense: expense, splits: []))
        var other = expense
        other.currency = "JPY"
        let foreignSettlement = SettlementRecord(
            id: UUID(), tripId: expense.tripId, fromUser: b, toUser: a,
            amount: 1_000, currency: "JPY", settledAt: expense.spentAt, note: nil
        )
        let balances = SplitMath.balances(
            in: "USD", members: [a, b], expenses: [expense, other], expenseSplits: [], settlements: [foreignSettlement]
        )
        XCTAssertEqual(balances[a] ?? 0, 26.70, accuracy: 0.001)
        XCTAssertEqual(balances[b] ?? 0, -26.70, accuracy: 0.001)
        expense.splitWith = []
        XCTAssertEqual(SplitMathExpense(expense: expense, splits: [])?.splits, item.payments)
        expense.reimbursement = "pending"
        XCTAssertNil(SplitMathExpense(expense: expense, splits: []))
    }

    func testSettlementClearsBalance() {
        let expenses = [
            SplitMathExpense(payments: [a: 60], splits: [a: 30, b: 30])
        ]
        let settlements = [
            SplitMathSettlement(from: b, to: a, amount: 30)
        ]
        let balances = SplitMath.balances(
            members: [a, b],
            expenses: expenses,
            settlements: settlements
        )
        XCTAssertEqual(balances[a] ?? 0, 0, accuracy: 0.001)
        XCTAssertEqual(balances[b] ?? 0, 0, accuracy: 0.001)
    }
}
