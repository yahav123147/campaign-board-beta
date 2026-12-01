#!/bin/bash
set -u
source "$(/usr/bin/dirname "${BASH_SOURCE[0]}")/../lib/mac-steps.sh"
source "$cb_board_root/install/lib/inspection.sh"
cb_platform_main() {
    local cb_sysctl cb_sw cb_df cb_version cb_chip cb_optional cb_memory cb_disk cb_home_dir cb_min cb_recommended cb_tolerance cb_rc
    cb_mac_init || return 2
    [ "$(/usr/bin/uname -s)" = Darwin ] || { cb_mac_result platform fail PLATFORM_UNSUPPORTED; return $?; }
    cb_sysctl=$(cb_mac_tool SYSCTL /usr/sbin/sysctl) && cb_sw=$(cb_mac_tool SW_VERS /usr/bin/sw_vers) &&
        cb_df=$(cb_mac_tool DF /bin/df) || return 2
    cb_version=$("$cb_sw" -productVersion) && cb_min=$(cb_mac_rule mac.minVersion) || return 2
    cb_mac_version_ge "$cb_version" "$cb_min" || { cb_mac_result platform fail PLATFORM_TOO_OLD; return $?; }
    cb_optional=$("$cb_sysctl" -n hw.optional.arm64 2>/dev/null) || cb_optional=0
    case "$cb_optional" in
        1) cb_chip=arm64 ;;
        0) cb_chip=$("$cb_sysctl" -n hw.machine 2>/dev/null) || cb_chip=$(/usr/bin/uname -m) ;;
        *) cb_chip=unknown ;;
    esac
    if [ "$cb_chip" != "$(cb_mac_rule mac.chips.0)" ] && [ "$cb_chip" != "$(cb_mac_rule mac.chips.1)" ]; then
        cb_mac_result platform fail PLATFORM_UNSUPPORTED; return $?
    fi
    cb_memory=$("$cb_sysctl" -n hw.memsize) && cb_min=$(cb_mac_rule memory.minGB) &&
        cb_recommended=$(cb_mac_rule memory.recommendedGB) && cb_tolerance=$(cb_mac_rule memory.toleranceGB) || return 2
    [[ $cb_memory =~ ^[0-9]+$ ]] || return 2
    if ! /usr/bin/awk -v b="$cb_memory" -v m="$cb_min" -v t="$cb_tolerance" 'BEGIN {exit !(b/1073741824+t>=m)}'; then
        if cb_mac_ci_softens memory; then cb_mac_message MEMORY_LOW || return 2
        else cb_mac_result platform fail MEMORY_LOW; return $?; fi
    fi
    if ! /usr/bin/awk -v b="$cb_memory" -v m="$cb_recommended" -v t="$cb_tolerance" 'BEGIN {exit !(b/1073741824+t>=m)}'; then
        cb_mac_message MEMORY_WARN || return 2
    fi
    cb_home_dir=$(cb_tools_account_home) && cb_min=$(cb_mac_rule mac.minFreeDiskGB) || return 2
    cb_disk=$("$cb_df" -Pk "$cb_home_dir" | /usr/bin/awk 'NR==2 {printf "%.0f",$4*1024}')
    [[ $cb_disk =~ ^[0-9]+$ ]] || return 2
    if ! /usr/bin/awk -v b="$cb_disk" -v m="$cb_min" 'BEGIN {exit !(b/1000000000>=m)}'; then
        if cb_mac_ci_softens disk; then cb_mac_message DISK_LOW || return 2
        else cb_mac_result platform fail DISK_LOW; return $?; fi
    fi
    cb_inspection_network; cb_rc=$?
    case "$cb_rc" in
        0) cb_mac_result platform ok PLATFORM_OK ;;
        4) cb_mac_result platform ok FILTER_CA_SAVED ;;
        3) cb_mac_result platform fail FILTER_BLOCKED ;;
        *) return 2 ;;
    esac
}
if [ "$EUID" -eq 0 ]; then cb_mac_result platform fail RUN_AS_ROOT; exit 20; fi
cb_platform_main; cb_rc=$?
case "$cb_rc" in 0|10|20) exit "$cb_rc" ;; *) cb_mac_message PROTOCOL_ERROR 2>/dev/null || :; cb_line platform fail PROTOCOL_ERROR; exit 20 ;; esac
