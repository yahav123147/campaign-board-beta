#!/bin/bash
# Fixed pre-checkout entry. Self-contained and compatible with Bash 3.2.
set -u
PATH=/usr/bin:/bin:/usr/sbin:/sbin
LC_ALL=C
export PATH LC_ALL
umask 077
exec 2>/dev/null

# Generated catalog messages and check hash are refreshed by build-mac-entry.mjs.
CB_CHECK_SHA256='395372efd3c26de9ea8b37b383604a2bd342b764caabc663682c388333bc8630'
CB_INSTALL_SHA256='1823c3e1cfc054a7c6651b177793844898c127ae2cd4a7ad9ccea994f6997db4'
M_BOOTSTRAP_ARGUMENTS='פרטי ההתקנה אינם תקינים. צריך להדביק שוב את משפט ההתקנה המקורי.' # install.mac.BOOTSTRAP_ARGUMENTS
M_RUN_AS_ROOT='צריך להפעיל את ההתקנה מתוך החשבון הרגיל שלך במחשב.' # install.mac.RUN_AS_ROOT
M_PROTOCOL_ERROR='השלב לא הושלם. צריך לנסות שוב.' # install.mac.PROTOCOL_ERROR
M_CLT_MISSING='כלי העבודה של אפל עדיין חסרים. צריך להשלים את ההתקנה שלהם לפני שממשיכים.' # install.mac.CLT_MISSING
M_DOWNLOAD_FAILED='לא הצלחתי לקבל קובץ התקנה תואם. צריך לעצור ולהדביק שוב את משפט ההתקנה המקורי.' # entry.download_failed
M_CLT_PRESENT='כלי העבודה של אפל כבר מוכנים.' # install.mac.CLT_PRESENT
M_CLT_OK='כלי העבודה של אפל הותקנו. אפשר להמשיך.' # install.mac.CLT_OK
M_CLT_DIALOG='בחלון של אפל יש ללחוץ על ״Install״ ולהמתין לסיום.' # install.mac.CLT_DIALOG
M_CLT_LICENSE='צריך לפתוח את Xcode פעם אחת ולאשר את תנאי השימוש.' # install.mac.CLT_LICENSE
M_CLT_INSTALLING='אפל עדיין מתקינה את כלי העבודה. צריך להמתין לסיום.' # install.mac.CLT_INSTALLING
M_WORKER_RUNNING='ההתקנה עדיין מתקדמת. צריך להמתין עוד קצת.' # install.bootstrap.WORKER_RUNNING
M_CLONE_OK='קובצי הבורד מוכנים. אפשר להמשיך.' # install.mac.CLONE_OK
M_CLONE_PRESENT='קובצי הבורד כבר מוכנים.' # install.mac.CLONE_PRESENT
M_CLONE_FOLDER_EXISTS='כבר קיימת תיקייה בשם campaign-board. צריך לשנות את השם שלה בעצמך, ואז להגיד לי כדי שנוכל להמשיך.' # entry.move_folder
M_CLONE_FAILED='לא הצלחתי להוריד את הבורד. צריך לנסות שוב או לפנות לעזרה.' # install.mac.CLONE_FAILED
M_CLONE_MISMATCH='הקבצים שהתקבלו אינם תואמים לגרסה המבוקשת. צריך לעצור ולפנות לעזרה.' # install.mac.CLONE_MISMATCH

cb_command=clt
cb_temp=''
cb_result() {
    local cb_message="M_$2" cb_exit
    [ "$2" = PREPARE_OK ] || [ "$2" = INSTRUCTIONS_SAVED ] || [ "$2" = CHECK_OK ] || [ "$2" = CHECK_NOTES ] || [ "$2" = CHECK_RED ] || printf '%s\n' "${!cb_message}"
    printf '@@board step=bootstrap-%s status=%s code=%s\n' "$cb_command" "$1" "$2"
    case "$1" in ok|skip) cb_exit=0 ;; need-user) cb_exit=10 ;; running) cb_exit=30 ;; *) cb_exit=20 ;; esac
    exit "$cb_exit"
}
cb_path_valid() {
    case "$1/" in /*) ;; *) return 1 ;; esac
    case "$1/" in *[[:cntrl:]]*|*/../*|//) return 1 ;; esac
}
cb_tool() {
    local cb_override="CAMPAIGN_BOARD_$1"
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${!cb_override+x}" = x ]; then
        cb_path_valid "${!cb_override}" || return 1
        printf '%s\n' "${!cb_override}"
    else printf '%s\n' "$2"; fi
}
# Each foreground invocation owns a process group, including git's children.
cb_bound() (
    local cb_seconds=$1 cb_pid cb_watch cb_rc
    shift
    set -m
    "$@" 2>/dev/null & cb_pid=$!
    ( /bin/sleep "$cb_seconds"; kill -KILL -- "-$cb_pid" 2>/dev/null || : ) >/dev/null 2>&1 & cb_watch=$!
    trap 'kill -KILL -- "-$cb_pid" "-$cb_watch" 2>/dev/null; wait 2>/dev/null; exit 20' HUP INT TERM
    wait "$cb_pid" 2>/dev/null; cb_rc=$?
    kill -KILL -- "-$cb_pid" "-$cb_watch" 2>/dev/null || :
    wait "$cb_watch" 2>/dev/null || :
    return "$cb_rc"
) 2>/dev/null
cb_cleanup() { [ -z "$cb_temp" ] || /bin/rm -rf -- "$cb_temp"; }

cb_limits() {
    cb_url="https://github.com/$cb_repo.git"
    cb_test_git=() cb_wait_seconds=110 cb_clone_seconds=540 cb_verify_seconds=120
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ]; then
        if [ "${CAMPAIGN_BOARD_CLONE_URL+x}" = x ]; then
            case "$CAMPAIGN_BOARD_CLONE_URL" in
                file:///*) cb_url=$CAMPAIGN_BOARD_CLONE_URL; cb_test_git=(-c protocol.file.allow=always) ;;
                *) return 1 ;;
            esac
        fi
        [ "${CAMPAIGN_BOARD_WAIT_SECONDS-}" != 1 ] || cb_wait_seconds=1
        [ "${CAMPAIGN_BOARD_CLONE_SECONDS-}" != 2 ] || cb_clone_seconds=2
        [ "${CAMPAIGN_BOARD_VERIFY_SECONDS-}" != 1 ] || cb_verify_seconds=1
    fi
    return 0
}

case "${3-}" in prepare|check|save-instructions|save-instructions-local|clt|wait-clt|clone) cb_command=$3 ;; esac
cb_repo_re='^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$'
cb_sha_re='^[0-9a-f]{40}$'
cb_argc=3
[ "$cb_command" != save-instructions-local ] || cb_argc=5
if [ "$#" -ne "$cb_argc" ] || ! [[ ${1-} =~ $cb_repo_re ]] || ! [[ ${2-} =~ $cb_sha_re ]]; then cb_result fail BOOTSTRAP_ARGUMENTS; fi
case "$3" in prepare|check|save-instructions|save-instructions-local|clt|wait-clt|clone) ;; *) cb_result fail BOOTSTRAP_ARGUMENTS ;; esac
cb_repo=$1 cb_sha=$2
case "${cb_repo%%/*}:${cb_repo#*/}" in .:*|..:*|*:.|*:..) cb_result fail BOOTSTRAP_ARGUMENTS ;; esac
cb_local_guide='' cb_local_bootstrap=''
if [ "$cb_command" = save-instructions-local ]; then
    cb_local_guide=$4 cb_local_bootstrap=$5
    cb_path_valid "$4" && cb_path_valid "$5" || cb_result fail PROTOCOL_ERROR
    cb_state=${4%/*} cb_home=${4%/*}
    cb_pin_folder_re='^\.update-pin\.[A-Za-z0-9]{8}$'
    [[ ${cb_state##*/} =~ $cb_pin_folder_re ]] && [ "${4##*/}" = guide.md ] &&
        [ "$5" = "$cb_state/bootstrap.sh" ] || cb_result fail PROTOCOL_ERROR
    [ "$EUID" -ne 0 ] || cb_result fail RUN_AS_ROOT
else
cb_id=$(cb_tool ID /usr/bin/id) || cb_result fail PROTOCOL_ERROR
cb_uid=$(cb_bound 5 "$cb_id" -u) || cb_result fail PROTOCOL_ERROR
if [ "$EUID" -eq 0 ] || [ "$cb_uid" = 0 ]; then cb_result fail RUN_AS_ROOT; fi
cb_dscl=$(cb_tool DSCL /usr/bin/dscl) && cb_xcode=$(cb_tool XCODE_SELECT /usr/bin/xcode-select) &&
    cb_git=$(cb_tool GIT /usr/bin/git) && cb_pgrep=$(cb_tool PGREP /usr/bin/pgrep) || cb_result fail PROTOCOL_ERROR
cb_user=$(cb_bound 5 "$cb_id" -un) || cb_result fail PROTOCOL_ERROR
case "$cb_user" in ''|*/*|*[[:cntrl:]]*) cb_result fail PROTOCOL_ERROR ;; esac
cb_record=$(cb_bound 5 "$cb_dscl" . -read /"Users/$cb_user" NFSHomeDirectory) || cb_result fail PROTOCOL_ERROR
case "$cb_record" in NFSHomeDirectory:*) cb_home=${cb_record#NFSHomeDirectory:} ;; *) cb_result fail PROTOCOL_ERROR ;; esac
cb_home="${cb_home#"${cb_home%%[![:space:]]*}"}"
cb_path_valid "$cb_home" && [ -d "$cb_home" ] || cb_result fail PROTOCOL_ERROR
cb_home=${cb_home%/}
cb_state="$cb_home/.campaign-board"
# Open the directory itself without following a link before touching its mode.
/usr/bin/perl -MFcntl=:DEFAULT,:mode -e '
    umask 0077;
    my $dir = shift;
    if (!lstat($dir)) { mkdir($dir, 0700) or exit 2; }
    sysopen(my $fh, $dir, O_RDONLY|O_NOFOLLOW|O_NONBLOCK) or exit 2;
    my @st = stat($fh);
    exit 2 unless S_ISDIR($st[2]) && $st[4] == $<;
    chmod(0700, $fh) or exit 2;
' "$cb_state" || cb_result fail PROTOCOL_ERROR
fi
cb_marker="$cb_state/clt-requested"
[ ! -L "$cb_marker" ] && { [ ! -e "$cb_marker" ] || { [ -f "$cb_marker" ] && [ -O "$cb_marker" ]; }; } || cb_result fail PROTOCOL_ERROR
trap cb_cleanup EXIT
trap 'cb_result fail PROTOCOL_ERROR' HUP INT TERM

# Never execute Apple's git shim until the selected tools contain git.
cb_clt_probe() {
    cb_selected=$(cb_bound 5 "$cb_xcode" -p) || cb_selected=''
    [ -d "$cb_selected" ] && [ -f "$cb_selected/usr/bin/git" ] || return 1
    cb_bound 5 "$cb_git" --version >/dev/null
}
cb_clt() {
    if cb_bound 5 "$cb_pgrep" -f 'Install Command Line Developer Tools' >/dev/null; then cb_result need-user CLT_INSTALLING; fi
    if cb_clt_probe; then
        if [ -f "$cb_marker" ]; then
            /bin/rm -f "$cb_marker" 2>/dev/null || cb_result fail PROTOCOL_ERROR
            cb_result ok CLT_OK
        fi
        cb_result skip CLT_PRESENT
    fi
    case "$cb_selected" in *.app/Contents/Developer)
        [ ! -f "$cb_selected/usr/bin/git" ] || cb_result need-user CLT_LICENSE ;;
    esac
    /usr/bin/perl -MFcntl=:DEFAULT -MFile::Temp=tempfile -e '
        my ($dir, $file) = @ARGV;
        exit 2 if -l $file || (-e $file && (!-f $file || !-o $file));
        my ($out, $tmp) = tempfile(".clt.XXXXXX", DIR => $dir, UNLINK => 1);
        print $out "requested\n" or exit 2; close $out or exit 2;
        rename($tmp, $file) or exit 2;
    ' "$cb_state" "$cb_marker" || cb_result fail PROTOCOL_ERROR
    cb_bound 15 "$cb_xcode" --install >/dev/null || :
    cb_result need-user CLT_DIALOG
}
cb_wait_probe() {
    while :; do
        if ! cb_bound 5 "$cb_pgrep" -f 'Install Command Line Developer Tools' >/dev/null && cb_clt_probe; then return 0; fi
        /bin/sleep 5
    done
}

cb_git_env() {
    /usr/bin/env -i PATH="$PATH" HOME="$cb_home" TMPDIR="$cb_state" LANG=C CURL_SSL_BACKEND=secure-transport \
        GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 \
        GIT_NO_REPLACE_OBJECTS=1 "$@"
}
cb_git_run() {
    cb_git_env "$cb_git" -c core.hooksPath=/dev/null -c protocol.allow=never -c protocol.https.allow=always \
        -c credential.helper= -c init.templateDir= -c core.fsmonitor=false ${cb_test_git[@]+"${cb_test_git[@]}"} "$@"
}
cb_clean_head() {
    # The index is deliberately never read: its flags and entries are mutable.
    cb_git_env /usr/bin/perl -MFcntl=:mode -MFile::Find -MFile::Temp=tempfile -MIPC::Open2 -MIO::Handle -e '
        use strict; use warnings;
        # A failed child can leave $? == 1; reserve exit 1 for explicit mismatches.
        $SIG{__DIE__} = sub { exit 2 };
        my ($git, $root, $sha) = @ARGV;
        chdir $root or exit 1;
        exit 1 unless -d ".git" && !-l ".git" && -f ".git/config" && !-l ".git/config";
        my @git = ($git, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
            "-c", "core.attributesFile=/dev/null", "-c", "core.excludesFile=/dev/null");
        sub capture {
            open my $in, "-|", @git, @_ or die "git";
            local $/; my $out = <$in>; close $in or die "git";
            return $out // "";
        }
        my $config = capture("config", "--file", ".git/config", "--no-includes", "--list", "-z");
        for (split /\0/, $config) {
            my ($key, $value) = split /\n/, $_, 2;
            exit 1 if $key =~ /\A(?:core\.(?:worktree|bare|fsmonitor|hookspath)|include.*)\z/i;
            if ($key =~ /\Aextensions\./i) {
                exit 1 unless defined($value) &&
                    ((lc($key) eq "extensions.refstorage" && $value =~ /\A(?:files|reftable)\z/) ||
                     (lc($key) eq "extensions.objectformat" && $value eq "sha1"));
            }
        }
        exit 1 unless capture("rev-parse", "HEAD") eq "$sha\n";
        my (%tracked, %parents, @hashes);
        my ($paths, $paths_name) = tempfile("verify-paths.XXXXXX", TMPDIR => 1, UNLINK => 1);
        unlink($paths_name) or die "unlink paths";
        for (split /\0/, capture("ls-tree", "-r", "-z", $sha)) {
            /\A(100644|100755) blob ([0-9a-f]{40})\t(.+)\z/s or exit 1;
            my ($mode, $hash, $file) = ($1, $2, $3);
            exit 1 if $file =~ m{(?:\A|/)(?:\.\.?|\.git)(?:/|\z)} || $file =~ m{\A/};
            my @parts = split m{/}, $file; pop @parts;
            my $parent = ".";
            for (@parts) { $parent .= "/$_"; exit 1 unless -d $parent && !-l $parent; $parents{substr($parent, 2)} = 1; }
            my @st = lstat $file;
            exit 1 unless @st && S_ISREG($st[2]);
            exit 1 unless (($st[2] & 0111) ? "100755" : "100644") eq $mode;
            # Git accepts C-quoted paths, including newline and non-ASCII bytes.
            my $quoted = $file;
            $quoted =~ s/([^\x20-\x21\x23-\x5b\x5d-\x7e])/sprintf("\\%03o", ord($1))/ge;
            print $paths "\"$quoted\"\n" or die "paths";
            push @hashes, $hash;
            $tracked{$file} = 1;
        }
        seek($paths, 0, 0) or die "paths";
        my $hash_pid = open(my $hashed, "-|"); defined $hash_pid or die "hash";
        if (!$hash_pid) {
            open STDIN, "<&", $paths or die "paths";
            exec @git, "hash-object", "--no-filters", "--stdin-paths"; die "hash";
        }
        my @actual = <$hashed>; close $hashed or die "hash"; chomp @actual;
        exit 1 unless join("\n", @actual) eq join("\n", @hashes);
        close $paths or die "paths";
        # One long-lived process lets traversal prune ignored directories.
        $ENV{GIT_FLUSH} = "1";
        my $ignore_pid = open2(my $ignored_out, my $ignored_in, @git,
            "check-ignore", "--no-index", "--verbose", "--non-matching", "--stdin", "-z");
        $ignored_in->autoflush(1);
        sub ignored {
            my ($file) = @_;
            print $ignored_in "$file\0" or die "ignore";
            local $/ = "\0";
            my @fields;
            for (1..4) { my $field = <$ignored_out>; defined $field or die "ignore"; chomp $field; push @fields, $field; }
            my ($source, $line, $pattern, $matched) = @fields;
            die "ignore" unless $matched eq $file;
            # Neither .git/info/exclude nor untracked .gitignore files are authority.
            return $tracked{$source} && length($pattern) && $pattern !~ /\A!/;
        }
        # Traverse actual files, including staged additions hidden by the index.
        # Prune ignored directories such as node_modules without reading their contents.
        find({no_chdir => 1, wanted => sub {
            my $file = $File::Find::name; $file =~ s{\A\./}{};
            if ($file eq ".git") { $File::Find::prune = 1; return; }
            if (-d $file && !-l $file) {
                $File::Find::prune = 1 if $file ne "." && !$parents{$file} && ignored($file);
                return;
            }
            return if $tracked{$file};
            exit 1 unless ignored($file);
        }}, ".");
        close $ignored_in or die "ignore"; close $ignored_out or die "ignore";
        waitpid($ignore_pid, 0); die "ignore" unless $? == 0 || $? == 256;
    ' "$cb_git" "$1" "$cb_sha"
}
cb_clone_body() {
    cb_git_run clone --no-checkout --no-local -- "$cb_url" "$cb_temp" >/dev/null || return 1
    cb_git_run -C "$cb_temp" checkout --detach "$cb_sha" >/dev/null || return 1
    # A normal clone writes core.bare=false; remove it before strict reuse checks.
    cb_git_run -C "$cb_temp" config --unset core.bare || return 1
    cb_clean_head "$cb_temp"; local cb_verify_rc=$?
    case "$cb_verify_rc" in 0) ;; 1) return 3 ;; *) return 2 ;; esac
    # Darwin renameatx_np(AT_FDCWD, ..., RENAME_EXCL) atomically refuses an
    # existing destination, including a directory or symlink racing this call.
    # Constants are from the macOS SDK sys/syscall.h, sys/stdio.h and sys/fcntl.h.
    /usr/bin/perl -e 'my ($from, $to) = @ARGV; exit(syscall(488, -2, $from, -2, $to, 4) == 0 ? 0 : 1)' "$cb_temp" "$cb_target"
}

# Curl writes to an exclusively created descriptor, never to a destination path.
# Publication replaces only a regular owned file and never follows a link.
cb_download() {
    local cb_curl
    cb_curl=$(cb_tool CURL /usr/bin/curl) || return 1
    /usr/bin/env -i PATH="$PATH" HOME="$cb_home" CURL_SSL_BACKEND=secure-transport \
        /usr/bin/perl -MFcntl=:DEFAULT,:mode -MFile::Temp=tempfile -MDigest::SHA -MIO::Handle -e '
        use strict; use warnings;
        my ($dir, $name, $url, $hash, $curl, $bootstrap, $repo, $sha, $local, $local_bootstrap) = @ARGV;
        umask 0077; alarm 150;
        sysopen(my $directory, $dir, O_RDONLY|O_NOFOLLOW|O_NONBLOCK) or exit 1;
        my @ds = stat($directory);
        exit 1 unless S_ISDIR($ds[2]) && $ds[4] == $< && ($ds[2] & 0777) == 0700;
        chdir $directory or exit 1;
        sub local_file {
            my ($path) = @_;
            exit 1 unless $path =~ m{\A\Q$dir\E/[^/]+\z};
            sysopen(my $in, $path, O_RDONLY|O_NOFOLLOW|O_NONBLOCK) or exit 1;
            my @st = stat($in);
            exit 1 unless S_ISREG($st[2]) && $st[4] == $< && $st[3] == 1 && $st[7] <= 1048576;
            return $in;
        }
        sub safe {
            my @st = lstat $name;
            return !@st || (S_ISREG($st[2]) && $st[4] == $< && $st[3] == 1);
        }
        exit 1 unless safe();
        my ($out, $tmp) = tempfile(".download.XXXXXX", DIR => ".", UNLINK => 1);
        if (length $local) {
            my $in = local_file($local);
            my $running = local_file($local_bootstrap);
            # The caller executes these exact verified-object bytes.
            sysopen(my $executing, $bootstrap, O_RDONLY|O_NOFOLLOW|O_NONBLOCK) or exit 1;
            my @running = stat($running); my @executing = stat($executing);
            exit 1 unless $running[0] == $executing[0] && $running[1] == $executing[1];
            close $executing or exit 1;
            local $/; my $body = <$in>;
            print $out $body or exit 1;
            close $in or exit 1; close $running or exit 1;
        } else {
        my $pid = fork(); defined $pid or exit 1;
        if (!$pid) {
            open STDOUT, ">&", $out or exit 1;
            exec $curl, "-q", "-fsS", "--proto", "=https", "--connect-timeout", "15",
                "--max-time", "120", "--retry", "0", "--max-filesize", "1048576", $url;
            exit 1;
        }
        waitpid($pid, 0); exit 1 unless $? == 0;
        }
        exit 1 if -s $out > 1048576;
        seek($out, 0, 0) or exit 1;
        if ($name eq "INSTALL-WITH-CLAUDE.md" || length $local) {
            local $/; my $body = <$out>;
            my $start = "<!-- BEGIN MAC ENTRY SHA256 -->", my $end = "<!-- END MAC ENTRY SHA256 -->";
            exit 1 unless (() = $body =~ /\Q$start\E/g) == 1 && (() = $body =~ /\Q$end\E/g) == 1;
            exit 1 unless $body =~ /\Q$start\E\n```text\n([a-f0-9]{64})  install\/mac\/bootstrap.sh\n```\n\Q$end\E/;
            my $pinned = $1;
            my $running;
            if (length $local) { $running = local_file($local_bootstrap); }
            else { open $running, "<", $bootstrap or exit 1; }
            exit 1 unless Digest::SHA->new(256)->addfile($running)->hexdigest eq $pinned;
            close $running or exit 1;
            my $normalized = $body;
            $normalized =~ s/\Q$start\E.*?\Q$end\E/<!-- MAC ENTRY SHA256 PLACEHOLDER -->/s;
            exit 1 unless Digest::SHA::sha256_hex($normalized) eq $hash;
            # Record only the validated invocation, after verifying the downloaded guide.
            $body =~ s/\Q$end\E/repository: $repo\nsha: $sha\n$end/;
            seek($out, 0, 0) or exit 1;
            truncate($out, 0) or exit 1;
            print $out $body or exit 1;
        } else { exit 1 unless Digest::SHA->new(256)->addfile($out)->hexdigest eq $hash; }
        $out->flush or exit 1; $out->sync or exit 1;
        close $out or exit 1;
        exit 1 unless safe();
        rename($tmp, $name) or exit 1;
        # Directory sync is not supported on every filesystem.
        $directory->sync;
    ' "$cb_state" "$1" "https://raw.githubusercontent.com/$cb_repo/$cb_sha/$2" "$3" "$cb_curl" "$cb_bootstrap_path" "$cb_repo" "$cb_sha" "$cb_local_guide" "$cb_local_bootstrap"
}

cb_bootstrap_path="$(CDPATH= cd -- "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/$(/usr/bin/basename -- "${BASH_SOURCE[0]}")"
cb_limits || cb_result fail BOOTSTRAP_ARGUMENTS
case "$cb_command" in
    prepare) cb_result ok PREPARE_OK ;;
    save-instructions-local)
        cb_bound 160 cb_download saved.md unused "$CB_INSTALL_SHA256" || cb_result fail DOWNLOAD_FAILED
        cb_result ok INSTRUCTIONS_SAVED ;;
    save-instructions)
        cb_bound 160 cb_download INSTALL-WITH-CLAUDE.md INSTALL-WITH-CLAUDE.md "$CB_INSTALL_SHA256" || cb_result fail DOWNLOAD_FAILED
        cb_result ok INSTRUCTIONS_SAVED ;;
    check)
        cb_bound 160 cb_download check-mac.sh install/check/check-mac.sh "$CB_CHECK_SHA256" || cb_result fail DOWNLOAD_FAILED
        cb_check_output=$(cb_bound 400 /bin/bash "$cb_state/check-mac.sh"); cb_rc=$?
        printf '%s\n' "$cb_check_output"
        case "$cb_rc:$cb_check_output" in
            0:*'@@board step=check status=ok code=CHECK_OK') cb_result ok CHECK_OK ;;
            0:*'@@board step=check status=ok code=CHECK_NOTES') cb_result ok CHECK_NOTES ;;
            20:*'@@board step=check status=fail code=CHECK_RED') cb_result fail CHECK_RED ;;
            *) cb_result fail PROTOCOL_ERROR ;;
        esac ;;
    clt) cb_clt ;;
    wait-clt)
        if cb_bound "$cb_wait_seconds" cb_wait_probe >/dev/null; then
            /bin/rm -f "$cb_marker" 2>/dev/null || cb_result fail PROTOCOL_ERROR
            cb_result ok CLT_OK
        fi
        cb_result running WORKER_RUNNING ;;
    clone)
        cb_target="$cb_home/campaign-board"
        # Even a direct clone invocation must not trigger the missing-tools shim.
        cb_clt_probe || cb_result need-user CLT_MISSING
        if [ -e "$cb_target" ] || [ -L "$cb_target" ]; then
            [ ! -L "$cb_target" ] || cb_result need-user CLONE_FOLDER_EXISTS
            cb_bound "$cb_verify_seconds" cb_clean_head "$cb_target" >/dev/null; cb_rc=$?
            case "$cb_rc" in
                0) cb_result skip CLONE_PRESENT ;;
                1) cb_result need-user CLONE_FOLDER_EXISTS ;;
                *) cb_result fail CLONE_FAILED ;;
            esac
        fi
        cb_temp=$(/usr/bin/mktemp -d "$cb_home/.campaign-board-clone-XXXXXXXX" 2>/dev/null) || cb_result fail CLONE_FAILED
        cb_bound "$cb_clone_seconds" cb_clone_body >/dev/null; cb_rc=$?
        case "$cb_rc" in
            0) cb_temp=''; cb_result ok CLONE_OK ;;
            3) cb_result fail CLONE_MISMATCH ;;
            *) cb_result fail CLONE_FAILED ;;
        esac ;;
esac
