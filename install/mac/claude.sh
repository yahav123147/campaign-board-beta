# Short foreground Claude commands. Never persist or print authentication data.
source "$cb_board_root/install/lib/mac-steps.sh" || return 2

cb_claude_valid_path() {
    case "$1" in /*) ;; *) return 1 ;; esac
    # Match the resolver, including Unicode C1 controls. Keep the configured
    # symlink spelling so the native installer's self updates remain visible.
    /usr/bin/perl -MEncode=decode -e '
        my $s = eval { decode("UTF-8", $ARGV[0], 1) }; exit 1 if !defined($s) || $s =~ /[\x00-\x1f\x7f-\x9f]/;
    ' "$1" || return 1
    [ -f "$1" ] && [ -x "$1" ]
}

cb_claude_locate() {
    local cb_path cb_candidate cb_version cb_min cb_prefix cb_npm cb_old=no
    cb_min=$(cb_mac_rule claude.minVersion) || return 2
    cb_path=$(command -v claude) || cb_path=''
    local cb_candidates=("$cb_caller_claude" "${CAMPAIGN_COUNCIL_CLAUDE_BIN-}" "$cb_path" "$cb_account_home/.local/bin/claude")
    # npm prefix is a short, offline query. Only consult it after earlier paths.
    local cb_index=0
    while [ "$cb_index" -le 4 ]; do
        if [ "$cb_index" -eq 4 ]; then
            cb_npm=$(command -v npm) || break
            command -v node >/dev/null || break
            cb_prefix=$(cb_mac_foreground_bound 5 /usr/bin/env -i PATH="$PATH" HOME="$cb_account_home" "$cb_npm" prefix -g --userconfig=/dev/null --strict-ssl=true) || break
            cb_candidate="$cb_prefix/bin/claude"
        else cb_candidate=${cb_candidates[$cb_index]}; fi
        cb_index=$((cb_index + 1))
        cb_claude_valid_path "$cb_candidate" || continue
        cb_version=$(cb_mac_foreground_bound 5 "$cb_candidate" --version) || continue
        cb_version=${cb_version%% *}
        if cb_mac_version_ge "$cb_version" "$cb_min"; then cb_claude=$cb_candidate; return 0; fi
        cb_old=yes
    done
    cb_claude_code=CLAUDE_CLI_MISSING
    [ "$cb_old" != yes ] || cb_claude_code=CLAUDE_CLI_OLD
    return 1
}

cb_claude_save() {
    cb_mac_env_block claude "export CAMPAIGN_COUNCIL_CLAUDE_BIN=$(cb_mac_quote "$cb_claude")"
}

cb_claude_auth_fields() {
    local cb_tools="$cb_state/tools" cb_node_dir cb_node_version cb_node_platform cb_uv_target
    if cb_tools_node_path >/dev/null 2>&1 && [ -x "$cb_node_dir/bin/node" ]; then
        "$cb_node_dir/bin/node" -e '
            let raw = "";
            process.stdin.setEncoding("utf8");
            process.stdin.on("data", chunk => { raw += chunk; if (raw.length > 1048576) process.exit(2); });
            process.stdin.on("end", () => {
                try {
                    const fields = JSON.parse(raw);
                    let tier = typeof fields?.subscriptionType === "string" ? fields.subscriptionType.trim().toLowerCase() : "";
                    if (!tier && typeof fields?.planTier === "string") {
                        tier = fields.planTier.trim().toLowerCase();
                        if (tier.startsWith("max")) tier = "max";
                    }
                    console.log(fields?.loggedIn === true ? "true" : "false");
                    console.log(tier || "missing");
                } catch { process.exit(2); }
            });
        '
    else
        # Native structured parsing is available even before Node. Select only
        # loggedIn and tier keys, with types; never use a regex on auth JSON.
        local cb_json cb_logged cb_tier cb_plan
        cb_json=$(/bin/cat)
        cb_logged=$(printf '%s' "$cb_json" | /usr/bin/plutil -extract loggedIn raw -expect bool -o - - 2>/dev/null) || cb_logged=false
        cb_tier=$(printf '%s' "$cb_json" | /usr/bin/plutil -extract subscriptionType raw -expect string -o - - 2>/dev/null) || cb_tier=''
        cb_plan=$(printf '%s' "$cb_json" | /usr/bin/plutil -extract planTier raw -expect string -o - - 2>/dev/null) || cb_plan=''
        unset cb_json
        cb_tier=$(printf '%s' "$cb_tier" | /usr/bin/awk '{gsub(/^[ \t]+|[ \t]+$/, ""); print tolower($0)}')
        if [ -z "$cb_tier" ]; then
            cb_tier=$(printf '%s' "$cb_plan" | /usr/bin/awk '{gsub(/^[ \t]+|[ \t]+$/, ""); print tolower($0)}')
            case "$cb_tier" in max*) cb_tier=max ;; esac
        fi
        [ -n "$cb_tier" ] || cb_tier=missing
        printf '%s\n%s\n' "$cb_logged" "$cb_tier"
    fi
}

# Capture the saved CA block even when Terminal has no CA environment.
# The env file is installer-generated shell; only its owned CA block is loaded.
cb_claude_login_script() (
    local cb_name cb_ca_block
    printf '#!/bin/bash\nexport PATH=%s\n' "$(cb_mac_quote "$PATH")" || return 2
    unset CURL_CA_BUNDLE SSL_CERT_FILE NODE_EXTRA_CA_CERTS npm_config_cafile REQUESTS_CA_BUNDLE
    cb_ca_block=$(LC_ALL=C /usr/bin/awk '
        /^# BEGIN campaign-board ca$/ {inside=1; next}
        /^# END campaign-board ca$/ {inside=0; next}
        inside {print}
    ' "$cb_state/env") || return 2
    source /dev/stdin <<< "$cb_ca_block" || return 2
    for cb_name in CURL_CA_BUNDLE SSL_CERT_FILE NODE_EXTRA_CA_CERTS npm_config_cafile REQUESTS_CA_BUNDLE; do
        [ "${!cb_name+x}" != x ] || printf 'export %s=%s\n' "$cb_name" "$(cb_mac_quote "${!cb_name}")" || return 2
    done
    printf 'exec %s auth login\n' "$(cb_mac_quote "$cb_claude")"
)

cb_claude_foreground() {
    local cb_claude cb_claude_code cb_account_home cb_auth cb_logged cb_tier cb_open cb_tmp cb_rc
    local cb_caller_path=$PATH cb_caller_claude=${CAMPAIGN_COUNCIL_CLAUDE_BIN-}
    [ "$(/usr/bin/uname -s)" = Darwin ] || { cb_mac_result "$1" fail PLATFORM_UNSUPPORTED; return $?; }
    cb_mac_init && cb_account_home=$(cb_tools_account_home) || return 2
    # Foreground discovery must see the caller's Node/npm and CLI installs even
    # when a prior launchd worker saved a minimal default PATH.
    PATH=$cb_caller_path; export PATH
    if cb_claude_locate; then :; else
        cb_rc=$?
        [ "$cb_rc" -eq 1 ] || return 2
        cb_mac_result "$1" need-user "$cb_claude_code"; return $?
    fi
    cb_claude_save || return 2
    case "$1" in
        claude-find) cb_mac_result "$1" ok CLAUDE_FOUND ;;
        claude-status)
            cb_auth=$(cb_mac_foreground_bound 20 "$cb_claude" auth status --json) || cb_auth=''
            cb_auth=$(printf '%s' "$cb_auth" | cb_claude_auth_fields 2>/dev/null) || cb_auth=''
            cb_logged=${cb_auth%%$'\n'*}; cb_tier=${cb_auth#*$'\n'}
            unset cb_auth
            if [ "$cb_logged" != true ]; then cb_mac_result "$1" need-user CLAUDE_LOGIN
            elif [ "$cb_tier" = "$(cb_mac_rule claude.requiredSubscriptionType)" ]; then cb_mac_result "$1" ok CLAUDE_READY
            else
                case "$cb_tier" in
                    missing) cb_mac_result "$1" ok CLAUDE_TIER_UNKNOWN ;;
                    *) cb_mac_result "$1" fail CLAUDE_TIER ;;
                esac
            fi ;;
        claude-login)
            cb_open=$(cb_mac_tool OPEN /usr/bin/open) || return 2
            cb_tmp=$(/usr/bin/mktemp "$cb_state/.login.XXXXXX") || return 2
            if cb_claude_login_script > "$cb_tmp" &&
                /bin/chmod 700 "$cb_tmp" && /bin/mv -f "$cb_tmp" "$cb_state/login.command"; then :
            else /bin/rm -f "$cb_tmp"; return 2; fi
            cb_mac_foreground_bound 10 "$cb_open" -a Terminal "$cb_state/login.command" >/dev/null || return 2
            cb_mac_result "$1" need-user CLAUDE_LOGIN_WINDOW ;;
        *) return 2 ;;
    esac
}
