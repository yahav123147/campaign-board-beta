#!/bin/bash
set -u

cb_board_root=$(CDPATH= cd -- "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")" && pwd -P) || exit 20
source "$cb_board_root/install/lib/protocol.sh" || exit 20
source "$cb_board_root/install/lib/install-state.sh" || exit 20

cb_usage() {
    printf '%s\n' 'Usage: board.sh {start|wait|status} <step> | claude-find | claude-login | claude-status | doctor | launcher | first-start | help' \
        'Steps: selftest platform clt node python claude-install deps browser configure'
}

cb_status() {
    local cb_s_attempt cb_s_status cb_s_exit cb_s_start cb_s_end cb_s_last cb_current cb_check
    cb_current=$(cb_get_current "$1") || { cb_line "$1" fail WORKER_LOST; return 20; }
    cb__load_status "$1" || { cb_line "$1" fail WORKER_LOST "$cb_current"; return 20; }
    cb_check=$(cb_get_current "$1") || return 2
    if [ "$cb_s_attempt" != "$cb_current" ] || [ "$cb_check" != "$cb_current" ]; then
        cb__running_line "$1" "$cb_check"; return 0
    fi
    cb_print_notes "$1" "$cb_current" || return 2
    if [ "$cb_s_status" = running ]; then cb__running_line "$1" "$cb_current"; return 0; fi
    [ -n "$cb_s_last" ] || { cb_line "$1" fail STEP_NO_RESULT "$cb_current"; return 20; }
    printf '%s\n' "$cb_s_last"
    case "$cb_s_status" in ok) return 0 ;; need-user) return 10 ;; *) return 20 ;; esac
}

cb_command=${1-}
cb_step=${2-board}
if [ "$(/usr/bin/id -u)" = 0 ]; then
    case "$cb_command" in claude-find|claude-login|claude-status|doctor|launcher|first-start) cb_step=$cb_command ;; esac
    cb_valid_step "$cb_step" || cb_step=board
    /usr/bin/plutil -extract 'install\.mac\.RUN_AS_ROOT' raw -o - "$cb_board_root/install/messages-he.json" 2>/dev/null
    cb_line "$cb_step" fail RUN_AS_ROOT
    exit 20
fi
case "$cb_command" in
    help)
        [ "$#" -eq 1 ] || { cb_usage >&2; exit 2; }
        cb_usage
        printf '%s\n' 'start: launch a worker; wait: poll for up to 110 seconds.' \
            'status: read the current result without waiting. selftest is for tests and CI only.'
        exit 0 ;;
    start|wait|status)
        [ "$#" -eq 2 ] || { cb_usage >&2; exit 2; }
        case "$cb_step" in selftest|platform|clt|node|python|claude-install|deps|browser|configure) ;; *) cb_usage >&2; exit 2 ;; esac ;;
    claude-find|claude-login|claude-status|doctor|launcher|first-start)
        [ "$#" -eq 1 ] || { cb_usage >&2; exit 2; }
        cb_step=$cb_command ;;
    *) cb_usage >&2; exit 2 ;;
esac

# Load the Mac read-only orphan diagnostic for wait and status as well.
if [ "$(/usr/bin/uname -s)" = Darwin ]; then
    source "$cb_board_root/install/mac/launch.sh" || { cb_line "$cb_step" fail WORKER_START; exit 20; }
fi
case "$cb_command" in
    start)
        case "$(/usr/bin/uname -s)" in
            Darwin)
                cb_mac_start "$cb_step" ;;
            *) cb_line "$cb_step" fail PLATFORM_UNSUPPORTED; exit 20 ;;
        esac ;;
    claude-find|claude-login|claude-status)
        source "$cb_board_root/install/mac/claude.sh" || exit 20
        cb_output=$(cb_claude_foreground "$cb_command"); cb_result=$?
        if [ "$cb_result" -eq 0 ]; then cb_install_record "$cb_step" || cb_result=2; fi
        [ "$cb_result" -eq 2 ] || printf '%s\n' "$cb_output"
        (exit "$cb_result") ;;
    doctor|launcher|first-start)
        source "$cb_board_root/install/mac/finish.sh" || exit 20
        cb_output=$(cb_finish_foreground "$cb_command"); cb_result=$?
        if [ "$cb_result" -eq 0 ]; then cb_install_record "$cb_step" || cb_result=2; fi
        [ "$cb_result" -eq 2 ] || printf '%s\n' "$cb_output"
        (exit "$cb_result") ;;
    wait|status)
        if [ "$cb_command" = wait ]; then cb_output=$(cb_wait "$cb_step"); else cb_output=$(cb_status "$cb_step"); fi
        cb_result=$?
        if [ "$cb_result" -eq 0 ]; then cb_install_record_stored "$cb_step" || cb_result=2; fi
        [ "$cb_result" -eq 2 ] || printf '%s\n' "$cb_output"
        (exit "$cb_result") ;;
esac
cb_result=$?
case "$cb_result" in
    0|10|20|30) exit "$cb_result" ;;
    *)
        /usr/bin/plutil -extract 'install\.mac\.PROTOCOL_ERROR' raw -o - "$cb_board_root/install/messages-he.json" 2>/dev/null
        cb_line "$cb_step" fail PROTOCOL_ERROR; exit 20 ;;
esac
