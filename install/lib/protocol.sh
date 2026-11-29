# Shared worker protocol. Source this file with bash 3.2 or later.
# Functions return except the documented worker signal termination path.
cb_protocol_dir=$(CDPATH= cd -- "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")" && pwd -P) || return 2

cb_home() {
    local cb_user cb_base cb_record LC_ALL=C
    if [ "${CAMPAIGN_BOARD_STATE_DIR+x}" = x ]; then
        case "$CAMPAIGN_BOARD_STATE_DIR/" in
            *[[:cntrl:]]*|*/../*) return 2 ;;
        esac
        case "$CAMPAIGN_BOARD_STATE_DIR" in
            /*) printf '%s\n' "$CAMPAIGN_BOARD_STATE_DIR"; return 0 ;;
            *) return 2 ;;
        esac
    fi
    cb_user=$(/usr/bin/id -un) || return 2
    case "$(/usr/bin/uname -s)" in
        Darwin)
            cb_record=$(/usr/bin/dscl . -read /"Users/$cb_user" NFSHomeDirectory) || return 2
            cb_base=$(cb__dscl_home "$cb_record") || return 2 ;;
        Linux)
            cb_record=$(/usr/bin/getent passwd "$cb_user") || return 2
            cb_base=$(printf '%s\n' "$cb_record" | /usr/bin/awk -F: 'NF == 7 {print $6}') || return 2 ;;
        *) return 2 ;;
    esac
    case "$cb_base" in /*) printf '%s/.campaign-board\n' "${cb_base%/}" ;; *) return 2 ;; esac
}

cb__dscl_home() {
    local cb_value
    case "${1-}" in NFSHomeDirectory:*) cb_value=${1#NFSHomeDirectory:} ;; *) return 2 ;; esac
    cb_value="${cb_value#"${cb_value%%[![:space:]]*}"}"
    case "$cb_value" in /*) printf '%s\n' "$cb_value" ;; *) return 2 ;; esac
}

cb_valid_step() {
    local LC_ALL=C cb_re='^[a-z0-9][a-z0-9-]{0,39}$'
    [ "$#" -eq 1 ] && [[ $1 =~ $cb_re ]]
}

cb_valid_code() {
    local LC_ALL=C cb_re='^[A-Z][A-Z0-9_]{0,39}$'
    [ "$#" -eq 1 ] && [[ $1 =~ $cb_re ]]
}

cb_valid_attempt() {
    local LC_ALL=C cb_re='^[a-f0-9]{32}$'
    [ "$#" -eq 1 ] && [[ $1 =~ $cb_re ]]
}

cb_line() {
    [ "$#" -eq 3 ] || [ "$#" -eq 4 ] || return 2
    cb_valid_step "$1" && cb_valid_code "$3" || return 2
    case "$2" in start|ok|skip|need-user|fail|running|lost) ;; *) return 2 ;; esac
    if [ "$#" -eq 4 ]; then
        cb_valid_attempt "$4" || return 2
        printf '@@board step=%s status=%s code=%s attempt=%s\n' "$1" "$2" "$3" "$4"
    else
        printf '@@board step=%s status=%s code=%s\n' "$1" "$2" "$3"
    fi
}

cb__valid_line() {
    local LC_ALL=C cb_re='^@@board step=[a-z0-9][a-z0-9-]{0,39} status=(start|ok|skip|need-user|fail|running|lost) code=[A-Z][A-Z0-9_]{0,39}( attempt=[a-f0-9]{32})?$'
    [ "$#" -eq 1 ] && [[ $1 =~ $cb_re ]]
}

# Catalog-only notices. Worker context is passed explicitly to each step.
# Never evaluate note contents as shell code or copy arbitrary log output.
cb__notes() {
    local cb_root=''
    if [ "$1" != render ]; then cb_root=$(cb_home) || return 2; fi
    /usr/bin/perl -MJSON::PP -MFcntl=:flock -MFile::Temp=tempfile -e '
        use strict; use warnings;
        my ($mode, $root, $catalog, $step, $attempt, @args) = @ARGV;
        umask 0077;
        sub read_file {
            open my $in, "<", $_[0] or die "read";
            my $limit = $_[1] // 65536;
            my $text = "";
            while (1) {
                my $count = read($in, my $chunk, $limit + 1 - length($text));
                die "read" unless defined $count;
                last unless $count;
                $text .= $chunk;
                die "size" if length($text) > $limit;
            }
            close $in or die "close";
            return $text;
        }
        eval {
            my $messages = decode_json(read_file($catalog, 1048576));
            sub render {
                my ($messages, @fields) = @_;
                my $key = shift @fields;
                die "key" unless defined($key) && $key =~ /\A[A-Za-z0-9_.-]{1,160}\z/ &&
                    exists($messages->{$key}) && defined($messages->{$key}) && !ref($messages->{$key});
                my $text = $messages->{$key};
                my %values;
                for (@fields) {
                    die "value" unless /\A([A-Za-z][A-Za-z0-9_]{0,39})=([A-Za-z0-9_.:\/+\-]{1,200})\z/;
                    my ($name, $value) = ($1, $2);
                    die "placeholder" if exists($values{$name}) || index($text, "{$name}") < 0;
                    $values{$name} = $value;
                }
                $text =~ s/\{([A-Za-z][A-Za-z0-9_]*)\}/exists($values{$1}) ? $values{$1} : die "missing"/ge;
                die "line" if $text =~ /[\r\n\x00-\x1f\x7f]/;
                return "$text\n";
            }
            binmode STDOUT, ":encoding(UTF-8)";
            if ($mode eq "render") { print render($messages, @args); exit 0; }
            die "context" unless $step =~ /\A[a-z0-9][a-z0-9-]{0,39}\z/ && $attempt =~ /\A[a-f0-9]{32}\z/;
            my $file = "$root/phases/$step.notes";
            my $current = "$root/phases/$step.current";
            my $lock;
            if ($mode eq "write") {
                open $lock, ">>", "$file.lock" or die "lock";
                alarm 2; flock($lock, LOCK_EX) or die "lock"; alarm 0;
            }
            my $id = read_file($current); chomp $id;
            if ($id ne $attempt) { exit 0 if $mode eq "read"; die "stale"; }
            my @records;
            if (-e $file) {
                die "symlink" if -l $file;
                my @lines = split /\n/, read_file($file);
                my $saved = shift @lines;
                @records = @lines if defined($saved) && $saved eq $attempt;
            }
            if ($mode eq "write") {
                my $line = render($messages, @args);
                push @records, join(" ", @args);
                die "count" if @records > 128;
                my $body = join("\n", $attempt, @records) . "\n";
                die "size" if length($body) > 65536;
                my ($out, $tmp) = tempfile(".$step.notes.XXXXXX", DIR => "$root/phases", UNLINK => 1);
                chmod 0600, $tmp or die "mode";
                print $out $body or die "write"; close $out or die "close";
                rename $tmp, $file or die "rename";
                print $line;
            } elsif ($mode eq "read") {
                die "count" if @records > 128;
                my $text = join "", map { render($messages, split / /, $_) } @records;
                my $check = read_file($current); chomp $check;
                print $text if $check eq $attempt;
            } else { die "mode"; }
        };
        exit($@ ? 2 : 0);
    ' "$1" "$cb_root" "$cb_protocol_dir/../messages-he.json" "$2" "$3" "${@:4}" || return 2
}

cb_note() {
    [ "$#" -ge 1 ] || return 2
    cb__notes write "${CB_NOTE_STEP-}" "${CB_NOTE_ATTEMPT-}" "$@"
}

cb_message() {
    if [ -n "${CB_NOTE_STEP-}" ]; then cb_note "$@"
    else cb__notes render '' '' "$@"; fi
}

cb_print_notes() {
    [ "$#" -eq 2 ] && cb_valid_step "$1" && cb_valid_attempt "$2" || return 2
    local cb_root
    cb_root=$(cb_home) || return 2
    [ -e "$cb_root/phases/$1.notes" ] || return 0
    cb__notes read "$1" "$2"
}

cb_new_attempt() {
    local cb_id
    cb_id=$(/usr/bin/od -An -N16 -tx1 /dev/urandom | /usr/bin/tr -d ' \n') || return 2
    cb_valid_attempt "$cb_id" || return 2
    printf '%s\n' "$cb_id"
}

cb_now() { /bin/date -u '+%Y-%m-%dT%H:%M:%SZ'; }

cb_proc_started() {
    local LC_ALL=C cb_value cb_re='^[1-9][0-9]*$' cb_proc=/proc cb_boot cb_ticks
    [ "$#" -eq 1 ] && [[ $1 =~ $cb_re ]] || return 2
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ -n "${CAMPAIGN_BOARD_PROC_ROOT-}" ]; then
        cb_proc=$CAMPAIGN_BOARD_PROC_ROOT
    fi
    if [ "$(/usr/bin/uname -s)" = Linux ] || [ "$cb_proc" != /proc ]; then
        cb_boot=$(/bin/cat "$cb_proc/sys/kernel/random/boot_id" 2>/dev/null) || return 1
        cb_value=$(/bin/cat "$cb_proc/$1/stat" 2>/dev/null) || return 1
        case "$cb_value" in *') '*) cb_value=${cb_value##*) } ;; *) return 1 ;; esac
        cb_ticks=$(printf '%s\n' "$cb_value" | /usr/bin/awk 'NF >= 20 {print $20}') || return 1
        cb_re='^[0-9]+$'
        [ -n "$cb_boot" ] && [[ $cb_ticks =~ $cb_re ]] || return 1
        printf 'start=%s:%s\n' "$cb_boot" "$cb_ticks"
        return 0
    fi
    cb_value=$(LC_ALL=C TZ=UTC0 /bin/ps -o lstart= -p "$1" 2>/dev/null) || return 1
    cb_value="${cb_value#"${cb_value%%[![:space:]]*}"}"
    cb_value="${cb_value%"${cb_value##*[![:space:]]}"}"
    [ -n "$cb_value" ] || return 1
    printf '%s\n' "$cb_value"
}

cb_alive() {
    local cb_actual cb_state cb_proc=/proc cb_re='^[1-9][0-9]*$'
    [ "$#" -eq 2 ] && [ -n "$2" ] && [[ $1 =~ $cb_re ]] || return 1
    # errno, not translated diagnostic text, distinguishes EPERM from ESRCH.
    /usr/bin/perl -MErrno=EPERM -e 'exit((kill(0, $ARGV[0]) || $! == EPERM) ? 0 : 1)' "$1" || return 1
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ -n "${CAMPAIGN_BOARD_PROC_ROOT-}" ]; then cb_proc=$CAMPAIGN_BOARD_PROC_ROOT; fi
    if [ "$(/usr/bin/uname -s)" = Linux ] || [ "$cb_proc" != /proc ]; then
        cb_state=$(/bin/cat "$cb_proc/$1/stat" 2>/dev/null) || cb_state=''
        cb_state=${cb_state##*) }
        case "$cb_state" in Z\ *|X\ *) return 1 ;; esac
    else
        cb_state=$(LC_ALL=C /bin/ps -o stat= -p "$1" 2>/dev/null) || cb_state=''
        case "$cb_state" in *Z*) return 1 ;; esac
    fi
    cb_actual=$(cb_proc_started "$1") || return 0
    [ -z "$cb_actual" ] || [ "$cb_actual" = "$2" ]
}

cb__valid_time() {
    local LC_ALL=C cb_re='^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?Z$'
    local cb_year cb_month cb_day cb_days=31
    [ "${1-}" = null ] && return 0
    [[ ${1-} =~ $cb_re ]] || return 2
    cb_year=$((10#${1:0:4})); cb_month=$((10#${1:5:2})); cb_day=$((10#${1:8:2}))
    case "$cb_month" in
        4|6|9|11) cb_days=30 ;;
        2)
            cb_days=28
            if (( cb_year % 4 == 0 && (cb_year % 100 != 0 || cb_year % 400 == 0) )); then cb_days=29; fi ;;
    esac
    [ "$cb_day" -le "$cb_days" ]
}

cb__valid_status() {
    local cb_re='^(null|0|-?[1-9][0-9]*)$'
    [ "$#" -eq 6 ] || return 2
    cb_valid_attempt "$1" || return 2
    case "$2" in running|ok|fail|need-user|lost) ;; *) return 2 ;; esac
    [[ $3 =~ $cb_re ]] && cb__valid_time "$4" && cb__valid_time "$5" || return 2
    [ -z "$6" ] || cb__valid_line "$6" || return 2
    return 0
}

cb_write_status() {
    [ "$#" -eq 7 ] || return 2
    cb_valid_step "$1" && cb__valid_status "$2" "$3" "$4" "$5" "$6" "$7" || return 2
    local cb_root cb_tmp cb_last cb_start cb_end
    cb_root=$(cb_home) || return 2
    /bin/mkdir -p "$cb_root/phases" || return 2
    cb_tmp=$(/usr/bin/mktemp "$cb_root/phases/.$1.status.XXXXXX") || return 2
    cb_last=${7//\\/\\\\}; cb_last=${cb_last//\"/\\\"}
    cb_start=null; cb_end=null
    [ "$5" = null ] || cb_start="\"$5\""
    [ "$6" = null ] || cb_end="\"$6\""
    if printf '{\n  "attempt": "%s",\n  "status": "%s",\n  "exitCode": %s,\n  "startedAt": %s,\n  "endedAt": %s,\n  "last": "%s"\n}\n' \
        "$2" "$3" "$4" "$cb_start" "$cb_end" "$cb_last" > "$cb_tmp" &&
        /bin/mv -f "$cb_tmp" "$cb_root/phases/$1.json"; then return 0; fi
    /bin/rm -f "$cb_tmp"
    return 2
}

# Internal loaders fill caller-local cb_s_* / cb_o_* variables from one snapshot.
cb__load_status() {
    local cb_root cb_data cb_re
    cb_root=$(cb_home) || return 2
    cb_data=$(/bin/cat "$cb_root/phases/$1.json" 2>/dev/null) || return 2
    cb_re=$'^\\{\n  "attempt": "([^"\\]*)",\n  "status": "([^"\\]*)",\n  "exitCode": (null|0|-?[1-9][0-9]*),\n  "startedAt": (null|"[0-9][^"]*"),\n  "endedAt": (null|"[0-9][^"]*"),\n  "last": "([^"\\]*)"\n\\}$'
    [[ $cb_data =~ $cb_re ]] || return 2
    cb_s_attempt=${BASH_REMATCH[1]}; cb_s_status=${BASH_REMATCH[2]}; cb_s_exit=${BASH_REMATCH[3]}
    cb_s_start=${BASH_REMATCH[4]}; cb_s_end=${BASH_REMATCH[5]}; cb_s_last=${BASH_REMATCH[6]}
    cb_s_start=${cb_s_start#\"}; cb_s_start=${cb_s_start%\"}
    cb_s_end=${cb_s_end#\"}; cb_s_end=${cb_s_end%\"}
    cb__valid_status "$cb_s_attempt" "$cb_s_status" "$cb_s_exit" "$cb_s_start" "$cb_s_end" "$cb_s_last"
}

cb_read_status_field() {
    [ "$#" -eq 2 ] && cb_valid_step "$1" || return 2
    local cb_s_attempt cb_s_status cb_s_exit cb_s_start cb_s_end cb_s_last
    cb__load_status "$1" || return 2
    case "$2" in
        attempt) printf '%s\n' "$cb_s_attempt" ;;
        status) printf '%s\n' "$cb_s_status" ;;
        exitCode) printf '%s\n' "$cb_s_exit" ;;
        startedAt) printf '%s\n' "$cb_s_start" ;;
        endedAt) printf '%s\n' "$cb_s_end" ;;
        last) printf '%s\n' "$cb_s_last" ;;
        *) return 2 ;;
    esac
}

cb_set_current() {
    [ "$#" -eq 2 ] && cb_valid_step "$1" && cb_valid_attempt "$2" || return 2
    local cb_root cb_tmp
    cb_root=$(cb_home) || return 2
    /bin/mkdir -p "$cb_root/phases" || return 2
    cb_tmp=$(/usr/bin/mktemp "$cb_root/phases/.$1.current.XXXXXX") || return 2
    if printf '%s\n' "$2" > "$cb_tmp" && /bin/mv -f "$cb_tmp" "$cb_root/phases/$1.current"; then return 0; fi
    /bin/rm -f "$cb_tmp"
    return 2
}

cb_get_current() {
    [ "$#" -eq 1 ] && cb_valid_step "$1" || return 2
    local cb_root cb_id
    cb_root=$(cb_home) || return 2
    cb_id=$(/bin/cat "$cb_root/phases/$1.current" 2>/dev/null) || return 2
    cb_valid_attempt "$cb_id" || return 2
    printf '%s\n' "$cb_id"
}

# Fds 3 (Mac startup reservation), 7 (state writer's step lock), 8 (mutex),
# and 9 (worker lock) are reserved.
# Never unlink a lock file or explicitly LOCK_UN: descendants share fd 9.
cb__flock_fd() {
    /usr/bin/perl -MFcntl=:flock -e '
        my ($fd, $bound) = @ARGV;
        open(my $f, ">&=", $fd) or exit 2;
        if ($bound == 0) {
            flock($f, LOCK_EX|LOCK_NB) or exit(($!{EWOULDBLOCK} || $!{EAGAIN}) ? 30 : 2);
        } else {
            $SIG{ALRM} = sub { exit 30 };
            alarm($bound);
            flock($f, LOCK_EX) or exit 2;
            alarm(0);
        }
    ' "$1" "$2"
}

cb_lock_acquire() {
    local cb_re='^[1-9][0-9]*$' cb_root cb_result
    [ "$#" -eq 3 ] && cb_valid_step "$1" && cb_valid_attempt "$2" && [[ $3 =~ $cb_re ]] || return 2
    cb_root=$(cb_home) || return 2
    /bin/mkdir -p "$cb_root/phases" || return 2
    (umask 077; : >> "$cb_root/phases/$1.lock") || return 2
    /bin/chmod 600 "$cb_root/phases/$1.lock" || return 2
    exec 9>>"$cb_root/phases/$1.lock" || return 2
    if cb__flock_fd 9 2; then
        cb_lock_step=$1; cb_lock_attempt=$2
        return 0
    else cb_result=$?; exec 9>&-; return "$cb_result"; fi
}

cb_lock_release() {
    [ "$#" -eq 2 ] && cb_valid_step "$1" && cb_valid_attempt "$2" || return 2
    [ "${cb_lock_step-}" = "$1" ] && [ "${cb_lock_attempt-}" = "$2" ] || return 30
    exec 9>&-
    cb_lock_step=''; cb_lock_attempt=''
}

# Probe uses an independent open description, never the worker descriptor.
# Return 0 free (including absent), 30 held, 2 I/O failure.
cb_lock_probe() {
    [ "$#" -eq 1 ] && cb_valid_step "$1" || return 2
    local cb_root
    cb_root=$(cb_home) || return 2
    /usr/bin/perl -MFcntl=:flock -e '
        open(my $f, "<", $ARGV[0]) or exit($!{ENOENT} ? 0 : 2);
        flock($f, LOCK_EX|LOCK_NB) or exit(($!{EWOULDBLOCK} || $!{EAGAIN}) ? 30 : 2);
    ' "$cb_root/phases/$1.lock"
}

# State writers reserve the step lock independently of the worker's fd 9.
# Call only under the state mutex, and retain fd 7 through the state write.
cb__state_lock_acquire() {
    local cb_root cb_result
    cb_root=$(cb_home) || return 2
    (umask 077; : >> "$cb_root/phases/$1.lock") || return 2
    /bin/chmod 600 "$cb_root/phases/$1.lock" || return 2
    exec 7>>"$cb_root/phases/$1.lock" || return 2
    if cb__flock_fd 7 0; then return 0
    else cb_result=$?; exec 7>&-; return "$cb_result"; fi
}

cb__state_lock_release() { exec 7>&-; }

cb__mutex_acquire() {
    local cb_root cb_result cb_re='^[0-9]+$'
    [ "$#" -eq 2 ] && cb_valid_step "$1" && [[ $2 =~ $cb_re ]] || return 2
    cb_root=$(cb_home) || return 2
    /bin/mkdir -p "$cb_root/phases" || return 2
    (umask 077; : >> "$cb_root/phases/$1.mutex") || return 2
    /bin/chmod 600 "$cb_root/phases/$1.mutex" || return 2
    exec 8>>"$cb_root/phases/$1.mutex" || return 2
    if cb__flock_fd 8 "$2"; then cb_mutex_step=$1; return 0
    else cb_result=$?; exec 8>&-; return "$cb_result"; fi
}

cb__mutex_release() { exec 8>&-; cb_mutex_step=''; }

cb__write_owner() {
    local cb_tmp cb_re='^[1-9][0-9]*$'
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${CAMPAIGN_BOARD_FAIL_OWNER-}" = 1 ]; then return 2; fi
    [ -z "${cb_worker_pgid-}" ] || [[ $cb_worker_pgid =~ $cb_re ]] || return 2
    cb_tmp=$(/usr/bin/mktemp "$1/phases/.$2.owner.XXXXXX") || return 2
    if { printf 'attempt=%s\npid=%s\nstarted=%s\n' "$3" "$4" "$5" &&
        { [ -z "${cb_worker_pgid-}" ] || printf 'pgid=%s\n' "$cb_worker_pgid"; }; } > "$cb_tmp" &&
        /bin/mv -f "$cb_tmp" "$1/phases/$2.owner"; then return 0; fi
    /bin/rm -f "$cb_tmp"
    return 2
}

# Mac diagnostics share wait's budget, including their nested helper calls.
# Status/start have no wait deadline and use the same read-only operations.
cb__running_op() {
    if [ -n "${cb_deadline-}" ]; then cb__wait_op "$@"
    else "$@"; fi
}

cb__running_line() {
    local cb_running_code=WORKER_RUNNING
    if declare -F cb_platform_running_code >/dev/null; then
        cb_running_code=$(cb_platform_running_code "$1" "${2-}") || cb_running_code=WORKER_RUNNING
    fi
    if [ -n "${2-}" ]; then cb_line "$1" running "$cb_running_code" "$2"
    else cb_line "$1" running "$cb_running_code"; fi
}

# Call in the launcher shell, not a command substitution. The launcher's
# worker MUST close inherited fd 8; prepare keeps the mutex until commit.
cb_start_prepare() {
    [ "$#" -eq 1 ] && cb_valid_step "$1" || return 2
    local cb_result cb_id=''
    cb_start_step=$1; cb_start_attempt=''
    if cb__mutex_acquire "$1" "${cb_start_bound-20}"; then :; else
        cb_result=$?
        if [ "$cb_result" -eq 30 ]; then
            cb_id=$(cb_get_current "$1") || cb_id=''
            cb__running_line "$1" "$cb_id"
        fi
        return "$cb_result"
    fi
    if cb__state_lock_acquire "$1"; then :; else
        cb_result=$?
        cb_id=$(cb_get_current "$1") || cb_id=''
        cb__mutex_release
        [ "$cb_result" -ne 30 ] || cb__running_line "$1" "$cb_id"
        return "$cb_result"
    fi
    # An absent, unreadable, or invalid current is replaced under both locks.
    cb_start_attempt=$(cb_new_attempt) && cb_set_current "$1" "$cb_start_attempt" || {
        cb_start_attempt=''; cb__state_lock_release; cb__mutex_release; return 2;
    }
    cb__state_lock_release
    cb_start_deadline=$((SECONDS + 20))
}

cb_start_commit() {
    [ "$#" -eq 0 ] && [ -n "${cb_start_attempt-}" ] && [ "${cb_mutex_step-}" = "${cb_start_step-}" ] || return 2
    local cb_s_attempt cb_s_status cb_s_exit cb_s_start cb_s_end cb_s_last cb_last cb_ended cb_result=20
    while [ "$SECONDS" -lt "$cb_start_deadline" ]; do
        if cb__load_status "$cb_start_step" && [ "$cb_s_attempt" = "$cb_start_attempt" ] && [ "$cb_s_status" = running ]; then
            cb__mutex_release
            cb_line "$cb_start_step" start WORKER_STARTED "$cb_start_attempt"
            return 0
        fi
        /bin/sleep 0.05
    done
    if cb__state_lock_acquire "$cb_start_step"; then :; else
        cb_result=$?
        cb__mutex_release
        [ "$cb_result" -ne 30 ] || cb__running_line "$cb_start_step" "$cb_start_attempt"
        return "$cb_result"
    fi
    cb_last=$(cb_line "$cb_start_step" fail WORKER_START "$cb_start_attempt") && cb_ended=$(cb_now) &&
        cb_write_status "$cb_start_step" "$cb_start_attempt" fail 20 null "$cb_ended" "$cb_last" || cb_result=2
    cb__state_lock_release
    cb__mutex_release
    [ "$cb_result" -ne 20 ] || printf '%s\n' "$cb_last"
    return "$cb_result"
}

# Each operation, including operations inside the lost transition, checks the
# deadline. The two-second reserve covers an in-flight local file operation.
cb__wait_op() {
    [ "$SECONDS" -lt "$cb_deadline" ] || return 30
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ -n "${CAMPAIGN_BOARD_HELPER_DELAY-}" ]; then
        /bin/sleep "$CAMPAIGN_BOARD_HELPER_DELAY"
    fi
    [ "$SECONDS" -lt "$cb_deadline" ] || return 30
    "$@"
}

cb__wait_cache_notes() {
    local cb_next_notes
    cb_next_notes=$(cb__wait_op cb_print_notes "$cb_step" "$cb_id") || return $?
    cb_notes=$cb_next_notes
}

cb__wait_snapshot() {
    local cb_check cb_probe cb_result cb_missing=no cb_now_value cb_last cb_start=null
    cb_id=$(cb__wait_op cb_get_current "$cb_step") || {
        cb_result=$?
        [ "$cb_result" -ne 30 ] || return 30
        cb_line "$cb_step" fail WORKER_LOST; return 20
    }
    if [ "$cb_notes_attempt" != "$cb_id" ]; then
        cb_notes=''; cb_notes_attempt=$cb_id
    fi
    if cb__wait_op cb__load_status "$cb_step"; then
        if [ "$cb_s_attempt" = "$cb_id" ]; then
            case "$cb_s_status" in
                ok|fail|need-user|lost)
                    cb_check=$(cb__wait_op cb_get_current "$cb_step") || return $?
                    [ "$cb_check" = "$cb_id" ] || return 30
                    if [ -z "$cb_s_last" ]; then cb_line "$cb_step" fail STEP_NO_RESULT "$cb_id"; return 20; fi
                    cb_note_result=0
                    cb__wait_cache_notes || cb_note_result=$?
                    [ "$cb_note_result" -ne 30 ] || return 30
                    [ -z "$cb_notes" ] || printf '%s\n' "$cb_notes"
                    printf '%s\n' "$cb_s_last"
                    [ "$cb_note_result" -eq 0 ] || return 2
                    case "$cb_s_status" in ok) return 0 ;; need-user) return 10 ;; *) return 20 ;; esac ;;
            esac
        fi
    else [ "$?" -ne 30 ] || return 30; fi
    if cb__wait_cache_notes; then :; else
        cb_note_result=$?
        [ "$cb_note_result" -ne 30 ] || return 30
        cb_line "$cb_step" running "$cb_running_code" "$cb_id"
        return 2
    fi
    if cb__wait_op cb_lock_probe "$cb_step"; then :; else
        cb_probe=$?
        if [ "$cb_probe" -eq 30 ] && declare -F cb_platform_running_code >/dev/null; then
            cb_running_code=$(cb__wait_op cb_platform_running_code "$cb_step" "$cb_id") || cb_running_code=WORKER_RUNNING
        fi
        return "$cb_probe"
    fi
    [ "$SECONDS" -lt "$cb_deadline" ] || return 30
    # Recompute the remaining wait after the delay hook, inside this operation.
    cb__wait_op cb__wait_mutex || return $?
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ -n "${CAMPAIGN_BOARD_WAIT_PAUSE-}" ] && [ "$cb_paused" = no ]; then
        cb_paused=yes
        : > "$CAMPAIGN_BOARD_WAIT_PAUSE.ready"
        while [ ! -f "$CAMPAIGN_BOARD_WAIT_PAUSE.resume" ] && [ "$SECONDS" -lt "$cb_deadline" ]; do /bin/sleep 0.02; done
    fi
    cb__wait_op cb__state_lock_acquire "$cb_step" || return $?
    cb_state_locked=yes
    cb_check=$(cb__wait_op cb_get_current "$cb_step") || return $?
    [ "$cb_check" = "$cb_id" ] || return 30
    if cb__wait_op cb__load_status "$cb_step"; then
        if [ "$cb_s_attempt" = "$cb_id" ]; then
            [ "$cb_s_status" = running ] || return 30
            cb_start=$cb_s_start
            cb_missing=yes
        else
            # Current was rechecked under both locks: this record is superseded.
            cb_missing=yes
        fi
    else
        [ "$?" -ne 30 ] || return 30
        [ -e "$cb_root/phases/$cb_step.json" ] || cb_missing=yes
    fi
    if [ "$cb_missing" = yes ]; then
        cb_now_value=$(cb__wait_op cb_now) || return $?
        cb_last=$(cb_line "$cb_step" fail WORKER_LOST "$cb_id") || return 2
        cb__wait_op cb_write_status "$cb_step" "$cb_id" lost 20 "$cb_start" "$cb_now_value" "$cb_last" || return $?
    fi
    [ -z "$cb_notes" ] || printf '%s\n' "$cb_notes"
    cb_line "$cb_step" fail WORKER_LOST "$cb_id"
    return 20
}

cb__wait_mutex() { cb__mutex_acquire "$cb_step" "$((cb_deadline - SECONDS))"; }

cb_wait() {
    [ "$#" -ge 1 ] && [ "$#" -le 2 ] && cb_valid_step "$1" || return 2
    local cb_max=${2-110} cb_poll=${CAMPAIGN_BOARD_WAIT_POLL-2} cb_re='^(0|[1-9][0-9]{0,2})$'
    [[ $cb_max =~ $cb_re ]] && [ "$cb_max" -le 110 ] || return 2
    cb_re='^(0\.[1-9][0-9]*|1(\.[0-9]+)?|2(\.0+)?)$'
    [[ $cb_poll =~ $cb_re ]] || return 2
    local cb_running_code=WORKER_RUNNING cb_notes='' cb_notes_attempt='' cb_note_result=0
    local cb_step=$1 cb_root cb_id='' cb_result cb_paused=no cb_sleep cb_remaining cb_state_locked=no
    local cb_s_attempt cb_s_status cb_s_exit cb_s_start cb_s_end cb_s_last cb_mutex_step=''
    local cb_absolute_deadline=$((SECONDS + cb_max))
    local cb_deadline=$((cb_absolute_deadline - 2))
    [ "$cb_max" -gt 2 ] || cb_deadline=$((SECONDS + 1))
    cb_root=$(cb_home) || return 2
    while [ "$SECONDS" -lt "$cb_deadline" ]; do
        if cb__wait_snapshot; then cb_result=0; else cb_result=$?; fi
        if [ "$cb_state_locked" = yes ]; then cb__state_lock_release; cb_state_locked=no; fi
        [ -z "$cb_mutex_step" ] || cb__mutex_release
        [ "$cb_result" -eq 30 ] || return "$cb_result"
        if [ "$cb_running_code" = WORKER_ORPHANED ]; then
            [ -z "$cb_notes" ] || printf '%s\n' "$cb_notes"
            cb_line "$cb_step" running "$cb_running_code" "$cb_id"
            return 30
        fi
        cb_remaining=$((cb_deadline - SECONDS))
        [ "$cb_remaining" -gt 0 ] && [ "$cb_max" -gt 2 ] || break
        cb_sleep=$cb_poll
        # Only whole seconds remain; never sleep past the effective deadline.
        case "$cb_poll" in 2*|1.*) [ "$cb_remaining" -gt 1 ] || cb_sleep=1 ;; esac
        /bin/sleep "$cb_sleep"
    done
    # Only print notes cached during polling; no reads start after the deadline.
    [ -z "$cb_notes" ] || printf '%s\n' "$cb_notes"
    # Never attach a potentially stale attempt to a timeout result.
    cb_line "$cb_step" running "$cb_running_code"
    return 30
}

cb__capture() { /usr/bin/mktemp "$1/logs/.$2.stdout.XXXXXX"; }

cb__worker_cleanup() {
    [ -z "$cb_capture" ] || /bin/rm -f "$cb_capture"
    [ -z "${cb_mutex_step-}" ] || cb__mutex_release
    if [ "$cb_owned" = yes ]; then cb_lock_release "$cb_step" "$cb_attempt"; fi
}

cb__restore_traps() {
    trap - TERM INT HUP
    [ -z "$cb_traps" ] || eval "$cb_traps"
}

cb__worker_has_terminal() {
    local cb_s_attempt cb_s_status cb_s_exit cb_s_start cb_s_end cb_s_last
    cb__load_status "$cb_step" && [ "$cb_s_attempt" = "$cb_attempt" ] || return 1
    case "$cb_s_status" in ok|skip|need-user|fail|lost) return 0 ;; *) return 1 ;; esac
}

cb__worker_terminal() {
    # Keep fd 9 until publication succeeds; a busy mutex is not worker loss.
    local cb_current cb_result=0
    while :; do
        if cb__mutex_acquire "$cb_step" 20; then break; else cb_result=$?; fi
        [ "$cb_result" -eq 30 ] || return 2
        /bin/sleep 0.05
    done
    cb_result=0
    cb_current=$(cb_get_current "$cb_step") || cb_current=''
    if [ "$cb_current" = "$cb_attempt" ]; then
        if ! cb__worker_has_terminal; then
            cb_write_status "$cb_step" "$cb_attempt" "$1" "$2" "$cb_started" "$cb_ended" "$cb_last" || cb_result=2
        else
            cb_result=30
        fi
        # Flag belongs to the publication critical section, including traps.
        [ "$cb_result" -ne 0 ] || cb_terminal=yes
    fi
    cb__mutex_release
    return "$cb_result"
}

cb__worker_signal() {
    cb_pending=$1
    [ "$cb_deferred" = no ] || return 0
    local cb_signal=$cb_pending cb_signal_code
    trap '' TERM INT HUP
    case "$cb_signal" in TERM) cb_signal_code=143 ;; INT) cb_signal_code=130 ;; HUP) cb_signal_code=129 ;; esac
    if [ "${cb_worker_launchd-}" != yes ] && [ -n "$cb_child" ]; then
        cb__stop_tree "$cb_child"; wait "$cb_child" 2>/dev/null || :; cb_child=''
    fi
    if [ "$cb_owned" = yes ] && [ "$cb_terminal" = no ]; then
        cb_last=$(cb_line "$cb_step" fail WORKER_KILLED "$cb_attempt")
        cb_ended=$(cb_now) || cb_ended=null
        cb__worker_terminal fail 20 || :
    fi
    cb__worker_cleanup || :
    cb__restore_traps
    kill -s "$cb_signal" "$cb_self"
    # A caller trap is allowed to return, but this entry helper must not.
    exit "$cb_signal_code"
} 2>/dev/null

cb__check_signal() {
    [ -z "$cb_pending" ] || { cb_deferred=no; cb__worker_signal "$cb_pending"; }
}

cb__worker_body() {
    local cb_line cb_result cb_status cb_code cb_pipe cb_identity cb_current
    cb_current=$(cb_get_current "$cb_step") || return 30
    [ "$cb_current" = "$cb_attempt" ] || return 30
    cb__worker_has_terminal && return 30
    cb__check_signal
    cb_started=$(cb_now) || return 2
    cb__check_signal
    cb_identity=$(cb_proc_started "$cb_self") || cb_identity=unavailable
    cb__check_signal
    cb__write_owner "$cb_root" "$cb_step" "$cb_attempt" "$cb_self" "$cb_identity" || return 2
    cb__check_signal
    /bin/mkdir -p "$cb_root/logs" || return 2
    cb__check_signal
    cb_capture=$(cb__capture "$cb_root" "$cb_step") || return 2
    cb__check_signal
    cb_log="$cb_root/logs/$cb_step-$cb_attempt.log"
    (umask 077; : >> "$cb_log") && /bin/chmod 600 "$cb_log" || return 2
    cb__check_signal
    # Startup acknowledgement is written while the launcher holds the mutex.
    # It cannot take that mutex: commit is waiting for this exact marker.
    cb_write_status "$cb_step" "$cb_attempt" running null "$cb_started" null '' || return 2
    cb__check_signal
    cb__worker_hook before-child
    cb__check_signal
    # Defer cleanup (record signals) until the child PID has been registered.
    # Ignoring signals here would discard them, not queue them, on Bash 3.2.
    (
        trap ':' TERM INT HUP
        [ -z "$cb_pending" ] || return 20
        if CB_NOTE_STEP=$cb_step CB_NOTE_ATTEMPT=$cb_attempt "$@" </dev/null 2>> "$cb_log" | /usr/bin/tee -a "$cb_log" "$cb_capture" >/dev/null; then
            cb_pipe=(${PIPESTATUS[@]+"${PIPESTATUS[@]}"})
        else
            cb_pipe=(${PIPESTATUS[@]+"${PIPESTATUS[@]}"})
        fi
        if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${CAMPAIGN_BOARD_EMPTY_PIPESTATUS-}" = 1 ]; then unset cb_pipe; fi
        if [ "${cb_pipe[1]-20}" -ne 0 ]; then : > "$cb_capture"; return 20; fi
        return "${cb_pipe[0]-20}"
    ) &
    cb__worker_hook spawned
    cb_child=$!
    cb__worker_hook registered
    cb_deferred=no
    cb__check_signal
    if wait "$cb_child"; then cb_result=0; else cb_result=$?; fi
    cb_child=''
    case "$cb_result" in 0) cb_status=ok; cb_code=0 ;; 10) cb_status=need-user; cb_code=10 ;; *) cb_status=fail; cb_code=20 ;; esac
    while IFS= read -r cb_line || [ -n "$cb_line" ]; do
        case "$cb_line" in '@@board'*) cb_last=$cb_line ;; esac
    done < "$cb_capture"
    if ! cb__valid_line "$cb_last"; then
        cb_last=$(cb_line "$cb_step" fail STEP_NO_RESULT "$cb_attempt") || return 2
        cb_status=fail; cb_code=20
    else
        case "$cb_last" in *' attempt='*) ;; *) cb_last="$cb_last attempt=$cb_attempt" ;; esac
        case "$cb_last" in
            "@@board step=$cb_step status="*" attempt=$cb_attempt")
                case "$cb_code:$cb_last" in
                    "0:@@board step=$cb_step status=ok "*|"0:@@board step=$cb_step status=skip "*|"10:@@board step=$cb_step status=need-user "*|"20:@@board step=$cb_step status=fail "*) ;;
                    *) cb_status=mismatch ;;
                esac ;;
            *) cb_status=mismatch ;;
        esac
        if [ "$cb_status" = mismatch ]; then
            cb_last=$(cb_line "$cb_step" fail STEP_RESULT_MISMATCH "$cb_attempt") || return 2
            cb_status=fail; cb_code=20
        fi
    fi
    cb_ended=$(cb_now) || return 2
    # A signal after rename must not replace the already committed result.
    cb_deferred=yes
    cb__worker_terminal "$cb_status" "$cb_code" || return $?
    cb__worker_hook terminal
    cb_deferred=no
    cb__check_signal
    return "$cb_code"
}

# Entry helper: normal/validation paths return; signals terminate this worker
# even if the restored caller trap returns. Real PID also works in subshells.
cb_run_attempt() {
    [ "$#" -ge 4 ] && cb_valid_step "$1" && cb_valid_attempt "$2" && [ "$3" = -- ] && [ -n "$4" ] || return 2
    source "$cb_protocol_dir/worker-signals.sh" || return 2
    local cb_step=$1 cb_attempt=$2 cb_root cb_started=null cb_ended cb_capture='' cb_log cb_last='' cb_child=''
    local cb_traps cb_result cb_pending='' cb_deferred=yes cb_terminal=no cb_owned=no cb_self
    local cb_lock_step='' cb_lock_attempt='' cb_mutex_step=''
    cb_self=${BASHPID-}
    [ -n "$cb_self" ] || cb_self=$(exec /bin/sh -c 'echo $PPID') || return 2
    cb_traps=$(trap -p TERM INT HUP)
    trap 'cb__worker_signal TERM' TERM
    trap 'cb__worker_signal INT' INT
    trap 'cb__worker_signal HUP' HUP
    exec 8>&-
    cb_root=$(cb_home) || { cb__check_signal; cb__restore_traps; return 2; }
    cb__check_signal
    if cb_lock_acquire "$cb_step" "$cb_attempt" "$cb_self"; then
        cb_owned=yes
        cb__check_signal
        shift 3
        if cb__worker_body "$@"; then cb_result=0; else cb_result=$?; fi
    else cb_result=$?; fi
    cb__check_signal
    cb__worker_cleanup || cb_result=2
    cb__restore_traps
    return "$cb_result"
}
