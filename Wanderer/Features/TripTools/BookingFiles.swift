import SwiftUI

// Files linked to a booking (confirmations, tickets, boarding passes): the
// pieces `ReservationsView` adds to each booking row.

extension TripDetailStore {
    /// Files link to shared bookings only; a private booking has no shared
    /// row for the server to link to.
    func canAttachFiles(to reservation: ReservationRecord) -> Bool {
        supportsLinkedFiles && !isPrivate(reservation)
    }
}

/// The context-menu entry on a booking row.
struct BookingFilesMenuItem: View {
    let hasFiles: Bool
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            Label(hasFiles ? "Files" : "Attach file", systemImage: "paperclip")
        }
    }
}

extension View {
    /// Tapping a booking (or the VoiceOver action) opens its files.
    func opensBookingFiles(enabled: Bool, count: Int, open: @escaping () -> Void) -> some View {
        contentShape(Rectangle())
            .onTapGesture {
                guard enabled else { return }
                LiggaHaptics.tap()
                open()
            }
            .accessibilityValue(count > 0 ? count.liggaCounted("file") : "")
            .accessibilityAction(named: count > 0 ? "Show files" : "Attach file") {
                if enabled { open() }
            }
    }

    /// The files sheet for the booking in `reservation`, when set.
    func bookingFilesSheet(files: AttachmentsStore, for reservation: Binding<ReservationRecord?>) -> some View {
        sheet(item: reservation) { reservation in
            LinkedFilesSheet(files: files, target: .reservation(reservation))
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
    }
}
