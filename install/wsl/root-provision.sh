#!/bin/bash
# Standalone: release data never comes from an adjacent or user-owned file.
# Launch: /usr/bin/env -i /usr/bin/bash -p /root/campaign-board-provision.sh <action> [name]
# The launch boundary is required: Bash startup files run before this script.
set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
umask 022
exec 2>/dev/null
# Only these explicit hooks survive in test mode. Never inherit loader, shell,
# or Python startup settings into a re-exec or the Python process.
clean_environment=("PATH=$PATH" "LC_ALL=$LC_ALL")
test_keys=(TEST ROOT PYTHON APT_GET DPKG DPKG_QUERY SYSTEMCTL SYSTEMD LOCK_WAIT LOCK_POLL ACTION_LOCK_WAIT STOP_TIMEOUT USERADD USERDEL PASSWD OPENSSL UPDATE_CA_CERTIFICATES)
allowed=' PATH LC_ALL CAMPAIGN_BOARD_CLEAN PWD SHLVL _ '
if [ "${CAMPAIGN_BOARD_TEST:-}" = 1 ]; then
    for key in "${test_keys[@]}"; do
        key=CAMPAIGN_BOARD_$key
        allowed="$allowed$key "
        if [ "${!key+x}" = x ]; then clean_environment+=("$key=${!key}"); fi
    done
fi
unexpected=0
while IFS= read -r key; do
    case "$allowed" in *" $key "*) ;; *) unexpected=1 ;; esac
done < <(compgen -e)
unset BASH_ENV ENV PYTHONPATH PYTHONHOME LD_PRELOAD IFS
if [ "${CAMPAIGN_BOARD_CLEAN:-}" != 1 ]; then
    exec /usr/bin/env -i "${clean_environment[@]}" CAMPAIGN_BOARD_CLEAN=1 /bin/bash -p "$0" "$@"
fi
step=root-usage
case "${1:-}" in
    packages|owner|user|wslconf|ca|uninstall-user|uninstall-ca) step=root-$1 ;;
esac
fail() {
    printf '@@board step=%s status=fail code=%s\n' "$step" "$1"
    exit 20
}
[ "$unexpected" = 0 ] || fail ROOT_FAILED
[ "$(/usr/bin/id -u)" = 0 ] || fail ROOT_REQUIRED
python_command=/usr/bin/python3
if [ "${CAMPAIGN_BOARD_TEST:-}" = 1 ] && [ "${CAMPAIGN_BOARD_PYTHON+x}" = x ]; then
    case "$CAMPAIGN_BOARD_PYTHON" in /*) python_command=$CAMPAIGN_BOARD_PYTHON ;; *) fail ROOT_USAGE ;; esac
fi
[ -x "$python_command" ] || fail ROOT_FAILED
cd / || fail ROOT_FAILED
# Replacing the shell delivers signals directly to the Python cleanup trap.
exec /usr/bin/env -i "${clean_environment[@]}" "$python_command" -I -S -c '
import base64
import contextlib
import errno
import hashlib
import json
import os
import re
import secrets
import signal
import stat
import subprocess
import sys
import tempfile
import time

PACKAGES = [
    "ca-certificates", "curl", "git", "xz-utils", "bubblewrap", "socat", "webp",
    "python3.12", "python3.12-venv",
    "libasound2t64", "libatk-bridge2.0-0t64", "libatk1.0-0t64", "libatspi2.0-0t64",
    "libcairo2", "libcups2t64", "libdbus-1-3", "libdrm2", "libgbm1", "libglib2.0-0t64",
    "libnspr4", "libnss3", "libpango-1.0-0", "libx11-6", "libxcb1", "libxcomposite1",
    "libxdamage1", "libxext6", "libxfixes3", "libxkbcommon0", "libxrandr2", "xvfb",
    "fonts-noto-color-emoji", "fonts-unifont", "libfontconfig1", "libfreetype6",
    "xfonts-cyrillic", "xfonts-scalable", "fonts-liberation", "fonts-ipafont-gothic",
    "fonts-wqy-zenhei", "fonts-tlwg-loma-otf", "fonts-freefont-ttf",
]
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C", "DEBIAN_FRONTEND": "noninteractive"}
WSLCONF = "/etc/wsl.conf"
BACKUP = "/etc/wsl.conf.campaign-board.bak"
UNDO = "/etc/wsl.conf.campaign-board.undo"
MARKER = "/var/lib/campaign-board/created-users"
CERT = "/usr/local/share/ca-certificates/campaign-board-filter.crt"
CA_SUCCESS = "/var/lib/campaign-board/ca-success"
DENIED = set("root daemon bin sys sync games man lp mail news uucp proxy www-data backup list irc nobody messagebus syslog admin sudo adm wheel staff lxd docker plugdev netdev users".split())
SIGNALS = (signal.SIGHUP, signal.SIGINT, signal.SIGTERM)
interrupted_signal = None

class Refused(Exception):
    pass

def override(key, default):
    if os.environ.get("CAMPAIGN_BOARD_TEST") == "1":
        return os.environ.get("CAMPAIGN_BOARD_" + key, default)
    return default

def absolute(value):
    if not value.startswith("/") or ".." in value.split("/") or any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise Refused("ROOT_USAGE")
    return value

def command(name):
    prefix = "/usr/sbin/" if name in ("useradd", "userdel", "update-ca-certificates") else "/usr/bin/"
    return absolute(override(name.upper().replace("-", "_"), prefix + name))

def checkpoint():
    if interrupted_signal is not None:
        raise Refused("ROOT_INTERRUPTED")

def execute(args, *, check_interrupt=True, timeout=None, input=None, **kwargs):
    if check_interrupt:
        checkpoint()
    # Signal handlers only record the signal. Never unwind through a running
    # apt/dpkg child: wait for it to finish before entering service restoration.
    child = subprocess.Popen(args, env=ENV, **kwargs)
    try:
        stdout, stderr = child.communicate(input=input, timeout=timeout)
    except subprocess.TimeoutExpired:
        # Only bounded systemctl/openssl calls have a timeout, never apt/dpkg.
        child.kill()
        child.communicate()
        raise
    if check_interrupt:
        checkpoint()
    return subprocess.CompletedProcess(args, child.returncode, stdout, stderr)

def run(args, **kwargs):
    return execute(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, start_new_session=True, **kwargs)

@contextlib.contextmanager
def parent(path):
    # Production ancestors are root-owned and cannot be exchanged by a buyer.
    root = absolute(override("ROOT", "/"))
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in path.strip("/").split("/")[:-1]:
            info = os.fstat(fd)
            if info.st_uid != os.getuid() or info.st_mode & 0o022:
                raise ValueError("unsafe directory")
            try:
                os.mkdir(part, 0o700 if part == "campaign-board" else 0o755, dir_fd=fd)
            except FileExistsError:
                pass
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
            if part == "campaign-board":
                info = os.fstat(fd)
                if info.st_uid != os.getuid() or info.st_mode & 0o022:
                    raise ValueError("unsafe directory")
                os.fchmod(fd, 0o700)
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise ValueError("unsafe directory")
        yield fd, path.rsplit("/", 1)[1]
    finally:
        os.close(fd)

def regular(fd):
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022 or info.st_nlink != 1:
        raise ValueError("unsafe file")

def read(path):
    with parent(path) as (directory, name):
        try:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        except FileNotFoundError:
            return None
        with os.fdopen(fd, "rb") as stream:
            regular(stream.fileno())
            data = stream.read(1024 * 1024 + 1)
            if len(data) > 1024 * 1024:
                raise ValueError("oversize file")
            return data

def atomic(path, data, mode=0o644, once=False):
    with parent(path) as (directory, name):
        temporary = ".campaign-board-" + secrets.token_hex(16)
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=directory)
        try:
            with os.fdopen(fd, "wb") as stream:
                os.fchmod(stream.fileno(), mode)
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            if once:
                try:
                    os.link(temporary, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
                except FileExistsError:
                    pass
            else:
                os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
            os.fsync(directory)
        finally:
            try:
                os.unlink(temporary, dir_fd=directory)
            except FileNotFoundError:
                pass

def remove(path):
    if read(path) is None:
        return False
    with parent(path) as (directory, name):
        os.unlink(name, dir_fd=directory)
        os.fsync(directory)
    return True

def validate_name(name):
    if not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", name) or name in DENIED or name.startswith("systemd-"):
        raise Refused("ROOT_USAGE")

def account(name):
    import pwd
    try:
        entry = pwd.getpwnam(name)
    except KeyError:
        return None
    if not 1000 <= entry.pw_uid < 60000:
        raise Refused("USER_CONFLICT")
    return entry

def user_record(marker, name):
    records = [line for line in marker.splitlines() if line.split(b":", 1)[0] == name.encode("ascii")]
    if not records:
        return None
    # Legacy name:uid markers were never released. They are not ownership proof.
    if len(records) != 1 or not re.fullmatch(rb"[a-z_][a-z0-9_-]{0,31}:(?:pending|[0-9]+):[A-Za-z0-9]+", records[0]):
        return False
    _, uid, token = records[0].decode("ascii").split(":")
    if uid != "pending" and not 1000 <= int(uid) < 60000:
        return False
    return uid, token

def owns(entry, record):
    return bool(entry and record and 1000 <= entry.pw_uid < 60000
                and (record[0] == "pending" or entry.pw_uid == int(record[0]))
                and entry.pw_gecos == "campaign-board-" + record[1])

def set_user_record(marker, name, record):
    kept = b"".join(line + b"\n" for line in marker.splitlines() if line.split(b":", 1)[0] != name.encode("ascii"))
    if record is not None:
        kept += (name + ":" + str(record[0]) + ":" + record[1] + "\n").encode("ascii")
    atomic(MARKER, kept, 0o600)
    return kept

def finish_user(marker, name, entry, token):
    set_user_record(marker, name, (entry.pw_uid, token))
    # No interruption checkpoint between successful creation, durable ownership,
    # and the password lock. A retry also finishes an interrupted password lock.
    if run([command("passwd"), "-l", "--", name], check_interrupt=False).returncode:
        raise Refused("USER_FAILED")
    remove("/var/lib/campaign-board/uninstall-" + name)
    checkpoint()

def mail_directory(root):
    # Read only: login.defs must not create directories or block on a FIFO.
    settings = {}
    try:
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
        with os.fdopen(os.open(os.path.join(root, "etc/login.defs"), flags), "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > 1048576:
                raise Refused("USER_CONFLICT")
            data = stream.read(1048577)
            if len(data) > 1048576:
                raise Refused("USER_CONFLICT")
        # Match shadow 4.13 def_load: only LF separates records, only space
        # and tab separate keys, and the first quote terminates the value.
        # shadow reads 1024-byte fgets chunks of C strings: a longer line is
        # split into several records and a NUL ends a record early. Refuse
        # both instead of guessing which directory shadow would use.
        if b"\0" in data:
            raise Refused("USER_CONFLICT")
        for line in data.split(b"\n"):
            if len(line) >= 1023:
                raise Refused("USER_CONFLICT")
            line = line.rstrip(b" \t\r\n\v\f")
            if b"\r" in line:
                raise Refused("USER_CONFLICT")
            line = line.lstrip(b" \t")
            if not line or line.startswith(b"#"):
                continue
            fields = re.split(rb"[ \t]", line, maxsplit=1)
            if len(fields) != 2:
                continue
            value = fields[1].lstrip(b" \"\t").split(b"\"", 1)
            if len(value) == 2:
                suffix = value[1].lstrip(b" \t\r\n\v\f")
                if suffix and not suffix.startswith(b"#"):
                    raise Refused("USER_CONFLICT")
            if fields[0] == b"MAIL_DIR":
                settings[fields[0]] = value[0]
    except FileNotFoundError:
        pass
    except OSError:
        raise Refused("USER_CONFLICT")
    # MAIL_FILE is covered by the home check and never suppresses MAIL_DIR.
    value = os.fsdecode(settings.get(b"MAIL_DIR", b"/var/mail"))
    try:
        return absolute(value)
    except Refused:
        raise Refused("USER_CONFLICT")

def read_owner_marker():
    # Unlike read()/parent(), this ownership query never creates or chmods paths.
    root = absolute(override("ROOT", "/"))
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in MARKER.strip("/").split("/")[:-1]:
            info = os.fstat(fd)
            if info.st_uid != os.getuid() or info.st_mode & 0o022:
                raise ValueError("unsafe directory")
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise ValueError("unsafe directory")
        leaf = os.open(MARKER.rsplit("/", 1)[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        with os.fdopen(leaf, "rb") as stream:
            regular(stream.fileno())
            data = stream.read(1024 * 1024 + 1)
            if len(data) > 1024 * 1024:
                raise ValueError("oversize file")
            return data
    except FileNotFoundError:
        return None
    finally:
        os.close(fd)

def owner(name):
    try:
        entry = account(name)
    except Refused:
        return "need-user", "USER_NOT_OURS"
    record = user_record(read_owner_marker() or b"", name)
    if record and record[0] != "pending" and owns(entry, record):
        return "ok", "USER_OURS"
    return "need-user", "USER_NOT_OURS"

def user(name):
    import grp
    entry = account(name)
    marker = read(MARKER) or b""
    record = user_record(marker, name)
    if entry:
        if not os.path.isdir(entry.pw_dir):
            raise Refused("USER_CONFLICT")
        if record is None:
            return "skip", "USER_NOT_OURS"
        if record is not None:
            if not owns(entry, record):
                return "skip", "USER_NOT_OURS"
            finish_user(marker, name, entry, record[1])
        return "skip", "USER_PRESENT"
    if record is not None:
        marker = set_user_record(marker, name, None)
    if name == "ubuntu":
        raise Refused("USER_CONFLICT")
    try:
        grp.getgrnam(name)
    except KeyError:
        pass
    else:
        raise Refused("USER_CONFLICT")
    # useradd can adopt leftover paths. Never claim or later delete those bytes,
    # including dangling symlinks and paths owned by the next allocated uid.
    # Read-only existence check: parent() would refuse /var/mail (root:mail 2775
    # on Ubuntu) and would create missing folders. lstat never follows the leaf.
    root = absolute(override("ROOT", "/"))
    mail = mail_directory(root)
    paths = ["home/" + name, "var/mail/" + name]
    if mail is not None:
        paths.append(os.path.join(mail.lstrip("/"), name))
    for path in paths:
        try:
            os.lstat(os.path.join(root, path))
        except FileNotFoundError:
            pass
        except OSError:
            raise Refused("USER_CONFLICT")
        else:
            raise Refused("USER_CONFLICT")
    checkpoint()
    token = secrets.token_hex(8)
    marker = set_user_record(marker, name, ("pending", token))
    # useradd refuses a colon in the comment field, so the tag uses a dash.
    if run([command("useradd"), "-m", "-d", "/home/" + name, "-U", "-s", "/bin/bash", "-c", "campaign-board-" + token, "--", name], check_interrupt=False).returncode:
        raise Refused("USER_FAILED")
    entry = account(name)
    if not owns(entry, ("pending", token)):
        raise Refused("USER_FAILED")
    finish_user(marker, name, entry, token)
    return "ok", "USER_CREATED"

def config_lines(data):
    lines = data.splitlines(keepends=True)
    headers, defaults = [], []
    in_user = False
    for i, line in enumerate(lines):
        section = re.fullmatch(rb"[ \t]*\[([^]\r\n]+)\][ \t]*(?:[#;][^\r\n]*)?(?:\r\n|\n)?", line)
        if section:
            in_user = section[1].strip().lower() == b"user"
            if in_user:
                headers.append(i)
        elif in_user:
            match = re.fullmatch(rb"([ \t]*default[ \t]*=[ \t]*)([^\r\n]*?)([ \t]*(?:[#;][^\r\n]*)?)(\r\n|\n)?", line, re.I)
            if match:
                defaults.append((i, match))
    return lines, headers, defaults

def edit_wslconf(data, name):
    lines, headers, defaults = config_lines(data)
    value = name.encode("ascii")
    if defaults:
        # Edit the last definition without rewriting repeated sections.
        i, match = defaults[-1]
        lines[i] = match[1] + value + match[3] + (match[4] or b"")
        return b"".join(lines)
    newline = b"\r\n" if b"\r\n" in data else b"\n"
    if headers:
        i = headers[-1]
        ending = b"\r\n" if lines[i].endswith(b"\r\n") else b"\n"
        if not lines[i].endswith(b"\n"):
            lines[i] += newline
            ending = newline
        lines.insert(i + 1, b"default=" + value + ending)
        return b"".join(lines)
    return data + (newline if data and not data.endswith(b"\n") else b"") + b"[user]" + newline + b"default=" + value + newline

def undo_record(data):
    lines, headers, defaults = config_lines(data or b"")
    record = {"absent": data is None, "case": "value" if defaults else "line" if headers else "section"}
    if defaults:
        record["value"] = base64.b64encode(defaults[-1][1][2]).decode("ascii")
    elif data and not data.endswith(b"\n") and (not headers or headers[-1] == len(lines) - 1):
        # The editor adds a separator to an unterminated buyer line. Undo it
        # only when that exact line becomes the last remaining line.
        record["separator"] = base64.b64encode(lines[-1]).decode("ascii")
    return record

def config_default(data):
    defaults = config_lines(data or b"")[2]
    return defaults[-1][1][2].strip().decode("ascii", "surrogateescape") if defaults else None

def owned_default(name, marker):
    if name is None or not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", name):
        return False
    record = user_record(marker, name)
    if not record or record[0] == "pending":
        return False
    try:
        return owns(account(name), record)
    except Refused:
        return False

def write_wslconf(name):
    marker = read(MARKER) or b""
    owner = user_record(marker, name)
    if owner and owner[0] == "pending":
        raise Refused("USER_FAILED")
    original = read(WSLCONF)
    updated = edit_wslconf(original or b"", name)
    backup = read(BACKUP)  # Validate even a diagnostic-only backup.
    if backup is None:
        atomic(BACKUP, original or b"", once=True)
    owned = owned_default(name, marker)
    if not owned_default(config_default(original), marker):
        if owned:
            # The current file is the buyer state. Refresh before every takeover,
            # including retries of a failed configuration write.
            atomic(UNDO, json.dumps(undo_record(original)).encode("ascii"), 0o600)
        else:
            remove(UNDO)
    # While our default is current, keep the buyer record exactly as it is.
    # A missing record cannot be reconstructed from our own configuration.
    if updated != original:
        atomic(WSLCONF, updated)
    if not owned:
        remove(UNDO)
    if updated == original:
        return "skip", "WSLCONF_PRESENT"
    return "ok", "WSLCONF_UPDATED"

def wslconf(name):
    if account(name) is None:
        raise Refused("USER_CONFLICT")
    return write_wslconf(name)

def undo_wslconf(current, name, record):
    lines, headers, defaults = config_lines(current or b"")
    if not defaults or defaults[-1][1][2].strip() != name.encode("ascii"):
        return current
    i, match = defaults[-1]
    if not record:
        record = {"case": "line"}
    if record["case"] == "value":
        lines[i] = match[1] + base64.b64decode(record["value"], validate=True) + match[3] + (match[4] or b"")
    else:
        del lines[i]
        insertion = i
        if record["case"] == "section":
            header = max(h for h in headers if h < i)
            # Remove our appended header only if the section is still empty.
            # Buyer keys/comments in that section keep their header and bytes.
            next_line = lines[header + 1] if header + 1 < len(lines) else None
            if i == header + 1 and (next_line is None or re.match(rb"[ \t]*\[", next_line)):
                del lines[header]
                insertion = header
        if "separator" in record and insertion and insertion == len(lines):
            separator = base64.b64decode(record["separator"], validate=True)
            if lines[insertion - 1] in (separator + b"\n", separator + b"\r\n"):
                lines[insertion - 1] = separator
    result = b"".join(lines)
    return None if not result and record.get("absent") else result

def uninstall_user(name):
    marker = read(MARKER) or b""
    record = user_record(marker, name)
    if not record:
        return "skip", "USER_NOT_OURS"
    pending_path = "/var/lib/campaign-board/uninstall-" + name
    pending = read(pending_path)
    try:
        entry = account(name)
    except Refused:
        return "skip", "USER_NOT_OURS"
    if entry is not None and not owns(entry, record):
        return "skip", "USER_NOT_OURS"
    if record[0] == "pending":
        if entry is None:
            remove(pending_path)
            set_user_record(marker, name, None)
            return "skip", "USER_NOT_OURS"
        finish_user(marker, name, entry, record[1])
        marker = read(MARKER)
        record = user_record(marker, name)
        pending = None
    expected = (str(record[0]) + ":" + record[1]).encode("ascii")
    if pending is not None and pending != expected:
        return "skip", "USER_NOT_OURS"
    current = read(WSLCONF)
    read(BACKUP)  # Kept for diagnosis, never copied over buyer configuration.
    saved = read(UNDO)
    undo = json.loads(saved) if saved and config_default(current) == name else None
    updated = undo_wslconf(current, name, undo)
    if pending is None:
        atomic(pending_path, expected, 0o600)
    checkpoint()
    if updated != current:
        if updated is None:
            remove(WSLCONF)
        else:
            atomic(WSLCONF, updated)
    if config_default(updated) != name and not owned_default(config_default(updated), marker):
        remove(UNDO)
    if entry is not None and run([command("userdel"), "-r", "--", name]).returncode:
        raise Refused("USER_FAILED")
    checkpoint()
    # Ownership is the last record removed. Even a failure after removing the
    # uninstall record can resume when the account is already absent.
    # If userdel removed the account but left home/mail bytes, do not delete
    # those paths on retry. The next creation safely refuses the leftovers.
    if not owned_default(config_default(updated), marker):
        remove(UNDO)
    remove(pending_path)
    set_user_record(marker, name, None)
    return "ok", "USER_REMOVED"

def validate_ca(data):
    if len(data) > 65536:
        raise Refused("CA_INVALID")
    match = re.fullmatch(rb"\s*-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+)-----END CERTIFICATE-----\s*", data)
    if not match:
        raise Refused("CA_INVALID")
    try:
        der = base64.b64decode(re.sub(rb"\s", b"", match[1]), validate=True)
        # Require exactly one minimally encoded, definite-length DER SEQUENCE.
        # Do this independently of OpenSSL, which may tolerate extra bytes.
        if len(der) < 2 or der[0] != 0x30:
            raise ValueError()
        length = der[1]
        offset = 2
        if length & 0x80:
            count = length & 0x7f
            if not 1 <= count <= 4 or len(der) < offset + count or der[offset] == 0:
                raise ValueError()
            length = int.from_bytes(der[offset:offset + count], "big")
            offset += count
            if length < 128:
                raise ValueError()
        if offset + length != len(der):
            raise ValueError()
        for args in (["-outform", "DER"], ["-noout", "-ext", "basicConstraints"], ["-outform", "PEM"]):
            result = execute([command("openssl"), "x509", *args], input=data, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
            if result.returncode or (args == ["-outform", "DER"] and result.stdout != der) or (args[0] == "-noout" and not re.search(rb"\bCA:TRUE\b", result.stdout)):
                raise ValueError()
        return result.stdout
    except Refused:
        raise
    except Exception:
        raise Refused("CA_INVALID")

def ca_linked():
    root = absolute(override("ROOT", "/"))
    link = os.path.join(root, "etc/ssl/certs/campaign-board-filter.pem")
    target = os.path.join(root, CERT.lstrip("/"))
    with parent("/etc/ssl/certs/campaign-board-filter.pem"):
        return os.path.islink(link) and os.path.realpath(link) == os.path.realpath(target)

def ca():
    data = sys.stdin.buffer.read(65537)
    data = validate_ca(data)
    digest = hashlib.sha256(data).hexdigest().encode("ascii") + b"\n"
    if read(CERT) == data and read(CA_SUCCESS) == digest and ca_linked():
        return "skip", "CA_PRESENT"
    remove(CA_SUCCESS)
    atomic(CERT, data)
    if run([command("update-ca-certificates")]).returncode:
        raise Refused("CA_FAILED")
    checkpoint()
    if not ca_linked():
        raise Refused("CA_FAILED")
    atomic(CA_SUCCESS, digest, 0o600)
    return "ok", "CA_IMPORTED"

def uninstall_ca():
    remove(CA_SUCCESS)
    remove(CERT)
    if run([command("update-ca-certificates"), "--fresh"]).returncode:
        raise Refused("CA_FAILED")
    return "ok", "CA_REMOVED"

def packages():
    import fcntl
    for name in PACKAGES:
        if not re.fullmatch(r"[a-z0-9][a-z0-9+.-]*", name):
            raise Refused("APT_FAILED")
    with parent("/var/lib/campaign-board/provision.log") as (directory, name):
        fd = os.open(name, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=directory)
    with os.fdopen(fd, "ab", buffering=0) as log:
        regular(log.fileno())
        os.fchmod(log.fileno(), 0o600)
        def call(args, output=log, **kwargs):
            return execute(args, stdin=subprocess.DEVNULL, stdout=output, stderr=log, **kwargs)
        stop_timeout = float(override("STOP_TIMEOUT", "30"))
        if not 0 < stop_timeout <= 30:
            raise Refused("ROOT_USAGE")
        def service(action, **kwargs):
            try:
                return call([command("systemctl"), action, "unattended-upgrades"], timeout=stop_timeout if action == "stop" else 30, **kwargs)
            except subprocess.TimeoutExpired:
                raise Refused("APT_BUSY")
        present = True
        for name in PACKAGES:
            result = call([command("dpkg-query"), "-W", "-f=${Status}", name], subprocess.PIPE, start_new_session=True)
            if result.returncode or result.stdout != b"install ok installed":
                present = False
                break
        if present:
            return "skip", "PACKAGES_PRESENT"
        systemd = override("SYSTEMD", "")
        if not systemd:
            try:
                with open("/proc/1/comm", "rb") as stream:
                    systemd = "1" if stream.read(64).strip() == b"systemd" else "0"
            except OSError:
                systemd = "0"
        active = None
        try:
            if systemd == "1":
                state = service("is-active", check_interrupt=False)
                if state.returncode not in (0, 3, 4):
                    raise Refused("APT_FAILED")
                active = state.returncode == 0
                checkpoint()
                # apt-daily-upgrade.timer is not paused. Lock contention remains
                # possible and is handled by the bounded dpkg/apt lock waits.
                if active and service("stop").returncode:
                    raise Refused("APT_FAILED")
            limit = float(override("LOCK_WAIT", "300"))
            poll = float(override("LOCK_POLL", "10"))
            if not 0 < limit <= 300 or not 0 < poll <= 10:
                raise Refused("ROOT_USAGE")
            deadline = time.monotonic() + limit
            while True:
                checkpoint()
                busy = False
                with parent("/var/lib/dpkg/lock-frontend") as (directory, name):
                    fd = os.open(name, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o640, dir_fd=directory)
                try:
                    regular(fd)
                    # dpkg uses POSIX locks; also honor flock holders in tests.
                    try:
                        fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        fcntl.lockf(fd, fcntl.LOCK_UN)
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except OSError as error:
                        if error.errno not in (errno.EACCES, errno.EAGAIN):
                            raise
                        busy = True
                finally:
                    os.close(fd)
                if not busy:
                    with tempfile.TemporaryFile() as output:
                        result = execute([command("dpkg"), "--configure", "-a"], stdin=subprocess.DEVNULL, stdout=output, stderr=output, check_interrupt=False, start_new_session=True)
                        output.seek(0)
                        diagnostic = output.read(1024 * 1024)
                        log.write(diagnostic)
                        while True:
                            chunk = output.read(65536)
                            if not chunk:
                                break
                            log.write(chunk)
                    checkpoint()
                    if result.returncode == 0:
                        break
                    busy = bool(re.search(rb"(?:frontend|database).*lock.*(?:locked|another|unavailable)|lock.*(?:held by|another process)", diagnostic, re.I))
                    if not busy:
                        raise Refused("APT_FAILED")
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise Refused("APT_BUSY")
                time.sleep(min(poll, remaining))
                checkpoint()
                if time.monotonic() >= deadline:
                    raise Refused("APT_BUSY")
            options = ["-o", "DPkg::Lock::Timeout=300", "-o", "Dpkg::Options::=--force-confold", "-y"]
            for args in (["update"], ["--no-install-recommends", "install", *PACKAGES]):
                while True:
                    checkpoint()
                    with tempfile.TemporaryFile() as output:
                        result = execute([command("apt-get"), *options, *args], stdin=subprocess.DEVNULL, stdout=output, stderr=output, check_interrupt=False, start_new_session=True)
                        output.seek(0)
                        diagnostic = output.read(1024 * 1024)
                        log.write(diagnostic)
                        while True:
                            chunk = output.read(65536)
                            if not chunk:
                                break
                            log.write(chunk)
                    checkpoint()
                    if result.returncode == 0:
                        break
                    if not re.search(rb"Could not get lock|held by process", diagnostic, re.I):
                        raise Refused("APT_FAILED")
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise Refused("APT_BUSY")
                    time.sleep(min(poll, remaining))
                    checkpoint()
                    if time.monotonic() >= deadline:
                        raise Refused("APT_BUSY")
        finally:
            previous = {sig: signal.signal(sig, signal.SIG_IGN) for sig in SIGNALS}
            # Restore both directions, even if dpkg started an inactive service.
            try:
                if active is True:
                    if service("start", check_interrupt=False).returncode:
                        raise Refused("APT_FAILED")
                elif active is False:
                    state = service("is-active", check_interrupt=False)
                    if state.returncode not in (0, 3, 4):
                        raise Refused("APT_FAILED")
                    if state.returncode == 0 and service("stop", check_interrupt=False).returncode:
                        raise Refused("APT_FAILED")
            finally:
                for sig, handler in previous.items():
                    signal.signal(sig, handler)
    checkpoint()
    return "ok", "PACKAGES_INSTALLED"

@contextlib.contextmanager
def owner_lock():
    # Open existing state only. Never repair permissions or create lock paths.
    import fcntl
    limit = float(override("ACTION_LOCK_WAIT", "60"))
    if not 0 < limit <= 60:
        raise Refused("ROOT_USAGE")
    fd = None
    try:
        directory = os.open(absolute(override("ROOT", "/")), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for part in ("var", "lib", "campaign-board"):
                info = os.fstat(directory)
                if info.st_uid != os.getuid() or info.st_mode & 0o022:
                    raise ValueError("unsafe directory")
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
                os.close(directory)
                directory = child
            info = os.fstat(directory)
            if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
                raise ValueError("unsafe lock parent")
            fd = os.open("lock", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        finally:
            os.close(directory)
    except FileNotFoundError:
        yield False
        return
    try:
        regular(fd)
        if stat.S_IMODE(os.fstat(fd).st_mode) != 0o600:
            raise ValueError("unsafe lock mode")
        deadline = time.monotonic() + limit
        while True:
            checkpoint()
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as error:
                if error.errno not in (errno.EACCES, errno.EAGAIN):
                    raise
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise Refused("ROOT_BUSY")
            time.sleep(min(0.1, remaining))
        yield True
    finally:
        os.close(fd)

@contextlib.contextmanager
def action_lock():
    import fcntl
    limit = float(override("ACTION_LOCK_WAIT", "60"))
    if not 0 < limit <= 60:
        raise Refused("ROOT_USAGE")
    with parent("/var/lib/campaign-board/lock") as (directory, name):
        fd = os.open(name, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=directory)
    try:
        regular(fd)
        os.fchmod(fd, 0o600)
        deadline = time.monotonic() + limit
        while True:
            checkpoint()
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as error:
                if error.errno not in (errno.EACCES, errno.EAGAIN):
                    raise
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise Refused("ROOT_BUSY")
            time.sleep(min(0.1, remaining))
        yield
    finally:
        os.close(fd)

def arguments(args):
    counts = {"packages": 1, "owner": 2, "user": 2, "wslconf": 2, "ca": 1, "uninstall-user": 2, "uninstall-ca": 1}
    if not args or args[0] not in counts or len(args) != counts[args[0]]:
        raise Refused("ROOT_USAGE")
    if len(args) == 2:
        validate_name(args[1])
    return args

def progress(step, status, code):
    print("@@board step=" + step + " status=" + status + " code=" + code, flush=True)

def install_signal_handlers():
    global interrupted_signal
    interrupted_signal = None
    def interrupted(signum, frame):
        global interrupted_signal
        interrupted_signal = signum
    for sig in SIGNALS:
        signal.signal(sig, interrupted)

def main(args):
    install_signal_handlers()
    os.chdir("/")
    step = "root-" + args[0] if args and args[0] in ("packages", "owner", "user", "wslconf", "ca", "uninstall-user", "uninstall-ca") else "root-usage"
    status, code = "fail", "ROOT_FAILED"
    try:
        arguments(args)
        progress(step, "start", "ROOT_STARTED")
        actions = {"packages": packages, "owner": owner, "user": user, "wslconf": wslconf, "ca": ca, "uninstall-user": uninstall_user, "uninstall-ca": uninstall_ca}
        with (owner_lock() if args[0] == "owner" else action_lock()) as locked:
            if args[0] == "owner" and not locked:
                status, code = "need-user", "USER_NOT_OURS"
            else:
                status, code = actions[args[0]](*args[1:])
            checkpoint()
    except Refused as error:
        status, code = "fail", str(error)
    except Exception:
        pass
    try:
        progress(step, status, code)
    except OSError:
        # Prevent the interpreter shutdown flush from changing the exit to 120
        # after the caller closes its pipe.
        with open(os.devnull, "w") as sink:
            os.dup2(sink.fileno(), sys.stdout.fileno())
    return 20 if status == "fail" else 10 if status == "need-user" else 0

# ROOT_MAIN
sys.exit(main(sys.argv[1:]))
' "$@"
