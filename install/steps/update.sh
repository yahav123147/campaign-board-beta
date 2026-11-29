#!/bin/bash
set -u
cb_board_root=$(CDPATH= cd -- "$(/usr/bin/dirname "${BASH_SOURCE[0]}")/../.." && pwd -P) || exit 20
source "$cb_board_root/install/lib/update.sh" || exit 20
cb_update_run
cb_result=$?
if [ "$cb_result" -eq 2 ]; then
    # Initialization can fail before acquiring the maintenance gate.
    CB_NOTE_STEP='' cb_mac_result update fail PROTOCOL_ERROR
    exit 20
fi
exit "$cb_result"
