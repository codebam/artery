#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# Regression: a drag leaving its target window must not kill the target client.
#
# When a Wayland DnD drag leaves a target surface (including the source
# client's own window for a self-enter drag), the compositor must keep the
# target's wl_data_offer resource alive until the client sends
# wl_data_offer.destroy.  Freeing the server-side resource on leave makes
# libwayland-server report "invalid object" when a well-behaved client
# (Chromium's WaylandDataDragController::OnDragLeave) destroys its proxy, and
# that protocol error aborts the dragging application.
#
# Two socket-level cases are exercised against a headless Artery:
#   1. A Wayland source starts a drag inside its own window, receives and
#      accepts the self-enter data_offer, then the pointer leaves the window
#      and the client destroys the offer before roundtripping.
#   2. An X11 XDND source drags over a Wayland target; XdndLeave cancels the
#      bridged drag and the target destroys its synthetic data_offer.
#
#   tests/dnd-leave.test.sh build/artery
set -uo pipefail

viewport=${1:-build/artery}
if [ ! -x "$viewport" ]; then
    echo "missing $viewport - build first" >&2
    exit 2
fi
viewport=$(realpath "$viewport")

strict_tests() {
    case "${VIEWPORT_STRICT_TESTS:-}" in
    "") ;;
    0|false) return 1 ;;
    *) return 0 ;;
    esac
    case "${CI:-}" in
    ""|0|false) return 1 ;;
    *) return 0 ;;
    esac
}

skip_or_fail() {
    if strict_tests; then
        echo "FAIL: $1" >&2
        exit 1
    fi
    echo "SKIP: $1"
    exit 77
}

if ! pkg-config --exists wayland-client; then
    skip_or_fail "no wayland-client to build the drag client against"
fi
if ! command -v wayland-scanner >/dev/null 2>&1; then
    skip_or_fail "no wayland-scanner to generate xdg-shell client code"
fi
protocolsdir=${WAYLAND_PROTOCOLS_DIR:-}
if [ -z "$protocolsdir" ] || [ ! -f "$protocolsdir/stable/xdg-shell/xdg-shell.xml" ]; then
    protocolsdir=$(pkg-config --variable=pkgdatadir wayland-protocols 2>/dev/null || true)
fi
if [ -z "$protocolsdir" ] || [ ! -f "$protocolsdir/stable/xdg-shell/xdg-shell.xml" ]; then
    skip_or_fail "no wayland-protocols xdg-shell.xml"
fi

root=$(cd "$(dirname "$0")/.." && pwd)
workdir=$(mktemp -d) || exit 2
viewport_pid=
client_pid=
source_pid=
log=
socket=
cleanup_done=

cleanup() {
    if [ -n "$cleanup_done" ]; then
        return
    fi
    cleanup_done=1
    for p in "${client_pid:-}" "${source_pid:-}" "${viewport_pid:-}"; do
        if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
            kill "$p" 2>/dev/null
            wait "$p" 2>/dev/null
        fi
    done
    rm -rf "$workdir"
}
trap cleanup EXIT INT TERM

client_bin=$workdir/dnd-client
wayland-scanner client-header "$protocolsdir/stable/xdg-shell/xdg-shell.xml" "$workdir/xdg-shell-client-protocol.h" || exit 1
wayland-scanner private-code "$protocolsdir/stable/xdg-shell/xdg-shell.xml" "$workdir/xdg-shell-protocol.c" || exit 1
# shellcheck disable=SC2046
if ! cc -O2 -I"$workdir" "$root/tests/dnd-client.c" "$workdir/xdg-shell-protocol.c" -o "$client_bin" $(pkg-config --cflags --libs wayland-client); then
    echo "FAIL: tests/dnd-client.c would not compile" >&2
    exit 1
fi

failures=0
check() {
    local what=$1 expected=$2 got=$3
    if [ "$expected" = "$got" ]; then
        echo "ok: $what"
    else
        echo "FAIL: $what - wanted '$expected', got '$got'" >&2
        failures=$((failures + 1))
    fi
}

check_contains() {
    local what=$1 needle=$2 file=$3
    if [ -f "$file" ] && grep -Fq "$needle" "$file"; then
        echo "ok: $what"
    else
        echo "FAIL: $what - missing '$needle' in $file" >&2
        tail -30 "$file" >&2 || true
        failures=$((failures + 1))
    fi
}

check_not_contains() {
    local what=$1 needle=$2 file=$3
    if [ -f "$file" ] && grep -Fq "$needle" "$file"; then
        echo "FAIL: $what - unexpected '$needle' in $file" >&2
        tail -30 "$file" >&2 || true
        failures=$((failures + 1))
    else
        echo "ok: $what"
    fi
}

log_tail_on_fail() {
    local file=$1
    echo "----- $file -----" >&2
    tail -40 "$file" >&2 || true
}

wait_file_pattern() {
    local file=$1 pattern=$2 tries=${3:-150} n=0
    while [ "$n" -lt "$tries" ]; do
        [ -f "$file" ] && grep -Fq "$pattern" "$file" && return 0
        sleep 0.05
        n=$((n + 1))
    done
    return 1
}

wait_pattern_alive() {
    local file=$1 pattern=$2 pid=$3 tries=${4:-300} n=0
    while [ "$n" -lt "$tries" ]; do
        [ -f "$file" ] && grep -Fq "$pattern" "$file" && return 0
        if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
            return 2
        fi
        sleep 0.05
        n=$((n + 1))
    done
    return 1
}

wait_view() {
    local title=$1 tries=${2:-150} id= n=0
    while [ "$n" -lt "$tries" ]; do
        id=$("$viewport" msg --socket "$socket" -t view.query 2>/dev/null | grep -F '"title":"'"$title"'"' | sed -n 's/.*"id":\([0-9]*\).*/\1/p' | head -1)
        if [ -n "$id" ]; then
            printf '%s' "$id"
            return 0
        fi
        sleep 0.05
        n=$((n + 1))
    done
    return 1
}

place_view() {
    local id=$1 x=$2 y=$3 w=$4 h=$5
    "$viewport" msg --socket "$socket" -t view.layout --id "$id" --x "$x" --y "$y" --width "$w" --height "$h" >/dev/null 2>&1
    sleep 0.1
}

focus_view() {
    "$viewport" msg --socket "$socket" -t view.focus --id "$1" >/dev/null 2>&1
    sleep 0.1
}

move_pointer() {
    "$viewport" msg --socket "$socket" -t input.pointer --x "$1" --y "$2" >/dev/null 2>&1
}

start_compositor() {
    local tag=$1 need_xw=${2:-0}
    export XDG_RUNTIME_DIR="$workdir/runtime-$tag"
    mkdir -p "$XDG_RUNTIME_DIR"
    chmod 700 "$XDG_RUNTIME_DIR"
    export XDG_STATE_HOME="$workdir/state-$tag"
    export XDG_CONFIG_HOME="$workdir/config-$tag"
    mkdir -p "$XDG_STATE_HOME" "$XDG_CONFIG_HOME"
    unset WAYLAND_DISPLAY
    unset DBUS_SESSION_BUS_ADDRESS
    unset DISPLAY
    printf '{"tray": false}\n' > "$workdir/config-$tag.json"
    log="$workdir/compositor-$tag.log"
    socket="$workdir/control-$tag.sock"
    "$viewport" --headless --width 1280 --height 720 --socket "$socket" --config "$workdir/config-$tag.json" >"$log" 2>&1 &
    viewport_pid=$!
    local wayland_display= display= n=0
    while [ "$n" -lt 150 ]; do
        if ! kill -0 "$viewport_pid" 2>/dev/null; then
            echo "FAIL: the compositor exited before its sockets were up" >&2
            cat "$log" >&2
            exit 1
        fi
        if [ -z "$wayland_display" ]; then
            wayland_display=$(grep -oE 'WAYLAND_DISPLAY=[A-Za-z0-9_-]+' "$log" | head -1 | cut -d= -f2)
        fi
        if [ "$need_xw" = 1 ] && [ -z "$display" ]; then
            display=$(grep -oE 'Xwayland ready on :[0-9]+' "$log" | head -1 | awk '{print $NF}')
        fi
        if [ -n "$wayland_display" ] && { [ "$need_xw" = 0 ] || [ -n "$display" ]; }; then
            break
        fi
        sleep 0.1
        n=$((n + 1))
    done
    if [ -z "$wayland_display" ] || { [ "$need_xw" = 1 ] && [ -z "$display" ]; }; then
        echo "FAIL: the compositor never named its sockets" >&2
        cat "$log" >&2
        exit 1
    fi
    export WAYLAND_DISPLAY="$wayland_display"
    if [ -n "$display" ]; then
        export DISPLAY="$display"
    fi
}

stop_compositor() {
    if [ -n "${viewport_pid:-}" ] && kill -0 "$viewport_pid" 2>/dev/null; then
        kill "$viewport_pid" 2>/dev/null
        wait "$viewport_pid" 2>/dev/null || true
    fi
    viewport_pid=
    sleep 0.1
}

# ---------------------------------------------------------------------------
# 1. Wayland self-drag: leave makes the client destroy its wl_data_offer.
# ---------------------------------------------------------------------------
start_compositor wayland 0

client_log=$workdir/wayland-client.log
client_err=$workdir/wayland-client.err
"$client_bin" --accept 'text/plain' >"$client_log" 2>"$client_err" &
client_pid=$!
if ! wait_file_pattern "$client_log" "mapped" 200; then
    echo "FAIL: Wayland drag client did not map" >&2
    log_tail_on_fail "$client_log"
    log_tail_on_fail "$client_err"
    failures=$((failures + 1))
else
    view_id=$(wait_view "DND Leave Client") || view_id=
    if [ -z "$view_id" ]; then
        echo "FAIL: Wayland drag client never became a view" >&2
        failures=$((failures + 1))
    else
        place_view "$view_id" 500 100 500 400
        focus_view "$view_id"
        move_pointer 750 300
        if ! wait_pattern_alive "$client_log" "pointer-enter" "$client_pid" 200; then
            echo "FAIL: Wayland drag client never received pointer enter" >&2
            log_tail_on_fail "$client_log"
            failures=$((failures + 1))
        fi
        "$viewport" msg --socket "$socket" -t input.button --button 272 --pressed true >/dev/null 2>&1
        if ! wait_pattern_alive "$client_log" "drag-started" "$client_pid" 200; then
            echo "FAIL: Wayland drag client did not start its drag after the button press" >&2
            log_tail_on_fail "$client_log"
            failures=$((failures + 1))
        fi
        sleep 0.2
        # A second motion inside the window makes the compositor create the
        # self-enter DnD offer (data_offer + enter), which the client accepts.
        move_pointer 760 310
        if ! wait_pattern_alive "$client_log" "accept text/plain" "$client_pid" 300; then
            echo "FAIL: Wayland drag client never accepted the self-enter offer" >&2
            log_tail_on_fail "$client_log"
            log_tail_on_fail "$client_err"
            failures=$((failures + 1))
        fi
        check_contains "self-drag client received data_offer" "data-offer" "$client_log"
        check_contains "self-drag client accepted self-enter offer" "accept text/plain" "$client_log"
        # Leave the window; the client destroys the wl_data_offer like Chromium.
        move_pointer 100 650
        rc=124
        n=0
        while [ "$n" -lt 200 ]; do
            if ! kill -0 "$client_pid" 2>/dev/null; then
                wait "$client_pid"
                rc=$?
                client_pid=
                break
            fi
            sleep 0.05
            n=$((n + 1))
        done
        if [ -n "${client_pid:-}" ]; then
            kill "$client_pid" 2>/dev/null
            wait "$client_pid" 2>/dev/null
            client_pid=
            rc=124
        fi
        sleep 0.2
        check "Wayland drag client stays connected and exits 0" "0" "$rc"
        check_contains "client saw drag leave" "leave" "$client_log"
        check_contains "client destroyed offer and roundtripped" "leave-destroy-ok" "$client_log"
        check_not_contains "client stderr has no invalid object" "invalid object" "$client_err"
        check_not_contains "client output has no invalid object" "invalid object" "$client_log"
        check_not_contains "compositor log has no invalid object" "invalid object" "$log"
        check_not_contains "compositor log has no client communication error" "error in client communication" "$log"
    fi
fi
if [ -n "${client_pid:-}" ] && kill -0 "$client_pid" 2>/dev/null; then
    kill "$client_pid" 2>/dev/null
    wait "$client_pid" 2>/dev/null
fi
client_pid=
stop_compositor

# ---------------------------------------------------------------------------
# 2. X11 XDND -> Wayland bridge: XdndLeave cancels the drag; the Wayland
#    target destroys its synthetic data_offer on leave.
# ---------------------------------------------------------------------------
if ! pkg-config --exists x11; then
    skip_or_fail "no libX11 to build the XDND source client against"
fi
if ! command -v Xwayland >/dev/null 2>&1; then
    skip_or_fail "no Xwayland for the compositor to spawn"
fi
source_bin=$workdir/xdnd-source
# shellcheck disable=SC2046
if ! cc -O2 "$root/tests/xdnd-source.c" -o "$source_bin" $(pkg-config --cflags --libs x11); then
    echo "FAIL: tests/xdnd-source.c would not compile" >&2
    exit 1
fi

start_compositor xdnd 1

target_log=$workdir/xdnd-target.log
target_err=$workdir/xdnd-target.err
"$client_bin" --xdnd-target --accept 'text/plain;charset=utf-8' >"$target_log" 2>"$target_err" &
client_pid=$!
if ! wait_file_pattern "$target_log" "mapped" 200; then
    echo "FAIL: Wayland XDND target did not map" >&2
    log_tail_on_fail "$target_log"
    log_tail_on_fail "$target_err"
    failures=$((failures + 1))
else
    view_id=$(wait_view "XDND Target") || view_id=
    if [ -z "$view_id" ]; then
        echo "FAIL: Wayland XDND target never became a view" >&2
        failures=$((failures + 1))
    else
        place_view "$view_id" 500 100 500 400
        focus_view "$view_id"
        move_pointer 750 300
        if ! wait_pattern_alive "$target_log" "pointer-enter" "$client_pid" 200; then
            echo "FAIL: Wayland XDND target never received pointer enter" >&2
            log_tail_on_fail "$target_log"
            failures=$((failures + 1))
        fi
        hold_file=$workdir/xdnd-cancel.hold
        start_file=$workdir/xdnd-source.start
        source_log=$workdir/xdnd-source.log
        source_err=$workdir/xdnd-source.err
        "$source_bin" --offer text --payload 'xdnd leave payload' --x 750 --y 300 --mode cancel --start-file "$start_file" --hold-file "$hold_file" >"$source_log" 2>"$source_err" &
        source_pid=$!
        if ! wait_file_pattern "$source_log" "target 0x" 200; then
            echo "FAIL: X11 source never found an XDND target" >&2
            log_tail_on_fail "$source_log"
            log_tail_on_fail "$source_err"
            failures=$((failures + 1))
        else
            sid=$(wait_view "XDND Source" 100 2>/dev/null || true)
            if [ -n "$sid" ]; then
                place_view "$sid" 20 20 200 120
            fi
            move_pointer 750 300
            : > "$start_file"
            if ! wait_pattern_alive "$target_log" "accept text/plain;charset=utf-8" "$client_pid" 300; then
                echo "FAIL: Wayland XDND target never accepted the bridged offer" >&2
                log_tail_on_fail "$target_log"
                log_tail_on_fail "$source_log"
                failures=$((failures + 1))
            fi
            : > "$hold_file"
            src_rc=124
            n=0
            while [ "$n" -lt 300 ]; do
                if ! kill -0 "$source_pid" 2>/dev/null; then
                    wait "$source_pid"
                    src_rc=$?
                    source_pid=
                    break
                fi
                sleep 0.05
                n=$((n + 1))
            done
            if [ -n "${source_pid:-}" ]; then
                kill "$source_pid" 2>/dev/null
                wait "$source_pid" 2>/dev/null
                source_pid=
                src_rc=124
            fi
            check "X11 source cancels cleanly after XdndLeave" "0" "$src_rc"
            check_contains "X11 source sent XdndLeave" "leave-sent" "$source_log"
            rc=124
            n=0
            while [ "$n" -lt 200 ]; do
                if ! kill -0 "$client_pid" 2>/dev/null; then
                    wait "$client_pid"
                    rc=$?
                    client_pid=
                    break
                fi
                sleep 0.05
                n=$((n + 1))
            done
            if [ -n "${client_pid:-}" ]; then
                kill "$client_pid" 2>/dev/null
                wait "$client_pid" 2>/dev/null
                client_pid=
                rc=124
            fi
            sleep 0.2
            check "XDND target stays connected and exits 0" "0" "$rc"
            check_contains "XDND target saw enter" "enter serial=" "$target_log"
            check_contains "XDND target saw leave" "leave" "$target_log"
            check_contains "XDND target destroyed offer and roundtripped" "leave-destroy-ok" "$target_log"
            check_not_contains "XDND target stderr has no invalid object" "invalid object" "$target_err"
            check_not_contains "compositor log has no invalid object" "invalid object" "$log"
            check_not_contains "compositor log has no client communication error" "error in client communication" "$log"
        fi
    fi
fi
if [ -n "${source_pid:-}" ] && kill -0 "$source_pid" 2>/dev/null; then
    kill "$source_pid" 2>/dev/null
    wait "$source_pid" 2>/dev/null
fi
source_pid=
if [ -n "${client_pid:-}" ] && kill -0 "$client_pid" 2>/dev/null; then
    kill "$client_pid" 2>/dev/null
    wait "$client_pid" 2>/dev/null
fi
client_pid=
stop_compositor

if [ "$failures" -ne 0 ]; then
    echo "FAIL: $failures drag-leave check(s) failed" >&2
    exit 1
fi
echo "ok: drag-leave regression checks passed"
