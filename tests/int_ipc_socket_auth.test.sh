#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# Headless control-socket peer-credential trust, framing, and oversized-frame
# resilience, driven end to end over the real AF_UNIX socket from Python.
#
#   tests/int_ipc_socket_auth.test.sh [path-to-artery]
#
# Run inside `nix develop` (or another environment whose LD_LIBRARY_PATH can
# dlopen libdbus-1.so.3 and pipewire) against a built compositor binary.
#
# What is pinned:
#   * socket node is mode 0600 and Python (a same-UID process whose
#     /proc/<pid>/exe is not the compositor) is classified untrusted: mutating
#     and privileged requests (`output.test_add`, `quit`, `shell.exec`) get
#     `untrusted client` and have zero side effects, while read-only
#     `output.query` still works. The compositor's own `artery msg` client
#     (same executable path) is trusted as the positive control.
#   * malformed JSON lines (non-JSON, truncated JSON, non-object, non-string
#     type, invalid UTF-8) get structured `missing type` errors and do not
#     poison the connection or the compositor.
#   * a partial frame is not dispatched before its newline and is parsed once
#     the newline arrives.
#   * single frames past MAX_PENDING_IN (1 MiB) and unframed byte floods drop
#     the offending peer connection without crashing the compositor, and
#     subsequent healthy connections (including a trusted mutation) work.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)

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

artery=${1:-}
if [ -z "$artery" ]; then
	for cand in "$root/build/artery" "$root/build/viewport" "$root/result/bin/artery" "$root/target/debug/viewport"; do
		if [ -x "$cand" ]; then
			artery=$cand
			break
		fi
	done
fi
if [ -z "$artery" ]; then
	artery=$(command -v artery || command -v viewport || true)
fi
if [ -z "$artery" ] || [ ! -x "$artery" ]; then
	echo "missing artery compositor binary — build with 'blood build artery.main -o build/artery' or pass it as \$1" >&2
	exit 2
fi
artery=$(realpath "$artery")

if ! command -v python3 >/dev/null 2>&1; then
	skip_or_fail "no python3 to drive the control socket"
fi
if ! command -v dbus-run-session >/dev/null 2>&1; then
	skip_or_fail "no dbus-run-session to hold a private session bus"
fi
bus_config="$root/tests/private-session.conf"
if [ ! -f "$bus_config" ]; then
	echo "missing private bus configuration: $bus_config" >&2
	exit 2
fi

# Private session bus, because the compositor claims well-known names on startup.
if [ "${ARTERY_IPC_AUTH_TEST_BUS:-}" != yes ]; then
	export ARTERY_IPC_AUTH_TEST_BUS=yes
	exec dbus-run-session --config-file="$bus_config" -- "$0" "$artery"
fi

workdir=$(mktemp -d)
comp_pid=
cleanup() {
	if [ -n "$comp_pid" ] && kill -0 "$comp_pid" 2>/dev/null; then
		kill -TERM "$comp_pid" 2>/dev/null || true
		for _ in $(seq 1 30); do
			kill -0 "$comp_pid" 2>/dev/null || break
			sleep 0.1
		done
		kill -KILL "$comp_pid" 2>/dev/null || true
	fi
	if [ -n "$comp_pid" ]; then
		wait "$comp_pid" 2>/dev/null || true
	fi
	rm -rf "$workdir"
}
trap cleanup EXIT

# Never trust python3 through the debug-only escape hatch: this suite tests
# the untrusted same-UID classification of a foreign executable.
unset VIEWPORT_IPC_TRUST_EXE WAYLAND_DISPLAY DISPLAY ARTERY_SOCKET VIEWPORT_SOCKET

mkdir -p "$workdir/runtime"
chmod 700 "$workdir/runtime"
export XDG_RUNTIME_DIR="$workdir/runtime"
sock="$workdir/runtime/ctrl.sock"
log="$workdir/artery.log"

printf '{"tray": false}\n' >"$workdir/config.json"

"$artery" --headless --no-shell -c "$workdir/config.json" --socket "$sock" >"$log" 2>&1 &
comp_pid=$!

ready=no
for _ in $(seq 1 150); do
	if grep -q 'control socket at' "$log" 2>/dev/null && [ -S "$sock" ]; then
		ready=yes
		break
	fi
	if ! kill -0 "$comp_pid" 2>/dev/null; then
		break
	fi
	sleep 0.1
done
if [ "$ready" != yes ]; then
	echo "FAIL: compositor never opened its control socket; log:" >&2
	cat "$log" >&2
	exit 1
fi

echo "ok: headless compositor opened control socket"

status=0
timeout 120 python3 - "$sock" "$artery" "$comp_pid" "$workdir" >"$workdir/py.out" 2>&1 <<'PY' || status=$?
import json
import os
import socket
import stat
import subprocess
import sys
import time

sock_path, artery_bin, pid_str, workdir = sys.argv[1:5]
comp_pid = int(pid_str)
failures = []


def report(ok, what, detail=""):
    if ok:
        print("ok: " + what, flush=True)
    else:
        suffix = (" — " + detail) if detail else ""
        print("FAIL: " + what + suffix, flush=True)
        failures.append(what)


def proc_alive():
    try:
        os.kill(comp_pid, 0)
        return True
    except OSError:
        return False


def connect(timeout=3.0):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(timeout)
    s.connect(sock_path)
    return s


def send_json(s, obj):
    s.sendall((json.dumps(obj) + "\n").encode("utf-8"))


class Reader:
    def __init__(self, s):
        self.s = s
        self.buf = b""
        self.closed = False

    def next_msg(self, pred, timeout=4.0):
        deadline = time.monotonic() + timeout
        while True:
            while b"\n" in self.buf:
                line, self.buf = self.buf.split(b"\n", 1)
                if not line.strip():
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                except Exception:
                    continue
                if isinstance(msg, dict) and pred(msg):
                    return msg
            if self.closed:
                return None
            rem = deadline - time.monotonic()
            if rem <= 0:
                return None
            self.s.settimeout(rem)
            try:
                chunk = self.s.recv(65536)
            except socket.timeout:
                return None
            except (ConnectionResetError, BrokenPipeError):
                self.closed = True
                return None
            if not chunk:
                self.closed = True
                return None
            self.buf += chunk


def is_output_layout(m):
    return m.get("type") == "output.layout" and isinstance(m.get("outputs"), list)


def is_ipc_error(m):
    return m.get("type") == "error" and m.get("context") == "ipc"


# 1. Socket permissions: 0600 owned by this user.
mode = stat.S_IMODE(os.stat(sock_path).st_mode)
report(mode == 0o600, "control socket node has mode 0600", oct(mode))

# 2. Peer-credential trust: python3 is a foreign executable on the same UID.
u = connect()
ur = Reader(u)
send_json(u, {"type": "output.query"})
layout = ur.next_msg(is_output_layout, timeout=4.0)
base_count = len(layout["outputs"]) if layout is not None else 0
report(layout is not None and base_count >= 1,
       "untrusted peer may run read-only output.query")

send_json(u, {"type": "output.test_add"})
err = ur.next_msg(is_ipc_error, timeout=3.0)
report(err is not None and err.get("message") == "untrusted client",
       "untrusted peer is refused mutating output.test_add", repr(err))

send_json(u, {"type": "quit"})
err = ur.next_msg(is_ipc_error, timeout=3.0)
report(err is not None and err.get("message") == "untrusted client",
       "untrusted peer is refused quit", repr(err))
report(proc_alive(), "compositor stays alive after untrusted quit")

marker = os.path.join(workdir, "untrusted-shell-exec-marker")
send_json(u, {"type": "shell.exec", "command": "touch " + marker})
err = ur.next_msg(is_ipc_error, timeout=3.0)
time.sleep(0.3)
report(err is not None and err.get("message") == "untrusted client" and not os.path.exists(marker),
       "untrusted shell.exec is refused and spawns nothing", repr(err))

send_json(u, {"type": "output.query"})
layout_after = ur.next_msg(is_output_layout, timeout=4.0)
report(layout_after is not None and len(layout_after["outputs"]) == base_count,
       "untrusted output.test_add had no effect on output layout",
       repr(layout_after))

# 3. Malformed JSON lines get structured missing-type errors.
malformed = [
    ("non-JSON text", b"not json at all\n"),
    ("truncated JSON", b'{"type":\n'),
    ("empty object", b"{}\n"),
    ("array root", b"[]\n"),
    ("null root", b"null\n"),
    ("non-string type field", b'{"type":123}\n'),
    ("invalid UTF-8 bytes", b"\xff\xfe\xfa\n"),
]
for label, payload in malformed:
    u.sendall(payload)
    err = ur.next_msg(lambda m: m.get("type") == "error", timeout=3.0)
    report(err is not None and err.get("context") == "ipc" and err.get("message") == "missing type",
           "malformed frame rejected: " + label, repr(err))

# 4. Partial frame is held until newline, then dispatched once.
u.sendall(b'{"type":"output.query"')
early = ur.next_msg(is_output_layout, timeout=0.35)
report(early is None, "partial frame without newline is not dispatched early")
u.sendall(b"}\n")
completed = ur.next_msg(is_output_layout, timeout=3.0)
report(completed is not None and len(completed["outputs"]) == base_count,
       "partial frame completes and answers after newline")
u.close()

# 5. Oversized single frame and unframed flood: drop the peer, never crash.
def check_oversized(payload, label):
    s = connect(timeout=5.0)
    view = memoryview(payload)
    sent = 0
    send_broken = False
    while sent < len(view):
        try:
            n = s.send(view[sent:sent + 65536])
        except (BrokenPipeError, ConnectionResetError):
            send_broken = True
            break
        except socket.timeout:
            break
        if n <= 0:
            break
        sent += n
    peer_closed = False
    deadline = time.monotonic() + 4.0
    while time.monotonic() < deadline:
        s.settimeout(max(0.05, deadline - time.monotonic()))
        try:
            data = s.recv(65536)
        except (ConnectionResetError, BrokenPipeError):
            peer_closed = True
            break
        except socket.timeout:
            break
        if not data:
            peer_closed = True
            break
    s.close()
    report((send_broken or peer_closed) and proc_alive(),
           label + " drops the peer connection without crashing the compositor",
           "sent=%d send_broken=%s peer_closed=%s alive=%s" % (sent, send_broken, peer_closed, proc_alive()))


big_json = b'{"type":"output.query","pad":"' + (b"A" * (2 * 1024 * 1024)) + b'"}\n'
check_oversized(big_json, "2 MiB single JSON frame (>1 MiB cap)")
big_garbage = (b"A" * (2 * 1024 * 1024)) + b"\n"
check_oversized(big_garbage, "2 MiB non-JSON frame (>1 MiB cap)")

# 6. Normal health after bad frames, on old and fresh connections, plus trusted control.
h = connect()
hr = Reader(h)
h.sendall(b"{still broken\n")
err = hr.next_msg(lambda m: m.get("type") == "error", timeout=3.0)
report(err is not None and err.get("message") == "missing type",
       "post-oversize connection still rejects malformed JSON")
send_json(h, {"type": "output.query"})
post_layout = hr.next_msg(is_output_layout, timeout=4.0)
report(post_layout is not None and len(post_layout["outputs"]) == base_count,
       "post-oversize connection answers output.query normally")

cli_env = dict(os.environ)
cli_env.pop("ARTERY_SOCKET", None)
cli_env.pop("VIEWPORT_SOCKET", None)
try:
    res = subprocess.run(
        [artery_bin, "msg", "--socket", sock_path, "-t", "output.test_add"],
        capture_output=True, text=True, timeout=15, env=cli_env,
    )
    report(res.returncode == 0,
           "trusted compositor-binary client (artery msg) can mutate",
           "rc=%d stderr=%s" % (res.returncode, res.stderr.strip()))
except Exception as exc:
    report(False, "trusted compositor-binary client (artery msg) can mutate", repr(exc))

send_json(h, {"type": "output.query"})
trusted_layout = hr.next_msg(is_output_layout, timeout=4.0)
report(trusted_layout is not None and len(trusted_layout["outputs"]) == base_count + 1,
       "trusted output.test_add added an output while earlier refusals held",
       repr(trusted_layout))
h.close()

report(proc_alive(), "compositor process is healthy at end of suite")

if failures:
    sys.exit(1)
PY
cat "$workdir/py.out"

if [ "$status" -ne 0 ] || grep -q '^FAIL:' "$workdir/py.out"; then
	echo "compositor log tail:" >&2
	tail -40 "$log" >&2 || true
	if [ "$status" -ne 0 ]; then
		exit "$status"
	fi
	exit 1
fi

echo "all int_ipc_socket_auth checks passed"
