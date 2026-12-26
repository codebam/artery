#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# A shell that dies hard takes nothing else with it.
#
# The compositor starts the desktop shell as a supervised child and hands it
# both the Wayland display and the control socket. When that process is killed
# with SIGKILL (a crash, an OOM kill, nothing it can clean up for itself), the
# compositor has to notice the child exit, reap it, release the shell surface
# and control-socket ownership the dead connection held, keep running, and
# respawn the shell. The replacement shell then has to be recognised as the
# supervised shell again, map its own shell surface, and receive the state it
# asks for over the control socket.
#
# This is the whole sequence across two processes and it is assembled here from
# public seams only:
#
#   * VIEWPORT_SHELL_BIN points the compositor's ordinary shell spawn at a
#     python stub. That is the same seam tests/shell-stop.test.sh and
#     tests/shell-reload.test.sh use.
#   * The stub speaks enough of the Wayland wire protocol (wl_compositor,
#     wl_shm, xdg_wm_base) to map a toplevel whose app_id names the desktop
#     shell, so the compositor binds it as its shell surface, configures it to
#     the full headless output (640x480), and has a real surface to release
#     when the process is SIGKILLed.
#   * The first instance saves a session blob over the control socket before
#     it is killed; that request is privileged, so its acceptance proves the
#     supervised shell was trusted. The second instance reads that blob back
#     with session.query, proving it is trusted in turn and that state survived
#     the crash.
#
# Bounded polling is used for every wait; nothing sleeps on a fixed schedule
# waiting for the compositor to catch up.
#
#   tests/int_shell_crash_recovery.test.sh build/artery
set -euo pipefail

compositor=${1:-build/artery}
if [ ! -x "$compositor" ]; then
	echo "missing $compositor — build first" >&2
	exit 2
fi
compositor=$(realpath "$compositor")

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

# A dependency this suite cannot run without. Outside strict mode that is the
# automake skip (77); under VIEWPORT_STRICT_TESTS or CI it is a failure. Mirrors
# tests/shell-stop.test.sh and tests/shell-reload.test.sh.
skip_or_fail() {
	if strict_tests; then
		echo "FAIL: $1" >&2
		exit 1
	fi
	echo "SKIP: $1"
	exit 77
}

if ! command -v python3 >/dev/null; then
	skip_or_fail "no python3 to stand in for the shell"
fi
if ! command -v dbus-run-session >/dev/null; then
	skip_or_fail "no dbus-run-session to hold the private bus"
fi

bus_config=$(cd "$(dirname "$0")" && pwd)/private-session.conf
if [ ! -f "$bus_config" ]; then
	echo "missing private bus configuration: $bus_config" >&2
	exit 2
fi

# Give the compositor its own bus so claiming portal names cannot touch the
# host session, and point the system bus at it too: the compositor opens both
# at startup and this suite is not about whatever the host may be running.
if [ "${ARTERY_SHELL_CRASH_TEST_BUS:-}" != yes ]; then
	export ARTERY_SHELL_CRASH_TEST_BUS=yes
	exec dbus-run-session --config-file="$bus_config" -- "$0" "$@"
fi
export DBUS_SYSTEM_BUS_ADDRESS=${DBUS_SESSION_BUS_ADDRESS:-}

# A short /tmp path: the Wayland and control socket paths live under
# XDG_RUNTIME_DIR and AF_UNIX paths are capped at 108 bytes. The ambient TMPDIR
# can be a long toolcache path, so take it out of the socket budget.
workdir=$(mktemp -d /tmp/artery-shell-crash.XXXXXX)
compositor_pid=

# By PID, and only the processes this test started: pattern matching on
# "artery" has killed a live session more than once and this runs on the same
# machine as one.
cleanup() {
	local rc=$?
	trap - EXIT INT TERM
	if [ -n "${workdir:-}" ] && [ -d "$workdir/stub-state" ]; then
		for f in "$workdir"/stub-state/shell-*.pid; do
			[ -f "$f" ] || continue
			local p
			p=$(cat "$f" 2>/dev/null || true)
			[ -n "$p" ] && kill -KILL "$p" 2>/dev/null || true
		done
	fi
	if [ -n "${compositor_pid:-}" ] && kill -0 "$compositor_pid" 2>/dev/null; then
		kill -TERM "$compositor_pid" 2>/dev/null || true
		for _ in $(seq 20); do
			kill -0 "$compositor_pid" 2>/dev/null || break
			sleep 0.1
		done
		kill -KILL "$compositor_pid" 2>/dev/null || true
	fi
	if [ -n "${compositor_pid:-}" ]; then
		wait "$compositor_pid" 2>/dev/null || true
	fi
	[ -n "${workdir:-}" ] && rm -rf "$workdir"
	exit "$rc"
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

fail() {
	echo "FAIL: $1" >&2
	if [ -f "$log" ]; then
		echo "the compositor's log:" >&2
		tail -30 "$log" >&2
	fi
	if [ -d "$stub_state" ]; then
		for f in "$stub_state"/shell-*.log; do
			[ -f "$f" ] || continue
			echo "the stub shell ($f):" >&2
			tail -20 "$f" >&2
		done
	fi
	exit 1
}

# Nothing under the real session: own runtime/state/config/cache/data, no
# inherited display, no inherited bus address beyond the private bus above.
unset WAYLAND_DISPLAY
export XDG_RUNTIME_DIR="$workdir/run"
export XDG_STATE_HOME="$workdir/state"
export XDG_CONFIG_HOME="$workdir/config"
export XDG_CACHE_HOME="$workdir/cache"
export XDG_DATA_HOME="$workdir/data"
stub_state="$workdir/stub-state"
mkdir -p "$XDG_RUNTIME_DIR" "$XDG_STATE_HOME" "$XDG_CONFIG_HOME" \
	"$XDG_CACHE_HOME" "$XDG_DATA_HOME" "$stub_state"
chmod 700 "$XDG_RUNTIME_DIR"

config="$workdir/config.json"
printf '{ "layout": "tiling", "tray": false, "idle": {} }\n' >"$config"

# The mock shell. One process image, run again by the compositor's supervisor
# after the first instance is killed. Each instance claims a slot in
# SHELL_STUB_DIR, records structured events to shell-<slot>.log and its pid to
# shell-<slot>.pid, so the test never has to parse prose out of a log when an
# assertion is about one event.
cat >"$workdir/stub.py" <<'PY'
#!/usr/bin/env python3
import json
import mmap
import os
import select
import socket
import struct
import sys
import time


def pad4(n):
    return (4 - (n % 4)) % 4


class Wayland:
    """Enough of the Wayland wire protocol for one xdg_toplevel with SHM."""

    def __init__(self, path, record):
        self.record = record
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(path)
        self.next_id = 2
        self.objs = {1: "wl_display"}
        self.rx = b""
        self.globals = {}
        self.done = set()
        self.registry = 0
        self.comp = 0
        self.shm = 0
        self.wm = 0
        self.surface = 0
        self.xdg_surface = 0
        self.toplevel = 0
        self.buffer = 0
        self.mapped = False
        self.configures = []

    def alloc(self, iface):
        i = self.next_id
        self.next_id += 1
        self.objs[i] = iface
        return i

    @staticmethod
    def u32(v):
        return struct.pack("<I", v & 0xFFFFFFFF)

    @staticmethod
    def i32(v):
        return struct.pack("<i", v)

    @staticmethod
    def wstr(s):
        b = s.encode("utf-8") + b"\0"
        return struct.pack("<I", len(b)) + b + b"\0" * pad4(len(b))

    def send(self, obj, opcode, payload=b""):
        header = struct.pack("<II", obj, ((8 + len(payload)) << 16) | opcode)
        self.sock.sendall(header + payload)

    def send_fd(self, obj, opcode, payload, fd):
        header = struct.pack("<II", obj, ((8 + len(payload)) << 16) | opcode)
        rights = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack("i", fd))]
        self.sock.sendmsg([header + payload], rights)

    def pump_once(self, timeout):
        if not self.rx:
            ready, _, _ = select.select([self.sock], [], [], max(0.0, timeout))
            if not ready:
                return False
        try:
            chunk = self.sock.recv(65536)
        except OSError:
            return False
        if not chunk:
            return False
        self.rx += chunk
        while len(self.rx) >= 8:
            obj, size_op = struct.unpack_from("<II", self.rx, 0)
            size = size_op >> 16
            opcode = size_op & 0xFFFF
            if size < 8 or len(self.rx) < size:
                break
            payload = self.rx[8:size]
            self.rx = self.rx[size:]
            self.dispatch(obj, opcode, payload)
        return True

    def sync_roundtrip(self, timeout=3.0):
        cb = self.alloc("wl_callback")
        self.send(1, 0, self.u32(cb))  # wl_display.sync
        deadline = time.time() + timeout
        while time.time() < deadline:
            if cb in self.done:
                return True
            self.pump_once(deadline - time.time())
        return cb in self.done

    def dispatch(self, obj, opcode, payload):
        iface = self.objs.get(obj, "?")
        if iface == "wl_display":
            if opcode == 0:
                code = struct.unpack_from("<I", payload, 4)[0]
                ln = struct.unpack_from("<I", payload, 8)[0]
                msg = payload[12:12 + ln - 1].decode("utf-8", "replace")
                self.record("wl-error", code=code, message=msg)
            elif opcode == 1:
                pass
        elif iface == "wl_registry":
            if opcode == 0:
                name, ln = struct.unpack_from("<II", payload, 0)
                off = 8
                iface_name = payload[off:off + ln - 1].decode("utf-8", "replace")
                off += ln + pad4(ln)
                version = struct.unpack_from("<I", payload, off)[0]
                self.globals[iface_name] = (name, version)
        elif iface == "wl_callback":
            if opcode == 0:
                self.done.add(obj)
        elif iface == "xdg_wm_base":
            if opcode == 0:
                serial = struct.unpack_from("<I", payload, 0)[0]
                self.send(obj, 3, self.u32(serial))  # pong
        elif iface == "xdg_surface":
            if opcode == 0:
                serial = struct.unpack_from("<I", payload, 0)[0]
                self.send(obj, 4, self.u32(serial))  # ack_configure
                if not self.mapped:
                    self.mapped = True
                    self.send(self.surface, 1,
                              self.u32(self.buffer) + self.i32(0) + self.i32(0))
                    self.send(self.surface, 2,
                              self.i32(0) + self.i32(0) + self.i32(320) + self.i32(200))
                    self.send(self.surface, 6)  # commit: map the surface
                    self.record("surface-mapped", serial=serial)
                else:
                    self.send(self.surface, 6)
        elif iface == "xdg_toplevel":
            if opcode == 0:
                w, h = struct.unpack_from("<ii", payload, 0)
                self.configures.append((w, h))
                self.record("toplevel-configure", width=w, height=h)
            elif opcode == 1:
                self.record("toplevel-close")
        elif iface == "wl_buffer":
            if opcode == 0:
                self.record("buffer-release")
        elif iface == "wl_shm":
            if opcode == 0:
                fmt = struct.unpack_from("<I", payload, 0)[0]
                self.record("shm-format", format=fmt)

    def bind(self, iface):
        name, version = self.globals[iface]
        want = {"wl_compositor": 4, "wl_shm": 1, "xdg_wm_base": 1}[iface]
        oid = self.alloc(iface)
        self.send(self.registry, 0,
                  self.u32(name) + self.wstr(iface) + self.u32(min(version, want)) + self.u32(oid))
        return oid

    def setup(self):
        self.registry = self.alloc("wl_registry")
        self.send(1, 1, self.u32(self.registry))  # wl_display.get_registry
        if not self.sync_roundtrip():
            self.record("wayland-error", error="registry roundtrip failed")
            return False
        for iface in ("wl_compositor", "wl_shm", "xdg_wm_base"):
            if iface not in self.globals:
                self.record("wayland-error", error="missing global %s" % iface)
                return False
        self.comp = self.bind("wl_compositor")
        self.shm = self.bind("wl_shm")
        self.wm = self.bind("xdg_wm_base")
        if not self.sync_roundtrip():
            self.record("wayland-error", error="bind roundtrip failed")
            return False

        self.surface = self.alloc("wl_surface")
        self.send(self.comp, 0, self.u32(self.surface))
        self.xdg_surface = self.alloc("xdg_surface")
        self.send(self.wm, 2, self.u32(self.xdg_surface) + self.u32(self.surface))
        self.toplevel = self.alloc("xdg_toplevel")
        self.send(self.xdg_surface, 1, self.u32(self.toplevel))
        # The app_id that names the desktop shell surface to the compositor.
        self.send(self.toplevel, 3, self.wstr("viewport_shell_index.html"))
        self.send(self.toplevel, 2, self.wstr("artery shell crash recovery"))

        width, height = 320, 200
        stride = width * 4
        size = stride * height
        fd = os.memfd_create("shell-buffer", 0)
        os.ftruncate(fd, size)
        mm = mmap.mmap(fd, size)
        mm[:] = b"\x00\x10\x20\xff" * (width * height)
        mm.close()
        pool = self.alloc("wl_shm_pool")
        self.send_fd(self.shm, 0, self.u32(pool) + self.i32(size), fd)
        self.buffer = self.alloc("wl_buffer")
        self.send(pool, 0,
                  self.u32(self.buffer) + self.i32(0) + self.i32(width) +
                  self.i32(height) + self.i32(stride) + self.u32(0))
        self.send(pool, 1)
        os.close(fd)
        self.send(self.surface, 6)  # initial commit
        return True


def main():
    state = os.environ["SHELL_STUB_DIR"]
    slot = None
    for i in range(8):
        try:
            fd = os.open(os.path.join(state, "slot-%d" % i),
                         os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            os.write(fd, str(os.getpid()).encode())
            os.close(fd)
            slot = i
            break
        except FileExistsError:
            pass
    if slot is None:
        sys.exit(3)
    log_path = os.path.join(state, "shell-%d.log" % slot)
    pid_path = os.path.join(state, "shell-%d.pid" % slot)

    def record(event, **kw):
        obj = {"event": event, "pid": os.getpid()}
        obj.update(kw)
        with open(log_path, "a") as f:
            f.write(json.dumps(obj) + "\n")
            f.flush()

    with open(pid_path, "w") as f:
        f.write(str(os.getpid()))
    record("started",
           wayland=os.environ.get("WAYLAND_DISPLAY"),
           ipc=os.environ.get("VIEWPORT_IPC_SOCKET"))

    ctrl = None
    try:
        ctrl = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        ctrl.connect(os.environ["VIEWPORT_IPC_SOCKET"])
        record("control-connected")
    except OSError as e:
        record("control-connect-error", error=str(e))
        ctrl = None

    if ctrl is not None and slot == 0:
        # Privileged: refused with an "untrusted client" error unless the
        # compositor recognises this pid as its supervised shell.
        msg = {"type": "session.save",
               "state": json.dumps({"version": 1, "marker": "shell-crash-recovery"})}
        ctrl.sendall((json.dumps(msg) + "\n").encode())
        ctrl.settimeout(0.4)
        data = b""
        try:
            data = ctrl.recv(65536)
        except (socket.timeout, OSError):
            pass
        if data and b"error" in data:
            record("session-saved", ok=False,
                   error=data.decode("utf-8", "replace").strip())
        else:
            record("session-saved", ok=True)

    wl = None
    runtime = os.environ.get("XDG_RUNTIME_DIR", "")
    display = os.environ.get("WAYLAND_DISPLAY", "")
    if runtime and display:
        try:
            wl = Wayland(os.path.join(runtime, display), record)
            if wl.setup():
                deadline = time.time() + 5.0
                while time.time() < deadline:
                    wl.pump_once(0.1)
                    if (640, 480) in wl.configures:
                        record("surface-configured", width=640, height=480)
                        break
                else:
                    record("surface-configure-timeout",
                           configures=wl.configures)
        except Exception as e:  # noqa: BLE001 - reported as a shell log event
            record("wayland-error", error=repr(e))
            wl = None

    if ctrl is not None and slot == 1:
        def read_until(needle, timeout):
            buf = b""
            deadline = time.time() + timeout
            ctrl.settimeout(0.2)
            while time.time() < deadline:
                try:
                    chunk = ctrl.recv(65536)
                except socket.timeout:
                    continue
                if not chunk:
                    break
                buf += chunk
                if needle.encode() in buf:
                    break
            return buf.decode("utf-8", "replace")

        # State a freshly restarted shell asks for over the control socket.
        ctrl.sendall(b'{"type":"view.query"}\n')
        view_reply = read_until("snapshot.complete", 3.0)
        record("state-replayed",
               ok=('"type":"config"' in view_reply and
                   '"type":"screencast.active"' in view_reply and
                   "snapshot.complete" in view_reply),
               shell_not_a_view=("viewport_shell_index.html" not in view_reply))

        # The blob the first shell saved before it was killed.
        ctrl.sendall(b'{"type":"session.query"}\n')
        sess_reply = read_until("session.restore", 3.0)
        record("session-restored",
               ok=("shell-crash-recovery" in sess_reply and
                   '"type":"session.restore"' in sess_reply))

        # Privileged again, and only trusted for the supervised shell's pid.
        ctrl.sendall(b'{"type":"view.capture","id":1,"capture":true}\n')
        ctrl.settimeout(0.5)
        data = b""
        try:
            data = ctrl.recv(65536)
        except (socket.timeout, OSError):
            pass
        record("privileged-ok",
               ok=(b"untrusted" not in data and b"error" not in data))
        record("state-done")

    record("ready")
    while True:
        time.sleep(0.1)
        if wl is not None:
            try:
                wl.pump_once(0.0)
            except OSError:
                pass


if __name__ == "__main__":
    main()
PY
chmod +x "$workdir/stub.py"

socket_path="$workdir/run/viewport-wayland-0.sock"
log="$workdir/artery.log"

VIEWPORT_SHELL_BIN="$workdir/stub.py" \
	SHELL_STUB_DIR="$stub_state" \
	VIEWPORT_NO_XWAYLAND=1 \
	VIEWPORT_LOG=viewport=debug \
	"$compositor" --headless --width 640 --height 480 --config "$config" \
	>"$log" 2>&1 &
compositor_pid=$!

# Bounded wait helper: the predicate is a command, the compositor's death is a
# hard stop so a wrongly-dead compositor fails as a timeout rather than
# hanging out the suite's budget.
poll() {
	local tries=${POLL_TRIES:-150}
	for _ in $(seq 1 "$tries"); do
		if "$@"; then
			return 0
		fi
		kill -0 "$compositor_pid" 2>/dev/null || return 1
		sleep 0.1
	done
	return 1
}

log_has() {
	grep -qF -- "$1" "$log" 2>/dev/null
}

event_has() {
	local file=$1 event=$2 extra=${3:-}
	[ -f "$file" ] || return 1
	if [ -n "$extra" ]; then
		grep -F "\"event\": \"$event\"" "$file" 2>/dev/null | grep -qF -- "$extra"
	else
		grep -qF "\"event\": \"$event\"" "$file" 2>/dev/null
	fi
}

stub_event() {
	event_has "$stub_state/shell-$1.log" "$2" "${3:-}"
}

# --- first shell attaches ---------------------------------------------------

if ! poll log_has "spawned shell $workdir/stub.py"; then
	fail "the compositor never spawned the mock shell"
fi
echo "ok: the compositor spawned the mock shell"

first_pid=
for _ in $(seq 100); do
	if [ -f "$stub_state/shell-0.pid" ]; then
		first_pid=$(cat "$stub_state/shell-0.pid" 2>/dev/null || true)
		[ -n "$first_pid" ] && break
	fi
	sleep 0.1
done
if [ -z "$first_pid" ]; then
	fail "the first shell never wrote its pid"
fi
if ! poll log_has "spawned shell $workdir/stub.py (pid $first_pid)"; then
	fail "the compositor did not record the first shell pid $first_pid"
fi
echo "ok: first shell pid $first_pid is supervised by the compositor"

if ! poll stub_event 0 control-connected; then
	fail "the first shell never connected to the control socket"
fi
echo "ok: the first shell connected to the control socket"

if ! poll stub_event 0 session-saved '"ok": true'; then
	fail "the first shell's privileged session.save was refused"
fi
echo "ok: the first shell was trusted as the supervised shell (session.save accepted)"

if ! poll stub_event 0 surface-configured '"width": 640'; then
	fail "the first shell's shell surface was never configured to 640x480"
fi
echo "ok: the first shell mapped a shell surface and was configured to 640x480"

if ! kill -0 "$compositor_pid" 2>/dev/null; then
	fail "the compositor died before the crash"
fi

# --- kill it hard and watch the recovery -----------------------------------

kill -KILL "$first_pid"
echo "ok: sent SIGKILL to the first shell"

if ! poll log_has "shell exited; respawning"; then
	fail "the compositor never noticed the shell exit and scheduled a respawn"
fi
echo "ok: the compositor noticed the shell exit and scheduled a respawn"

second_pid=
for _ in $(seq 100); do
	if [ -f "$stub_state/shell-1.pid" ]; then
		second_pid=$(cat "$stub_state/shell-1.pid" 2>/dev/null || true)
		[ -n "$second_pid" ] && break
	fi
	kill -0 "$compositor_pid" 2>/dev/null || break
	sleep 0.1
done
if [ -z "$second_pid" ]; then
	fail "no second shell instance started"
fi
check "the replacement shell is a new process" yes \
	"$([ "$second_pid" != "$first_pid" ] && echo yes || echo no)"
if ! poll log_has "spawned shell $workdir/stub.py (pid $second_pid)"; then
	fail "the compositor did not record the second shell pid $second_pid"
fi
echo "ok: second shell pid $second_pid was spawned"

# The dead child is reaped by the compositor, not left as a zombie.
reaped() { ! kill -0 "$first_pid" 2>/dev/null; }
if ! poll reaped; then
	fail "the killed shell $first_pid was not reaped"
fi
echo "ok: the killed shell was reaped and its ownership released"

if ! kill -0 "$compositor_pid" 2>/dev/null; then
	fail "the compositor died after the shell was killed"
fi
echo "ok: the compositor stayed alive through the shell crash"

# --- second shell is trusted, owns a surface, and receives state -----------

if ! poll stub_event 1 control-connected; then
	fail "the second shell never connected to the control socket"
fi
echo "ok: the second shell connected to the control socket"

if ! poll stub_event 1 surface-configured '"width": 640'; then
	fail "the second shell never received its shell surface configure (640x480)"
fi
echo "ok: the second shell took over the shell surface and was configured to 640x480"

if ! poll stub_event 1 state-replayed '"ok": true'; then
	fail "the second shell did not receive the config/screencast/snapshot state replay"
fi
echo "ok: the second shell received config, screencast.active and snapshot.complete"

check "the shell surface is not reported as a client view" yes \
	"$(stub_event 1 state-replayed '"shell_not_a_view": true' && echo yes || echo no)"

if ! poll stub_event 1 session-restored '"ok": true'; then
	fail "the second shell did not receive the session state saved before the crash"
fi
echo "ok: the second shell received the session state saved by the crashed shell"

if ! poll stub_event 1 privileged-ok '"ok": true'; then
	fail "the second shell's privileged request was refused as untrusted"
fi
echo "ok: the second shell is recognised as the supervised shell (privileged request accepted)"

if ! poll stub_event 1 ready; then
	fail "the second shell never finished attaching"
fi

# A fresh, unprivileged control-socket client can still query the compositor
# after the recovery: the socket was neither closed nor wedged.
probe_out="$workdir/probe.jsonl"
probe_ok=no
for _ in $(seq 50); do
	if python3 - "$socket_path" >"$probe_out" 2>"$workdir/probe.err" <<'PY'
import socket
import sys

s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.connect(sys.argv[1])
s.sendall(b'{"type":"view.query"}\n')
s.settimeout(1.0)
buf = b""
try:
    while b"snapshot.complete" not in buf:
        chunk = s.recv(65536)
        if not chunk:
            break
        buf += chunk
except socket.timeout:
    pass
sys.stdout.write(buf.decode("utf-8", "replace"))
sys.exit(0 if b"snapshot.complete" in buf else 1)
PY
	then
		probe_ok=yes
		break
	fi
	kill -0 "$compositor_pid" 2>/dev/null || break
	sleep 0.1
done
check "an independent client is answered by the recovered compositor" yes "$probe_ok"

check "no Wayland protocol error reached the replacement shell" no \
	"$(grep -qF '"event": "wl-error"' "$stub_state/shell-1.log" 2>/dev/null && echo yes || echo no)"

if ! kill -0 "$compositor_pid" 2>/dev/null; then
	fail "the compositor died after recovery"
fi
echo "ok: the compositor is still alive after recovery"

if [ "$failures" -ne 0 ]; then
	echo "$failures check(s) failed; the compositor's log:" >&2
	tail -40 "$log" >&2
	exit 1
fi
echo "all shell crash recovery checks passed"
