#!/bin/sh
# Install the Wanderer CLI without sudo, Homebrew or a browser.
#
#   curl -fsSL https://raw.githubusercontent.com/yoink-labs/Wanderer/main/cli/install.sh | sh
#
# Downloads the release tarball, verifies its published SHA-256, unpacks it
# under ~/.local/share/wanderer and links ~/.local/bin/wanderer.
#   WANDERER_VERSION=0.1.0   pin a version (default: latest)
#   WANDERER_PREFIX=DIR      install root (default: ~/.local)
set -eu

repo="https://github.com/yoink-labs/Wanderer/releases"
prefix="${WANDERER_PREFIX:-$HOME/.local}"
share="$prefix/share/wanderer"
bindir="$prefix/bin"

fail() { echo "wanderer install: $*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || fail "Node.js 22.18 or newer is required (https://nodejs.org, or your package manager)."
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)' \
  || fail "Node.js 22.18 or newer is required; found $(node --version)."

if [ -n "${WANDERER_VERSION:-}" ]; then
  case "$WANDERER_VERSION" in *[!0-9.]*|"") fail "WANDERER_VERSION must look like 0.1.0" ;; esac
  url="${WANDERER_DOWNLOAD_URL:-$repo/download/wanderer-cli-v$WANDERER_VERSION/wanderer-cli-$WANDERER_VERSION.tgz}"
else
  url="${WANDERER_DOWNLOAD_URL:-$repo/latest/download/wanderer-cli.tgz}"
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT INT TERM

fetch() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then wget -q "$1" -O "$2"
  else fail "curl or wget is required."; fi
}

echo "Downloading $url" >&2
fetch "$url" "$tmp/wanderer-cli.tgz" || fail "download failed: $url"
fetch "$url.sha256" "$tmp/wanderer-cli.tgz.sha256" || fail "checksum download failed: $url.sha256"

expected=$(awk '{print $1; exit}' "$tmp/wanderer-cli.tgz.sha256")
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum "$tmp/wanderer-cli.tgz" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then actual=$(shasum -a 256 "$tmp/wanderer-cli.tgz" | awk '{print $1}')
else fail "sha256sum or shasum is required to verify the download."; fi
[ -n "$expected" ] && [ "$expected" = "$actual" ] || fail "checksum mismatch (expected $expected, got $actual). Nothing was installed."

mkdir -p "$tmp/unpacked"
tar -xzf "$tmp/wanderer-cli.tgz" -C "$tmp/unpacked"
[ -x "$tmp/unpacked/package/bin/wanderer" ] || fail "the tarball does not contain bin/wanderer."

mkdir -p "$share" "$bindir"
rm -rf "$share.new"
mv "$tmp/unpacked/package" "$share.new"
rm -rf "$share.old"
[ -d "$share/current" ] && mv "$share/current" "$share.old"
mkdir -p "$share"
mv "$share.new" "$share/current"
rm -rf "$share.old"
ln -sf "$share/current/bin/wanderer" "$bindir/wanderer"

echo "Installed $("$bindir/wanderer" --version) to $bindir/wanderer" >&2
case ":$PATH:" in
  *":$bindir:"*) ;;
  *) echo "Add $bindir to your PATH, e.g.: echo 'export PATH=\"$bindir:\$PATH\"' >> ~/.profile" >&2 ;;
esac
echo "Next: set WANDERER_TOKEN, or run 'wanderer login --token-stdin' (bot token) or 'wanderer login --no-open'. Then 'wanderer guide'." >&2
