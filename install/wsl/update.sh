#!/bin/bash
# Supplied by the new verified release. Never source the installed checkout.
set -u
PATH=/usr/bin:/bin
LC_ALL=C
export PATH LC_ALL
umask 077
unset BASH_ENV ENV
case "${1:-}" in
    check) update_step=update-check ;;
    finish-done) update_step=finish-done ;;
    *) update_step=advance ;;
esac
python_command=/usr/bin/python3
if [ "${CAMPAIGN_BOARD_TEST:-}" = 1 ] && [ "${CAMPAIGN_BOARD_PYTHON+x}" = x ]; then
    case "$CAMPAIGN_BOARD_PYTHON" in
        /*) python_command=$CAMPAIGN_BOARD_PYTHON ;;
        *) printf 'לא ניתן להמשיך. צריך לפנות לתמיכה.\n@@board step=%s status=fail code=UPDATE_FAILED\n' "$update_step"; exit 20 ;;
    esac
fi
script_dir=$(CDPATH= cd -- "$(/usr/bin/dirname -- "$0")" && pwd -P) || exit 20
if [ ! -x "$python_command" ] || [ ! -f "$script_dir/update.py" ]; then
    printf 'לא ניתן להמשיך. צריך לפנות לתמיכה.\n@@board step=%s status=fail code=UPDATE_FAILED\n' "$update_step"
    exit 20
fi
# exec preserves the worker PID, including SIGKILL fault tests and reservations.
exec "$python_command" -I -S "$script_dir/update.py" "$@"
