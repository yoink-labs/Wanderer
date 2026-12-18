import Foundation

/// An in-process stand-in for the Wanderer Worker, used for guest trips.
///
/// It speaks the same REST routes the API client sends (`/v1/trips/:id/...`)
/// and keeps each trip's rows as JSON on the device, so a guest can plan a
/// whole trip (days, places, lists, bookings, costs, checklist) offline with
/// exactly the code paths a signed-in person uses. Nothing here touches the
/// network.
struct LocalTripServer: URLSessioning {
    let store: LocalTripStore

    static let shared = LocalTripServer(store: LocalTripStore(directory: LocalTripStore.defaultDirectory))
    static let baseURL = URL(string: "https://local.wanderer.invalid")!

    /// API client wired to the local server. The token is a fixed placeholder:
    /// the local server has a single, implicit user.
    static func api(_ server: LocalTripServer = .shared) -> WandererAPI {
        WandererAPI(baseURL: baseURL, auth: APIAuth { "local" }, session: server)
    }

    func data(for request: URLRequest) async throws -> (Data, URLResponse) {
        let method = request.httpMethod ?? "GET"
        let parts = request.url?.path.split(separator: "/").map(String.init) ?? []
        var body: Any?
        if let data = request.httpBody, !data.isEmpty {
            body = try? JSONSerialization.jsonObject(with: data)
        }
        let (status, payload): (Int, Any)
        if parts.count >= 4, parts[3] == "attachments" {
            (status, payload) = await store.handleAttachment(
                method: method,
                parts: parts,
                data: request.httpBody ?? Data(),
                fileName: request.value(forHTTPHeaderField: "x-file-name"),
                mimeType: request.value(forHTTPHeaderField: "content-type"),
                links: [
                    "reservation_id": request.value(forHTTPHeaderField: "x-reservation-id"),
                    "expense_id": request.value(forHTTPHeaderField: "x-expense-id"),
                    "place_id": request.value(forHTTPHeaderField: "x-place-id"),
                    "kind": request.value(forHTTPHeaderField: "x-kind"),
                    "note": request.value(forHTTPHeaderField: "x-note")
                ],
                body: body as? [String: Any]
            )
        } else {
            let query = request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems }
            (status, payload) = await store.handle(method: method, parts: parts, body: body, query: query ?? [])
        }
        let data = try JSONSerialization.data(withJSONObject: payload, options: [.fragmentsAllowed])
        let response = HTTPURLResponse(
            url: request.url ?? Self.baseURL,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["content-type": "application/json"]
        )!
        return (data, response)
    }
}

/// File-backed rows for local trips: one JSON document per trip, holding a
/// list of rows per collection.
actor LocalTripStore {
    typealias Row = [String: Any]

    static var defaultDirectory: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("local-trips", isDirectory: true)
    }

    /// The one local person. Stable so expenses and splits keep pointing at
    /// the same member across launches.
    static let localUserID = "00000000-0000-4000-8000-00000000a11e"

    static let collections: Set<String> = [
        "days", "places", "lists", "reservations", "expenses",
        "expense-splits", "settlements", "checklist"
    ]

    private let directory: URL
    private var cache: [String: [String: [Row]]] = [:]

    init(directory: URL) {
        self.directory = directory
    }

    // MARK: Routing

    func handle(method: String, parts: [String], body: Any?, query: [URLQueryItem] = []) -> (Int, Any) {
        if parts == ["v1", "me"] {
            return (200, localProfile())
        }
        guard parts.count >= 3, parts[0] == "v1", parts[1] == "trips" else {
            return notFound()
        }
        let tripID = parts[2].lowercased()

        if parts.count == 3 {
            guard method == "PATCH" else { return notFound() }
            return (200, patchTrip(tripID, body as? Row ?? [:]))
        }

        let collection = parts[3]
        if collection == "members" {
            return (200, [localMember()])
        }
        guard Self.collections.contains(collection) else { return notFound() }

        var body = body
        if collection == "places" {
            if parts.count >= 6 {
                return interact(tripID, method, parts, body as? Row ?? [:])
            }
            if method == "GET" {
                func param(_ key: String) -> String? { query.first { $0.name == key }?.value }
                let status = param("status") ?? "planned"
                let places = sorted(rows(tripID, collection), collection).map {
                    defaults(for: collection).merging($0) { _, new in new }
                }.filter { status == "all" || $0["status"] as? String == status }
                let offset = max(0, Int(param("offset") ?? "") ?? 0)
                let limit = max(0, Int(param("limit") ?? "") ?? places.count)
                return (200, Array(places.dropFirst(offset).prefix(limit)))
            }
            if method == "POST" || method == "PATCH" {
                let input = body as? [Row] ?? [body as? Row ?? [:]]
                var clean: [Row] = []
                let invalid = (400, ["error": ["code": "invalid_place", "message": "Check the status, day and tags."]])
                for var row in input {
                    let old = parts.count == 5 ? rows(tripID, collection).first { $0["id"] as? String == parts[4].lowercased() } : nil
                    let status = row["status"] ?? old?["status"] ?? "planned"
                    guard let value = status as? String, ["planned", "suggested", "maybe", "dismissed"].contains(value)
                    else { return invalid }
                    if value != "planned" {
                        // An explicit conflicting day is invalid. Drop the old schedule on demotion.
                        if let day = row["day_id"], !(day is NSNull) { return invalid }
                        row["day_id"] = NSNull()
                        row["start_time"] = NSNull()
                        row["end_time"] = NSNull()
                    } else if row["status"] != nil, (row["day_id"] ?? old?["day_id"] ?? NSNull()) is NSNull {
                        row["start_time"] = NSNull()
                        row["end_time"] = NSNull()
                    }
                    if let raw = row["tags"] {
                        guard let tags = raw as? [String], tags.count <= 20 else { return invalid }
                        let normalized = tags.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                        guard normalized.allSatisfy({ (1...64).contains($0.utf16.count) }) else { return invalid }
                        row["tags"] = Set(normalized).sorted()
                    }
                    clean.append(row)
                }
                if body is [Row] { body = clean } else { body = clean.first }
            }
        }
        switch (method, parts.count) {
        case ("GET", 4):
            return (200, sorted(rows(tripID, collection), collection))
        case ("POST", 4):
            if let array = body as? [Row] {
                return (201, array.map { insert(tripID, collection, $0) })
            }
            return (201, insert(tripID, collection, body as? Row ?? [:]))
        case ("PATCH", 5):
            guard let row = update(tripID, collection, id: parts[4], with: body as? Row ?? [:]) else {
                return notFound()
            }
            return (200, row)
        case ("DELETE", 5):
            delete(tripID, collection, id: parts[4])
            return (200, ["ok": true])
        default:
            return notFound()
        }
    }

    func commentBodies(tripID: UUID, placeID: UUID) -> [String] {
        rows(tripID.uuidString.lowercased(), "comments").compactMap { row in
            guard row["place_id"] as? String == placeID.uuidString.lowercased() else { return nil }
            return row["body"] as? String
        }
    }

    private func interact(_ trip: String, _ method: String, _ parts: [String], _ body: Row) -> (Int, Any) {
        let id = parts[4].lowercased()
        var doc = document(trip)
        guard var places = doc["places"], let index = places.firstIndex(where: { $0["id"] as? String == id }),
              let status = places[index]["status"] as? String,
              ["suggested", "maybe", "dismissed"].contains(status) else { return notFound() }
        let invalid = (400, ["error": ["code": "invalid_input", "message": "Check your vote or comment."]])
        var comments = doc["comments"] ?? []
        var result: Row
        switch (method, parts[5], parts.count) {
        case ("PUT", "vote", 6):
            guard let value = body["value"] as? Int, (-1...1).contains(value) else { return invalid }
            result = ["upvotes": max(value, 0), "downvotes": max(-value, 0), "my_vote": value, "score": value]
            places[index].merge(result) { _, new in new }
            result["place_id"] = id
        case ("GET", "comments", 6):
            return (200, comments.filter { $0["place_id"] as? String == id })
        case ("POST", "comments", 6):
            guard let text = (body["body"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  (1...2000).contains(text.unicodeScalars.count) else { return invalid }
            let now = Self.now()
            result = ["id": UUID().uuidString.lowercased(), "trip_id": trip, "place_id": id,
                      "user_id": Self.localUserID, "author_name": "You", "body": text,
                      "created_at": now, "updated_at": now]
            comments.append(result)
        case ("DELETE", "comments", 7):
            guard let i = comments.firstIndex(where: {
                $0["place_id"] as? String == id && $0["id"] as? String == parts[6].lowercased()
            }) else { return notFound() }
            comments.remove(at: i)
            result = ["deleted": true]
        default: return notFound()
        }
        places[index]["comment_count"] = comments.filter { $0["place_id"] as? String == id }.count
        doc["comments"] = comments
        doc["places"] = places
        save(trip, doc)
        return (method == "POST" ? 201 : 200, result)
    }

    // MARK: Files

    /// Same limit as the Worker, so a guest file always fits after sign-in.
    static let uploadLimitBytes = 10_000_000

    private var filesDirectory: URL { directory.appendingPathComponent("files", isDirectory: true) }

    /// Guest trip files live on the device. `storage_path` is relative to the
    /// files folder, and `/url` returns a file URL that Quick Look can open.
    func handleAttachment(
        method: String,
        parts: [String],
        data: Data,
        fileName: String?,
        mimeType: String?,
        links: [String: String?] = [:],
        body: Row? = nil
    ) -> (Int, Any) {
        let tripID = parts[2].lowercased()
        switch (method, parts.count) {
        case ("GET", 4):
            let rows = (document(tripID)["attachments"] ?? [])
                .sorted { ($0["created_at"] as? String ?? "") > ($1["created_at"] as? String ?? "") }
            return (200, rows)
        case ("POST", 4):
            guard !data.isEmpty else {
                return (400, ["error": ["code": "empty_file", "message": "That file is empty."]])
            }
            guard data.count <= Self.uploadLimitBytes else {
                return (413, ["error": ["code": "file_too_large", "message": "Files can be up to 10 MB."]])
            }
            let id = UUID().uuidString.lowercased()
            let name = Self.safeFileName(fileName ?? "file")
            let relative = "\(tripID)/\(id)-\(name)"
            let url = filesDirectory.appendingPathComponent(relative)
            do {
                try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            } catch {
                return (500, ["error": ["code": "write_failed", "message": "Couldn't save that file on this phone."]])
            }
            var row: Row = [
                "id": id, "trip_id": tripID, "reservation_id": NSNull(), "place_id": NSNull(),
                "expense_id": NSNull(), "kind": AttachmentKind.document.rawValue, "note": NSNull(),
                "name": fileName ?? name, "storage_path": relative,
                "mime_type": mimeType ?? "application/octet-stream", "size_bytes": data.count,
                "created_by": Self.localUserID, "created_at": Self.now()
            ]
            for (key, value) in links {
                guard let value, !value.isEmpty else { continue }
                row[key] = Self.normalized(value)
            }
            var doc = document(tripID)
            doc["attachments", default: []].append(row)
            save(tripID, doc)
            return (201, row)
        case ("GET", 6) where parts[5] == "url":
            guard let row = attachmentRow(tripID, id: parts[4]), let path = row["storage_path"] as? String else {
                return notFound()
            }
            return (200, ["url": filesDirectory.appendingPathComponent(path).absoluteString])
        case ("PATCH", 5):
            // Relink or change kind, like the Worker's PATCH.
            let editable: Set<String> = ["reservation_id", "place_id", "expense_id", "kind", "note", "name"]
            var doc = document(tripID)
            guard var list = doc["attachments"],
                  let index = list.firstIndex(where: { ($0["id"] as? String)?.lowercased() == parts[4].lowercased() }) else {
                return notFound()
            }
            for (key, value) in body ?? [:] where editable.contains(key) {
                list[index][key] = Self.normalized(value)
            }
            if let ids = body?["expense_ids"] as? [String] {
                Self.setExpenseLinks(ids, on: &list[index])
            } else if body?["expense_id"] != nil {
                list[index].removeValue(forKey: "expense_ids")
            }
            doc["attachments"] = list
            save(tripID, doc)
            return (200, list[index])
        case ("DELETE", 5):
            if let row = attachmentRow(tripID, id: parts[4]), let path = row["storage_path"] as? String {
                try? FileManager.default.removeItem(at: filesDirectory.appendingPathComponent(path))
            }
            var doc = document(tripID)
            doc["attachments"]?.removeAll { ($0["id"] as? String)?.lowercased() == parts[4].lowercased() }
            save(tripID, doc)
            return (200, ["ok": true])
        default:
            return notFound()
        }
    }

    func canReadFile(storagePath: String) -> Bool {
        FileManager.default.isReadableFile(atPath: filesDirectory.appendingPathComponent(storagePath).path)
    }

    /// Raw bytes of a stored guest file, for copying into an account.
    func fileData(storagePath: String) -> Data? {
        try? Data(contentsOf: filesDirectory.appendingPathComponent(storagePath))
    }

    private func attachmentRow(_ tripID: String, id: String) -> Row? {
        document(tripID)["attachments"]?.first { ($0["id"] as? String)?.lowercased() == id.lowercased() }
    }

    /// Keeps a file name readable but path-safe.
    static func safeFileName(_ name: String) -> String {
        let cleaned = name
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: "\\", with: "-")
            .replacingOccurrences(of: "..", with: ".")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned.isEmpty ? "file" : String(cleaned.prefix(120))
    }

    // MARK: Rows

    private func rows(_ tripID: String, _ collection: String) -> [Row] {
        if collection == "days", document(tripID)["days"]?.isEmpty ?? true {
            seedDays(tripID)
        }
        return document(tripID)[collection] ?? []
    }

    private func insert(_ tripID: String, _ collection: String, _ input: Row) -> Row {
        var row = defaults(for: collection)
        for (key, value) in input where key != "splits" {
            row[key] = Self.normalized(value)
        }
        row["id"] = (input["id"] as? String)?.lowercased() ?? UUID().uuidString.lowercased()
        row["trip_id"] = tripID
        row["created_at"] = Self.now()
        var doc = document(tripID)
        doc[collection, default: []].append(row)

        // Expenses carry their splits in the same request, like the Worker.
        if collection == "expenses", let splits = input["splits"] as? [Row] {
            for split in splits {
                var splitRow: Row = ["weight": NSNull()]
                for (key, value) in split { splitRow[key] = Self.normalized(value) }
                splitRow["id"] = UUID().uuidString.lowercased()
                splitRow["trip_id"] = tripID
                splitRow["expense_id"] = row["id"]
                doc["expense-splits", default: []].append(splitRow)
            }
        }
        save(tripID, doc)
        return row
    }

    private func update(_ tripID: String, _ collection: String, id: String, with changes: Row) -> Row? {
        var doc = document(tripID)
        var list = doc[collection] ?? []
        guard let index = list.firstIndex(where: { ($0["id"] as? String)?.lowercased() == id.lowercased() }) else {
            return nil
        }
        for (key, value) in changes {
            list[index][key] = Self.normalized(value)
        }
        doc[collection] = list
        save(tripID, doc)
        return list[index]
    }

    private func delete(_ tripID: String, _ collection: String, id: String) {
        let key = id.lowercased()
        var doc = document(tripID)
        doc[collection]?.removeAll { ($0["id"] as? String)?.lowercased() == key }

        switch collection {
        case "places":
            doc["comments"]?.removeAll { $0["place_id"] as? String == key }
        case "days":
            // Deleting a day unschedules its places instead of losing them.
            doc["places"] = doc["places"]?.map { place in
                var place = place
                if (place["day_id"] as? String)?.lowercased() == key { place["day_id"] = NSNull() }
                return place
            }
        case "lists":
            doc["places"] = doc["places"]?.map { place in
                var place = place
                if (place["list_id"] as? String)?.lowercased() == key { place["list_id"] = NSNull() }
                return place
            }
        case "expenses":
            doc["expense-splits"]?.removeAll { ($0["expense_id"] as? String)?.lowercased() == key }
            doc["attachments"] = Self.unlinking(doc["attachments"], field: "expense_id", id: key)
        case "reservations":
            doc["expenses"] = doc["expenses"]?.map { expense in
                var expense = expense
                if let ids = expense["reservation_ids"] as? [String] {
                    expense["reservation_ids"] = ids.filter { $0.lowercased() != key }
                }
                return expense
            }
            doc["attachments"] = Self.unlinking(doc["attachments"], field: "reservation_id", id: key)
        default:
            break
        }
        save(tripID, doc)
    }

    private func sorted(_ rows: [Row], _ collection: String) -> [Row] {
        let key: String
        switch collection {
        case "days": key = "day_index"
        case "reservations": key = "start_at"
        case "expenses": key = "spent_at"
        default: key = "position"
        }
        return rows.sorted { lhs, rhs in
            switch (lhs[key], rhs[key]) {
            case let (a as Int, b as Int): return a < b
            case let (a as Double, b as Double): return a < b
            case let (a as String, b as String): return a < b
            case (is NSNull, _), (nil, _): return false
            default: return true
            }
        }
    }

    private func defaults(for collection: String) -> Row {
        switch collection {
        case "places":
            return ["upvotes": 0, "downvotes": 0, "score": 0, "my_vote": 0, "comment_count": 0,
                    "status": "planned", "tags": [String](), "day_id": NSNull(), "list_id": NSNull(), "category": "sight", "position": 0, "visited_at": NSNull()]
        case "lists", "checklist":
            return ["position": 0, "is_checked": false]
        case "reservations":
            return ["type": "other", "currency": "USD"]
        case "expenses":
            return [
                "currency": "USD", "category": "other", "paid_by": Self.localUserID,
                "split_with": [Self.localUserID], "split_mode": "equal",
                "spent_at": String(Self.now().prefix(10)), "notes": NSNull(), "place_id": NSNull()
            ]
        case "settlements":
            return ["currency": "USD", "settled_at": String(Self.now().prefix(10)), "note": NSNull()]
        default:
            return [:]
        }
    }

    /// Days for a trip that has none yet, from the guest trip's date range.
    private func seedDays(_ tripID: String) {
        let known: [Trip] = GuestTripsStore.load() + Trip.samples
        guard let trip = known.first(where: { $0.id.uuidString.lowercased() == tripID }) else { return }
        let start: Date? = TripDayRecord.date(from: trip.startDate)
        var days: [Row] = []
        for index in 0..<max(1, trip.days) {
            var row: Row = ["id": UUID().uuidString.lowercased(), "trip_id": tripID, "day_index": index]
            row["title"] = NSNull()
            row["notes"] = NSNull()
            if let start, let date = Calendar.current.date(byAdding: .day, value: index, to: start) {
                row["date"] = Trip.isoDay(date)
            } else {
                row["date"] = NSNull()
            }
            days.append(row)
        }
        var doc = document(tripID)
        doc["days"] = days
        save(tripID, doc)
    }

    private func patchTrip(_ tripID: String, _ changes: Row) -> Row {
        var trips = GuestTripsStore.load()
        if let index = trips.firstIndex(where: { $0.id.uuidString.lowercased() == tripID }) {
            if let end = changes["end_date"] as? String { trips[index].endDate = end }
            if let notes = changes["notes"] as? String { trips[index].notes = notes }
            GuestTripsStore.save(trips)
        }
        let trip = trips.first { $0.id.uuidString.lowercased() == tripID }
        return [
            "id": tripID,
            "owner_id": Self.localUserID,
            "title": trip?.title ?? "Trip",
            "destination": trip?.destination ?? NSNull(),
            "start_date": trip?.startDate ?? NSNull(),
            "end_date": trip?.endDate ?? NSNull(),
            "currency": "USD",
            "timezone": trip?.timezone ?? TimeZone.current.identifier
        ]
    }

    private func localProfile() -> Row {
        ["id": Self.localUserID, "email": NSNull(), "display_name": "You", "avatar_url": NSNull(),
         "locale": "en", "currency": "USD", "units": "metric"]
    }

    private func localMember() -> Row {
        ["user_id": Self.localUserID, "role": "owner",
         "profiles": ["id": Self.localUserID, "display_name": "You", "email": NSNull()]]
    }

    private func notFound() -> (Int, Any) {
        (404, ["error": ["code": "not_available_offline", "message": "Sign in to use this on a guest trip."]])
    }

    // MARK: Storage

    private func fileURL(_ tripID: String) -> URL {
        directory.appendingPathComponent("\(tripID).json")
    }

    private func document(_ tripID: String) -> [String: [Row]] {
        if let cached = cache[tripID] { return cached }
        guard let data = try? Data(contentsOf: fileURL(tripID)),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: [Row]] else {
            return [:]
        }
        cache[tripID] = object
        return object
    }

    private func save(_ tripID: String, _ doc: [String: [Row]]) {
        cache[tripID] = doc
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let data = try JSONSerialization.data(withJSONObject: doc)
            try data.write(to: fileURL(tripID), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            // Rows stay in memory for this session if the disk write fails.
        }
    }

    /// Everything stored for a trip, for copying into an account on sign-in.
    func snapshot(tripID: UUID) -> [String: [Row]] {
        document(tripID.uuidString.lowercased())
    }

    func removeAll() {
        cache = [:]
        try? FileManager.default.removeItem(at: directory)
    }

    // MARK: Helpers

    private static func setExpenseLinks(_ ids: [String], on file: inout Row) {
        let links = ids.map { $0.lowercased() }
        file["expense_ids"] = links
        file["expense_id"] = links.first as Any? ?? NSNull()
    }

    /// Files outlive the row they were linked to (ON DELETE SET NULL).
    private static func unlinking(_ files: [Row]?, field: String, id: String) -> [Row]? {
        files?.map { file in
            var file = file
            if field == "expense_id", let ids = file["expense_ids"] as? [String] {
                setExpenseLinks(ids.filter { $0.lowercased() != id }, on: &file)
            } else if (file[field] as? String)?.lowercased() == id {
                file[field] = NSNull()
            }
            return file
        }
    }

    /// UUID strings are stored lowercased so lookups never depend on casing.
    private static func normalized(_ value: Any) -> Any {
        if let string = value as? String, string.count == 36, UUID(uuidString: string) != nil {
            return string.lowercased()
        }
        if let array = value as? [Any] {
            return array.map(normalized)
        }
        return value
    }

    private static func now() -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: Date())
    }
}

/// Whether trip content should be read from and written to the device.
enum LocalTrips {
    static var isActive: Bool {
        UserDefaults.standard.bool(forKey: "wanderer.isGuest") && !CloudSession.shared.isSignedIn
    }
}
