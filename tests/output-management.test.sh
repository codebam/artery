#!/usr/bin/env bash
# A monitor configuration client can see the heads and apply a configuration.
#
# wlr-output-management-v1 is what wlr-randr and kanshi speak. The compositor
# advertises every head and its modes, stamps the set with a serial, and a
# client builds a configuration against that serial. This is the whole
# conversation, checked end to end over the real socket:
#
#   - the manager must publish the heads and finish with done(serial);
#   - a changed `test` must answer succeeded without mutating state or serial;
#   - `apply` must answer succeeded only after the backend committed it, and
#     publish refreshed head state plus a new done(serial);
#   - a stale serial must answer cancelled exactly once with no layout change;
#   - an unresolvable mode and a two-head request whose second head fails must
#     answer failed exactly once and preserve the prior layout (no partial
#     state);
#   - a client that disconnects with an apply in flight must not take down the
#     compositor: a fresh smoke client still sees every head and a serial.
set -uo pipefail

VIEWPORT=${1:?usage: output-management.test.sh VIEWPORT OM_CLIENT}
OM_CLIENT=${2:?}

WORK=$(mktemp -d)
RUNTIME_DIR=
LOG="$WORK/viewport.log"
COMPOSITOR_PID=

cleanup() {
  if [ -n "$COMPOSITOR_PID" ] && kill -0 "$COMPOSITOR_PID" 2>/dev/null; then
    kill -TERM "$COMPOSITOR_PID" 2>/dev/null
    for _ in $(seq 20); do
      kill -0 "$COMPOSITOR_PID" 2>/dev/null || break
      sleep 0.1
    done
    kill -KILL "$COMPOSITOR_PID" 2>/dev/null
  fi
  rm -rf "$WORK"
  [ -n "$RUNTIME_DIR" ] && rm -rf "$RUNTIME_DIR"
}
trap cleanup EXIT

# Off whatever session is already running: this starts its own compositor and
# must not join, or be joined to, the one the developer is sitting in.
unset WAYLAND_DISPLAY
RUNTIME_DIR="$WORK/runtime"
# Unix socket paths are limited to ~108 bytes; fall back to a short /tmp dir
# when TMPDIR is deeply nested (dev shells, CI sandboxes).
if [ "${#RUNTIME_DIR}" -gt 70 ]; then
  RUNTIME_DIR=$(mktemp -d /tmp/artery-om-runtime.XXXXXX)
fi
mkdir -p "$RUNTIME_DIR"
chmod 700 "$RUNTIME_DIR"
export XDG_RUNTIME_DIR="$RUNTIME_DIR"

# Two synthetic heads let the client exercise whole-request validation and a
# second-head failure with no partial layout.
VIEWPORT_HEADLESS_OUTPUTS=2 "$VIEWPORT" --headless --timeout 10 >"$LOG" 2>&1 &
COMPOSITOR_PID=$!

# libwayland picks the socket name and it is printed at startup; there is no
# way to ask for a particular one, so it is read back out of the log.
WAYLAND_DISPLAY=
for _ in $(seq 100); do
  WAYLAND_DISPLAY=$(grep -o 'WAYLAND_DISPLAY=[A-Za-z0-9_-]*' "$LOG" |
    head -1 | cut -d= -f2)
  [ -n "$WAYLAND_DISPLAY" ] && break
  kill -0 "$COMPOSITOR_PID" 2>/dev/null || break
  sleep 0.1
done

if [ -z "$WAYLAND_DISPLAY" ]; then
  echo "FAIL the compositor never published a wayland socket"
  tail -20 "$LOG"
  exit 2
fi
export WAYLAND_DISPLAY
SOCK=$(grep -o 'control socket at [^ ]*' "$LOG" | head -1 | awk '{print $4}')
if [ -z "$SOCK" ]; then
  echo "FAIL the compositor never published its control socket"
  tail -20 "$LOG"
  exit 2
fi
echo "ok   the compositor is up on $WAYLAND_DISPLAY (control socket $SOCK)"

status=0
if "$OM_CLIENT" --expect-heads 2 >"$WORK/om.log" 2>&1; then
  echo "ok   the output-management client passed every configuration scenario"
  cat "$WORK/om.log" | sed 's/^/     /'
else
  echo "FAIL the output-management client"
  cat "$WORK/om.log" | sed 's/^/     /'
  tail -20 "$LOG"
  status=1
fi

if [ "$status" -eq 0 ] && "$OM_CLIENT" --expect-heads 2 --smoke >"$WORK/smoke.log" 2>&1; then
  cat "$WORK/smoke.log" | sed 's/^/     /'
else
  echo "FAIL compositor did not survive the disappearing client"
  cat "$WORK/smoke.log" 2>/dev/null | sed 's/^/     /'
  tail -20 "$LOG"
  status=1
fi

# Attach HEADLESS-2 as a mirror sink of HEADLESS-1 through the IPC path,
# then drive the Wayland protocol against the live attached pair.
if [ "$status" -eq 0 ]; then
  if ! "$VIEWPORT" msg --socket "$SOCK" -t output.configure --name HEADLESS-2 --mirror HEADLESS-1 >"$WORK/mirror-setup.log" 2>&1; then
    echo "FAIL could not configure the HEADLESS-2 mirror of HEADLESS-1"
    cat "$WORK/mirror-setup.log" | sed 's/^/     /'
    tail -20 "$LOG"
    status=1
  else
    "$VIEWPORT" msg --socket "$SOCK" -t output.confirm --name HEADLESS-2 >/dev/null 2>&1 || true
    mirror_set=0
    layout=
    for _ in $(seq 100); do
      layout=$("$VIEWPORT" msg --socket "$SOCK" -t output.query 2>/dev/null | tail -1)
      if echo "$layout" | grep -q '"name":"HEADLESS-2".*"role":"mirror-sink".*"mirror_source":"HEADLESS-1"'; then
        mirror_set=1
        break
      fi
      sleep 0.05
    done
    if [ "$mirror_set" -ne 1 ]; then
      echo "FAIL the mirror pair was not published before the wire cases"
      echo "$layout"
      tail -20 "$LOG"
      status=1
    else
      echo "ok   HEADLESS-2 mirrors HEADLESS-1 before the wire cases"
    fi
  fi
fi

if [ "$status" -eq 0 ] && "$OM_CLIENT" --expect-heads 2 --mirror-cases >"$WORK/mirror.log" 2>&1; then
  echo "ok   sink scale/transform split requests failed; position-only preserved the mirror"
  cat "$WORK/mirror.log" | sed 's/^/     /'
elif [ "$status" -eq 0 ]; then
  echo "FAIL the output-management mirror cases"
  cat "$WORK/mirror.log" 2>/dev/null | sed 's/^/     /'
  tail -20 "$LOG"
  status=1
fi

if [ "$status" -eq 0 ]; then
  layout=$("$VIEWPORT" msg --socket "$SOCK" -t output.query 2>/dev/null | tail -1)
  pair_ok=1
  echo "$layout" | grep -q '"name":"HEADLESS-2".*"role":"mirror-sink".*"mirror_source":"HEADLESS-1"' || pair_ok=0
  echo "$layout" | grep -q '"name":"HEADLESS-1".*"role":"mirror-source"' || pair_ok=0
  if [ "$pair_ok" -eq 1 ]; then
    echo "ok   position-only apply left the mirror pair attached"
  else
    echo "FAIL the mirror pair was not preserved after position-only apply"
    echo "$layout"
    status=1
  fi
fi

if [ "$status" -eq 0 ] && "$OM_CLIENT" --expect-heads 2 --disable-source >"$WORK/disable.log" 2>&1; then
  echo "ok   disabling the mirror source promoted the sink"
  cat "$WORK/disable.log" | sed 's/^/     /'
elif [ "$status" -eq 0 ]; then
  echo "FAIL the output-management source-disable case"
  cat "$WORK/disable.log" 2>/dev/null | sed 's/^/     /'
  tail -20 "$LOG"
  status=1
fi

if [ "$status" -eq 0 ]; then
  layout=$("$VIEWPORT" msg --socket "$SOCK" -t output.query 2>/dev/null | tail -1)
  enabled_count=$(echo "$layout" | grep -o '"enabled":true' | wc -l)
  active_count=$(echo "$layout" | grep -o '"active":true' | wc -l)
  layout_ok=1
  echo "$layout" | grep -q '"name":"HEADLESS-1"[^}]*"enabled":false' || layout_ok=0
  echo "$layout" | grep -q '"name":"HEADLESS-2"[^}]*"enabled":true[^}]*"role":"desktop"' || layout_ok=0
  ! echo "$layout" | grep -q 'mirror-sink' || layout_ok=0
  ! echo "$layout" | grep -q 'mirror-source' || layout_ok=0
  ! echo "$layout" | grep -q 'mirror_source' || layout_ok=0
  if [ "$layout_ok" -eq 1 ] && [ "$enabled_count" -eq 1 ] && [ "$active_count" -eq 1 ]; then
    echo "ok   promoted sink is the single logical desktop with no dangling mirror link"
  else
    echo "FAIL promoted layout did not leave one logical desktop and no dangling link"
    echo "$layout"
    status=1
  fi
fi

exit $status
