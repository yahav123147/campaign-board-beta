# Test launcher only. All work remains waited in this shell.
source "$1" || exit 2
shift
cb_start_prepare deps || exit $?
attempt=$cb_start_attempt
/bin/bash "$1" "$attempt" 8>&- &
worker=$!
cb_start_commit
result=$?
printf '%s\n' "$result" > "$2"
wait "$worker"
exit "$result"
