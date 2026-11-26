#!/bin/bash
# All filesystem operations run in one isolated Python process with pinned fds.
set -u
PATH=/usr/bin:/bin
export PATH
umask 077
exec 2>/dev/null
finish() {
    printf '@@board step=receive status=fail code=%s\n' "$1"
    exit 20
}
getent_command=/usr/bin/getent
python_command=/usr/bin/python3
if [ "${CAMPAIGN_BOARD_TEST:-}" = 1 ]; then
    if [ "${CAMPAIGN_BOARD_GETENT+x}" = x ]; then
        case "$CAMPAIGN_BOARD_GETENT" in /*) getent_command=$CAMPAIGN_BOARD_GETENT ;; *) finish HOME_INVALID ;; esac
    fi
    if [ "${CAMPAIGN_BOARD_PYTHON+x}" = x ]; then
        case "$CAMPAIGN_BOARD_PYTHON" in /*) python_command=$CAMPAIGN_BOARD_PYTHON ;; *) finish RECEIVE_INVALID ;; esac
    fi
fi
"$python_command" -I -c '
import json
import os
import pwd
import re
import secrets
import signal
import stat
import subprocess
import sys
import unicodedata

class Refused(Exception):
    pass

def interrupted(signum, frame):
    raise Refused("RECEIVE_INVALID")

for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
    signal.signal(sig, interrupted)

def members(pairs):
    if len(pairs) != 2 or {key for key, _ in pairs} != {"name", "fact"}:
        raise ValueError()
    return dict(pairs)

def validate(data):
    answers = json.loads(data.decode("utf-8-sig"), object_pairs_hook=members)
    if not isinstance(answers, dict) or set(answers) != {"name", "fact"}:
        raise ValueError()
    # ECMAScript trim whitespace, matching configure-client.mjs (not Python strip).
    whitespace = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
    for key, limit in (("name", 80), ("fact", 400)):
        value = answers[key]
        if not isinstance(value, str) or not value.strip(whitespace) or len(value) > limit:
            raise ValueError()
        if any(unicodedata.category(char) in ("Cc", "Cs") or 0x2028 <= ord(char) <= 0x202e or 0x2066 <= ord(char) <= 0x2069 for char in value):
            raise ValueError()

def home_fd(home):
    # Walk from the root without resolving any symlink, including ancestors.
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for component in home.split("/"):
            if not component or component == ".":
                continue
            child = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        if os.fstat(fd).st_uid != os.getuid():
            raise ValueError()
        return fd
    except BaseException:
        os.close(fd)
        raise

def owned_directory(parent, name):
    try:
        os.mkdir(name, 0o700, dir_fd=parent)
    except FileExistsError:
        pass
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        if os.fstat(fd).st_uid != os.getuid():
            raise ValueError()
        os.fchmod(fd, 0o700)
        return fd
    except BaseException:
        os.close(fd)
        raise

fds = []
inbox = None
temporary = None
code = "RECEIVE_INVALID"
try:
    if sys.argv[2:] != ["answers"]:
        raise Refused("RECEIVE_KIND")
    uid = os.getuid()
    if uid == 0:
        raise Refused("RECEIVE_ROOT")
    try:
        account = pwd.getpwuid(uid).pw_name
        result = subprocess.run([sys.argv[1], "passwd", account], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, check=True, timeout=10)
        record = result.stdout.decode("utf-8").removesuffix("\n")
        fields = record.split(":")
        if "\n" in record or "\r" in record or len(fields) != 7 or fields[0] != account or not re.fullmatch(r"[0-9]+", fields[2]):
            raise ValueError()
        if int(fields[2]) == 0 or fields[0] == "root":
            raise Refused("RECEIVE_ROOT")
        if os.environ.get("CAMPAIGN_BOARD_TEST") != "1" and int(fields[2]) != uid:
            raise ValueError()
        home = fields[5]
        if not re.fullmatch(r"/[A-Za-z0-9._/-]+", home) or ".." in home.split("/"):
            raise ValueError()
        home_dir = home_fd(home)
        fds.append(home_dir)
    except Refused:
        raise
    except Exception:
        raise Refused("HOME_INVALID")
    state = owned_directory(home_dir, ".campaign-board")
    fds.append(state)
    inbox = owned_directory(state, "inbox")
    fds.append(inbox)
    name = ".answers." + secrets.token_hex(16)
    if os.environ.get("CAMPAIGN_BOARD_TEST") == "1" and "CAMPAIGN_BOARD_RECEIVE_TEMP" in os.environ:
        name = os.environ["CAMPAIGN_BOARD_RECEIVE_TEMP"]
        if not re.fullmatch(r"\.answers\.[A-Za-z0-9]+", name):
            raise ValueError()
    output = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=inbox)
    temporary = name  # Only unlink a name we actually created.
    fds.append(output)
    data = sys.stdin.buffer.read(65537)
    if len(data) > 65536:
        raise Refused("RECEIVE_TOO_LARGE")
    validate(data)
    remaining = memoryview(data)
    while remaining:
        written = os.write(output, remaining)
        if written <= 0:
            raise OSError()
        remaining = remaining[written:]
    os.fsync(output)
    opened = os.fstat(output)
    named = os.stat(temporary, dir_fd=inbox, follow_symlinks=False)
    if not stat.S_ISREG(named.st_mode) or (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino):
        raise ValueError()
    # Publish relative to the same pinned inbox. A directory target fails.
    os.replace(temporary, "answers.json", src_dir_fd=inbox, dst_dir_fd=inbox)
    temporary = None
    code = "RECEIVE_OK"
    # Publication has succeeded. Some filesystems do not support directory sync.
    try:
        os.fsync(inbox)
    except OSError:
        pass
except Refused as error:
    code = str(error)
except Exception:
    code = "RECEIVE_INVALID"
finally:
    if temporary is not None:
        try:
            os.unlink(temporary, dir_fd=inbox)
        except OSError:
            pass
    for fd in reversed(fds):
        try:
            os.close(fd)
        except OSError:
            pass
status = "ok" if code == "RECEIVE_OK" else "fail"
print("@@board step=receive status=" + status + " code=" + code)
sys.exit(0 if code == "RECEIVE_OK" else 20)
' "$getent_command" "$@"
result=$?
# Python itself may be unavailable; preserve the one-line protocol then too.
[ "$result" -eq 0 ] || [ "$result" -eq 20 ] || finish RECEIVE_INVALID
exit "$result"
