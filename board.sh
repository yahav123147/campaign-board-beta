#!/bin/bash
set -u

cb_board_root=$(CDPATH= cd -- "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")" && pwd -P) || exit 20
source "$cb_board_root/install/lib/protocol.sh" || exit 20

cb_usage() { printf 'Usage: board.sh {start|wait|status} selftest | help\n'; }

cb_status() {
    local cb_s_attempt cb_s_status cb_s_exit cb_s_start cb_s_end cb_s_last cb_current cb_check
    cb_current=$(cb_get_current "$1") || { cb_line "$1" fail WORKER_LOST; return 20; }
    cb__load_status "$1" || { cb_line "$1" fail WORKER_LOST "$cb_current"; return 20; }
    cb_check=$(cb_get_current "$1") || return 2
    if [ "$cb_s_attempt" != "$cb_current" ] || [ "$cb_check" != "$cb_current" ]; then
        cb__running_line "$1" "$cb_check"; return 0
    fi
    if [ "$cb_s_status" = running ]; then cb__running_line "$1" "$cb_current"; return 0; fi
    [ -n "$cb_s_last" ] || { cb_line "$1" fail STEP_NO_RESULT "$cb_current"; return 20; }
    printf '%s\n' "$cb_s_last"
    case "$cb_s_status" in ok) return 0 ;; need-user) return 10 ;; *) return 20 ;; esac
}

cb_command=${1-}
cb_step=${2-board}
if [ "$(/usr/bin/id -u)" = 0 ]; then
    cb_valid_step "$cb_step" || cb_step=board
    cb_line "$cb_step" fail RUN_AS_ROOT
    exit 20
fi
case "$cb_command" in
    help)
        [ "$#" -eq 1 ] || { cb_usage >&2; exit 2; }
        cb_usage
        printf '%s\n' 'start: launch a selftest worker; wait: poll for up to 110 seconds.' \
            'status: read the current result without waiting. selftest is for tests and CI only.'
        exit 0 ;;
    start|wait|status)
        [ "$#" -eq 2 ] || { cb_usage >&2; exit 2; }
        case "$cb_step" in selftest) ;; *) cb_usage >&2; exit 2 ;; esac ;;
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
    wait) cb_wait "$cb_step" ;;
    status) cb_status "$cb_step" ;;
esac
cb_result=$?
case "$cb_result" in
    0|10|20|30) exit "$cb_result" ;;
    *) cb_line "$cb_step" fail PROTOCOL_ERROR; exit 20 ;;
esac
