#!/bin/bash
set -u
source "$(/usr/bin/dirname "${BASH_SOURCE[0]}")/../lib/mac-steps.sh"

cb_claude_current() {
    local cb_candidate cb_version cb_min cb_path cb_curl cb_first cb_link cb_target cb_re='^[0-9]+\.[0-9]+\.[0-9]+$'
    if [ "$cb_tools_system" = Linux ]; then
        /usr/bin/python3 -I "$cb_board_root/install/lib/linux-claude.py" repair "$cb_account_home" || return 2
    fi
    cb_min=$(cb_tools_json claude.minVersion "$cb_board_root/install/rules.json") || return 2
    [[ $cb_min =~ $cb_re ]] || return 2
    cb_path=$(command -v claude) || cb_path=''
    for cb_candidate in "${CAMPAIGN_COUNCIL_CLAUDE_BIN-}" "$cb_path" "$cb_account_home/.local/bin/claude"; do
        case "$cb_candidate" in /*) ;; *) continue ;; esac
        [ -x "$cb_candidate" ] || continue
        if [ "$cb_tools_system" = Linux ]; then
            cb_candidate=$(/usr/bin/python3 -I "$cb_board_root/install/lib/linux-claude.py" path "$cb_candidate" "$cb_account_home") || continue
            cb_version=$(cb_tools_linux_claude_version "$cb_candidate" "$cb_account_home") || continue
        else
            # Only the test curl serving a fake script can bypass native code signing.
            cb_tools_curl || continue
            cb_first=$(/usr/bin/head -c 2 "$cb_candidate") || continue
            if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "$cb_curl" != /usr/bin/curl ] && [ "$cb_first" = '#!' ]; then
                :
            else
                /usr/bin/codesign --verify --strict -R='anchor apple generic and certificate leaf[subject.OU] = "Q6L2SF6YDW"' "$cb_candidate" || continue
            fi
            cb_version=$("$cb_candidate" --version) || continue
        fi
        printf '%s\n' "$cb_version"
        cb_version=${cb_version%% *}
        [[ $cb_version =~ $cb_re ]] || continue
        if /usr/bin/awk -v version="$cb_version" -v minimum="$cb_min" 'BEGIN {
            split(version, v, "."); split(minimum, m, ".");
            for (i=1; i<=3; i++) { if (v[i]+0 > m[i]+0) exit 0; if (v[i]+0 < m[i]+0) exit 1; }
            exit 0;
        }'; then
            cb_claude=$cb_candidate
            if [ "$cb_tools_system" = Linux ]; then
                # Keep the official link so native self-updates remain visible.
                cb_link="$cb_account_home/.local/bin/claude"
                if [ -L "$cb_link" ] &&
                    cb_target=$(/usr/bin/python3 -I "$cb_board_root/install/lib/linux-claude.py" path "$cb_link" "$cb_account_home") &&
                    [ "$cb_target" = "$cb_candidate" ] &&
                    cb_tools_linux_claude "$cb_link" "$cb_account_home"; then
                    cb_claude=$cb_link
                fi
            fi
            cb_mac_env_block claude "export CAMPAIGN_COUNCIL_CLAUDE_BIN=$(cb_mac_quote "$cb_claude")" || return 2
            printf 'Board Claude executable: %s\n' "$cb_claude"
            return 0
        fi
    done
    return 1
}

cb_claude_main() {
    local cb_account_home cb_url cb_installer cb_rc cb_claude cb_limit cb_size cb_first cb_digest cb_curl
    [ "${EUID}" -ne 0 ] || return 2
    cb_account_home=$(cb_tools_account_home) || return 2
    cb_claude_current && { cb_status=skip; cb_code=CLAUDE_PRESENT; return 0; }
    cb_url=$(cb_tools_lock claude.installerUrl) || return 2
    cb_installer="$cb_tools/.downloads/claude-install.sh"
    # Hash exception: the official installer changes in place. Still enforce
    # the endpoint allowlist and TLS, save privately, then invoke a fixed shell.
    cb_limit=$(cb_tools_lock claude.maxBytes) || return 2
    cb_tools_fetch "$cb_url" '' "$cb_installer" "$cb_limit" || return 2
    cb_size=$(/usr/bin/wc -c < "$cb_installer") || return 2
    cb_first=$(/usr/bin/head -n 1 "$cb_installer") || return 2
    if [ "$cb_size" -ge "$cb_limit" ] || ! [[ $cb_first =~ ^\#!(/bin/bash|/usr/bin/env\ bash|/bin/sh)([[:space:]]|$) ]]; then
        /bin/rm -f "$cb_installer"; return 2
    fi
    cb_digest=$(cb_tools_sha "$cb_installer") || return 2
    printf 'Claude installer sha256: %s\n' "$cb_digest"
    HOME="$cb_account_home" /bin/bash "$cb_installer"; cb_rc=$?
    /bin/rm -f "$cb_installer"
    [ "$cb_rc" -eq 0 ] && cb_claude_current || return 2
    cb_status=ok; cb_code=CLAUDE_INSTALLED
}
cb_tools_run claude-install cb_claude_main CLAUDE_INSTALL_FAILED
exit $?
