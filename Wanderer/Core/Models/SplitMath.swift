import Foundation

struct SplitMathExpense {
    let payments: [UUID: Double]
    let splits: [UUID: Double]
}

extension SplitMathExpense {
    /// Only trip members' contributions can create debts. Without an explicit
    /// split, each payer bears their own contribution.
    init?(expense: ExpenseRecord, splits: [ExpenseSplitRecord]) {
        guard expense.externalPayer == nil, (expense.reimbursement ?? "none") == "none" else { return nil }
        var paid: [UUID: Double] = [:]
        if let payers = expense.payers {
            for payer in payers {
                if let id = payer.userId { paid[id, default: 0] += payer.amount }
            }
            guard !paid.isEmpty else { return nil }
        } else if let payer = expense.paidBy {
            paid[payer] = expense.amount
        }
        payments = paid
        if !splits.isEmpty {
            self.splits = Dictionary(uniqueKeysWithValues: splits.map { ($0.userId, $0.amount) })
        } else if expense.splitWith.isEmpty {
            self.splits = paid
        } else {
            let total = expense.payers == nil ? expense.amount : paid.values.reduce(0, +)
            let ids = expense.splitWith.reduce(into: [UUID]()) { if !$0.contains($1) { $0.append($1) } }
            self.splits = SplitMath.amounts(total: total, mode: .equal, participants: ids, inputs: [:])
        }
    }
}

struct SplitMathSettlement {
    let from: UUID
    let to: UUID
    let amount: Double
}

enum SplitMath {
    /// Balances and settlements use a single currency, even when spending
    /// summaries can show an estimated conversion of other expenses.
    static func balances(
        in currency: String, members: [UUID], expenses: [ExpenseRecord],
        expenseSplits: [ExpenseSplitRecord], settlements: [SettlementRecord]
    ) -> [UUID: Double] {
        let expenseModels = expenses.filter { $0.currency.uppercased() == currency }.compactMap { expense in
            SplitMathExpense(expense: expense, splits: expenseSplits.filter { $0.expenseId == expense.id })
        }

        let settlementModels = settlements.filter { $0.currency.uppercased() == currency }.map {
            SplitMathSettlement(from: $0.fromUser, to: $0.toUser, amount: $0.amount)
        }

        return balances(
            members: members,
            expenses: expenseModels,
            settlements: settlementModels
        )
    }

    /// Turns a total and per-person inputs into the amount each participant owes.
    static func amounts(
        total: Double,
        mode: ExpenseSplitMode,
        participants: [UUID],
        inputs: [UUID: Double]
    ) -> [UUID: Double] {
        guard !participants.isEmpty, total > 0 else { return [:] }

        if mode == .exact {
            return participants.reduce(into: [:]) { result, id in result[id] = max(0, inputs[id] ?? 0) }
        }

        // Use largest remainders so every cent of member payments is assigned.
        let weights = participants.map { mode == .equal ? 1 : max(0, inputs[$0] ?? 0) }
        let sum = weights.reduce(0, +)
        guard sum > 0, sum.isFinite, let cents = Int(exactly: (total * 100).rounded()) else { return [:] }
        let raw = weights.map { $0 / sum * Double(cents) }
        var shares = raw.map { $0.rounded(.down) }
        let order = raw.indices.sorted { raw[$0] - shares[$0] > raw[$1] - shares[$1] }
        let remaining = Double(cents) - shares.reduce(0, +)
        for index in order.prefix(max(0, Int(remaining))) { shares[index] += 1 }
        return Dictionary(uniqueKeysWithValues: zip(participants, shares.map { $0 / 100 }))
    }

    /// Net balance per member. Positive means the member is owed money.
    static func balances(
        members: [UUID],
        expenses: [SplitMathExpense],
        settlements: [SplitMathSettlement]
    ) -> [UUID: Double] {
        var net: [UUID: Double] = [:]

        for expense in expenses {
            for (userId, amount) in expense.splits {
                net[userId, default: 0] -= amount
            }
            for (payer, amount) in expense.payments {
                net[payer, default: 0] += amount
            }
        }

        for settlement in settlements {
            net[settlement.from, default: 0] += settlement.amount
            net[settlement.to, default: 0] -= settlement.amount
        }

        // Removing trip access does not cancel existing debts or payments.
        for id in members where net[id] == nil { net[id] = 0 }
        return net
    }
}
