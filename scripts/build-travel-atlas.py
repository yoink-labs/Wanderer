#!/usr/bin/env python3
"""Build Wanderer's offline atlas from Natural Earth v5.1.2 GeoJSON exports.

Pass the 1:50m countries and 1:10m populated places GeoJSON files, in that order.
Source https://github.com/nvkelso/natural-earth-vector/tree/v5.1.2/geojson
License https://www.naturalearthdata.com/about/terms-of-use/ (public domain).
"""
import json
from pathlib import Path
import sys


def features(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))["features"]


def write_rows(path, rows):
    with path.open("w", encoding="utf-8") as output:
        output.write("[\n")
        output.write(",\n".join(json.dumps(row, ensure_ascii=False, separators=(",", ":")) for row in rows))
        output.write("\n]\n")


def build(countries_path, places_path):
    countries = {}
    for feature in features(countries_path):
        properties = feature["properties"]
        code = properties["ISO_A2_EH"]
        if code == "-99":
            code = properties["ADM0_A3"]
        geometry = feature["geometry"]
        polygons = geometry["coordinates"]
        if geometry["type"] == "Polygon":
            polygons = [polygons]
        fields = {"name": properties["NAME"], "region": properties["SUBREGION"]}
        country = countries.setdefault(code, {"code": code, **fields, "polygons": []})
        if properties["ISO_A2"] == code:
            country.update(fields)
        country["polygons"].extend(
            [[[[round(x, 4), round(y, 4)] for x, y in ring] for ring in polygon] for polygon in polygons]
        )

    cities = []
    capital_rank = {}
    for feature in features(places_path):
        place = feature["properties"]
        code = place["ISO_A2"]
        if code not in countries:
            continue
        city = {
            "code": code,
            "name": place["NAME"],
            "region": place["ADM1NAME"] or "",
            "latitude": round(place["LATITUDE"], 4),
            "longitude": round(place["LONGITUDE"], 4),
        }
        cities.append(city)
        if place["ADM0CAP"] == 1 and place["SCALERANK"] < capital_rank.get(code, float("inf")):
            capital_rank[code] = place["SCALERANK"]
            countries[code]["capital"] = {
                key: city[key] for key in ("name", "latitude", "longitude")
            } | {"timezone": place["TIMEZONE"]}

    resources = Path(__file__).resolve().parent.parent / "Wanderer" / "Resources"
    write_rows(resources / "CountryBoundaries.json", countries.values())
    write_rows(resources / "AtlasCities.json", cities)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(f"Usage: {sys.argv[0]} ne_50m_admin_0_countries.geojson ne_10m_populated_places.geojson")
    build(*sys.argv[1:])
