import SwiftUI

struct DestinationListsView: View {
    @ObservedObject var store: TravelHistoryStore
    @State private var creating = false
    @State private var name = ""

    var body: some View {
        List {
            NavigationLink {
                DestinationBrowser(store: store, title: "Saved destinations", listID: .saved)
            } label: {
                Label("Saved destinations", systemImage: "bookmark")
            }
            ForEach(store.history.lists ?? []) { list in
                NavigationLink {
                    DestinationBrowser(store: store, title: list.name, listID: .custom(list.id))
                } label: {
                    LabeledContent(list.name, value: list.destinations.count.formatted())
                }
                .swipeActions(allowsFullSwipe: false) {
                    Button("Delete list", systemImage: "trash", role: .destructive) {
                        store.deleteList(list.id)
                    }
                }
            }
            Button("New list", systemImage: "plus") {
                name = ""
                creating = true
            }
            if let error = store.error { Text(error).foregroundStyle(.red) }
        }
        .navigationTitle("Destination lists")
        .navigationBarTitleDisplayMode(.inline)
        .alert("New destination list", isPresented: $creating) {
            TextField("List name", text: $name)
            Button("Create") { store.createList(name) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Open a country in the guide to add it to a list.")
        }
    }
}
