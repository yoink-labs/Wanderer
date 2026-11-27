import Photos

enum PhotoTravelImport {
    struct Destination: Hashable {
        let country: String
        var city = ""
        var region = ""
    }

    struct Result: Sendable {
        let visits: [TravelVisit]
        let matched: Int
        let scanned: Int
    }

    static func scan() async throws -> Result {
        let worker = Task.detached(priority: .userInitiated) {
            try scanLibrary()
        }
        return try await withTaskCancellationHandler {
            try await worker.value
        } onCancel: {
            worker.cancel()
        }
    }

    private static func scanLibrary() throws -> Result {
        let options = PHFetchOptions()
        options.includeAssetSourceTypes = [.typeUserLibrary]
        let assets = PHAsset.fetchAssets(with: .image, options: options)
        let today = TravelVisit.calendar.startOfDay(for: Date())
        var days: [Destination: Set<Date>] = [:]
        var matched = 0
        for index in 0..<assets.count {
            try Task.checkCancellation()
            autoreleasepool {
                let asset = assets.object(at: index)
                guard let timestamp = asset.creationDate, let coordinate = asset.location?.coordinate,
                      !asset.mediaSubtypes.contains(.photoScreenshot),
                      let code = CountryAtlas.countryCode(latitude: coordinate.latitude, longitude: coordinate.longitude)
                else { return }
                let day = TravelVisit.calendar.startOfDay(for: timestamp)
                guard day <= today else { return }
                let city = CountryAtlas.nearbyCity(in: code, latitude: coordinate.latitude, longitude: coordinate.longitude)
                let destination = Destination(country: code, city: city?.name ?? "", region: city?.region ?? "")
                days[destination, default: []].insert(day)
                matched += 1
            }
        }
        return Result(visits: visits(from: days), matched: matched, scanned: assets.count)
    }

    static func visits(from days: [Destination: Set<Date>]) -> [TravelVisit] {
        let detailedDays = days.reduce(into: [String: Set<Date>]()) { result, entry in
            if !entry.key.city.isEmpty {
                result[entry.key.country, default: []].formUnion(entry.value)
            }
        }
        let visits = days.flatMap { destination, dates in
            let distinctDates = destination.city.isEmpty
                ? dates.subtracting(detailedDays[destination.country, default: []]) : dates
            var visits: [TravelVisit] = []
            for day in distinctDates.sorted() {
                if let previous = visits.last,
                   TravelVisit.days(from: previous.end, through: day) == 2 {
                    visits[visits.count - 1].end = day
                } else {
                    visits.append(TravelVisit(
                        countryCode: destination.country,
                        city: destination.city,
                        region: destination.region,
                        start: day,
                        end: day
                    ))
                }
            }
            return visits
        }
        return visits.sorted {
            if $0.start != $1.start { return $0.start > $1.start }
            if $0.countryCode != $1.countryCode { return $0.countryCode < $1.countryCode }
            return $0.city.localizedStandardCompare($1.city) == .orderedAscending
        }
    }
}
