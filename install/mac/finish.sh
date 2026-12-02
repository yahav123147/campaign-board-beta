# Configure, doctor, launcher and first start. Bash 3.2.
source "$cb_board_root/install/mac/claude.sh" || return 2

cb_finish_init() {
    if [ "$(cb_tools_uname -s)" = Linux ]; then cb_tools_linux_env || return 2; fi
    cb_mac_init || return 2
    cb_tools="$cb_state/tools"
    cb_tools_node_path || return 2
    [ -x "$cb_node_dir/bin/node" ] || return 2
    cb_account_home=$(cb_tools_account_home) || return 2
    cb_helper="$cb_board_root/install/lib/finish.mjs"
    # Fixed PATH, not a caller's package manager or Node options. CA values are
    # only those recorded by the installer, never inherited npm configuration.
    local cb_name
    unset CURL_CA_BUNDLE SSL_CERT_FILE NODE_EXTRA_CA_CERTS npm_config_cafile REQUESTS_CA_BUNDLE CAMPAIGN_COUNCIL_CLAUDE_BIN
    [ -f "$cb_state/env" ] || return 2
    # env is generated shell, just as in the worker. Source it after clearing
    # inherited values so only the saved values enter the allowlist.
    source "$cb_state/env" || return 2
    if [ "$cb_node_platform" = linux-x64 ]; then cb_tools_linux_ca; fi
    cb_env=("PATH=$cb_node_dir/bin:/usr/bin:/bin:/usr/sbin:/sbin" "HOME=$cb_account_home" "NPM_CONFIG_UPDATE_NOTIFIER=false" "npm_config_ignore_scripts=true" "npm_config_userconfig=/dev/null" "npm_config_strict_ssl=true")
    for cb_name in TMPDIR CURL_CA_BUNDLE SSL_CERT_FILE NODE_EXTRA_CA_CERTS npm_config_cafile REQUESTS_CA_BUNDLE CAMPAIGN_COUNCIL_CLAUDE_BIN; do
        [ -z "${!cb_name-}" ] || cb_env[${#cb_env[@]}]="$cb_name=${!cb_name}"
    done
    # Claude Code on macOS looks up its login in the Keychain by USER; without
    # it a logged-in buyer reads as logged out. Taken from the account itself,
    # never from the caller's environment.
    # If lookup fails or the name is unexpected, retain the prior environment.
    if cb_name=$(/usr/bin/id -un 2>/dev/null) && [[ $cb_name =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]]; then
        cb_env+=("USER=$cb_name" "LOGNAME=$cb_name")
    fi
    # Keep the existing hosted-runner resource rule through env -i. Standard
    # Apple silicon runners have less memory than the buyer minimum. Both
    # controls are required; ordinary Mac and all Linux environments stay as-is.
    if [ "$cb_tools_system" = Darwin ] && [ "${CAMPAIGN_BOARD_CI_RUNNER-}" = 1 ] &&
        [ "${RUNNER_ENVIRONMENT-}" = github-hosted ]; then
        cb_env+=("CAMPAIGN_BOARD_CI_RUNNER=1" "RUNNER_ENVIRONMENT=github-hosted")
    fi
}

cb_finish_node() { /usr/bin/env -i ${cb_env[@]+"${cb_env[@]}"} "$cb_node_dir/bin/node" "$@"; }

cb_finish_claude_valid() {
    cb_claude_valid_path "${CAMPAIGN_COUNCIL_CLAUDE_BIN-}" || return 2
    if [ "$cb_tools_system" = Linux ]; then
        cb_tools_linux_claude "$CAMPAIGN_COUNCIL_CLAUDE_BIN" "$cb_account_home" || return 2
    fi
}

cb_configure_ready() {
    local cb_state cb_tools cb_node_dir cb_node_version cb_node_platform cb_uv_target cb_account_home cb_helper cb_env=()
    cb_finish_init && cb_finish_node "$cb_helper" configure-present "$cb_board_root"
}

cb_finish_claude_env() {
    # Serialize against configure/reuse/port repair using their existing lock.
    /usr/bin/perl -MFcntl=:DEFAULT,:flock -e '
        umask 0077;
        sysopen(my $lock, shift @ARGV, O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW, 0600) or exit 2;
        my @info = stat($lock); exit 2 unless -f _ && $info[4] == $< && $info[3] == 1;
        alarm 30; flock($lock, LOCK_EX) or exit 2; alarm 0;
        system @ARGV; exit($? == 0 ? 0 : 2);
    ' "$cb_board_root/.campaign-board-configure.lock" /usr/bin/env -i ${cb_env[@]+"${cb_env[@]}"} "$cb_node_dir/bin/node" "$cb_helper" claude-env "$cb_board_root/.env.local" "$CAMPAIGN_COUNCIL_CLAUDE_BIN"
}

cb_configure_result() {
    cb_message "$3" 2>/dev/null || return 2
    cb_line configure "$1" "$2" || return 2
    case "$1" in ok) return 0 ;; need-user) return 10 ;; *) return 20 ;; esac
}

cb_configure() {
    local cb_state cb_tools cb_node_dir cb_node_version cb_node_platform cb_uv_target cb_account_home cb_helper cb_env=()
    local cb_answers=${1-} cb_output cb_rc cb_line_value cb_status=fail cb_code=CONFIGURE_FAILED cb_key=configure.failed
    if cb_finish_init 2>/dev/null && cb_finish_claude_valid &&
        cb_finish_node "$cb_helper" claude-path "$CAMPAIGN_COUNCIL_CLAUDE_BIN" >/dev/null 2>&1; then
        [ -n "$cb_answers" ] || cb_answers="$cb_state/answers.json"
        CDPATH= cd -- "$cb_board_root" || return 2
        if [ ! -e "$cb_answers" ] && [ ! -L "$cb_answers" ] && [ -f "$cb_board_root/.env.local" ]; then
            cb_finish_node "$cb_helper" configure-present "$cb_board_root" >/dev/null 2>&1; cb_rc=$?
            if [ "$cb_rc" -eq 10 ]; then
                cb_status=need-user; cb_code=CONFIGURE_BUSY; cb_key=configure.busy
            elif [ "$cb_rc" -eq 0 ] && cb_finish_claude_env 2>/dev/null; then
                cb_status=ok; cb_code=CONFIGURE_PRESENT; cb_key=configure.ok
            fi
            cb_configure_result "$cb_status" "$cb_code" "$cb_key"; return $?
        fi
        cb_output=$(cb_finish_node "$cb_board_root/scripts/configure-client.mjs" --answers "$cb_answers" 2>/dev/null); cb_rc=$?
        cb_line_value=$(printf '%s\n' "$cb_output" | /usr/bin/awk '/^@@board / {line=$0} END {print line}')
        # Fixed code mapping also rejects a script crash or unexpected output.
        case "$cb_rc:$cb_line_value" in
            '0:@@board step=configure status=ok code=CONFIGURE_OK')
                if /bin/rm -f "$cb_answers" 2>/dev/null && cb_finish_claude_env 2>/dev/null; then
                    cb_status=ok; cb_code=CONFIGURE_OK; cb_key=configure.ok
                fi ;;
            '10:@@board step=configure status=need-user code=CONFIGURE_BUSY') cb_status=need-user; cb_code=CONFIGURE_BUSY; cb_key=configure.busy ;;
            '10:@@board step=configure status=need-user code=CONFIGURE_MANY') cb_status=need-user; cb_code=CONFIGURE_MANY; cb_key=configure.many ;;
            '10:@@board step=configure status=need-user code=CONFIGURE_PORTS_BUSY') cb_status=need-user; cb_code=CONFIGURE_PORTS_BUSY; cb_key=configure.ports_busy ;;
            '20:@@board step=configure status=fail code=CONFIGURE_ANSWERS_INVALID') cb_code=CONFIGURE_ANSWERS_INVALID; cb_key=configure.answers_invalid ;;
            '20:@@board step=configure status=fail code=CONFIGURE_EXISTS')
                cb_code=CONFIGURE_EXISTS; cb_key=configure.exists
                cb_finish_node "$cb_helper" configure-present "$cb_board_root" "$cb_answers" >/dev/null 2>&1; cb_rc=$?
                if [ "$cb_rc" -eq 10 ]; then
                    cb_status=need-user; cb_code=CONFIGURE_BUSY; cb_key=configure.busy
                elif [ "$cb_rc" -eq 0 ]; then
                    cb_code=CONFIGURE_FAILED; cb_key=configure.failed
                    if /bin/rm -f "$cb_answers" 2>/dev/null && cb_finish_claude_env 2>/dev/null; then
                        cb_status=ok; cb_code=CONFIGURE_PRESENT; cb_key=configure.ok
                    fi
                fi ;;
            '20:@@board step=configure status=fail code=CONFIGURE_NONE') cb_code=CONFIGURE_NONE; cb_key=configure.none ;;
            '20:@@board step=configure status=fail code=CONFIGURE_PLATFORM') cb_code=CONFIGURE_PLATFORM; cb_key=configure.platform ;;
        esac
    fi
    cb_configure_result "$cb_status" "$cb_code" "$cb_key"
}

# Entire port selection, doctor execution and JSON parsing share the 90s bound.
cb_doctor_body() {
    local cb_port cb_preview cb_rc cb_parse cb_ids cb_id
    CDPATH= cd -- "$cb_board_root" || return 2
    cb_port=$(cb_finish_node "$cb_helper" port) || return 2
    cb_preview=$(cb_finish_node "$cb_helper" preview "$cb_board_root/.env.local") || return 2
    [[ $cb_port =~ ^431[0-9]$ ]] && [[ $cb_preview =~ ^[0-9]{4,5}$ ]] || return 2
    /usr/bin/env -i ${cb_env[@]+"${cb_env[@]}"} PORT="$cb_port" PREVIEW_PORT="$cb_preview" "$cb_node_dir/bin/node" "$cb_board_root/scripts/doctor.mjs" --json > "$cb_doctor_file" 2>/dev/null; cb_rc=$?
    if [ "$cb_node_platform" = linux-x64 ]; then
        /bin/cat "$cb_doctor_file" >> "$cb_state/logs/doctor.log" || return 2
    fi
    cb_ids=$(cb_finish_node "$cb_helper" doctor-result "$cb_doctor_file" 2>/dev/null); cb_parse=$?
    while IFS= read -r cb_id; do
        [[ $cb_id =~ ^[a-z0-9-]{1,40}$ ]] || continue
        if [ "$cb_id" = python-sandbox ]; then
            cb_message doctor.fail.python_sandbox || return 2
        else
            cb_message doctor.fail "id=$cb_id" || return 2
        fi
    done <<< "$cb_ids"
    [ "$cb_rc" -eq 0 ] && [ "$cb_parse" -eq 0 ]
}

cb_doctor_finish_update() {
    [ "${cb_tools_system:-}" = Linux ] || return 0
    [ -e "$cb_state/update-journal.json" ] || [ -L "$cb_state/update-journal.json" ] || return 0
    # Use the new checkout's updater and plain detached HEAD; never run git here.
    local cb_update_head=''
    if [ ! -L "$cb_board_root/.git" ] && [ ! -L "$cb_board_root/.git/HEAD" ] && [ -f "$cb_board_root/.git/HEAD" ]; then
        IFS= read -r cb_update_head < "$cb_board_root/.git/HEAD"
    fi
    if [[ "$cb_update_head" =~ ^[0-9a-f]{40}$ ]] &&
        /bin/bash --norc "$cb_board_root/install/wsl/update.sh" finish-done "$cb_update_head" >/dev/null 2>&1; then
        return 0
    fi
    cb_message doctor.update_journal
    printf '%s\n' '@@warning code=UPDATE_JOURNAL'
    return 0
}

cb_doctor() (
    local cb_state cb_tools cb_node_dir cb_node_version cb_node_platform cb_uv_target cb_account_home cb_helper cb_env=()
    # Bash 3.2 unwinds function locals before its subshell EXIT trap runs.
    cb_doctor_file='' cb_rc=20 cb_mktemp=/usr/bin/mktemp cb_rm=/bin/rm
    cb_doctor_exit() {
        if [ -n "$cb_doctor_file" ]; then "$cb_rm" -f "$cb_doctor_file" >/dev/null 2>&1 || cb_rc=20; fi
        if [ "$cb_rc" -eq 0 ]; then cb_line doctor ok DOCTOR_OK
        else cb_line doctor fail DOCTOR_FAIL; cb_rc=20; fi
        exit "$cb_rc"
    }
    trap cb_doctor_exit EXIT
    trap 'cb_rc=20; exit 20' HUP INT TERM
    cb_finish_init 2>/dev/null || exit 20
    if [ "$cb_tools_system" = Linux ]; then
        cb_finish_claude_valid || exit 20
    fi
    cb_mktemp=$(cb_mac_tool DOCTOR_MKTEMP /usr/bin/mktemp) && cb_rm=$(cb_mac_tool DOCTOR_RM /bin/rm) || exit 20
    cb_doctor_file=$("$cb_mktemp" "$cb_state/.doctor.XXXXXX" 2>/dev/null) || { cb_doctor_file=''; exit 20; }
    cb_mac_foreground_bound 90 cb_doctor_body 2>/dev/null; cb_rc=$?
    if "$cb_rm" -f "$cb_doctor_file" >/dev/null 2>&1; then cb_doctor_file=''
    else cb_rc=20; fi
    if [ "$cb_rc" -eq 0 ]; then cb_doctor_finish_update; fi
    exit "$cb_rc"
)

cb_launcher_contents() {
    local cb_name cb_open cb_caffeinate cb_curl cb_http_seconds=90
    cb_open=$(cb_mac_tool OPEN /usr/bin/open) && cb_caffeinate=$(cb_mac_tool CAFFEINATE /usr/bin/caffeinate) && cb_curl=$(cb_mac_tool CURL /usr/bin/curl) || return 2
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${CAMPAIGN_BOARD_HTTP_SECONDS-}" = 1 ]; then cb_http_seconds=1; fi
    printf '#!/bin/bash\n'
    for cb_name in cb_board_root cb_state cb_node_dir cb_helper cb_open cb_caffeinate cb_curl cb_http_seconds; do
        printf '%s=%s\n' "$cb_name" "$(cb_mac_quote "${!cb_name}")" || return 2
    done
    /bin/cat "$cb_board_root/install/mac/launcher.template.sh"
}

cb_launcher_write() (
    umask 077
    local cb_target=$1 cb_tmp=''
    trap '[ -z "$cb_tmp" ] || /bin/rm -f "$cb_tmp"' EXIT
    # Stage off Desktop. The only Desktop entry created is the launcher itself.
    cb_tmp=$(/usr/bin/mktemp "$cb_state/.launcher.XXXXXX") || return 2
    cb_launcher_contents > "$cb_tmp" && /bin/bash -n "$cb_tmp" && /bin/chmod 700 "$cb_tmp" || return 2
    [ ! -L "$cb_target" ] && [ ! -d "$cb_target" ] || return 2
    /bin/mv -f "$cb_tmp" "$cb_target" || return 2
    local cb_location=home
    case "$cb_target" in "$cb_account_home/Desktop/"*) cb_location=desktop ;; esac
    /usr/bin/perl "$cb_board_root/install/lib/ops.pl" launcher-record "$cb_state" "$cb_target" "$cb_location" || return 2
)

cb_launcher() {
    local cb_state cb_tools cb_node_dir cb_node_version cb_node_platform cb_uv_target cb_account_home cb_helper cb_env=()
    local cb_name cb_target cb_code=LAUNCHER_OK
    cb_finish_init 2>/dev/null || return 2
    cb_finish_claude_valid || return 2
    cb_name=$(cb_message launcher.name) || return 2
    case "$cb_name" in ''|*/*|*[[:cntrl:]]*) return 2 ;; esac
    cb_target="$cb_account_home/Desktop/$cb_name"
    if ! cb_launcher_write "$cb_target" 2>/dev/null; then
        cb_target="$cb_account_home/$cb_name"
        cb_launcher_write "$cb_target" 2>/dev/null || return 2
        cb_message launcher.home || return 2
        cb_code=LAUNCHER_HOME
    fi
    cb_tools_marker "$cb_state/launcher.path" "$cb_target" || return 2
    cb_line launcher ok "$cb_code"
}

cb_first_start() {
    local cb_state cb_account_home cb_name cb_target cb_open
    cb_mac_init && cb_account_home=$(cb_tools_account_home) || return 2
    cb_name=$(cb_message launcher.name) || return 2
    cb_target=$(/bin/cat "$cb_state/launcher.path" 2>/dev/null) || cb_target=''
    case "$cb_target" in "$cb_account_home/Desktop/$cb_name"|"$cb_account_home/$cb_name") ;; *) cb_target='' ;; esac
    cb_open=$(cb_mac_tool OPEN /usr/bin/open) || return 2
    if [ -f "$cb_target" ] && [ -x "$cb_target" ] && cb_mac_foreground_bound 10 "$cb_open" -a Terminal "$cb_target" >/dev/null; then
        cb_line first-start ok FIRST_START_OK
    else
        cb_message launcher.manual || return 2
        cb_line first-start need-user FIRST_START_MANUAL
        return 10
    fi
}

cb_finish_foreground() {
    [ "$(/usr/bin/uname -s)" = Darwin ] || { cb_mac_result "$1" fail PLATFORM_UNSUPPORTED; return $?; }
    case "$1" in doctor) cb_doctor ;; launcher) cb_launcher ;; first-start) cb_first_start ;; *) return 2 ;; esac
}
