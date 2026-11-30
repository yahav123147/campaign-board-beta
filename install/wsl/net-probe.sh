#!/bin/bash
# Fixed staged probe. No account startup files or checkout code are loaded.
set -euo pipefail
PATH=/usr/bin:/bin
LC_ALL=C
export PATH LC_ALL
umask 077
finish() {
    printf '@@board step=net-probe status=%s code=%s%s\n' "$1" "$2" "${4:-}"
    exit "$3"
}
curl_command=/usr/bin/curl
getent_command=/usr/bin/getent
id_command=/usr/bin/id
if [[ ${CAMPAIGN_BOARD_TEST:-} == 1 ]]; then
    curl_command=${CAMPAIGN_BOARD_NET_CURL:-$curl_command}
    getent_command=${CAMPAIGN_BOARD_NET_GETENT:-$getent_command}
    id_command=${CAMPAIGN_BOARD_NET_ID:-$id_command}
elif [[ -n ${CAMPAIGN_BOARD_NET_CURL:-}${CAMPAIGN_BOARD_NET_GETENT:-}${CAMPAIGN_BOARD_NET_ID:-} ]]; then
    finish fail USAGE 20
fi
for command in "$curl_command" "$getent_command" "$id_command"; do
    [[ $command == /* && -x $command ]] || finish fail USAGE 20
done
# Test hooks cannot bypass an actual root process.
[[ $EUID != 0 ]] || finish fail RUN_AS_ROOT 20
uid=$("$id_command" -u) || finish fail HOME_INVALID 20
[[ $uid =~ ^[0-9]+$ ]] || finish fail HOME_INVALID 20
[[ $uid != 0 ]] || finish fail RUN_AS_ROOT 20
record=$("$getent_command" passwd "$uid") || finish fail HOME_INVALID 20
[[ $record != *$'\n'* ]] || finish fail HOME_INVALID 20
IFS=: read -r account password account_uid gid gecos account_home login_shell extra <<< "$record"
[[ -n $account && $account_uid == "$uid" && -z $extra && $account_home == /* && $account_home != / && -d $account_home ]] || finish fail HOME_INVALID 20
cd -- "$account_home" || finish fail HOME_INVALID 20
# Windows supplies an absolute stage path, and installs both files from verified bytes.
[[ $0 == /* ]] || finish fail USAGE 20
stage=${0%/*}
[[ -f $stage/endpoints.txt && ! -L $stage/endpoints.txt ]] || finish fail USAGE 20
SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
CURL_CA_BUNDLE=$SSL_CERT_FILE
REQUESTS_CA_BUNDLE=$SSL_CERT_FILE
NODE_EXTRA_CA_CERTS=$SSL_CERT_FILE
export SSL_CERT_FILE CURL_CA_BUNDLE REQUESTS_CA_BUNDLE NODE_EXTRA_CA_CERTS
hosts=()
while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    [[ $line =~ ^[[:space:]]*(#|$) ]] && continue
    read -r host platform extra <<< "$line"
    [[ $platform == both || $platform == windows || $platform == mac ]] || finish fail USAGE 20
    [[ $host =~ ^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$ && -z $extra ]] || finish fail USAGE 20
    [[ $platform != mac ]] || continue
    hosts+=("$host")
done < "$stage/endpoints.txt"
[[ ${#hosts[@]} -gt 0 ]] || finish fail USAGE 20
blocked=''
for host in "${hosts[@]}"; do
    # Do not use --fail: an HTTP error still proves TLS and connectivity work.
    if ! "$curl_command" -q -sS --proto =https --max-time 20 -o /dev/null "https://$host/" 2>/dev/null; then
        blocked=${blocked:+$blocked,}$host
    fi
done
if [[ -n $blocked ]]; then finish need-user NET_BLOCKED 10 " hosts=$blocked"; fi
finish ok NET_OK 0 ' hosts='
