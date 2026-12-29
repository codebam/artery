#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# XDND -> Wayland COPY bridge: dragging UTF-8 text and text/uri-list from an
# X11 (XWayland) source onto a Wayland data-device target.
#
# Builds two tiny clients in the work directory: an X11 XDND v5 source
# (tests/xdnd-source.c) and a Wayland wl_data_device target
# (tests/xdnd-target.c). Everything is synthetic and headless: no real files
# are created or read, no live session or clipboard outside the private
# workdir is touched. Covers accepted text/uri-list drops, rejection, source
# cancellation, source disconnect, target disconnect, one XdndFinished per
# drop, and ordinary CLIPBOARD/PRIMARY preservation.
#
#   tests/xdnd-copy.test.sh build/artery
set -uo pipefail

viewport=${1:-build/artery}
if [ ! -x "$viewport" ]; then
	echo "missing $viewport — build first" >&2
	exit 2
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

if ! pkg-config --exists x11; then
	skip_or_fail "no libX11 to build the XDND source client against"
fi
if ! pkg-config --exists wayland-client; then
	skip_or_fail "no wayland-client to build the Wayland target against"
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
if [ ! -f "$protocolsdir/unstable/primary-selection/primary-selection-unstable-v1.xml" ]; then
	skip_or_fail "no wayland-protocols primary-selection-unstable-v1.xml"
fi
if ! command -v Xwayland >/dev/null 2>&1; then
	skip_or_fail "no Xwayland for the compositor to spawn"
fi
if ! command -v wl-copy >/dev/null 2>&1 || ! command -v wl-paste >/dev/null 2>&1; then
	skip_or_fail "no wl-clipboard to check CLIPBOARD/PRIMARY preservation"
fi

root=$(cd "$(dirname "$0")/.." && pwd)
workdir=$(mktemp -d) || exit 2
viewport_pid=
target_pid=
source_pid=
copy_pid=
primary_owner_pid=
cleanup_done=

cleanup() {
	if [ -n "$cleanup_done" ]; then
		return
	fi
	cleanup_done=1
	for p in "${source_pid:-}" "${target_pid:-}" "${copy_pid:-}" "${primary_owner_pid:-}" "${viewport_pid:-}"; do
		if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
			kill "$p" 2>/dev/null
			wait "$p" 2>/dev/null
		fi
	done
	rm -rf "$workdir"
}
trap cleanup EXIT INT TERM

source_bin=$workdir/xdnd-source
target_bin=$workdir/xdnd-target
# shellcheck disable=SC2046
if ! cc -O2 "$root/tests/xdnd-source.c" -o "$source_bin" $(pkg-config --cflags --libs x11); then
	echo "FAIL: tests/xdnd-source.c would not compile" >&2
	exit 1
fi
wayland-scanner client-header "$protocolsdir/stable/xdg-shell/xdg-shell.xml" "$workdir/xdg-shell-client-protocol.h" || exit 1
wayland-scanner private-code "$protocolsdir/stable/xdg-shell/xdg-shell.xml" "$workdir/xdg-shell-protocol.c" || exit 1
wayland-scanner client-header "$protocolsdir/unstable/primary-selection/primary-selection-unstable-v1.xml" "$workdir/primary-selection-unstable-v1-client-protocol.h" || exit 1
wayland-scanner private-code "$protocolsdir/unstable/primary-selection/primary-selection-unstable-v1.xml" "$workdir/primary-selection-unstable-v1-protocol.c" || exit 1
# shellcheck disable=SC2046
if ! cc -O2 -I"$workdir" "$root/tests/xdnd-target.c" "$workdir/xdg-shell-protocol.c" "$workdir/primary-selection-unstable-v1-protocol.c" -o "$target_bin" $(pkg-config --cflags --libs wayland-client); then
	echo "FAIL: tests/xdnd-target.c would not compile" >&2
	exit 1
fi

export XDG_RUNTIME_DIR="$workdir/runtime"
mkdir -p "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"
export XDG_STATE_HOME="$workdir/state"
export XDG_CONFIG_HOME="$workdir/config"
mkdir -p "$XDG_STATE_HOME" "$XDG_CONFIG_HOME"
unset WAYLAND_DISPLAY
unset DBUS_SESSION_BUS_ADDRESS
printf '{"tray": false}\n' >"$workdir/config.json"

log=$workdir/compositor.log
socket=$workdir/control.sock
"$viewport" --headless --width 1280 --height 720 --socket "$socket" --config "$workdir/config.json" >"$log" 2>&1 &
viewport_pid=$!

display=
wayland_display=
for _ in $(seq 1 150); do
	if ! kill -0 "$viewport_pid" 2>/dev/null; then
		echo "FAIL: the compositor exited before Xwayland was up" >&2
		cat "$log" >&2
		exit 1
	fi
	display=$(sed -n 's/.*Xwayland ready on \(:[0-9]*\).*/\1/p' "$log" | head -1)
	wayland_display=$(sed -n 's/.*WAYLAND_DISPLAY=\([A-Za-z0-9_-]*\).*/\1/p' "$log" | head -1)
	if [ -n "$display" ] && [ -n "$wayland_display" ]; then
		break
	fi
	sleep 0.1
done
if [ -z "$display" ] || [ -z "$wayland_display" ]; then
	echo "FAIL: the compositor never named an X display and a Wayland one" >&2
	cat "$log" >&2
	exit 1
fi
export WAYLAND_DISPLAY="$wayland_display"
export DISPLAY="$display"

failures=0
check() {
	local what=$1 expected=$2 got=$3
	if [ "$expected" = "$got" ]; then
		echo "ok: $what"
	else
		echo "FAIL: $what — wanted '$expected', got '$got'" >&2
		failures=$((failures + 1))
	fi
}

check_contains() {
	local what=$1 needle=$2 file=$3
	if grep -Fq "$needle" "$file"; then
		echo "ok: $what"
	else
		echo "FAIL: $what — missing '$needle' in $file" >&2
		tail -30 "$file" >&2 || true
		failures=$((failures + 1))
	fi
}

check_not_contains() {
	local what=$1 needle=$2 file=$3
	if grep -Fq "$needle" "$file"; then
		echo "FAIL: $what — unexpected '$needle' in $file" >&2
		tail -30 "$file" >&2 || true
		failures=$((failures + 1))
	else
		echo "ok: $what"
	fi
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

wait_view() {
	local title=$1 id= n=0
	while [ "$n" -lt 150 ]; do
		id=$("$viewport" msg --socket "$socket" -t view.query 2>/dev/null \
			| grep "\"title\":\"$title\"" \
			| sed -n 's/.*"id":\([0-9]*\).*/\1/p' | head -1)
		[ -n "$id" ] && { printf '%s' "$id"; return 0; }
		sleep 0.05
		n=$((n + 1))
	done
	return 1
}

wait_view_gone() {
	local title=$1 n=0
	while [ "$n" -lt 150 ]; do
		if "$viewport" msg --socket "$socket" -t view.query 2>/dev/null \
			| grep "\"title\":\"$title\"" >/dev/null; then
			sleep 0.05
			n=$((n + 1))
			continue
		fi
		return 0
	done
	return 1
}

place_view() {
	local id=$1 x=$2 y=$3 w=$4 h=$5
	"$viewport" msg --socket "$socket" -t view.layout --id "$id" \
		--x "$x" --y "$y" --width "$w" --height "$h" >/dev/null 2>&1
	sleep 0.1
}

move_pointer_to_target() {
	"$viewport" msg --socket "$socket" -t input.pointer --x 750 --y 300 >/dev/null 2>&1
	sleep 0.1
}

log_tail_on_fail() {
	local file=$1
	echo "----- $file -----" >&2
	tail -40 "$file" >&2 || true
}

start_target() {
	local tag=$1 reject=${2:-0}
	tlog=$workdir/target-$tag.log
	terr=$workdir/target-$tag.err
	if [ "$reject" = 1 ]; then
		"$target_bin" --reject >"$tlog" 2>"$terr" &
	else
		"$target_bin" --accept "$3" >"$tlog" 2>"$terr" &
	fi
	target_pid=$!
	if ! wait_file_pattern "$tlog" "mapped" 200; then
		echo "FAIL: Wayland target did not map" >&2
		log_tail_on_fail "$tlog"
		kill "$target_pid" 2>/dev/null
		wait "$target_pid" 2>/dev/null
		target_pid=
		failures=$((failures + 1))
		return 1
	fi
	local view_id
	view_id=$(wait_view "XDND Target") || {
		echo "FAIL: Wayland target never became a view" >&2
		log_tail_on_fail "$terr"
		return 1
	}
	place_view "$view_id" 500 100 500 400
	"$viewport" msg --socket "$socket" -t view.focus --id "$view_id" >/dev/null 2>&1 || true
	move_pointer_to_target
	return 0
}

stop_target() {
	if [ -n "${target_pid:-}" ] && kill -0 "$target_pid" 2>/dev/null; then
		kill "$target_pid" 2>/dev/null
		wait "$target_pid" 2>/dev/null || true
	fi
	target_pid=
	wait_view_gone "XDND Target" || true
}

start_source() {
	local tag=$1
	shift
	slog=$workdir/source-$tag.log
	serr=$workdir/source-$tag.err
	start_file=$workdir/source-$tag.start
	"$source_bin" --start-file "$start_file" "$@" >"$slog" 2>"$serr" &
	source_pid=$!
	if ! wait_file_pattern "$slog" "target 0x" 200; then
		return 1
	fi
	# Source window mapped; put it out of the pointer's way, then let it start.
	local sid
	sid=$(wait_view "XDND Source" 2>/dev/null || true)
	if [ -n "$sid" ]; then
		place_view "$sid" 20 20 200 120
	fi
	move_pointer_to_target
	: >"$start_file"
	return 0
}

wait_source() {
	local tries=${1:-200} n=0
	while kill -0 "$source_pid" 2>/dev/null && [ "$n" -lt "$tries" ]; do
		sleep 0.05
		n=$((n + 1))
	done
	if kill -0 "$source_pid" 2>/dev/null; then
		kill "$source_pid" 2>/dev/null
		wait "$source_pid" 2>/dev/null || true
		source_pid=
		return 124
	fi
	wait "$source_pid"
	local rc=$?
	source_pid=
	return "$rc"
}

hex_of() {
	printf '%s' "$1" | od -An -tx1 | tr -d ' \n'
}

bytes_of() {
	printf '%s' "$1" | wc -c | tr -d ' \n'
}

# An X11 PRIMARY owner plus a Wayland zwp_primary_selection reader prove the
# ordinary PRIMARY selection (and its bridge) survives every XDND operation.
"$source_bin" --primary-owner "primary sentinel" >"$workdir/primary-owner.log" 2>"$workdir/primary-owner.err" &
primary_owner_pid=$!
if ! wait_file_pattern "$workdir/primary-owner.log" "primary-owner-ready" 150; then
	echo "FAIL: X11 PRIMARY owner never became ready" >&2
	log_tail_on_fail "$workdir/primary-owner.log"
	exit 1
fi
prim_hex=$(hex_of "primary sentinel")

check_primary_preserved() {
	local what=$1 got_x= got_w= n=0
	while [ "$n" -lt 40 ]; do
		got_x=$("$source_bin" --primary-read 2>/dev/null || true)
		[ "$got_x" = "primary-read primary sentinel" ] && break
		sleep 0.05
		n=$((n + 1))
	done
	check "$what (X11 PRIMARY)" "primary-read primary sentinel" "$got_x"
	got_w=
	n=0
	while [ "$n" -lt 40 ]; do
		got_w=$(timeout 8 "$target_bin" --primary-check --primary-mime 'text/plain;charset=utf-8' 2>/dev/null || true)
		if printf '%s\n' "$got_w" | grep -Fq "primary-data-hex $prim_hex"; then
			break
		fi
		sleep 0.05
		n=$((n + 1))
	done
	if printf '%s\n' "$got_w" | grep -Fq "primary-data-hex $prim_hex"; then
		echo "ok: $what (Wayland primary)"
	else
		echo "FAIL: $what (Wayland primary) — got: $got_w" >&2
		failures=$((failures + 1))
	fi
}

# ---------------------------------------------------------------------------
# Preserve ordinary Wayland CLIPBOARD and PRIMARY for the whole run.
# ---------------------------------------------------------------------------
printf 'clipboard sentinel' | wl-copy --foreground >/dev/null 2>&1 &
copy_pid=$!
clip_ok=
for _ in $(seq 1 50); do
	clip_ok=$(timeout 5 wl-paste --no-newline 2>/dev/null || true)
	[ "$clip_ok" = "clipboard sentinel" ] && break
	sleep 0.1
done
check "ordinary CLIPBOARD starts populated" "clipboard sentinel" "$clip_ok"
check_primary_preserved "ordinary PRIMARY starts populated"

# ---------------------------------------------------------------------------
# 1. UTF-8 text drop: X11 source offers 4 types via XdndTypeList.
# ---------------------------------------------------------------------------
text_payload='XDND text — héllo ✓'
text_hex=$(hex_of "$text_payload")
if start_target text 0 'text/plain;charset=utf-8'; then
	tlog_text=$tlog
	if start_source text --offer text --payload "$text_payload" --x 750 --y 300 --mode drop; then
		rc=0
		wait_source 300 || rc=$?
		check "text source exits cleanly" "0" "$rc"
		slog_text=$slog
		serr_text=$serr
	else
		rc=1
		echo "FAIL: text source never found an XdndAware target" >&2
		log_tail_on_fail "${slog:-/nonexistent}"
		failures=$((failures + 1))
	fi
	# Target events are asynchronous relative to source exit; wait for data/finish.
	wait_file_pattern "$tlog_text" "finish-sent" 150 || true
	check_contains "text target saw offer mime text/plain;charset=utf-8" "offer mime=text/plain;charset=utf-8" "$tlog_text"
	check_contains "text target saw source actions copy" "source-actions actions=1" "$tlog_text"
	check_contains "text target saw action copy" "action 1" "$tlog_text"
	check_contains "text target saw drop" "drop" "$tlog_text"
	check_contains "text target saw finish request" "finish-sent" "$tlog_text"
	check_contains "text target got byte-exact UTF-8 payload" "data-hex $text_hex" "$tlog_text"
	check_contains "text target got expected byte length" "data-len $(bytes_of "$text_payload")" "$tlog_text"
	motions=$(grep -c '^motion ' "$tlog_text" || true)
	if [ "${motions:-0}" -ge 1 ]; then
		echo "ok: text target saw motion"
	else
		echo "FAIL: text target saw no motion" >&2
		failures=$((failures + 1))
	fi
	if [ -f "${slog_text:-/nonexistent}" ]; then
		check_contains "text source saw XdndStatus copy" "status 1 action=copy" "$slog_text"
		check_contains "text source saw second XdndStatus copy" "status 2 action=copy" "$slog_text"
		check_contains "text source answered SelectionRequest" "selection-request mime=UTF8_STRING" "$slog_text"
		check_contains "text source got one accepted finish" "finished accepted=1 action=copy count=1" "$slog_text"
		finishes=$(grep -c '^finished-event ' "$slog_text" || true)
		check "text source saw exactly one XdndFinished" "1" "${finishes:-0}"
	fi
else
	echo "FAIL: could not start text target" >&2
	failures=$((failures + 1))
fi
stop_target
check "CLIPBOARD preserved after text drop" "clipboard sentinel" "$(timeout 5 wl-paste --no-newline 2>/dev/null || true)"

# ---------------------------------------------------------------------------
# 2. text/uri-list drop: X11 source offers one type inline (no TypeList).
# ---------------------------------------------------------------------------
uri_payload=$'file:///tmp/xdnd-a.txt\r\nfile:///tmp/xdnd-b%20c.png\r\n'
uri_hex=$(hex_of "$uri_payload")
if start_target uri 0 'text/uri-list'; then
	tlog_uri=$tlog
	if start_source uri --offer uri --payload "$uri_payload" --x 750 --y 300 --mode drop; then
		rc=0
		wait_source 300 || rc=$?
		check "uri-list source exits cleanly" "0" "$rc"
		slog_uri=$slog
	else
		echo "FAIL: uri-list source never started" >&2
		failures=$((failures + 1))
	fi
	wait_file_pattern "$tlog_uri" "finish-sent" 150 || true
	check_contains "uri-list target saw text/uri-list offer" "offer mime=text/uri-list" "$tlog_uri"
	check_not_contains "uri-list target did not get text mimes" "offer mime=text/plain" "$tlog_uri"
	check_contains "uri-list target got byte-exact CRLF payload" "data-hex $uri_hex" "$tlog_uri"
	check_contains "uri-list target saw finish request" "finish-sent" "$tlog_uri"
	if [ -f "${slog_uri:-/nonexistent}" ]; then
		check_contains "uri-list source answered text/uri-list SelectionRequest" "selection-request mime=text/uri-list" "$slog_uri"
		check_contains "uri-list source got one accepted finish" "finished accepted=1 action=copy count=1" "$slog_uri"
		finishes=$(grep -c '^finished-event ' "$slog_uri" || true)
		check "uri-list source saw exactly one XdndFinished" "1" "${finishes:-0}"
	fi
else
	echo "FAIL: could not start uri-list target" >&2
	failures=$((failures + 1))
fi
stop_target
check_primary_preserved "PRIMARY preserved after uri-list drop"

# ---------------------------------------------------------------------------
# 3. Rejection: Wayland target refuses the offer; drop becomes Finished(not
#    accepted), target gets leave, no data/finish, source is not stuck.
# ---------------------------------------------------------------------------
if start_target reject 1; then
	tlog_reject=$tlog
	if start_source reject --offer text --payload 'reject me' --x 750 --y 300 --mode reject; then
		rc=0
		wait_source 300 || rc=$?
		check "rejected source exits cleanly" "0" "$rc"
		slog_reject=$slog
	else
		echo "FAIL: rejected source never started" >&2
		failures=$((failures + 1))
	fi
	wait_file_pattern "$tlog_reject" "leave" 150 || true
	check_contains "rejected target explicitly rejected" "accept-rejected" "$tlog_reject"
	check_contains "rejected target received leave" "leave" "$tlog_reject"
	check_not_contains "rejected target received no drop" "drop" "$tlog_reject"
	check_not_contains "rejected target received no data" "data-len" "$tlog_reject"
	if [ -f "${slog_reject:-/nonexistent}" ]; then
		check_contains "rejected source got one unaccepted finish" "finished accepted=0 action=none count=1" "$slog_reject"
		finishes=$(grep -c '^finished-event ' "$slog_reject" || true)
		check "rejected source saw exactly one XdndFinished" "1" "${finishes:-0}"
	fi
else
	echo "FAIL: could not start rejection target" >&2
	failures=$((failures + 1))
fi
stop_target
check "CLIPBOARD preserved after rejection" "clipboard sentinel" "$(timeout 5 wl-paste --no-newline 2>/dev/null || true)"

# ---------------------------------------------------------------------------
# 4. Source cancellation (XdndLeave): target leaves, no drop/finish, no stuck drag.
# ---------------------------------------------------------------------------
if start_target cancel 0 'text/plain;charset=utf-8'; then
	tlog_cancel=$tlog
	hold_cancel=$workdir/cancel.hold
	if start_source cancel --offer text --payload 'cancelled drag' --x 750 --y 300 --mode cancel --hold-file "$hold_cancel"; then
		wait_file_pattern "$tlog_cancel" "enter" 150 || true
		check_contains "cancel target saw enter before leave" "enter" "$tlog_cancel"
		: >"$hold_cancel"
		rc=0
		wait_source 300 || rc=$?
		check "cancel source exits cleanly" "0" "$rc"
		slog_cancel=$slog
	else
		echo "FAIL: cancel source never started" >&2
		failures=$((failures + 1))
	fi
	wait_file_pattern "$tlog_cancel" "leave" 150 || true
	check_contains "cancel target received leave" "leave" "$tlog_cancel"
	check_not_contains "cancel target received no drop" "drop" "$tlog_cancel"
	check_not_contains "cancel target received no data" "data-len" "$tlog_cancel"
	if [ -f "${slog_cancel:-/nonexistent}" ]; then
		check_contains "cancel source saw leave-sent" "leave-sent" "$slog_cancel"
		check_contains "cancel source saw no finish" "finished count=0" "$slog_cancel"
	fi
else
	echo "FAIL: could not start cancel target" >&2
	failures=$((failures + 1))
fi
stop_target
check "CLIPBOARD preserved after cancellation" "clipboard sentinel" "$(timeout 5 wl-paste --no-newline 2>/dev/null || true)"

# ---------------------------------------------------------------------------
# 5. Source disconnect mid-drag: X11 client disappears; target leaves cleanly.
# ---------------------------------------------------------------------------
if start_target srcdisc 0 'text/plain;charset=utf-8'; then
	tlog_srcdisc=$tlog
	hold_srcdisc=$workdir/srcdisc.hold
	if start_source srcdisc --offer text --payload 'gone source' --x 750 --y 300 --mode disconnect --hold-file "$hold_srcdisc"; then
		wait_file_pattern "$tlog_srcdisc" "enter" 150 || true
		check_contains "source-disconnect target saw enter" "enter" "$tlog_srcdisc"
		: >"$hold_srcdisc"
		rc=0
		wait_source 300 || rc=$?
		check "disconnecting source exits cleanly" "0" "$rc"
		slog_srcdisc=$slog
	else
		echo "FAIL: source-disconnect source never started" >&2
		failures=$((failures + 1))
	fi
	wait_file_pattern "$tlog_srcdisc" "leave" 200 || true
	check_contains "source-disconnect target received leave" "leave" "$tlog_srcdisc"
	check_not_contains "source-disconnect target received no drop" "drop" "$tlog_srcdisc"
	check_not_contains "source-disconnect target received no data" "data-len" "$tlog_srcdisc"
	if [ -f "${slog_srcdisc:-/nonexistent}" ]; then
		check_contains "disconnecting source logged disconnect" "disconnecting" "$slog_srcdisc"
	fi
	if kill -0 "$viewport_pid" 2>/dev/null; then
		echo "ok: compositor survived source disconnect"
	else
		echo "FAIL: compositor died after source disconnect" >&2
		failures=$((failures + 1))
	fi
else
	echo "FAIL: could not start source-disconnect target" >&2
	failures=$((failures + 1))
fi
stop_target

# ---------------------------------------------------------------------------
# 6. Target disconnect mid-drag: Wayland target disappears before Drop; the
#    X11 source still gets exactly one XdndFinished(not accepted) and the
#    compositor stays usable for the recovery drag below.
# ---------------------------------------------------------------------------
if start_target tgtdisc 0 'text/plain;charset=utf-8'; then
	tlog_tgtdisc=$tlog
	hold_tgtdisc=$workdir/tgtdisc.hold
	if start_source tgtdisc --offer text --payload 'target gone' --x 750 --y 300 --mode drop --hold-file "$hold_tgtdisc"; then
		wait_file_pattern "$tlog_tgtdisc" "enter" 150 || true
		check_contains "target-disconnect target saw enter" "enter" "$tlog_tgtdisc"
		stop_target
		: >"$hold_tgtdisc"
		rc=0
		wait_source 300 || rc=$?
		check "target-disconnect source exits cleanly" "0" "$rc"
		slog_tgtdisc=$slog
		wait_file_pattern "$slog_tgtdisc" "finished accepted=" 100 || true
		check_contains "target-disconnect source got one unaccepted finish" "finished accepted=0 action=none count=1" "$slog_tgtdisc"
		finishes=$(grep -c '^finished-event ' "$slog_tgtdisc" || true)
		check "target-disconnect source saw exactly one XdndFinished" "1" "${finishes:-0}"
	else
		echo "FAIL: target-disconnect source never started" >&2
		failures=$((failures + 1))
	fi
else
	echo "FAIL: could not start target-disconnect target" >&2
	failures=$((failures + 1))
fi
stop_target
if kill -0 "$viewport_pid" 2>/dev/null; then
	echo "ok: compositor survived target disconnect"
else
	echo "FAIL: compositor died after target disconnect" >&2
	failures=$((failures + 1))
fi

# ---------------------------------------------------------------------------
# 7. Recovery drag after reject/cancel/disconnect: a normal text copy still
#    works with byte-exact payload and one finish, and clipboard is untouched.
# ---------------------------------------------------------------------------
recovery_payload='after cleanup ✓'
recovery_hex=$(hex_of "$recovery_payload")
if start_target recovery 0 'text/plain;charset=utf-8'; then
	tlog_recovery=$tlog
	if start_source recovery --offer text --payload "$recovery_payload" --x 750 --y 300 --mode drop; then
		rc=0
		wait_source 300 || rc=$?
		check "recovery source exits cleanly" "0" "$rc"
		slog_recovery=$slog
	else
		echo "FAIL: recovery source never started" >&2
		failures=$((failures + 1))
	fi
	wait_file_pattern "$tlog_recovery" "finish-sent" 150 || true
	check_contains "recovery target got byte-exact payload" "data-hex $recovery_hex" "$tlog_recovery"
	if [ -f "${slog_recovery:-/nonexistent}" ]; then
		check_contains "recovery source got one accepted finish" "finished accepted=1 action=copy count=1" "$slog_recovery"
	fi
else
	echo "FAIL: could not start recovery target" >&2
	failures=$((failures + 1))
fi
stop_target

check "CLIPBOARD preserved at end of run" "clipboard sentinel" "$(timeout 5 wl-paste --no-newline 2>/dev/null || true)"
check_primary_preserved "PRIMARY preserved at end of run"

if [ "$failures" -ne 0 ]; then
	echo "FAIL: $failures XDND copy check(s) failed" >&2
	exit 1
fi
echo "ok: XDND -> Wayland COPY bridge checks passed"
