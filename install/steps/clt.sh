#!/bin/bash
set -u
source "$(/usr/bin/dirname "${BASH_SOURCE[0]}")/../lib/mac-steps.sh"
cb_clt_main() {
    local cb_xcode cb_git cb_pgrep cb_path cb_marker
    cb_mac_init || return 2
    cb_xcode=$(cb_mac_tool XCODE_SELECT /usr/bin/xcode-select) && cb_git=$(cb_mac_tool GIT /usr/bin/git) &&
        cb_pgrep=$(cb_mac_tool PGREP /usr/bin/pgrep) || return 2
    cb_marker="$cb_state/clt-requested"
    if "$cb_pgrep" -f 'Install Command Line Developer Tools' >/dev/null 2>&1; then
        cb_mac_result clt need-user CLT_INSTALLING; return $?
    fi
    cb_path=$("$cb_xcode" -p 2>/dev/null) || cb_path=''
    if [ -d "$cb_path" ] && [ -f "$cb_path/usr/bin/git" ]; then
        if "$cb_git" --version >/dev/null 2>&1; then
            if [ -f "$cb_marker" ]; then
                /bin/rm -f "$cb_marker" || return 2
                cb_mac_result clt ok CLT_OK
            else cb_mac_result clt skip CLT_PRESENT; fi
            return $?
        fi
        case "$cb_path" in
            *.app/Contents/Developer) cb_mac_result clt need-user CLT_LICENSE; return $? ;;
        esac
    fi
    cb_tools_marker "$cb_marker" requested || return 2
    "$cb_xcode" --install >/dev/null 2>&1 || :
    cb_mac_result clt need-user CLT_DIALOG
}
if [ "$EUID" -eq 0 ]; then cb_mac_result clt fail RUN_AS_ROOT; exit 20; fi
cb_clt_main; cb_rc=$?
case "$cb_rc" in 0|10|20) exit "$cb_rc" ;; *) cb_mac_message PROTOCOL_ERROR 2>/dev/null || :; cb_line clt fail PROTOCOL_ERROR; exit 20 ;; esac
