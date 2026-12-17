import Foundation

extension TripDetailStore {
    func memberBalances(in currency: String) -> [MemberBalance] {
        let nets = SplitMath.balances(
            in: currency, members: members.map(\.userId),
            expenses: expenses, expenseSplits: expenseSplits, settlements: settlements
        )

        let active = Dictionary(uniqueKeysWithValues: members.map { ($0.userId, $0) })
        return nets.map { id, net in
            let member = active[id]
            return MemberBalance(userId: id, displayName: member?.displayName ?? MemberBalance.formerName(id),
                                 initials: member?.initials ?? "FM", net: net)
        }.sorted { $0.net == $1.net ? $0.userId.uuidString < $1.userId.uuidString : $0.net > $1.net }
    }
}
