"""Validate native Linux Claude paths and execute authenticated file descriptors."""
import hashlib
import json
import os
import re
import stat
import sys


NATIVE_DIRECTORIES = (".local", ".local/bin", ".local/share",
                      ".local/share/claude", ".local/share/claude/versions")


def check_ancestors(home):
    if not os.path.isabs(home) or os.path.realpath(home) != home:
        raise ValueError("Canonical account home required")
    ancestors = []
    directory = os.path.dirname(home)
    while True:
        ancestors.append(directory)
        parent = os.path.dirname(directory)
        if parent == directory:
            break
        directory = parent
    for directory in reversed(ancestors):
        info = os.lstat(directory)
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, os.getuid())
                or (info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX)):
            raise ValueError("Unsafe account ancestor")


def check_directory(directory):
    info = os.lstat(directory)
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid()
            or info.st_mode & 0o022):
        raise ValueError("Unsafe native directory")


def check_directories(home, link):
    check_ancestors(home)
    check_directory(home)
    for suffix in NATIVE_DIRECTORIES:
        if suffix != ".local/bin" or link:
            check_directory(os.path.join(home, suffix))


def repair_directories(home):
    # Installation only. Never chmod home, follow links, or touch foreign dirs.
    check_ancestors(home)
    check_directory(home)
    safe = {home}
    for suffix in NATIVE_DIRECTORIES:
        directory = os.path.join(home, suffix)
        if os.path.dirname(directory) not in safe:
            continue
        try:
            info = os.lstat(directory)
        except FileNotFoundError:
            continue
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            continue
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            opened = os.fstat(fd)
            if (opened.st_dev, opened.st_ino, opened.st_uid) != (info.st_dev, info.st_ino, os.getuid()):
                raise ValueError("Native directory changed")
            if opened.st_mode & 0o022:
                os.chmod(fd, stat.S_IMODE(opened.st_mode) & ~0o022)
        finally:
            os.close(fd)
        safe.add(directory)


def resolve(candidate, home):
    if not os.path.isabs(candidate) or not os.path.isabs(home):
        raise ValueError("Absolute account paths required")
    versions = os.path.join(home, ".local/share/claude/versions")
    resolved = os.path.realpath(candidate)
    if os.path.dirname(resolved) != versions or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", os.path.basename(resolved)):
        raise ValueError("Unexpected native version path")
    return resolved


def check_link(candidate, home, resolved):
    uid = os.getuid()
    info = os.lstat(candidate)
    if not stat.S_ISLNK(info.st_mode) or info.st_uid != uid:
        raise ValueError("Unsafe native link")
    parent = os.path.dirname(candidate)
    expected = os.path.join(home, ".local/bin")
    if parent != expected or os.path.realpath(parent) != expected:
        raise ValueError("Unexpected native link directory")
    if os.readlink(candidate) not in (resolved, os.path.relpath(resolved, os.path.dirname(candidate))):
        raise ValueError("Indirect native link")


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "repair":
        repair_directories(sys.argv[2])
        return
    mode, candidate, home = sys.argv[1:4]
    resolved = resolve(candidate, home)
    if mode == "path" and len(sys.argv) == 4:
        print(resolved)
        return
    if mode not in ("check", "run") or len(sys.argv) != (5 if mode == "run" else 4):
        raise ValueError("Invalid invocation")
    check_directories(home, candidate != resolved)
    if mode == "check" and candidate != resolved:
        check_link(candidate, home, resolved)
    if mode == "run":
        # The fetch used this exact version name. Do not follow a new symlink.
        if candidate != resolved:
            raise ValueError("Version path changed")
        with open(sys.argv[4], "rb") as source:
            raw = source.read(65537)
        if len(raw) > 65536:
            raise ValueError("Manifest too large")
        entry = json.loads(raw)["platforms"]["linux-x64"]
        checksum, size = entry["checksum"], entry["size"]
        if not isinstance(checksum, str) or not re.fullmatch(r"[0-9a-f]{64}", checksum):
            raise ValueError("Invalid checksum")
        if type(size) is not int or size <= 0:
            raise ValueError("Invalid size")
    # One descriptor prevents path replacement between checking and the
    # --version probe. It does not freeze the file's contents: a process running
    # as the buyer's own user can change them, the board's scripts and settings.
    # Such same-user tampering is outside what these checks can stop; the Mac
    # codesign check has the same limit.
    fd = os.open(resolved, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as binary:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o022 or not info.st_mode & 0o100
                or info.st_nlink != 1 or binary.read(4) != b"\x7fELF"):
            raise ValueError("Unsafe native file")
        if mode == "check":
            return
        if info.st_size != size:
            raise ValueError("Size mismatch")
        binary.seek(0)
        digest = hashlib.sha256()
        count = 0
        while True:
            chunk = binary.read(1024 * 1024)
            if not chunk:
                break
            count += len(chunk)
            if count > size:
                raise ValueError("Size changed")
            digest.update(chunk)
        after = os.fstat(fd)
        if (count != size or digest.hexdigest() != checksum
                or (info.st_size, info.st_mtime_ns, info.st_ctime_ns)
                != (after.st_size, after.st_mtime_ns, after.st_ctime_ns)):
            raise ValueError("Checksum or file changed")
        os.set_inheritable(fd, True)
        os.execve("/proc/self/fd/" + str(fd), [resolved, "--version"], os.environ)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, IndexError):
        sys.exit(2)
