#!/usr/bin/env bash
# Creates the GitHub release (or adds missing assets). Assets people already
# installed are never overwritten; a retry must produce identical bytes.
#   cli/release/publish-asset.sh OWNER/REPO TAG FILE...
set -euo pipefail
repo=${1:?repository}
tag=${2:?version tag}
shift 2
[[ $# -gt 0 ]] || { echo "Supply at least one asset" >&2; exit 1; }
if ! gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then
  gh release create "$tag" --repo "$repo" --target main --title "Wanderer CLI ${tag#wanderer-cli-v}" \
    --notes 'Install: `npm install -g https://github.com/yoink-labs/Wanderer/releases/latest/download/wanderer-cli.tgz`, `brew install yoink-labs/tap/wanderer`, or `curl -fsSL https://raw.githubusercontent.com/yoink-labs/Wanderer/main/cli/install.sh | sh`. Then `wanderer login` (or set WANDERER_TOKEN) and `wanderer guide`.'
fi
existing=$(gh release view "$tag" --repo "$repo" --json assets --jq '.assets[].name')
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
for asset in "$@"; do
  name=$(basename "$asset")
  if grep -Fxq "$name" <<<"$existing"; then
    gh release download "$tag" --repo "$repo" --pattern "$name" --dir "$dir"
    cmp "$asset" "$dir/$name"
  else
    gh release upload "$tag" "$asset" --repo "$repo"
  fi
done
