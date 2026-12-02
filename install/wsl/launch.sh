#!/bin/bash
set -u
# Only the explicit harness entry can enable inherited fixture overrides.
if [ "${1-}" = --test ] && [ "${CAMPAIGN_BOARD_TEST-}" = 1 ]; then
    shift
else
    for cb_hook in ${!CAMPAIGN_BOARD_@}; do
        case "$cb_hook" in CAMPAIGN_BOARD_POWERSHELL_PATH) ;; *) unset "$cb_hook" ;; esac
    done
fi
# Every failure stays visible. Signals from closing the console never prompt.
cb_server='' cb_owned_server='' cb_owned_started='' cb_closing=no
cb_launch_exit() {
    local cb_rc=$?
    if declare -F cb_cleanup >/dev/null; then cb_cleanup; fi
    exec 3>&- 4>&- 5>&- 6>&-
    if [ "$cb_rc" -ne 0 ] && [ "$cb_closing" != yes ]; then read -r -t 600 || :; fi
}
trap cb_launch_exit EXIT
trap 'cb_closing=yes; exit 20' HUP INT TERM
# Refuse root before loading any account-controlled code or environment.
if [ "$(/usr/bin/id -u)" = 0 ]; then
    cb_board_root=$(CDPATH= cd -- "$(/usr/bin/dirname "${BASH_SOURCE[0]}")/../.." && pwd -P) || exit 20
    /usr/bin/python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["RUN_AS_ROOT"])' "$cb_board_root/install/messages-he.json" 2>/dev/null
    printf '@@board step=first-start status=fail code=RUN_AS_ROOT\n'
    exit 20
fi
unset BASH_ENV ENV CB_NOTE_STEP CB_NOTE_ATTEMPT
cb_board_root=$(CDPATH= cd -- "$(/usr/bin/dirname "${BASH_SOURCE[0]}")/../.." && pwd -P) || exit 20
source "$cb_board_root/install/lib/protocol.sh" || exit 20
source "$cb_board_root/install/lib/install-state.sh" || exit 20
[ "${CAMPAIGN_BOARD_TEST-}" = 1 ] || unset CAMPAIGN_BOARD_STATE_DIR
cb_state=$(cb_home) || exit 20
# Read-only, bounded by the Windows native caller. No visible window yet.
if [ "${1-}" = --check-ready ]; then
    trap - EXIT
    /usr/bin/perl -MJSON::PP -e '
        my ($file,$root,$release)=@ARGV;
        eval {
            die if -l $file; open my $in,"<",$file or die;
            local $/; my $s=decode_json(<$in>);
            die unless $s->{boardRoot} eq $root && $s->{releaseCommit} eq $release;
            die unless grep { $_->{step} eq "doctor" } @{$s->{completedSteps}};
        }; exit($@ ? 10 : 0);
    ' "$cb_state/install-state.json" "$cb_board_root" "$(cb_install_release)"
    exit $?
fi
source "$cb_board_root/install/lib/mac-steps.sh" || exit 20
source "$cb_board_root/install/lib/server.sh" || exit 20
cb_account_home=$(cb_tools_account_home) || { cb_message launcher.failed; exit 20; }
cb_state=$(cb_home) || exit 20
cb_maintenance_lock shared no; cb_gate_rc=$?
# In supported Windows flows only the updater holds the exclusive maintenance
# gate (install/wsl/update.py advance, and finish-done from doctor). A future
# Windows uninstall that takes it must branch here, not reuse the update line.
case "$cb_gate_rc" in
    0) ;; 30) cb_message launcher.win.update_in_progress; exit 10 ;;
    *) cb_message launcher.failed; exit 20 ;;
esac
# A journal remains until the new release's doctor confirms this exact HEAD.
# Use only the new launcher's adjacent verifier; no Git invocation or writes.
if ! /usr/bin/python3 -I -S - "$cb_board_root/install/wsl/update.py" "$cb_state" "$cb_board_root" <<'PY_GATE'
import pathlib, runpy, sys
try:
    updater = runpy.run_path(sys.argv[1])
    state = pathlib.Path(sys.argv[2])
    allowed = updater['journal_gate'](state.parent, pathlib.Path(sys.argv[3]), state)
except Exception:
    allowed = False
sys.exit(0 if allowed else 10)
PY_GATE
then
    cb_message UPDATE_STARTUP_BLOCKED
    exit 10
fi
# A launcher only loads existing installation state; it never creates it.
[ -f "$cb_state/env" ] && [ ! -L "$cb_state/env" ] || { cb_message launcher.failed; exit 20; }
cb_tools="$cb_state/tools"
cb_tools_node_path || { cb_message launcher.failed; exit 20; }
[ -x "$cb_node_dir/bin/node" ] || { cb_message launcher.failed; exit 20; }
# Resolve through the application before the saved environment restricts PATH.
# NODE_OPTIONS/NODE_PATH must not inject code into this early Node invocation.
cb_powershell=$(NODE_OPTIONS='' NODE_PATH='' cb_mac_foreground_bound 10 "$cb_node_dir/bin/node" --input-type=module -e '
    const root = process.argv[1];
    const { pathToFileURL } = await import("node:url");
    const { importTypeScriptModule } = await import(pathToFileURL(root + "/scripts/doctor.mjs"));
    const { resolveWindowsPowerShell } = await importTypeScriptModule(root, "orchestrator/secretStore");
    const command = resolveWindowsPowerShell();
    if (command) process.stdout.write(command);
' "$cb_board_root") || cb_powershell=''
cb_tools_linux_env || { cb_message launcher.failed; exit 20; }
unset CAMPAIGN_BOARD_POWERSHELL_PATH
if [ -n "$cb_powershell" ]; then export CAMPAIGN_BOARD_POWERSHELL_PATH="$cb_powershell"; fi
cb_claude=${CAMPAIGN_COUNCIL_CLAUDE_BIN-}
if ! { cb_tools_path "$cb_claude" && cb_tools_linux_claude "$cb_claude" "$cb_account_home"; } >/dev/null 2>&1; then
    cb_message launcher.failed
    exit 20
fi
export PATH="$cb_node_dir/bin:${cb_claude%/*}:/usr/bin:/bin"
cb_helper="$cb_board_root/install/lib/finish.mjs"
cb_curl=$(cb_mac_tool CURL /usr/bin/curl) || { cb_message launcher.failed; exit 20; }
cb_http_seconds=120
if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [[ ${CAMPAIGN_BOARD_HTTP_SECONDS-} =~ ^[1-9][0-9]?$ ]]; then
    cb_http_seconds=$CAMPAIGN_BOARD_HTTP_SECONDS
fi
cb_launch_browser() {
    local cb_url=$1 cb_ok=no
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ -n "${CAMPAIGN_BOARD_BROWSER-}" ]; then
        if cb_tools_path "$CAMPAIGN_BOARD_BROWSER" && cb_mac_foreground_bound 10 "$CAMPAIGN_BOARD_BROWSER" "$cb_url" >/dev/null; then cb_ok=yes; fi
    elif cb_mac_foreground_bound 10 "$cb_node_dir/bin/node" "$cb_board_root/install/wsl/open-browser.mjs" "$cb_url" >/dev/null; then cb_ok=yes; fi
    if [ "$cb_ok" = yes ]; then cb_message launcher.win.opened; return 0
    else cb_message launcher.win.url "url=$cb_url"; return 1; fi
}
cb_launcher_lock() {
    cb_server_lock; local cb_lock_rc=$?
    case "$cb_lock_rc" in
        0) return 0 ;; 30) cb_message launcher.already_starting; exit 10 ;;
        *) cb_message launcher.failed; exit 20 ;;
    esac
}
cb_server_data safe-state "$cb_state" || { cb_message launcher.failed; exit 20; }
cb_launcher_lock
cb_server_read; cb_record_rc=$?
if [ "$cb_record_rc" -eq 0 ]; then
    cb_server_live; cb_record_rc=$?
    if [ "$cb_record_rc" -eq 0 ]; then
        cb_http=$("$cb_curl" -q --noproxy '*' --silent --output /dev/null --write-out '%{http_code}' --max-time 2 "http://127.0.0.1:$cb_server_port" 2>/dev/null) || cb_http=''
        if [ "$cb_http" != 200 ]; then cb_message launcher.already_starting; exit 10; fi
        cb_launch_browser "http://127.0.0.1:$cb_server_port"; cb_browser_rc=$?
        cb_message launcher.already_open
        [ "$cb_browser_rc" -eq 0 ] || exit 10
        exit 0
    fi
    [ "$cb_record_rc" -eq 1 ] && cb_server_forget || { cb_message launcher.failed; exit 20; }
elif [ "$cb_record_rc" -ne 1 ]; then cb_message launcher.failed; exit 20; fi
# A separate startup lock covers doctor without blocking stop's server lock.
/usr/bin/perl -MFcntl=:DEFAULT -e '
    umask 0077; sysopen(my $f,$ARGV[0],O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW,0600) or exit 2;
    my @s=stat $f; exit 2 unless -f _ && $s[4]==$< && $s[3]==1;
' "$cb_state/starting.lock" || { cb_message launcher.failed; exit 20; }
{ exec 3>>"$cb_state/starting.lock"; } 2>/dev/null || { cb_message launcher.failed; exit 20; }
/usr/bin/perl -e '
    open(my $f,">&=",3) or exit 2; my @fd=stat $f; my @s=lstat $ARGV[0];
    exit 2 unless @s && !-l _ && -f _ && $s[4]==$< && $s[3]==1 && $fd[0]==$s[0] && $fd[1]==$s[1];
' "$cb_state/starting.lock" || { cb_message launcher.failed; exit 20; }
cb__flock_fd 3 0; cb_start_rc=$?
case "$cb_start_rc" in
    0) ;; 30) cb_message launcher.already_starting; exit 10 ;;
    *) cb_message launcher.failed; exit 20 ;;
esac
exec 6>&-
cb_server_lock_held=no

CDPATH= cd -- "$cb_board_root" || exit 20
PORT=$(cb_mac_foreground_bound 10 "$cb_node_dir/bin/node" "$cb_helper" port) || { cb_message launcher.ports; exit 20; }
PREVIEW_PORT=$("$cb_node_dir/bin/node" "$cb_helper" preview "$cb_board_root/.env.local" 2>/dev/null) || { cb_message launcher.failed; exit 20; }
[[ $PORT =~ ^431[0-9]$ ]] && [[ $PREVIEW_PORT =~ ^[0-9]{4,5}$ ]] || { cb_message launcher.failed; exit 20; }
export PORT PREVIEW_PORT
# Consume no doctor prose; keep the failure visible in this console.
if ! cb_mac_foreground_bound 90 "$cb_node_dir/bin/node" "$cb_board_root/scripts/doctor.mjs" --json >/dev/null; then
    cb_message launcher.doctor
    exit 20
fi
cb_launcher_lock
cb_cleanup() {
    if [ -n "$cb_server" ] && [ -n "$cb_owned_started" ] && [ "$(cb_proc_started "$cb_server" 2>/dev/null)" = "$cb_owned_started" ]; then
        /bin/kill -TERM "$cb_server" 2>/dev/null || :
        wait "$cb_server" 2>/dev/null || :
    fi
    if [ "$cb_server_lock_held" != yes ]; then cb_server_lock || return; fi
    if [ -n "$cb_owned_server" ] && cb_server_read &&
        [ "$cb_server_pid" = "$cb_owned_server" ] && [ "$cb_server_started" = "$cb_owned_started" ] &&
        [ "$cb_server_root" = "$cb_board_root" ]; then
        cb_server_forget || :
    fi
}
NEXT_TELEMETRY_DISABLED=1 "$cb_board_root/node_modules/.bin/next" dev -H 127.0.0.1 --port "$PORT" 3>&- 4>&- 5>&- 6>&- & cb_server=$!
cb_owned_server=$cb_server
cb_owned_started=$(cb_proc_started "$cb_server") || exit 20
cb_server_data server-write "$cb_state/server.json" "$cb_server" "$cb_owned_started" "$PORT" "$cb_board_root" || exit 20
exec 3>&-
exec 6>&-
cb_server_lock_held=no
exec 4>&- 5>&-
cb_deadline=$((SECONDS + cb_http_seconds))
cb_ready=no
while [ "$SECONDS" -lt "$cb_deadline" ]; do
    kill -0 "$cb_server" 2>/dev/null || break
    cb_remaining=$((cb_deadline - SECONDS))
    [ "$cb_remaining" -le 2 ] || cb_remaining=2
    cb_http=$("$cb_curl" -q --noproxy '*' --silent --output /dev/null --write-out '%{http_code}' --max-time "$cb_remaining" "http://127.0.0.1:$PORT" 2>/dev/null) || cb_http=''
    if [ "$cb_http" = 200 ]; then cb_ready=yes; break; fi
    [ "$SECONDS" -ge "$cb_deadline" ] || /bin/sleep 1
done
if [ "$cb_ready" != yes ]; then cb_message launcher.timeout; exit 20; fi
cb_launch_browser "http://127.0.0.1:$PORT"
cb_message launcher.win.keep_open
wait "$cb_server"; cb_exit=$?
cb_server=''
if [ "$cb_exit" -ne 0 ]; then cb_message launcher.failed; exit 20; fi
exit 0
