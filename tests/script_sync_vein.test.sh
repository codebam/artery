#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Test scripts/sync-vein.sh against a throwaway git repository and a linked
# worktree whose .git entry is a file rather than a directory.
#
# The test pins that a clean sync from a worktree source replaces pkg/vein,
# installs pkg/vein/LICENSE from the upstream LICENSE, and records the exact
# resolved commit in pkg/vein/UPSTREAM_COMMIT. It also checks that bad refs,
# commits missing pkg/vein or LICENSE, bad source paths and a missing source
# argument fail without mutating an existing pkg/vein, that a failed staging
# copy and a failed swap both roll back cleanly, and that no temporary
# directories are left behind on success or failure.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
script="$root/scripts/sync-vein.sh"
if [ ! -f "$script" ]; then
    echo "FAIL: missing script: $script" >&2
    exit 1
fi

# Keep the fixture independent of the caller's git configuration.
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_SYSTEM=/dev/null

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -p "$work/tmp"

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

ok() {
    echo "ok: $*"
}

# Build the upstream repository: v1 has stale files, v2 is the sync target.
upstream="$work/upstream"
git init -q "$upstream"
git -C "$upstream" config user.name "Artery Test"
git -C "$upstream" config user.email "artery-test@example.invalid"
git -C "$upstream" config commit.gpgsign false
base_branch="$(git -C "$upstream" symbolic-ref --short HEAD)"

mkdir -p "$upstream/pkg/vein/wl"
printf 'old vendored file\n' >"$upstream/pkg/vein/old.txt"
printf 'old nested file\n' >"$upstream/pkg/vein/wl/old.txt"
printf 'upstream license v1\n' >"$upstream/LICENSE"
printf 'unrelated file v1\n' >"$upstream/NOTES.md"
git -C "$upstream" add -A
git -C "$upstream" commit -q -m "upstream v1"

rm -f "$upstream/pkg/vein/old.txt" "$upstream/pkg/vein/wl/old.txt"
mkdir -p "$upstream/pkg/vein/wl"
printf 'new vendored file\n' >"$upstream/pkg/vein/new.txt"
printf 'new nested file\n' >"$upstream/pkg/vein/wl/new.txt"
printf 'upstream license v2\n' >"$upstream/LICENSE"
printf 'unrelated file v2\n' >"$upstream/NOTES.md"
git -C "$upstream" add -A
git -C "$upstream" commit -q -m "upstream v2"
git -C "$upstream" branch sync-target
sync_sha="$(git -C "$upstream" rev-parse 'sync-target^{commit}')"

# A linked worktree exposes .git as a file; sync-vein.sh must accept it.
wt="$work/upstream-wt"
git -C "$upstream" worktree add -q --detach "$wt" sync-target
if [ ! -f "$wt/.git" ] || [ -d "$wt/.git" ]; then
    fail "setup: expected $wt/.git to be a linked-worktree file"
fi
ok "setup: upstream worktree has a .git file"

# Commits used for the missing-path rejection cases.
git -C "$upstream" switch -q -c no-pkg "$sync_sha"
git -C "$upstream" rm -rq pkg/vein
git -C "$upstream" commit -q -m "upstream: drop pkg/vein"
git -C "$upstream" switch -q -c no-license "$sync_sha"
git -C "$upstream" rm -q LICENSE
git -C "$upstream" commit -q -m "upstream: drop LICENSE"
git -C "$upstream" switch -q "$base_branch"

# Destination checkout: copy the real script so its dirname/$0/.. root points
# here instead of at the repository under test. Seed pkg/vein with a sentinel
# tree that must be replaced on success and preserved byte-for-byte on error.
artery="$work/artery"
mkdir -p "$artery/scripts" "$artery/pkg/vein/keep" "$artery/pkg/other"
cp "$script" "$artery/scripts/sync-vein.sh"
chmod +x "$artery/scripts/sync-vein.sh"
printf 'stale sentinel\n' >"$artery/pkg/vein/SENTINEL"
printf 'stale nested sentinel\n' >"$artery/pkg/vein/keep/SENTINEL2"
printf 'stale license\n' >"$artery/pkg/vein/LICENSE"
printf 'stale commit\n' >"$artery/pkg/vein/UPSTREAM_COMMIT"
printf 'other package\n' >"$artery/pkg/other/keep"
printf 'old root license\n' >"$artery/LICENSE"
preserve="$work/preserve"
cp -a "$artery/pkg/vein" "$preserve"

# Expected upstream result, extracted through the same archive mechanism.
expected="$work/expected"
mkdir -p "$expected"
git -C "$wt" archive sync-target pkg/vein LICENSE | tar -x -C "$expected"
[ -d "$expected/pkg/vein" ] || fail "setup: expected pkg/vein in upstream archive"
[ -f "$expected/LICENSE" ] || fail "setup: expected LICENSE in upstream archive"

sync_status=0
sync_output="$work/sync.out"

run_sync() {
    sync_status=0
    env -u VEIN_REPO TMPDIR="$work/tmp" "$@" >"$sync_output" 2>&1 || sync_status=$?
}

show_output() {
    sed 's/^/  /' "$sync_output" >&2
}

expect_nonzero() {
    local label=$1
    if [ "$sync_status" -eq 0 ]; then
        show_output
        fail "$label: expected non-zero exit, got 0"
    fi
}

expect_status() {
    local want=$1
    local label=$2
    if [ "$sync_status" -ne "$want" ]; then
        show_output
        fail "$label: expected exit $want, got $sync_status"
    fi
}

restore_dest() {
    rm -rf "$artery/pkg/vein"
    cp -a "$preserve" "$artery/pkg/vein"
}

assert_no_leftovers() {
    local label=$1
    local leftovers
    leftovers="$(
        find "$work/tmp" -mindepth 1 -print
        find "$artery" \( -name '.vein-stage.*' -o -name '.vein-backup.*' \) -print
    )"
    if [ -n "$leftovers" ]; then
        printf '%s\n' "$leftovers" >&2
        fail "$label: temporary directories left behind"
    fi
}

assert_dest_preserved() {
    local label=$1
    if ! diff -r "$preserve" "$artery/pkg/vein" >"$work/dest.diff"; then
        sed 's/^/  /' "$work/dest.diff" >&2
        fail "$label: existing pkg/vein was modified"
    fi
    [ -f "$artery/pkg/vein/SENTINEL" ] || fail "$label: sentinel was removed"
    [ "$(cat "$artery/pkg/vein/UPSTREAM_COMMIT")" = "stale commit" ] \
        || fail "$label: UPSTREAM_COMMIT changed"
    [ "$(cat "$artery/pkg/other/keep")" = "other package" ] \
        || fail "$label: unrelated pkg/other changed"
    [ "$(cat "$artery/LICENSE")" = "old root license" ] \
        || fail "$label: root LICENSE changed"
}

assert_synced_tree() {
    local label=$1

    (cd "$expected/pkg/vein" && find . -type f | LC_ALL=C sort) >"$work/upstream.files"
    {
        cat "$work/upstream.files"
        printf './LICENSE\n'
        printf './UPSTREAM_COMMIT\n'
    } | LC_ALL=C sort >"$work/want.files"
    (cd "$artery/pkg/vein" && find . -type f | LC_ALL=C sort) >"$work/got.files"
    if ! diff -u "$work/want.files" "$work/got.files" >"$work/files.diff"; then
        sed 's/^/  /' "$work/files.diff" >&2
        fail "$label: unexpected pkg/vein file set"
    fi

    while IFS= read -r rel; do
        cmp -s "$expected/pkg/vein/$rel" "$artery/pkg/vein/$rel" \
            || fail "$label: $rel does not match upstream"
    done <"$work/upstream.files"

    cmp -s "$expected/LICENSE" "$artery/pkg/vein/LICENSE" \
        || fail "$label: pkg/vein/LICENSE does not match upstream LICENSE"

    printf '%s\n' "$sync_sha" >"$work/want.commit"
    cmp -s "$work/want.commit" "$artery/pkg/vein/UPSTREAM_COMMIT" \
        || fail "$label: UPSTREAM_COMMIT is not the exact resolved commit $sync_sha"

    [ ! -e "$artery/pkg/vein/SENTINEL" ] || fail "$label: stale sentinel survived"
    [ ! -e "$artery/pkg/vein/keep" ] || fail "$label: stale subdirectory survived"
    [ "$(cat "$artery/pkg/other/keep")" = "other package" ] \
        || fail "$label: unrelated pkg/other changed"
    [ "$(cat "$artery/LICENSE")" = "old root license" ] \
        || fail "$label: root LICENSE changed"
}

# 1. Clean sync from the worktree source using the positional repo/ref args.
run_sync bash "$artery/scripts/sync-vein.sh" "$wt" sync-target
if [ "$sync_status" -ne 0 ]; then
    show_output
    fail "clean sync from worktree source exited $sync_status"
fi
if ! grep -Fqx "sync-vein: vendored pkg/vein @ $sync_sha" "$sync_output"; then
    show_output
    fail "clean sync did not report the resolved commit $sync_sha"
fi
assert_synced_tree "clean sync"
assert_no_leftovers "clean sync"
ok "clean sync from worktree source installs pkg/vein, LICENSE and exact UPSTREAM_COMMIT"

# 2. VEIN_REPO is the alternative source specification; the worktree HEAD is
#    the sync target when no ref is passed.
restore_dest
sync_status=0
env TMPDIR="$work/tmp" VEIN_REPO="$wt" \
    bash "$artery/scripts/sync-vein.sh" >"$sync_output" 2>&1 || sync_status=$?
if [ "$sync_status" -ne 0 ]; then
    show_output
    fail "clean sync via VEIN_REPO exited $sync_status"
fi
if ! grep -Fqx "sync-vein: vendored pkg/vein @ $sync_sha" "$sync_output"; then
    show_output
    fail "clean sync via VEIN_REPO did not report the resolved commit $sync_sha"
fi
assert_synced_tree "VEIN_REPO sync"
assert_no_leftovers "VEIN_REPO sync"
ok "clean sync via VEIN_REPO from worktree source"

# 3. Invalid ref: rejected, existing pkg/vein untouched, no temp dirs.
restore_dest
run_sync bash "$artery/scripts/sync-vein.sh" "$wt" ref-that-does-not-exist
expect_nonzero "invalid ref"
assert_dest_preserved "invalid ref"
assert_no_leftovers "invalid ref"
ok "invalid ref rejected without modifying pkg/vein"

# 4. Commit missing pkg/vein: archive fails before any swap.
restore_dest
run_sync bash "$artery/scripts/sync-vein.sh" "$wt" no-pkg
expect_nonzero "missing pkg/vein"
assert_dest_preserved "missing pkg/vein"
assert_no_leftovers "missing pkg/vein"
ok "commit missing pkg/vein rejected without modifying pkg/vein"

# 5. Commit missing LICENSE: archive fails before any swap.
restore_dest
run_sync bash "$artery/scripts/sync-vein.sh" "$wt" no-license
expect_nonzero "missing LICENSE"
assert_dest_preserved "missing LICENSE"
assert_no_leftovers "missing LICENSE"
ok "commit missing LICENSE rejected without modifying pkg/vein"

# 6. Non-git and nonexistent source paths exit 2.
restore_dest
mkdir -p "$work/not-a-repo"
run_sync bash "$artery/scripts/sync-vein.sh" "$work/not-a-repo" sync-target
expect_status 2 "non-git source path"
assert_dest_preserved "non-git source path"
assert_no_leftovers "non-git source path"
ok "non-git source path rejected with exit 2"

run_sync bash "$artery/scripts/sync-vein.sh" "$work/does-not-exist" sync-target
expect_status 2 "missing source path"
assert_dest_preserved "missing source path"
assert_no_leftovers "missing source path"
ok "nonexistent source path rejected with exit 2"

# 7. Missing source argument exits 2 with pkg/vein untouched.
restore_dest
run_sync bash "$artery/scripts/sync-vein.sh"
expect_status 2 "missing source argument"
assert_dest_preserved "missing source argument"
assert_no_leftovers "missing source argument"
ok "missing source argument rejected with exit 2"

# 8. Staging copy failure: the old rm-rf-then-cp ordering lost pkg/vein here.
restore_dest
stub_cp="$work/stub-cp"
mkdir -p "$stub_cp"
printf '#!/usr/bin/env bash\nexit 1\n' >"$stub_cp/cp"
chmod +x "$stub_cp/cp"
sync_status=0
env -u VEIN_REPO TMPDIR="$work/tmp" PATH="$stub_cp:$PATH" \
    bash "$artery/scripts/sync-vein.sh" "$wt" sync-target >"$sync_output" 2>&1 || sync_status=$?
expect_nonzero "staging copy failure"
assert_dest_preserved "staging copy failure"
assert_no_leftovers "staging copy failure"
ok "staging copy failure preserves existing pkg/vein and cleans up"

# 9. Swap failure: the staged tree must not replace pkg/vein, and the backup
#    tree must be restored with no directories left behind.
restore_dest
stub_mv="$work/stub-mv"
mkdir -p "$stub_mv"
real_mv="$(type -P mv)"
[ -n "$real_mv" ] || fail "setup: mv not found"
cat >"$stub_mv/mv" <<EOF
#!/usr/bin/env bash
for arg in "\$@"; do
    case "\$arg" in
        *.vein-stage.*) exit 1 ;;
    esac
done
exec "$real_mv" "\$@"
EOF
chmod +x "$stub_mv/mv"
sync_status=0
env -u VEIN_REPO TMPDIR="$work/tmp" PATH="$stub_mv:$PATH" \
    bash "$artery/scripts/sync-vein.sh" "$wt" sync-target >"$sync_output" 2>&1 || sync_status=$?
expect_nonzero "swap failure"
if ! grep -q 'rolling back' "$sync_output"; then
    show_output
    fail "swap failure did not report rollback"
fi
assert_dest_preserved "swap failure"
assert_no_leftovers "swap failure"
ok "failed swap rolls back existing pkg/vein and cleans up"

echo "all sync-vein script tests passed"
