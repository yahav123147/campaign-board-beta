#!/bin/bash
# Fixed foreground checkout verifier. No release or checkout code is sourced.
set -u
PATH=/usr/bin:/bin
LC_ALL=C
export PATH LC_ALL
umask 077
exec 2>/dev/null
python_command=/usr/bin/python3
if [ "${CAMPAIGN_BOARD_TEST:-}" = 1 ] && [ "${CAMPAIGN_BOARD_PYTHON+x}" = x ]; then
    case "$CAMPAIGN_BOARD_PYTHON" in /*) python_command=$CAMPAIGN_BOARD_PYTHON ;; *)
        printf '@@board step=clone status=fail code=CLONE_ARGUMENTS\n'; exit 20 ;;
    esac
fi
"$python_command" -I -S - "$@" "$0" <<'PY'
import ctypes
import errno
import hashlib
import os
import re
import select
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

class Refused(Exception):
    pass

test_mode = os.environ.get("CAMPAIGN_BOARD_TEST") == "1"
exceptions = {"INSTALL-WITH-CLAUDE.md", "install/check/check-mac.sh", "install/check/check-windows.ps1"}
temporary = None
stage = None
active = None

def interrupted(signum, frame):
    raise Refused("CLONE_FAILED")

for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
    signal.signal(sig, interrupted)

def absolute(value):
    return bool(re.fullmatch(r"/[A-Za-z0-9._/-]+", value)) and ".." not in value.split("/")

def capture(args, env, timeout=30, data=None, allowed=(0,)):
    # A session belongs to this exact child, retained until it has been reaped.
    # Cleanup also kills network helpers if the deadline or a signal fires.
    global active
    active = subprocess.Popen(args, env=env, stdin=subprocess.PIPE if data is not None else subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        output = active.communicate(input=data, timeout=max(0.001, timeout))[0]
        if active.returncode not in allowed:
            raise Refused("CLONE_FAILED")
        return output
    finally:
        if active is not None:
            if active.returncode is None:
                try:
                    os.killpg(active.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            active.wait()
            active.stdout.close()
            active = None

def regular_bytes(path, limit=None):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or (limit is not None and info.st_size > limit):
            raise ValueError("not a bounded regular file")
        data = stream.read() if limit is None else stream.read(limit + 1)
        if limit is not None and len(data) > limit:
            raise ValueError("oversize")
        return data

def read_manifest(stage, expected):
    lines = regular_bytes(os.path.join(stage, "MANIFEST.sha256"), 8 * 1024 * 1024).split(b"\n")
    if lines and lines[-1] == b"":
        lines.pop()
    lines = [line[:-1] if line.endswith(b"\r") else line for line in lines]
    if not lines or lines[0] != ("# commit " + expected).encode("ascii"):
        raise ValueError("manifest header")
    manifest = {}
    for raw in lines[1:]:
        match = re.fullmatch(r"([0-9a-f]{64})  (.+)", raw.decode("utf-8"))
        if not match:
            raise ValueError("manifest record")
        digest, name = match.groups()
        if (name.startswith("/") or any(part in ("", ".", "..", ".git") for part in name.split("/"))
                or any(ord(c) < 32 or ord(c) == 127 for c in name) or "\\" in name or ":" in name
                or name == "MANIFEST.sha256" or name in manifest):
            raise ValueError("manifest path")
        manifest[name] = digest
    if not manifest or len(manifest) > 20000:
        raise ValueError("manifest size")
    return manifest

def read_tree(revision, read_git):
    tree = {}
    for entry in read_git("ls-tree", "-r", "-z", "--full-tree", revision).split(b"\0"):
        if not entry:
            continue
        metadata, raw_name = entry.split(b"\t", 1)
        mode, kind, oid = metadata.decode("ascii").split(" ")
        name = raw_name.decode("utf-8")
        if (mode not in ("100644", "100755") or kind != "blob" or name in tree
                or any(part in ("", ".", "..", ".git") for part in name.split("/"))):
            raise ValueError("tree file")
        tree[name] = (mode, oid)
    return tree

def verify_release(x, y, manifest, read_git):
    tree = read_tree(x, read_git)
    for name, digest in manifest.items():
        if name not in tree or hashlib.sha256(read_git("cat-file", "blob", tree[name][1])).hexdigest() != digest:
            raise ValueError("manifest blob")
    # Use X's index attributes, including attributes on ancestor directories.
    # This is check-attr --source X equivalent on Git versions before --source.
    read_git("read-tree", x)
    extra = set(tree) - set(manifest)
    paths = sorted({"/".join(name.split("/")[:i]) for name in extra for i in range(1, len(name.split("/")) + 1)})
    if paths:
        attrs = read_git("check-attr", "--cached", "-z", "--stdin", "export-ignore",
                         data=b"".join(name.encode("utf-8") + b"\0" for name in paths)).split(b"\0")
        ignored = {attrs[i].decode("utf-8") for i in range(0, len(attrs) - 1, 3) if attrs[i + 2] == b"set"}
        if any(not any("/".join(name.split("/")[:i]) in ignored for i in range(1, len(name.split("/")) + 1)) for name in extra):
            raise ValueError("unlisted blob")
    changes = read_git("diff-tree", "-r", "--no-renames", "--no-commit-id", "--raw", "-z", x, y).split(b"\0")
    for i in range(0, len(changes) - 1, 2):
        metadata, name = changes[i], changes[i + 1].decode("utf-8")
        modes = metadata.split(b" ")[:2]
        if name not in exceptions or modes[0][1:] not in (b"000000", b"100644", b"100755") or modes[1] not in (b"000000", b"100644", b"100755"):
            raise ValueError("unapproved change")
    return read_tree(y, read_git)

def tracked_file(folder, name):
    parts = name.split("/")
    current = folder
    for part in parts[:-1]:
        current = os.path.join(current, part)
        if not stat.S_ISDIR(os.lstat(current).st_mode):
            raise ValueError("linked component")
    full = os.path.join(current, parts[-1])
    info = os.lstat(full)
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("nonregular file")
    return regular_bytes(full), bool(info.st_mode & 0o111)

def safe_existing_git(folder, reference, sha):
    metadata = os.path.join(folder, ".git")
    # Both checkouts come from the same isolated git init. No config values
    # contain checkout paths, so compare all bytes without invoking Git here.
    if regular_bytes(os.path.join(metadata, "config"), 65536) != regular_bytes(os.path.join(reference, ".git", "config"), 65536):
        return False
    if not stat.S_ISDIR(os.lstat(os.path.join(metadata, "objects")).st_mode):
        return False
    for name in ("info", "objects/info", "hooks", "objects/pack", "objects/" + sha[:2]):
        directory = os.path.join(metadata, name)
        if os.path.lexists(directory) and not stat.S_ISDIR(os.lstat(directory).st_mode):
            return False
    for name in ("commondir", "objects/info/alternates", "info/attributes"):
        if os.path.lexists(os.path.join(metadata, name)):
            return False
    # Presence only: do not run Git here or parse pack indexes. An index is
    # evidence of packed storage, not proof that it contains this commit.
    loose = os.path.join(metadata, "objects", sha[:2], sha[2:])
    pack = os.path.join(metadata, "objects", "pack")
    if not (os.path.lexists(loose) and stat.S_ISREG(os.lstat(loose).st_mode)):
        if not os.path.isdir(pack) or not any(name.endswith(".idx") and stat.S_ISREG(os.lstat(os.path.join(pack, name)).st_mode)
                                             for name in os.listdir(pack)):
            return False
    hooks = os.path.join(metadata, "hooks")
    if os.path.isdir(hooks):
        for name in os.listdir(hooks):
            if not name.endswith(".sample") or not stat.S_ISREG(os.lstat(os.path.join(hooks, name)).st_mode):
                return False
    return True

def verify_extras(folder, tree):
    global active
    directories = {"/".join(name.split("/")[:i]) for name in tree for i in range(1, len(name.split("/")))}
    deadline = time.monotonic() + 120
    # Query only the verified temporary checkout. Verbose non-matching mode
    # returns one four-field response per path, allowing immediate pruning.
    active = subprocess.Popen(git + ["-C", temporary, "check-ignore", "--no-index", "--verbose", "--non-matching", "--stdin", "-z"],
                              env=dict(env, GIT_FLUSH="1"), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, start_new_session=True, bufsize=0)
    pending = b""
    def remaining():
        left = deadline - time.monotonic()
        if left <= 0:
            raise Refused("CLONE_FOLDER_EXISTS")
        return left
    def matching_rule(name):
        nonlocal pending
        raw = name.encode("utf-8")
        active.stdin.write(raw + b"\0")
        fields = []
        while len(fields) < 4:
            while b"\0" not in pending:
                if not select.select([active.stdout], [], [], remaining())[0]:
                    raise Refused("CLONE_FOLDER_EXISTS")
                chunk = os.read(active.stdout.fileno(), 65536)
                if not chunk or len(pending) + len(chunk) > 1024 * 1024:
                    raise Refused("CLONE_FOLDER_EXISTS")
                pending += chunk
            value, pending = pending.split(b"\0", 1)
            fields.append(value)
        source, line, pattern, matched = fields
        if matched != raw:
            raise Refused("CLONE_FOLDER_EXISTS")
        if source.decode("utf-8") not in tree or not pattern or pattern.startswith(b"!"):
            return None
        return pattern
    def directory_excluded(relative, name):
        # A trailing slash supplies directory type to Git for paths absent from
        # the temporary checkout, and the last matching rule decides, so any
        # negation (!node_modules/keep/, !node_modules/) means descend. Prune
        # only when that rule names this directory literally (such as
        # /node_modules or node_modules/): Git then excludes the directory
        # itself and no child can be re-included. Wildcard rules such as
        # node_modules/* or .yarn/* also match the string .yarn/ itself and can
        # be followed by re-inclusions, so the walk descends and checks each
        # child.
        slash = matching_rule(relative + "/")
        if slash is None:
            return False
        literal = slash.rstrip(b"/").rsplit(b"/", 1)[-1]
        return literal == name.encode("utf-8") and not any(c in slash for c in b"*?[\\")
    def walk_error(error):
        raise error
    try:
        for directory, dirs, files in os.walk(folder, followlinks=False, onerror=walk_error):
            remaining()
            if directory == folder:
                dirs[:] = [name for name in dirs if name != ".git"]
            for name in dirs[:] + files:
                remaining()
                full = os.path.join(directory, name)
                relative = os.path.relpath(full, folder).replace(os.sep, "/")
                if relative in tree or relative in directories:
                    continue
                is_directory = stat.S_ISDIR(os.lstat(full).st_mode)
                if is_directory:
                    if directory_excluded(relative, name):
                        dirs.remove(name)
                    continue
                if matching_rule(relative) is None:
                    return False
                if name in dirs:
                    dirs.remove(name)
        active.stdin.close()
        return active.wait(timeout=remaining()) in (0, 1)
    finally:
        if active.returncode is None:
            try:
                os.killpg(active.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        active.wait()
        active.stdin.close()
        active.stdout.close()
        active = None

def verify_working(folder, sha, tree, read_git, reference=None):
    try:
        if not stat.S_ISDIR(os.lstat(folder).st_mode) or not stat.S_ISDIR(os.lstat(os.path.join(folder, ".git")).st_mode):
            return False
        if regular_bytes(os.path.join(folder, ".git", "HEAD"), 41) != (sha + "\n").encode("ascii"):
            return False
        if reference is not None and not safe_existing_git(folder, reference, sha):
            return False
        for name, (mode, oid) in tree.items():
            data, executable = tracked_file(folder, name)
            if executable != (mode == "100755"):
                return False
            if reference is not None:
                if (data, executable) != tracked_file(reference, name):
                    return False
            elif hashlib.sha1(b"blob " + str(len(data)).encode("ascii") + b"\0" + data).hexdigest() != oid:
                return False
        return verify_extras(folder, tree)
    except (OSError, ValueError, UnicodeError, Refused, subprocess.TimeoutExpired):
        return False

def sweep(home):
    cutoff = time.time() - 1800
    for name in os.listdir(home):
        if not name.startswith((".campaign-board-clone-", ".campaign-board-stage-")):
            continue
        path = os.path.join(home, name)
        info = os.lstat(path)
        if path != stage and stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and info.st_mtime < cutoff:
            shutil.rmtree(path)

def publish(source, target):
    # Refuse an existing destination atomically, including an empty directory
    # created after our initial check. Plain rename could replace that folder.
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "linux":
        rename = libc.renameat2
        rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        rc = rename(-100, os.fsencode(source), -100, os.fsencode(target), 1)
    elif test_mode and sys.platform == "darwin":
        rename = libc.renamex_np
        rename.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        rc = rename(os.fsencode(source), os.fsencode(target), 4)
    else:
        raise Refused("CLONE_FAILED")
    if rc:
        if ctypes.get_errno() in (errno.EEXIST, errno.ENOTEMPTY):
            raise Refused("CLONE_FOLDER_EXISTS")
        raise Refused("CLONE_FAILED")

status, code, exit_code = "fail", "CLONE_FAILED", 20
try:
    if len(sys.argv) != 5 or not re.fullmatch(r"[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}", sys.argv[1]) or not re.fullmatch(r"[0-9a-f]{40}", sys.argv[2]) or not re.fullmatch(r"[0-9a-fA-F]{40}", sys.argv[3]):
        raise Refused("CLONE_ARGUMENTS")
    # These hooks are refused, not merely ignored, outside explicit test mode.
    hooks = ("CAMPAIGN_BOARD_CLONE_HOME", "CAMPAIGN_BOARD_CLONE_URL", "CAMPAIGN_BOARD_CLONE_ID", "CAMPAIGN_BOARD_PYTHON")
    if not test_mode and any(key in os.environ for key in hooks):
        raise Refused("CLONE_ARGUMENTS")
    basic_env = {"PATH": "/usr/bin:/bin", "LC_ALL": "C"}
    id_command = os.environ.get("CAMPAIGN_BOARD_CLONE_ID", "/usr/bin/id") if test_mode else "/usr/bin/id"
    if not absolute(id_command):
        raise Refused("CLONE_ARGUMENTS")
    uid = capture([id_command, "-u"], basic_env).decode("ascii").strip()
    if os.getuid() == 0 or uid == "0":
        raise Refused("RUN_AS_ROOT")
    if test_mode and "CAMPAIGN_BOARD_CLONE_HOME" in os.environ:
        home = os.environ["CAMPAIGN_BOARD_CLONE_HOME"]
    else:
        account = capture(["/usr/bin/id", "-un"], basic_env).decode("ascii").strip()
        record = capture(["/usr/bin/getent", "passwd", account], basic_env).decode("utf-8").rstrip("\n")
        fields = record.split(":")
        if len(fields) != 7 or "\n" in record or "\r" in record or fields[0] != account or fields[2] != uid:
            raise Refused("HOME_INVALID")
        home = fields[5]
    if home.endswith("/"):
        home = home[:-1]
    if not home or not absolute(home) or not os.path.isdir(home):
        raise Refused("HOME_INVALID")
    env = dict(basic_env, GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null",
               GIT_NO_REPLACE_OBJECTS="1", GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0",
               GIT_ASKPASS="/usr/bin/false", GIT_ATTR_NOSYSTEM="1",
               GIT_SSL_CAINFO="/etc/ssl/certs/ca-certificates.crt")
    git = ["/usr/bin/git", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
           "-c", "protocol.file.allow=never", "-c", "core.askPass=/usr/bin/false",
           "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "credential.helper=",
           "-c", "init.templateDir=", "-c", "core.autocrlf=false", "-c", "core.attributesFile=/dev/null",
           "-c", "core.excludesFile=/dev/null"]
    url = "https://github.com/" + sys.argv[1] + ".git"
    if test_mode and "CAMPAIGN_BOARD_CLONE_URL" in os.environ:
        url = os.environ["CAMPAIGN_BOARD_CLONE_URL"]
        if not url.startswith("file:///") or any(ord(c) < 32 for c in url):
            raise Refused("CLONE_ARGUMENTS")
        git += ["-c", "protocol.file.allow=always"]
    # The launcher provides the path of this script as an internal final argument.
    candidate = os.path.dirname(os.path.abspath(sys.argv[4]))
    if (os.path.basename(sys.argv[4]) != "clone.sh"
            or not re.fullmatch(re.escape(home) + r"/\.campaign-board-stage-[A-Za-z0-9]{8}", candidate)):
        raise Refused("CLONE_STAGE_FAILED")
    info = os.lstat(candidate)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise Refused("CLONE_STAGE_FAILED")
    stage = candidate
    try:
        manifest = read_manifest(stage, sys.argv[3])
    except (OSError, ValueError, UnicodeError):
        raise Refused("CLONE_MISMATCH")
    sha, x = sys.argv[2], sys.argv[3].lower()
    target = os.path.join(home, "campaign-board")
    sweep(home)
    temporary = tempfile.mkdtemp(prefix=".campaign-board-clone-", dir=home)
    capture(git + ["init", "-q", "--object-format=sha1", temporary], env)
    def read_git(*args, **kwargs):
        return capture(git + ["-C", temporary] + list(args), env, **kwargs)
    deadline = time.monotonic() + 540
    for revision in dict.fromkeys((x, sha)):
        read_git("fetch", "--no-tags", "--depth=1", "--", url, revision, timeout=deadline - time.monotonic())
        if read_git("rev-parse", revision + "^{commit}").strip().decode("ascii") != revision:
            raise Refused("CLONE_MISMATCH")
    try:
        tree = verify_release(x, sha, manifest, read_git)
    except (OSError, ValueError, UnicodeError, Refused):
        raise Refused("CLONE_MISMATCH")
    read_git("checkout", "--detach", "--force", sha, timeout=120)
    if not verify_working(temporary, sha, tree, read_git):
        raise Refused("CLONE_MISMATCH")
    if os.path.lexists(target):
        if not verify_working(target, sha, tree, read_git, reference=temporary):
            raise Refused("CLONE_FOLDER_EXISTS")
        status, code, exit_code = "skip", "CLONE_PRESENT", 0
    else:
        publish(temporary, target)
        temporary = None
        status, code, exit_code = "ok", "CLONE_OK", 0

except Refused as error:
    code = str(error)
    if code == "CLONE_FOLDER_EXISTS":
        status, exit_code = "need-user", 10
except subprocess.TimeoutExpired:
    code = "CLONE_TIMEOUT"
except Exception:
    code = "CLONE_FAILED"
finally:
    for folder in (temporary, stage):
        if folder is not None:
            try:
                shutil.rmtree(folder)
            except OSError:
                status, code, exit_code = "fail", "CLONE_FAILED", 20
print("@@board step=clone status=" + status + " code=" + code, flush=True)
sys.exit(exit_code)
PY
result=$?
case "$result" in 0|10|20) exit "$result" ;; esac
printf '@@board step=clone status=fail code=CLONE_FAILED\n'
exit 20
