#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# The control-socket client in scripts/quit.sh and the argument guards in
# scripts/bench-drm.sh and scripts/run-drm.sh.
#
# quit.sh talks newline-delimited JSON over an AF_UNIX socket, and the paths it
# talks to come from directory listings and runtime directories that can contain
# spaces. On a stale socket file a connect fails with ECONNREFUSED, which used
# to escape as a Python traceback; these cases pin the clean non-zero exit. The
# two argument guards are checked before either script touches hardware.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$here/.." && pwd)
quit_script="$root/scripts/quit.sh"
bench_script="$root/scripts/bench-drm.sh"
run_script="$root/scripts/run-drm.sh"

work=$(mktemp -d)
server_pids=()

cleanup() {
    local pid
    if [ "${#server_pids[@]}" -gt 0 ]; then
        for pid in "${server_pids[@]}"; do
            kill "$pid" 2>/dev/null || true
            wait "$pid" 2>/dev/null || true
        done
    fi
    rm -rf "$work"
}
trap cleanup EXIT

pass() {
    echo "ok: $*"
}

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

# A one-shot AF_UNIX listener that records the bytes it receives. It touches
# the ready file last so the caller never races the bind().
server_py="$work/quit-server.py"
cat >"$server_py" <<'PY'
import os
import socket
import sys

path, capture, ready = sys.argv[1:4]
try:
    os.unlink(path)
except FileNotFoundError:
    pass

listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
listener.bind(path)
listener.listen(1)
tmp = ready + ".tmp"
with open(tmp, "w", encoding="utf-8") as handle:
    handle.write("ready\n")
os.replace(tmp, ready)

listener.settimeout(30)
connection, _ = listener.accept()
try:
    connection.settimeout(5)
    data = b""
    while not data.endswith(b"\n"):
        chunk = connection.recv(4096)
        if not chunk:
            break
        data += chunk
    with open(capture, "wb") as handle:
        handle.write(data)
finally:
    connection.close()
    listener.close()
PY

start_server() {
    local sock=$1 capture=$2 ready=$3 pid i
    mkdir -p "$(dirname "$sock")"
    rm -f "$capture" "$ready" "$ready.tmp"
    python3 "$server_py" "$sock" "$capture" "$ready" &
    pid=$!
    server_pids+=("$pid")
    i=0
    while [ ! -e "$ready" ]; do
        i=$((i + 1))
        if [ "$i" -ge 200 ]; then
            fail "socket server for $sock never became ready"
        fi
        sleep 0.02
    done
}

make_stale_socket() {
    local path=$1
    mkdir -p "$(dirname "$path")"
    rm -f "$path"
    python3 - "$path" <<'PY'
import socket
import sys

stale = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
stale.bind(sys.argv[1])
stale.close()
PY
}

check_live_quit() {
    local label=$1 sock=$2
    shift 2
    local capture="$work/capture.out" ready="$work/server.ready"
    local expected="$work/expected.json"
    printf '{"type":"quit"}\n' >"$expected"
    start_server "$sock" "$capture" "$ready"
    local status=0
    "$@" >"$work/quit.out" 2>"$work/quit.err" || status=$?
    if [ "$status" -ne 0 ]; then
        fail "$label — quit.sh exited $status: $(cat "$work/quit.err" 2>/dev/null || true)"
    fi
    if ! cmp -s "$expected" "$capture"; then
        fail "$label — socket did not receive the quit line (got: $(cat "$capture" 2>/dev/null || true))"
    fi
    pass "$label"
}

check_stale_quit() {
    local label=$1
    shift
    local status=0
    "$@" >"$work/stale.out" 2>"$work/stale.err" || status=$?
    if [ "$status" -eq 0 ]; then
        fail "$label — quit.sh exited 0 on a stale socket"
    fi
    if grep -q "Traceback" "$work/stale.out" "$work/stale.err"; then
        fail "$label — quit.sh printed a Python traceback: $(cat "$work/stale.err" 2>/dev/null || true)"
    fi
    if [ ! -s "$work/stale.err" ]; then
        fail "$label — quit.sh gave no explanation on stderr"
    fi
    pass "$label"
}

# A live socket receives exactly the newline-delimited quit message.
live_sock="$work/runtime/artery-wayland-1.sock"
check_live_quit "quit.sh sends {\"type\":\"quit\"} to a live AF_UNIX socket" "$live_sock" \
    env XDG_RUNTIME_DIR="$work/empty" bash "$quit_script" "$live_sock"

# Paths with spaces, passed explicitly and discovered from XDG_RUNTIME_DIR.
spaced_sock="$work/run time/artery wayland 2.sock"
check_live_quit "quit.sh talks to an explicit socket path containing spaces" "$spaced_sock" \
    env XDG_RUNTIME_DIR="$work/empty" bash "$quit_script" "$spaced_sock"

discovery_runtime="$work/disc dir"
discovered_sock="$discovery_runtime/artery-wayland 3.sock"
check_live_quit "quit.sh discovers a socket under a runtime path containing spaces" "$discovered_sock" \
    env XDG_RUNTIME_DIR="$discovery_runtime" bash "$quit_script"

# A stale socket file is still a socket to lstat, but nothing is listening.
stale_sock="$work/stale/artery-wayland-1.sock"
make_stale_socket "$stale_sock"
check_stale_quit "quit.sh exits non-zero without a traceback on a stale socket path" \
    env XDG_RUNTIME_DIR="$work/empty" bash "$quit_script" "$stale_sock"

stale_runtime="$work/stale runtime"
stale_discovered="$stale_runtime/viewport-wayland-1.sock"
make_stale_socket "$stale_discovered"
check_stale_quit "quit.sh exits non-zero cleanly when discovery finds only a stale socket" \
    env XDG_RUNTIME_DIR="$stale_runtime" bash "$quit_script"

# bench-drm.sh rejects a two-monitor run pinned to one timing. The dev-shell
# re-entry, root check, VT check and vkcube lookup all precede the argument
# guard, so satisfy them cheaply and let it refuse the combination.
stub_vk="$work/vkcube-stub"
printf '#!/bin/sh\nexit 0\n' >"$stub_vk"
chmod +x "$stub_vk"
status=0
env ARTERY_DEV_SHELL=1 VIEWPORT_DEV_SHELL=1 XDG_VTNR=1 VKCUBE="$stub_vk" \
    bash "$bench_script" --second DP-1 --mode=2560x1440@60 \
    >"$work/bench.out" 2>"$work/bench.err" || status=$?
if [ "$status" -ne 2 ]; then
    fail "bench-drm.sh --second with --mode=... exited $status, not 2: $(cat "$work/bench.err" 2>/dev/null || true)"
fi
grep -q -- "--second with --mode" "$work/bench.err" ||
    fail "bench-drm.sh --second with --mode=... did not explain the conflict: $(cat "$work/bench.err" 2>/dev/null || true)"
pass "bench-drm.sh rejects --second with --mode=..."

# run-drm.sh exits 2, not 1, when --layout is the last argument.
status=0
bash "$run_script" --layout >"$work/run-drm.out" 2>"$work/run-drm.err" || status=$?
if [ "$status" -ne 2 ]; then
    fail "run-drm.sh with a trailing --layout exited $status, not 2: $(cat "$work/run-drm.err" 2>/dev/null || true)"
fi
grep -q -- "--layout requires a value" "$work/run-drm.err" ||
    fail "run-drm.sh with a trailing --layout did not say a value is required: $(cat "$work/run-drm.err" 2>/dev/null || true)"
pass "run-drm.sh exits 2 on a trailing --layout with no value"

echo "all quit/bench/run-drm script checks passed"
