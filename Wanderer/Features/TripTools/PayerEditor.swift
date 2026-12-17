import SwiftUI

struct PayerDraft: Identifiable {
    let id = UUID()
    var member: UUID?
    var name = ""
    var amount = ""
}

struct PayerEditor: View {
    @Binding var payers: [PayerDraft]
    @Binding var asPaid: Bool
    let members: [TripMemberProfile]
    let memberName: (UUID) -> String
    let remainder: Double
    let resolvedCurrency: String

    private var outsideOnly: Bool { payers.allSatisfy { $0.member == nil } }

    var body: some View {
        TripToolFormCard {
            Text("Paid by")
                .font(.ligga(.subheadline, weight: .semibold))
                .foregroundStyle(WandererTheme.muted)
            ForEach($payers) { $row in
                let id = row.id
                let first = id == payers.first?.id
                HStack {
                    Picker("Payer", selection: $row.member) {
                        ForEach(members) { member in
                            Text(memberName(member.userId)).tag(Optional(member.userId))
                        }
                        Text("Someone else…").tag(UUID?.none)
                    }
                    .labelsHidden()
                    Spacer(minLength: 4)
                    if payers.count > 1 {
                        if first {
                            VStack(alignment: .trailing) {
                                Text("Remainder").font(.ligga(.caption)).foregroundStyle(WandererTheme.muted)
                                Text(TripToolsFormat.money(remainder, code: resolvedCurrency)).monospacedDigit()
                            }
                        } else {
                            TextField("0.00", text: $row.amount)
                                .keyboardType(.decimalPad)
                                .multilineTextAlignment(.trailing)
                                .frame(minWidth: 68, maxWidth: 112, minHeight: 44)
                                .accessibilityLabel("Amount paid in \(resolvedCurrency)")
                        }
                        Button {
                            payers.removeAll { $0.id == id }
                        } label: {
                            Image(systemName: "minus.circle").frame(width: 44, height: 44)
                        }
                        .accessibilityLabel("Remove payer")
                    }
                }
                if row.member == nil {
                    TextField("Name or organization", text: $row.name)
                        .frame(minHeight: 44)
                        .accessibilityLabel("Outside payer")
                }
            }
            if !outsideOnly && members.count > 1 {
                Toggle("Each payer covers what they paid", isOn: $asPaid)
            }
            if payers.count < 50 {
                Button {
                    let next = members.first { member in !payers.contains { $0.member == member.userId } }
                    payers.append(PayerDraft(member: next?.userId))
                } label: {
                    Label("Add payer", systemImage: "plus").frame(minHeight: 44)
                }
            }
        }
    }
}
