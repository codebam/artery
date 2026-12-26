#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Run the compositor on real hardware, from a TTY.
#
# The binary dlopens libvulkan, libgbm, libEGL and libwayland rather than
# linking them, so it needs the dev shell's library path at *run* time and not
# only at build time. Getting that wrong produces "Failed to load the Vulkan
# library", which says nothing about the cause — so this script re-enters the
# dev shell itself rather than relying on anyone remembering.
#
#   ./scripts/run-drm.sh                    # build/artery, result/bin/artery, else viewport
#   ./scripts/run-drm.sh --exit-after 120   # stop by itself after two minutes
#   ./scripts/run-drm.sh --layout canvas    # or tiling, scrolling, solar, matrix
#   ./scripts/run-drm.sh --headless         # any argument is passed through
set -euo pipefail

# Which layout model to start in, overriding the config file's "layout".
#
# Passed straight through — the compositor has taken --layout since the solar
# layout landed — so the only thing done here is checking the name. That is
# worth doing at this end: the compositor warns and carries on with whatever it
# had, and a warning scrolling past on a TTY at the moment a session starts is
# not something anybody reads. What you see instead is the layout you did not
# ask for, and no reason given.
for arg in "$@"; do
    case $arg in
        --layout=*) layout=${arg#--layout=} ;;
        --layout) want_layout=1; continue ;;
        *) [ "${want_layout:-}" = 1 ] && layout=$arg; want_layout= ;;
    esac
done
if [ "${want_layout:-}" = 1 ]; then
    echo "--layout requires a value: expected tiling, scrolling, solar, matrix or canvas." >&2
    exit 2
fi
case "${layout:-tiling}" in
    tiling | scrolling | solar | matrix | canvas) ;;
    *)
        echo "unknown layout '${layout}': expected tiling, scrolling, solar, matrix or canvas." >&2
        exit 1
        ;;
esac

# Which shell backend was asked for on the command line or environment.
backend=${VIEWPORT_SHELL_BACKEND:-}
want_backend=
for arg in "$@"; do
    case $arg in
        --shell-backend=*) backend=${arg#--shell-backend=} ;;
        --shell-backend) want_backend=1; continue ;;
        *) [ "${want_backend:-}" = 1 ] && backend=$arg; want_backend= ;;
    esac
done

here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

# Which binary, decided before any dev shell is entered: the shell to
# enter depends on it. Running the in-process WPE shell needs .#wpe's
# wpe-webkit library path; anything else — a plain Blood build, or a
# packaged build whose shell runs out of process — needs only .#default's,
# and entering .#wpe for it means building four hours of WebKit no cache
# has, to run a binary that never loads it. ARTERY_NIX_SHELL and
# VIEWPORT_NIX_SHELL override the choice entirely (a shell attribute name,
# e.g. default or wpe).
binary="$here/build/artery"
[ -x "$binary" ] || binary="$here/result/bin/artery"
[ -x "$binary" ] || binary="$here/target/release/viewport"
[ -x "$binary" ] || binary="$here/target/debug/viewport"
if [ ! -x "$binary" ]; then
    echo "no binary; build one first:" >&2
    echo "  nix develop .#default --command blood build artery.main -o build/artery" >&2
    echo "  nix build .#wpe   # packaged WPE-shell build at result/bin/artery" >&2
    exit 1
fi

# Re-enter the dev shell once, then come back here with the flag set.
if [ -z "${ARTERY_DEV_SHELL:-}" ]; then
    dev_shell=${ARTERY_NIX_SHELL:-${VIEWPORT_NIX_SHELL:-}}
    if [ -z "$dev_shell" ]; then
        case "$backend" in
            wpe) dev_shell=wpe ;;
            *) dev_shell=default ;;
        esac
    fi
    echo "entering the dev shell ($dev_shell) for the library path..." >&2
    exec nix develop "$here#$dev_shell" --command \
        env ARTERY_DEV_SHELL=1 VIEWPORT_DEV_SHELL=1 "${BASH_SOURCE[0]}" "$@"
fi

# sudo drops LD_LIBRARY_PATH, which is the other way to arrive here without a
# working environment. libseat means root is not needed anyway.
if [ "$(id -u)" = 0 ]; then
    echo "run this as your own user: libseat and logind handle the permissions," >&2
    echo "and sudo strips the library path this needs." >&2
    exit 1
fi

# A seat with a VT. Without one libseat has nothing to take devices from, and
# the failure is a permission error that looks like a device problem.
if [ -z "${XDG_VTNR:-}" ]; then
    echo "warning: no XDG_VTNR, so this is probably not a TTY login." >&2
    echo "         DRM needs a seat; expect 'Operation not permitted'." >&2
fi

# Default to arguments that make the first run diagnosable rather than silent.
# Debug by default. Every bring-up question so far has been "what did the shell
# and the compositor actually say to each other", and an info-level log cannot
# answer it — three runs were spent re-running to get one. Override with
# VIEWPORT_LOG=info for a quiet run.
: "${VIEWPORT_LOG:=debug}"
export VIEWPORT_LOG

# Log to per-user state rather than a predictable path in world-writable
# /tmp, and create logs 0600 so other users cannot read session debug output.
umask 077
if [ -n "${VIEWPORT_LOG_FILE:-}" ]; then
    log="$VIEWPORT_LOG_FILE"
else
    log_dir="${XDG_STATE_HOME:-${HOME:?HOME not set}/.local/state}/viewport"
    mkdir -p "$log_dir"
    log="$log_dir/drm.log"
fi
if [ -L "$log" ]; then
    echo "refusing to write log through symlink: $log" >&2
    exit 1
fi
echo "logging to $log" >&2
echo "Ctrl+Alt+F1..F12 switches VT, Ctrl+Alt+Backspace quits." >&2
echo "If neither works, --exit-after 120 makes it stop on its own," >&2
echo "or run ./scripts/quit.sh from another TTY." >&2

# Passed through unchanged if the caller supplied their own backend flag.
has_backend_flag=
for arg in "$@"; do
    case "$arg" in
        --drm | --headless) has_backend_flag=1 ;;
    esac
done
if [ -z "$has_backend_flag" ]; then
    set -- --drm "$@"
fi

# Not exec: exit with the compositor's status (PIPESTATUS[0]) even if tee
# fails, rather than pipefail surfacing tee's failure as the run's result.
if "$binary" "$@" 2>&1 | tee "$log"; then
    exit 0
else
    status=${PIPESTATUS[0]}
    exit "$status"
fi
