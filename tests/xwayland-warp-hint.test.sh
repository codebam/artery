#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# A capture end puts the cursor back exactly where the game warped it.
#
# CS2's mouse look under Xwayland is the warp fallback: hidden cursor, a
# grab, and an XWarpPointer back to the centre every frame. Xwayland turns
# that into a pointer lock carrying `set_cursor_position_hint`, and the game
# computes its deltas against the point it last warped to — so when the
# capture ends and the compositor restores the cursor from the hint, a
# cursor that lands anywhere but the warp target is read by the game as
# camera motion on the next frame. Slightly right and downwards is what a
# hint applied to the window's *content* origin looks like when the surface
# carries CSD margins (an X11 window with `_GTK_FRAME_EXTENTS`): the hint is
# surface-local, the content origin is `extents` pixels inside it.
#
# The client plays the game's half (see tests/xwayland-warp-hint-client.c);
# this drives the compositor's half and checks where the cursor comes to
# rest. `noextents` is the control: no margins, every origin agrees, and a
# compositor that shifts even that has a different bug.
#
#   tests/xwayland-warp-hint.test.sh build/viewport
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

# One command to the client, one `ok` back.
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

# Give a compositor call a bounded window to surface a motion event in the
# client's output. Quiet is the expected result, so the timeout is the
# window; an event that appears ends the wait as soon as it is there.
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

run_phase() {
	local phase=$1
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

	# The capture ends: the compositor restores the cursor from the hint.
	client_say release '^ok ' 5 || true
	client_say query '^query: ' 5 || true
	# The game's own warp is the only motion its event stream may see at
	# the recenter target. Cursor restore relocates the pointer silently —
	# a second motion here is a phantom delta a game credits as aim.
	client_say motioncount '^motioncount: ' 5 || true

	local got
	got=$(sed -n 's/^query: \([0-9-]*\) \([0-9-]*\)$/\1 \2/p' "$client_out" | tail -1)
	local cnt
	cnt=$(sed -n 's/^motioncount: \([0-9]*\)$/\1/p' "$client_out" | tail -1)
	echo "quit" >&3
	stop_client

	local fail=0
	if [ "$got" != "400 300" ]; then
		echo "FAIL($phase): the warp target (400, 300) came back as ($got)" >&2
		echo "      A game reads that difference as camera motion — the aim drifts." >&2
		echo "      The hint is surface-local; the cursor must return to the" >&2
		echo "      surface origin plus the hint, not the window's content." >&2
		fail=1
	fi
	if [ "$cnt" != "1" ]; then
		echo "FAIL($phase): expected 1 motion at the recenter target, saw ${cnt:-0}" >&2
		echo "      The cursor hint restores position, never intent: Smithay's" >&2
		echo "      set_location answers it silently. A synthetic motion hands" >&2
		echo "      the game an aim delta per capture — the live drift vector." >&2
		fail=1
	fi
	if [ "$fail" -eq 0 ]; then
		echo "PASS($phase): the cursor came back to the warp target ($got)" \
		     "with exactly one motion at it"
		return 0
	fi
	sed -n 's/^event: /      /p' "$client_out" | tail -8 >&2
	return 1
}

# The symptom quantity: what a warp-mode game's aim math ingests over a
# shot clip. Three shots of "the hand moves, the game recenters by warping"
# with known physical movements; the client sums every motion event against
# the last warp, exactly as the game's own bookkeeping does. For a clean
# pipeline the report equals the physical movement handed in — nothing more,
# nothing less. A restore jump, a stale anchor, or an event at a drifted
# position all appear here as a vector the user would feel as "the aim
# moves when I shoot".
run_aim_phase() {
	local phase=aim

	mark=$(wc -l <"$log")
	: >"$client_out"
	DISPLAY=$display "$client" >"$client_out" 2>&1 <"$fifo" &
	client_pid=$!
	exec 3>"$fifo"
	fifo_open=1

	local wx= wy=
	wait_for_output '^window: ' 1 5 || true
	read -r wx wy < <(sed -n 's/^window: \([0-9-]*\) \([0-9-]*\) .*/\1 \2/p' "$client_out") || true
	local vid
	vid=$("$viewport" msg --socket "$sock" -t view.query 2>/dev/null |
		grep '"xwayland":true' |
		sed -n 's/.*"id":\([0-9]*\).*/\1/p' | tail -1)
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
		stop_client
		return 1
	fi

	# The clip: hand moves interleaved with the game's recenter warps and,
	# mid-grab, the cursor-visibility flip that tears Xwayland's warp-emulator
	# mirror down and back up (its 5ms deferred-show timer's beat). The
	# expected aim is read frame-honestly: the cursor's own movement in the
	# game's coordinate system, snapshotted with `query` around each hand
	# move. Aim must equal the hand, nothing else — a churned mirror re-imports
	# whatever the compositor's cursor sits at as the game's aim anchor
	# (xwayland dispatch_absolute_motion), and any creep shows up as the
	# difference.
	echo "aimreset" >&3
	local step=0 expect_x=0 expect_y=0
	# Each shot: creep off the anchor (no warp — the cursor must sit away
	# when the mirror dies), flip the cursor visible and back (Xwayland
	# tears its warp-emulator mirror down and rebuilds it, its deferred
	# show-timer's beat), dispatch another move WHILE the mirror is down
	# (Xwayland re-imports the compositor's cursor as the aim anchor —
	# the drift's entry), then the game's own recenter warp.
	for step in 1 2 3; do
		local q0 q1 q0x q0y q1x q1y
		client_say query '^query: ' 5 || true
		q0=$(sed -n 's/^query: \([0-9-]*\) \([0-9-]*\)$/\1 \2/p' "$client_out" | tail -1)
		case $step in
		1) msg -t input.pointer --x $((wx + 380)) --y $((wy + 282)) ;;
		2) msg -t input.pointer --x $((wx + 412)) --y $((wy + 295)) ;;
		3) msg -t input.pointer --x $((wx + 393)) --y $((wy + 309)) ;;
		esac
		await_quiet 0.2 || true
		client_say cursorshow '^ok ' 5 || true
		# Keep the short beat that lets Xwayland's deferred show timer run
		# before the move that lands while the mirror is down.
		await_quiet 0.05 || true
		case $step in
		1) msg -t input.pointer --x $((wx + 386)) --y $((wy + 277)) ;;
		2) msg -t input.pointer --x $((wx + 419)) --y $((wy + 303)) ;;
		3) msg -t input.pointer --x $((wx + 386)) --y $((wy + 316)) ;;
		esac
		await_quiet 0.1 || true
		client_say cursorhide '^ok ' 5 || true
		await_quiet 0.15 || true
		client_say query '^query: ' 5 || true
		q1=$(sed -n 's/^query: \([0-9-]*\) \([0-9-]*\)$/\1 \2/p' "$client_out" | tail -1)
		read -r q0x q0y <<<"$q0"
		read -r q1x q1y <<<"$q1"
		expect_x=$((expect_x + q1x - q0x))
		expect_y=$((expect_y + q1y - q0y))
		echo "      phys[$step]: $q0 -> $q1"
		client_say "warp 400 300" '^ok ' 5 || true
	done

	client_say release '^ok ' 5 || true
	echo "aimreport" >&3
	client_say query '^query: ' 5 || true

	local aim got
	aim=$(sed -n 's/^aim: \([0-9-]*\) \([0-9-]*\)$/\1 \2/p' "$client_out" | tail -1)
	got=$(sed -n 's/^query: \([0-9-]*\) \([0-9-]*\)$/\1 \2/p' "$client_out" | tail -1)
	echo "quit" >&3
	stop_client

	local fail=0
	if [ "$aim" != "$expect_x $expect_y" ]; then
		echo "FAIL($phase): the game's aim saw ($aim), the hand moved ($expect_x $expect_y)" >&2
		echo "      The difference is the drift the user feels when shooting." >&2
		fail=1
	fi
	if [ "$got" != "400 300" ]; then
		echo "FAIL($phase): the cursor came back to ($got), not (400 300)" >&2
		fail=1
	fi
	if [ "$fail" -eq 0 ]; then
		echo "PASS($phase): aim = hand ($aim), cursor home ($got)"
		return 0
	fi
	sed -n 's/^aimtrace: /      /p' "$client_out" | tail -40 >&2
	sed -n 's/^event: /      /p' "$client_out" | tail -12 >&2
	return 1
}

status=0
run_phase noextents || status=1
run_phase extents || status=1
run_aim_phase || status=1

if [ "$status" -eq 0 ]; then
	echo "PASS: xwayland-warp-hint"
else
	sed 's/\x1b\[[0-9;]*m//g' "$log" | grep -E "pointer:|hint" | tail -20 >&2
fi
exit "$status"
