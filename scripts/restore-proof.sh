#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# The exit restore, on the machine that actually has a panel.
#
# Started by viewport-bench@restore-proof.service on tty2 with a logind seat
# session, the same way the benchmark harness is. Install it beside that
# harness and start the unit:
#
#   cp scripts/restore-proof.sh ~/bench/restore-proof.sh
#   systemctl start viewport-bench@restore-proof.service
#
# The unit lives in `steamdeck/configuration/bench.nix` in codebam/nixos. Point
# ARTERY_BIN (or VIEWPORT_BIN) at the build under test. Unset, the script prefers
# `result/bin/artery` or `build/artery` (from the invocation directory or beside
# this script), then falls back to `viewport-restore/bin/viewport` beside it.
#
# What it establishes:
#
#   * the compositor starts on a real DRM seat, serves its Wayland display and
#     IPC control socket, applies a client gamma tint (gammastep), and exits 0
#     through its clean `msg quit` teardown — the teardown that calls
#     `DrmDevice.restore_state()` before tearing down scanout framebuffers;
#   * a night-light tint held by a still-connected client either gets restored
#     or visibly survives on tty1 (normal colour vs orange cast).
#
# Caveat: Artery's Blood shutdown discards the `restore_state()` return value and
# logs no DRM restore line, so this script cannot prove the atomic restore result
# from a log grep. It reports that honestly (non-zero exit, unproven) rather than
# matching deleted Smithay strings and passing vacuously.
set -uo pipefail
orig_pwd=$PWD
cd "$(dirname "$0")"

BIN=${ARTERY_BIN:-${VIEWPORT_BIN:-}}
if [ -z "$BIN" ]; then
	for candidate in "$orig_pwd/result/bin/artery" "$orig_pwd/build/artery" \
		"$PWD/result/bin/artery" "$PWD/build/artery" \
		"$PWD/viewport-restore/bin/viewport"; do
		if [ -x "$candidate" ]; then
			BIN=$candidate
			break
		fi
	done
fi
if [ -z "$BIN" ]; then
	BIN=$PWD/viewport-restore/bin/viewport
fi
LOG=$PWD/restore-proof.log
RUNTIME=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
export XDG_RUNTIME_DIR="$RUNTIME"
CONFIG=$PWD/restore-proof.json
: >"$LOG"
say() { echo "$*" | tee -a "$LOG"; }

# Reap what we started on every way out — normal failure exits, the final
# verdict exits, and a signal (systemd stop, Ctrl-C) alike. Without this an
# early exit orphans the compositor (still holding the seat and the DRM
# master) and the tint client. Killing the compositor first mirrors the
# normal path below: it goes away while gammastep is still connected.
VP=
GAMMA=
cleanup() {
	trap - EXIT INT TERM HUP
	rm -f "$CONFIG"
	if [ -n "$VP" ]; then
		kill "$VP" 2>/dev/null || true
		wait "$VP" 2>/dev/null || true
		VP=
	fi
	if [ -n "$GAMMA" ]; then
		kill "$GAMMA" 2>/dev/null || true
		wait "$GAMMA" 2>/dev/null || true
		GAMMA=
	fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

if [ ! -x "$BIN" ]; then
	say "FAIL: no compositor at $BIN"
	exit 2
fi
# A minimal config: the proof is about the DRM exit path, and the deck's own
# config carries a desktop worth of startup commands that would only add noise.
printf '{}\n' >"$CONFIG"

"$BIN" --drm --config "$CONFIG" --exit-after 40 >>"$LOG" 2>&1 &
VP=$!

display=
for _ in $(seq 1 400); do
	display=$(sed -n 's/.*WAYLAND_DISPLAY=\([^ ]*\).*/\1/p' "$LOG" | head -1)
	[ -n "$display" ] && break
	kill -0 "$VP" 2>/dev/null || break
	sleep 0.1
done
if [ -z "$display" ]; then
	say "FAIL: the compositor never announced a display"
	tail -20 "$LOG" | sed 's/^/    /'
	exit 1
fi
SOCK=
for _ in $(seq 1 30); do
	for candidate in "$RUNTIME/artery-$display.sock" "$RUNTIME/viewport-$display.sock"; do
		if [ -S "$candidate" ]; then
			SOCK=$candidate
			break
		fi
	done
	[ -n "$SOCK" ] && break
	# default_socket_path() keys the socket name off the startup WAYLAND_DISPLAY
	# env, which can differ from the bound $display. Only consider sockets bound
	# after our config was written so a pre-existing session is never targeted.
	for candidate in "$RUNTIME"/artery-*.sock "$RUNTIME"/viewport-*.sock; do
		[ -S "$candidate" ] || continue
		if [ "$candidate" -nt "$CONFIG" ]; then
			SOCK=$candidate
			break
		fi
	done
	[ -n "$SOCK" ] && break
	sleep 0.1
done
if [ -z "$SOCK" ]; then
	say "FAIL: no control socket at $RUNTIME/artery-$display.sock or $RUNTIME/viewport-$display.sock"
	exit 1
fi
# Name this session's display for everything started from here on. The quit
# below still passes --socket "$SOCK" outright: with no socket named, msg
# falls back to $VIEWPORT_SOCKET and then to the newest socket in the
# runtime dir, which on a machine with a live user session is that
# session's — and -t quit would end it instead of ours.
export WAYLAND_DISPLAY="$display"
say "ok: compositor up on $display (control socket $SOCK)"

# A tint held by a client that stays connected until the compositor is gone.
# gammastep speaks wlr-gamma-control, which is how a night light sets the LUT.
WAYLAND_DISPLAY="$display" nix shell nixpkgs#gammastep -c \
	gammastep -m wayland -l 0:0 -t 3000 -T 3000 >>"$LOG" 2>&1 &
GAMMA=$!
if ! kill -0 "$GAMMA" 2>/dev/null; then
	GSTATUS=0
	wait "$GAMMA" || GSTATUS=$?
	GAMMA=
	say "FAIL: gammastep launcher exited immediately (status $GSTATUS)"
	tail -20 "$LOG" | sed 's/^/    /'
	exit 1
fi
sleep 5
if ! kill -0 "$GAMMA" 2>/dev/null; then
	GSTATUS=0
	wait "$GAMMA" || GSTATUS=$?
	GAMMA=
	say "FAIL: gammastep exited during startup (status $GSTATUS); the tint was not held"
	tail -20 "$LOG" | sed 's/^/    /'
	exit 1
fi
if grep -qi "temperature" "$LOG"; then
	say "ok: gammastep applied a 3000K tint"
else
	say "warn: gammastep said nothing about the temperature; the restore check still stands"
fi

# Quit while the tint client is still running: nothing resets the ramp on the
# way out except the compositor's own restore. --socket is not optional: see
# the WAYLAND_DISPLAY export above.
if ! "$BIN" msg --socket "$SOCK" -t quit >>"$LOG" 2>&1; then
	say "FAIL-quit: the compositor did not accept the quit, so waiting for it would block until --exit-after fires"
	exit 1
fi
wait "$VP"
STATUS=$?
VP=
kill "$GAMMA" 2>/dev/null || true
wait "$GAMMA" 2>/dev/null || true
GAMMA=
if [ "$STATUS" -ne 0 ]; then
	say "FAIL: compositor exited with status $STATUS (expected 0; crash or failed teardown)"
	tail -30 "$LOG" | sed 's/^/    /'
	exit 1
fi
say "ok: compositor exited cleanly with status 0 after msg quit"

# ArteryRuntime.shutdown() in apps/artery/runtime.blood runs
# `let _ = d_ref.restore_state()`, discarding the return value from
# vein_drm_restore_state() (pkg/vein/c/vein_drm_gbm.c), and logs nothing about
# it. There is no Blood log line that proves the atomic restore ran or was
# accepted by the kernel; the Smithay strings this script used to grep for do
# not exist in Blood.
if grep -qiE "failed to restore|restore.*(failed|error)|atomic.*(commit|restore).*(failed|error)" "$LOG"; then
	say "FAIL: the compositor log reports a restore/atomic commit failure"
	grep -niE "failed to restore|restore.*(failed|error)|atomic.*(commit|restore).*(failed|error)" "$LOG" | sed 's/^/    /'
	exit 1
fi
say "FAIL (unproven): Artery/Blood has no DRM restore_state() log instrumentation; clean exit 0 cannot prove the kernel accepted the restore"
say "look at tty1 now: normal colour (not orange) is visual evidence of gamma restore; log instrumentation around d_ref.restore_state() is needed for an automated PASS"
exit 1
