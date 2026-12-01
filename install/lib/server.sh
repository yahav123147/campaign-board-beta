# Shared server identity handling, used by the launcher and foreground commands.
cb_server_lock_held=no
cb_server_data() { /usr/bin/perl "$cb_board_root/install/lib/ops.pl" "$@" 2>/dev/null; }
cb_server_read() {
    local cb_record
    cb_record=$(cb_server_data server-read "$cb_state/server.json") || return $?
    { IFS= read -r cb_server_digest; IFS= read -r cb_server_pid; IFS= read -r cb_server_started; IFS= read -r cb_server_port; IFS= read -r cb_server_root; } <<< "$cb_record"
}
cb_server_live() {
    local cb_actual cb_try=0 cb_deadline=$((SECONDS + 3))
    cb_alive "$cb_server_pid" "$cb_server_started" || return 1
    # An exiting process still answers kill(0) while its start time is already
    # unreadable. Re-check for two to three seconds (SECONDS has whole-second
    # steps), with at most 20 sleeps of 0.1 s as a backstop, and once more at the
    # limit. Only a still-alive, unreadable pid is an error; no signal is sent.
    until cb_actual=$(cb_proc_started "$cb_server_pid") && [ -n "$cb_actual" ]; do
        cb_try=$((cb_try + 1))
        if [ "$SECONDS" -ge "$cb_deadline" ] || [ "$cb_try" -gt 20 ]; then
            cb_alive "$cb_server_pid" "$cb_server_started" || return 1
            return 2
        fi
        /bin/sleep 0.1
        cb_alive "$cb_server_pid" "$cb_server_started" || return 1
    done
    [ "$cb_actual" = "$cb_server_started" ]
}
cb_server_forget() { cb_server_data server-remove "$cb_state/server.json" "$cb_server_digest"; }
# fd 6 serializes launch/stop. Never inherited by the server or its children.
cb_server_lock() {
    /usr/bin/perl -MFcntl=:DEFAULT -e '
        umask 0077; sysopen(my $f,$ARGV[0],O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW,0600) or exit 2;
        my @s=stat $f; exit 2 unless -f _ && $s[4]==$< && $s[3]==1;
    ' "$cb_state/server.lock" || return 2
    exec 6>>"$cb_state/server.lock" || return 2
    /usr/bin/perl -e '
        my @path=lstat $ARGV[0]; exit 2 unless @path && !-l _ && -f _;
        open(my $f, ">&=",6) or exit 2; my @fd=stat $f;
        exit 2 unless $fd[0]==$path[0] && $fd[1]==$path[1] && $fd[4]==$< && $fd[3]==1;
    ' "$cb_state/server.lock" || { exec 6>&-; return 2; }
    cb__flock_fd 6 2 || { local cb_rc=$?; exec 6>&-; return "$cb_rc"; }
    cb_server_lock_held=yes
}

# Lock the stable account-home inode before opening maintenance.lock. This
# prevents a new startup from recreating state while its old lock is unlinked.
# fd 5 protects that boundary; fd 4 is the installation maintenance gate.
cb_maintenance_lock() {
    local cb_mode=$1 cb_write=${2-yes} cb_rc cb_gate_home=$cb_account_home
    # Older test fixtures use the state itself as their synthetic account home.
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "$cb_gate_home" = "$cb_state" ]; then cb_gate_home=${cb_state%/*}; fi
    exec 5<"$cb_gate_home" || return 2
    /usr/bin/perl -MFcntl=:flock -e '
        my ($home,$mode)=@ARGV;
        open(my $f,"<&=",5) or exit 2;
        my @fd=stat $f; my @s=lstat $home;
        exit 2 unless @s && !-l _ && -d _ && $s[4]==$< && $fd[0]==$s[0] && $fd[1]==$s[1];
        flock($f,($mode eq "shared"?LOCK_SH:LOCK_EX)|LOCK_NB) or exit 30;
    ' "$cb_gate_home" "$cb_mode" || { cb_rc=$?; exec 5<&-; return "$cb_rc"; }
    if [ "$cb_write" = yes ]; then
        /bin/mkdir -p "$cb_state" || return 2
    elif [ ! -e "$cb_state/maintenance.lock" ]; then return 0; fi
    /usr/bin/perl -MFcntl=:DEFAULT -e '
        my ($state,$write)=@ARGV; my @s=lstat $state;
        exit 2 unless @s && !-l _ && -d _ && $s[4]==$<;
        sysopen(my $f,"$state/maintenance.lock",O_RDWR|O_NOFOLLOW|($write eq "yes"?O_CREAT:0),0600) or exit 2;
        @s=stat $f; exit 2 unless -f _ && $s[4]==$< && $s[3]==1;
    ' "$cb_state" "$cb_write" || return 2
    exec 4<>"$cb_state/maintenance.lock" || return 2
    /usr/bin/perl -MFcntl=:flock -e '
        open(my $f,"+<&=",4) or exit 2; my @fd=stat $f; my @s=lstat $ARGV[0];
        exit 2 unless @s && !-l _ && -f _ && $s[4]==$< && $s[3]==1 && $fd[0]==$s[0] && $fd[1]==$s[1];
        flock($f,($ARGV[1] eq "shared"?LOCK_SH:LOCK_EX)|LOCK_NB) or exit 30;
    ' "$cb_state/maintenance.lock" "$cb_mode"
}
