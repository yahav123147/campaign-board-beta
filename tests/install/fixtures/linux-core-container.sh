#!/usr/bin/bash
set -eu
export DEBIAN_FRONTEND=noninteractive
/usr/bin/apt-get update || { /usr/bin/sleep 20; /usr/bin/apt-get update; }
/usr/bin/apt-get install -y --no-install-recommends python3 python3.12 python3.12-venv perl curl ca-certificates git xz-utils
/usr/sbin/useradd --create-home --shell /usr/bin/bash boardtest
# Check the actual root guard before dropping privileges.
set +e
root_output=$(/usr/bin/bash /source/board.sh run node)
root_status=$?
set -e
[ "$root_status" -eq 20 ]
[[ "$root_output" == *'@@board step=node status=fail code=RUN_AS_ROOT' ]]
# Prepare an actual root-owned ELF that would leave a user-writable marker.
/usr/bin/python3 -I - <<'PY'
import runpy
runpy.run_path('/source/tests/install/fixtures/linux-native-cli.py')['native_cli'](
    '/home/boardtest/.local/share/claude/versions/8.8.8', '8.8.8', '/home/boardtest/root-owned-ran')
PY
/bin/chown -R boardtest:boardtest /home/boardtest/.local
/bin/chown root:root /home/boardtest/.local/share/claude/versions/8.8.8
# Hide the interpreter for exactly one run, restoring even if assertions fail.
missing_root=/home/boardtest/missing-python-board
/bin/mkdir "$missing_root"
/bin/cp -R /source/board.sh /source/install "$missing_root/"
/bin/chown -R boardtest:boardtest "$missing_root"
missing_message=$(/usr/bin/perl -MJSON::PP -0777 -ne 'binmode STDOUT, ":encoding(UTF-8)"; print decode_json($_)->{"install.python.missing_apt"}' /source/install/messages-he.json)
trap '/bin/mv /usr/bin/python3.12.board-hidden /usr/bin/python3.12' EXIT
/bin/mv /usr/bin/python3.12 /usr/bin/python3.12.board-hidden
set +e
missing_output=$(/usr/sbin/runuser -u boardtest -- /usr/bin/bash --norc "$missing_root/board.sh" run python)
missing_status=$?
set -e
/bin/mv /usr/bin/python3.12.board-hidden /usr/bin/python3.12
trap - EXIT
[ "$missing_status" -eq 20 ]
[ "$missing_output" = "$missing_message"$'\n''@@board step=python status=fail code=PYTHON_MISSING_APT' ]
exec /usr/sbin/runuser -u boardtest -- /usr/bin/python3 -I /source/tests/install/fixtures/linux-core-driver.py "$1"
