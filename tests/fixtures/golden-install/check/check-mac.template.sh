# Run: /bin/bash <path to this file>
# Compatible with the system bash 3.2 on a clean Mac.
# @@CHECK_DATA@@

LC_ALL=C
export LC_ALL
FACT_KEYS='platform mac_version chip win_build win_edition arch memory_bytes disk_free_bytes is_root admin virt managed sandbox_user wsl_launch claude_found claude_version logged_in subscription_type net_blocked net_filtered net_untrusted ci_runner'
for key in $FACT_KEYS; do printf -v "F_$key" '%s' ''; done
NETWORK_KNOWN=0
RED=0
YELLOW=0
WORK=''

message() {
  local name="M_${1//./_}"
  printf '%s' "${!name}"
}
ascii() { /usr/bin/tr -cd '\40-\176'; }
set_fact() {
  case " $FACT_KEYS " in
    *" $1 "*) printf -v "F_$1" '%s' "$(printf '%s' "$2" | ascii)"
      [ "$1" != net_blocked ] || NETWORK_KNOWN=1 ;;
  esac
}
read_facts() {
  local key value
  while IFS='=' read -r key value || [ -n "$key" ]; do
    set_fact "$key" "$value"
  done < "$1"
}
emit() {
  local id="$1" color="$2" item="${3:-}" body key value prefix rest token suffix=''
  shift 3
  if [ "$color" = red ] && [ "$F_ci_runner" = 1 ]; then
    case " $R_ciRunner_softens " in
      *" $item "*) color=yellow; suffix="$(message check.ci_suffix)" ;;
    esac
  fi
  body="$(message "$id")"
  while [ "$#" -ge 2 ]; do
    key="$1"; value="$(printf '%s' "$2" | ascii)"; shift 2
    token="{$key}"; rest="$body"; body=''
    while [[ "$rest" == *"$token"* ]]; do
      prefix="${rest%%"$token"*}"
      body="$body$prefix$value"
      rest="${rest#*"$token"}"
    done
    body="$body$rest"
  done
  case "$color" in
    red) RED=1; printf '%s ' "$(message mark.red)" ;;
    yellow) YELLOW=1; printf '%s ' "$(message mark.yellow)" ;;
    green) printf '%s ' "$(message mark.green)" ;;
  esac
  printf '%s%s\n' "$body" "$suffix"
}
number() { [[ "$1" =~ ^[0-9]{1,16}$ ]]; }
version_valid() { [[ "$1" =~ ^[0-9]+(\.[0-9]+)*$ ]]; }
version_ge() {
  /usr/bin/awk -v a="$1" -v b="$2" 'BEGIN {
    na=split(a,aa,"."); nb=split(b,bb,"."); n=na>nb?na:nb;
    for(i=1;i<=n;i++) { if(aa[i]+0>bb[i]+0) exit 0; if(aa[i]+0<bb[i]+0) exit 1 } exit 0
  }'
}
verdict() {
  printf '\n'
  if [ "$RED" = 1 ]; then
    printf '%s\n' "$(message verdict.fail)" '@@board step=check status=fail code=CHECK_RED'
    return 20
  elif [ "$YELLOW" = 1 ]; then
    printf '%s\n' "$(message verdict.notes)" '@@board step=check status=ok code=CHECK_NOTES'
  else
    printf '%s\n' "$(message verdict.ok)" '@@board step=check status=ok code=CHECK_OK'
  fi
}
evaluate() {
  local level gb host
  printf '%s\n' "$(message check.title)" "$(message check.nothing_installed)"
  if [ "$F_platform" != darwin ]; then
    emit check.wrong_platform_mac red platform
    verdict; return $?
  fi
  emit check.platform_mac green platform
  [ "$F_is_root" != 1 ] || emit check.root red root
  if ! version_valid "$F_mac_version"; then emit mac.version.unknown yellow mac-version
  elif version_ge "$F_mac_version" "$R_mac_minVersion"; then emit mac.version.ok green mac-version version "$F_mac_version"
  else emit mac.version.fail red mac-version version "$F_mac_version" min "$R_mac_minVersion"; fi
  case "$F_chip" in
    arm64) emit mac.chip.apple green chip ;;
    x86_64) emit mac.chip.intel green chip ;;
    *) emit mac.chip.unknown yellow chip ;;
  esac
  if number "$F_memory_bytes"; then
    level=$(/usr/bin/awk -v bytes="$F_memory_bytes" -v min="$R_memory_minGB" -v rec="$R_memory_recommendedGB" -v tol="$R_memory_toleranceGB" 'BEGIN {g=bytes/1073741824; print (g<min-tol?"fail":g<rec-tol?"warn":"ok")}')
    gb=$(/usr/bin/awk -v bytes="$F_memory_bytes" 'BEGIN {printf "%.0f",int(bytes/1073741824+0.5)}')
    case "$level" in
      fail) emit memory.fail red memory gb "$gb" min "$R_memory_minGB" ;;
      warn) emit memory.warn yellow memory gb "$gb" recommended "$R_memory_recommendedGB" ;;
      ok) emit memory.ok green memory gb "$gb" ;;
    esac
  else emit memory.unknown yellow memory; fi
  if number "$F_disk_free_bytes"; then
    gb=$(/usr/bin/awk -v bytes="$F_disk_free_bytes" 'BEGIN {printf "%.0f",int(bytes/1000000000)}')
    if [ "$gb" -lt "$R_mac_minFreeDiskGB" ]; then emit disk.fail red disk gb "$gb" min "$R_mac_minFreeDiskGB"
    else emit disk.ok green disk gb "$gb"; fi
  else emit disk.unknown yellow disk; fi
  if [ "$F_claude_found" != 1 ]; then emit claude.missing yellow claude
  elif ! version_valid "$F_claude_version"; then emit claude.unknown yellow claude
  elif version_ge "$F_claude_version" "$R_claude_minVersion"; then emit claude.ok green claude version "$F_claude_version"
  else emit claude.old red claude version "$F_claude_version" min "$R_claude_minVersion"; fi
  [[ "$F_subscription_type" =~ ^[a-z0-9_-]{1,24}$ ]] || F_subscription_type=''
  if [ "$F_logged_in" = 0 ]; then emit tier.not_logged_in yellow tier
  elif [ "$F_subscription_type" = "$R_claude_requiredSubscriptionType" ]; then emit tier.max green tier
  elif [ -n "$F_subscription_type" ]; then emit tier.other red tier tier "$F_subscription_type"
  else emit tier.unknown yellow tier; fi
  local offline=1
  for host in $ENDPOINTS; do
    case " $F_net_blocked " in *" $host "*) : ;; *) offline=0 ;; esac
  done
  if [ "$offline" = 1 ]; then emit net.offline red network
  else for host in $F_net_blocked; do emit net.blocked red network host "$host"; done; fi
  if [ "$offline" != 1 ]; then
    [ "$F_net_untrusted" != 1 ] || emit net.untrusted red network
    [ "$F_net_filtered" != 1 ] || emit net.filtered yellow network
  fi
  if [ -z "$F_net_blocked" ] && [ "$F_net_untrusted" != 1 ] && [ "$F_net_filtered" != 1 ]; then
    if [ "$NETWORK_KNOWN" = 1 ]; then emit net.ok green network
    else emit net.unknown yellow network; fi
  fi
  verdict
}

# Each command has its own process group, including any wrapper descendants.
# Killing the group bounds capture pipes without depending on process listings.
# Auth stdout stays only in shell memory.
bounded() (
  local seconds="$1" pid watcher result
  shift
  set -m
  "$@" 2>/dev/null & pid=$!
  (
    /bin/sleep "$seconds"
    kill -KILL -- "-$pid" 2>/dev/null || :
  ) >/dev/null 2>/dev/null & watcher=$!
  wait "$pid" 2>/dev/null; result=$?
  kill -KILL -- "-$pid" 2>/dev/null || :
  kill -KILL -- "-$watcher" 2>/dev/null || :
  wait "$watcher" 2>/dev/null || :
  return "$result"
)
cleanup() { [ -z "$WORK" ] || /bin/rm -rf "$WORK"; }

classify_curl() {
  case "$1" in 0) printf ok ;; 60|51) printf untrusted ;; *) printf blocked ;; esac
}
classify_chain() (
  local chain="$1" prefix chainwork cert fingerprint aki usable=0 clean=0
  chainwork=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/board-chain.XXXXXX") || { printf unknown; return; }
  trap '/bin/rm -rf "$chainwork"' EXIT
  prefix="$chainwork/chain"
  /usr/bin/awk -v prefix="$prefix" '
    /-----BEGIN CERTIFICATE-----/ {n++; file=prefix ".cert" n; active=1}
    active {print > file}
    /-----END CERTIFICATE-----/ {close(file); active=0}
  ' "$chain"
  # Globbing is enabled only for our private certificate filenames.
  set +f
  for cert in "$prefix".cert*; do
    [ -f "$cert" ] || continue
    fingerprint=$(/usr/bin/openssl x509 -in "$cert" -noout -fingerprint -sha256 2>/dev/null | /usr/bin/awk -F= '{print $2}' | /usr/bin/tr -d ':' | /usr/bin/tr 'A-F' 'a-f')
    [[ "$fingerprint" =~ ^[a-f0-9]{64}$ ]] || continue
    usable=1
    aki=$(/usr/bin/openssl x509 -in "$cert" -text -noout 2>/dev/null | /usr/bin/awk '
      /X509v3 Authority Key Identifier/ {inside=1; next}
      inside && /X509v3|Signature Algorithm/ {exit}
      inside {gsub(/^[ \t]+/, ""); sub(/^keyid:/, ""); if($0 ~ /^[0-9A-Fa-f:]+$/) {gsub(/:/, ""); print tolower($0); exit}}
    ')
    if printf '%s\n' "$MOZILLA_ROOTS" | /usr/bin/awk -v fp="$fingerprint" -v aki="$aki" '$1==fp || (aki!="" && $2==aki) {found=1} END {exit !found}'; then clean=1; fi
  done
  if [ "$clean" = 1 ]; then printf clean
  elif [ "$usable" = 1 ]; then printf filtered
  else printf unknown; fi
)
probe_filter() {
  local endpoint="$1" prefix="$2" host result
  host="${endpoint%:*}"
  [[ "$endpoint" == *:* ]] || endpoint="$endpoint:443"
  bounded 10 /usr/bin/openssl s_client -connect "$endpoint" -servername "$host" -showcerts </dev/null > "$prefix.chain"
  result=$(classify_chain "$prefix.chain")
  case "$result" in clean) printf 0 > "$prefix.result" ;; filtered) printf 1 > "$prefix.result" ;; esac
}
probe_network() {
  local host index=0 pid result any=0 filters='github.com registry.npmjs.org'
  if [ "${CAMPAIGN_BOARD_CHECK_TEST:-}" = 1 ] && [ -n "${CAMPAIGN_BOARD_CHECK_ENDPOINTS:-}" ]; then
    ENDPOINTS="$CAMPAIGN_BOARD_CHECK_ENDPOINTS"
    filters="$ENDPOINTS"
  fi
  local pids=()
  WORK=$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/board-check.XXXXXX") || return
  trap cleanup EXIT
  trap 'cleanup; exit 20' INT TERM HUP
  for host in $ENDPOINTS; do
    index=$((index+1))
    (
      unset SSLKEYLOGFILE
      CURL_SSL_BACKEND=secure-transport bounded 13 /usr/bin/curl -q -sS -o /dev/null --connect-timeout 8 --max-time 12 "https://$host/" 2>/dev/null
      printf '%s' "$?" > "$WORK/net.$index"
    ) & pids[${#pids[@]}]=$!
  done
  index=0
  for host in $filters; do
    index=$((index+1))
    probe_filter "$host" "$WORK/filter.$index" & pids[${#pids[@]}]=$!
  done
  for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null || :; done
  F_net_blocked=''; F_net_untrusted=0; NETWORK_KNOWN=1; index=0
  for host in $ENDPOINTS; do
    index=$((index+1)); result=$(/bin/cat "$WORK/net.$index" 2>/dev/null)
    case "$(classify_curl "$result")" in
      ok) : ;;
      untrusted) F_net_untrusted=1 ;;
      *) F_net_blocked="${F_net_blocked:+$F_net_blocked }$host" ;;
    esac
  done
  index=0
  for host in $filters; do
    index=$((index+1))
    if [ -f "$WORK/filter.$index.result" ]; then
      any=1; result=$(/bin/cat "$WORK/filter.$index.result")
      [ "$result" != 1 ] || F_net_filtered=1
    fi
  done
  if [ "$any" = 1 ] && [ -z "$F_net_filtered" ]; then F_net_filtered=0; fi
  cleanup; WORK=''
}
probe_chip() {
  local value
  value=$(bounded 2 /usr/sbin/sysctl -n hw.optional.arm64)
  if [ "$value" = 1 ]; then F_chip=arm64
  else
    value=$(bounded 2 /usr/bin/uname -m)
    [ "$value" != x86_64 ] || F_chip=x86_64
  fi
}
probe() {
  local value executable='' auth logged tier variable
  value=$(bounded 2 /usr/bin/uname -s)
  [ "$value" = Darwin ] || { F_platform=other; return; }
  F_platform=darwin
  F_mac_version=$(bounded 2 /usr/bin/sw_vers -productVersion)
  probe_chip
  F_memory_bytes=$(bounded 2 /usr/sbin/sysctl -n hw.memsize)
  if [ "${CAMPAIGN_BOARD_CHECK_TEST:-}" = 1 ] && [ -n "${CAMPAIGN_BOARD_CHECK_MEMORY_BYTES:-}" ]; then
    set_fact memory_bytes "$CAMPAIGN_BOARD_CHECK_MEMORY_BYTES"
  fi
  F_disk_free_bytes=$(bounded 2 /bin/df -Pk "$HOME" | /usr/bin/awk 'NR==2 {printf "%.0f",$4*1024}')
  value=$(bounded 2 /usr/bin/id -u)
  if [ "$value" = 0 ]; then F_is_root=1; elif number "$value"; then F_is_root=0; fi
  variable="$R_ciRunner_variable"
  if [ "${!variable}" = 1 ] && [ "${RUNNER_ENVIRONMENT:-}" = "$R_ciRunner_requiresRunnerEnvironment" ]; then F_ci_runner=1; else F_ci_runner=0; fi
  executable=$(command -v claude)
  if [ -z "$executable" ] || [ ! -x "$executable" ]; then
    executable=''
    for value in "$HOME/.local/bin/claude" "$HOME/.claude/local/claude"; do
      if [ -x "$value" ]; then executable="$value"; break; fi
    done
  fi
  if [ -n "$executable" ]; then
    F_claude_found=1
    value=$(bounded 4 "$executable" --version)
    F_claude_version=$(printf '%s' "$value" | /usr/bin/grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | /usr/bin/head -1)
    auth=$(bounded 5 "$executable" auth status --json)
    logged=$(printf '%s' "$auth" | /usr/bin/plutil -extract loggedIn raw -o - - 2>/dev/null) || logged=''
    tier=$(printf '%s' "$auth" | /usr/bin/plutil -extract subscriptionType raw -o - - 2>/dev/null) || tier=''
    [ "$tier" != null ] || tier=''
    if [ -z "$tier" ]; then
      tier=$(printf '%s' "$auth" | /usr/bin/plutil -extract planTier raw -o - - 2>/dev/null) || tier=''
      case "$tier" in max*) tier=max ;; null) tier='' ;; esac
    fi
    auth=''
    case "$logged" in true|1) F_logged_in=1 ;; false|0) F_logged_in=0 ;; esac
    set_fact subscription_type "$tier"
  else F_claude_found=0; fi
  if [ "${CAMPAIGN_BOARD_CHECK_NO_NETWORK:-}" != 1 ]; then probe_network; fi
}

set -f
if [ "${1:-}" = --facts ]; then
  if [ "$#" = 2 ] && [ -r "$2" ]; then read_facts "$2" 2>/dev/null; fi
else
  probe 2>/dev/null
fi
evaluate
exit $?
