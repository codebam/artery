#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Regression tests for scripts/check-versions.sh using synthetic fixtures in
# temporary git repositories. Covers Blood manifest parsing, toolchain parity
# between workspace.blood and flake.nix, missing manual pages, and the Nix
# lexer edge case of a trailing backslash at EOF.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
script="$root/scripts/check-versions.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

pass_count=0
fail_count=0

pass() {
  pass_count=$((pass_count + 1))
  printf 'PASS: %s\n' "$1"
}

fail() {
  fail_count=$((fail_count + 1))
  printf 'FAIL: %s\n' "$1" >&2
  if [ -n "${2:-}" ] && [ -s "$2" ]; then
    sed 's/^/    /' "$2" >&2
  fi
}

# new_repo <name> — create a minimal repository whose version sites all agree,
# so each test only has to mutate the one site it exercises.
new_repo() {
  local dir="$tmp/$1"
  mkdir -p "$dir/apps/artery" "$dir/docs"
  git init -q "$dir"

  cat >"$dir/workspace.blood" <<'EOF'
namespace artery;

Workspace {
    toolchain: "0.0.21"
}
EOF

  cat >"$dir/flake.nix" <<'EOF'
{
  workspaceVersion = "0.13.0";

  bloodToolchain = {
    pname = "blood";
    version = "0.0.21";
  };
}
EOF

  cat >"$dir/apps/artery/package.blood" <<'EOF'
namespace artery;

Package {
    name: "artery"
    version: "0.13.0"
}
EOF

  cat >"$dir/package.json" <<'EOF'
{"name":"artery","version":"0.13.0"}
EOF

  cat >"$dir/package-lock.json" <<'EOF'
{"name":"artery","version":"0.13.0","packages":{"":{"version":"0.13.0"}}}
EOF

  cat >"$dir/docs/viewport.1" <<'EOF'
.TH VIEWPORT 1 "2026-01-01" "viewport 0.13.0" "User Commands"
EOF

  printf '%s\n' "$dir"
}

# run_script <repo> <stdout-file> <stderr-file> — run check-versions.sh with
# <repo> as its working tree and print its exit code.
run_script() {
  local repo="$1" out="$2" err="$3" rc=0
  (cd "$repo" && bash "$script") >"$out" 2>"$err" || rc=$?
  printf '%s\n' "$rc"
}

has_traceback() {
  grep -Eq 'Traceback|IndexError' "$1"
}

# 1. Baseline: a complete agreeing fixture tree exits 0 and says nothing.
repo="$(new_repo valid)"
rc="$(run_script "$repo" "$tmp/valid.out" "$tmp/valid.err")"
if [ "$rc" -eq 0 ] && [ ! -s "$tmp/valid.err" ]; then
  pass "valid fixture tree exits 0 silently"
else
  fail "valid fixture tree exits 0 silently (rc=$rc)" "$tmp/valid.err"
fi

# 2. blood_version reads only the top-level Package field at brace depth 1:
# comments, string literals, and nested dependency manifests that carry their
# own version fields must not be mistaken for the package's version.
repo="$(new_repo nested-version-ignored)"
cat >"$repo/apps/artery/package.blood" <<'EOF'
namespace artery;

// version: "6.6.6"
Package {
    name: "artery"
    description: "documentation mentions version: \"7.7.7\""
    deps: [
        Dep {
            name: "vein"
            version: "9.9.9"
        },
    ]
    version: "0.13.0"
}
EOF
rc="$(run_script "$repo" "$tmp/nested.out" "$tmp/nested.err")"
if [ "$rc" -eq 0 ] && [ ! -s "$tmp/nested.err" ]; then
  pass "blood_version ignores nested, commented, and quoted version fields"
else
  fail "blood_version ignores nested, commented, and quoted version fields (rc=$rc)" "$tmp/nested.err"
fi

# 3. The same fixture with a different top-level version must be read as that
# top-level version (0.12.0), not as the nested 0.13.0 match — so the script
# must report the mismatch rather than silently pass.
repo="$(new_repo nested-version-not-chosen)"
cat >"$repo/apps/artery/package.blood" <<'EOF'
namespace artery;

Package {
    name: "artery"
    deps: [
        Dep {
            name: "vein"
            version: "0.13.0"
        },
    ]
    version: "0.12.0"
}
EOF
rc="$(run_script "$repo" "$tmp/nested-choice.out" "$tmp/nested-choice.err")"
if [ "$rc" -eq 1 ] && grep -qF 'apps/artery/package.blood is 0.12.0' "$tmp/nested-choice.err"; then
  pass "blood_version selects top-level version over nested dependency version"
else
  fail "blood_version selects top-level version over nested dependency version (rc=$rc)" "$tmp/nested-choice.err"
fi

# 4. workspace.blood's toolchain must equal flake.nix's bloodToolchain version.
repo="$(new_repo toolchain-mismatch)"
cat >"$repo/workspace.blood" <<'EOF'
namespace artery;

Workspace {
    toolchain: "0.0.20"
}
EOF
rc="$(run_script "$repo" "$tmp/toolchain.out" "$tmp/toolchain.err")"
if [ "$rc" -eq 1 ] \
  && grep -qF 'check-versions: workspace.blood (toolchain) is 0.0.20, flake.nix (bloodToolchain.version) is 0.0.21' "$tmp/toolchain.err" \
  && ! has_traceback "$tmp/toolchain.err"; then
  pass "workspace.blood toolchain mismatch against flake.nix exits 1 naming both values"
else
  fail "workspace.blood toolchain mismatch against flake.nix exits 1 naming both values (rc=$rc)" "$tmp/toolchain.err"
fi

# 5. An absent bloodToolchain version is also a mismatch, naming it unset.
repo="$(new_repo toolchain-missing-flake)"
cat >"$repo/flake.nix" <<'EOF'
{
  workspaceVersion = "0.13.0";
}
EOF
rc="$(run_script "$repo" "$tmp/toolchain-missing.out" "$tmp/toolchain-missing.err")"
if [ "$rc" -eq 1 ] \
  && grep -qF 'check-versions: workspace.blood (toolchain) is 0.0.21, flake.nix (bloodToolchain.version) is unset' "$tmp/toolchain-missing.err" \
  && ! has_traceback "$tmp/toolchain-missing.err"; then
  pass "missing bloodToolchain version exits 1 naming it unset"
else
  fail "missing bloodToolchain version exits 1 naming it unset (rc=$rc)" "$tmp/toolchain-missing.err"
fi

# 6. A missing docs/viewport.1 must report cleanly (one warning plus the
# ordinary unset check) with no Python traceback.
repo="$(new_repo missing-man)"
rm "$repo/docs/viewport.1"
rc="$(run_script "$repo" "$tmp/missing-man.out" "$tmp/missing-man.err")"
if [ "$rc" -eq 1 ] \
  && [ ! -s "$tmp/missing-man.out" ] \
  && grep -qF 'check-versions: docs/viewport.1:' "$tmp/missing-man.err" \
  && grep -qF 'check-versions: docs/viewport.1 is unset, apps/artery/package.blood is 0.13.0' "$tmp/missing-man.err" \
  && ! has_traceback "$tmp/missing-man.err"; then
  pass "missing docs/viewport.1 warns and fails cleanly without traceback"
else
  fail "missing docs/viewport.1 warns and fails cleanly without traceback (rc=$rc)" "$tmp/missing-man.err"
fi

# 7. When docs/artery.1 is present it is preferred over a missing viewport.1.
repo="$(new_repo artery-man-preferred)"
rm "$repo/docs/viewport.1"
cat >"$repo/docs/artery.1" <<'EOF'
.TH ARTERY 1 "2026-01-01" "artery 0.13.0" "User Commands"
EOF
rc="$(run_script "$repo" "$tmp/artery-man.out" "$tmp/artery-man.err")"
if [ "$rc" -eq 0 ] && [ ! -s "$tmp/artery-man.err" ]; then
  pass "docs/artery.1 is preferred when present with missing docs/viewport.1"
else
  fail "docs/artery.1 is preferred when present with missing docs/viewport.1 (rc=$rc)" "$tmp/artery-man.err"
fi

# 8. The Nix lexer must tolerate a trailing backslash at EOF inside an
# indented string ('') without IndexError, and still find bloodToolchain.
repo="$(new_repo nix-eof-backslash-indented)"
printf "  extraDescription = ''\n    trailing \\" >>"$repo/flake.nix"
rc="$(run_script "$repo" "$tmp/nix-indented.out" "$tmp/nix-indented.err")"
if [ "$rc" -eq 0 ] && [ ! -s "$tmp/nix-indented.err" ] && ! has_traceback "$tmp/nix-indented.err"; then
  pass "Nix lexer tolerates trailing backslash at EOF in an indented string"
else
  fail "Nix lexer tolerates trailing backslash at EOF in an indented string (rc=$rc)" "$tmp/nix-indented.err"
fi

# 9. The same for a double-quoted string ending with a backslash at EOF.
repo="$(new_repo nix-eof-backslash-double)"
printf '  extraDescription = "trailing \\' >>"$repo/flake.nix"
rc="$(run_script "$repo" "$tmp/nix-double.out" "$tmp/nix-double.err")"
if [ "$rc" -eq 0 ] && [ ! -s "$tmp/nix-double.err" ] && ! has_traceback "$tmp/nix-double.err"; then
  pass "Nix lexer tolerates trailing backslash at EOF in a double-quoted string"
else
  fail "Nix lexer tolerates trailing backslash at EOF in a double-quoted string (rc=$rc)" "$tmp/nix-double.err"
fi

printf 'script_check_versions: %d passed, %d failed\n' "$pass_count" "$fail_count"
if [ "$fail_count" -ne 0 ]; then
  exit 1
fi
