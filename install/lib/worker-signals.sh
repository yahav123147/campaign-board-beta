# Foreground worker signal helpers. Loaded only by cb_run_attempt.

# Stop ancestors before enumerating descendants so they cannot spawn during
# traversal. Resume with TERM, allowing parents to reap before KILL fallback.
# No process group is created: launchd can still reap the entire job group.
cb__stop_tree() {
    local cb_table=''
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ]; then cb_table=${CAMPAIGN_BOARD_PROCESS_TABLE-}; fi
    /usr/bin/perl -e '
        my @tree = ($ARGV[0]); my %seen;
        for (my $i = 0; $i < @tree; $i++) {
            my $pid = $tree[$i]; next if $seen{$pid}++;
            kill "STOP", $pid;
            my $ps;
            my $opened = length($ARGV[1]) ? open($ps, "<", $ARGV[1]) :
                open($ps, "-|", "/bin/ps", "-axo", "pid=,ppid=");
            if ($opened) {
                while (<$ps>) { push @tree, $1 if /^\s*(\d+)\s+(\d+)/ && $2 == $pid; }
                close $ps;
            }
        }
        for my $pid (reverse @tree) { kill "TERM", $pid; kill "CONT", $pid; }
        select undef, undef, undef, 0.3;
        for my $pid (reverse @tree) { kill "KILL", $pid if kill 0, $pid; select undef, undef, undef, 0.02; }
    ' "$1" "$cb_table"
}

cb__worker_hook() {
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${CAMPAIGN_BOARD_SIGNAL_AT-}" = "$1" ]; then
        kill -TERM "$cb_self"
    fi
}

