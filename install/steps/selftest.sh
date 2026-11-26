#!/bin/bash
set -u

seconds=${CAMPAIGN_BOARD_SELFTEST_SECONDS-5}
valid='^(0|[1-9][0-9]{0,2})$'
if ! [[ $seconds =~ $valid ]] || [ "$seconds" -gt 600 ]; then
    printf '@@board step=selftest status=fail code=SELFTEST_SECONDS\n'
    exit 20
fi
# Keep both sleeps in the worker's group and retain its inherited lock fd.
/bin/sleep "$seconds" &
child=$!
/bin/sleep "$seconds"
wait "$child" || exit 20
printf '@@board step=selftest status=ok code=SELFTEST_OK\n'
