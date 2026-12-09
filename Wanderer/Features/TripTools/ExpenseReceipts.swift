import SwiftUI

/// The first receipt on an expense row as a small thumbnail, with a count
/// when there are more.
struct ExpenseReceiptBadge: View {
    @ObservedObject var files: AttachmentsStore
    let file: AttachmentRecord
    let count: Int

    var body: some View {
        AttachmentThumbnail(files: files, file: file, side: 34)
            .overlay(alignment: .topTrailing) {
                if count > 1 {
                    Text("\(count)")
                        .font(.ligga(.caption2, weight: .bold))
                        .monospacedDigit()
                        .foregroundStyle(WandererTheme.onPrimary)
                        .padding(.horizontal, 5)
                        .frame(minWidth: 18, minHeight: 18)
                        .background(WandererTheme.primaryFill, in: Capsule())
                        .offset(x: 6, y: -6)
                        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
                }
            }
            .accessibilityHidden(true)
    }
}

/// The context-menu entry on an expense row.
struct ExpenseReceiptsMenuItem: View {
    let hasReceipts: Bool
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            Label(hasReceipts ? "Receipts" : "Add receipt", systemImage: "receipt")
        }
    }
}

extension View {
    /// Tapping an expense row (or the VoiceOver action) opens its receipts.
    func opensReceipts(enabled: Bool, count: Int, open: @escaping () -> Void) -> some View {
        contentShape(Rectangle())
            .onTapGesture {
                guard enabled else { return }
                LiggaHaptics.tap()
                open()
            }
            .accessibilityValue(count == 0 ? "" : count.liggaCounted("receipt"))
            .accessibilityAction(named: count == 0 ? "Add receipt" : "Show receipts") {
                if enabled { open() }
            }
    }
}

extension TripDetailStore {
    /// Uploads a receipt picked in the new-expense form once the expense
    /// exists. The expense is already saved, so a failure says so plainly.
    func attachReceipt(_ receipt: PickedFile, to expense: ExpenseRecord) async {
        do {
            try await attachments.upload(
                data: receipt.data,
                fileName: receipt.fileName,
                mimeType: receipt.mimeType,
                expenseID: expense.id,
                kind: .receipt
            )
        } catch {
            errorMessage = "The expense was saved, but the receipt didn't upload: \(error.localizedDescription)"
        }
    }
}

/// "Receipt" in the new-expense form: pick one before saving; it uploads
/// once the expense exists. Picks are resized and size-checked here, so an
/// oversized file is refused before the expense is saved.
struct ExpenseReceiptCard: View {
    @Binding var receipt: PickedFile?

    @State private var source: FilePickSource?
    @State private var errorText: String?

    var body: some View {
        TripToolFormCard {
            Text("Receipt")
                .font(.ligga(.subheadline, weight: .semibold))
                .foregroundStyle(WandererTheme.muted)
            if let receipt {
                HStack(spacing: 12) {
                    Image(systemName: receipt.mimeType.hasPrefix("image/") ? "photo" : "doc.text")
                        .font(.ligga(.subheadline, weight: .semibold))
                        .foregroundStyle(WandererTheme.muted)
                        .frame(width: 24)
                        .accessibilityHidden(true)
                    Text(receipt.fileName)
                        .font(.ligga(.body, weight: .medium))
                        .foregroundStyle(WandererTheme.ink)
                        .lineLimit(2)
                        .truncationMode(.middle)
                    Spacer(minLength: 6)
                    Button {
                        self.receipt = nil
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.ligga(.title3))
                            .foregroundStyle(WandererTheme.muted)
                            .frame(minWidth: WandererTheme.minimumTarget, minHeight: WandererTheme.minimumTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Remove receipt")
                }
            } else {
                Menu {
                    FileSourceMenuItems { source = $0 }
                } label: {
                    TripToolSecondaryLabel(title: "Add receipt", icon: "receipt")
                }
                .accessibilityIdentifier("expense-add-receipt")
                Text("A photo or PDF up to 10 MB. Everyone on the trip can see it.")
                    .font(.ligga(.caption))
                    .foregroundStyle(WandererTheme.muted)
            }
        }
        .fileSources($source) { file in
            receipt = file
        } onError: { message in
            errorText = message
        }
        .alert("Something went wrong", isPresented: Binding(
            get: { errorText != nil },
            set: { if !$0 { errorText = nil } }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(errorText ?? "")
        }
    }
}
