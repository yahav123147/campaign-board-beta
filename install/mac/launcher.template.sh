# Values above are generated using Bash printf %q. This body is fixed.
set -u
cb_caller_path=$PATH
source "$cb_state/env" || exit 20
source "$cb_board_root/install/lib/protocol.sh" || exit 20
# mac-steps/tools also sets cb_board_root to the installed repository.
source "$cb_board_root/install/mac/claude.sh" || exit 20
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
cb_server='' cb_awake=''
cb_cleanup() {
    [ -z "$cb_server" ] || kill "$cb_server" 2>/dev/null || :
    [ -z "$cb_awake" ] || kill "$cb_awake" 2>/dev/null || :
    [ -z "$cb_server" ] || wait "$cb_server" 2>/dev/null || :
    [ -z "$cb_awake" ] || wait "$cb_awake" 2>/dev/null || :
}
trap cb_cleanup EXIT
trap 'exit 20' HUP INT TERM
node_modules/.bin/next dev -H 127.0.0.1 --port "$PORT" & cb_server=$!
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
