#!/usr/bin/env bash
# Builds the release assets from cli/: an npm pack tarball (explicit `files`
# allowlist in package.json), a stable-named copy, SHA-256 files and the
# Homebrew formula.
#   cli/release/package.sh wanderer-cli-vX.Y.Z OUT_DIR
set -euo pipefail
version=$(node -p "require('./cli/release/version.json')")
pkg=$(node -p "require('./cli/package.json').version")
[[ "${1:?Supply a wanderer-cli-vX.Y.Z tag}" == "wanderer-cli-v$version" && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$pkg" == "$version" ]] \
  || { echo "CLI version, package.json version and tag must match" >&2; exit 1; }
out=$(mkdir -p "${2:?Supply an output directory}" && cd "$2" && pwd)
packed=$(cd cli && npm pack --silent --pack-destination "$out")
mv "$out/$packed" "$out/wanderer-cli-$version.tgz"
cp "$out/wanderer-cli-$version.tgz" "$out/wanderer-cli.tgz"
sha=$( (command -v sha256sum >/dev/null && sha256sum "$out/wanderer-cli-$version.tgz" || shasum -a 256 "$out/wanderer-cli-$version.tgz") | cut -d ' ' -f1)
echo "$sha  wanderer-cli-$version.tgz" > "$out/wanderer-cli-$version.tgz.sha256"
echo "$sha  wanderer-cli.tgz" > "$out/wanderer-cli.tgz.sha256"
sed -e "s/@VERSION@/$version/g" -e "s/@SHA256@/$sha/g" cli/release/wanderer.rb.in > "$out/wanderer.rb"
echo "$sha  wanderer-cli-$version.tgz"
