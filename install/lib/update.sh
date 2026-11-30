# Mac release updates. Load all functions before checkout can replace this file.
source "$cb_board_root/install/mac/ops.sh" || return 2
source "$cb_board_root/install/lib/install-state.sh" || return 2

cb_update_git() {
    cb_mac_native_bound 300 /usr/bin/env -i ${cb_update_env[@]+"${cb_update_env[@]}"} "$cb_git" \
        --no-optional-locks --no-replace-objects -C "$cb_board_root" \
        -c core.hooksPath=/dev/null -c protocol.allow=never \
        -c core.fsmonitor=false -c core.askPass= \
        -c http.sslVerify=true -c http.proxy= -c http.curloptResolve= \
        -c core.alternateRefsCommand= -c core.attributesFile=/dev/null \
        -c maintenance.auto=false -c gc.auto=0 \
        -c protocol.https.allow=always -c credential.helper= \
        -c fetch.fsckObjects=true -c http.followRedirects=false \
        -c fetch.recurseSubmodules=false -c submodule.recurse=false \
        ${cb_update_transport[@]+"${cb_update_transport[@]}"} "$@" 3>&- 4>&- 5>&- 6>&-
}

# Inspect both scopes without following includes before worktree or network
# operations. Even the worktreeConfig extension is outside the strict allowlist.
cb_update_config() {
    local cb_keys cb_worktree cb_extra cb_rc cb_key cb_fetch cb_fetch_count=0
    local cb_allowed='^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode)|extensions\.objectformat|remote\.origin\.(url|fetch)|branch\..+\.(remote|merge))$'
    cb_keys=$(cb_update_git config --local --no-includes --name-only --list) || return 1
    cb_worktree=$(cb_update_git config --local --no-includes --bool --get extensions.worktreeConfig); cb_rc=$?
    [ "$cb_rc" -le 1 ] || return 1
    if [ "$cb_worktree" = true ]; then
        cb_extra=$(cb_update_git config --worktree --no-includes --name-only --list) || return 1
        cb_keys="$cb_keys
$cb_extra"
    fi
    while IFS= read -r cb_key; do
        [ -n "$cb_key" ] || continue
        [[ $cb_key =~ $cb_allowed ]] || return 1
        if [ "$cb_key" = remote.origin.fetch ]; then
            cb_fetch_count=$((cb_fetch_count + 1))
            [ "$cb_fetch_count" -eq 1 ] || return 1
            # Preserve trailing newlines so only the exact single value passes.
            cb_fetch=$(cb_update_git config --local --no-includes --get-all remote.origin.fetch && printf '.') || return 1
            [ "$cb_fetch" = $'+refs/heads/*:refs/remotes/origin/*\n.' ] || return 1
        fi
    done <<< "$cb_keys"
}

# Compare canonical decimal components as strings, avoiding integer overflow.
# Blank input has no version; leading-zero components are not release versions.
cb_update_newest() {
    /usr/bin/perl -e '
        use strict; use warnings;
        sub parts { return $_[0] =~ /\Amac-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\z/; }
        sub compare {
            my @a = parts($a); my @b = parts($b);
            for (0..2) { my $c = length($a[$_]) <=> length($b[$_]) || $a[$_] cmp $b[$_]; return $c if $c; }
            return 0;
        }
        my @tags = grep { scalar(parts($_)) } map { chomp; $_ } <STDIN>;
        @tags = sort { compare() } @tags;
        print "$tags[-1]\n" if @tags;
    '
}

cb_update_idle() {
    local cb_force=no cb_node_seconds=20
    # Adapt only presentation inside cb_update_run's subshell. cb_stop owns
    # the active-run scan, identity checks, signals and bounded port probe.
    cb_ops_result() {
        case "$2" in
            STOP_NOT_RUNNING) return 0 ;;
            STOP_OK) cb_update_stopped=yes; cb_note update.stopped ;;
            STOP_RUN_ACTIVE) cb_mac_result update need-user UPDATE_RUN_ACTIVE ;;
            STOP_BUSY|STOP_PORT_BUSY) cb_mac_result update fail UPDATE_STOP_FAILED ;;
            *) return 2 ;;
        esac
    }
    # Call in this shell so its server lock lasts through release recording.
    cb_stop
}

# Keep this helper in memory: checkout may replace its on-disk source.
cb_update_pin() { /usr/bin/perl -e "$cb_update_pin_source" -- "$1" "$cb_state" "${@:2}"; }
cb_update_pause() {
    [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${CAMPAIGN_BOARD_UPDATE_POINT-}" = "$1" ] || return 0
    local cb_hook=${CAMPAIGN_BOARD_UPDATE_PAUSE-} cb_until=$((SECONDS + 60))
    [ -n "$cb_hook" ] || return 0
    : > "$cb_hook.ready" || return 2
    while [ ! -f "$cb_hook.resume" ]; do
        [ "$SECONDS" -lt "$cb_until" ] || return 2
        /bin/sleep 0.02
    done
}
cb_update_stage_pin() {
    local cb_coordinates cb_pin_env=()
    cb_coordinates=$(cb_update_pin repo) || return 1
    cb_pin_repo=${cb_coordinates%%$'\n'*}
    cb_pin_dir=$(/usr/bin/mktemp -d "$cb_state/.update-pin.XXXXXXXX") || return 1
    cb_update_git show "$cb_target:INSTALL-WITH-CLAUDE.md" > "$cb_pin_dir/guide.md" &&
        cb_update_git show "$cb_target:install/mac/bootstrap.sh" > "$cb_pin_dir/bootstrap.sh" || return 1
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ]; then
        cb_pin_env=(CAMPAIGN_BOARD_TEST=1)
    fi
    # Local mode needs no account queries, tools, network or inherited environment.
    /usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin ${cb_pin_env[@]+"${cb_pin_env[@]}"} \
        /bin/bash "$cb_pin_dir/bootstrap.sh" "$cb_pin_repo" "$cb_target" save-instructions-local \
        "$cb_pin_dir/guide.md" "$cb_pin_dir/bootstrap.sh" >/dev/null 3>&- 4>&- 5>&- 6>&-
}

# Run the exact bootstrap a resumed conversation would verify and execute.
# The caller supplies freshly staged commit bytes, never a checkout executable.
cb_update_verify() {
    local cb_expected=$1 cb_bootstrap=$2 cb_repo cb_output cb_name cb_verify_status cb_verify_env=()
    cb_repo=$(cb_update_pin verify-bootstrap "$cb_expected" "$cb_bootstrap") || return 1
    [ "$cb_board_root" = "$cb_account_home/campaign-board" ] && [ -d "$cb_board_root" ] &&
        [ ! -L "$cb_board_root" ] || return 1
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ]; then
        cb_verify_env=(CAMPAIGN_BOARD_TEST=1)
        for cb_name in CAMPAIGN_BOARD_DSCL CAMPAIGN_BOARD_ID CAMPAIGN_BOARD_XCODE_SELECT CAMPAIGN_BOARD_GIT CAMPAIGN_BOARD_VERIFY_SECONDS; do
            [ "${!cb_name+x}" != x ] || cb_verify_env[${#cb_verify_env[@]}]="$cb_name=${!cb_name}"
        done
    fi
    cb_output=$(/usr/bin/env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin ${cb_verify_env[@]+"${cb_verify_env[@]}"} \
        /bin/bash "$cb_bootstrap" "$cb_repo" "$cb_expected" clone 3>&- 4>&- 5>&- 6>&-); cb_verify_status=$?
    # Require exactly one protocol line, in final position, with no extra fields.
    printf '%s\n' "$cb_output" | /usr/bin/perl -e '
        my $status = shift;
        local $/; my $out = <STDIN>;
        exit 1 unless (() = $out =~ /^\@\@board[^\n]*$/mg) == 1;
        # The frozen bootstrap maps its clean-head bound timeout to CLONE_FAILED.
        exit 75 if $status == 20 && $out =~ /(?:\A|\n)\@\@board step=bootstrap-clone status=fail code=CLONE_FAILED\n\z/;
        exit($status == 0 && $out =~ /(?:\A|\n)\@\@board step=bootstrap-clone status=skip code=CLONE_PRESENT\n\z/ ? 0 : 1);
    ' "$cb_verify_status"
}

cb_update_verify_previous() {
    local cb_previous_dir cb_verify_rc=1
    cb_previous_dir=$(/usr/bin/mktemp -d "$cb_state/.update-pin.XXXXXXXX") || return 1
    if cb_update_git show "$cb_previous:install/mac/bootstrap.sh" > "$cb_previous_dir/bootstrap.sh"; then
        cb_update_verify "$cb_previous" "$cb_previous_dir/bootstrap.sh"; cb_verify_rc=$?
        if [ "$cb_verify_rc" -eq 75 ]; then
            cb_update_verify "$cb_previous" "$cb_previous_dir/bootstrap.sh"; cb_verify_rc=$?
        fi
    fi
    /bin/rm -rf -- "$cb_previous_dir"
    return "$cb_verify_rc"
}

cb_update_main() {
    local LC_ALL=C
    local cb_pin_dir='' cb_pin_repo cb_pending='' cb_pin_failure=UPDATE_CHECKOUT_FAILED cb_update_stopped=no cb_update_recorded=no
    local cb_origin cb_effective cb_top cb_previous cb_changes cb_count cb_tags cb_current cb_latest cb_target cb_after cb_repo cb_file cb_step_name cb_rc cb_rollback
    local cb_origin_re='^https://github\.com/[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}(\.git)?$'
    # Keep the startup reservation separate from phase worker liveness locks.
    # Hold it through checkout and release recording in cb_update_run's shell.
    (umask 077; : >> "$cb_state/update-start.lock") || return 2
    /bin/chmod 600 "$cb_state/update-start.lock" || return 2
    exec 3>>"$cb_state/update-start.lock" || return 2
    cb__flock_fd 3 0; cb_rc=$?
    if [ "$cb_rc" -eq 30 ]; then cb_mac_result update need-user UPDATE_BUSY; return $?; fi
    [ "$cb_rc" -eq 0 ] || return 2
    cb_top=$(cb_update_git rev-parse --show-toplevel) && [ "$cb_top" = "$cb_board_root" ] || {
        cb_mac_result update fail UPDATE_NOT_A_RELEASE; return $?
    }
    cb_update_config || { cb_mac_result update need-user UPDATE_GIT_CONFIG; return $?; }
    cb_origin=$(cb_update_git config --local --no-includes --get-all remote.origin.url) || {
        cb_mac_result update fail UPDATE_NOT_A_RELEASE; return $?
    }
    if [[ $cb_origin =~ $cb_origin_re ]]; then
        cb_repo=${cb_origin##*/}; cb_repo=${cb_repo%.git}
        case "$cb_repo" in ''|.|..) cb_mac_result update fail UPDATE_NOT_A_RELEASE; return $? ;; esac
    elif [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ -n "${CAMPAIGN_BOARD_UPDATE_FILE_ORIGIN-}" ] &&
        [ "$cb_origin" = "$CAMPAIGN_BOARD_UPDATE_FILE_ORIGIN" ] && [[ $cb_origin == file:///* ]]; then
        cb_update_transport=(-c protocol.file.allow=always)
    else cb_mac_result update fail UPDATE_NOT_A_RELEASE; return $?; fi
    # Local insteadOf rules must not redirect an approved origin elsewhere.
    cb_effective=$(cb_update_git remote get-url --all origin) && [ "$cb_effective" = "$cb_origin" ] || {
        cb_mac_result update fail UPDATE_NOT_A_RELEASE; return $?
    }
    cb_previous=$(cb_update_git rev-parse --verify HEAD) || return 2
    if [ -e "$cb_state/update.pending-pin" ] || [ -L "$cb_state/update.pending-pin" ]; then
        cb_pending=$(cb_update_pin read) || { cb_mac_result update fail UPDATE_PIN_FAILED; return $?; }
        local cb_pending_lines=()
        while IFS= read -r cb_file; do cb_pending_lines[${#cb_pending_lines[@]}]=$cb_file; done <<< "$cb_pending"
        cb_target=${cb_pending_lines[1]} cb_latest=${cb_pending_lines[2]}
        cb_pin_dir="$cb_state/${cb_pending_lines[3]}"
        [ "$cb_previous" = "${cb_pending_lines[0]}" ] || [ "$cb_previous" = "$cb_target" ] || {
            cb_mac_result update fail UPDATE_PIN_FAILED; return $?
        }
        if [ "$cb_previous" = "$cb_target" ] && cb_update_pin recorded "$cb_board_root" "$cb_target"; then
            cb_update_recorded=yes
        fi
        cb_previous=${cb_pending_lines[0]}
        # State alone cannot authorize a release or a downgrade.
        cb_after=$(cb_update_git rev-parse --verify "refs/campaign-board/release/$cb_latest^{commit}") &&
            [ "$cb_after" = "$cb_target" ] &&
            cb_update_git merge-base --is-ancestor "$cb_previous" "$cb_target" || {
                cb_mac_result update fail UPDATE_PIN_FAILED; return $?
            }
        if [ "${cb_pending_lines[4]}" = yes ]; then cb_update_stopped=yes; cb_note update.stopped || return 2; fi
    fi
    cb_update_clean || return $?
    if [ -z "$cb_pending" ]; then
    if ! cb_update_git fetch --no-tags --prune --refmap= origin '+refs/tags/mac-v*:refs/campaign-board/release/mac-v*'; then
        cb_mac_result update fail UPDATE_FETCH_FAILED; return $?
    fi
    cb_tags=$(cb_update_git for-each-ref --format='%(refname:strip=3)' refs/campaign-board/release/) &&
        cb_latest=$(printf '%s\n' "$cb_tags" | cb_update_newest) || return 2
    cb_tags=$(cb_update_git for-each-ref --points-at HEAD --format='%(refname:strip=3)' refs/campaign-board/release/) &&
        cb_current=$(printf '%s\n' "$cb_tags" | cb_update_newest) || return 2
    # Put the current tag last so numerically equal versions cannot move HEAD.
    if [ -z "$cb_latest" ] || { [ -n "$cb_current" ] &&
        [ "$(printf '%s\n' "$cb_latest" "$cb_current" | cb_update_newest)" = "$cb_current" ]; }; then
        cb_mac_result update skip UPDATE_CURRENT; return $?
    fi
    cb_target=$(cb_update_git rev-parse --verify "refs/campaign-board/release/$cb_latest^{commit}") || return 2
    cb_update_git merge-base --is-ancestor HEAD "$cb_target"; cb_rc=$?
    if [ "$cb_rc" -eq 1 ]; then cb_mac_result update need-user UPDATE_NOT_DESCENDANT; return $?; fi
    [ "$cb_rc" -eq 0 ] || return 2
    fi
    # No new step can start while the exclusive startup reservation is held.
    # Existing workers remain visible through their own phase locks.
    for cb_file in "$cb_state/phases/"*.lock; do
        [ -e "$cb_file" ] || [ -L "$cb_file" ] || continue
        cb_step_name=${cb_file##*/}; cb_step_name=${cb_step_name%.lock}
        [ "$cb_step_name" != update ] && cb_valid_step "$cb_step_name" || continue
        cb_lock_probe "$cb_step_name"; cb_rc=$?
        if [ "$cb_rc" -eq 30 ]; then cb_mac_result update need-user UPDATE_BUSY; return $?; fi
        [ "$cb_rc" -eq 0 ] || return 2
    done
    cb_update_idle || return $?
    # The server lock excludes new launchers. Independently probe for one
    # already running doctor with its startup lock and no server record yet.
    /usr/bin/perl -MFcntl=:flock -e '
        open(my $f, "<", $ARGV[0]) or exit($!{ENOENT} ? 0 : 2);
        flock($f, LOCK_EX|LOCK_NB) or exit(($!{EWOULDBLOCK} || $!{EAGAIN}) ? 30 : 2);
    ' "$cb_state/starting.lock"; cb_rc=$?
    if [ "$cb_rc" -eq 30 ]; then cb_mac_result update need-user UPDATE_BUSY; return $?; fi
    [ "$cb_rc" -eq 0 ] || return 2
    cb_update_clean || return $?
    if [ -z "$cb_pending" ]; then
        if ! cb_update_stage_pin; then
            [ -z "$cb_pin_dir" ] || /bin/rm -rf -- "$cb_pin_dir"
            cb_mac_result update fail UPDATE_PIN_FAILED; return $?
        fi
        if ! cb_update_pin prepare "${cb_pin_dir##*/}" "$cb_previous" "$cb_target" "$cb_latest" "$cb_update_stopped"; then
            # If publication reached the journal, retain it for verified recovery.
            [ -f "$cb_state/update.pending-pin" ] || /bin/rm -rf -- "$cb_pin_dir"
            cb_mac_result update fail UPDATE_PIN_FAILED; return $?
        fi
    fi
    cb_update_pause before-recovery-guide || return 2
    # A journal may precede its guide, or survive restoration of the S guide.
    # Republish its validated two-pin copy before every checkout using it.
    if [ "$cb_update_recorded" != yes ]; then
        cb_update_pin recover || { cb_mac_result update fail UPDATE_PIN_FAILED; return $?; }
    fi
    cb_update_pause before-checkout || return 2
    if [ "$cb_update_recorded" = yes ] || cb_update_git checkout --detach --no-overwrite-ignore "$cb_target"; then
        # Re-read T through hardened Git after checkout, including
        # on recovery. Never run a working-tree bootstrap or a previously staged executable.
        local cb_original_pin_dir=$cb_pin_dir
        if cb_update_stage_pin && /usr/bin/cmp -s "$cb_pin_dir/saved.md" "$cb_original_pin_dir/saved.md"; then
            if cb_update_verify "$cb_target" "$cb_pin_dir/bootstrap.sh"; then
                /bin/rm -rf -- "$cb_pin_dir"
                cb_pin_dir=$cb_original_pin_dir
                cb_update_pause before-publish || return 2
                if cb_update_pin publish; then
                    cb_update_pause after-publish || return 2
                    if cb_record_attempt='' cb_install_record update; then
                        cb_update_pause after-record || return 2
                        cb_update_pin clear || printf 'journal cleanup failed after successful release recording\n' >&2
                        cb_note update.version "name=$cb_latest" && cb_note update.next || return 2
                        cb_mac_result update ok UPDATE_OK; return $?
                    fi
                else
                    cb_pin_failure=UPDATE_PIN_FAILED
                fi
            fi
        else
            cb_pin_failure=UPDATE_PIN_FAILED
        fi
        [ "$cb_pin_dir" = "$cb_original_pin_dir" ] || /bin/rm -rf -- "$cb_pin_dir"
        cb_pin_dir=$cb_original_pin_dir
    fi
    if [ "$cb_update_recorded" = yes ]; then
        cb_mac_result update fail "$cb_pin_failure"; return $?
    fi
    # Publication may already have replaced the two-pin guide with T alone.
    # Never move HEAD back to S until recovery instructions are safely published.
    cb_update_pin recover || { cb_mac_result update fail UPDATE_PIN_FAILED; return $?; }
    cb_update_pause before-rollback || return 2
    cb_update_git checkout --detach --no-overwrite-ignore "$cb_previous"; cb_rollback=$?
    cb_after=$(cb_update_git rev-parse --verify HEAD) || cb_after=unknown
    if [ "$cb_rollback" -eq 0 ] && cb_update_verify_previous; then
        cb_update_pause after-rollback-checkout || return 2
        cb_update_pin rollback || { cb_mac_result update fail UPDATE_PIN_FAILED; return $?; }
        cb_update_pause after-rollback || return 2
        cb_update_pin clear || { cb_mac_result update fail UPDATE_PIN_FAILED; return $?; }
        printf 'rollback verified: HEAD=%s\n' "$cb_after" >&2
    else
        printf 'rollback failed: checkout=%s expected=%s HEAD=%s\n' "$cb_rollback" "$cb_previous" "$cb_after" >&2
        cb_mac_result update fail UPDATE_ROLLBACK_INCOMPLETE; return $?
    fi
    if [ "$cb_pin_failure" = UPDATE_PIN_FAILED ]; then cb_mac_result update fail UPDATE_PIN_FAILED;
    else cb_mac_result update fail UPDATE_CHECKOUT_FAILED; fi
}

cb_update_clean() {
    local cb_changes cb_count
    cb_changes=$(cb_update_git status --porcelain --untracked-files=no) || return 2
    if [ -n "$cb_changes" ]; then
        cb_count=$(printf '%s\n' "$cb_changes" | /usr/bin/awk 'END {print NR}') || return 2
        cb_note update.changes "count=$cb_count" || return 2
        cb_mac_result update need-user UPDATE_LOCAL_CHANGES; return $?
    fi
}

cb_update_run() (
    umask 077
    local cb_update_pin_source
    cb_update_pin_source=$(/bin/cat "$cb_board_root/install/lib/update-pin.pl") || return 2
    local cb_state cb_account_home cb_git cb_name cb_rc cb_log
    local cb_update_env=() cb_update_transport=(-c protocol.file.allow=never)
    local cb_tools cb_node_dir cb_node_version cb_node_platform cb_uv_target
    local cb_server_pid cb_server_started cb_server_port cb_server_digest cb_server_root
    # Only saved CA settings may enter Git, never inherited Git or proxy settings.
    unset CURL_CA_BUNDLE SSL_CERT_FILE NODE_EXTRA_CA_CERTS npm_config_cafile REQUESTS_CA_BUNDLE GIT_SSL_CAINFO
    cb_state=$(cb_home) && cb_account_home=$(cb_tools_account_home) || return 2
    # Shared matches board.sh start/wait/status and excludes uninstall's
    # exclusive gate. Acquire before cb_mac_init can recreate removed state.
    cb_maintenance_lock shared; cb_rc=$?
    if [ "$cb_rc" -eq 30 ]; then
        # No note writes are allowed before owning the gate; removal may have
        # already deleted phases. Render the catalog message without state.
        CB_NOTE_STEP='' cb_message ops.uninstall_in_progress || return 2
        cb_line update need-user UNINSTALL_IN_PROGRESS || return 2
        return 10
    fi
    [ "$cb_rc" -eq 0 ] || return 2
    cb_mac_init && cb_git=$(cb_mac_tool GIT /usr/bin/git) || return 2
    cb_update_env=("PATH=/usr/bin:/bin:/usr/sbin:/sbin" "HOME=$cb_account_home" "TMPDIR=${TMPDIR:-/tmp}" "LANG=C"
        "CURL_SSL_BACKEND=secure-transport" "GIT_CONFIG_NOSYSTEM=1" "GIT_CONFIG_GLOBAL=/dev/null" "GIT_TERMINAL_PROMPT=0" "GIT_NO_REPLACE_OBJECTS=1")
    for cb_name in CURL_CA_BUNDLE SSL_CERT_FILE NODE_EXTRA_CA_CERTS npm_config_cafile REQUESTS_CA_BUNDLE GIT_SSL_CAINFO; do
        [ -z "${!cb_name-}" ] || cb_update_env[${#cb_update_env[@]}]="$cb_name=${!cb_name}"
    done
    # Keep Git diagnostics in private logs, never in buyer-facing notes.
    cb_log="$cb_state/logs/update-git.log"
    [ ! -L "$cb_log" ] || return 2
    : >> "$cb_log" && /bin/chmod 600 "$cb_log" || return 2
    cb_update_main 2>>"$cb_log"; cb_rc=$?
    if [ "$cb_rc" -eq 2 ]; then
        cb_mac_result update fail PROTOCOL_ERROR
        return 20
    fi
    return "$cb_rc"
)
