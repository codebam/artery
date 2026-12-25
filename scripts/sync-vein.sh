#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Sync vendored pkg/vein from the standalone MIT vein repository.
#
#   scripts/sync-vein.sh [--check] [--force] [VEIN_REPO [REF]]
#
# VEIN_REPO falls back to $VEIN_REPO, then to a sibling `vein` checkout beside
# artery's main worktree. REF defaults to HEAD in sync mode and to
# pkg/vein/UPSTREAM_COMMIT in --check mode when that file exists.
set -euo pipefail

usage() {
    cat <<'EOF'
usage: sync-vein.sh [--check] [--force] [VEIN_REPO [REF]]

Sync vendored pkg/vein from a standalone vein checkout.

  --check   report drift between pkg/vein and VEIN_REPO at REF without editing
            anything; exit 1 if any file differs (LICENSE and UPSTREAM_COMMIT
            are excluded from the comparison)
  --force   allow a sync to replace local-only files or uncommitted edits
            under pkg/vein

VEIN_REPO defaults to the VEIN_REPO environment variable, then to a sibling
`vein` checkout of artery. REF defaults to HEAD (or pkg/vein/UPSTREAM_COMMIT
for --check when that file exists).
EOF
}

root="$(cd "$(dirname "$0")/.." && pwd)"
check=0
force=0
positional=()

while [ "$#" -gt 0 ]; do
    case "$1" in
        --check)
            check=1
            ;;
        --force)
            force=1
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        --)
            shift
            while [ "$#" -gt 0 ]; do
                positional+=("$1")
                shift
            done
            break
            ;;
        -*)
            echo "sync-vein: unknown option: $1" >&2
            usage >&2
            exit 2
            ;;
        *)
            positional+=("$1")
            ;;
    esac
    shift
done

if [ "${#positional[@]}" -gt 2 ]; then
    echo "sync-vein: too many arguments" >&2
    usage >&2
    exit 2
fi

default_vein_repo() {
    local common main_root
    if [ -e "$root/../vein/.git" ]; then
        (cd "$root/../vein" && pwd)
        return
    fi
    common="$(git -C "$root" rev-parse --git-common-dir 2>/dev/null || true)"
    if [ -n "$common" ]; then
        case "$common" in
            /*) ;;
            *) common="$root/$common" ;;
        esac
        main_root="$(dirname "$common")"
        if [ -e "$main_root/../vein/.git" ]; then
            (cd "$main_root/../vein" && pwd)
            return
        fi
    fi
    printf '%s\n' "$root/../vein"
}

if [ "${#positional[@]}" -ge 1 ] && [ -n "${positional[0]}" ]; then
    vein_repo="${positional[0]}"
elif [ -n "${VEIN_REPO:-}" ]; then
    vein_repo="$VEIN_REPO"
else
    vein_repo="$(default_vein_repo)"
fi

if [ "${#positional[@]}" -ge 2 ] && [ -n "${positional[1]}" ]; then
    ref="${positional[1]}"
elif [ "$check" -eq 1 ] && [ -r "$root/pkg/vein/UPSTREAM_COMMIT" ]; then
    ref="$(tr -d '[:space:]' < "$root/pkg/vein/UPSTREAM_COMMIT")"
    ref="${ref:-HEAD}"
else
    ref="HEAD"
fi

if ! git -C "$vein_repo" rev-parse --git-dir >/dev/null 2>&1; then
    echo "sync-vein: not a git repo: $vein_repo" >&2
    exit 2
fi

if ! rev="$(git -C "$vein_repo" rev-parse --verify "${ref}^{commit}" 2>/dev/null)"; then
    echo "sync-vein: cannot resolve ref '$ref' in $vein_repo" >&2
    exit 2
fi

dest="$root/pkg/vein"
tmp="$(mktemp -d)"
stage=""
backup=""

cleanup() {
    rm -rf "$tmp"
    if [ -n "$stage" ]; then
        rm -rf "$stage"
    fi
    if [ -n "$backup" ] && [ -d "$backup" ]; then
        if [ ! -e "$dest" ] && [ -e "$backup/vein" ]; then
            mv "$backup/vein" "$dest" || true
        fi
        rm -rf "$backup"
    fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

git -C "$vein_repo" archive "$rev" pkg/vein LICENSE | tar -x -C "$tmp"

# diff_tree <upstream> <vendored>; prints diff -rq output and returns diff's status.
diff_tree() {
    diff -rq --exclude=UPSTREAM_COMMIT --exclude=LICENSE "$1" "$2" 2>&1
}

if [ "$check" -eq 1 ]; then
    if [ ! -d "$root/pkg/vein" ]; then
        count="$(find "$tmp/pkg/vein" -type f | wc -l | tr -d ' ')"
        echo "sync-vein: drift: $count file(s) differ between pkg/vein (missing) and $rev ($vein_repo)"
        exit 1
    fi
    diff_status=0
    diff_out="$(diff_tree "$tmp/pkg/vein" "$root/pkg/vein")" || diff_status=$?
    if [ "$diff_status" -gt 1 ]; then
        echo "sync-vein: diff failed comparing pkg/vein with $rev" >&2
        printf '%s\n' "$diff_out" >&2
        exit 2
    fi
    if [ "$diff_status" -eq 0 ]; then
        echo "sync-vein: clean: pkg/vein matches $rev ($vein_repo)"
        exit 0
    fi
    count="$(printf '%s\n' "$diff_out" | wc -l | tr -d ' ')"
    echo "sync-vein: drift: $count file(s) differ between pkg/vein and $rev ($vein_repo)"
    printf '%s\n' "$diff_out"
    exit 1
fi

if [ "$force" -ne 1 ] && [ -d "$root/pkg/vein" ]; then
    unsafe=0
    if git -C "$root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        dirty="$(git -C "$root" status --porcelain --untracked-files=all -- pkg/vein)"
        if [ -n "$dirty" ]; then
            unsafe=1
            echo "sync-vein: pkg/vein has uncommitted edits:" >&2
            printf '%s\n' "$dirty" >&2
        fi
    fi
    diff_status=0
    diff_out="$(diff_tree "$tmp/pkg/vein" "$root/pkg/vein")" || diff_status=$?
    if [ "$diff_status" -gt 1 ]; then
        echo "sync-vein: diff failed comparing pkg/vein with $rev" >&2
        printf '%s\n' "$diff_out" >&2
        exit 2
    fi
    if [ "$diff_status" -eq 1 ]; then
        local_only="$(printf '%s\n' "$diff_out" | grep -F "Only in $root/pkg/vein" || true)"
        if [ -n "$local_only" ]; then
            unsafe=1
            echo "sync-vein: pkg/vein has local-only files:" >&2
            printf '%s\n' "$local_only" >&2
        fi
    fi
    if [ "$unsafe" -ne 0 ]; then
        echo "sync-vein: refusing to replace $root/pkg/vein without --force" >&2
        exit 1
    fi
fi

# Stage on the same filesystem as $dest before touching pkg/vein.
stage="$(mktemp -d "$root/pkg/.vein-stage.XXXXXX")"
cp -a "$tmp/pkg/vein/." "$stage/"
cp "$tmp/LICENSE" "$stage/LICENSE"
printf '%s\n' "$rev" > "$stage/UPSTREAM_COMMIT"

if [ -z "$(ls -A "$stage")" ] || [ ! -f "$stage/LICENSE" ] || [ ! -f "$stage/UPSTREAM_COMMIT" ]; then
    echo "sync-vein: staged pkg/vein failed verification" >&2
    exit 1
fi

# Swap into place, keeping the old tree for rollback until the swap succeeds.
backup="$(mktemp -d "$root/pkg/.vein-backup.XXXXXX")"
if [ -e "$dest" ] || [ -L "$dest" ]; then
    mv "$dest" "$backup/vein"
fi
if mv "$stage" "$dest"; then
    stage=""
    rm -rf "$backup"
    backup=""
else
    echo "sync-vein: failed to install staged pkg/vein; rolling back" >&2
    exit 1
fi

echo "sync-vein: vendored pkg/vein @ $rev"
