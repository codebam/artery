#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# Offline stdio smoke test for the standalone artery-mcp binary
# (apps/artery_mcp/main.blood). Verifies the initialize handshake, tools/list
# schema sanity (default read-only and --allow-write modes), JSON-RPC error
# codes, and a clean exit 0 on EOF with no live compositor socket.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
bin="${ARTERY_MCP:-}"
if [ -z "$bin" ]; then
    for candidate in "$root/build/artery-mcp" "$root/result/bin/artery-mcp"; do
        if [ -x "$candidate" ]; then
            bin="$candidate"
            break
        fi
    done
fi
if [ -z "$bin" ] || [ ! -x "$bin" ]; then
    echo "FAIL: set ARTERY_MCP to the built artery-mcp executable" >&2
    exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cat >"$work/in.ndjson" <<'EOF'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"bogus/method"}
{"jsonrpc":"2.0","id":4,"method":
EOF

# Run a session with no live compositor env; an explicit nonexistent --socket path
# keeps socket resolution offline-deterministic while exercising stdio only.
run_session() {
    local label=$1 out=$2 err=$3
    shift 3
    local status=0
    env -u ARTERY_SOCKET -u VIEWPORT_SOCKET -u WAYLAND_DISPLAY -u XDG_RUNTIME_DIR \
        "$bin" --socket "$work/no-compositor.sock" "$@" <"$work/in.ndjson" >"$out" 2>"$err" || status=$?
    if [ "$status" -ne 0 ]; then
        echo "FAIL: $label artery-mcp exited $status on EOF, wanted 0" >&2
        cat "$err" >&2
        exit 1
    fi
    if [ -s "$err" ]; then
        echo "FAIL: $label artery-mcp wrote to stderr during clean stdio session" >&2
        cat "$err" >&2
        exit 1
    fi
}

check_common_lines() {
    local label=$1 lines_name=$2
    local -n lines_ref="$lines_name"
    if [ "${#lines_ref[@]}" -ne 4 ]; then
        echo "FAIL: $label expected 4 response lines, got ${#lines_ref[@]}" >&2
        printf '%s\n' "${lines_ref[@]}" >&2
        exit 1
    fi

    for needle in '"jsonrpc":"2.0"' '"protocolVersion":"2025-06-18"' '"name":"artery-mcp"' '"version":"0.13.0"' '"id":1'; do
        if [[ "${lines_ref[0]}" != *"$needle"* ]]; then
            echo "FAIL: $label initialize response missing '$needle': ${lines_ref[0]}" >&2
            exit 1
        fi
    done
    for needle in '"jsonrpc":"2.0"' '"code":-32601' '"Method not found: bogus/method"' '"id":3'; do
        if [[ "${lines_ref[2]}" != *"$needle"* ]]; then
            echo "FAIL: $label unknown-method response missing '$needle': ${lines_ref[2]}" >&2
            exit 1
        fi
    done
    for needle in '"jsonrpc":"2.0"' '"code":-32700' '"Parse error"' '"id":null'; do
        if [[ "${lines_ref[3]}" != *"$needle"* ]]; then
            echo "FAIL: $label malformed-JSON response missing '$needle': ${lines_ref[3]}" >&2
            exit 1
        fi
    done
}

# 1. Default (read-only) server: artery_query listed, artery_send withheld.
run_session "read-only" "$work/out-ro.ndjson" "$work/err-ro.log"
mapfile -t ro_lines <"$work/out-ro.ndjson"
check_common_lines "read-only" ro_lines

ro_list="${ro_lines[1]}"
for needle in '"artery_query"' '"inputSchema"' '"additionalProperties":false' '"required":["target"]' '"id":2'; do
    if [[ "$ro_list" != *"$needle"* ]]; then
        echo "FAIL: read-only tools/list missing '$needle': $ro_list" >&2
        exit 1
    fi
done
if [[ "$ro_list" == *'"artery_send"'* ]]; then
    echo "FAIL: read-only tools/list advertised artery_send without --allow-write: $ro_list" >&2
    exit 1
fi
ro_schema_count="$(grep -o -F '"additionalProperties":false' <<<"$ro_list" | wc -l)"
if [ "$ro_schema_count" -ne 1 ]; then
    echo "FAIL: read-only tools/list expected 1 additionalProperties:false schema, saw $ro_schema_count" >&2
    exit 1
fi

# 2. --allow-write server: both tools listed with full schemas.
run_session "allow-write" "$work/out-rw.ndjson" "$work/err-rw.log" --allow-write
mapfile -t rw_lines <"$work/out-rw.ndjson"
check_common_lines "allow-write" rw_lines

rw_list="${rw_lines[1]}"
for needle in '"artery_query"' '"artery_send"' '"inputSchema"' '"additionalProperties":false' '"required":["target"]' '"required":["request"]' '"id":2'; do
    if [[ "$rw_list" != *"$needle"* ]]; then
        echo "FAIL: --allow-write tools/list missing '$needle': $rw_list" >&2
        exit 1
    fi
done
rw_schema_count="$(grep -o -F '"additionalProperties":false' <<<"$rw_list" | wc -l)"
if [ "$rw_schema_count" -ne 2 ]; then
    echo "FAIL: --allow-write tools/list expected 2 additionalProperties:false schemas, saw $rw_schema_count" >&2
    exit 1
fi

echo "PASS: artery-mcp stdio smoke (read-only & --allow-write tools/list, -32601, -32700, EOF exit 0)"
