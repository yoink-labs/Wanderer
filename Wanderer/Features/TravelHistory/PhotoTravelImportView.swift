import Photos
import SwiftUI

struct PhotoTravelImportView: View {
    @ObservedObject var store: TravelHistoryStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var busy = false
    @State private var blocked = false
    @State private var result: PhotoTravelImport.Result?
    @State private var selected: Set<UUID> = []
    @State private var task: Task<Void, Never>?
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                if let result {
                    Section {
                        ForEach(result.visits) { visit in
                            Toggle(isOn: Binding(
                                get: { selected.contains(visit.id) },
                                set: { enabled in
                                    if enabled { selected.insert(visit.id) }
                                    else { selected.remove(visit.id) }
                                }
                            )) {
                                VStack(alignment: .leading, spacing: 4) {
                                    let country = CountryAtlas.byCode[visit.countryCode]?.displayName ?? visit.countryCode
                                    Text([visit.city, visit.region, country].filter { !$0.isEmpty }.joined(separator: ", "))
                                    Text(visit.dates)
                                        .font(.subheadline)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    } header: {
                        Text("Review suggested visits")
                    } footer: {
                        Text("\(result.matched) of \(result.scanned) photos had a date and a location inside a mapped country or territory. Dates are interpreted in UTC. Consecutive photo days in the same place are grouped together. Cities and regions are suggested from nearby mapped towns. You can edit them after import.")
                    }
                    if result.visits.isEmpty {
                        ContentUnavailableView("No suggested visits", systemImage: "photo", description: Text("Try photos taken with location enabled, or add a visit manually."))
                    }
                } else {
                    Section {
                        Text("Wanderer reads dates and location metadata for photos you allow. It matches locations against a map stored on this device. Photo contents and coordinates are never uploaded.")
                        if busy {
                            ProgressView("Scanning photos…")
                        } else if blocked {
                            Button("Open Settings") {
                                if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                            }
                            Button("Check photo access", action: scan)
                        } else {
                            Button("Scan photos", action: scan)
                        }
                    }
                }
                if let error { Text(error).foregroundStyle(.red) }
            }
            .navigationTitle("Import from Photos")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(result == nil ? "Cancel" : "Done") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if result != nil {
                        Button("Import \(selected.count)") {
                            store.importVisits(result?.visits.filter { selected.contains($0.id) } ?? [])
                            if let message = store.error { error = message }
                            else { dismiss() }
                        }
                        .disabled(selected.isEmpty)
                    }
                }
            }
            .onDisappear { task?.cancel() }
        }
    }

    private func scan() {
        busy = true
        error = nil
        task = Task {
            defer { busy = false }
            var status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
            if status == .notDetermined {
                status = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
            }
            guard !Task.isCancelled else { return }
            guard status == .authorized || status == .limited else {
                blocked = true
                error = "Allow photo access in Settings to scan your library."
                return
            }
            blocked = false
            do {
                let scanned = try await PhotoTravelImport.scan()
                try Task.checkCancellation()
                result = scanned
                selected = Set(scanned.visits.map(\.id))
            } catch is CancellationError {
                return
            } catch {
                self.error = "Couldn't scan your photos. Try again."
            }
        }
    }
}
