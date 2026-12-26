#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# Regression coverage for scripts/collect-report.sh:
#
#   * config redaction through the Python JSONC parser and through the
#     forced awk fallback (a failing python3): env dicts and env lists,
#     authorization keys, URL userinfo and secret query parameters, escaped
#     \" quotes inside secret values, and a brace-opened env block that
#     follows a closed list env block;
#   * a symlink VIEWPORT_REPORT target is refused and its target is not
#     modified;
#   * a successfully written report is mode 0600, including when replacing
#     an existing 0644 file, with no temporary files left behind.
#
# The fixture config only lives under a temporary HOME/XDG_CONFIG_HOME, so
# nothing outside this test's temp directory is read or written.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
script="$root/scripts/collect-report.sh"
if [ ! -f "$script" ]; then
	echo "missing $script" >&2
	exit 2
fi
if ! command -v python3 >/dev/null 2>&1; then
	echo "python3 is required to exercise the JSONC parser path" >&2
	exit 2
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
failures=0

pass() { printf 'ok: %s\n' "$1"; }
fail() {
	printf 'FAIL: %s\n' "$1" >&2
	failures=$((failures + 1))
}

assert_present() {
	local label=$1 file=$2 needle=$3
	if grep -Fq -- "$needle" "$file"; then
		pass "$label: contains '$needle'"
	else
		fail "$label: missing '$needle'"
	fi
}

assert_absent() {
	local label=$1 file=$2 needle=$3
	if grep -Fq -- "$needle" "$file"; then
		fail "$label: leaked '$needle'"
	else
		pass "$label: redacted '$needle'"
	fi
}

assert_mode_600() {
	local label=$1 file=$2 mode
	if [ ! -f "$file" ]; then
		fail "$label: report was not written"
		return
	fi
	mode=$(stat -c '%a' "$file")
	if [ "$mode" = "600" ]; then
		pass "$label: report mode is 0600"
	else
		fail "$label: report mode is $mode, expected 600"
	fi
}

# JSONC fixture with comments, trailing commas, both env block shapes (a
# closed list followed by an env key whose "{" opens on the next line),
# authorization keys, escaped quotes in secret values, URL userinfo, and a
# secret query parameter beside a non-secret one.
write_config() {
	local config=$1
	mkdir -p "$(dirname "$config")"
	cat > "$config" <<'JSONC'
{
  // JSONC comment: comments and trailing commas must parse on the Python path.
  /* block comment */
  "env": [
    "LIST_TOKEN=list_secret_q7",
    "LIST_PLAIN=plain_list_q7",
  ],
  "profile": {
    "env":
    {
      "BRACE_SECRET": "brace_secret_q7",
      "BRACE_ESCAPED": "brace_escaped_q7_\"quoted\"_brace_tail_q7",
      "BRACE_HARMLESS": "harmless_dict_q7",
    },
  },
  "headers": {
    "authorization": "Bearer auth_leak_q7",
    "Authorization": "Basic case_leak_q7_\"quoted\"_auth_tail_q7",
  },
  "password": "pw_leak_q7_\"quoted,comma\"_pw_tail_q7",
  "endpoint": "https://url_user_q7:url_pass_q7@example.com/api?x=1",
  "webhook": "https://hooks.example.com/hook?token=query_token_q7&keep=yes",
}
JSONC
}

run_collect() {
	local label=$1 config_home=$2 report=$3 home=$4 path=$5
	mkdir -p "$home" "$(dirname "$report")"
	if env -u ARTERY_LOGDIR -u VIEWPORT_LOGDIR \
		HOME="$home" \
		XDG_CONFIG_HOME="$config_home" \
		PATH="$path" \
		VIEWPORT_REPORT="$report" \
		bash "$script" >"$work/$label.stdout" 2>"$work/$label.stderr"; then
		return 0
	fi
	printf '%s\n' "--- $label stdout ---" >&2
	cat "$work/$label.stdout" >&2 || true
	printf '%s\n' "--- $label stderr ---" >&2
	cat "$work/$label.stderr" >&2 || true
	exit 1
}

check_redaction() {
	local label=$1 report=$2

	# Raw secret material must never appear in the report.
	assert_absent "$label" "$report" "list_secret_q7"
	assert_absent "$label" "$report" "plain_list_q7"
	assert_absent "$label" "$report" "brace_secret_q7"
	assert_absent "$label" "$report" "brace_escaped_q7"
	assert_absent "$label" "$report" "brace_tail_q7"
	assert_absent "$label" "$report" "harmless_dict_q7"
	assert_absent "$label" "$report" "auth_leak_q7"
	assert_absent "$label" "$report" "case_leak_q7"
	assert_absent "$label" "$report" "auth_tail_q7"
	assert_absent "$label" "$report" "pw_leak_q7"
	assert_absent "$label" "$report" "pw_tail_q7"
	assert_absent "$label" "$report" "url_user_q7"
	assert_absent "$label" "$report" "url_pass_q7"
	assert_absent "$label" "$report" "query_token_q7"

	# The redacted markers and non-secret fragments must remain.
	assert_present "$label" "$report" "LIST_TOKEN=<redacted>"
	assert_present "$label" "$report" "LIST_PLAIN=<redacted>"
	assert_present "$label" "$report" '"BRACE_SECRET": "<redacted>"'
	assert_present "$label" "$report" '"BRACE_ESCAPED": "<redacted>"'
	assert_present "$label" "$report" '"BRACE_HARMLESS": "<redacted>"'
	assert_present "$label" "$report" '"authorization": "<redacted>"'
	assert_present "$label" "$report" '"Authorization": "<redacted>"'
	assert_present "$label" "$report" '"password": "<redacted>"'
	assert_present "$label" "$report" "https://<redacted>@example.com/api"
	assert_present "$label" "$report" "token=<redacted>"
	assert_present "$label" "$report" "keep=yes"
}

# 1. Python JSONC path: real python3 in PATH parses comments and trailing
#    commas, then redacts.
py_home="$work/python-home"
py_cfg="$work/python-config"
py_report="$work/python-report/report.txt"
write_config "$py_cfg/viewport/config.json"
run_collect python "$py_cfg" "$py_report" "$py_home" "$PATH"
assert_mode_600 python "$py_report"
if grep -Fq -- "not parseable JSON/JSONC" "$py_report"; then
	fail "python: JSONC config fell back to awk instead of parsing"
else
	pass "python: JSONC config parsed without falling back"
fi
check_redaction python "$py_report"

# 2. Forced awk fallback: a python3 shim that always fails forces the
#    line-wise redactor. Pre-create the report 0644 to verify replacement.
awk_home="$work/awk-home"
awk_cfg="$work/awk-config"
awk_report="$work/awk-report/report.txt"
write_config "$awk_cfg/viewport/config.json"
mkdir -p "$work/awk-bin" "$work/awk-report"
cat > "$work/awk-bin/python3" <<'SH'
#!/bin/sh
exit 1
SH
chmod +x "$work/awk-bin/python3"
printf 'stale report content\n' > "$awk_report"
chmod 644 "$awk_report"
run_collect awk "$awk_cfg" "$awk_report" "$awk_home" "$work/awk-bin:$PATH"
assert_mode_600 awk "$awk_report"
assert_present awk "$awk_report" "values redacted line-wise"
assert_absent awk "$awk_report" "stale report content"
check_redaction awk "$awk_report"

# 3. No temporary files may be left next to either report.
leftovers=$(find "$work/python-report" "$work/awk-report" -maxdepth 1 \
	-name '.viewport-report.*' -print)
if [ -n "$leftovers" ]; then
	fail "temporary report files left behind: $leftovers"
else
	pass "no temporary report files left behind"
fi

# 4. A symlink VIEWPORT_REPORT target must be refused without touching the
#    symlink target or creating any report.
symdir="$work/symlink"
mkdir -p "$symdir"
target="$symdir/target.txt"
link="$symdir/report.txt"
printf 'ORIGINAL_TARGET_CONTENT\n' > "$target"
ln -s "$target" "$link"
if env -u ARTERY_LOGDIR -u VIEWPORT_LOGDIR \
	HOME="$symdir/home" \
	XDG_CONFIG_HOME="$symdir/config" \
	VIEWPORT_REPORT="$link" \
	bash "$script" >"$symdir/stdout" 2>"$symdir/stderr"; then
	fail "symlink VIEWPORT_REPORT target was not refused"
else
	pass "symlink VIEWPORT_REPORT target is refused"
fi
if [ "$(cat "$target")" = "ORIGINAL_TARGET_CONTENT" ]; then
	pass "symlink target content is untouched"
else
	fail "symlink target content was modified"
fi
if [ -L "$link" ]; then
	pass "symlink VIEWPORT_REPORT remains a symlink"
else
	fail "symlink VIEWPORT_REPORT was replaced"
fi
symlink_tmp=$(find "$symdir" -maxdepth 1 -name '.viewport-report.*' -print)
if [ -n "$symlink_tmp" ]; then
	fail "symlink refusal left temporary files: $symlink_tmp"
else
	pass "symlink refusal left no temporary files"
fi

if [ "$failures" -ne 0 ]; then
	printf 'FAIL: %d check(s) failed\n' "$failures" >&2
	exit 1
fi
echo "PASS: collect-report redaction, symlink refusal, and 0600 report mode"
