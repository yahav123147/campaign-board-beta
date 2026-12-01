# Mac launchd one-shot launcher, sourced by board.sh (Bash 3.2).

cb_mac_tools() {
    cb_launchctl=/bin/launchctl
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${CAMPAIGN_BOARD_LAUNCHCTL+x}" = x ]; then
        case "$CAMPAIGN_BOARD_LAUNCHCTL" in /*) cb_launchctl=$CAMPAIGN_BOARD_LAUNCHCTL ;; *) return 2 ;; esac
    fi
    [ -x "$cb_launchctl" ]
}

cb_mac_owner() {
    local cb_data cb_re
    cb_data=$(/bin/cat "$cb_mac_root/phases/$1.owner" 2>/dev/null) || return 1
    cb_re=$'^attempt=([a-f0-9]{32})\npid=([1-9][0-9]*)\nstarted=([^\n]+)\npgid=([1-9][0-9]*)$'
    [[ $cb_data =~ $cb_re ]] || return 1
    cb_o_attempt=${BASH_REMATCH[1]}; cb_o_pid=${BASH_REMATCH[2]}; cb_o_pgid=${BASH_REMATCH[4]}; cb_o_started=${BASH_REMATCH[3]}
    # The group id is informational, never a recovery target.
    [ "$cb_o_attempt" = "$cb_mac_current" ]
}

cb_mac_pid_exists() {
    local cb_state cb_result
    cb__running_op /usr/bin/perl -MErrno=EPERM -e 'exit((kill(0, $ARGV[0]) || $! == EPERM) ? 0 : 1)' "$1" || return $?
    cb_state=$(LC_ALL=C cb__running_op /bin/ps -o stat= -p "$1" 2>/dev/null) || {
        cb_result=$?; [ "$cb_result" -ne 30 ] || return 30; return 0;
    }
    case "$cb_state" in *Z*) return 1 ;; *) return 0 ;; esac
}

cb_mac_owner_alive() {
    local cb_actual cb_result
    if cb_mac_pid_exists "$cb_o_pid"; then :; else return $?; fi
    cb_actual=$(cb__running_op cb_proc_started "$cb_o_pid") || {
        cb_result=$?; [ "$cb_result" -ne 30 ] || return 30; return 0;
    }
    [ -z "$cb_actual" ] || [ "$cb_o_started" = unavailable ] || [ "$cb_actual" = "$cb_o_started" ]
}

# Re-list after bootout, including a not-found race with worker self-unload.
# A still-loaded label always retains its plist for the next reconciliation.
cb_mac_unload() {
    "$cb_launchctl" list "$1" >/dev/null 2>&1 || return 0
    "$cb_launchctl" bootout "gui/$cb_mac_uid/$1" >/dev/null 2>&1 || :
    if "$cb_launchctl" list "$1" >/dev/null 2>&1; then return 2; fi
    return 0
}

# Only launchd terminates a job and its group. A lock holder can have escaped
# to another session, so a recorded process group is never a safe target.
# Called with the state mutex held, within the launcher's start deadline.
cb_mac_reap() {
    local cb_end cb_label="il.campaign-board.$1.$cb_o_attempt" cb_result
    [ "${cb_mutex_step-}" = "$1" ] || return 2
    cb_mac_unload "$cb_label" || :
    cb_end=$((SECONDS + 15))
    [ "$cb_end" -le "$cb_mac_deadline" ] || cb_end=$cb_mac_deadline
    while :; do
        if cb_lock_probe "$1"; then return 0; else cb_result=$?; fi
        [ "$cb_result" -eq 30 ] || return "$cb_result"
        [ "$SECONDS" -lt "$cb_end" ] || break
        /bin/sleep 0.1
    done
    cb_line "$1" fail WORKER_STUCK "$cb_o_attempt"
    return 20
}

# Called only under the mutex and a newly acquired step-lock reservation.
cb_mac_mark_lost() {
    local cb_s_attempt cb_s_status cb_s_exit cb_s_start cb_s_end cb_s_last cb_start=null cb_last cb_ended
    if cb__load_status "$1"; then
        if [ "$cb_s_attempt" = "$cb_o_attempt" ]; then
            [ "$cb_s_status" = running ] || return 0
            cb_start=$cb_s_start
        fi
    else
        [ ! -e "$cb_mac_root/phases/$1.json" ] || return 2
    fi
    cb_last=$(cb_line "$1" fail WORKER_LOST "$cb_o_attempt") && cb_ended=$(cb_now) &&
        cb_write_status "$1" "$cb_o_attempt" lost 20 "$cb_start" "$cb_ended" "$cb_last"
}

# Read-only diagnostic used by shared running-line output on Mac.
cb_platform_running_code() {
    local cb_mac_root cb_mac_current cb_o_attempt cb_o_pid cb_o_pgid cb_o_started cb_result cb_check
    local cb_s_attempt cb_s_status cb_s_exit cb_s_start cb_s_end cb_s_last
    cb_mac_root=$(cb__running_op cb_home) || { printf 'WORKER_RUNNING'; return; }
    cb_mac_current=$(cb__running_op cb_get_current "$1") || { printf 'WORKER_RUNNING'; return; }
    if [ -n "${2-}" ] && [ "$2" != "$cb_mac_current" ]; then printf 'WORKER_RUNNING'; return; fi
    if cb__running_op cb_mac_owner "$1"; then
        if cb__running_op cb_mac_owner_alive; then cb_result=0; else cb_result=$?; fi
        # A deadline expiration is not evidence that the worker is gone.
        if [ "$cb_result" -eq 1 ]; then
            if cb__running_op cb_lock_probe "$1"; then cb_result=0; else cb_result=$?; fi
            cb_check=$(cb__running_op cb_get_current "$1") || cb_check=''
            if [ "$cb_result" -eq 30 ] && [ "$cb_check" = "$cb_mac_current" ] &&
                cb__running_op cb__load_status "$1" && [ "$cb_s_attempt" = "$cb_mac_current" ] && [ "$cb_s_status" = running ]; then
                cb_check=$(cb__running_op cb_get_current "$1") || cb_check=''
                [ "$cb_check" = "$cb_mac_current" ] || { printf 'WORKER_RUNNING'; return; }
                printf 'WORKER_ORPHANED'; return
            fi
        fi
    fi
    printf 'WORKER_RUNNING'
}

# Called under the state mutex. A reservation prevents delayed workers from
# starting while we remove unloaded or completed attempt plists.
cb_mac_reconcile() {
    local cb_result cb_reserved=no cb_file cb_label cb_attempt cb_actual
    local cb_mac_current='' cb_o_attempt cb_o_pid cb_o_pgid cb_o_started
    cb_mac_current=$(cb_get_current "$1") || cb_mac_current=''
    for cb_file in "$cb_mac_root/launchd/.job.$1."*; do
        [ -f "$cb_file" ] || continue
        /bin/rm -f "$cb_file" || return 2
    done
    if cb__state_lock_acquire "$1"; then cb_reserved=yes
    else
        cb_result=$?
        [ "$cb_result" -eq 30 ] || return "$cb_result"
    fi
    if [ "$cb_reserved" = no ] && [ -z "$cb_mac_current" ]; then return 0; fi
    if [ "$cb_reserved" = no ] && cb_mac_owner "$1"; then
        if cb_mac_owner_alive; then :
        else
            cb_result=$?
            [ "$cb_result" -eq 1 ] || return "$cb_result"
            if cb_mac_reap "$1"; then :; else return $?; fi
            if cb__state_lock_acquire "$1"; then cb_reserved=yes
            else
                cb_result=$?
                [ "$cb_result" -eq 30 ] || return "$cb_result"
                cb_line "$1" fail WORKER_STUCK "$cb_o_attempt"; return 20
            fi
        fi
    fi
    if [ "$cb_reserved" = yes ] && [ -n "$cb_mac_current" ]; then
        cb_o_attempt=$cb_mac_current
        if cb_mac_mark_lost "$1"; then :; else
            cb_result=$?; cb__state_lock_release; return "$cb_result"
        fi
    fi
    for cb_file in "$cb_mac_root/launchd/il.campaign-board.$1."*.plist; do
        [ -f "$cb_file" ] || continue
        cb_label=${cb_file##*/}; cb_label=${cb_label%.plist}
        cb_attempt=${cb_label##*.}
        cb_valid_attempt "$cb_attempt" || continue
        # A held lock protects the current attempt, even with no owner record.
        if [ "$cb_reserved" = no ] && [ "$cb_attempt" = "$cb_mac_current" ]; then continue; fi
        if cb_mac_unload "$cb_label"; then :; else
            [ "$cb_reserved" = no ] || cb__state_lock_release
            return 2
        fi
        /bin/rm -f "$cb_file" || { [ "$cb_reserved" = no ] || cb__state_lock_release; return 2; }
    done
    [ "$cb_reserved" = no ] || cb__state_lock_release
    return 0
}

cb_mac_plist() {
    local cb_tmp cb_log="$cb_mac_root/logs/$cb_start_step-$cb_start_attempt.launchd.log"
    /bin/mkdir -p "$cb_mac_root/launchd" "$cb_mac_root/logs" || return 2
    /bin/chmod 700 "$cb_mac_root/launchd" || return 2
    (umask 077; : >> "$cb_log") && /bin/chmod 600 "$cb_log" || return 2
    cb_tmp=$(/usr/bin/mktemp "$cb_mac_root/launchd/.job.$cb_start_step.XXXXXX") || return 2
    # All XML is fixed. Variable strings enter only through plutil arguments.
    /bin/cat > "$cb_tmp" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string></string>
<key>ProgramArguments</key><array><string>/bin/bash</string></array>
<key>StandardInPath</key><string>/dev/null</string>
<key>StandardOutPath</key><string></string>
<key>StandardErrorPath</key><string></string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><false/>
<key>AbandonProcessGroup</key><false/>
<key>ExitTimeOut</key><integer>10</integer>
<key>ProcessType</key><string>Interactive</string>
<key>EnvironmentVariables</key><dict></dict>
</dict></plist>
PLIST
    if [ "$?" -ne 0 ]; then /bin/rm -f "$cb_tmp"; return 2; fi
    if cb_mac_plist_values "$cb_tmp" "$cb_log" && /bin/chmod 600 "$cb_tmp" &&
        /bin/mv -f "$cb_tmp" "$cb_mac_plist"; then return 0; fi
    /bin/rm -f "$cb_tmp"
    return 2
}

cb_mac_plist_values() {
    /usr/bin/plutil -replace Label -string "$cb_mac_label" "$1" &&
        /usr/bin/plutil -insert ProgramArguments.1 -string "$cb_board_root/install/mac/worker.sh" "$1" &&
        /usr/bin/plutil -insert ProgramArguments.2 -string "$cb_start_step" "$1" &&
        /usr/bin/plutil -insert ProgramArguments.3 -string "$cb_start_attempt" "$1" &&
        /usr/bin/plutil -replace StandardOutPath -string "$2" "$1" &&
        /usr/bin/plutil -replace StandardErrorPath -string "$2" "$1" || return 2
    # launchd does not inherit the launching shell's environment. Pass only
    # these explicit controls, never the shell environment or CA values.
    if [ "${CAMPAIGN_BOARD_STATE_DIR+x}" = x ]; then
        /usr/bin/plutil -insert EnvironmentVariables.CAMPAIGN_BOARD_STATE_DIR -string "$cb_mac_root" "$1" || return 2
    fi
    if [ "${CAMPAIGN_BOARD_SELFTEST_SECONDS+x}" = x ]; then
        /usr/bin/plutil -insert EnvironmentVariables.CAMPAIGN_BOARD_SELFTEST_SECONDS -string "$CAMPAIGN_BOARD_SELFTEST_SECONDS" "$1" || return 2
    fi
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ]; then
        /usr/bin/plutil -insert EnvironmentVariables.CAMPAIGN_BOARD_TEST -string 1 "$1" &&
            /usr/bin/plutil -insert EnvironmentVariables.CAMPAIGN_BOARD_LAUNCHCTL -string "$cb_launchctl" "$1" || return 2
    fi
    if [ "$(/usr/bin/uname -s)" = Darwin ] && [ "${CAMPAIGN_BOARD_CI_RUNNER-}" = 1 ] &&
        [ "${RUNNER_ENVIRONMENT-}" = github-hosted ]; then
        /usr/bin/plutil -insert EnvironmentVariables.CAMPAIGN_BOARD_CI_RUNNER -string 1 "$1" &&
            /usr/bin/plutil -insert EnvironmentVariables.RUNNER_ENVIRONMENT -string github-hosted "$1" || return 2
    fi
    /usr/bin/plutil -lint "$1" >/dev/null
}

cb_mac_start() {
    local cb_launchctl cb_mac_root cb_mac_uid cb_mac_label cb_mac_plist cb_result cb_id=''
    local cb_mac_deadline=$((SECONDS + 20))
    cb_valid_step "$1" || return 2
    cb_mac_tools || { cb_line "$1" fail WORKER_START; return 20; }
    cb_mac_root=$(cb_home) && cb_mac_uid=$(/usr/bin/id -u) || return 2
    if [ "$1" != update ]; then
        # Hold a shared reservation until startup acknowledges a worker
        # holding its own phase lock. A probe alone leaves a checkout/start race.
        /bin/mkdir -p "$cb_mac_root" || return 2
        (umask 077; : >> "$cb_mac_root/update-start.lock") || return 2
        /bin/chmod 600 "$cb_mac_root/update-start.lock" || return 2
        exec 3>>"$cb_mac_root/update-start.lock" || return 2
        /usr/bin/perl -MFcntl=:flock -e '
            open(my $f, ">&=", 3) or exit 2;
            flock($f, LOCK_SH|LOCK_NB) or exit(($!{EWOULDBLOCK} || $!{EAGAIN}) ? 30 : 2);
        '; cb_result=$?
        if [ "$cb_result" -eq 30 ]; then
            cb_message install.mac.UPDATE_BUSY || return 2
            cb_line "$1" need-user UPDATE_BUSY
            return 10
        fi
        [ "$cb_result" -eq 0 ] || return 2
    fi
    if cb__mutex_acquire "$1" 20; then :; else
        cb_result=$?
        if [ "$cb_result" -eq 30 ]; then cb_id=$(cb_get_current "$1") || cb_id=''; cb__running_line "$1" "$cb_id"; fi
        return "$cb_result"
    fi
    if cb_mac_reconcile "$1"; then cb_result=0; else cb_result=$?; fi
    cb__mutex_release
    [ "$cb_result" -eq 0 ] || return "$cb_result"
    [ "$SECONDS" -lt "$cb_mac_deadline" ] || { cb_line "$1" fail WORKER_START; return 20; }
    local cb_start_bound=$((cb_mac_deadline - SECONDS))
    cb_start_prepare "$1" || return $?
    [ "$cb_start_deadline" -le "$cb_mac_deadline" ] || cb_start_deadline=$cb_mac_deadline
    cb_mac_label="il.campaign-board.$1.$cb_start_attempt"
    cb_mac_plist="$cb_mac_root/launchd/$cb_mac_label.plist"
    if cb_mac_plist && "$cb_launchctl" bootstrap "gui/$cb_mac_uid" "$cb_mac_plist" 3>&- 4>&- 5>&- 8>&- >/dev/null 2>&1; then :
    else cb_start_deadline=$SECONDS; fi
    if cb_start_commit; then cb_result=0; else cb_result=$?; fi
    case "$cb_result" in
        0|30) ;;
        *)
            if cb_mac_unload "$cb_mac_label"; then /bin/rm -f "$cb_mac_plist"; fi ;;
    esac
    return "$cb_result"
}
