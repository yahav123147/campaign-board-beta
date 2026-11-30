# Shared native Mac and Linux installers, compatible with the system Bash 3.2.
# The worker sources the account's saved environment before invoking a step.
cb_board_root=$(CDPATH= cd -- "$(/usr/bin/dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
source "$cb_board_root/install/lib/protocol.sh"

cb_tools_path() {
    [ "$#" -eq 1 ] || return 2
    case "${1-}/" in /*) ;; *) return 2 ;; esac
    case "$1/" in *[[:cntrl:]]*|*/../*) return 2 ;; esac
    [ "$1" != / ] || return 2
}

# Test tool overrides use the same gated, absolute-path contract as curl/sysctl.
cb_tools_uname() {
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${CAMPAIGN_BOARD_UNAME+x}" = x ]; then
        cb_tools_path "$CAMPAIGN_BOARD_UNAME" || return 2
        "$CAMPAIGN_BOARD_UNAME" "$@"
        return $?
    fi
    case "${1-}" in
        -s) /usr/bin/uname -s ;;
        -m) /usr/bin/uname -m ;;
        *) return 2 ;;
    esac
}

# Resolve once per sourced library, including in test shells.
cb_tools_system=$(cb_tools_uname -s) || return 2

# Read dotted lock/rule paths without evaluating JSON or a shell environment.
cb_tools_json() {
    [ "$#" -eq 2 ] || return 2
    case "$cb_tools_system" in
        Darwin) /usr/bin/plutil -extract "$1" raw -o - "$2" ;;
        Linux) /usr/bin/python3 -I -c '
import json, re, sys
try:
    with open(sys.argv[2], encoding="utf-8") as source:
        value = json.load(source)
    for key in re.split(r"(?<!\\)\.", sys.argv[1]):
        value = value[key.replace("\\.", ".")]
    if not isinstance(value, (str, int, float, bool)):
        raise ValueError()
    print(str(value).lower() if isinstance(value, bool) else value)
except Exception:
    sys.exit(2)
' "$1" "$2" ;;
        *) return 2 ;;
    esac
}

cb_tools_linux_ca() {
    unset CURL_SSL_BACKEND
    export CURL_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
    export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
    export REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
    export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
    export npm_config_cafile=/etc/ssl/certs/ca-certificates.crt
}

# No caller HOME or package-manager environment determines Linux tool paths.
cb_tools_linux_env() {
    local cb_expected cb_tmp cb_account
    cb_expected=$(cb_home) || return 2
    /bin/mkdir -p "$cb_expected" || return 2
    [ ! -L "$cb_expected/env" ] || return 2
    if [ ! -e "$cb_expected/env" ]; then
        cb_tmp=$(/usr/bin/mktemp "$cb_expected/.env.XXXXXX") || return 2
        printf 'export PATH=/usr/bin:/bin:/usr/sbin:/sbin\n' > "$cb_tmp" || return 2
        /bin/ln "$cb_tmp" "$cb_expected/env" 2>/dev/null || :
        /bin/rm -f "$cb_tmp" || return 2
    fi
    [ -f "$cb_expected/env" ] && /bin/chmod 600 "$cb_expected/env" || return 2
    unset CURL_CA_BUNDLE SSL_CERT_FILE REQUESTS_CA_BUNDLE NODE_EXTRA_CA_CERTS npm_config_cafile
    unset NODE_OPTIONS NODE_PATH CAMPAIGN_COUNCIL_CLAUDE_BIN
    unset BASH_ENV ENV XDG_CACHE_HOME XDG_DATA_HOME XDG_CONFIG_HOME XDG_STATE_HOME SSL_CERT_DIR
    PATH=/usr/bin:/bin:/usr/sbin:/sbin; export PATH
    source "$cb_expected/env" || return 2
    [ "$(cb_home)" = "$cb_expected" ] || return 2
    cb_account=$(cb_tools_account_home) || return 2
    export HOME="$cb_account"
    cb_tools_linux_ca
}

cb_tools_platform() {
    local cb_sysctl=/usr/sbin/sysctl cb_chip cb_machine cb_release=/etc/os-release
    case "$cb_tools_system" in
        Linux)
            [ "$(cb_tools_uname -m)" = x86_64 ] || return 2
            if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${CAMPAIGN_BOARD_OS_RELEASE+x}" = x ]; then
                cb_tools_path "$CAMPAIGN_BOARD_OS_RELEASE" || return 2
                cb_release=$CAMPAIGN_BOARD_OS_RELEASE
            fi
            # os-release is data, never source an override as executable shell.
            /usr/bin/awk '
                /^[[:space:]]*(ID|VERSION_ID)[[:space:]]*=/ {
                    line=$0; sub(/^[[:space:]]*/, "", line)
                    key=line; sub(/[[:space:]]*=.*/, "", key)
                    value=line; sub(/^[^=]*=[[:space:]]*/, "", value)
                    sub(/[[:space:]]*$/, "", value)
                    if (seen[key]++) bad=1
                    if (value ~ /^"[^"]*"$/ || value ~ /^\047[^\047]*\047$/)
                        value=substr(value, 2, length(value)-2)
                    fields[key]=value
                }
                END { exit (bad || fields["ID"] != "ubuntu" || fields["VERSION_ID"] != "24.04") }
            ' "$cb_release" || return 2
            cb_node_platform=linux-x64; cb_uv_target=x86_64-unknown-linux-gnu
            return 0 ;;
        Darwin) ;;
        *) return 2 ;;
    esac
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${CAMPAIGN_BOARD_SYSCTL+x}" = x ]; then
        cb_tools_path "$CAMPAIGN_BOARD_SYSCTL" || return 2
        cb_sysctl=$CAMPAIGN_BOARD_SYSCTL
    fi
    cb_chip=$("$cb_sysctl" -n hw.optional.arm64 2>/dev/null) || cb_chip=missing
    # Intel kernels may omit the optional ARM key. A value of 1 always wins,
    # including under Rosetta; otherwise consult both architecture reports.
    if [ "$cb_chip" = missing ]; then
        cb_chip=0
        cb_machine=$("$cb_sysctl" -n hw.machine 2>/dev/null) || cb_machine=''
        if [ "$cb_machine" = arm64 ] || [ "$(cb_tools_uname -m)" = arm64 ]; then
            cb_chip=1
        fi
    fi
    case "$cb_chip" in
        1) cb_node_platform=darwin-arm64; cb_uv_target=aarch64-apple-darwin ;;
        0) cb_node_platform=darwin-x64; cb_uv_target=x86_64-apple-darwin ;;
        *) return 2 ;;
    esac
}

cb_tools_url() {
    local cb_authority cb_rest cb_host cb_platform cb_extra cb_lane LC_ALL=C
    case "${1-}" in https://*) ;; *) return 2 ;; esac
    case "$1" in *[[:cntrl:]]*|*[[:space:]]*|*\\*) return 2 ;; esac
    case "$cb_tools_system" in Darwin) cb_lane=mac ;; Linux) cb_lane=windows ;; *) return 2 ;; esac
    cb_rest=${1#https://}; cb_authority=${cb_rest%%/*}
    # Exact authority matching excludes credentials, ports and lookalike hosts.
    while read -r cb_host cb_platform cb_extra; do
        case "$cb_platform" in both|"$cb_lane")
            [ "$cb_authority" != "$cb_host" ] || return 0 ;;
        esac
    done < "$cb_board_root/install/endpoints.txt"
    return 2
}

cb_tools_lock() {
    local cb_file="$cb_board_root/install/tools.lock.json" cb_value cb_re LC_ALL=C
    [ "$#" -eq 1 ] || return 2
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${CAMPAIGN_BOARD_TOOLS_LOCK+x}" = x ]; then
        cb_tools_path "$CAMPAIGN_BOARD_TOOLS_LOCK" || return 2
        cb_file=$CAMPAIGN_BOARD_TOOLS_LOCK
    fi
    [ "$(cb_tools_json schema "$cb_file")" = 1 ] || return 2
    cb_value=$(cb_tools_json "$1" "$cb_file") || return 2
    case "$1" in
        node.version|uv.version|python.version) cb_re='^[0-9]+\.[0-9]+\.[0-9]+$'; [[ $cb_value =~ $cb_re ]] || return 2 ;;
        node.assets.*.sha256|uv.assets.*.sha256) cb_re='^[0-9a-f]{64}$'; [[ $cb_value =~ $cb_re ]] || return 2 ;;
        node.assets.*.url|uv.assets.*.url|claude.installerUrl|claude.manifestBaseUrl|python.installMirror) cb_tools_url "$cb_value" || return 2 ;;
        node.assets.*.maxBytes|uv.assets.*.maxBytes|claude.maxBytes)
            cb_re='^[1-9][0-9]{0,8}$'; [[ $cb_value =~ $cb_re ]] || return 2 ;;
        *) return 2 ;;
    esac
    printf '%s\n' "$cb_value"
}

cb_tools_curl() {
    cb_curl=/usr/bin/curl
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${CAMPAIGN_BOARD_CURL+x}" = x ]; then
        cb_tools_path "$CAMPAIGN_BOARD_CURL" || return 2
        cb_curl=$CAMPAIGN_BOARD_CURL
    fi
}

cb_tools_sha() (
    [ "$#" -eq 1 ] || return 2
    set -o pipefail
    case "$cb_tools_system" in
        Linux) /usr/bin/sha256sum < "$1" ;;
        Darwin) /usr/bin/shasum -a 256 "$1" ;;
        *) return 2 ;;
    esac | /usr/bin/awk '{print $1}'
)

# Find the byte cap in the same lock entry as the requested asset URL.
cb_tools_download_limit() {
    local cb_key cb_url
    [ "$#" -eq 1 ] || return 2
    for cb_key in node.assets.darwin-arm64 node.assets.darwin-x64 node.assets.linux-x64 node.assets.linux-arm64 uv.assets.aarch64-apple-darwin uv.assets.x86_64-apple-darwin uv.assets.x86_64-unknown-linux-gnu uv.assets.aarch64-unknown-linux-gnu; do
        cb_url=$(cb_tools_lock "$cb_key.url") || return 2
        if [ "$cb_url" = "$1" ]; then cb_tools_lock "$cb_key.maxBytes"; return $?; fi
    done
    return 2
}

# Downloads are private until verified. Return 3 only for a hash mismatch.
# An empty digest is reserved for the official Claude installer and manifest.
cb_tools_fetch() (
    [ "$#" -eq 4 ] || return 2
    umask 077
    local cb_url=$1 cb_digest=$2 cb_dest=$3 cb_tmp='' cb_headers='' cb_curl cb_rc cb_hops=0 cb_next cb_origin cb_limit=$4 cb_size cb_re='^[0-9a-f]{64}$'
    cb_tools_url "$cb_url" && cb_tools_curl || return 2
    if [ "$cb_tools_system" = Linux ]; then cb_tools_linux_ca; fi
    [ -z "$cb_digest" ] || [[ $cb_digest =~ $cb_re ]] || return 2
    cb_tools_path "$cb_dest" || return 2
    [[ $cb_limit =~ ^[1-9][0-9]{0,8}$ ]] || return 2
    trap '[ -z "$cb_tmp" ] || /bin/rm -f "$cb_tmp"; [ -z "$cb_headers" ] || /bin/rm -f "$cb_headers"' EXIT
    trap 'exit 2' HUP INT TERM
    cb_tmp=$(/usr/bin/mktemp "${cb_dest%/*}/.download.XXXXXX") || return 2
    cb_headers=$(/usr/bin/mktemp "${cb_dest%/*}/.headers.XXXXXX") || return 2
    /bin/chmod 600 "$cb_tmp" "$cb_headers" || return 2
    # -q disables personal curl configuration. Validate every redirect before
    # following it, including GitHub's separate release asset host.
    while :; do
        if [ -n "${CURL_CA_BUNDLE-}" ]; then
            "$cb_curl" -q --proto =https --proto-redir =https --tlsv1.2 -fsSL --retry 3 --connect-timeout 20 --speed-limit 1024 --speed-time 60 --max-filesize "$cb_limit" --max-redirs 0 --dump-header "$cb_headers" -o "$cb_tmp" "$cb_url"
            cb_rc=$?
        else
            CURL_SSL_BACKEND=secure-transport "$cb_curl" -q --proto =https --proto-redir =https --tlsv1.2 -fsSL --retry 3 --connect-timeout 20 --speed-limit 1024 --speed-time 60 --max-filesize "$cb_limit" --max-redirs 0 --dump-header "$cb_headers" -o "$cb_tmp" "$cb_url"
            cb_rc=$?
        fi
        [ "$cb_rc" -ne 0 ] || break
        [ "$cb_rc" -eq 47 ] && [ "$cb_hops" -lt 10 ] || return 2
        cb_next=$(/usr/bin/awk 'tolower($1)=="location:" {sub(/^[^:]*:[ \t]*/, ""); sub(/\r$/, ""); value=$0} END {print value}' "$cb_headers")
        case "$cb_next" in
            https://*) ;;
            //*) cb_next="https:$cb_next" ;;
            /*) cb_origin=${cb_url#https://}; cb_origin=${cb_origin%%/*}
                cb_next="https://$cb_origin$cb_next" ;;
            *) return 2 ;;
        esac
        cb_tools_url "$cb_next" || return 2
        cb_url=$cb_next; cb_hops=$((cb_hops + 1))
        : > "$cb_headers"
    done
    cb_size=$(/usr/bin/wc -c < "$cb_tmp") || return 2
    [ "$cb_size" -le "$cb_limit" ] || return 2
    if [ -n "$cb_digest" ]; then
        [ "$(cb_tools_sha "$cb_tmp")" = "$cb_digest" ] || return 3
    fi
    /bin/mv -f "$cb_tmp" "$cb_dest" || return 2
)

cb_fetch_verified() {
    [ "$#" -eq 3 ] && [ -n "$2" ] || return 2
    local cb_limit
    cb_limit=$(cb_tools_download_limit "$1") || return 2
    cb_tools_fetch "$1" "$2" "$3" "$cb_limit"
}

cb_install_tarball() (
    [ "$#" -eq 3 ] || return 2
    umask 077
    local cb_archive=$1 cb_final=$2 cb_top=$3 cb_tmp='' cb_old=''
    cb_tools_path "$cb_final" || return 2
    case "$cb_top" in ''|*[!a-zA-Z0-9._-]*|.|..) return 2 ;; esac
    trap '[ -z "$cb_tmp" ] || /bin/rm -rf "$cb_tmp"' EXIT
    trap 'exit 2' HUP INT TERM
    cb_tmp=$(/usr/bin/mktemp -d "${cb_final%/*}/.extract.XXXXXX") || return 2
    LC_ALL=C /usr/bin/tar -tzf "$cb_archive" > "$cb_tmp/names" || return 2
    LC_ALL=C /usr/bin/tar -tvzf "$cb_archive" > "$cb_tmp/details" || return 2
    /usr/bin/perl - "$cb_tmp/names" "$cb_tmp/details" "$cb_top" <<'CB_TAR_VALIDATOR' || return 2
# Validate the same libarchive listings used for extraction. These tool archives
# need only ordinary files, directories and internal links. Restrict names to
# unambiguous printable tokens so verbose-list link boundaries cannot be forged.
use strict;
use warnings;
my ($names_file, $details_file, $top) = @ARGV;
open my $names, '<', $names_file or die "Cannot read archive names\n";
my (%members, %links, %types, %spelling);
my $folded_top = lc $top;
my @link_walk;
while (<$names>) {
    chomp;
    s{/$}{};
    die "Unsafe archive name\n" unless m{\A[A-Za-z0-9_./\@+,-]+\z};
    die "Unsafe archive path\n" if m{\A/|(?:\A|/)\.\.(?:/|\z)|(?:\A|/)\.(?:/|\z)|//};
    die "Unexpected archive root\n" unless $_ eq $top || index($_, "$top/") == 0;
    # Fold all lookup keys, and reject aliases even in implicit directories.
    my $prefix = '';
    for my $part (split '/', $_) {
        $prefix = length($prefix) ? "$prefix/$part" : $part;
        my $key = lc $prefix;
        die "Case alias in archive\n" if exists $spelling{$key} && $spelling{$key} ne $prefix;
        $spelling{$key} = $prefix;
    }
    die "Duplicate archive member\n" if $members{lc $_}++;
}
close $names;
die "Empty archive\n" unless %members;
open my $details, '<', $details_file or die "Cannot read archive details\n";
while (<$details>) {
    chomp;
    my $type = substr($_, 0, 1);
    my ($name, $target);
    if ($type eq 'l') {
        ($name, $target) = /\s(\S+) -> (\S+)\z/;
    } elsif ($type eq 'h') {
        ($name, $target) = /\s(\S+) link to (\S+)\z/;
    } elsif ($type eq '-' || $type eq 'd') {
        ($name) = /\s(\S+)\z/;
    } else { die "Unsupported archive member\n"; }
    die "Ambiguous archive listing\n" unless defined $name;
    $name =~ s{/$}{};
    $name = lc $name;
    die "Inconsistent archive listing\n" unless exists $members{$name} && !exists $types{$name};
    $types{$name} = $type;
    if (defined $target) {
        die "Unsafe archive link\n" unless $target =~ m{\A[A-Za-z0-9_./\@+,-]+\z} && $target !~ m{\A/};
        $target = lc $target;
        my @parts = $type eq 'l' ? split('/', $name) : ();
        pop @parts if $type eq 'l';
        for my $part (split('/', $target)) {
            next if $part eq '.' || $part eq '';
            if ($part eq '..') {
                die "Escaping archive link\n" unless @parts > 1;
                pop @parts;
            } else { push @parts, $part; }
            # Retain each traversed prefix, including ones later removed by
            # '..'. Resolving a symlink before '..' changes its meaning.
            push @link_walk, join '/', @parts;
        }
        die "Escaping archive link\n" unless @parts && $parts[0] eq $folded_top;
        $links{$name} = join '/', @parts;
    }
}
close $details;
die "Incomplete archive listing\n" unless keys(%members) == keys(%types);
for my $name (keys %members) {
    my $parent = $name;
    while ($parent =~ s{/[^/]+\z}{}) {
        die "Member below archive link or file\n" if exists $types{$parent} && $types{$parent} ne 'd';
    }
}
# Also refuse chains: lexical containment alone does not prove a link chain safe.
for my $target (@link_walk, values %links) {
    while (1) {
        die "Archive link chain\n" if exists $links{$target};
        last unless $target =~ s{/[^/]+\z}{};
    }
}
CB_TAR_VALIDATOR
    /bin/mkdir "$cb_tmp/tree" || return 2
    /usr/bin/tar -xzf "$cb_archive" -C "$cb_tmp/tree" || return 2
    [ -d "$cb_tmp/tree/$cb_top" ] && [ ! -L "$cb_tmp/tree/$cb_top" ] || return 2
    # Keep a failed prior installation until extraction has fully succeeded.
    if [ -e "$cb_final" ] || [ -L "$cb_final" ]; then
        /bin/mv "$cb_final" "$cb_tmp/previous" || return 2
        cb_old="$cb_tmp/previous"
    fi
    if ! /bin/mv "$cb_tmp/tree/$cb_top" "$cb_final"; then
        [ -z "$cb_old" ] || /bin/mv "$cb_old" "$cb_final"
        return 2
    fi
)

cb_tools_message() {
    [ "$#" -eq 1 ] || return 2
    local cb_key
    case "$1" in
        NODE_PRESENT) cb_key=install.node.present ;;
        NODE_OK) cb_key=install.node.ok ;;
        NODE_MISSING) cb_key=install.node.missing ;;
        UV_OK) cb_key=install.uv.ok ;;
        PYTHON_PRESENT) cb_key=install.python.present ;;
        PYTHON_OK) cb_key=install.python.ok ;;
        PYTHON_FAILED) cb_key=install.python.failed ;;
        PYTHON_MISSING_APT) cb_key=install.python.missing_apt ;;
        CLAUDE_PRESENT) cb_key=install.claude.present ;;
        CLAUDE_INSTALLED) cb_key=install.claude.installed ;;
        CLAUDE_INSTALL_FAILED) cb_key=install.claude.failed ;;
        DEPS_PRESENT) cb_key=install.deps.present ;;
        DEPS_OK) cb_key=install.deps.ok ;;
        DEPS_FAILED) cb_key=install.deps.failed ;;
        DEPS_MISSING) cb_key=install.deps.missing ;;
        BROWSER_PRESENT) cb_key=install.browser.present ;;
        BROWSER_OK) cb_key=install.browser.ok ;;
        BROWSER_FAILED) cb_key=install.browser.failed ;;
        DOWNLOAD_HASH) cb_key=install.download.hash ;;
        DOWNLOAD_FAILED) cb_key=install.download.failed ;;
        PLATFORM_UNSUPPORTED) cb_key=install.platform.unsupported ;;
        *) return 2 ;;
    esac
    cb_message "$cb_key"
}

cb_tools_account_home() {
    local cb_default
    if [ "$cb_tools_system" = Linux ] && [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${CAMPAIGN_BOARD_STATE_DIR+x}" = x ]; then
        cb_home
    elif [ "$cb_tools_system" != Linux ] && [ "${CAMPAIGN_BOARD_TEST-}" = 1 ]; then
        if [ -n "${CAMPAIGN_BOARD_ACCOUNT_HOME-}" ]; then
            cb_tools_path "$CAMPAIGN_BOARD_ACCOUNT_HOME" || return 2
            printf '%s\n' "$CAMPAIGN_BOARD_ACCOUNT_HOME"
        else cb_home; fi
    else
        cb_default=$(unset CAMPAIGN_BOARD_STATE_DIR; cb_home) || return 2
        printf '%s\n' "${cb_default%/.campaign-board}"
    fi
}

cb_tools_init() {
    cb_state=$(cb_home) || return 2
    cb_tools="$cb_state/tools"
    /bin/mkdir -p "$cb_state/logs" "$cb_tools/.downloads" || return 2
    /bin/chmod 700 "$cb_state/logs" "$cb_tools/.downloads" || return 2
    cb_log="$cb_state/logs/$cb_step.log"
    [ ! -L "$cb_log" ] || return 2
    : >> "$cb_log" || return 2
    /bin/chmod 600 "$cb_log" || return 2
}

cb_tools_clean_env() {
    local cb_name
    unset NODE_TLS_REJECT_UNAUTHORIZED
    while IFS= read -r cb_name; do
        case "$cb_name" in
            [nN][pP][mM]_[cC][oO][nN][fF][iI][gG]_[cC][aA][fF][iI][lL][eE]) ;;
            UV_*|PIP_*|[nN][pP][mM]_[cC][oO][nN][fF][iI][gG]_*) unset "$cb_name" 2>/dev/null || : ;;
        esac
    done < <(compgen -v)
}

cb_tools_run() {
    [ "$#" -eq 3 ] || return 2
    umask 077
    if [ "$cb_tools_system" = Linux ]; then
        cb_tools_linux_env || return 2
    fi
    cb_tools_clean_env
    cb_step=$1; cb_code=$3; cb_status=fail
    if cb_tools_init 2>/dev/null; then
        if [ "$cb_tools_system" = Linux ] && ! cb_tools_platform >> "$cb_log" 2>&1; then
            cb_code=PLATFORM_UNSUPPORTED
        else
            "$2" >> "$cb_log" 2>&1 || cb_status=fail
        fi
    fi
    cb_tools_message "$cb_code" 2>/dev/null || return 2
    cb_line "$cb_step" "$cb_status" "$cb_code"
    [ "$cb_status" != fail ] || return 20
}

cb_tools_node_path() {
    cb_tools_platform || { cb_code=PLATFORM_UNSUPPORTED; return 2; }
    cb_node_version=$(cb_tools_lock node.version) || return 2
    cb_node_dir="$cb_tools/node-v$cb_node_version-$cb_node_platform"
}

cb_tools_node_ready() {
    local cb_version
    cb_tools_node_path || return 2
    cb_version=$("$cb_node_dir/bin/node" --version) || { cb_code=NODE_MISSING; return 2; }
    printf '%s\n' "$cb_version"
    [ "$cb_version" = "v$cb_node_version" ] || { cb_code=NODE_MISSING; return 2; }
    PATH="$cb_node_dir/bin:$PATH"; export PATH
}

cb_tools_download() {
    [ "$#" -eq 2 ] || return 2
    local cb_url cb_hash cb_rc
    cb_url=$(cb_tools_lock "$1.url") && cb_hash=$(cb_tools_lock "$1.sha256") || { cb_code=DOWNLOAD_FAILED; return 2; }
    cb_fetch_verified "$cb_url" "$cb_hash" "$2"; cb_rc=$?
    case "$cb_rc" in
        0) return 0 ;;
        3) cb_code=DOWNLOAD_HASH ;;
        *) cb_code=DOWNLOAD_FAILED ;;
    esac
    return 2
}

cb_tools_marker() (
    [ "$#" -eq 2 ] || return 2
    umask 077
    local cb_tmp=''
    trap '[ -z "$cb_tmp" ] || /bin/rm -f "$cb_tmp"' EXIT
    cb_tmp=$(/usr/bin/mktemp "${1%/*}/.marker.XXXXXX") || return 2
    printf '%s\n' "$2" > "$cb_tmp" && /bin/mv -f "$cb_tmp" "$1"
)

# Offline structural check for configure, launcher and doctor. Never executes.
cb_tools_linux_claude() {
    [ "$#" -eq 2 ] && [ -x "$1" ] || return 2
    if [ "${CAMPAIGN_BOARD_TEST-}" = 1 ] && [ "${CAMPAIGN_BOARD_CLAUDE_CHECK+x}" = x ]; then
        cb_tools_path "$CAMPAIGN_BOARD_CLAUDE_CHECK" || return 2
        "$CAMPAIGN_BOARD_CLAUDE_CHECK" "$1" "$2"
        return $?
    fi
    /usr/bin/python3 -I "$cb_board_root/install/lib/linux-claude.py" check "$1" "$2"
}

cb_tools_linux_claude_version() (
    [ "$#" -eq 2 ] || return 2
    local cb_manifest='' cb_version=${1##*/} cb_base_url
    umask 077
    trap '[ -z "$cb_manifest" ] || /bin/rm -f "$cb_manifest"' EXIT
    trap 'exit 2' HUP INT TERM
    [[ $cb_version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 2
    cb_base_url=$(cb_tools_lock claude.manifestBaseUrl) || return 2
    cb_manifest=$(/usr/bin/mktemp "$cb_tools/.downloads/.claude-manifest.XXXXXX") || return 2
    cb_tools_fetch "$cb_base_url/$cb_version/manifest.json" '' "$cb_manifest" 65536 || return 2
    /usr/bin/python3 -I "$cb_board_root/install/lib/linux-claude.py" run "$1" "$2" "$cb_manifest"
)
