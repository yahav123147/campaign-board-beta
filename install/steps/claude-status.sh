#!/bin/bash
set -u
# Refuse root before loading any account-controlled path.
if [ "$(/usr/bin/id -u)" = 0 ]; then
    printf '@@board step=claude-status status=fail code=RUN_AS_ROOT\n'
    exit 20
fi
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
    cb_mac_result claude-status need-user CLAUDE_CLI_MISSING
    exit $?
fi
cb_required=$(cb_tools_json claude.requiredSubscriptionType "$cb_board_root/install/rules.json") || exit 20
# The isolated reader captures status output in memory, never in the step log.
cb_code=$(/usr/bin/python3 -I "$cb_board_root/install/lib/linux-auth.py" "$cb_claude" "$cb_required" 20 2>/dev/null) || cb_code=CLAUDE_LOGIN
case "$cb_code" in
    CLAUDE_READY|CLAUDE_TIER_UNKNOWN) cb_status=ok ;;
    CLAUDE_TIER) cb_status=fail ;;
    *) cb_status=need-user; cb_code=CLAUDE_LOGIN ;;
esac
cb_mac_result claude-status "$cb_status" "$cb_code"
exit $?
