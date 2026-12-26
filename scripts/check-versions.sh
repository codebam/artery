#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# The version is written in more places than a bump remembers, because
# most of them cannot inherit it from apps/artery/package.blood: the
# workspace pin in flake.nix; the toolchain pin in workspace.blood
# (against bloodToolchain's version in flake.nix); package.json and
# package-lock.json, whose two version fields npm writes independently;
# the manual page (docs/artery.1 or docs/viewport.1), which is installed
# as the manual page; and any workspace member manifest under apps/ or
# pkg/ that pins a version of its own. Bump one and miss another and the
# mismatch ships: a package reporting a version no tag was cut from.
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

# check_pair <a_name> <a_val> <b_name> <b_val> — two sites must agree with
# each other (not necessarily with the release version, e.g. toolchain pins).
check_pair() {
  local a_name="$1" a_val="$2" b_name="$3" b_val="$4"
  if [ -z "$a_val" ] || [ -z "$b_val" ] || [ "$a_val" != "$b_val" ]; then
    echo "check-versions: $a_name is ${a_val:-unset}, $b_name is ${b_val:-unset}" >&2
    status=1
  fi
}

# blood_block_fields <kind> <file> — parse Blood source into top-level
# `<key>\t<value>` string fields directly inside the first `Kind { ... }`
# block (depth 1), skipping comments, strings and nested blocks. Emitted
# as Python source via blood_fields_py so each caller shares one parser.
blood_fields_py() {
  cat <<'PY'
import re

def blood_tokens(text):
    """Lex Blood into identifiers, punctuation and string values,
    dropping // line comments and keeping string bodies atomic."""
    tokens = []
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if text.startswith("//", i):
            end = text.find("\n", i)
            i = n if end < 0 else end
        elif c == '"':
            j = i + 1
            buf = []
            while j < n:
                if text[j] == "\\" and j + 1 < n:
                    buf.append(text[j + 1])
                    j += 2
                elif text[j] == '"':
                    j += 1
                    break
                else:
                    buf.append(text[j])
                    j += 1
            tokens.append(("str", "".join(buf)))
            i = j
        elif c.isalpha() or c == "_":
            j = i + 1
            while j < n and (text[j].isalnum() or text[j] == "_"):
                j += 1
            tokens.append(("id", text[i:j]))
            i = j
        elif c in "{}:,":
            tokens.append((c, c))
            i += 1
        else:
            i += 1
    return tokens

def blood_block_strings(text, kind):
    """Fields set to string literals at depth 1 of `kind { ... }`,
    returned as {key: value} in source order (first occurrence wins)."""
    tokens = blood_tokens(text)
    fields = {}
    for i in range(len(tokens) - 1):
        if tokens[i] != ("id", kind) or tokens[i + 1][0] != "{":
            continue
        depth = 0
        j = i + 1
        while j < len(tokens):
            ttype, tval = tokens[j]
            if ttype == "{":
                depth += 1
            elif ttype == "}":
                depth -= 1
                if depth == 0:
                    break
            elif (depth == 1 and ttype == "id"
                  and j + 2 < len(tokens)
                  and tokens[j + 1][0] == ":"
                  and tokens[j + 2][0] == "str"):
                fields.setdefault(tval, tokens[j + 2][1])
            j += 1
        break
    return fields
PY
}

# blood_version <file> — extract `version: "..."` from the top-level
# `Package { ... }` block of a Blood package manifest (ignoring any
# nested or dependency `version:` fields and comments).
blood_version() {
  python3 - "$1" <<PY
$(blood_fields_py)
import sys

path = sys.argv[1]
try:
    with open(path, encoding="utf-8") as fh:
        text = fh.read()
    print(blood_block_strings(text, "Package").get("version", ""))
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
  python3 - <<PY
$(blood_fields_py)
import glob

for path in sorted(glob.glob("apps/*/package.blood") + glob.glob("pkg/*/package.blood")):
    try:
        with open(path, encoding="utf-8") as fh:
            fields = blood_block_strings(fh.read(), "Package")
    except Exception as exc:
        print(f"check-versions: {path}: {exc}", file=sys.stderr)
        continue
    version = fields.get("version", "")
    if not version:
        continue
    print(f"{path}\t{fields.get('name', '')}\t{version}")
PY
}

# workspace_toolchain — extract `toolchain: "..."` from workspace.blood's
# top-level `Workspace { ... }` block.
workspace_toolchain() {
  python3 - <<PY
$(blood_fields_py)
import sys

path = "workspace.blood"
try:
    with open(path, encoding="utf-8") as fh:
        text = fh.read()
    print(blood_block_strings(text, "Workspace").get("toolchain", ""))
except Exception as exc:
    print(f"check-versions: {path}: {exc}", file=sys.stderr)
    print()
PY
}

# flake_toolchain_version — extract `version = "..."` directly inside the
# `bloodToolchain` derivation attrset in flake.nix. Comments and Nix
# indented strings ('' ... '') are dropped and double-quoted strings
# skipped before brace-depth matching, so braces in shell snippets or
# comments cannot throw the block bounds off.
flake_toolchain_version() {
  python3 - <<'PY'
import re
import sys

path = "flake.nix"
try:
    with open(path, encoding="utf-8") as fh:
        text = fh.read()

    out = []
    i, n = 0, len(text)
    while i < n:
        if text.startswith("/*", i):
            end = text.find("*/", i + 2)
            i = n if end < 0 else end + 2
        elif text[i] == "#":
            end = text.find("\n", i)
            i = n if end < 0 else end
        elif text.startswith("''", i):
            i += 2
            while i < n:
                if text.startswith("'''", i):
                    i += 3
                elif text.startswith("''\\", i) and i + 2 < n:
                    i += 3
                elif text.startswith("''", i):
                    i += 2
                    break
                else:
                    i += 1
        elif text[i] == '"':
            j = i + 1
            while j < n:
                if text[j] == "\\" and j + 1 < n:
                    j += 2
                elif text[j] == '"':
                    j += 1
                    break
                else:
                    j += 1
            out.append(text[i:j])
            i = j
        else:
            out.append(text[i])
            i += 1
    stripped = "".join(out)

    # Brace depth at every offset and string spans.
    depth_at = [0] * (len(stripped) + 1)
    spans = []
    depth = 0
    i, n = 0, len(stripped)
    while i < n:
        depth_at[i] = depth
        if stripped[i] == '"':
            j = i + 1
            while j < n:
                depth_at[j] = depth
                if stripped[j] == "\\" and j + 1 < n:
                    depth_at[j + 1] = depth
                    j += 2
                elif stripped[j] == '"':
                    j += 1
                    break
                else:
                    j += 1
            spans.append((i, j))
            i = j
            continue
        if stripped[i] == "{":
            depth += 1
        elif stripped[i] == "}" and depth:
            depth -= 1
        i += 1
    depth_at[n] = depth

    value = ""
    for m in re.finditer(r'(?<![\w.])bloodToolchain\s*=\s*[^{;]*\{', stripped):
        if any(s <= m.start() < e for s, e in spans):
            continue
        open_pos = m.end() - 1
        base_depth = depth_at[open_pos]
        close_pos = None
        for pos in range(open_pos + 1, n):
            if depth_at[pos] == base_depth + 1 and stripped[pos] == "}":
                close_pos = pos
                break
        if close_pos is None:
            continue
        ver_re = re.compile(r'(?<![\w.])version\s*=\s*"([^"]+)"')
        for vm in ver_re.finditer(stripped, open_pos + 1, close_pos):
            if depth_at[vm.start()] == base_depth + 1:
                value = vm.group(1)
                break
        break
    print(value)
except Exception as exc:
    print(f"check-versions: {path}: {exc}", file=sys.stderr)
    print()
PY
}

# man_version [file] — the version the manual page's `.TH` line names in
# its release field (`"viewport 0.13.0"` or `"artery 0.13.0"`), or empty
# (with a warning on stderr, never a traceback) when the page is missing,
# unreadable, or names none. Without an argument, prefers docs/artery.1
# when present and falls back to docs/viewport.1.
man_version() {
  python3 - "$@" <<'PY'
import os
import re
import shlex
import sys

if len(sys.argv) > 1:
    candidates = [sys.argv[1]]
else:
    candidates = ["docs/artery.1", "docs/viewport.1"]

path = next((p for p in candidates if os.path.isfile(p)), candidates[-1])
try:
    with open(path, encoding="utf-8") as fh:
        lines = fh.readlines()
except Exception as exc:
    print(f"check-versions: {path}: {exc}", file=sys.stderr)
    print()
    raise SystemExit(0)

for line in lines:
    if not line.startswith(".TH"):
        continue
    try:
        fields = shlex.split(line)
    except ValueError:
        break
    for field in fields[2:]:
        release = re.match(r"(?:artery|viewport)[ \t]+(v?\d+(?:\.\d+)+)", field, re.IGNORECASE)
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

check_pair "workspace.blood (toolchain)" "$(workspace_toolchain)" \
  "flake.nix (bloodToolchain.version)" "$(flake_toolchain_version)"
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

man_page="docs/viewport.1"
if [ -f docs/artery.1 ]; then
  man_page="docs/artery.1"
fi
check_one "$man_page" "$(man_version "$man_page")"

exit "$status"
