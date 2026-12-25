#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# Live config hot-reload through atomic rename on `--headless --watch-config`.
#
# Exercises the real compositor process and its inotify watcher over the
# control socket:
#   1. an atomic-rename valid edit applies live;
#   2. an atomic-rename syntactically invalid JSON edit preserves the previous
#      config and logs an error;
#   3. an atomic-rename edit that removes a key restores its default value.
#
# Every wait is a bounded poll and every IPC call has a timeout, so a stuck
# watcher fails rather than hanging the suite. Atomic renames are three
# successive renames against one compositor process: a file-inode watch that
# is not re-armed (or a parent-directory watch) is what must survive them.
#
# Usage:
#   tests/int_config_hot_reload.test.sh [ARTERY_BINARY]
#
# Runs under a private D-Bus session bus (re-execs itself under
# dbus-run-session when not already on a bus), like appearance.test.sh.
set -euo pipefail

ARTERY=${1:-artery}
if ! command -v "$ARTERY" >/dev/null 2>&1 && [ ! -x "$ARTERY" ]; then
	echo "missing artery binary: $ARTERY — build first or pass its path" >&2
	exit 2
fi
if [ -x "$ARTERY" ]; then
	ARTERY=$(realpath "$ARTERY")
else
	ARTERY=$(command -v "$ARTERY")
fi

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

root=$(cd "$(dirname "$0")/.." && pwd)
bus_config="$root/tests/private-session.conf"
if ! command -v dbus-run-session >/dev/null 2>&1; then
	skip_or_fail "no dbus-run-session to hold the private bus"
fi
if [ ! -f "$bus_config" ]; then
	echo "missing private bus configuration: $bus_config" >&2
	exit 2
fi

if [ "${ARTERY_HOT_RELOAD_TEST_BUS:-}" != yes ]; then
	export ARTERY_HOT_RELOAD_TEST_BUS=yes
	exec dbus-run-session --config-file="$bus_config" -- "$0" "$@"
fi

# Keep system-bus lookups on the same private bus rather than the host's
# logind/system bus: headless tests must never inhibit or touch host power
# services, and the compositor's system-bus init expects a reachable bus.
export DBUS_SYSTEM_BUS_ADDRESS="${DBUS_SYSTEM_BUS_ADDRESS:-${DBUS_SESSION_BUS_ADDRESS:-}}"

WORK=$(mktemp -d)
LOG="$WORK/artery.log"
CFG="$WORK/config.json"
SOCKET="$WORK/control.sock"
COMPOSITOR_PID=""

cleanup() {
	if [ -n "${COMPOSITOR_PID:-}" ] && kill -0 "$COMPOSITOR_PID" 2>/dev/null; then
		kill -TERM "$COMPOSITOR_PID" 2>/dev/null || true
		for _ in $(seq 20); do
			kill -0 "$COMPOSITOR_PID" 2>/dev/null || break
			sleep 0.1
		done
		kill -KILL "$COMPOSITOR_PID" 2>/dev/null || true
		wait "$COMPOSITOR_PID" 2>/dev/null || true
	fi
	COMPOSITOR_PID=""
	if [ -n "${WORK:-}" ] && [ -d "$WORK" ]; then
		rm -rf "$WORK"
	fi
}
trap cleanup EXIT INT TERM

unset WAYLAND_DISPLAY
export XDG_RUNTIME_DIR="$WORK/run"
export XDG_STATE_HOME="$WORK/state"
export XDG_CONFIG_HOME="$WORK/config"
export XDG_CACHE_HOME="$WORK/cache"
mkdir -p "$XDG_RUNTIME_DIR" "$XDG_STATE_HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME"
chmod 700 "$XDG_RUNTIME_DIR"

failures=0
check() {
	local what=$1 expected=$2 got=$3
	if [ "$expected" = "$got" ]; then
		echo "ok: $what"
	else
		echo "FAIL: $what — wanted $expected, got ${got:-<empty>}" >&2
		failures=$((failures + 1))
	fi
}

# Write via a sibling temp file and atomic rename(2) onto the watched path.
atomic_write() {
	local content=$1
	local tmp="$CFG.new.$$"
	printf '%s\n' "$content" >"$tmp"
	mv -f "$tmp" "$CFG"
}

msg() {
	if command -v timeout >/dev/null 2>&1; then
		timeout 5 "$ARTERY" msg --socket "$SOCKET" "$@"
	else
		"$ARTERY" msg --socket "$SOCKET" "$@"
	fi
}

# The single `config` line answering `config.query` (fallback `view.query`).
config_now() {
	local out
	out=$(msg -t config.query 2>/dev/null || true)
	if ! printf '%s\n' "$out" | grep -q '"type":"config"'; then
		out=$(msg -t view.query 2>/dev/null || true)
	fi
	printf '%s\n' "$out" | grep '"type":"config"' | tail -1 || true
}

# One numeric key from the nested gaps object ("gaps.inner" or "gaps.outer").
gaps_field() {
	local key=$1
	config_now | sed -n "s/.*\"gaps\":{[^}]*\"$key\":\(-\{0,1\}[0-9][0-9]*\).*/\1/p" | head -1 || true
}

initial_json='{"layout":"tiling","gaps":{"inner":11,"outer":4}}'
printf '%s\n' "$initial_json" >"$CFG"

"$ARTERY" --headless --no-shell --watch-config \
	--config "$CFG" --socket "$SOCKET" >"$LOG" 2>&1 &
COMPOSITOR_PID=$!

# Bounded startup wait (up to 10s): socket answers and baseline config matches.
up=no
for _ in $(seq 1 100); do
	if ! kill -0 "$COMPOSITOR_PID" 2>/dev/null; then
		break
	fi
	if [ "$(gaps_field inner)" = "11" ] && [ "$(gaps_field outer)" = "4" ]; then
		up=yes
		break
	fi
	sleep 0.1
done
if [ "$up" != yes ]; then
	echo "FAIL: compositor never came up with baseline config on $SOCKET" >&2
	tail -30 "$LOG" >&2 || true
	exit 2
fi
echo "ok: headless compositor is up with baseline gaps (inner=11 outer=4)"

# --- 1. valid atomic-rename edit applies live --------------------------------
atomic_write '{"layout":"tiling","gaps":{"inner":29,"outer":7}}'
applied=no
for _ in $(seq 1 100); do
	if [ "$(gaps_field inner)" = "29" ] && [ "$(gaps_field outer)" = "7" ]; then
		applied=yes
		break
	fi
	if ! kill -0 "$COMPOSITOR_PID" 2>/dev/null; then
		break
	fi
	sleep 0.1
done
if [ "$applied" = yes ]; then
	echo "ok: valid atomic-rename edit applied live (inner=29 outer=7)"
else
	check "valid atomic-rename edit applies gaps.inner=29" "29" "$(gaps_field inner)"
	check "valid atomic-rename edit applies gaps.outer=7" "7" "$(gaps_field outer)"
fi

# --- 2. invalid JSON preserves previous config and logs an error -------------
log_lines_before=$(wc -l <"$LOG")
atomic_write '{"layout":"tiling","gaps":{"inner":999,"outer":'

err_logged=no
for _ in $(seq 1 50); do
	if tail -n "+$((log_lines_before + 1))" "$LOG" 2>/dev/null \
		| grep -Ei 'error|invalid|malformed|parse|fail' \
		| grep -Eiq 'config|reload'; then
		err_logged=yes
		break
	fi
	sleep 0.1
done

# Settle check: across a bounded window the invalid edit must never take
# effect (neither its bogus 999 values nor parser defaults of 0).
preserved=yes
for _ in $(seq 1 15); do
	inner_now=$(gaps_field inner)
	outer_now=$(gaps_field outer)
	if [ "$inner_now" != "29" ] || [ "$outer_now" != "7" ]; then
		preserved=no
		break
	fi
	sleep 0.1
done
check "invalid JSON preserves gaps.inner=29" "29" "$(gaps_field inner)"
check "invalid JSON preserves gaps.outer=7" "7" "$(gaps_field outer)"
check "invalid JSON never clobbers live config during settle window" "yes" "$preserved"
check "invalid JSON logs a config reload error" "yes" "$err_logged"
check "compositor survives invalid JSON" "yes" \
	"$(kill -0 "$COMPOSITOR_PID" 2>/dev/null && echo yes || echo no)"

# --- 3. removing a key restores its default ----------------------------------
# Omit the `gaps` key entirely: gaps.inner and gaps.outer default to 0.
atomic_write '{"layout":"tiling"}'
restored=no
for _ in $(seq 1 100); do
	if [ "$(gaps_field inner)" = "0" ] && [ "$(gaps_field outer)" = "0" ]; then
		restored=yes
		break
	fi
	if ! kill -0 "$COMPOSITOR_PID" 2>/dev/null; then
		break
	fi
	sleep 0.1
done
if [ "$restored" = yes ]; then
	echo "ok: removing gaps key restored defaults (inner=0 outer=0)"
else
	check "removing gaps key restores gaps.inner default 0" "0" "$(gaps_field inner)"
	check "removing gaps key restores gaps.outer default 0" "0" "$(gaps_field outer)"
fi

if [ "$failures" -ne 0 ]; then
	echo "FAIL: $failures config hot-reload check(s) failed; compositor log tail:" >&2
	tail -40 "$LOG" >&2 || true
	exit 1
fi
echo "all config hot-reload checks passed"
exit 0
