# Public certificates only. System-trusted HTTPS is compared with the check's
# Mozilla fingerprint/issuer-key-id method, before choosing inspecting roots.
cb_cert_split() {
    /usr/bin/awk -v prefix="$2" '
        /-----BEGIN CERTIFICATE-----/ {n++; file=prefix n; active=1}
        active {print > file}
        /-----END CERTIFICATE-----/ {close(file); active=0}
    ' "$1"
}
cb_cert_fingerprint() {
    "$cb_openssl" x509 -in "$1" -noout -fingerprint -sha256 2>/dev/null |
        /usr/bin/awk -F= '{print $2}' | /usr/bin/tr -d ':' | /usr/bin/tr A-F a-f
}
cb_cert_key() {
    "$cb_openssl" x509 -in "$1" -noout -text 2>/dev/null | /usr/bin/awk -v kind="$2" '
        $0 ~ "X509v3 " kind " Key Identifier" {inside=1; next}
        inside && /X509v3|Signature Algorithm/ {exit}
        inside {gsub(/^[ \t]+/, ""); sub(/^keyid:/, ""); if($0 ~ /^[0-9A-Fa-f:]+$/) {gsub(/:/, ""); print tolower($0); exit}}
    '
}
cb_cert_mozilla() {
    /usr/bin/awk -v fp="$1" -v key="${2-}" '$1==fp || (key!="" && $2==key) {found=1} END {exit !found}' "$cb_board_root/install/mozilla-roots.txt"
}

cb_inspection_root() {
    local cb_cert cb_root cb_fp cb_subject cb_issuer cb_found=no cb_verify
    # Dump only public certificates from the System and account login stores.
    # A keychain entry alone is insufficient: verify the observed chain against
    # each root, then ask Apple's trust evaluator to validate it for this host.
    if [ ! -f "$cb_work/keychain.pem" ]; then
        "$cb_security" find-certificate -a -p /Library/Keychains/System.keychain > "$cb_work/keychain.pem" 2>/dev/null || return 2
        "$cb_security" find-certificate -a -p "$cb_account_home/Library/Keychains/login.keychain-db" >> "$cb_work/keychain.pem" 2>/dev/null || :
        cb_cert_split "$cb_work/keychain.pem" "$cb_work/root." || return 2
    fi
    for cb_root in "$cb_work"/root.*; do
        [ -f "$cb_root" ] || continue
        cb_fp=$(cb_cert_fingerprint "$cb_root")
        [[ $cb_fp =~ ^[a-f0-9]{64}$ ]] || continue
        cb_cert_mozilla "$cb_fp" "$(cb_cert_key "$cb_root" Subject)" && continue
        cb_subject=$("$cb_openssl" x509 -in "$cb_root" -noout -subject -nameopt RFC2253 2>/dev/null)
        cb_issuer=$("$cb_openssl" x509 -in "$cb_root" -noout -issuer -nameopt RFC2253 2>/dev/null)
        [ "${cb_subject#subject=}" = "${cb_issuer#issuer=}" ] || continue
        "$cb_openssl" verify -CAfile "$cb_root" -untrusted "$cb_work/chain.pem" "$cb_work/peer.1" >/dev/null 2>&1 || continue
        local cb_args=(-p ssl -s "$cb_host" -c "$cb_work/peer.1")
        for cb_cert in "$cb_work"/peer.*; do
            if [ "$cb_cert" != "$cb_work/peer.1" ]; then
                cb_args[${#cb_args[@]}]=-c; cb_args[${#cb_args[@]}]="$cb_cert"
            fi
        done
        cb_args[${#cb_args[@]}]=-c; cb_args[${#cb_args[@]}]="$cb_root"
        cb_mac_native_bound 15 "$cb_security" verify-cert ${cb_args[@]+"${cb_args[@]}"} >/dev/null 2>&1 || continue
        if [ ! -f "$cb_work/selected.$cb_fp" ]; then
            /bin/cat "$cb_root" >> "$cb_work/inspection.pem" || return 2
            : > "$cb_work/selected.$cb_fp" || return 2
        fi
        cb_found=yes
    done
    [ "$cb_found" = yes ]
}

cb_inspection_network() (
    umask 077
    local cb_work cb_host cb_platform cb_extra cb_cert cb_fp cb_clean cb_usable cb_filtered=no cb_body cb_try cb_rc
    local cb_curl cb_openssl cb_security cb_account_home
    cb_tools_curl && cb_openssl=$(cb_mac_tool OPENSSL /usr/bin/openssl) &&
        cb_security=$(cb_mac_tool SECURITY /usr/bin/security) && cb_account_home=$(cb_tools_account_home) || return 2
    cb_work=$(/usr/bin/mktemp -d "$cb_state/.inspection.XXXXXX") || return 2
    trap '/bin/rm -rf "$cb_work"' EXIT
    trap 'exit 2' HUP INT TERM
    : > "$cb_work/inspection.pem"
    # No inherited custom trust or TLS diagnostics may affect the comparison.
    unset CURL_CA_BUNDLE SSL_CERT_FILE SSL_CERT_DIR NODE_EXTRA_CA_CERTS SSLKEYLOGFILE
    # Keep proxy values in the inherited environment, never in process arguments.
    # The launchd job intentionally does not copy the caller's proxy settings.
    while read -r cb_host cb_platform cb_extra; do
        case "$cb_platform" in mac|both) ;; *) continue ;; esac
        [[ $cb_host =~ ^[a-z0-9][a-z0-9.-]*$ ]] || return 2
        if ! CURL_SSL_BACKEND=secure-transport "$cb_curl" -q -sS --proto =https --connect-timeout 8 --max-time 12 -o /dev/null "https://$cb_host/" 2>/dev/null; then
            cb_mac_message "site.$cb_host" 2>/dev/null || return 2
            return 3
        fi
        cb_clean=no; cb_usable=no
        for cb_try in 1 2; do
            /bin/rm -f "$cb_work"/peer.* || return 2
            cb_mac_native_bound 12 "$cb_openssl" s_client -connect "$cb_host:443" -servername "$cb_host" -showcerts </dev/null > "$cb_work/chain.pem" 2>/dev/null || :
            cb_cert_split "$cb_work/chain.pem" "$cb_work/peer." || return 2
            for cb_cert in "$cb_work"/peer.*; do
                [ -f "$cb_cert" ] || continue
                cb_fp=$(cb_cert_fingerprint "$cb_cert")
                [[ $cb_fp =~ ^[a-f0-9]{64}$ ]] || continue
                cb_usable=yes
                if cb_cert_mozilla "$cb_fp" "$(cb_cert_key "$cb_cert" Authority)"; then cb_clean=yes; fi
            done
            [ "$cb_usable" != yes ] || break
        done
        if [ "$cb_usable" != yes ]; then
            printf 'No usable certificate chain for %s after retry; system trust passed, treating as not filtered.\n' "$cb_host" >&2
            continue
        fi
        if [ "$cb_clean" != yes ]; then
            if cb_inspection_root; then cb_rc=0; else cb_rc=$?; fi
            case "$cb_rc" in
                0) cb_filtered=yes ;;
                1) cb_mac_message "site.$cb_host" 2>/dev/null || return 2; return 3 ;;
                *) return 2 ;;
            esac
        fi
    done < "$cb_board_root/install/endpoints.txt"
    if [ "$cb_filtered" = no ]; then
        cb_mac_env_block ca '' || return 2
        return 0
    fi
    [ ! -L "$cb_state/ca" ] || return 2
    /bin/mkdir -p "$cb_state/ca" && /bin/chmod 700 "$cb_state/ca" || return 2
    /bin/cat /etc/ssl/cert.pem "$cb_work/inspection.pem" > "$cb_work/ca.pem" || return 2
    /bin/chmod 600 "$cb_work/ca.pem" "$cb_work/inspection.pem" || return 2
    /bin/mv -f "$cb_work/inspection.pem" "$cb_state/ca/inspection.pem" &&
        /bin/mv -f "$cb_work/ca.pem" "$cb_state/ca/ca.pem" || return 2
    cb_body=$(printf 'export CURL_CA_BUNDLE=%s\nexport SSL_CERT_FILE=%s\nexport NODE_EXTRA_CA_CERTS=%s\nexport npm_config_cafile=%s\nexport REQUESTS_CA_BUNDLE=%s' \
        "$(cb_mac_quote "$cb_state/ca/ca.pem")" "$(cb_mac_quote "$cb_state/ca/ca.pem")" \
        "$(cb_mac_quote "$cb_state/ca/inspection.pem")" "$(cb_mac_quote "$cb_state/ca/ca.pem")" "$(cb_mac_quote "$cb_state/ca/ca.pem")")
    cb_mac_env_block ca "$cb_body" || return 2
    return 4
)
