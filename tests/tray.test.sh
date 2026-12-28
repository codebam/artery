#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# The system tray, end to end, without a display.
#
# What is tested is the half that cannot be tested in the Blood unit tests: a
# real application registering a real item on a real bus, the compositor
# fetching what it looks like, and a click travelling back the other way. The
# unit tests cover the shapes — a key, a tooltip, a PNG — and none of them
# proves that anything ever reached the bus.
#
# It runs on a session bus of its own. The compositor claims
# org.kde.StatusNotifierWatcher, and on a machine already running a desktop
# that name is taken: a test that joined the live bus would test nothing, and
# one that took the name would break the session it was running in.
#
#   tests/tray.test.sh build/artery build/tray-item
set -uo pipefail

viewport=${1:-build/artery}
item=${2:-build/tray-item}

for binary in "$viewport" "$item"; do
	if [ ! -x "$binary" ]; then
		echo "missing $binary — build first (blood build artery.main -o build/artery; scripts/integration.sh builds the helper)" >&2
		exit 2
	fi
done
viewport=$(realpath "$viewport")
item=$(realpath "$item")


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
skip_or_fail() {
	if strict_tests; then
		echo "FAIL: $1" >&2
		exit 1
	fi
	echo "SKIP: $1"
	exit 77
}

if ! command -v dbus-run-session >/dev/null; then
	skip_or_fail "no dbus-run-session to hold the private bus"
fi
# tests/private-session.conf rather than the host's /etc/dbus-1/session.conf:
# the system session config includes the service directories, so a tray item's
# name can be auto-activated into the test's session, and a minimal container
# has no /etc/dbus-1/session.conf at all. The file is part of the tree, so its
# absence is a broken checkout rather than a missing package.
bus_config=$(cd "$(dirname "$0")" && pwd)/private-session.conf
if [ ! -f "$bus_config" ]; then
	echo "missing private bus configuration: $bus_config" >&2
	exit 2
fi

# Everything below runs inside the private bus: the compositor claims its names
# at startup and there is no way to hand it a bus afterwards.
if [ "${VIEWPORT_TRAY_TEST_BUS:-}" != yes ]; then
	export VIEWPORT_TRAY_TEST_BUS=yes
	exec dbus-run-session --config-file="$bus_config" -- "$0" "$viewport" "$item"
fi

workdir=$(mktemp -d) || exit 2
viewport_pid=
item_pid=
subscribe_pid=
cleanup_done=

# By PID, and named ones at that. Pattern matching on "viewport" has killed a
# live session more than once, and this script runs on the same machine as one.
cleanup() {
	if [ -n "$cleanup_done" ]; then
		return
	fi
	cleanup_done=1
	[ -n "$subscribe_pid" ] && kill "$subscribe_pid" 2>/dev/null
	[ -n "$item_pid" ] && kill "$item_pid" 2>/dev/null
	[ -n "$viewport_pid" ] && kill "$viewport_pid" 2>/dev/null
	[ -n "$subscribe_pid" ] && wait "$subscribe_pid" 2>/dev/null
	[ -n "$item_pid" ] && wait "$item_pid" 2>/dev/null
	[ -n "$viewport_pid" ] && wait "$viewport_pid" 2>/dev/null
	rm -rf "$workdir"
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

# The item's log is append-only for the whole run, so a wait that greps it
# matches lines an earlier phase wrote: by the menu checks below, escape has
# already logged "menu about to show" and "menu event 0 closed", and a loop
# that searched the whole file broke on those before the action it was
# waiting for had happened — which passed the close check vacuously and let
# the click race the menu opening. Each pointer-path wait is scoped to the
# lines its own action added: `mark_item_log` records the line count, and
# `since_mark` greps only what came after it.
item_mark=
mark_item_log() { item_mark=$(wc -l <"$workdir/item.log"); }
since_mark() {
	# No mark yet means no phase has acted, so nothing here can be what an
	# action caused: answering yes would be the whole-file match again.
	[ -n "$item_mark" ] || return 1
	tail -n +"$((item_mark + 1))" "$workdir/item.log" 2>/dev/null | grep -- "$1" >/dev/null
}

# Bounded condition polling (0.05s ticks). A fixed sleep assumes a machine's
# speed; these stop as soon as the condition holds and fail early if the
# process being watched has gone away.
wait_for_file() {
	local file=$1 needle=$2 tries=${3:-100} pid=${4:-}
	for _ in $(seq 1 "$tries"); do
		grep -q -- "$needle" "$file" 2>/dev/null && return 0
		if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
			return 1
		fi
		sleep 0.05
	done
	return 1
}

wait_since_mark() {
	local needle=$1 tries=${2:-100}
	for _ in $(seq 1 "$tries"); do
		since_mark "$needle" && return 0
		sleep 0.05
	done
	return 1
}

# Scoped waits for the deliberately slow helper's separate log.
slow_mark=
mark_slow_log() { slow_mark=$(wc -l <"$workdir/slow.log"); }
slow_since() {
	[ -n "$slow_mark" ] || return 1
	tail -n +"$((slow_mark + 1))" "$workdir/slow.log" 2>/dev/null | grep -- "$1" >/dev/null
}
wait_slow_since() {
	local needle=$1 tries=${2:-100}
	for _ in $(seq 1 "$tries"); do
		slow_since "$needle" && return 0
		sleep 0.05
	done
	return 1
}

wait_for_update_title() {
	local file=$1 title=$2 tries=${3:-100}
	for _ in $(seq 1 "$tries"); do
		if grep '"tray.update"' "$file" 2>/dev/null | grep -q -- "$title"; then
			return 0
		fi
		sleep 0.05
	done
	return 1
}

# Wait until a background `msg -t subscribe` has actually opened its control
# socket. The CLI prints nothing on connect, so its own open fd is the signal.
await_subscriber() {
	local pid=$1 state
	for _ in $(seq 1 100); do
		if ls -l "/proc/$pid/fd" 2>/dev/null | grep 'socket:\[' >/dev/null; then
			return 0
		fi
		[ -r "/proc/$pid/stat" ] || return 1
		state=$(sed 's/^.*) //' "/proc/$pid/stat" 2>/dev/null | cut -d' ' -f1)
		[ "$state" = Z ] && return 1
		sleep 0.05
	done
	return 1
}

log="$workdir/viewport.log"
"$viewport" --headless >"$log" 2>&1 &
viewport_pid=$!
wait_for_file "$log" "claimed org.kde.StatusNotifierWatcher" 100 "$viewport_pid"
if ! grep -q "claimed org.kde.StatusNotifierWatcher" "$log"; then
	echo "the compositor never claimed the watcher name; its log:" >&2
	tail -20 "$log" >&2
	exit 2
fi

socket=$(grep -o "control socket at .*" "$log" | tail -1 | cut -d' ' -f4-)
if [ -z "$socket" ]; then
	echo "the compositor did not name its control socket" >&2
	exit 2
fi

# Watching before registering, so the update cannot arrive between the two.
"$viewport" msg --socket "$socket" --timeout 10 -t subscribe tray.update \
	>"$workdir/events.json" 2>&1 &
subscribe_pid=$!
if ! await_subscriber "$subscribe_pid"; then
	echo "the tray.update subscriber never attached; its output:" >&2
	tail -20 "$workdir/events.json" >&2
	exit 2
fi

"$item" Nextcloud >"$workdir/item.log" 2>&1 &
item_pid=$!
wait_for_file "$workdir/item.log" "^registered " 100 "$item_pid"
service=$(grep -o "^registered .*" "$workdir/item.log" | cut -d' ' -f2)
check "the item registered itself" yes "$([ -n "$service" ] && echo yes || echo no)"

# The update the shell would have drawn. The deferred props reply arrives as a
# later tray.update than the registration announcement, so wait for the titled
# one rather than whichever update happened to be first on the socket.
wait_for_update_title "$workdir/events.json" '"Nextcloud"' 100
kill "$subscribe_pid" 2>/dev/null
wait "$subscribe_pid" 2>/dev/null
subscribe_pid=

update=$(grep '"tray.update"' "$workdir/events.json" | tail -1)
check "the compositor forwarded a tray" yes \
	"$([ -n "$update" ] && echo yes || echo no)"
check "with the item's own title on it" yes \
	"$(case "$update" in *'"Nextcloud"'*) echo yes ;; *) echo no ;; esac)"
check "and its tooltip, both halves" yes \
	"$(case "$update" in *'Test item'*'with a body'*) echo yes ;; *) echo no ;; esac)"
# The pixmap the item published, encoded here rather than passed through: an
# icon name would depend on which themes are installed, and a file:// path is
# not something the shell can draw.
check "and its pixmap as a PNG data URL" yes \
	"$(case "$update" in *'data:image/png;base64,'*) echo yes ;; *) echo no ;; esac)"

id="$service/StatusNotifierItem"
check "the item is named by its owner and its path" yes \
	"$(case "$update" in *"$id"*) echo yes ;; *) echo no ;; esac)"

# And back the other way: what a click on the bar does.
"$viewport" msg --socket "$socket" -t tray.activate --id "$id" \
	--button primary --x 40 --y 30 >/dev/null 2>&1
"$viewport" msg --socket "$socket" -t tray.scroll --id "$id" --delta 1 \
	--orientation vertical >/dev/null 2>&1
wait_for_file "$workdir/item.log" "^scroll " 100

check "a click reaches the application, with where the icon was" "activate 40 30" \
	"$(grep -o '^activate .*' "$workdir/item.log" | tail -1)"
check "and the wheel is a step in an axis" "scroll 1 vertical" \
	"$(grep -o '^scroll .*' "$workdir/item.log" | tail -1)"

# ---------------------------------------------------------------------------
# The menu. An application publishes it as a com.canonical.dbusmenu object and
# the compositor reads it — the layout, the properties on each row, and the
# events going back the other way. This is the half no unit test can reach.
# ---------------------------------------------------------------------------
check "the item says it has a menu this compositor can draw" yes \
	"$(case "$update" in *'"has_menu":true'*) echo yes ;; *) echo no ;; esac)"

"$viewport" msg --socket "$socket" --timeout 10 -t subscribe tray.menu \
	>"$workdir/menu.json" 2>&1 &
subscribe_pid=$!
if ! await_subscriber "$subscribe_pid"; then
	echo "the tray.menu subscriber never attached; its output:" >&2
	tail -20 "$workdir/menu.json" >&2
	exit 2
fi
"$viewport" msg --socket "$socket" -t tray.activate --id "$id" \
	--button menu --x 40 --y 30 >/dev/null 2>&1
wait_for_file "$workdir/menu.json" '"tray.menu"' 100
kill "$subscribe_pid" 2>/dev/null
wait "$subscribe_pid" 2>/dev/null
subscribe_pid=
menu=$(grep '"tray.menu"' "$workdir/menu.json" | tail -1)

check "asking for the menu fetches a layout" yes \
	"$([ -n "$menu" ] && echo yes || echo no)"
check "the application was asked first, as the specification wants" yes \
	"$(grep -q "^menu about to show" "$workdir/item.log" && echo yes || echo no)"
check "a label arrives without the mnemonic the toolkit would have drawn" yes \
	"$(case "$menu" in *'"Open"'*) echo yes ;; *) echo no ;; esac)"
check "a separator comes through as one" yes \
	"$(case "$menu" in *'"separator"'*) echo yes ;; *) echo no ;; esac)"
check "a disabled row is marked rather than dropped" yes \
	"$(case "$menu" in *'"enabled":false'*) echo yes ;; *) echo no ;; esac)"
# Two substrings rather than one pattern: the fields are written in whatever
# order the serialiser puts them, and a test that depends on that order is a
# test of the serialiser.
check "a ticked row carries both its kind and its state" yes \
	"$(case "$menu" in *'"toggle":"checkmark"'*) case "$menu" in
		*'"checked":true'*) echo yes ;; *) echo no ;; esac ;;
	*) echo no ;; esac)"
check "a submenu comes with it, rather than in a second round trip" yes \
	"$(case "$menu" in *'"notes.md"'*) echo yes ;; *) echo no ;; esac)"
# A row the application asked not to show is dropped here rather than sent for
# the shell to hide: the shell draws what it is given.
check "a row marked invisible is not sent at all" no \
	"$(case "$menu" in *'"Hidden"'*) echo yes ;; *) echo no ;; esac)"

# Keyboard navigation, as the shell sends it (`data/shell/bar.js`
# `bindTrayMenuKeys`): a step onto a row hovers it at the application, and
# `escape` ends the menu — the open submenus first, then the root — and is
# answered with `tray.menu.closed` on the socket. The menu is still open here
# (`tray.menu.click` below is the pointer path the same checks use next), so
# subscribe to that answer before sending the keys.
"$viewport" msg --socket "$socket" --timeout 10 -t subscribe tray.menu.closed \
	>"$workdir/menu-closed.json" 2>&1 &
subscribe_pid=$!
if ! await_subscriber "$subscribe_pid"; then
	echo "the tray.menu.closed subscriber never attached; its output:" >&2
	tail -20 "$workdir/menu-closed.json" >&2
	exit 2
fi
"$viewport" msg --socket "$socket" -t tray.menu.key --id "$id" --key down --item 4 \
	>/dev/null 2>&1
wait_for_file "$workdir/item.log" "^menu event 4 hovered" 100
check "stepping onto a row with the keyboard hovers it at the application" yes \
	"$(grep -q "^menu event 4 hovered" "$workdir/item.log" && echo yes || echo no)"

# Open the submenu first, so `escape` has a level to close: `right` opens the
# row the shell named, and `escape` walks back out, innermost first.
"$viewport" msg --socket "$socket" -t tray.menu.key --id "$id" --key right --item 5 \
	>/dev/null 2>&1
"$viewport" msg --socket "$socket" -t tray.menu.key --id "$id" --key escape \
	>/dev/null 2>&1
wait_for_file "$workdir/menu-closed.json" '"tray.menu.closed"' 100
kill "$subscribe_pid" 2>/dev/null
wait "$subscribe_pid" 2>/dev/null
subscribe_pid=
check "escape closes the open submenus and answers tray.menu.closed on the socket" yes \
	"$(grep -q "^menu event 5 opened" "$workdir/item.log" && grep -q "^menu event 5 closed" "$workdir/item.log" && grep -q '"tray.menu.closed"' "$workdir/menu-closed.json" && echo yes || echo no)"
# `tray.menu.key escape` has already told the application the menu closed and
# forgotten it; the pointer-path checks below reopen it with a fresh fetch,
# and the mark is what makes waiting for that fetch mean anything.
mark_item_log
"$viewport" msg --socket "$socket" -t tray.activate --id "$id" \
	--button menu --x 40 --y 30 >/dev/null 2>&1
wait_since_mark "^menu about to show" 100
check "the pointer path reopens the menu with a fresh fetch" yes \
	"$(since_mark '^menu about to show' && echo yes || echo no)"

# Marked again, so the click and the dismissal below are the only things
# that can account for what the checks then read.
mark_item_log
"$viewport" msg --socket "$socket" -t tray.menu.click --id "$id" --item 6 \
	>/dev/null 2>&1
"$viewport" msg --socket "$socket" -t tray.menu.closed --id "$id" >/dev/null 2>&1
wait_since_mark "^menu event 0 closed" 100
check "choosing a row reaches the application as a click on that row" yes \
	"$(since_mark '^menu event 6 clicked' && echo yes || echo no)"
check "and a menu dismissed without a choice is reported too" yes \
	"$(since_mark '^menu event 0 closed' && echo yes || echo no)"

# An application exiting is not announced by anything but its bus name going
# away, which is the only notice a crash gives either.
kill "$item_pid" 2>/dev/null
wait "$item_pid" 2>/dev/null
item_pid=
wait_for_file "$log" "tray: 0 item" 100
check "an item whose application exits leaves the tray" yes \
	"$(grep -q "tray: 0 item" "$log" && echo yes || echo no)"

# ---------------------------------------------------------------------------
# The other half of the desktop: an item that publishes no menu object and
# draws its own window when it is asked for one. Nothing is fetched for it and
# the request goes out as ContextMenu, which is what it is waiting for.
# ---------------------------------------------------------------------------
"$item" --no-menu Steam >"$workdir/plain.log" 2>&1 &
item_pid=$!
wait_for_file "$workdir/plain.log" "^registered " 100 "$item_pid"
plain=$(grep -o "^registered .*" "$workdir/plain.log" | cut -d' ' -f2)/StatusNotifierItem
"$viewport" msg --socket "$socket" -t tray.activate --id "$plain" \
	--button menu --x 40 --y 30 >/dev/null 2>&1
wait_for_file "$workdir/plain.log" "^menu " 100
check "an item with no menu object is asked to draw its own" "menu 40 30" \
	"$(grep -o '^menu .*' "$workdir/plain.log" | tail -1)"
kill "$item_pid" 2>/dev/null
wait "$item_pid" 2>/dev/null
item_pid=

# ---------------------------------------------------------------------------
# A tray application that stops replying must not freeze the desktop. Hold its
# GetAll reply until an independent config.query has been answered and its
# title has been released, then hold GetLayout after closing the menu to prove
# a late menu reply cannot reopen the closed menu. Clicks still arrive exactly
# once and in order.
# ---------------------------------------------------------------------------
slow_props_gate="$workdir/props-gate"
slow_menu_gate="$workdir/menu-gate"
"$item" --props-gate "$slow_props_gate" --menu-gate "$slow_menu_gate" SlowTray \
	>"$workdir/slow.log" 2>&1 &
item_pid=$!
wait_for_file "$workdir/slow.log" "^registered " 100 "$item_pid"
slow_service=$(grep -o "^registered .*" "$workdir/slow.log" | cut -d' ' -f2)
slow_id="$slow_service/StatusNotifierItem"
check "the slow item registered itself" yes \
	"$([ -n "$slow_service" ] && echo yes || echo no)"

# The compositor asked for the item's properties and the helper is holding the
# reply. An unrelated config.query must still answer well before the old 4s
# synchronous timeout could have elapsed.
wait_for_file "$workdir/slow.log" "^deferred props" 100 "$item_pid"
check "the slow helper is holding the tray props reply" yes \
	"$(grep -q "^deferred props" "$workdir/slow.log" && echo yes || echo no)"

"$viewport" msg --socket "$socket" --timeout 10 -t subscribe tray.update \
	>"$workdir/slow-events.json" 2>&1 &
subscribe_pid=$!
if ! await_subscriber "$subscribe_pid"; then
	echo "the slow tray.update subscriber never attached; its output:" >&2
	tail -20 "$workdir/slow-events.json" >&2
	exit 2
fi

start_ns=$(date +%s%N)
"$viewport" msg --socket "$socket" --timeout 10 -t config.query \
	>"$workdir/slow-config-props.json" 2>&1
config_props_rc=$?
end_ns=$(date +%s%N)
props_config_ms=$(( (end_ns - start_ns) / 1000000 ))
echo "timing: config.query while tray props reply held: ${props_config_ms}ms"
check "config.query succeeds while the tray props reply is held" 0 "$config_props_rc"
check "the held tray props reply does not block config.query" yes \
	"$([ "$props_config_ms" -lt 2000 ] && echo yes || echo no)"
check "the config.query answer is a config event" yes \
	"$(grep -q '"type":"config"' "$workdir/slow-config-props.json" && echo yes || echo no)"

# Only now release the props reply; its deferred completion must deliver the
# item's title and menu to the shell.
: >"$slow_props_gate"
wait_for_file "$workdir/slow.log" "^released props" 100 "$item_pid"
wait_for_update_title "$workdir/slow-events.json" '"SlowTray"' 100
slow_update=$(grep '"tray.update"' "$workdir/slow-events.json" | tail -1)
check "the released props reply updates the shell with the title" yes \
	"$(case "$slow_update" in *'"SlowTray"'*) echo yes ;; *) echo no ;; esac)"
check "the released props reply advertises the menu" yes \
	"$(case "$slow_update" in *'"has_menu":true'*) echo yes ;; *) echo no ;; esac)"
kill "$subscribe_pid" 2>/dev/null
wait "$subscribe_pid" 2>/dev/null
subscribe_pid=

# Now hold the menu's GetLayout reply while the menu is opened.
"$viewport" msg --socket "$socket" --timeout 10 -t subscribe tray.menu \
	>"$workdir/slow-menu.json" 2>&1 &
subscribe_pid=$!
if ! await_subscriber "$subscribe_pid"; then
	echo "the slow tray.menu subscriber never attached; its output:" >&2
	tail -20 "$workdir/slow-menu.json" >&2
	exit 2
fi
"$viewport" msg --socket "$socket" --timeout 10 -t tray.activate --id "$slow_id" \
	--button menu --x 40 --y 30 >/dev/null 2>&1
wait_for_file "$workdir/slow.log" "^deferred menu getlayout" 100 "$item_pid"
check "the slow helper is holding the menu layout reply" yes \
	"$(grep -q "^deferred menu getlayout" "$workdir/slow.log" && echo yes || echo no)"

start_ns=$(date +%s%N)
"$viewport" msg --socket "$socket" --timeout 10 -t config.query \
	>"$workdir/slow-config-menu.json" 2>&1
config_menu_rc=$?
end_ns=$(date +%s%N)
menu_config_ms=$(( (end_ns - start_ns) / 1000000 ))
echo "timing: config.query while tray menu layout reply held: ${menu_config_ms}ms"
check "config.query succeeds while the tray menu reply is held" 0 "$config_menu_rc"
check "the held tray menu reply does not block config.query" yes \
	"$([ "$menu_config_ms" -lt 2000 ] && echo yes || echo no)"
check "no menu is broadcast while its layout reply is held" 0 \
	"$(grep -c '"tray.menu"' "$workdir/slow-menu.json" 2>/dev/null || true)"

# Dismiss the menu before releasing the stale GetLayout reply. Its late reply
# carries a distinct label; if it were applied it would reopen the menu and
# appear in the subscriber output alongside the fresh open below.
"$viewport" msg --socket "$socket" -t tray.menu.closed --id "$slow_id" \
	>/dev/null 2>&1
wait_for_file "$workdir/slow.log" "^menu event 0 closed" 100 "$item_pid"
: >"$slow_menu_gate"
wait_for_file "$workdir/slow.log" "^released menu getlayout" 100 "$item_pid"

mark_slow_log
"$viewport" msg --socket "$socket" --timeout 10 -t tray.activate --id "$slow_id" \
	--button menu --x 40 --y 30 >/dev/null 2>&1
wait_for_file "$workdir/slow-menu.json" '"FreshOpen"' 100
kill "$subscribe_pid" 2>/dev/null
wait "$subscribe_pid" 2>/dev/null
subscribe_pid=
slow_menu_lines=$(grep -c '"tray.menu"' "$workdir/slow-menu.json" 2>/dev/null || true)
check "the late menu reply did not reopen the closed menu" 1 "$slow_menu_lines"
check "the fresh menu open carries only its own payload" no \
	"$(grep -q '"StaleOpen"' "$workdir/slow-menu.json" && echo yes || echo no)"

fresh_lines=$(tail -n +"$((slow_mark + 1))" "$workdir/slow.log" 2>/dev/null)
check "the fresh menu asks AboutToShow before GetLayout" "menu about to show
menu getlayout" "$(printf '%s\n' "$fresh_lines" | grep -E '^menu (about to show|getlayout)$')"
check "the fresh menu requested exactly one layout" 1 \
	"$(printf '%s\n' "$fresh_lines" | grep -c '^menu getlayout$' || true)"

# Ordinary actions after a deferred reply still arrive once, in order.
mark_slow_log
"$viewport" msg --socket "$socket" -t tray.menu.click --id "$slow_id" --item 6 \
	>/dev/null 2>&1
"$viewport" msg --socket "$socket" -t tray.menu.key --id "$slow_id" --key down --item 4 \
	>/dev/null 2>&1
"$viewport" msg --socket "$socket" -t tray.menu.closed --id "$slow_id" \
	>/dev/null 2>&1
wait_slow_since "^menu event 0 closed" 100
slow_actions=$(tail -n +"$((slow_mark + 1))" "$workdir/slow.log" 2>/dev/null)
check "an ordinary click reaches the slow application exactly once" 1 \
	"$(printf '%s\n' "$slow_actions" | grep -c '^menu event 6 clicked$' || true)"
check "menu actions arrive in order and exactly once" \
	"6 clicked|4 hovered|0 closed" \
	"$(printf '%s\n' "$slow_actions" | sed -n 's/^menu event //p' | paste -sd'|' -)"

kill "$item_pid" 2>/dev/null
wait "$item_pid" 2>/dev/null
item_pid=

# ---------------------------------------------------------------------------
# And with it turned off. A session that would rather run somebody else's tray
# asks for "tray": false, and what that has to mean is that the names are free
# — an application registering then gets an error rather than an icon nothing
# draws.
# ---------------------------------------------------------------------------
kill "$viewport_pid" 2>/dev/null
wait "$viewport_pid" 2>/dev/null
viewport_pid=

echo '{ "tray": false }' >"$workdir/off.json"
off="$workdir/off.log"
"$viewport" --headless --config "$workdir/off.json" >"$off" 2>&1 &
viewport_pid=$!
wait_for_file "$off" "control socket at" 100 "$viewport_pid"

check "the watcher name is left alone" no \
	"$(grep -q "claimed org.kde.StatusNotifierWatcher" "$off" && echo yes || echo no)"

"$item" Nextcloud >"$workdir/off-item.log" 2>&1
check "so an item has nobody to register with" no \
	"$(grep -q "^registered " "$workdir/off-item.log" && echo yes || echo no)"

if [ "$failures" -ne 0 ]; then
	echo "$failures check(s) failed; the compositor's log:" >&2
	tail -30 "$log" >&2
	exit 1
fi
echo "all tray checks passed"
