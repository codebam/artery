#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# The version is written in more places than a bump remembers, because
# most of them cannot inherit it from apps/artery/package.blood: the
# workspace pin in flake.nix; package.json and package-lock.json, whose
# two version fields npm writes independently; docs/viewport.1, which is
# installed as the manual page; and any workspace member manifest under
# apps/ or pkg/ that pins a version of its own. Bump one and miss another
# and the mismatch ships: a package reporting a version no tag was cut
# from.
#
#   scripts/check-versions.sh
#
# Exits 0 when every site agrees, 1 naming every place that disagrees.
#
# Every site is read deliberately, not grepped out of context: the JSON
# files are parsed as JSON, so the top-level and root-package fields are
# distinguished from a dependency's `version` line, and a reindented
# file or a field that happens to be last (no trailing comma) cannot aim
# the gate at the wrong string. flake.nix's `workspaceVersion` is read as
# a literal assignment (comments excluded). The manual page's `.TH` line
# is tokenized the way roff quotes it, and its release field read for the
# version it names. Blood package manifests are read for their top-level
# `name:` and `version:` fields. python3 does the parsing; the gate names
# it when it is not present.

set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

if ! command -v python3 >/dev/null 2>&1; then
  echo "check-versions: python3 is required to parse the versioned manifests" >&2
  exit 1
fi

status=0
check_one() {
  local name="$1" found="$2"
  if [ "$found" != "$expected" ]; then
    echo "check-versions: $name is ${found:-unset}, apps/artery/package.blood is $expected" >&2
    status=1
  fi
}

# blood_version <file> — extract `version: "..."` from a Blood package manifest.
blood_version() {
  python3 - "$1" <<'PY'
import re
import sys

path = sys.argv[1]
try:
    text = open(path, encoding="utf-8").read()
    m = re.search(r'(?m)^\s*version:\s*"([^"]+)"', text)
    print(m.group(1) if m else "")
except Exception as exc:
    print(f"check-versions: {path}: {exc}", file=sys.stderr)
    print()
PY
}

# flake_workspace_version — extract `workspaceVersion = "..."` from flake.nix.
flake_workspace_version() {
  python3 - <<'PY'
import re
text = open("flake.nix", encoding="utf-8").read()
m = re.search(r'(?m)^\s*workspaceVersion\s*=\s*"([^"]+)"', text)
print(m.group(1) if m else "")
PY
}

# json_version <file> <key>... — the string at that key path, or empty
# (with the reason on stderr) when the file does not parse or the path
# is not a string. Keys are argv, so the lockfile's root package is
# `packages ""` with no special case, and indent or a missing trailing
# comma is formatting, not structure.
json_version() {
  python3 - "$@" <<'PY'
import json
import sys

path, keys = sys.argv[1], sys.argv[2:]
try:
    with open(path, encoding="utf-8") as fh:
        node = json.load(fh)
    for key in keys:
        node = node[key]
except Exception as exc:  # unreadable, unparseable, or an absent key
    print(f"check-versions: {path}: {exc}", file=sys.stderr)
    print()
    sys.exit(0)
print(node if isinstance(node, str) else "")
PY
}

# blood_manifest_versions — `path<TAB>name<TAB>version` for every
# workspace member manifest under apps/ or pkg/ that pins a version.
# Manifests without a `version:` field inherit the workspace release and
# are not listed.
blood_manifest_versions() {
  python3 - <<'PY'
import glob
import re

for path in sorted(glob.glob("apps/*/package.blood") + glob.glob("pkg/*/package.blood")):
    text = open(path, encoding="utf-8").read()
    version = re.search(r'(?m)^\s*version:\s*"([^"]+)"', text)
    if not version:
        continue
    name = re.search(r'(?m)^\s*name:\s*"([^"]+)"', text)
    print(f"{path}\t{name.group(1) if name else ''}\t{version.group(1)}")
PY
}

# man_version — the version docs/viewport.1's `.TH` line names in its
# release field (`"viewport 0.13.0"`, the fourth field and what `man`
# reports on the header line), or empty when it names none. The page
# ships as `man viewport`, so a bump that misses it ships a manual
# claiming the old release.
man_version() {
  python3 - <<'PY'
import re
import shlex

for line in open("docs/viewport.1", encoding="utf-8"):
    if not line.startswith(".TH"):
        continue
    try:
        fields = shlex.split(line)
    except ValueError:
        break
    for field in fields[2:]:
        release = re.match(r"viewport[ \t]+(v?\d+(?:\.\d+)+)", field)
        if release:
            print(release.group(1).lstrip("v"))
            raise SystemExit(0)
        bare = re.fullmatch(r"v?(\d+(?:\.\d+)+)", field)
        if bare:
            print(bare.group(1))
            raise SystemExit(0)
    break
print()
PY
}

expected="$(blood_version apps/artery/package.blood)"
if [ -z "$expected" ]; then
  echo "check-versions: no version found in apps/artery/package.blood" >&2
  exit 1
fi

check_one "workspace.blood (exists)" "$([ -f workspace.blood ] && echo "$expected" || echo missing)"
check_one "flake.nix (workspaceVersion)" "$(flake_workspace_version)"

# Every workspace member manifest under apps/ and pkg/ that pins a
# version tracks the release. artery_ipc is excluded: it is a standalone
# protocol library that carries its own 0.1.0 version. Manifests that
# omit `version:` inherit the workspace release.
while IFS=$'\t' read -r path name version; do
  [ -n "$path" ] || continue
  case "$name" in
    artery_ipc) continue ;;
  esac
  check_one "$path" "$version"
done < <(blood_manifest_versions)

check_one "package.json" \
  "$(json_version package.json version)"

# package-lock.json carries the project version twice — the top-level
# field and the root package entry — and npm rewrites both on install,
# so either can be left stale by a hand-edit or a partial bump while the
# other still agrees.
check_one "package-lock.json" \
  "$(json_version package-lock.json version)"
check_one "package-lock.json (packages.\"\")" \
  "$(json_version package-lock.json packages "" version)"

check_one "docs/viewport.1" "$(man_version)"

exit "$status"
