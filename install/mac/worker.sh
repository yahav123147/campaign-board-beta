#!/bin/bash
set -u
exec 7>&- 8>&- 9>&-

cb_board_root=$(CDPATH= cd -- "$(/usr/bin/dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P) || exit 20
source "$cb_board_root/install/lib/protocol.sh" || exit 20
source "$cb_board_root/install/mac/launch.sh" || exit 20
source "$cb_board_root/install/lib/install-state.sh" || exit 20
[ "$#" -eq 2 ] && cb_valid_attempt "$2" || exit 2
case "$1" in selftest|platform|clt|node|python|claude-install|deps|browser|configure|update) ;; *) exit 2 ;; esac
[ "$(/usr/bin/id -u)" != 0 ] || { cb_line "$1" fail RUN_AS_ROOT; exit 20; }
cb_worker_root=$(cb_home) || exit 20
/bin/mkdir -p "$cb_worker_root" || exit 20
if [ ! -e "$cb_worker_root/env" ]; then
    cb_env_tmp=$(/usr/bin/mktemp "$cb_worker_root/.env.XXXXXX") || exit 20
    printf 'export PATH=/usr/bin:/bin:/usr/sbin:/sbin\n' > "$cb_env_tmp" || exit 20
    # Atomic create without overwriting another worker's existing settings.
    /bin/ln "$cb_env_tmp" "$cb_worker_root/env" 2>/dev/null || :
    /bin/rm -f "$cb_env_tmp"
fi
/bin/chmod 600 "$cb_worker_root/env" || exit 20
readonly cb_worker_root
source "$cb_worker_root/env" || exit 20
if [ "$(cb_home)" != "$cb_worker_root" ]; then
    printf 'Worker state root changed after sourcing env.\n' >&2
    exit 20
fi
cb_mac_tools || exit 20
cb_worker_pid=${BASHPID-}
[ -n "$cb_worker_pid" ] || cb_worker_pid=$(exec /bin/sh -c 'echo $PPID') || exit 20
cb_worker_pgid=$(/usr/bin/perl -e 'print getpgrp(0)') || exit 20
[ "$cb_worker_pgid" = "$cb_worker_pid" ] || exit 20
cb_worker_uid=$(/usr/bin/id -u) || exit 20
cb_worker_label="il.campaign-board.$1.$2"
cb_worker_launchd=yes
cb_worker_step() {
    cb_install_attempt_identity "$1" "$2" || return 20
    /bin/bash "$cb_board_root/install/steps/$1.sh"
}
if cb_run_attempt "$1" "$2" -- cb_worker_step "$1" "$2"; then cb_worker_result=0
else cb_worker_result=$?; fi
if [ "$cb_worker_result" -eq 0 ]; then
    source "$cb_board_root/install/lib/install-state.sh" && cb_install_record_stored "$1" || cb_worker_result=20
fi
# Terminal state is already committed before launchd can kill this process.
"$cb_launchctl" bootout "gui/$cb_worker_uid/$cb_worker_label" >/dev/null 2>&1 || :
exit "$cb_worker_result"
