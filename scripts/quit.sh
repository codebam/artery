#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Ask a running compositor to quit, over its control socket.
#
# `artery msg -t quit` does the same thing and finds the socket the same way.
# This stays because it needs nothing built: a checkout with no compiled binary,
# or a session started from a package that is being replaced, still has bash and
# python3.
#
# The safe way to stop one from another TTY. It targets a socket rather than a
# process name, which matters on a machine where an older compositor is running
# the desktop you are sitting in front of.
#
#   ./scripts/quit.sh                 # the newest artery/viewport socket
#   ./scripts/quit.sh /path/to.sock   # a specific one
set -euo pipefail

runtime="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

if ! command -v python3 >/dev/null; then
    echo "quit.sh: python3 is required to find and talk to the control socket" >&2
    exit 1
fi

explicit=""
if [ $# -ge 1 ]; then
    explicit="$1"
fi

# python3 rather than socat, which is not always installed. The protocol is
# newline-delimited JSON, so this is the whole client. Passing paths through
# argv (never ls) keeps spaces and newlines in socket names intact.
python3 - "$runtime" "$explicit" <<'PY'
import json
import os
import socket
import stat
import sys

runtime = sys.argv[1]
explicit = sys.argv[2]

if explicit:
    candidates = [explicit]
else:
    candidates = []
    try:
        names = os.listdir(runtime)
    except OSError as e:
        print(f"quit.sh: cannot list {runtime}: {e}", file=sys.stderr)
        sys.exit(1)
    entries = []
    for name in names:
        if not ((name.startswith("artery-") or name.startswith("viewport-")) and name.endswith(".sock")):
            continue
        path = os.path.join(runtime, name)
        try:
            st = os.lstat(path)
        except OSError:
            continue
        if not stat.S_ISSOCK(st.st_mode):
            continue
        # Newest first: the one just started is the one being escaped from.
        # Prefer artery-* on equal mtimes, matching msg/socket.blood.
        entries.append((st.st_mtime_ns, 1 if name.startswith("artery-") else 0, path))
    entries.sort(key=lambda item: (item[0], item[1]), reverse=True)
    candidates = [item[2] for item in entries]

if not candidates:
    print(f"no artery or viewport control socket found in {runtime}", file=sys.stderr)
    print("sockets are named artery-<wayland-display>.sock or viewport-<wayland-display>.sock", file=sys.stderr)
    sys.exit(1)

last_error = None
for path in candidates:
    try:
        st = os.lstat(path)
        if not stat.S_ISSOCK(st.st_mode):
            last_error = "not a socket"
            continue
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.settimeout(5)
            connection.connect(path)
            print(f"asking {path} to quit", file=sys.stderr)
            connection.sendall(b'{"type":"quit"}\n')
            print("sent", file=sys.stderr)
            # A clean quit closes without replying; give an error reply a brief
            # chance to arrive without failing when none comes.
            connection.settimeout(1)
            try:
                data = connection.recv(65536)
            except (OSError, TimeoutError):
                data = b""
            for line in data.decode("utf-8", "replace").splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                if isinstance(msg, dict) and (msg.get("type") == "error" or "error" in msg):
                    print(f"quit.sh: server error reply from {path}: {line}", file=sys.stderr)
                    sys.exit(1)
        sys.exit(0)
    except (OSError, TimeoutError) as e:
        last_error = str(e)
        continue

print(f"quit.sh: could not reach control socket {candidates[-1]}: {last_error}", file=sys.stderr)
sys.exit(1)
PY
