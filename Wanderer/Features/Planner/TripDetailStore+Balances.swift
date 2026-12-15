import Foundation

extension TripDetailStore {
    var totalExpenses: Double {
        expenses.reduce(0) { $0 + $1.amount }
    }

    var expensesByCategory: [(ExpenseCategory, Double)] {
        ExpenseCategory.allCases.compactMap { category in
            let total = expenses.filter { $0.category == category }.reduce(0) { $0 + $1.amount }
            return total > 0 ? (category, total) : nil
        }
    }

    var memberBalances: [MemberBalance] {
        let expenseModels = expenses.map { expense -> SplitMathExpense in
            let splits = expenseSplits.filter { $0.expenseId == expense.id }
            let splitMap: [UUID: Double]
            if splits.isEmpty {
                let participants = Set(expense.splitWith.isEmpty
                    ? [expense.paidBy].compactMap { $0 }
                    : expense.splitWith)
                let share = expense.amount / Double(max(1, participants.count))
                splitMap = Dictionary(uniqueKeysWithValues: participants.map { ($0, share) })
            } else {
                splitMap = Dictionary(uniqueKeysWithValues: splits.map { ($0.userId, $0.amount) })
            }
            return SplitMathExpense(payer: expense.paidBy, amount: expense.amount, splits: splitMap)
        }

        let settlementModels = settlements.map {
            SplitMathSettlement(from: $0.fromUser, to: $0.toUser, amount: $0.amount)
        }

        let nets = SplitMath.balances(
            members: members.map(\.userId),
            expenses: expenseModels,
            settlements: settlementModels
        )

        let active = Dictionary(uniqueKeysWithValues: members.map { ($0.userId, $0) })
        return nets.map { id, net in
            let member = active[id]
            return MemberBalance(userId: id, displayName: member?.displayName ?? MemberBalance.formerName(id),
                                 initials: member?.initials ?? "FM", net: net)
        }.sorted { $0.net == $1.net ? $0.userId.uuidString < $1.userId.uuidString : $0.net > $1.net }
    }
}
