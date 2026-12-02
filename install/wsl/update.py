#!/usr/bin/env python3
"""Owned-account updater. Never execute Git or checkout code in the live tree.

Only private temporary repositories are disposable. Staging and previous trees
are durable once journaled; even rollback leaves them available for support.
"""
import base64
import contextlib
import ctypes
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time

TEST = os.environ.get('CAMPAIGN_BOARD_TEST') == '1'
SHA = re.compile(r'[0-9a-f]{40}')
STEPS = ('node', 'python', 'claude-install', 'claude-status', 'deps', 'browser', 'configure', 'doctor')
NEED_USER = {'UPDATE_BOARD_OPEN', 'UPDATE_FOLDER_IN_USE', 'UPDATE_PORT_IN_USE', 'UPDATE_LOCAL_CHANGES', 'UPDATE_GIT_CONFIG',
             'UPDATE_COLLISION', 'UPDATE_BUSY', 'UPDATE_RUN_ACTIVE', 'UPDATE_UNKNOWN', 'UPDATE_STOP_FAILED',
             'UPDATE_ROLLED_BACK', 'UPDATE_JOURNAL_PENDING'}


class Refused(Exception):
    def __init__(self, code, item=''):
        self.code, self.item = code, item


DIAGNOSTIC_CODES = {'UPDATE_BUSY', 'UPDATE_PORT_IN_USE', 'UPDATE_FOLDER_IN_USE', 'UPDATE_STOP_FAILED'}


def diagnostic(reason, pid=0, comm='unknown', inode=0):
    # comm is process-controlled: only fixed program names may leave the machine.
    # Never print paths, cmdline bytes, exception messages, or arbitrary comm text.
    comm = comm if comm in ('node', 'next-server', 'bash', 'python3', 'editor') else 'unknown'
    print(f'@@diag update reason={reason} pid={int(pid)} comm={comm} inode={int(inode)}', file=sys.stderr, flush=True)


def refuse(code, item='', *, reason=None, pid=0, comm='unknown', inode=0):
    if code in DIAGNOSTIC_CODES:
        diagnostic(reason or 'state-invalid', pid, comm, inode)
    raise Refused(code, item)


def regular(path, limit=16 * 1024 * 1024):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise ValueError('not a bounded regular file')
        data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError('oversized file')
        return data


def directory(path):
    info = os.lstat(path)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise ValueError('not an owned directory')
    return info


def exists(path):
    return os.path.lexists(path)


def relative(name):
    # Buyer filenames are Linux names, not shell words or manifest records.
    # NUL-delimited Git input and dirfd moves preserve spaces/newlines literally.
    return (isinstance(name, str) and bool(name) and not name.startswith('/') and
            '\0' not in name and all(p not in ('', '.', '..') for p in name.split('/')))


def release_path(name):
    return (relative(name) and '.git' not in name.split('/') and
            not any(ord(c) < 32 or ord(c) == 127 for c in name) and '\\' not in name and ':' not in name)


def head(folder):
    directory(folder)
    directory(folder / '.git')
    data = regular(folder / '.git/HEAD', 41)
    if not re.fullmatch(b'[0-9a-f]{40}\n', data):
        raise ValueError('not a detached release')
    return data[:-1].decode('ascii')


def sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def sync_tree(folder):
    # Git's default durability settings do not fsync every checkout blob.
    # Persist the isolated build before a durable journal can refer to it.
    for root, dirs, files in os.walk(folder, topdown=False, followlinks=False):
        for name in files:
            fd = os.open(Path(root) / name, os.O_RDONLY | os.O_NOFOLLOW)
            try:
                if not stat.S_ISREG(os.fstat(fd).st_mode):
                    raise ValueError('nonregular build file')
                os.fsync(fd)
            finally:
                os.close(fd)
        sync_dir(root)


def fault(point):
    # Real-Windows CI only: no pause-file race and no fixture home/proc overrides.
    if (TEST and os.environ.get('CAMPAIGN_BOARD_CI_RUNNER') == '1' and
            os.environ.get('CAMPAIGN_BOARD_CI_UPDATE_CRASH') == 'after-env' and point == 'renamed:0'):
        os.kill(os.getpid(), signal.SIGKILL)
    if not TEST or os.environ.get('CAMPAIGN_BOARD_UPDATE_POINT') != point:
        return
    pause = os.environ.get('CAMPAIGN_BOARD_UPDATE_PAUSE')
    if not pause:
        return
    Path(pause + '.ready').touch(mode=0o600)
    end = time.monotonic() + 90
    while not exists(pause + '.resume'):
        if time.monotonic() > end:
            refuse('UPDATE_FAILED')
        time.sleep(.02)


@contextlib.contextmanager
def parent_fd(root, name, create=False):
    """Walk directory descriptors without following any symlink component."""
    if not relative(name):
        raise ValueError('unsafe path')
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in name.split('/')[:-1]:
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                    os.fsync(fd)
                except FileExistsError:
                    pass
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            if os.fstat(child).st_uid != os.getuid():
                os.close(child)
                raise ValueError('foreign directory')
            os.close(fd)
            fd = child
        yield fd, name.split('/')[-1]
    finally:
        os.close(fd)


def resolve_rename():
    libc = ctypes.CDLL(None, use_errno=True)
    try:
        if sys.platform == 'linux':
            fn, no_replace = libc.renameat2, 1
        elif TEST and sys.platform == 'darwin':
            fn, no_replace = libc.renameatx_np, 4
        else:
            refuse('UPDATE_FAILED')
    except AttributeError:
        refuse('UPDATE_FAILED')
    fn.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    return fn, no_replace


RENAME = None


def rename_at(src_fd, src, dst_fd, dst, exchange=False):
    global RENAME
    if RENAME is None:
        RENAME = resolve_rename()
    fn, no_replace = RENAME
    flag = 2 if exchange else no_replace
    if fn(src_fd, os.fsencode(src), dst_fd, os.fsencode(dst), flag):
        if ctypes.get_errno() in (errno.EEXIST, errno.ENOTEMPTY, errno.ENOENT):
            refuse('UPDATE_CONFLICT')
        raise OSError(ctypes.get_errno(), 'rename failed')
    os.fsync(src_fd)
    os.fsync(dst_fd)


def move(src_root, dst_root, name):
    with parent_fd(src_root, name) as (sf, sn), parent_fd(dst_root, name, True) as (df, dn):
        rename_at(sf, sn, df, dn)


def sibling_move(src, dst, exchange=False):
    fd = os.open(src.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if src.parent != dst.parent:
            raise ValueError('not siblings')
        rename_at(fd, src.name, fd, dst.name, exchange)
    finally:
        os.close(fd)


def fingerprint(path):
    info = os.lstat(path)
    kind = 'directory' if stat.S_ISDIR(info.st_mode) else 'symlink' if stat.S_ISLNK(info.st_mode) else 'file' if stat.S_ISREG(info.st_mode) else None
    if kind is None or info.st_uid != os.getuid():
        refuse('UPDATE_LOCAL_CHANGES')
    value = dict(type=kind, inode=info.st_ino, size=info.st_size, mtime=info.st_mtime_ns)
    if kind == 'symlink':
        value['link'] = os.readlink(path)
    return value


def inventory(folder, skip_git=True):
    """Complete lstat inventory, including empty directories and dangling links."""
    found = {}
    def walk(root):
        with os.scandir(root) as entries:
            for entry in entries:
                if skip_git and root == folder and entry.name == '.git':
                    continue
                p = Path(entry.path)
                name = p.relative_to(folder).as_posix()
                if not relative(name):
                    refuse('UPDATE_LOCAL_CHANGES')
                found[name] = fingerprint(p)
                if found[name]['type'] == 'directory':
                    walk(p)
    walk(folder)
    # Recursive counts are durable too; no subsequent walk follows a link.
    counts = {name: 0 for name, info in found.items() if info['type'] == 'directory'}
    for name in found:
        for i in range(1, len(name.split('/'))):
            parent = '/'.join(name.split('/')[:i])
            if parent in counts:
                counts[parent] += 1
    for name, count in counts.items():
        found[name]['entries'] = count
    return found


def read_manifest(file, sha):
    lines = regular(file, 8 * 1024 * 1024).decode('utf8').split('\n')
    if lines and lines[-1] == '':
        lines.pop()
    lines = [line.removesuffix('\r') for line in lines]
    if not lines or lines[0] != '# commit ' + sha:
        raise ValueError('manifest header')
    values = {}
    for line in lines[1:]:
        match = re.fullmatch(r'([0-9a-f]{64})  (.+)', line)
        if not match:
            raise ValueError('manifest record')
        digest, name = match.groups()
        if not release_path(name) or name == 'MANIFEST.sha256' or name in values:
            raise ValueError('manifest path')
        values[name] = digest
    if not 0 < len(values) <= 20000:
        raise ValueError('manifest size')
    return values


class Repository:
    def __init__(self, home, url, sha, manifest):
        self.folder = Path(tempfile.mkdtemp(prefix='.campaign-board-upd-tmp-', dir=home))
        self.env = dict(PATH='/usr/bin:/bin', HOME=str(home), LC_ALL='C', GIT_CONFIG_NOSYSTEM='1',
                        GIT_CONFIG_GLOBAL='/dev/null', GIT_NO_REPLACE_OBJECTS='1', GIT_TERMINAL_PROMPT='0',
                        GIT_OPTIONAL_LOCKS='0', GIT_ASKPASS='/usr/bin/false', GIT_ATTR_NOSYSTEM='1')
        self.command = [os.environ.get('CAMPAIGN_BOARD_UPDATE_GIT', '/usr/bin/git') if TEST else '/usr/bin/git',
                        '--no-optional-locks', '--no-replace-objects']
        settings = {'core.hooksPath': '/dev/null', 'protocol.allow': 'never', 'protocol.https.allow': 'always',
                    'protocol.file.allow': 'always' if TEST and url.startswith('file:///') else 'never',
                    'core.fsmonitor': 'false', 'core.askPass': '', 'http.sslVerify': 'true', 'http.proxy': '',
                    'http.curloptResolve': '', 'core.alternateRefsCommand': '', 'core.attributesFile': '/dev/null',
                    'core.excludesFile': '/dev/null', 'maintenance.auto': 'false', 'gc.auto': '0',
                    'credential.helper': '', 'fetch.fsckObjects': 'true', 'transfer.fsckObjects': 'true',
                    'http.followRedirects': 'false', 'fetch.recurseSubmodules': 'false', 'submodule.recurse': 'false',
                    'init.templateDir': '', 'core.autocrlf': 'false'}
        for key, value in settings.items():
            self.command.extend(('-c', key + '=' + value))
        try:
            self.git('init', '-q', '--object-format=sha1', '.')
            self.git('fetch', '--no-tags', '--depth=1', '--', url, sha, timeout=300)
            if self.git('rev-parse', sha + '^{commit}').strip().decode() != sha:
                raise ValueError('wrong commit')
            self.git('checkout', '-q', '--detach', sha, timeout=120)
            self.tree = {}
            for record in self.git('ls-tree', '-rz', '--full-tree', sha).split(b'\0'):
                if not record:
                    continue
                meta, raw = record.split(b'\t', 1)
                mode, kind, oid = meta.decode('ascii').split(' ')
                name = raw.decode('utf8')
                if mode not in ('100644', '100755') or kind != 'blob' or not release_path(name):
                    raise ValueError('unsafe tracked file')
                content = regular(self.folder / name, 1024 * 1024 * 1024)
                self.tree[name] = {'digest': hashlib.sha256(content).hexdigest(), 'executable': mode == '100755'}
            if any(name not in self.tree or self.tree[name]['digest'] != digest for name, digest in manifest.items()):
                raise ValueError('manifest mismatch')
            extra = set(self.tree) - set(manifest)
            paths = sorted({'/'.join(n.split('/')[:i]) for n in extra for i in range(1, len(n.split('/')) + 1)})
            if paths:
                fields = self.git('check-attr', '--cached', '-z', '--stdin', 'export-ignore', data=('\0'.join(paths) + '\0').encode()).split(b'\0')
                ignored = {fields[i].decode() for i in range(0, len(fields) - 1, 3) if fields[i + 2] == b'set'}
                if any(not any('/'.join(n.split('/')[:i]) in ignored for i in range(1, len(n.split('/')) + 1)) for n in extra):
                    raise ValueError('unlisted tracked file')
        except BaseException:
            self.close()
            raise

    def close(self):
        # This path never contains buyer files, and is never staging.
        if self.folder is not None:
            shutil.rmtree(self.folder)
            self.folder = None

    def git(self, *args, data=None, timeout=30, allowed=(0,)):
        proc = subprocess.Popen(self.command + list(args), cwd=self.folder, env=self.env,
                                stdin=subprocess.PIPE if data is not None else subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
        try:
            out = proc.communicate(data, timeout=timeout)[0]
            if proc.returncode not in allowed:
                refuse('UPDATE_FAILED')
            return out
        finally:
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            proc.stdout.close()

    def ignored(self, entries):
        """Batch NUL protocol. Literal excluded directories cover all descendants."""
        result = set()
        # Query directories first, pruning only literal whole-folder rules, as clone does.
        directories = sorted((n for n, v in entries.items() if v['type'] == 'directory'), key=lambda n: (n.count('/'), n))
        covered = set()
        def query(names):
            if not names:
                return []
            raw = ('\0'.join(names) + '\0').encode('utf8')
            fields = self.git('check-ignore', '--no-index', '--verbose', '--non-matching', '--stdin', '-z', data=raw, allowed=(0, 1)).split(b'\0')
            if len(fields) != len(names) * 4 + 1:
                raise ValueError('ignore output')
            if any(fields[4*i+3] != name.encode('utf8') for i, name in enumerate(names)):
                raise ValueError('ignore path mismatch')
            return [(fields[i].decode(), fields[i+2].decode(), fields[i+3].decode()) for i in range(0, len(fields)-1, 4)]
        # Batch each depth, omitting descendants of a literal whole-folder rule.
        # Large node_modules trees therefore need only the root rule query.
        def is_covered(name):
            return any('/'.join(name.split('/')[:i]) in covered for i in range(1, len(name.split('/')) + 1))
        levels = {}
        for name in directories:
            levels.setdefault(name.count('/'), []).append(name)
        for names in levels.values():
            for source, pattern, named in query([n + '/' for n in names if not is_covered(n)]):
                name = named[:-1]
                if source in self.tree and pattern and not pattern.startswith('!'):
                    result.add(name)
                    if pattern.rstrip('/').rsplit('/', 1)[-1] == name.rsplit('/', 1)[-1] and not any(c in pattern for c in '*?[\\'):
                        covered.add(name)
        remaining = []
        for name in entries:
            if any('/'.join(name.split('/')[:i]) in covered for i in range(1, len(name.split('/')) + 1)):
                result.add(name)
            elif name not in result:
                remaining.append(name + '/' if entries[name]['type'] == 'directory' else name)
        for source, pattern, name in query(remaining):
            if source in self.tree and pattern and not pattern.startswith('!'):
                result.add(name.rstrip('/'))
        return result


def verify_metadata(folder, reference_config, sha):
    directory(folder / '.git')
    if head(folder) != sha:
        refuse('UPDATE_LOCAL_CHANGES')
    if regular(folder / '.git/config', 65536) != reference_config:
        refuse('UPDATE_GIT_CONFIG')
    directory(folder / '.git/objects')
    for name in ('info', 'objects/info', 'hooks', 'objects/pack', 'objects/' + sha[:2]):
        if exists(folder / '.git' / name):
            directory(folder / '.git' / name)
    for name in ('commondir', 'objects/info/alternates', 'info/attributes', 'config.worktree'):
        if exists(folder / '.git' / name):
            refuse('UPDATE_LOCAL_CHANGES')
    hooks = folder / '.git/hooks'
    if exists(hooks) and any(not p.name.endswith('.sample') or not stat.S_ISREG(os.lstat(p).st_mode) for p in hooks.iterdir()):
        refuse('UPDATE_LOCAL_CHANGES')
    loose = folder / '.git/objects' / sha[:2] / sha[2:]
    pack = folder / '.git/objects/pack'
    if not (exists(loose) and stat.S_ISREG(os.lstat(loose).st_mode)) and not (exists(pack) and any(p.suffix == '.idx' and stat.S_ISREG(os.lstat(p).st_mode) for p in pack.iterdir())):
        refuse('UPDATE_LOCAL_CHANGES')


def verify_tracked(folder, tree):
    for name, spec in tree.items():
        try:
            with parent_fd(folder, name) as (fd, leaf):
                f = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
                with os.fdopen(f, 'rb') as stream:
                    info = os.fstat(stream.fileno())
                    if not stat.S_ISREG(info.st_mode) or bool(info.st_mode & 0o111) != spec['executable']:
                        refuse('UPDATE_LOCAL_CHANGES')
                    digest = hashlib.sha256()
                    for block in iter(lambda: stream.read(1024 * 1024), b''):
                        digest.update(block)
                    if digest.hexdigest() != spec['digest']:
                        refuse('UPDATE_LOCAL_CHANGES')
        except (OSError, ValueError):
            refuse('UPDATE_LOCAL_CHANGES')


def regenerable(name):
    return any(p in ('.next', '__pycache__') or p.endswith('.tsbuildinfo') for p in name.split('/'))


def carry_plan(old, new, live):
    try:
        verify_metadata(live, regular(old.folder / '.git/config', 65536), head(old.folder))
        verify_tracked(live, old.tree)
        all_entries = inventory(live)
        parents = {'/'.join(n.split('/')[:i]) for n in old.tree for i in range(1, len(n.split('/')))}
        extras = {n: v for n, v in all_entries.items() if n not in old.tree and n not in parents}
        if set(extras) - old.ignored(extras):
            refuse('UPDATE_LOCAL_CHANGES')
    except (OSError, ValueError):
        refuse('UPDATE_LOCAL_CHANGES')
    kept = {n: v for n, v in extras.items() if not regenerable(n)}
    # Retain cache-containing ancestor directories in old; carry their eligible children.
    split = {'/'.join(n.split('/')[:i]) for n in extras if regenerable(n) for i in range(1, len(n.split('/')))}
    eligible = {n: v for n, v in kept.items() if n not in split}
    if set(kept) - new.ignored(kept):
        refuse('UPDATE_COLLISION')
    tracked_parents = {'/'.join(n.split('/')[:i]) for n in new.tree for i in range(1, len(n.split('/')))}
    for name in kept:
        if name in new.tree or name in tracked_parents or any('/'.join(name.split('/')[:i]) in new.tree for i in range(1, len(name.split('/')))):
            refuse('UPDATE_COLLISION')
    roots = [n for n in eligible if not any('/'.join(n.split('/')[:i]) in eligible for i in range(1, len(n.split('/'))))]
    roots.sort(key=lambda n: (n != '.env.local', n))
    return ([{'path': n, **eligible[n], 'children': {p[len(n)+1:]: v for p, v in eligible.items() if p.startswith(n + '/')}} for n in roots], set(all_entries))


def valid_identity(value):
    return type(value) is int and value >= 0


def inode(path):
    info = directory(path)
    return info.st_ino


def same_filesystem(home, *folders):
    device = directory(home).st_dev
    if any(directory(folder).st_dev != device for folder in folders):
        refuse('UPDATE_CONFLICT')


def unique_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError('duplicate JSON key')
        value[key] = item
    return value


def read_journal(home, state=None):
    file = (state / 'update-journal.json') if state is not None else home / '.campaign-board/update-journal.json'
    return read_journal_file(home, file)


def read_journal_file(home, file):
    if not exists(file):
        return None
    try:
        directory(file.parent)
        info = os.lstat(file)
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1:
            raise ValueError('journal ownership')
        j = json.loads(regular(file, 64 * 1024 * 1024), object_pairs_hook=unique_object)
        required = {'version', 'state', 'repository', 'oldX', 'newX', 'staging', 'previous', 'carry', 'oldTree', 'oldConfig', 'liveInode', 'stageInode'}
        done_fields = {'version', 'state', 'newX'}
        if isinstance(j, dict) and set(j) == done_fields and j.get('state') == 'done':
            if type(j['version']) is not int or j['version'] != 1 or not isinstance(j['newX'], str) or not SHA.fullmatch(j['newX']):
                raise ValueError('done journal')
            return j
        if not isinstance(j, dict) or set(j) != required or type(j['version']) is not int or j['version'] != 1:
            raise ValueError('journal schema')
        if not all(isinstance(j[k], str) and SHA.fullmatch(j[k]) for k in ('oldX', 'newX')):
            raise ValueError('journal pins')
        if not re.fullmatch(r'[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}', j['repository']):
            raise ValueError('repository')
        if not isinstance(j['staging'], str) or not re.fullmatch(re.escape(str(home)) + r'/\.campaign-board-update-[0-9a-f]{32}', j['staging']):
            raise ValueError('staging')
        if not isinstance(j['previous'], str) or not re.fullmatch(re.escape(str(home)) + r'/\.campaign-board-previous-' + j['oldX'] + r'-[0-9a-f]{32}', j['previous']):
            raise ValueError('previous')
        if not valid_identity(j['liveInode']) or (j['stageInode'] is not None and not valid_identity(j['stageInode'])):
            raise ValueError('inodes')
        if not isinstance(j['oldConfig'], str) or len(j['oldConfig']) > 131072:
            raise ValueError('config')
        bytes.fromhex(j['oldConfig'])
        if not isinstance(j['oldTree'], dict) or not j['oldTree'] or len(j['oldTree']) > 100000:
            raise ValueError('old tree')
        for name, value in j['oldTree'].items():
            if not release_path(name) or not isinstance(value, dict) or set(value) != {'digest', 'executable'} or type(value['executable']) is not bool or not re.fullmatch('[0-9a-f]{64}', value['digest']):
                raise ValueError('tree record')
        if not isinstance(j['carry'], list):
            raise ValueError('carry')
        paths = set()
        def check_entry(v):
            if not isinstance(v, dict) or v.get('type') not in ('directory', 'file', 'symlink'):
                raise ValueError('entry')
            if not all(type(v.get(k)) is int and v[k] >= 0 for k in ('inode', 'size')):
                raise ValueError('entry identity')
            if type(v.get('mtime')) is not int or 'dev' in v:
                raise ValueError('entry timestamp or device')
            if v['type'] == 'directory' and (type(v.get('entries')) is not int or v['entries'] < 0):
                raise ValueError('entry count')
            if v['type'] == 'symlink' and not isinstance(v.get('link'), str):
                raise ValueError('link')
        for entry in j['carry']:
            check_entry(entry)
            name = entry.get('path')
            if not relative(name) or name.split('/')[0] == '.git' or regenerable(name) or name in paths or name in j['oldTree']:
                raise ValueError('carry path')
            paths.add(name)
            if not isinstance(entry.get('children'), dict):
                raise ValueError('children')
            for child, info in entry['children'].items():
                if not relative(child):
                    raise ValueError('child path')
                check_entry(info)
            if entry['type'] != 'directory' and entry['children']:
                raise ValueError('leaf children')
            if entry['type'] == 'directory' and entry['entries'] != len(entry['children']):
                raise ValueError('child count')
        if any('/'.join(n.split('/')[:i]) in paths for n in paths for i in range(1, len(n.split('/')))):
            raise ValueError('overlapping carry')
        state = j['state']
        if state not in ('planned', 'swapping', 'swapped', 'done', 'rolled-back', 'superseded'):
            match = re.fullmatch(r'(moving|moved):(0|[1-9][0-9]*)', state)
            if not match or int(match[2]) >= len(j['carry']):
                raise ValueError('state')
        if state != 'planned' and j['stageInode'] is None:
            # A planned crash before staging can still be fully rolled back.
            if state != 'rolled-back':
                raise ValueError('missing staging identity')
        return j
    except (OSError, ValueError, TypeError, KeyError, UnicodeError):
        refuse('UPDATE_JOURNAL')


def journal_gate(home, live, state=None):
    try:
        j = read_journal(home, state)
        return j is None or (j['state'] == 'done' and j['newX'] == head(live))
    except (Refused, OSError, ValueError):
        return False


def predecessors(file):
    values = {}
    data = file if isinstance(file, bytes) else regular(file, 1024 * 1024)
    for line in data.decode('ascii').splitlines():
        match = re.fullmatch(r'win-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*) ([0-9a-f]{40}) ([0-9a-f]{64})', line)
        if not match or match[4] in values:
            raise ValueError('predecessors')
        values[match[4]] = match[5]
    return values


def proc_identity(pid, proc=Path('/proc')):
    data = (proc / str(pid) / 'stat').read_text().rsplit(') ', 1)[1].split()
    if data[0] in ('Z', 'X'):
        return None
    return 'start=' + (proc / 'sys/kernel/random/boot_id').read_text().strip() + ':' + data[19]


def proc_paths(item):
    # Permission denial on one entry must not hide positive evidence in another.
    paths, unreadable = [], False
    for name in ('cwd', 'exe'):
        try:
            paths.append(os.readlink(item / name))
        except PermissionError:
            unreadable = True
    try:
        for entry in (item / 'fd').iterdir():
            try:
                paths.append(os.readlink(entry))
            except PermissionError:
                unreadable = True
            except (FileNotFoundError, ProcessLookupError):
                continue  # A closed fd cannot hold the folder.
    except PermissionError:
        unreadable = True
    try:
        paths.extend(line.split(None, 5)[5] for line in (item / 'maps').read_text().splitlines() if len(line.split(None, 5)) == 6)
    except PermissionError:
        unreadable = True
    return paths, unreadable


def active_runs(live):
    """Read data only, never import the old checkout's finish.mjs or dependencies.

    The installer writes a literal quoted absolute DATA_DIR. Resolve ordinary
    dotenv substitutions too; ambiguous definitions fail closed before signals.
    """
    text = regular(live / '.env.local', 1024 * 1024).decode('utf8')
    values = {}
    for line in text.splitlines():
        match = re.match(r'^\s*(?:export\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*=\s*(.*)$', line)
        if not match:
            continue
        key, value = match.groups()
        value = value.strip()
        if key == 'CAMPAIGN_COUNCIL_DATA_DIR' and '\\' in value:
            refuse('UPDATE_RUN_ACTIVE')
        if value.startswith(('"', "'", '`')):
            quote = value[0]
            end = value.find(quote, 1)
            if end == -1:
                refuse('UPDATE_RUN_ACTIVE')
            value = value[1:end]
        else:
            value = value.split('#', 1)[0].strip()
        values[key] = value
    value = values.get('CAMPAIGN_COUNCIL_DATA_DIR', '')
    for _ in range(20):
        if '$' not in value:
            break
        expanded = re.sub(r'\$\{([A-Za-z_][A-Za-z_0-9]*)\}|\$([A-Za-z_][A-Za-z_0-9]*)', lambda m: values.get(m[1] or m[2], '$'), value)
        if expanded == value:
            refuse('UPDATE_RUN_ACTIVE')
        value = expanded
    if not value:
        return False
    if '$' in value or '\\' in value or not value.startswith('/') or any(ord(c) < 32 for c in value):
        refuse('UPDATE_RUN_ACTIVE')
    runs = Path(value) / 'runs'
    if not exists(runs):
        return False
    for entry in runs.iterdir():
        if not stat.S_ISDIR(os.lstat(entry).st_mode):
            continue
        try:
            run = json.loads(regular(entry / 'run.json', 2097152))
            if isinstance(run, dict) and isinstance(run.get('stages'), list) and any(isinstance(s, dict) and s.get('status') == 'running' for s in run['stages']):
                return True
        except FileNotFoundError:
            pass
        except (OSError, ValueError):
            # An unreadable run cannot safely authorize a stop.
            refuse('UPDATE_RUN_ACTIVE')
    return False


class Update:
    def __init__(self, home):
        self.home, self.live, self.state = home, home / 'campaign-board', home / '.campaign-board'
        self.journal = self.state / 'update-journal.json'
        self.locks = []
        self.repos = []
        self.proc = Path(os.environ.get('CAMPAIGN_BOARD_PROC_ROOT', '/proc')) if TEST else Path('/proc')
        self.proc_exemptions = set()

    def close(self):
        for repo in self.repos:
            repo.close()
        for fd in reversed(self.locks):
            os.close(fd)

    def lock(self, path, is_dir=False):
        flags = os.O_RDONLY | os.O_DIRECTORY if is_dir else os.O_RDWR | os.O_CREAT
        fd = os.open(path, flags | os.O_NOFOLLOW, 0o600)
        try:
            info = os.fstat(fd)
            if info.st_uid != os.getuid() or (not is_dir and (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1)):
                raise ValueError('lock owner')
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                refuse('UPDATE_BUSY', reason='lock:' + ('home' if is_dir else path.name))
            self.locks.append(fd)
        except BaseException:
            os.close(fd)
            raise

    def reservations(self, steps=True):
        # Match cb_maintenance_lock's stable home inode and exact lock ordering.
        self.lock(self.home, True)
        self.state.mkdir(mode=0o700, exist_ok=True)
        directory(self.state)
        self.lock(self.state / 'maintenance.lock')
        self.lock(self.state / 'server.lock')
        self.lock(self.state / 'starting.lock')
        (self.state / 'phases').mkdir(mode=0o700, exist_ok=True)
        directory(self.state / 'phases')
        self.lock(self.state / 'phases/advance.lock')
        for step in STEPS if steps else ():
            self.lock(self.state / 'phases' / (step + '.lock'))

    def write(self, j, state=None, archive=None):
        if state is not None:
            j['state'] = state
        payload = (json.dumps(j, ensure_ascii=True, separators=(',', ':')) + '\n').encode()
        if len(payload) > 64 * 1024 * 1024:
            refuse('UPDATE_FAILED')
        fd, name = tempfile.mkstemp(prefix='.update-journal-', dir=self.state)
        try:
            with os.fdopen(fd, 'wb') as stream:
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())
            # Validate the serialized file with the recovery reader before publication.
            read_journal_file(self.home, Path(name))
            if archive is None:
                os.replace(name, self.journal)
            elif exists(archive):
                if regular(archive, 64 * 1024 * 1024) != payload:
                    refuse('UPDATE_CONFLICT')
            else:
                sibling_move(Path(name), archive)
            sync_dir(self.state)
        finally:
            if exists(name):
                os.unlink(name)
        fault(j['state'])

    def clear(self):
        self.journal.unlink()
        sync_dir(self.state)

    def server(self):
        if not exists(self.state / 'server.json'):
            return None
        try:
            record = json.loads(regular(self.state / 'server.json', 16384))
            if not isinstance(record, dict) or type(record.get('pid')) is not int or not 1 < record['pid'] < 1000000000 or type(record.get('port')) is not int or not 1024 <= record['port'] <= 65535 or record.get('boardRoot') != str(self.live) or not isinstance(record.get('started'), str) or not re.fullmatch(r'start=[^\x00-\x20]{1,150}:[0-9]+', record['started']):
                refuse('UPDATE_STOP_FAILED')
            return record
        except (OSError, ValueError) as error:
            refuse('UPDATE_STOP_FAILED', reason='exception:' + type(error).__name__)

    def server_live(self, server):
        if server is None:
            return False
        try:
            if os.stat(self.proc / str(server['pid'])).st_uid != os.getuid():
                return False
            return proc_identity(server['pid'], self.proc) == server['started']
        except (FileNotFoundError, ProcessLookupError):
            return False
        except (OSError, ValueError, IndexError) as error:
            refuse('UPDATE_STOP_FAILED', reason='exception:' + type(error).__name__, pid=server['pid'])

    def stop(self, server):
        if active_runs(self.live):
            refuse('UPDATE_RUN_ACTIVE')
        for sig in (signal.SIGTERM, signal.SIGKILL):
            if not self.server_live(server):
                return
            # Recheck identity immediately before each individual signal.
            try:
                os.kill(server['pid'], sig)
            except ProcessLookupError:
                return
            except OSError as error:
                refuse('UPDATE_STOP_FAILED', reason='exception:' + type(error).__name__, pid=server['pid'])
            until = time.monotonic() + (15 if sig == signal.SIGTERM else 2)
            while self.server_live(server) and time.monotonic() < until:
                time.sleep(.1)
        if self.server_live(server):
            refuse('UPDATE_STOP_FAILED', reason='server-alive', pid=server['pid'])

    def closed(self, stop=False):
        server = self.server()
        stopped = False
        if self.server_live(server):
            if not stop:
                refuse('UPDATE_BOARD_OPEN')
            self.stop(server)
            stopped = True
        # Children, including Next telemetry, can briefly outlive the recorded server.
        # Only an actual stop earns this grace; persistent users still block update.
        until = time.monotonic() + (5 if stopped else 0)
        while True:
            try:
                self.closed_processes(server, stop)
                return
            except Refused as error:
                remaining = until - time.monotonic()
                if error.code not in ('UPDATE_FOLDER_IN_USE', 'UPDATE_STOP_FAILED') or remaining <= 0:
                    raise
                time.sleep(min(.1, remaining))

    def closed_processes(self, server, stop):
        # Darwin supports only explicit harness transaction tests, never production.
        if TEST and sys.platform == 'darwin' and self.proc == Path('/proc'):
            return
        try:
            pids = {}
            for item in self.proc.iterdir():
                if not item.name.isdigit():
                    continue
                try:
                    if item.stat().st_uid != os.getuid():
                        continue
                    fields = (item / 'stat').read_text().rsplit(') ', 1)[1].split()
                    if fields[0] in ('Z', 'X'):
                        continue
                    pids[int(item.name)] = int(fields[1])
                except (FileNotFoundError, ProcessLookupError):
                    continue
            excluded = {os.getpid()}
            while True:
                expanded = excluded | {pid for pid, parent in pids.items() if parent in excluded}
                if expanded == excluded:
                    break
                excluded = expanded
            parent = os.getppid()
            ancestors = set()
            while parent > 0 and parent not in ancestors:
                ancestors.add(parent)
                if parent in pids:
                    try:
                        cwd = os.readlink(self.proc / str(parent) / 'cwd').removesuffix(' (deleted)')
                    except (PermissionError, FileNotFoundError, ProcessLookupError):
                        cwd = str(self.live)  # Keep it in the scan if exclusion cannot be proved.
                    if cwd != str(self.live) and not cwd.startswith(str(self.live) + '/'):
                        excluded.add(parent)
                parent = pids.get(parent, 0)
            bound = self.bound_ports()
            sockets = set()
            orphan_reported = False
            for table in ('net/tcp', 'net/tcp6', 'net/udp', 'net/udp6'):
                try:
                    lines = (self.proc / table).read_text().splitlines()[1:]
                except FileNotFoundError:
                    if table.endswith('6'):
                        continue  # IPv6 may be disabled in this kernel.
                    raise
                for line in lines:
                    fields = line.split()
                    if 4310 <= int(fields[1].split(':')[1], 16) <= 4319 and int(fields[7]) == os.getuid():
                        # Real orphan/TIME_WAIT rows carry uid 0 and are already
                        # excluded by the uid filter for this non-root updater.
                        # Inode zero is a defensive filter: no userspace fd owns it.
                        # TCP TIME_WAIT/NEW_SYN_RECV are kernel-owned transients;
                        # UDP state 07 is a live unconnected socket, so retain it.
                        if fields[9] == '0':
                            if not orphan_reported:
                                diagnostic('socket-orphan')
                                orphan_reported = True
                            continue
                        if table.startswith('net/tcp') and fields[3] in ('06', '0C'):
                            continue
                        sockets.add('socket:[' + fields[9] + ']')
            seen_sockets = set()

            def related_paths(paths):
                return (any(p.removesuffix(' (deleted)') == str(self.live) or p.startswith(str(self.live) + '/') for p in paths) or
                        bool(sockets.intersection(paths)))

            def systemd_user(item):
                try:
                    status = dict(line.split(':', 1) for line in (item / 'status').read_text().splitlines() if ':' in line)
                    # A non-dumpable impersonator has root-owned status even
                    # when its proc directory and reported Uids match the user.
                    if (item.stat().st_uid != os.getuid() or
                            (item / 'status').stat().st_uid != os.getuid() or
                            status.get('Name', '').removeprefix('\t') != 'systemd' or
                            status.get('PPid', '').strip() != '1' or
                            status.get('Uid', '').split() != [str(os.getuid())] * 4 or
                            (item / 'cmdline').read_bytes() not in (
                                b'/usr/lib/systemd/systemd\0--user\0',
                                b'/lib/systemd/systemd\0--user\0')):
                        return False
                    paths, _ = proc_paths(item)
                    return not related_paths(paths)
                except (OSError, ValueError):
                    return False  # An unprovable identity is not an exemption.

            for pid in pids.keys() - excluded:
                item = self.proc / str(pid)
                comm, paths = 'unknown', []
                try:
                    unreadable_comm = False
                    try:
                        comm = (item / 'comm').read_text().removesuffix('\n')
                    except PermissionError:
                        unreadable_comm = True
                    paths, unreadable = proc_paths(item)
                    if unreadable or unreadable_comm:
                        raise PermissionError()
                    uses = any(p.removesuffix(' (deleted)') == str(self.live) or p.startswith(str(self.live) + '/') for p in paths)
                    ports = sockets.intersection(paths)
                    seen_sockets.update(ports)
                    if uses or ports:
                        command = (item / 'cmdline').read_bytes().replace(b'\0', b' ')
                        board = (server is not None and pid == server['pid'] and self.server_live(server)) or b'next-server' in command or (b'next' in command and b' dev ' in command)
                        if board:
                            refuse('UPDATE_STOP_FAILED' if stop else 'UPDATE_BOARD_OPEN', reason='board-process', pid=pid, comm=comm)
                        if uses:
                            refuse('UPDATE_FOLDER_IN_USE', comm, reason='folder-use', pid=pid, comm=comm)
                        refuse('UPDATE_PORT_IN_USE', reason='port-bound', pid=pid, comm=comm, inode=min(int(p[8:-1]) for p in ports))
                except PermissionError:
                    # Missing cwd/fd/maps evidence cannot prove folder closure.
                    # WSL Ubuntu 24.04 CI run 46795744902: systemd --user, PPid 1,
                    # all Uids 1000, CapPrm=CapEff=0000000800000000 (WAKE_ALARM),
                    # cwd /, no board fds. Its capabilities deny same-uid ptrace
                    # reads of cwd/fd/maps; its (sd-pam) child is also unreadable.
                    # Exempt only this exact status/argv identity and its PAM
                    # helper, with no readable folder/socket use. A same-uid
                    # program could spoof these fields, but could already modify
                    # the folder; the retained previous tree prevents loss.
                    # Every other unreadable task fails closed. Bind and
                    # unattributed-socket checks still run.
                    try:
                        command = (item / 'cmdline').read_bytes().replace(b'\0', b' ')
                    except (PermissionError, FileNotFoundError, ProcessLookupError):
                        command = b''
                    related = (os.fsencode(self.live) in command or
                               re.search(rb'(?<![A-Za-z0-9_])(?:node|next)(?![A-Za-z0-9_])', command) or
                               related_paths(paths))
                    exemption = 'proc-exempt-systemd-user' if not related and systemd_user(item) else None
                    if comm == '(sd-pam)' and not related:
                        try:
                            fields = (item / 'stat').read_text().rsplit(') ', 1)[1].split()
                            parent = self.proc / str(int(fields[1]))
                            if systemd_user(parent):
                                exemption = 'proc-exempt-sd-pam'
                        except (OSError, ValueError, IndexError):
                            pass  # An unprovable parent identity is not an exemption.
                    if not exemption:
                        refuse('UPDATE_BUSY', reason='proc-unreadable', pid=pid, comm=comm)
                    if (pid, exemption) not in self.proc_exemptions:
                        diagnostic(exemption, pid, comm)
                        self.proc_exemptions.add((pid, exemption))
                except (FileNotFoundError, ProcessLookupError):
                    # Distinguish a vanished fd/process from an unreadable process.
                    if not item.exists():
                        continue
                    try:
                        if proc_identity(pid, self.proc) is None:
                            continue
                    except FileNotFoundError:
                        continue
                    refuse('UPDATE_BUSY', reason='proc-unreadable', pid=pid, comm=comm)
            if bound:
                # Binding can fail for another uid or an unattributed socket too.
                refuse('UPDATE_PORT_IN_USE', reason='port-bound')
            if sockets - seen_sockets:
                refuse('UPDATE_BUSY', reason='socket-unattributed', inode=min(int(p[8:-1]) for p in sockets - seen_sockets))
        except (OSError, ValueError, IndexError) as error:
            refuse('UPDATE_BUSY', reason='exception:' + type(error).__name__)

    def bound_ports(self):
        # A bound socket need not appear in /proc/net until listen/connect.
        busy = False
        for family, addresses in ((socket.AF_INET, ('127.0.0.1', '0.0.0.0')),
                                  (socket.AF_INET6, ('::1', '::'))):
            for address in addresses:
                for port in range(4310, 4320):
                    try:
                        with socket.socket(family, socket.SOCK_STREAM) as probe:
                            # Ignore closing connections while still detecting listeners
                            # and bound-only sockets that did not enable reuse.
                            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                            probe.bind((address, port))
                    except OSError as error:
                        if error.errno == errno.EADDRINUSE:
                            busy = True
                        elif family == socket.AF_INET6 and error.errno in (errno.EAFNOSUPPORT, errno.EPROTONOSUPPORT, errno.EADDRNOTAVAIL):
                            break
                        else:
                            raise
        return busy

    def stray(self, j):
        allowed = j.get('staging') if j else None
        if any(p.name.startswith('.campaign-board-update-') and str(p) != allowed for p in self.home.iterdir()):
            refuse('UPDATE_UNKNOWN')

    def entry_matches(self, root, entry):
        try:
            name = entry['path']
            with parent_fd(root, name):
                actual = fingerprint(root / name)
            wanted = {k: v for k, v in entry.items() if k not in ('path', 'children', 'entries')}
            if actual != wanted:
                refuse('UPDATE_CONFLICT')
            if entry['type'] == 'directory':
                children = inventory(root / name, skip_git=False)
                if children != entry['children']:
                    refuse('UPDATE_CONFLICT')
        except (OSError, ValueError):
            refuse('UPDATE_CONFLICT')

    def presence(self, root, name):
        try:
            with parent_fd(root, name) as (fd, leaf):
                os.stat(leaf, dir_fd=fd, follow_symlinks=False)
            return True
        except FileNotFoundError:
            return False
        except (OSError, ValueError):
            refuse('UPDATE_CONFLICT')

    def verify_restored(self, j, moved):
        try:
            verify_metadata(self.live, bytes.fromhex(j['oldConfig']), j['oldX'])
            verify_tracked(self.live, j['oldTree'])
            for entry in moved:
                self.entry_matches(self.live, entry)
        except (Refused, OSError, ValueError):
            refuse('UPDATE_CONFLICT')

    def finish_forward(self, j):
        stage, previous = Path(j['staging']), Path(j['previous'])
        same_filesystem(self.home, self.live, *(p for p in (stage, previous) if exists(p)))
        if inode(self.live) != j['stageInode'] or head(self.live) != j['newX']:
            refuse('UPDATE_CONFLICT')
        # After swapped, deps/configure may legitimately replace carried files.
        # Recovery is forward-only and must not undo those installation steps.
        if j['state'] == 'swapping':
            for entry in j['carry']:
                self.entry_matches(self.live, entry)
        if exists(stage) and exists(previous):
            refuse('UPDATE_CONFLICT')
        old = stage if exists(stage) else previous
        if not exists(old) or inode(old) != j['liveInode'] or head(old) != j['oldX']:
            refuse('UPDATE_CONFLICT')
        self.write(j, 'swapped')
        if old == stage:
            sibling_move(stage, previous)
            fault('previous')
        return 'UPDATE_ADVANCED'

    def recover(self, j):
        stage = Path(j['staging'])
        same_filesystem(self.home, self.live, *([stage] if exists(stage) else []))
        live_id = inode(self.live)
        if j['state'] in ('swapped', 'done', 'superseded') or (j['state'] == 'swapping' and live_id == j['stageInode']):
            return self.finish_forward(j)
        if live_id != j['liveInode'] or head(self.live) != j['oldX']:
            refuse('UPDATE_CONFLICT')
        if exists(stage):
            if j['stageInode'] is not None and inode(stage) != j['stageInode']:
                refuse('UPDATE_CONFLICT')
            if head(stage) != j['newX']:
                refuse('UPDATE_CONFLICT')
        elif j['state'] != 'planned':
            refuse('UPDATE_CONFLICT')
        # Preflight the WHOLE recovery before any reverse move; both/neither stop.
        moved = []
        for entry in j['carry']:
            source = self.presence(self.live, entry['path'])
            dest = exists(stage) and self.presence(stage, entry['path'])
            if source == dest:
                refuse('UPDATE_CONFLICT')
            if dest:
                self.entry_matches(stage, entry)
                moved.append(entry)
        for entry in reversed(moved):
            move(stage, self.live, entry['path'])
        self.verify_restored(j, moved)
        self.write(j, 'rolled-back')
        return 'UPDATE_ROLLED_BACK'

    def advance(self, repository, new, new_manifest, old_manifest, chain, stop):
        global RENAME
        RENAME = resolve_rename()  # Resolve support before publishing any journal.
        self.reservations()
        j = read_journal(self.home)
        self.stray(j)
        self.closed(stop)
        if j:
            if j['state'] == 'done':
                if head(self.live) != j['newX']:
                    refuse('UPDATE_JOURNAL')
                # Keep doctor proof until UPDATE_NONE or atomic replacement.
            elif j['state'] == 'rolled-back':
                stage, previous = Path(j['staging']), Path(j['previous'])
                same_filesystem(self.home, self.live, *(p for p in (stage, previous) if exists(p)))
                if inode(self.live) != j['liveInode'] or head(self.live) != j['oldX']:
                    refuse('UPDATE_CONFLICT')
                if exists(stage):
                    if j['stageInode'] is not None and inode(stage) != j['stageInode']:
                        refuse('UPDATE_CONFLICT')
                    sibling_move(stage, previous)
                # oldX may itself be an unfinished recovered release. Keep its
                # gate through every failure until planned atomically replaces it.
            else:
                recovered = self.recover(j)
                if recovered != 'UPDATE_ADVANCED' or j['newX'] == new:
                    return recovered
                # Finish the interrupted transaction first. Authenticate the next
                # transition before closing its gate or replacing its journal.
                try:
                    known = predecessors(chain)
                    if j['newX'] not in known or hashlib.sha256(regular(old_manifest, 8 * 1024 * 1024)).hexdigest() != known[j['newX']]:
                        refuse('UPDATE_UNKNOWN')
                    read_manifest(old_manifest, j['newX'])
                    read_manifest(new_manifest, new)
                except (OSError, ValueError):
                    refuse('UPDATE_UNKNOWN')
                self.write(j, 'superseded')
            if j['state'] == 'superseded':
                # Keep the active gate until the next planned journal replaces
                # it, plus a durable NOREPLACE archive of the closed transaction.
                if head(self.live) != j['newX'] or inode(self.live) != j['stageInode']:
                    refuse('UPDATE_CONFLICT')
                archive = self.state / ('update-journal-superseded-' + Path(j['staging']).name[-32:] + '.json')
                self.write(j, archive=archive)
        try:
            old = head(self.live)
            if old == new:
                if j and j['state'] == 'done' and old == j['newX']:
                    self.clear()
                return 'UPDATE_NONE'
            known = predecessors(chain)
            if old not in known or hashlib.sha256(regular(old_manifest, 8 * 1024 * 1024)).hexdigest() != known[old]:
                refuse('UPDATE_UNKNOWN')
            old_list, new_list = read_manifest(old_manifest, old), read_manifest(new_manifest, new)
        except (OSError, ValueError):
            refuse('UPDATE_UNKNOWN')
        url = 'https://github.com/' + repository + '.git'
        if TEST and 'CAMPAIGN_BOARD_UPDATE_URL' in os.environ:
            url = os.environ['CAMPAIGN_BOARD_UPDATE_URL']
            if not url.startswith('file:///') or any(ord(c) < 32 for c in url):
                refuse('UPDATE_FAILED')
        old_repo = Repository(self.home, url, old, old_list)
        self.repos.append(old_repo)
        new_repo = Repository(self.home, url, new, new_list)
        self.repos.append(new_repo)
        carry, original_paths = carry_plan(old_repo, new_repo, self.live)
        same_filesystem(self.home, self.live, new_repo.folder)
        sync_tree(new_repo.folder)
        self.closed()  # S2: after long verification, before the first buyer move.
        stage = self.home / ('.campaign-board-update-' + secrets.token_hex(16))
        j = dict(version=1, state='planned', repository=repository, oldX=old, newX=new,
                 staging=str(stage), previous=str(self.home / ('.campaign-board-previous-' + old + '-' + secrets.token_hex(16))),
                 carry=carry, oldTree=old_repo.tree, oldConfig=regular(old_repo.folder / '.git/config', 65536).hex(),
                 liveInode=inode(self.live), stageInode=inode(new_repo.folder))
        self.write(j)  # Publish the staging name BEFORE creating it.
        sibling_move(new_repo.folder, stage)
        new_repo.folder = None  # Never disposable after publication.
        fault('staged')
        self.closed()
        for i, entry in enumerate(carry):
            self.entry_matches(self.live, entry)
            self.write(j, 'moving:' + str(i))
            move(self.live, stage, entry['path'])
            fault('renamed:' + str(i))
            self.write(j, 'moved:' + str(i))
        self.write(j, 'swapping')
        self.closed()  # S2: immediately before the exchange.
        same_filesystem(self.home, self.live, stage)
        if inode(self.live) != j['liveInode'] or inode(stage) != j['stageInode']:
            refuse('UPDATE_CONFLICT')
        carried_paths = {entry['path'] for entry in carry}
        carried_paths.update(entry['path'] + '/' + child for entry in carry for child in entry['children'])
        if set(inventory(self.live)) - (original_paths - carried_paths):
            return self.recover(j)
        sibling_move(self.live, stage, True)
        fault('exchanged')
        return self.finish_forward(j)

    def check(self, new, chain):
        j = read_journal(self.home)
        if j:
            if j['state'] != 'done':
                return 'UPDATE_JOURNAL_PENDING'
            if head(self.live) != j['newX']:
                refuse('UPDATE_JOURNAL')
        self.stray(j)
        if not exists(self.live):
            return 'UPDATE_NONE'
        try:
            current = head(self.live)
            if current == new:
                return 'UPDATE_NONE'
            return 'UPDATE_AVAILABLE' if current in predecessors(chain) else 'UPDATE_UNKNOWN'
        except (OSError, ValueError):
            return 'UPDATE_UNKNOWN'

    def finish_done(self, new):
        # A verified done journal is a read-only success, even with an open board.
        j = read_journal(self.home)
        if j and j['state'] == 'done':
            try:
                if new != j['newX'] or head(self.live) != new:
                    refuse('UPDATE_JOURNAL')
            except (OSError, ValueError):
                refuse('UPDATE_JOURNAL')
            return 'UPDATE_DONE'
        # Doctor already owns phases/doctor.lock when calling this operation.
        self.reservations(steps=False)
        j = read_journal(self.home)
        try:
            if j is None or j['state'] not in ('swapped', 'done', 'rolled-back'):
                refuse('UPDATE_JOURNAL')
            rolled_back = j['state'] == 'rolled-back'
            if rolled_back and exists(Path(j['staging'])):
                refuse('UPDATE_JOURNAL')
            expected = j['oldX'] if rolled_back else j['newX']
            identity = j['liveInode'] if rolled_back else j.get('stageInode')
            if new != expected or head(self.live) != new or (j['state'] != 'done' and inode(self.live) != identity):
                refuse('UPDATE_JOURNAL')
        except (OSError, ValueError):
            refuse('UPDATE_JOURNAL')
        # A crash can leave swapped recorded before staging is archived.
        if j['state'] == 'swapped':
            self.finish_forward(j)
        self.write(dict(version=1, state='done', newX=new))
        return 'UPDATE_DONE'


def main(argv):
    step = {'check': 'update-check', 'advance': 'advance', 'finish-done': 'finish-done'}.get(argv[0] if argv else '', 'advance')
    updater = None
    item = ''
    status, code, rc = 'fail', 'UPDATE_FAILED', 20
    try:
        if os.getuid() == 0:
            refuse('RUN_AS_ROOT')
        if not TEST and any(k.startswith('CAMPAIGN_BOARD_UPDATE_') or k in ('CAMPAIGN_BOARD_PYTHON', 'CAMPAIGN_BOARD_PROC_ROOT') for k in os.environ):
            refuse('UPDATE_FAILED')
        raw = os.environ.get('CAMPAIGN_BOARD_UPDATE_HOME') if TEST else None
        home = Path(raw or pwd.getpwuid(os.getuid()).pw_dir)
        if not home.is_absolute() or str(home) == '/' or '..' in home.parts:
            refuse('UPDATE_FAILED')
        directory(home)
        if sys.platform != 'linux' and not (TEST and sys.platform == 'darwin'):
            refuse('UPDATE_FAILED')
        updater = Update(home)
        if not argv:
            raise ValueError('arguments')
        if argv[0] == 'finish-done' and len(argv) == 2 and SHA.fullmatch(argv[1]):
            code = updater.finish_done(argv[1])
        elif argv[0] in ('check', 'advance'):
            if len(argv) < 4 or not re.fullmatch(r'[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}', argv[1]) or argv[1].split('/')[1] in ('.', '..') or not SHA.fullmatch(argv[2]):
                raise ValueError('arguments')
            if argv[0] == 'check' and len(argv) == 4:
                code = updater.check(argv[2], argv[3])
            elif argv[0] == 'check' and len(argv) == 5 and argv[3] == '--predecessors-base64':
                code = updater.check(argv[2], base64.b64decode(argv[4], validate=True))
            elif argv[0] == 'advance' and (len(argv) == 6 or len(argv) == 7 and argv[6] == '--stop-board'):
                code = updater.advance(*argv[1:6], len(argv) == 7)
            else:
                raise ValueError('arguments')
        else:
            raise ValueError('arguments')
        status, rc = ('skip', 0) if code == 'UPDATE_NONE' else ('ok', 0)
        if code in NEED_USER or (step == 'advance' and code == 'UPDATE_AVAILABLE'):
            status, rc = 'need-user', 10
    except Refused as error:
        code, item = error.code, error.item
        status, rc = ('need-user', 10) if code in NEED_USER else ('fail', 20)
    except Exception:
        # Unexpected failures must also emit exactly one protocol result.
        status, code, rc = 'fail', 'UPDATE_FAILED', 20
    finally:
        if updater:
            try:
                updater.close()
            except (OSError, Refused):
                status, code, rc = 'fail', 'UPDATE_FAILED', 20
    try:
        # The supplied release carries its own catalog, never use the live checkout.
        if __file__ == '<stdin>':
            raise ValueError('stdin has no shipped catalog')
        script = Path(__file__).absolute()
        catalog = script.parent / 'messages-he.json'
        # The source/installed layout is install/wsl/update.py; only that
        # layout may read install/messages-he.json. Stages never read home.
        if not exists(catalog) and script.parent.name == 'wsl' and script.parent.parent.name == 'install':
            catalog = script.parent.parent / 'messages-he.json'
        message = json.loads(regular(catalog))[code]
        safe_item = ''.join(c for c in item if c.isprintable() and c not in '@').strip()[:80]
        print(message.replace('{item}', safe_item), flush=True)
    except (OSError, ValueError, KeyError):
        print('לא ניתן להמשיך. צריך לפנות לתמיכה.', flush=True)
    print('@@board step=' + step + ' status=' + status + ' code=' + code, flush=True)
    return rc


if __name__ == '__main__':
    os.umask(0o077)
    def interrupted(signum, frame):
        refuse('UPDATE_FAILED')
    for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, interrupted)
    sys.exit(main(sys.argv[1:]))
