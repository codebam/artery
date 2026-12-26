#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# Refresh data/shell/vendor from node_modules, or check the committed copies.
#
# The shell is a file:// page with no bundler and no network: every <script>
# it names has to exist beside it on disk, and the Nix build and the Arch
# PKGBUILDs all install data/shell with a plain `cp -r`. Third-party browser
# libraries are therefore vendored under data/shell/vendor and committed.
#
# The shell currently vendors none: its motion is written against the platform
# Web Animations API (data/shell/motion.js), so there is nothing to fetch,
# checksum, or licence separately. The list below is the single source of
# truth; keep it empty until a dependency genuinely has to be vendored.
#
# Each entry is "output-file|package-name". Refresh with:
#
#   npm install && npm run vendor
#
# and verify without node_modules:
#
#   scripts/vendor-shell-deps.sh --check
#
# --check verifies each listed file against its committed .sha256, the version
# its own header names, the `version` it assigns itself, and the version
# declared in package.json and package-lock.json. python3 (>= 3.11) parses the
# JSON files; --check names it when it is missing. An empty list needs none of
# that and checks that vendor/ holds no unexpected files.
set -euo pipefail

cd "$(dirname "$0")/.."

vendor_dir=data/shell/vendor

# The vendored shell dependencies, one "output-file|package-name" per entry.
# Empty: the shell ships no third-party browser scripts.
VENDORED=()

# json_string <file> <key>... — the string at that key path in a JSON
# file, or empty (with the reason on stderr) when the file does not
# parse or the path is not a string. `packages ""` reaches the root
# package of a lockfile with no special case, and indentation, key order
# and a missing trailing comma are formatting rather than structure.
json_string() {
  python3 - "$@" <<'PY'
import json
import sys

path, keys = sys.argv[1], sys.argv[2:]
try:
    with open(path, encoding="utf-8") as handle:
        node = json.load(handle)
    for key in keys:
        node = node[key]
except Exception as exc:  # unreadable, unparseable, or an absent key
    print(f"vendor-shell-deps: {path}: {exc}", file=sys.stderr)
    print()
    sys.exit(0)
print(node if isinstance(node, str) else "")
PY
}

check() {
  if [ "${#VENDORED[@]}" -eq 0 ]; then
    echo "vendor-shell-deps: no vendored shell dependencies"
    if [ -d "$vendor_dir" ] && [ -n "$(find "$vendor_dir" -mindepth 1 -maxdepth 1 -print -quit)" ]; then
      echo "vendor-shell-deps: $vendor_dir is not empty but VENDORED lists nothing" >&2
      return 1
    fi
    return 0
  fi

  if ! command -v python3 >/dev/null 2>&1; then
    echo "vendor-shell-deps: python3 is required to parse package.json and package-lock.json" >&2
    exit 1
  fi

  local status=0 entry file package hash_file bundle
  for entry in "${VENDORED[@]}"; do
    IFS='|' read -r file package <<< "$entry"
    bundle="$vendor_dir/$file"
    hash_file="$bundle.sha256"

    sha256sum -c "$hash_file" || status=1

    # The version the committed file says it is: the header block a build
    # stamps at the top of the bundle, and redundantly the `<name>.version`
    # it assigns itself. That assignment is minified, so the identifiers on
    # either side of the `=` are whatever the mangler chose for the release,
    # so only the shape is relied on: every `<name>.version="X"` literal in
    # the bundle, all naming the same version.
    local header_version assigned version
    local -a assigned_versions=()
    header_version="$(sed -n 's/^ \* [A-Z][A-Za-z0-9_-]* \([0-9][0-9.]*\)$/\1/p' "$bundle" | head -1)"
    assigned="$(grep -a -o '[A-Za-z_$][A-Za-z0-9_$]*\.version="[^"]*"' "$bundle" \
      | sed 's/.*="\([^"]*\)"$/\1/' | sort -u)" || true
    while IFS= read -r version; do
      [ -n "$version" ] || continue
      assigned_versions+=("$version")
    done <<< "$assigned"
    if [ "${#assigned_versions[@]}" -ne 1 ]; then
      echo "vendor-shell-deps: $file assigns ${#assigned_versions[@]} versions (${assigned_versions[*]:-none}), expected exactly one" >&2
      status=1
    fi
    local assigned_version="${assigned_versions[0]:-}"
    if [ "$header_version" != "$assigned_version" ]; then
      echo "vendor-shell-deps: $file header is ${header_version:-unset}, assigned version is ${assigned_version:-unset}" >&2
      status=1
    fi

    # The version the tree declares the dependency at: the spec in
    # package.json and the version package-lock.json resolved it to. A
    # vendored file newer or older than either is a bump that reached one
    # file and missed the others.
    local declared locked
    declared="$(json_string package.json dependencies "$package")"
    declared="${declared#"${declared%%[0-9]*}"}"
    locked="$(json_string package-lock.json packages "node_modules/$package" version)"
    if [ "$header_version" != "$declared" ]; then
      echo "vendor-shell-deps: $file is ${header_version:-unset}, package.json declares ${declared:-unset}" >&2
      status=1
    fi
    if [ "$header_version" != "$locked" ]; then
      echo "vendor-shell-deps: $file is ${header_version:-unset}, package-lock.json resolved ${locked:-unset}" >&2
      status=1
    fi
  done

  return "$status"
}

case "${1:-}" in
  --check)
    check
    exit 0
    ;;
  -h|--help)
    # The header comment, and only it: the block runs from line 3 to the
    # first line that is not a comment, so it cannot go stale when a
    # sentence is added above `set -euo pipefail`.
    awk 'NR < 3 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
    exit 0
    ;;
  "")
    ;;
  *)
    echo "usage: $0 [--check]" >&2
    exit 2
    ;;
esac

if [ "${#VENDORED[@]}" -eq 0 ]; then
  echo "vendor-shell-deps: no vendored shell dependencies to refresh"
  exit 0
fi

if [ ! -d node_modules ]; then
  echo "node_modules is missing — run 'npm install' first" >&2
  exit 1
fi

mkdir -p "$vendor_dir"
for entry in "${VENDORED[@]}"; do
  IFS='|' read -r file package <<< "$entry"
  if [ ! -d "node_modules/$package" ]; then
    echo "node_modules/$package is missing — run 'npm install' first" >&2
    exit 1
  fi
  version=$(node -p "require('./node_modules/$package/package.json').version")
  # 0644 explicitly: the vendored file is data, not an executable, and a source
  # checkout with a laxer umask must not be able to change that in the commit.
  install -m 0644 "node_modules/$package/dist/$file" "$vendor_dir/$file"
  sha256sum "$vendor_dir/$file" > "$vendor_dir/$file.sha256"
  chmod 0644 "$vendor_dir/$file.sha256"
  echo "vendored $package ${version} -> $vendor_dir/$file"
done
