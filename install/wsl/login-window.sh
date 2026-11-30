#!/bin/bash
set -u
# Refuse root before loading any account-controlled path.
if [ "$(/usr/bin/id -u)" = 0 ]; then
    printf '@@board step=claude-login status=fail code=RUN_AS_ROOT\n'
    exit 20
fi
# Keep all later failures visible, including failures while loading libraries.
trap 'read -r -t 600 || :' EXIT
unset CB_NOTE_STEP CB_NOTE_ATTEMPT
unset BASH_ENV ENV
cb_board_root=$(CDPATH= cd -- "$(/usr/bin/dirname "${BASH_SOURCE[0]}")/../.." && pwd -P) || exit 20
source "$cb_board_root/install/lib/protocol.sh" || exit 20
source "$cb_board_root/install/lib/install-state.sh" || exit 20
source "$cb_board_root/install/lib/tools.sh" || exit 20
source "$cb_board_root/install/lib/mac-steps.sh" || exit 20
[ "${CAMPAIGN_BOARD_TEST-}" = 1 ] || unset CAMPAIGN_BOARD_STATE_DIR
cb_tools_linux_env || exit 20
cb_account_home=$(cb_tools_account_home) || exit 20
cb_claude=${CAMPAIGN_COUNCIL_CLAUDE_BIN-}
if ! { cb_tools_path "$cb_claude" && cb_tools_linux_claude "$cb_claude" "$cb_account_home"; } >/dev/null 2>&1; then
    cb_mac_message CLAUDE_CLI_MISSING
    exit 10
fi
cd -- "$cb_board_root" || exit 20
cb_mac_message CLAUDE_LOGIN_OPENING || exit 20
unset BROWSER
# BROWSER insertion point: only if the real Windows 11 no-helper test fails.
"$cb_claude" auth login
cb_login_rc=$?
cb_mac_message CLAUDE_LOGIN_DONE || exit 20
exit "$cb_login_rc"
