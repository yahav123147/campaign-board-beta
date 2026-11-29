#!/bin/bash
set -u
source "$(/usr/bin/dirname "${BASH_SOURCE[0]}")/../lib/tools.sh"

cb_deps_main() {
    local cb_marker cb_expected cb_digest cb_account_home cb_name
    local cb_env=()
    cb_tools_node_ready || return 2
    [ -x "$cb_node_dir/bin/npm" ] || { cb_code=NODE_MISSING; return 2; }
    CDPATH= cd -- "$cb_board_root" || return 2
    cb_marker="$cb_board_root/node_modules/.campaign-board-lock.sha256"
    cb_digest=$(cb_tools_sha "$cb_board_root/package-lock.json") || return 2
    cb_expected="$cb_digest $cb_node_version"
    if [ -f "$cb_marker" ] && [ "$(/bin/cat "$cb_marker")" = "$cb_expected" ] &&
        [ -f "$cb_board_root/node_modules/.package-lock.json" ] &&
        [ -x "$cb_board_root/node_modules/.bin/playwright" ] &&
        [ -x "$cb_board_root/node_modules/.bin/next" ]; then
        cb_status=skip; cb_code=DEPS_PRESENT; return 0
    fi
    /bin/rm -f "$cb_marker" || return 2
    cb_account_home=$(cb_tools_account_home) || return 2
    cb_env=("PATH=$PATH" "HOME=$cb_account_home" "NPM_CONFIG_UPDATE_NOTIFIER=false")
    for cb_name in TMPDIR CURL_CA_BUNDLE SSL_CERT_FILE NODE_EXTRA_CA_CERTS npm_config_cafile REQUESTS_CA_BUNDLE; do
        [ -z "${!cb_name-}" ] || cb_env[${#cb_env[@]}]="$cb_name=${!cb_name}"
    done
    /usr/bin/env -i ${cb_env[@]+"${cb_env[@]}"} "$cb_node_dir/bin/npm" ci --ignore-scripts --no-audit --no-fund --userconfig=/dev/null --strict-ssl=true || return 2
    cb_tools_marker "$cb_marker" "$cb_expected" || return 2
    cb_status=ok; cb_code=DEPS_OK
}
cb_tools_run deps cb_deps_main DEPS_FAILED
exit $?
