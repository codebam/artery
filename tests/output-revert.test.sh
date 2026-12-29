#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# The display-change countdown, end to end over the control socket.
#
# A risky `output.configure` (here a rotation) is provisional: the
# compositor snapshots the desk, arms `OUTPUT_REVERT_AFTER`, and puts the
# monitors back unless somebody says they can see it. `output.confirm`
# (Keep) cancels that; doing nothing is the same as `output.revert`.
#
#   1. configure -> rotation lands in `output.layout` (the shell sees it);
#   2. let the timer expire -> the previous mode returns on its own;
#   3. configure again -> send `output.confirm` -> wait past the deadline
#      -> the change stands (no silent revert after Keep).
#
# The deadline is shortened with VIEWPORT_OUTPUT_REVERT_SECS so this does
# not take fifteen wall-clock seconds; the production value is
# PROVISIONAL_REVERT_MS in apps/artery/state/outputs.blood. Run via
# scripts/integration.sh, or directly:
#
#   tests/output-revert.test.sh build/artery
set -uo pipefail

VIEWPORT=${1:?usage: output-revert.test.sh VIEWPORT}
if [ ! -x "$VIEWPORT" ]; then
	echo "missing $VIEWPORT — build first" >&2
	exit 2
fi
VIEWPORT=$(realpath "$VIEWPORT")

# The shared check for whether this compositor honoured the debug-only trust
# variable this suite sets below.
root=$(cd "$(dirname "$0")/.." && pwd)
. "$root/tests/support/ipc-trust.sh"

# WORK is the runtime directory (and holds the config and log), so its path
# has to leave room for a Wayland socket and its lock inside
# sockaddr_un.sun_path (108 bytes). Use a fresh 0700 TMPDIR directory only
# when its path is short enough; a long TMPDIR falls back to /tmp with a
# random mktemp suffix rather than producing an opaque bind failure.
make_work_dir() {
	local base=${TMPDIR:-/tmp}
	base=${base%/}
	[ -n "$base" ] || base=/tmp
	local dir=
	if [ "${#base}" -le 55 ]; then
		dir=$(mktemp -d "$base/vp-XXXXXX" 2>/dev/null) || dir=
	fi
	if [ -z "$dir" ]; then
		dir=$(mktemp -d /tmp/vp-XXXXXX) || exit 2
	fi
	chmod 700 "$dir"
	printf '%s\n' "$dir"
}
WORK=$(make_work_dir)
LOG="$WORK/viewport.log"
COMPOSITOR_PID=

cleanup() {
	if [ -n "${cleanup_done:-}" ]; then
		return
	fi
	cleanup_done=1
	if [ -n "$COMPOSITOR_PID" ] && kill -0 "$COMPOSITOR_PID" 2>/dev/null; then
		kill -TERM "$COMPOSITOR_PID" 2>/dev/null
		for _ in $(seq 20); do
			kill -0 "$COMPOSITOR_PID" 2>/dev/null || break
			sleep 0.1
		done
		kill -KILL "$COMPOSITOR_PID" 2>/dev/null
	fi
	rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

failures=0
check() {
	local what=$1 expected=$2 got=$3
	if [ "$expected" = "$got" ]; then
		echo "ok: $what"
	else
		echo "FAIL: $what — wanted $expected, got $got" >&2
		failures=$((failures + 1))
	fi
}

unset WAYLAND_DISPLAY
unset DISPLAY
export XDG_RUNTIME_DIR="$WORK"
# Shorten the 12 s confirmation window so expiry is observable in a suite
# run. The shell's own 13 s UI mirror only retires the Keep bar; the
# compositor's timer is authoritative, and it is the one under test here.
# 4.5 s leaves the observation half a wide margin on a loaded runner while
# still finishing the suite in seconds.
export VIEWPORT_OUTPUT_REVERT_SECS=4.5
# The control socket treats a same-UID process as untrusted unless it is
# the shell the compositor started or the binary itself. This test drives
# the socket from python3, so name that executable as trusted, exactly as
# output-order.test.sh does. Debug builds honour the variable; a release
# build refuses it, and require_ipc_trust_exe below skips (77) with the
# reason named.
export VIEWPORT_IPC_TRUST_EXE="$(command -v python3)"

printf '{ "layout": "scrolling" }\n' >"$WORK/config.json"

"$VIEWPORT" --headless -c "$WORK/config.json" >"$LOG" 2>&1 &
COMPOSITOR_PID=$!

SOCKET=
for _ in $(seq 300); do
	SOCKET=$(sed -n 's/.*control socket at \(.*\)$/\1/p' "$LOG" | head -1)
	[ -n "$SOCKET" ] && break
	kill -0 "$COMPOSITOR_PID" 2>/dev/null || break
	sleep 0.1
done
if [ -z "$SOCKET" ]; then
	echo "FAIL the compositor never published its socket" >&2
	tail -20 "$LOG" >&2
	exit 2
fi
echo "ok   the compositor is up, socket at $SOCKET"

# A release build refuses VIEWPORT_IPC_TRUST_EXE, and the messages this suite
# sends are privileged. Skip with the debug build named rather than report
# the refusal as a compositor bug.
require_ipc_trust_exe "$LOG"

# One python process holds the socket across both cases (the compositor
# closes a client on hangup before reading, so send-then-close drops the
# command). It prints one KEY=VALUE line per check; the bash checks below
# turn each into a pass/fail so a failure reads in shell terms.
RESULTS=$(timeout 90 python3 - "$SOCKET" "$VIEWPORT_OUTPUT_REVERT_SECS" <<'PY'
import json, socket, sys, time

sock_path = sys.argv[1]
revert_secs = float(sys.argv[2])
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(sock_path)
buf = b""
layout = None  # last output.layout seen on this connection
layout_seq = 0  # bumped for every output.layout, so a query can wait for a fresh one


def drain(secs):
    """Collect layouts for `secs`; return the last one seen (or None)."""
    global buf, layout, layout_seq
    end = time.monotonic() + secs
    seen = None
    while time.monotonic() < end:
        s.settimeout(max(0.01, min(0.25, end - time.monotonic())))
        try:
            chunk = s.recv(65536)
        except Exception:
            continue
        if not chunk:
            break
        buf += chunk
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            try:
                msg = json.loads(line.decode(errors="replace"))
            except Exception:
                continue
            if msg.get("type") == "output.layout":
                layout = msg
                layout_seq += 1
                seen = msg
    return seen


def send(msg):
    s.sendall((json.dumps(msg) + "\n").encode())


def transform_of(msg):
    if not msg:
        return "none"
    for out in msg.get("outputs", []):
        if out.get("name") == "HEADLESS-1":
            return out.get("transform", "?")
    return "missing"


def wait_for(pred, secs):
    """Poll until `pred()` holds or `secs` pass."""
    end = time.monotonic() + secs
    while time.monotonic() < end:
        if pred():
            return True
        drain(min(0.2, max(0.01, end - time.monotonic())))
    return pred()


def query_layout():
    """Send output.query and poll for its fresh output.layout reply."""
    before = layout_seq
    send({"type": "output.query"})
    end = time.monotonic() + 5.0
    while time.monotonic() < end:
        drain(min(0.2, max(0.01, end - time.monotonic())))
        if layout_seq > before:
            break
    return layout


def query_transform():
    return transform_of(query_layout())


def output_entry(msg, name):
    if not msg:
        return None
    for out in msg.get("outputs", []):
        if out.get("name") == name:
            return out
    return None


def group_sig(msg):
    def side(o):
        if o is None:
            return "missing"
        return "%s/%s/x=%s/act=%s/prim=%s/en=%s" % (
            o.get("role"), o.get("mirror_source", "-"), o.get("x"),
            o.get("active"), o.get("primary"), o.get("enabled"))
    return "A[" + side(output_entry(msg, "HEADLESS-1")) + "] B[" + side(output_entry(msg, "DP-2")) + "] C[" + side(output_entry(msg, "DP-3")) + "]"


def group_setup_ok(msg):
    a = output_entry(msg, "HEADLESS-1")
    b = output_entry(msg, "DP-2")
    c = output_entry(msg, "DP-3")
    return (a is not None and a.get("enabled") is True and a.get("active") is True
        and a.get("primary") is True and a.get("role") == "mirror-source"
        and b is not None and b.get("enabled") is True and b.get("role") == "mirror-sink"
        and b.get("mirror_source") == "HEADLESS-1"
        and b.get("active") is False and b.get("primary") is False
        and c is not None and c.get("enabled") is True and c.get("role") == "mirror-sink"
        and c.get("mirror_source") == "HEADLESS-1"
        and c.get("active") is False and c.get("primary") is False)


def promoted_group_ok(msg):
    a = output_entry(msg, "HEADLESS-1")
    b = output_entry(msg, "DP-2")
    c = output_entry(msg, "DP-3")
    return (a is not None and a.get("enabled") is False and a.get("active") is False
        and b is not None and b.get("enabled") is True and b.get("role") == "mirror-source"
        and b.get("active") is True and b.get("primary") is True
        and b.get("mirror_source") is None
        and c is not None and c.get("enabled") is True and c.get("role") == "mirror-sink"
        and c.get("mirror_source") == "DP-2"
        and c.get("active") is False and c.get("primary") is False)


def restored_group_ok(msg):
    a = output_entry(msg, "HEADLESS-1")
    b = output_entry(msg, "DP-2")
    c = output_entry(msg, "DP-3")
    return (a is not None and a.get("enabled") is True and a.get("active") is True
        and a.get("primary") is True and a.get("role") == "mirror-source"
        and b is not None and b.get("enabled") is True and b.get("role") == "mirror-sink"
        and b.get("mirror_source") == "HEADLESS-1"
        and b.get("active") is False and b.get("primary") is False
        and c is not None and c.get("enabled") is True and c.get("role") == "mirror-sink"
        and c.get("mirror_source") == "HEADLESS-1"
        and c.get("active") is False and c.get("primary") is False)


def wait_for_transform(want, secs):
    """Poll until `layout` shows `want` for HEADLESS-1, or `secs` pass."""
    return wait_for(lambda: transform_of(layout) == want, secs)


# Baseline: the headless output starts unrotated.
print(f"baseline={query_transform()}")

# --- Case 1: expiry reverts -------------------------------------------
# A rotation is risky, so it arms the countdown. The new layout reaches
# the shell (this socket), then the deadline puts the old one back with
# no further message — that silence is the property under test. Poll for
# the applied layout until just before the deadline (leaving room for the
# reply to arrive), then keep polling through the revert.
send({"type": "output.configure", "name": "HEADLESS-1", "transform": "90"})
applied = wait_for_transform("90", max(0.1, revert_secs - 0.25))
print(f"after_configure={transform_of(layout) if applied else 'missed:' + transform_of(layout)}")

reverted = "timeout"
deadline = time.monotonic() + revert_secs + 5.0
while time.monotonic() < deadline:
    drain(0.2)
    if transform_of(layout) == "normal":
        reverted = "normal"
        break
print(f"after_expiry={reverted}")
print(f"after_expiry_query={query_transform()}")

# --- Case 2: Keep cancels the revert -----------------------------------
before = transform_of(layout)
send({"type": "output.configure", "name": "HEADLESS-1", "transform": "180"})
applied2 = wait_for_transform("180", max(0.1, revert_secs - 0.25))
print(f"case2_before={before}")
print(f"case2_after_configure={transform_of(layout) if applied2 else 'missed:' + transform_of(layout)}")
send({"type": "output.confirm"})
# Poll past the deadline plus a little slack; the rotation must stand.
confirm_at = time.monotonic()
keep_until = confirm_at + revert_secs + 0.75
while time.monotonic() < keep_until:
    drain(min(0.2, max(0.01, keep_until - time.monotonic())))
print(f"case2_after_deadline={transform_of(layout)}")
print(f"case2_query={query_transform()}")

# --- Case 3: mirror group explicit revert ------------------------------
# Reset the kept rotation first so DP-2/DP-3 (normal transform) can mirror.
send({"type": "output.configure", "name": "HEADLESS-1", "transform": "normal"})
reset_ok = wait_for_transform("normal", max(0.1, revert_secs - 0.25))
send({"type": "output.confirm"})
send({"type": "output.test_add", "name": "DP-2", "width": 1920, "height": 1080, "refresh": 60000})
added_b = wait_for(lambda: output_entry(layout, "DP-2") is not None, 2.0)
send({"type": "output.test_add", "name": "DP-3", "width": 1920, "height": 1080, "refresh": 60000})
added_c = wait_for(lambda: output_entry(layout, "DP-3") is not None, 2.0)
print(f"mirror_reset={'yes' if reset_ok and added_b and added_c else 'no:' + group_sig(layout)}")

send({"type": "output.configure", "name": "DP-2", "mirror": "HEADLESS-1", "enabled": True})
mirrored_b = wait_for(lambda: (output_entry(layout, "DP-2") or {}).get("mirror_source") == "HEADLESS-1", 2.0)
send({"type": "output.confirm"})
send({"type": "output.configure", "name": "DP-3", "mirror": "HEADLESS-1", "enabled": True})
mirrored_c = wait_for(lambda: (output_entry(layout, "DP-3") or {}).get("mirror_source") == "HEADLESS-1", 2.0)
send({"type": "output.confirm"})
setup_ok = wait_for(lambda: group_setup_ok(layout), 2.0)
print(f"mirror_setup={'yes' if mirrored_b and mirrored_c and setup_ok else 'no:' + group_sig(layout)}")

# Disable A -> B promoted, C follows B; explicit revert restores all three.
send({"type": "output.configure", "name": "HEADLESS-1", "enabled": False})
promoted3 = wait_for(lambda: promoted_group_ok(layout), 3.0)
print(f"case3_promoted={'yes' if promoted3 else 'no:' + group_sig(layout)}")
send({"type": "output.revert", "name": "HEADLESS-1"})
reverted3 = wait_for(lambda: restored_group_ok(layout), 3.0)
print(f"case3_reverted={'yes' if reverted3 else 'no:' + group_sig(layout)}")
q3 = query_layout()
print(f"case3_query={'yes' if restored_group_ok(q3) else 'no:' + group_sig(q3)}")

# --- Case 4: mirror group expiry restores automatically ----------------
send({"type": "output.configure", "name": "HEADLESS-1", "enabled": False})
promoted4 = wait_for(lambda: promoted_group_ok(layout), 3.0)
print(f"case4_promoted={'yes' if promoted4 else 'no:' + group_sig(layout)}")
expired4 = False
deadline4 = time.monotonic() + revert_secs + 5.0
while time.monotonic() < deadline4:
    drain(0.2)
    if restored_group_ok(layout):
        expired4 = True
        break
print(f"case4_expired={'yes' if expired4 else 'no:' + group_sig(layout)}")
q4 = query_layout()
print(f"case4_query={'yes' if restored_group_ok(q4) else 'no:' + group_sig(q4)}")

# --- Case 5: confirm keeps the promoted group past expiry --------------
send({"type": "output.configure", "name": "HEADLESS-1", "enabled": False})
promoted5 = wait_for(lambda: promoted_group_ok(layout), 3.0)
print(f"case5_promoted={'yes' if promoted5 else 'no:' + group_sig(layout)}")
send({"type": "output.confirm"})
keep_until5 = time.monotonic() + revert_secs + 0.75
while time.monotonic() < keep_until5:
    drain(min(0.2, max(0.01, keep_until5 - time.monotonic())))
print(f"case5_kept={'yes' if promoted_group_ok(layout) else 'no:' + group_sig(layout)}")

# Still answering at the end is part of the contract.
alive = query_transform()
print(f"alive={'yes' if alive != 'missing' else 'no'}")
PY
)
status=$?
if [ "$status" -ne 0 ]; then
	echo "FAIL: the socket driver exited $status" >&2
fi

get() { printf '%s\n' "$RESULTS" | sed -n "s/^$1=//p" | tail -1; }
printf '%s\n' "$RESULTS"

check "the headless output starts unrotated" "normal" "$(get baseline)"
check "a risky configure lands in output.layout (the shell observes it)" "90" "$(get after_configure)"
check "letting the timer expire puts the previous mode back" "normal" "$(get after_expiry)"
check "and a fresh query agrees the rotation is gone" "normal" "$(get after_expiry_query)"
check "a second risky configure applies" "180" "$(get case2_after_configure)"
check "Keep (output.confirm) holds past the deadline" "180" "$(get case2_after_deadline)"
check "and a fresh query still shows the kept rotation" "180" "$(get case2_query)"
check "the headless rotation resets before mirror setup" "yes" "$(get mirror_reset)"
check "DP-2 and DP-3 mirror HEADLESS-1 as a group" "yes" "$(get mirror_setup)"
check "disabling the mirror source promotes DP-2 and reparents DP-3" "yes" "$(get case3_promoted)"
check "explicit revert restores the whole mirror group" "yes" "$(get case3_reverted)"
check "and a fresh query agrees the mirror group is restored" "yes" "$(get case3_query)"
check "disabling the mirror source again arms the timer" "yes" "$(get case4_promoted)"
check "letting the timer expire restores the whole mirror group" "yes" "$(get case4_expired)"
check "and a fresh query agrees the expired group is restored" "yes" "$(get case4_query)"
check "a group disable is provisional before confirm" "yes" "$(get case5_promoted)"
check "Keep (output.confirm) holds the promoted mirror group past the deadline" "yes" "$(get case5_kept)"
check "and the compositor is still answering at the end" "yes" "$(get alive)"

if [ "$status" -ne 0 ] || [ "$failures" -ne 0 ]; then
	echo "FAIL: output revert checks ($failures failed)" >&2
	tail -30 "$LOG" >&2
	exit 1
fi
echo "all output-revert checks passed"
