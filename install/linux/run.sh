# Linux has no background worker. The Windows worker waits for this command.
source "$cb_board_root/install/lib/mac-steps.sh" || return 2

cb_linux_body() {
    case "$1" in
        doctor)
            source "$cb_board_root/install/mac/finish.sh" || return 2
            cb_doctor ;;
        *) /usr/bin/bash --norc "$cb_board_root/install/steps/$1.sh" ;;
    esac
}

cb_linux_run() (
    [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] || unset CAMPAIGN_BOARD_STATE_DIR
    [ "$#" -eq 1 ] || return 2
    case "$1" in node|python|claude-install|claude-status|deps|browser|configure|doctor) ;; *) return 2 ;; esac
    umask 077
    # Never inherit a caller's worker notice context or reserved descriptors.
    unset CB_NOTE_STEP CB_NOTE_ATTEMPT
    unset BASH_ENV ENV XDG_CACHE_HOME XDG_DATA_HOME XDG_CONFIG_HOME XDG_STATE_HOME SSL_CERT_DIR
    exec 7>&- 8>&- 9>&-
    local cb_step=$1 cb_attempt cb_self cb_rc cb_output cb_line_value cb_last='' cb_tail='' cb_count=0
    local cb_lock_step='' cb_lock_attempt='' cb_state cb_log
    cb_attempt=$(cb_new_attempt) || return 2
    cb_self=${BASHPID-}
    [ -n "$cb_self" ] || cb_self=$(exec /bin/sh -c 'echo $PPID') || return 2
    if cb_lock_acquire "$cb_step" "$cb_attempt" "$cb_self"; then :
    else
        cb_rc=$?
        if [ "$cb_rc" -eq 30 ]; then cb_line "$cb_step" running STEP_BUSY; return 30; fi
        return 2
    fi
    # fd 9 remains held until this shell and its foreground children exit.
    cb_tools_platform || { cb_tools_message PLATFORM_UNSUPPORTED; cb_line "$cb_step" fail PLATFORM_UNSUPPORTED; return 20; }
    cb_tools_linux_env || return 2
    cb_tools_init || return 2
    unset BASH_ENV ENV XDG_CACHE_HOME XDG_DATA_HOME XDG_CONFIG_HOME XDG_STATE_HOME SSL_CERT_DIR
    cb_output=$(cb_linux_body "$cb_step" </dev/null 2>> "$cb_log"); cb_rc=$?
    while IFS= read -r cb_line_value; do
        [ -z "$cb_line_value" ] || cb_tail=$cb_line_value
        case "$cb_line_value" in '@@board'*) cb_last=$cb_line_value; cb_count=$((cb_count + 1)) ;; esac
    done <<< "$cb_output"
    if [ "$cb_count" -ne 1 ] || ! cb__valid_line "$cb_last"; then
        cb_line "$cb_step" fail STEP_NO_RESULT; return 20
    fi
    if [ "$cb_tail" != "$cb_last" ]; then
        cb_line "$cb_step" fail STEP_RESULT_MISMATCH; return 20
    fi
    case "$cb_rc:$cb_last" in
        "0:@@board step=$cb_step status=ok "*|"0:@@board step=$cb_step status=skip "*|"10:@@board step=$cb_step status=need-user "*|"20:@@board step=$cb_step status=fail "*) ;;
        *) cb_line "$cb_step" fail STEP_RESULT_MISMATCH; return 20 ;;
    esac
    if [ "$cb_rc" -eq 0 ] && [ "$cb_step" != claude-status ]; then cb_install_record "$cb_step" || return 2; fi
    printf '%s\n' "$cb_output"
    return "$cb_rc"
)
