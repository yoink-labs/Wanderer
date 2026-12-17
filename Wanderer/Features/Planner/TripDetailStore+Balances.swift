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
        let expenseModels = expenses.compactMap { expense in
            SplitMathExpense(expense: expense, splits: expenseSplits.filter { $0.expenseId == expense.id })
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
