# Private completion marker, usable before Node has been installed.
cb_install_release() {
    # Read only this checkout. This also works before Command Line Tools exist.
    /usr/bin/perl -MFile::Spec -e '
        use strict; use warnings;
        sub line {
            my ($file) = @_; open my $in, "<", $file or return "";
            my $text = <$in> // ""; close $in; $text =~ s/\r?\n\z//; return $text;
        }
        my $commit = eval {
            my $root = shift @ARGV;
            my $git = "$root/.git";
            if (-f $git) {
                my $pointer = line($git);
                die unless $pointer =~ /\Agitdir: (.+)\z/;
                $git = File::Spec->rel2abs($1, $root);
            }
            die unless -d $git;
            my $common = line("$git/commondir");
            $common = length($common) ? File::Spec->rel2abs($common, $git) : $git;
            my $head = line("$git/HEAD");
            for (1..8) {
                last if $head =~ /\A(?:[a-f0-9]{40}|[a-f0-9]{64})\z/i;
                die unless $head =~ m{\Aref: (refs/[^\x00-\x20\x7f]+)\z};
                my $ref = $1; die if $ref =~ m{(?:\A|/)\.\.?(?:/|\z)};
                $head = line("$git/$ref") || line("$common/$ref");
                if (!length $head) {
                    for my $dir ($git, $common) {
                        open my $packed, "<", "$dir/packed-refs" or next;
                        while (<$packed>) {
                            if (/\A([a-fA-F0-9]{40}|[a-fA-F0-9]{64}) \Q$ref\E\r?\n?\z/) { $head = $1; last; }
                        }
                        close $packed; last if length $head;
                    }
                }
            }
            die unless $head =~ /\A(?:[a-f0-9]{40}|[a-f0-9]{64})\z/i;
            lc $head;
        };
        print defined($commit) ? "$commit\n" : "unknown\n";
    ' "$cb_board_root" 2>/dev/null
}

# Called in the worker child under the attempt's step lock, before its command.
cb_install_attempt_identity() {
    [ "$#" -eq 2 ] && cb_valid_step "$1" && cb_valid_attempt "$2" || return 2
    local cb_root cb_commit
    cb_root=$(cb_home) && cb_commit=$(cb_install_release) || return 2
    /usr/bin/perl -MJSON::PP -MFile::Temp=tempfile -MEncode=decode -e '
        use strict; use warnings; umask 0077;
        my ($dir, $step, $attempt, $root, $commit) = @ARGV;
        eval {
            my $file = "$dir/phases/$step.$attempt.identity.json";
            die if -e $file || -l $file;
            my ($out, $tmp) = tempfile(".identity.XXXXXX", DIR => "$dir/phases", UNLINK => 1);
            chmod 0600, $tmp or die;
            print $out JSON::PP->new->utf8->canonical->encode({boardRoot => decode("UTF-8", $root, 1), releaseCommit => $commit}) or die;
            close $out or die; rename $tmp, $file or die;
            # The caller holds the step lock, so no other attempt can publish.
            opendir my $phases, "$dir/phases" or die;
            while (my $name = readdir $phases) {
                next unless $name =~ /\A\Q$step\E\.([a-f0-9]{32})\.identity\.json\z/;
                next if $1 eq $attempt;
                unlink "$dir/phases/$name" or die;
            }
            closedir $phases;
        }; exit($@ ? 2 : 0);
    ' "$cb_root" "$1" "$2" "$cb_board_root" "$cb_commit" 2>/dev/null
}

cb_install_record() {
    # Authentication is a probe, never installation completion.
    [ "${1-}" != claude-status ] || return 0
    [ "$#" -eq 1 ] && cb_valid_step "$1" || return 2
    local cb_root cb_commit
    cb_root=$(cb_home) || return 2
    /bin/mkdir -p "$cb_root" || return 2
    cb_commit=$(cb_install_release) || return 2
    /usr/bin/perl -MJSON::PP -MFcntl=:DEFAULT,:flock -MFile::Temp=tempfile -MPOSIX=strftime -MEncode=decode -e '
        use strict; use warnings; umask 0077;
        my ($dir, $root, $commit, $step, $attempt) = @ARGV;
        eval {
            $root = decode("UTF-8", $root, 1);
            sysopen(my $lock, "$dir/install-state.lock", O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW, 0600) or die;
            my @stat = stat($lock); die unless -f _ && $stat[4] == $< && $stat[3] == 1;
            chmod 0600, $lock or die;
            alarm 5; flock($lock, LOCK_EX) or die; alarm 0;
            if (length $attempt) {
                my $identity = "$dir/phases/$step.$attempt.identity.json";
                exit 0 if !-f $identity || -l $identity;
                open my $in, "<", $identity or die;
                my $stored = JSON::PP->new->utf8->decode(do { local $/; <$in> }); close $in;
                exit 0 unless $stored->{boardRoot} eq $root && $stored->{releaseCommit} eq $commit;
                open my $current, "<", "$dir/phases/$step.current" or die;
                my $id = <$current>; close $current; chomp $id;
                exit 0 unless $id eq $attempt;
            }
            my $file = "$dir/install-state.json";
            die if -l $file;
            my $json = JSON::PP->new->utf8->canonical->pretty;
            my $state = { boardRoot => $root, releaseCommit => $commit, completedSteps => [] };
            if (-e $file) {
                open my $in, "<", $file or die; local $/;
                my $previous = $json->decode(<$in>); close $in;
                die unless ref($previous) eq "HASH" && ref($previous->{completedSteps}) eq "ARRAY";
                if ($previous->{boardRoot} eq $root && $previous->{releaseCommit} eq $commit) {
                    for my $entry (@{$previous->{completedSteps}}) {
                        die unless ref($entry) eq "HASH" && $entry->{step} =~ /\A[a-z0-9][a-z0-9-]{0,39}\z/
                            && $entry->{completedAt} =~ /\A\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\z/;
                        push @{$state->{completedSteps}}, { step => $entry->{step}, completedAt => $entry->{completedAt} };
                    }
                }
            }
            unless (grep { $_->{step} eq $step } @{$state->{completedSteps}}) {
                push @{$state->{completedSteps}}, { step => $step, completedAt => strftime("%Y-%m-%dT%H:%M:%SZ", gmtime) };
            }
            my ($out, $tmp) = tempfile(".install-state.XXXXXX", DIR => $dir, UNLINK => 1);
            chmod 0600, $tmp or die;
            print $out $json->encode($state) or die; close $out or die;
            rename $tmp, $file or die;
        }; exit($@ ? 2 : 0);
    ' "$cb_root" "$cb_board_root" "$cb_commit" "$1" "${cb_record_attempt-}" 2>/dev/null
}

cb_install_record_stored() {
    [ "${1-}" != claude-status ] || return 0
    local cb_current cb_s_attempt cb_s_status cb_s_exit cb_s_start cb_s_end cb_s_last cb_record_attempt
    cb_current=$(cb_get_current "$1") || return 0
    cb__load_status "$1" || return 0
    [ "$cb_current" = "$cb_s_attempt" ] && [ "$cb_s_status" = ok ] || return 0
    [ "$(cb_get_current "$1")" = "$cb_current" ] || return 0
    cb_record_attempt=$cb_current cb_install_record "$1"
}
