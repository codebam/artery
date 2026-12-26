#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# A shell change never moves a game's camera.
#
# The cursor is captured by a game (hidden cursor, a grab, Xwayland's pointer
# lock behind it), and then the shell does what pressing Mod4 does: it reveals
# the bar, opens a menu over the pointer and closes it again. None of that
# touches the mouse — but each of those is a `shell.overlay` change, and the
# compositor re-hit-tests the pointer when the shell's stack changes, then
# sends the result as a motion to the surface under it. For a client holding a
# lock that motion is an absolute position in its own coordinates, and a game
# reads every absolute position as aim: a keystroke fired the camera.
#
# The client plays the game's half (see tests/xwayland-warp-hint-client.c). It
# counts the motions that land where it warped to; anything at all arriving
# while it holds the lock and nothing else is happening is the compositor
# inventing input. `noextents` is the control — a window whose surface and
# content agree, where the invented motion would at least have been accurate,
# and where the count must be zero for the same reason.
#
#   tests/xwayland-capture-overlay.test.sh build/viewport
set -uo pipefail

viewport=${1:-build/viewport}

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

# A dependency this suite cannot run without. Outside strict mode that is
# the automake skip (77) a machine without the package has always had;
# under VIEWPORT_STRICT_TESTS or CI it is a failure, because a green run
# over a suite that never ran is exactly what strict mode exists to
# prevent. Mirrors tests/view-ipc.test.sh, the one suite that already
# enforced this. VIEWPORT_STRICT_TESTS=0 forces the old skip under CI.
# Capability probes further down (an X server without an extension, a bus
# with no portal frontend) stay plain 77s: they describe the machine, not
# a package this shell is missing.
skip_or_fail() {
	if strict_tests; then
		echo "FAIL: $1" >&2
		exit 1
	fi
	echo "SKIP: $1"
	exit 77
}

if ! pkg-config --exists x11 xfixes; then
	skip_or_fail "no libX11/libXfixes to build the X client against"
fi

if ! command -v Xwayland >/dev/null 2>&1; then
	skip_or_fail "no Xwayland for the compositor to spawn"
fi

root=$(cd "$(dirname "$0")/.." && pwd)
workdir=$(mktemp -d) || exit 2
viewport_pid=
client_pid=
cleanup_done=

cleanup() {
	if [ -n "$cleanup_done" ]; then
		return
	fi
	cleanup_done=1
	for pid in $client_pid $viewport_pid; do
		[ -n "$pid" ] && kill "$pid" 2>/dev/null
	done
	wait 2>/dev/null
	rm -rf "$workdir"
}
trap cleanup EXIT INT TERM

client=$workdir/warp-hint-client
# shellcheck disable=SC2046 # pkg-config output is a word list on purpose
if ! cc "$root/tests/xwayland-warp-hint-client.c" -o "$client" $(pkg-config --cflags --libs x11 xfixes); then
	# pkg-config above already gated the missing package, so the headers were
	# there and this is the C source (or the compiler) failing: a defect in
	# the tree, not a machine that cannot run the suite. A skip here hid a
	# broken test client outside strict mode.
	echo "FAIL: the X client would not compile" >&2
	exit 1
fi

# A private runtime dir: this starts its own compositor and must not join,
# or be joined to, the one the developer is sitting in — and its private
# state dir, so it does not restore the developer's saved session layout.
export XDG_RUNTIME_DIR="$workdir/run"
export XDG_STATE_HOME="$workdir/state"
mkdir -p "$XDG_RUNTIME_DIR" "$XDG_STATE_HOME"
unset WAYLAND_DISPLAY

log=$workdir/viewport.log
VIEWPORT_POINTER_DEBUG=1 "$viewport" --headless --width 1920 --height 1080 >"$log" 2>&1 &
viewport_pid=$!

# Convert a seconds timeout (integer or fractional) to 0.05s poll ticks.
poll_ticks() {
	awk -v s="$1" 'BEGIN { n = int(s * 20 + 0.5); if (n < 1) n = 1; print n }'
}

# Wait up to $2 seconds (0.05s poll) for $log to contain $1 after line $3
# (default 0). Fails early if the compositor exits.
wait_for_log() {
	local pattern=$1 timeout=${2:-10} since=${3:-0}
	local tries i
	tries=$(poll_ticks "$timeout")
	for ((i = 0; i < tries; i++)); do
		if grep -qF -- "$pattern" \
			<(tail -n +"$((since + 1))" "$log" 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g'); then
			return 0
		fi
		kill -0 "$viewport_pid" 2>/dev/null || return 1
		sleep 0.05
	done
	return 1
}

if ! wait_for_log 'Xwayland ready on :' 20; then
	if ! kill -0 "$viewport_pid" 2>/dev/null; then
		echo "the compositor exited before Xwayland was up" >&2
	else
		echo "Xwayland never came up" >&2
	fi
	cat "$log" >&2
	exit 1
fi
if ! wait_for_log 'control socket at ' 20; then
	if ! kill -0 "$viewport_pid" 2>/dev/null; then
		echo "the compositor exited before its control socket was up" >&2
	else
		echo "the control socket never came up" >&2
	fi
	cat "$log" >&2
	exit 1
fi

display=$(sed -n 's/.*Xwayland ready on \(:[0-9]*\).*/\1/p' "$log" | head -1)
sock=$(sed -n 's/.*control socket at \(.*\)$/\1/p' "$log" | head -1)

if [ -z "$display" ]; then
	echo "Xwayland never came up" >&2
	cat "$log" >&2
	exit 1
fi
if [ -z "$sock" ]; then
	echo "the compositor never published a control socket" >&2
	cat "$log" >&2
	exit 1
fi

msg() {
	"$viewport" msg --socket "$sock" "$@" >/dev/null 2>&1
}

# Only lines after `$mark`, a phase's own cut of the log.
# The log is caught in process substitution so a matching `grep -q` exiting
# early cannot leave tail/sed at SIGPIPE under pipefail and turn a hit into
# a failure; the function's status is grep's.
log_since() {
	grep "$@" < <(tail -n +"$((mark + 1))" "$log" | sed 's/\x1b\[[0-9;]*m//g')
}

fifo=$workdir/client.fifo
mkfifo "$fifo"
client_out=$workdir/client.log

# Lines in $client_out matching ERE $1 (0 when none or missing).
output_count() {
	local count
	count=$(grep -cE -- "$1" "$client_out" 2>/dev/null || true)
	printf '%s' "${count:-0}"
}

# Wait up to $3 seconds (0.05s poll) for $client_out to hold at least $2
# lines matching ERE $1. Fails early if the client exits.
wait_for_output() {
	local pattern=$1 want=${2:-1} timeout=${3:-5}
	local tries i
	tries=$(poll_ticks "$timeout")
	for ((i = 0; i < tries; i++)); do
		if [ "$(output_count "$pattern")" -ge "$want" ]; then
			return 0
		fi
		kill -0 "$client_pid" 2>/dev/null || return 1
		sleep 0.05
	done
	return 1
}

# Send one command to the client and wait for its next line matching $2.
client_say() {
	local command=$1 expect=$2 timeout=${3:-5}
	local want=$(( $(output_count "$expect") + 1 ))
	echo "$command" >&3
	wait_for_output "$expect" "$want" "$timeout"
}

# Ask the client where its pointer is until a fresh answer reads ($1, $2),
# polling at 0.05s up to $3 seconds. The query round-trip also drains the
# client's X event queue, so it is the barrier for earlier compositor calls.
wait_for_pointer() {
	local x=$1 y=$2 timeout=${3:-5}
	local tries i want got
	tries=$(poll_ticks "$timeout")
	for ((i = 0; i < tries; i++)); do
		want=$(( $(output_count '^query: ') + 1 ))
		echo "query" >&3
		if ! wait_for_output '^query: ' "$want" 1; then
			return 1
		fi
		got=$(sed -n 's/^query: \([0-9-]*\) \([0-9-]*\)$/\1 \2/p' "$client_out" | tail -1)
		if [ "$got" = "$x $y" ]; then
			return 0
		fi
		sleep 0.05
	done
	return 1
}

# Give a compositor change a bounded window to leak a motion to the client.
# Quiet is the expected result, so the timeout is the window; a leaked event
# that surfaces in the client's output ends the wait as soon as it is there.
await_quiet() {
	local timeout=$1 baseline
	baseline=$(output_count '^event: motion')
	wait_for_output '^event: motion' $((baseline + 1)) "$timeout"
}

# The client, and this script's end of its FIFO, both gone. A phase that gives
# up early used to return with fd 3 still open and the client still running:
# that client keeps a reader on the same FIFO, so the next phase's commands go
# to whichever client reads first, and its window answers the next phase's
# view.query. The flag rather than `exec 3>&- 2>/dev/null`, which would leave
# this shell's stderr redirected to /dev/null for the rest of the run.
fifo_open=
stop_client() {
	if [ -n "$fifo_open" ]; then
		exec 3>&-
		fifo_open=
	fi
	[ -n "$client_pid" ] && kill "$client_pid" 2>/dev/null
	[ -n "$client_pid" ] && wait "$client_pid" 2>/dev/null
	client_pid=
}

# One command to the client, waited for by the response line it produces.
say() {
	case $1 in
	motioncount)
		client_say motioncount '^motioncount: ' 5
		;;
	query)
		client_say query '^query: ' 5
		;;
	*)
		echo "$1" >&3
		;;
	esac
}

# The motions that landed on the game's recenter target since the last ask.
motions_at_target() {
	local baseline
	baseline=$(output_count '^event: motion')
	say motioncount
	# A leaked motion is reported by the client's next event drain; wait
	# briefly so the observation window is bounded but not instant. Quiet
	# is the expected answer, so the timeout is the window.
	wait_for_output '^event: motion' $((baseline + 1)) 0.2 || true
	sed -n 's/^motioncount: \([0-9]*\)$/\1/p' "$client_out" | tail -1
}

# The motions a phase's action caused, counted until the stream settles.
# A fixed window is timing luck: Xwayland can hand the game a motion later
# than the action's own sleep, and a window that ends before it arrives
# passes while the camera moved (the leak this test caught on CI, where the
# enter-back from a closed menu landed inside the window instead of after
# it). Accumulate until two consecutive queries see nothing new; the total
# is still held to zero, so nothing is masked — only attributed to the phase
# that caused it.
motions_settled() {
	local total=0 n quiet=0
	for _ in $(seq 1 20); do
		n=$(motions_at_target)
		n=${n:-0}
		total=$((total + n))
		if [ "$n" = "0" ]; then
			quiet=$((quiet + 1))
			[ "$quiet" -ge 2 ] && break
		else
			quiet=0
		fi
	done
	echo "$total"
}

run_phase() {
	local phase=$1 passthrough=$2
	local extra=()
	if [ "$phase" = "noextents" ]; then
		extra=(noextents)
	fi

	# Everything the compositor says from here belongs to this phase.
	mark=$(wc -l <"$log")

	: >"$client_out"
	DISPLAY=$display "$client" "${extra[@]}" >"$client_out" 2>&1 <"$fifo" &
	client_pid=$!
	exec 3>"$fifo"
	fifo_open=1

	# The client says where its window landed; the cursor has to be over it
	# before a constraint asked for is a constraint activated.
	local wx= wy=
	wait_for_output '^window: ' 1 5 || true
	read -r wx wy < <(sed -n 's/^window: \([0-9-]*\) \([0-9-]*\) .*/\1 \2/p' "$client_out") || true
	if [ -z "${wx:-}" ]; then
		echo "FAIL($phase): the client never mapped its window" >&2
		cat "$client_out" >&2
		stop_client
		return 1
	fi

	# The view id is not the map order nor anything the client can know —
	# find it as the only X11 window here, whatever the shell has resized
	# it to since.
	local vid
	vid=$("$viewport" msg --socket "$sock" -t view.query 2>/dev/null |
		grep '"xwayland":true' |
		sed -n 's/.*"id":\([0-9]*\).*/\1/p' | tail -1)
	if [ -z "${vid:-}" ]; then
		echo "FAIL($phase): the client's window has no view" >&2
		"$viewport" msg --socket "$sock" -t view.query 2>&1 | head -5 >&2
		cat "$client_out" >&2
		stop_client
		return 1
	fi

	# Placed first, so "the window is under the cursor" is a fact this
	# test decides rather than the shell's layout policy. The cursor must
	# be over the window or the constraint the grab asks for is not one
	# the compositor activates.
	msg -t view.layout --id "$vid" --x "$wx" --y "$wy" --width 800 --height 600
	# The barrier guarantees the compositor has applied the layout; a client
	# query then drains its X queue so the configure lands before use.
	client_say query '^query: ' 5 || true
	# A pointer constraint activates only for the window holding the keyboard,
	# and this compositor is driven without a shell, so nothing else gives the
	# window focus: ask for it explicitly, the way xwayland-grab does.
	msg -t view.focus --id "$vid"
	client_say query '^query: ' 5 || true
	msg -t input.pointer --x $((wx + 400)) --y $((wy + 300))
	wait_for_pointer 400 300 5 || true

	# Capture, then the game's first recenter. The recenter is not decoration
	# here: Xwayland materializes its pointer lock when the warp hits the
	# hidden cursor, and only then does the compositor see the constraint
	# and its cursor position hint. The log says so, unconditionally, on
	# every constraint. The one repeat is for the window-to-surface
	# association losing a race with the grab.
	echo "capture" >&3
	echo "warp 400 300" >&3
	local locked=
	if wait_for_log 'a client asked for a' 2 "$mark"; then
		locked=1
	else
		echo "capture" >&3
		echo "warp 400 300" >&3
		if wait_for_log 'a client asked for a' 4 "$mark"; then
			locked=1
		fi
	fi
	if [ -z "$locked" ]; then
		echo "FAIL($phase): the grab never became a pointer lock" >&2
		sed 's/\x1b\[[0-9;]*m//g' "$log" | tail -30 >&2
		stop_client
		return 1
	fi

	# The game's own recenter is the last thing that may arrive. Spend it, so
	# what is counted below is only what the compositor invents.
	local warp_events
	warp_events=$(output_count '^event: motion')
	client_say "warp 400 300" '^ok ' 5 || true
	wait_for_output '^event: motion' $((warp_events + 1)) 0.3 || true
	motions_at_target >/dev/null

	local fail=0

	# Pressing Mod4 under `bar: auto` reveals the bar. The bar is a
	# passthrough rectangle: it draws in front and takes no pointer, so a
	# lock over it stays the lock it was.
	msg -t shell.overlay --rects \
		'[{"x":0,"y":0,"width":1920,"height":40,"passthrough":true,"blur":false,"keep_focus":false}]'
	await_quiet 0.2 || true
	local revealed
	revealed=$(motions_settled)
	if [ "${revealed:-0}" != "0" ]; then
		echo "FAIL($phase): revealing the bar moved the camera ${revealed} time(s)" >&2
		echo "      The bar is a shell overlay and revealing it is a" >&2
		echo "      \`shell.overlay\` change with no pointer in it. A locked" >&2
		echo "      client must be sent no motion for it: a game reads an" >&2
		echo "      absolute position as aim, so a keystroke fired a shot." >&2
		fail=1
	fi

	# A launcher or a menu: a rectangle that does take the pointer, opened
	# over where the captured pointer sits. Still no mouse moved.
	msg -t shell.overlay --rects \
		'[{"x":0,"y":0,"width":1920,"height":40,"passthrough":true,"blur":false,"keep_focus":false},
		  {"x":300,"y":200,"width":900,"height":700,"passthrough":false,"blur":false,"keep_focus":false}]'
	await_quiet 0.2 || true
	local menu
	menu=$(motions_settled)
	if [ "${menu:-0}" != "0" ]; then
		echo "FAIL($phase): a menu over the pointer moved the camera ${menu} time(s)" >&2
		echo "      Nothing moved the mouse. See the note above." >&2
		fail=1
	fi

	# And the click that opens it, and the one that closes it: a press is the
	# other thing that re-hit-tests the pointer before forwarding it.
	msg -t input.button --button 272 --pressed true
	await_quiet 0.2 || true
	msg -t input.button --button 272 --pressed false
	await_quiet 0.2 || true
	local pressed
	pressed=$(motions_settled)
	if [ "${pressed:-0}" != "0" ]; then
		echo "FAIL($phase): a click moved the camera ${pressed} time(s)" >&2
		echo "      A press re-runs the hit test and forwards a button," >&2
		echo "      never a position: the lock owns where the cursor is." >&2
		fail=1
	fi

	# Closing it puts the window back under the pointer; that is a leave and
	# enter for a free pointer, and still silence for a locked one.
	msg -t shell.overlay --rects \
		"[{\"x\":0,\"y\":0,\"width\":1920,\"height\":40,\"passthrough\":${passthrough},\"blur\":false,\"keep_focus\":false}]"
	await_quiet 0.2 || true
	msg -t shell.overlay --rects '[]'
	await_quiet 0.2 || true
	local closed
	closed=$(motions_settled)
	if [ "${closed:-0}" != "0" ]; then
		echo "FAIL($phase): closing the shell's overlays moved the camera ${closed} time(s)" >&2
		fail=1
	fi

	# The lock is still the game's, and still anchored where the game put it.
	local got
	say query
	got=$(sed -n 's/^query: \([0-9-]*\) \([0-9-]*\)$/\1 \2/p' "$client_out" | tail -1)

	echo "quit" >&3
	stop_client

	if [ "$got" != "400 300" ]; then
		echo "FAIL($phase): the capture's anchor came back as ($got), not (400, 300)" >&2
		echo "      The shell's changes moved the cursor itself, not only" >&2
		echo "      its events. The game's next recenter reads that as a jump." >&2
		fail=1
	fi

	if [ "$fail" -eq 0 ]; then
		echo "PASS($phase): no shell change reached the captured game"
		return 0
	fi
	echo "  --- every motion the game saw ---" >&2
	sed -n 's/^event: /      /p' "$client_out" | tail -10 >&2
	return 1
}

status=0
run_phase noextents true || status=1
run_phase extents false || status=1

if [ "$status" -eq 0 ]; then
	echo "PASS: xwayland-capture-overlay"
else
	sed 's/\x1b\[[0-9;]*m//g' "$log" | grep -E "pointer:" | tail -20 >&2
fi
exit "$status"
