# Foreground maintenance commands. Bash 3.2; no install-state writes here.
source "$cb_board_root/install/lib/mac-steps.sh" || return 2
source "$cb_board_root/install/lib/server.sh" || return 2

cb_ops_result() {
    cb_message "ops.$3" || return 2
    cb_line "$cb_command" "$1" "$2" || return 2
    case "$1" in ok|skip) return 0 ;; need-user) return 10 ;; *) return 20 ;; esac
}
cb_ops_node() {
    /usr/bin/env -i "PATH=$cb_node_dir/bin:/usr/bin:/bin:/usr/sbin:/sbin" "HOME=$cb_account_home" /usr/bin/perl -e 'my $seconds=shift; alarm($seconds) if $seconds; exec @ARGV; exit 2' "${cb_node_seconds-0}" "$cb_node_dir/bin/node" "$@"
}
cb_ops_node_path() {
    cb_tools="$cb_state/tools"
    cb_tools_node_path && [ -x "$cb_node_dir/bin/node" ]
}
cb_stop_signal() {
    local cb_rc cb_signal
    case "$1" in TERM) cb_signal=-TERM ;; KILL) cb_signal=-KILL ;; *) return 2 ;; esac
    cb_server_live; cb_rc=$?
    case "$cb_rc" in
        0)
            if /bin/kill "$cb_signal" "$cb_server_pid" 2>/dev/null; then return 0; fi
            cb_server_live; cb_rc=$?
            [ "$cb_rc" -eq 1 ] || return 2 ;;
        1) return 0 ;;
        *) return 2 ;;
    esac
}
cb_stop() {
    local cb_rc cb_active cb_deadline
    if [ ! -e "$cb_state" ] && [ ! -L "$cb_state" ]; then cb_ops_result skip STOP_NOT_RUNNING not_running; return $?; fi
    cb_server_data safe-state "$cb_state" || return 2
    cb_server_lock; cb_rc=$?
    if [ "$cb_rc" -eq 30 ]; then cb_ops_result need-user STOP_BUSY busy; return $?; fi
    [ "$cb_rc" -eq 0 ] || return 2
    cb_server_read; cb_rc=$?
    if [ "$cb_rc" -eq 1 ]; then cb_ops_result skip STOP_NOT_RUNNING not_running; return $?; fi
    [ "$cb_rc" -eq 0 ] || return 2
    cb_server_live; cb_rc=$?
    if [ "$cb_rc" -eq 1 ]; then cb_server_forget || return 2; cb_ops_result skip STOP_NOT_RUNNING not_running; return $?; fi
    [ "$cb_rc" -eq 0 ] || return 2
    if [ "$cb_force" != yes ]; then
        cb_ops_node_path || return 2
        cb_active=$(cb_ops_node "$cb_board_root/install/lib/finish.mjs" active-runs "$cb_server_root/.env.local") || return 2
        case "$cb_active" in
            active) cb_ops_result need-user STOP_RUN_ACTIVE run_active; return $? ;;
            idle) ;; *) return 2 ;;
        esac
    fi
    # Re-read the process identity immediately before each individual signal.
    cb_stop_signal TERM || return 2
    cb_deadline=$((SECONDS + 15))
    while :; do
        cb_server_live; cb_rc=$?
        [ "$cb_rc" -ne 1 ] || break
        [ "$cb_rc" -eq 0 ] || return 2
        [ "$SECONDS" -lt "$cb_deadline" ] || break
        /bin/sleep 0.1
    done
    cb_server_live; cb_rc=$?
    if [ "$cb_rc" -eq 0 ]; then
        cb_stop_signal KILL || return 2
        /bin/sleep 0.2
        cb_server_data port-free "$cb_server_port"; cb_rc=$?
        if [ "$cb_rc" -eq 1 ]; then cb_ops_result fail STOP_PORT_BUSY port_busy; return $?; fi
        [ "$cb_rc" -eq 0 ] || return 2
    elif [ "$cb_rc" -ne 1 ]; then return 2; fi
    cb_server_forget || return 2
    cb_ops_result ok STOP_OK stopped
}
cb_support() {
    local cb_name cb_open cb_sysctl cb_sw cb_df cb_uv_version
    cb_server_data safe-state "$cb_state" || return 2
    cb_open=$(cb_mac_tool OPEN /usr/bin/open) && cb_sysctl=$(cb_mac_tool SYSCTL /usr/sbin/sysctl) &&
        cb_sw=$(cb_mac_tool SW_VERS /usr/bin/sw_vers) && cb_df=$(cb_mac_tool DF /bin/df) && cb_uv_version=$(cb_tools_lock uv.version) || return 2
    cb_name=''
    if cb_ops_node_path; then
        cb_name=$(cb_ops_node "$cb_board_root/install/lib/support.mjs" "$cb_state" "$cb_board_root" "$cb_account_home" "$cb_sysctl" "$cb_sw" "$cb_df" "$cb_uv_version") || cb_name=''
    fi
    if [ -z "$cb_name" ]; then
        cb_name=$(cb_server_data support-reduced "$cb_state" "$cb_account_home" "$cb_sysctl" "$cb_sw" "$cb_df") || return 2
    fi
    [[ $cb_name =~ ^board-support-[0-9]{8}-[0-9]{6}\.txt$ ]] || return 2
    cb_message support.saved "name=$cb_name" || return 2
    if [ "$cb_reveal" = yes ]; then
        /usr/bin/perl -e 'alarm 10; exec @ARGV; exit 2' "$cb_open" -R "$cb_state/support/$cb_name" >/dev/null 2>&1 || :
    fi
    cb_line support-bundle ok SUPPORT_OK
}
cb_uninstall() {
    local cb_rc cb_file cb_step_name cb_launchctl cb_success cb_confirm cb_partial cb_kept
    cb_success=$(cb_message ops.uninstalled) && cb_confirm=$(cb_message ops.confirm) && cb_partial=$(cb_message ops.partial) && cb_kept=$(cb_message uninstall.folders_kept) || return 2
    if [ "${CAMPAIGN_BOARD_TEST-}" != 1 ] && [ "$cb_state" != "$cb_account_home/.campaign-board" ]; then
        cb_ops_result fail UNINSTALL_UNSAFE unsafe; return $?
    fi
    if [ ! -e "$cb_state" ] && [ ! -L "$cb_state" ]; then cb_ops_result skip UNINSTALL_NOTHING nothing; return $?; fi
    cb_server_data safe-state "$cb_state" "$cb_account_home" || { cb_ops_result fail UNINSTALL_UNSAFE unsafe; return $?; }
    cb_server_read; cb_rc=$?
    if [ "$cb_rc" -eq 0 ]; then
        cb_server_live; cb_rc=$?
        if [ "$cb_rc" -eq 0 ]; then cb_ops_result need-user UNINSTALL_SERVER_RUNNING server_running; return $?; fi
        [ "$cb_rc" -eq 1 ] || return 2
    elif [ "$cb_rc" -ne 1 ]; then return 2; fi
    for cb_file in "$cb_state/phases/"*.lock; do
        [ -e "$cb_file" ] || [ -L "$cb_file" ] || continue
        cb_step_name=${cb_file##*/}; cb_step_name=${cb_step_name%.lock}
        cb_valid_step "$cb_step_name" || continue
        cb_lock_probe "$cb_step_name"; cb_rc=$?
        if [ "$cb_rc" -eq 30 ]; then cb_ops_result need-user UNINSTALL_BUSY busy; return $?; fi
        [ "$cb_rc" -eq 0 ] || return 2
    done
    if [ "$cb_yes" = yes ]; then
        cb_server_lock; cb_rc=$?
        if [ "$cb_rc" -eq 30 ]; then cb_ops_result need-user UNINSTALL_BUSY busy; return $?; fi
        [ "$cb_rc" -eq 0 ] || return 2
        # A launcher may have published since the read-only checks above.
        cb_server_read; cb_rc=$?
        if [ "$cb_rc" -eq 0 ]; then
            cb_server_live; cb_rc=$?
            if [ "$cb_rc" -eq 0 ]; then cb_ops_result need-user UNINSTALL_SERVER_RUNNING server_running; return $?; fi
            [ "$cb_rc" -eq 1 ] || return 2
        elif [ "$cb_rc" -ne 1 ]; then return 2; fi
    fi
    cb_maintenance_lock exclusive "$cb_yes"; cb_rc=$?
    if [ "$cb_rc" -eq 30 ]; then cb_ops_result need-user UNINSTALL_BUSY busy; return $?; fi
    [ "$cb_rc" -eq 0 ] || return 2
    cb_launchctl=$(cb_mac_tool LAUNCHCTL /bin/launchctl) || return 2
    CB_OPS_GATE=held /usr/bin/perl "$cb_board_root/install/lib/ops.pl" uninstall "$cb_state" "$cb_account_home" "$cb_board_root" "$cb_yes" "$cb_launchctl"; cb_rc=$?
    case "$cb_rc" in
        3) cb_ops_result skip UNINSTALL_NOTHING nothing ;;
        4) cb_ops_result fail UNINSTALL_UNSAFE unsafe ;;
        5) cb_ops_result need-user UNINSTALL_BUSY busy ;;
        6) printf '%s\n' "$cb_partial" "$cb_kept"; cb_line uninstall need-user UNINSTALL_PARTIAL; return 10 ;;
        0)
            if [ "$cb_yes" = yes ]; then printf '%s\n' "$cb_success" "$cb_kept"; cb_line uninstall ok UNINSTALL_OK
            else printf '%s\n' "$cb_confirm"; cb_line uninstall need-user UNINSTALL_CONFIRM; return 10; fi ;;
        *) return 2 ;;
    esac
}
cb_ops_foreground() (
    umask 077
    local cb_force=no cb_reveal=no cb_yes=no cb_arg
    local cb_state cb_account_home cb_tools cb_node_dir cb_node_version cb_node_platform cb_uv_target
    local cb_server_pid cb_server_started cb_server_port cb_server_digest cb_server_root
    for cb_arg in "$@"; do
        case "$cb_command:$cb_arg" in
            stop:--force) cb_force=yes ;; support-bundle:--reveal) cb_reveal=yes ;;
            uninstall:--yes) cb_yes=yes ;;
            *) return 2 ;;
        esac
    done
    [ "$(/usr/bin/uname -s)" = Darwin ] || { cb_mac_result "$cb_command" fail PLATFORM_UNSUPPORTED; return $?; }
    cb_state=$(cb_home) || return 2
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ]; then
        cb_account_home=$(cb_tools_account_home) || return 2
    else
        cb_account_home=$(/usr/bin/perl -e 'my $home=(getpwuid($<))[7]; die unless defined($home) && $home =~ m{\A/} && $home ne "/"; print $home') || return 2
    fi
    case "$cb_command" in stop) cb_stop ;; support-bundle) cb_support ;; uninstall) cb_uninstall ;; *) return 2 ;; esac
) 2>/dev/null
