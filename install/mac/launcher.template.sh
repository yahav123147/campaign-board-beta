# Values above are generated using Bash printf %q. This body is fixed.
set -u
cb_caller_path=$PATH
source "$cb_state/env" || exit 20
source "$cb_board_root/install/lib/protocol.sh" || exit 20
# mac-steps/tools also sets cb_board_root to the installed repository.
source "$cb_board_root/install/mac/claude.sh" || exit 20
source "$cb_board_root/install/lib/server.sh" || exit 20
cb_account_home=$(cb_tools_account_home) || exit 20
cb_maintenance_lock shared; cb_gate_rc=$?
case "$cb_gate_rc" in
    0) ;; 30) cb_message ops.uninstall_in_progress; exit 10 ;;
    *) cb_message launcher.failed; exit 20 ;;
esac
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
        if [ "$cb_http" != 200 ]; then cb_message launcher.already_starting; exit 0; fi
        cb_mac_foreground_bound 10 "$cb_open" "http://127.0.0.1:$cb_server_port" >/dev/null || exit 20
        cb_message launcher.already_open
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
    0) ;; 30) cb_message launcher.already_starting; exit 0 ;;
    *) cb_message launcher.failed; exit 20 ;;
esac
exec 6>&-
cb_server_lock_held=no
cb_claude_valid_path "${CAMPAIGN_COUNCIL_CLAUDE_BIN-}" || { cb_message launcher.failed; exit 20; }
export PATH="$cb_node_dir/bin:${CAMPAIGN_COUNCIL_CLAUDE_BIN%/*}:$cb_caller_path"
CDPATH= cd -- "$cb_board_root" || exit 20
PORT=$(cb_mac_foreground_bound 10 "$cb_node_dir/bin/node" "$cb_helper" port) || { cb_message launcher.ports; exit 20; }
PREVIEW_PORT=$("$cb_node_dir/bin/node" "$cb_helper" preview "$cb_board_root/.env.local" 2>/dev/null) || { cb_message launcher.failed; exit 20; }
[[ $PORT =~ ^431[0-9]$ ]] && [[ $PREVIEW_PORT =~ ^[0-9]{4,5}$ ]] || { cb_message launcher.failed; exit 20; }
export PORT PREVIEW_PORT
# Preserve the Terminal environment, but consume no doctor prose.
if ! cb_mac_foreground_bound 90 "$cb_node_dir/bin/node" "$cb_board_root/scripts/doctor.mjs" --json >/dev/null; then
    cb_message launcher.doctor
    exit 20
fi
cb_launcher_lock
cb_server='' cb_awake='' cb_owned_server=''
cb_cleanup() {
    if [ -n "$cb_server" ] && [ -n "${cb_owned_started-}" ] && [ "$(cb_proc_started "$cb_server" 2>/dev/null)" = "${cb_owned_started-}" ]; then
        /bin/kill -TERM "$cb_server" 2>/dev/null || :
    fi
    [ -z "$cb_awake" ] || kill "$cb_awake" 2>/dev/null || :
    [ -z "$cb_server" ] || wait "$cb_server" 2>/dev/null || :
    [ -z "$cb_awake" ] || wait "$cb_awake" 2>/dev/null || :
    if [ "$cb_server_lock_held" != yes ]; then cb_server_lock || return; fi
    if [ -n "$cb_owned_server" ] && cb_server_read && [ "$cb_server_pid" = "$cb_owned_server" ]; then
        cb_server_forget || :
    fi
}
trap cb_cleanup EXIT
trap 'exit 20' HUP INT TERM
NEXT_TELEMETRY_DISABLED=1 "$cb_board_root/node_modules/.bin/next" dev -H 127.0.0.1 --port "$PORT" 3>&- 4>&- 5>&- 6>&- & cb_server=$!
cb_owned_server=$cb_server
cb_owned_started=$(cb_proc_started "$cb_server") || exit 20
cb_server_data server-write "$cb_state/server.json" "$cb_server" "$cb_owned_started" "$PORT" "$cb_board_root" || exit 20
exec 3>&-
exec 6>&-
cb_server_lock_held=no
exec 4>&- 5>&-
"$cb_caffeinate" -i -w "$cb_server" & cb_awake=$!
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
cb_mac_foreground_bound 10 "$cb_open" "http://127.0.0.1:$PORT" >/dev/null || { cb_message launcher.failed; exit 20; }
cb_message launcher.keep_open
wait "$cb_server"; cb_exit=$?
cb_server=''
exit "$cb_exit"
