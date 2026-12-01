# Mac setup helpers. Bash 3.2; user-facing text lives in the message catalog.
source "$(/usr/bin/dirname "${BASH_SOURCE[0]}")/tools.sh" || return 2

cb_mac_tool() {
    local cb_override="CAMPAIGN_BOARD_$1"
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ -n "${!cb_override-}" ]; then
        cb_tools_path "${!cb_override}" || return 2
        printf '%s\n' "${!cb_override}"
    else printf '%s\n' "$2"; fi
}

cb_mac_message() {
    local cb_key="install.mac.$1"
    cb_message "$cb_key"
}

cb_mac_result() {
    local cb_notice_result=0
    cb_mac_message "$3" 2>/dev/null || cb_notice_result=2
    cb_line "$1" "$2" "$3" || return 2
    [ "$cb_notice_result" -eq 0 ] || return 2
    case "$2" in ok|skip) return 0 ;; need-user) return 10 ;; *) return 20 ;; esac
}

cb_mac_init() {
    umask 077
    cb_state=$(cb_home) || return 2
    /bin/mkdir -p "$cb_state/logs" || return 2
    /bin/chmod 700 "$cb_state" "$cb_state/logs" || return 2
    if [ -f "$cb_state/env" ]; then
        local cb_expected=$cb_state
        source "$cb_state/env" || return 2
        [ "$(cb_home)" = "$cb_expected" ] || return 2
        cb_state=$cb_expected
    fi
}

# Atomic rewrite of one owned block, serialized against other setup commands.
# Input is fixed generated shell, never command output or authentication JSON.
cb_mac_env_block() {
    [ "$#" -eq 2 ] || return 2
    case "$1" in ca|claude) ;; *) return 2 ;; esac
    /usr/bin/perl -MFcntl=:flock -MFile::Temp=tempfile -e '
        use strict; use warnings;
        my ($dir, $block, $body) = @ARGV;
        umask 0077;
        open my $lock, ">>", "$dir/env.lock" or exit 2;
        alarm 5; flock($lock, LOCK_EX) or exit 2; alarm 0;
        my $file = "$dir/env";
        exit 2 if -l $file;
        my $text = "export PATH=/usr/bin:/bin:/usr/sbin:/sbin\n";
        if (-e $file) { open my $in, "<", $file or exit 2; local $/; $text = <$in>; close $in; }
        my $begin = "# BEGIN campaign-board $block";
        my $end = "# END campaign-board $block";
        $text =~ s/^\Q$begin\E\n.*?^\Q$end\E\n?//msg;
        $text .= "\n" if length($text) && $text !~ /\n\z/;
        $text .= "$begin\n$body\n$end\n" if length $body;
        my ($out, $tmp) = tempfile(".env.XXXXXX", DIR => $dir, UNLINK => 1);
        chmod 0600, $tmp or exit 2;
        print $out $text or exit 2; close $out or exit 2;
        rename $tmp, $file or exit 2;
    ' "$cb_state" "$1" "$2"
}

cb_mac_quote() { local LC_ALL=C; printf '%q' "$1"; }
cb_mac_version_ge() {
    [[ $1 =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] && [[ $2 =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] || return 1
    /usr/bin/awk -v version="$1" -v minimum="$2" 'BEGIN {
        split(version,v,"."); split(minimum,m,".");
        for(i=1;i<=3;i++) {if(v[i]+0>m[i]+0) exit 0; if(v[i]+0<m[i]+0) exit 1} exit 0
    }'
}
cb_mac_rule() { cb_tools_json "$1" "$cb_board_root/install/rules.json"; }

# Only the listed resource checks may become warnings on hosted Mac runners.
cb_mac_ci_softens() {
    local cb_count cb_index=0 cb_item
    [ "$(/usr/bin/uname -s)" = Darwin ] && [ "${CAMPAIGN_BOARD_CI_RUNNER-}" = 1 ] &&
        [ "${RUNNER_ENVIRONMENT-}" = github-hosted ] || return 1
    cb_count=$(cb_mac_rule ciRunner.softens) || return 1
    [[ $cb_count =~ ^[0-9]+$ ]] || return 1
    while [ "$cb_index" -lt "$cb_count" ]; do
        cb_item=$(cb_mac_rule "ciRunner.softens.$cb_index") || return 1
        [ "$cb_item" != "$1" ] || return 0
        cb_index=$((cb_index + 1))
    done
    return 1
}

# Single native tools in workers retain the worker process group and lock fd.
cb_mac_native_bound() { /usr/bin/perl -e 'alarm shift; exec @ARGV; exit 2' "$@"; }

# Foreground only: bound descendants and capture pipes, including CLI wrappers.
cb_mac_foreground_bound() (
    local cb_seconds=$1 cb_pid cb_watch cb_rc
    shift
    set -m
    "$@" 2>/dev/null & cb_pid=$!
    ( /bin/sleep "$cb_seconds"; kill -KILL -- "-$cb_pid" 2>/dev/null || : ) >/dev/null 2>&1 & cb_watch=$!
    wait "$cb_pid" 2>/dev/null; cb_rc=$?
    kill -KILL -- "-$cb_pid" 2>/dev/null || :
    kill -KILL -- "-$cb_watch" 2>/dev/null || :
    wait "$cb_watch" 2>/dev/null || :
    return "$cb_rc"
) 2>/dev/null
