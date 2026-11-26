#!/bin/bash
set -u
# This is the only launcher used by local Mac tests. Never call real launchctl.
root=$CAMPAIGN_BOARD_STATE_DIR
/bin/mkdir -p "$root/fake-jobs" "$root/fake-active"
printf '%s\n' "$*" >> "$root/launchctl.calls"
case "${1-}" in
    bootstrap)
        [ "${FAKE_LAUNCHCTL_MODE-}" != fail ] || exit 5
        plist=$3
        label=$(/usr/bin/plutil -extract Label raw "$plist") || exit
        [ "${FAKE_LAUNCHCTL_MODE-}" != timeout ] || { : > "$root/fake-jobs/$label"; exit 0; }
        args=()
        count=$(/usr/bin/plutil -extract ProgramArguments raw "$plist") || exit
        for ((i=0; i<count; i++)); do
            args[$i]=$(/usr/bin/plutil -extract "ProgramArguments.$i" raw "$plist") || exit
        done
        log=$(/usr/bin/plutil -extract StandardOutPath raw "$plist") || exit
        : > "$root/fake-active/$label"
        (
            /usr/bin/perl -MPOSIX -e 'setsid; exec @ARGV' "${args[@]}" 7>&- 8>&- 9>&- </dev/null >> "$log" 2>&1 &
            worker=$!
            : > "$root/fake-jobs/$label"
            wait "$worker" || :
            /bin/rm -f "$root/fake-jobs/$label" "$root/fake-active/$label"
        ) 7>&- 8>&- 9>&- </dev/null >/dev/null 2>&1 &
        while [ ! -f "$root/fake-jobs/$label" ]; do
            [ -f "$root/fake-active/$label" ] || exit 5
            /bin/sleep 0.01
        done
        ;;
    list) [ -f "$root/fake-jobs/$2" ] ;;
    bootout)
        label=${2##*/}
        [ -f "$root/fake-jobs/$label" ] || exit 3
        [ "${FAKE_LAUNCHCTL_MODE-}" != bootout-fail ] || exit 5
        /bin/rm -f "$root/fake-jobs/$label"
        [ "${FAKE_LAUNCHCTL_MODE-}" != unload-race ] || exit 3
        # Finite fake jobs exit naturally. The supervisor retains an active
        # marker until wait completes; teardown never signals a historical ID.
        ;;
    *) exit 99 ;;
esac
