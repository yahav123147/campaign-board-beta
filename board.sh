#!/bin/bash
set -u

# Root is refused before any library or state-controlled path can be loaded.
if [ "$(/usr/bin/id -u)" = 0 ]; then
    cb_step=${1-board}
    case "$cb_step" in start|wait|status|run) cb_step=${2-board} ;; esac
    [[ $cb_step =~ ^[a-z0-9][a-z0-9-]{0,39}$ ]] || cb_step=board
    cb_board_root=$(CDPATH= cd -- "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")" && pwd -P) || exit 20
    if [ -x /usr/bin/plutil ]; then
        /usr/bin/plutil -extract 'install\.mac\.RUN_AS_ROOT' raw -o - "$cb_board_root/install/messages-he.json" 2>/dev/null
    else
        /usr/bin/python3 -I -c 'import json, sys; sys.stdout.buffer.write((json.load(open(sys.argv[1], encoding="utf-8"))["install.mac.RUN_AS_ROOT"] + "\n").encode("utf-8"))' "$cb_board_root/install/messages-he.json" 2>/dev/null
    fi
    printf '@@board step=%s status=fail code=RUN_AS_ROOT\n' "$cb_step"
    exit 20
fi

unset CB_NOTE_STEP CB_NOTE_ATTEMPT
cb_board_root=$(CDPATH= cd -- "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")" && pwd -P) || exit 20
if ! { source "$cb_board_root/install/lib/protocol.sh" &&
    source "$cb_board_root/install/lib/install-state.sh" &&
    source "$cb_board_root/install/lib/tools.sh"; }; then
    cb_step=${1-board}
    case "$cb_step" in start|wait|status|run) cb_step=${2-board} ;; esac
    [[ $cb_step =~ ^[a-z0-9][a-z0-9-]{0,39}$ ]] || cb_step=board
    printf '@@board step=%s status=fail code=PROTOCOL_ERROR\n' "$cb_step"
    exit 20
fi

cb_usage() {
    if [ "$(cb_tools_uname -s)" = Linux ]; then
        printf '%s\n' 'Usage: board.sh run <step> | help' \
            'Steps: node python claude-install claude-status deps browser configure doctor'
        return
    fi
    printf '%s\n' 'Usage: board.sh {start|wait|status} <step> | claude-find | claude-login | claude-status | doctor | launcher | first-start | answers-ready [--replace] | stop [--force] | support-bundle [--reveal] | uninstall [--yes] | help' \
        'Steps: selftest platform clt node python claude-install deps browser configure update'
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
if [ "$(cb_tools_uname -s)" = Linux ]; then
    case "$cb_command" in run|help) ;; *) cb_usage >&2; exit 2 ;; esac
fi
case "$cb_command" in
    help)
        [ "$#" -eq 1 ] || { cb_usage >&2; exit 2; }
        cb_usage
        if [ "$(cb_tools_uname -s)" = Linux ]; then
            printf '%s\n' 'run: execute one step in the foreground; retry after STEP_BUSY.'
        else
            printf '%s\n' 'start: launch a worker; wait: poll for up to 110 seconds.' \
                'status: read the current result without waiting. selftest is for tests and CI only.'
        fi
        exit 0 ;;
    run)
        [ "$#" -eq 2 ] && [ "$(cb_tools_uname -s)" = Linux ] || { cb_usage >&2; exit 2; }
        case "$cb_step" in node|python|claude-install|claude-status|deps|browser|configure|doctor) ;; *) cb_usage >&2; exit 2 ;; esac ;;
    start|wait|status)
        [ "$#" -eq 2 ] || { cb_usage >&2; exit 2; }
        case "$cb_step" in selftest|platform|clt|node|python|claude-install|deps|browser|configure|update) ;; *) cb_usage >&2; exit 2 ;; esac ;;
    answers-ready)
        { [ "$#" -eq 1 ] || { [ "$#" -eq 2 ] && [ "$2" = --replace ]; }; } || { cb_usage >&2; exit 2; }
        cb_step=$cb_command ;;
    stop|support-bundle|uninstall) cb_step=$cb_command ;;
    claude-find|claude-login|claude-status|doctor|launcher|first-start)
        [ "$#" -eq 1 ] || { cb_usage >&2; exit 2; }
        cb_step=$cb_command ;;
    *) cb_usage >&2; exit 2 ;;
esac

# Hold the shared gate through every state write, including completion records.
case "$cb_command" in
    start|wait|status|launcher|doctor|first-start|claude-find|claude-login|claude-status|stop|support-bundle)
        if [ "$(/usr/bin/uname -s)" = Darwin ]; then
            if ! { source "$cb_board_root/install/lib/tools.sh" && source "$cb_board_root/install/lib/server.sh" &&
                cb_state=$(cb_home) && cb_account_home=$(cb_tools_account_home); }; then
                # A library or state-folder error still ends with one machine line.
                cb_message install.mac.PROTOCOL_ERROR
                cb_line "$cb_step" fail PROTOCOL_ERROR
                exit 20
            fi
            cb_maintenance_lock shared no; cb_gate_rc=$?
            if [ "$cb_gate_rc" -eq 30 ]; then
                cb_message ops.uninstall_in_progress
                cb_line "$cb_step" need-user UNINSTALL_IN_PROGRESS
                exit 10
            fi
            if [ "$cb_gate_rc" -ne 0 ]; then
                cb_message install.mac.PROTOCOL_ERROR
                cb_line "$cb_step" fail PROTOCOL_ERROR
                exit 20
            fi
        fi ;;
esac

# Load the Mac read-only orphan diagnostic for wait and status as well.
if [ "$(/usr/bin/uname -s)" = Darwin ]; then
    source "$cb_board_root/install/mac/launch.sh" || { cb_line "$cb_step" fail WORKER_START; exit 20; }
fi
case "$cb_command" in
    run)
        source "$cb_board_root/install/linux/run.sh" || { cb_line "$cb_step" fail PROTOCOL_ERROR; exit 20; }
        cb_linux_run "$cb_step" ;;
    answers-ready)
        cb_answers_state=$(cb_home) || cb_answers_state=''
        if cb_answers_code=$(/usr/bin/perl -MFcntl=:DEFAULT,:mode -e '
            umask 0077;
            my ($dir, $replace) = @ARGV;
            sysopen(my $fh, $dir, O_RDONLY|O_NOFOLLOW|O_NONBLOCK) or exit 1;
            my @st = stat($fh);
            exit 1 unless S_ISDIR($st[2]) && $st[4] == $<;
            chmod(0700, $fh) or exit 1;
            chdir($fh) or exit 1;
            my @answer = lstat "answers.json";
            if (@answer) {
                exit 1 unless S_ISREG($answer[2]) && $answer[4] == $< && $answer[3] == 1;
                if ($replace eq "--replace") { unlink("answers.json") or exit 1; }
                else { print "ANSWERS_RETAINED\n"; exit 0; }
            }
            print "ANSWERS_NONE\n";
        ' "$cb_answers_state" "${2-}" 2>/dev/null); then
            if [ "$cb_answers_code" = ANSWERS_NONE ] && [ "${2-}" != --replace ] && [ -f "$cb_board_root/.env.local" ]; then
                source "$cb_board_root/install/mac/finish.sh" || exit 20
                cb_mac_foreground_bound 90 cb_configure_ready >/dev/null 2>&1; cb_ready_rc=$?
                case "$cb_ready_rc" in
                    0) cb_answers_code=CONFIGURE_READY ;;
                    10)
                        cb_message configure.busy 2>/dev/null
                        cb_line answers-ready need-user CONFIGURE_BUSY
                        exit 10 ;;
                    137)
                        cb_message install.mac.PROTOCOL_ERROR 2>/dev/null
                        cb_line answers-ready fail PROTOCOL_ERROR
                        exit 20 ;;
                esac
            fi
            cb_line answers-ready ok "$cb_answers_code"
        else
            cb_message entry.answers_unsafe 2>/dev/null
            cb_line answers-ready need-user ANSWERS_UNSAFE
            exit 10
        fi ;;
    stop|support-bundle|uninstall)
        cb_protocol_error=$(cb_message install.mac.PROTOCOL_ERROR 2>/dev/null) || cb_protocol_error=''
        cb_output=$(
            source "$cb_board_root/install/mac/ops.sh" 2>/dev/null || exit 2
            shift
            cb_ops_foreground "$@"
        ); cb_result=$?
        [ "$cb_result" -eq 2 ] || printf '%s\n' "$cb_output"
        (exit "$cb_result") ;;
    start)
        case "$(/usr/bin/uname -s)" in
            Darwin)
                (
                    cb_mac_start "$cb_step"
                ) ;;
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
        if [ -n "${cb_protocol_error-}" ]; then printf '%s\n' "$cb_protocol_error"
        elif [ "$cb_tools_system" = Linux ]; then cb_message install.mac.PROTOCOL_ERROR 2>/dev/null
        else /usr/bin/plutil -extract 'install\.mac\.PROTOCOL_ERROR' raw -o - "$cb_board_root/install/messages-he.json" 2>/dev/null; fi
        cb_line "$cb_step" fail PROTOCOL_ERROR; exit 20 ;;
esac
