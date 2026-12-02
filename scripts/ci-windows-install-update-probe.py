#!/usr/bin/env python3
"""CI evidence only. Read buyer files without printing paths, contents or credentials.

Git runs exclusively in a disposable reference repository, never in the live
checkout. Expected tracked bytes include export-ignored files, not just the ZIP.
"""
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import socket
import signal
import stat
import subprocess
import sys
import tempfile
import time


def sha(data):
    return hashlib.sha256(data).hexdigest()


def regular(file):
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError('not regular')
        return stream.read()


def tracked_clean(live, repository, commit, state):
    cache = state / ('ci-tracked-' + commit + '.json')
    if cache.exists():
        tree = json.loads(regular(cache))
    else:
        with tempfile.TemporaryDirectory(prefix='board-ci-reference-') as temporary:
            folder = Path(temporary)
            environment = dict(PATH='/usr/bin:/bin', HOME=temporary, GIT_CONFIG_NOSYSTEM='1',
                               GIT_CONFIG_GLOBAL='/dev/null', GIT_TERMINAL_PROMPT='0', GIT_CONFIG_COUNT='0')
            def git(*args):
                return subprocess.run(['/usr/bin/git', '--no-replace-objects', '-c', 'core.hooksPath=/dev/null',
                                       '-c', 'core.autocrlf=false', '-c', 'protocol.file.allow=never',
                                       '-c', 'fetch.fsckObjects=true', '-c', 'http.followRedirects=false',
                                       '-C', temporary, *args], cwd=temporary, env=environment,
                                      check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=300).stdout
            git('init', '-q', '--object-format=sha1')
            git('fetch', '--no-tags', '--depth=1', '--', 'https://github.com/' + repository + '.git', commit)
            git('checkout', '-q', '--detach', commit)
            tree = {}
            for row in git('ls-tree', '-rz', '--full-tree', commit).split(b'\0'):
                if not row:
                    continue
                meta, name = row.split(b'\t', 1)
                mode, kind, _ = meta.decode().split(' ')
                name = name.decode('utf8')
                if mode not in ('100644', '100755') or kind != 'blob' or name.startswith('/') or '..' in name.split('/'):
                    raise ValueError('unsafe tree')
                tree[name] = [sha(regular(folder / name)), mode == '100755']
            cache.write_text(json.dumps(tree))
            cache.chmod(0o600)
    for name, (digest, executable) in tree.items():
        try:
            file = live / name
            if sha(regular(file)) != digest or bool(file.stat().st_mode & 0o111) != executable:
                return False
        except OSError:
            return False
    return True


def process_identity(pid, proc):
    item = proc / str(pid)
    if item.stat().st_uid != os.getuid():
        raise ValueError('foreign process')
    fields = (item / 'stat').read_text().rsplit(') ', 1)[1].split()
    if fields[0] in ('Z', 'X'):
        return None
    return 'start=' + (proc / 'sys/kernel/random/boot_id').read_text().strip() + ':' + fields[19]


def launchers(live, proc):
    found = {}
    for item in proc.iterdir():
        if not item.name.isdigit():
            continue
        try:
            if item.stat().st_uid != os.getuid():
                continue
            command = (item / 'cmdline').read_bytes().rstrip(b'\0').split(b'\0')
            # Match the exact bash invocation saved by Start-WslWindow.
            if command == [b'/usr/bin/bash', b'--norc', b'-p', os.fsencode(live / 'install/wsl/launch.sh')]:
                identity = process_identity(int(item.name), proc)
                if identity is not None:
                    found[int(item.name)] = identity
        except (FileNotFoundError, ProcessLookupError):
            continue
    return found


def survivor(home, kill_launcher=False, proc=Path('/proc')):
    live, state = home / 'campaign-board', home / '.campaign-board'
    record = json.loads(regular(state / 'server.json'))
    if (type(record.get('pid')) is not int or record['pid'] <= 1 or
            record.get('boardRoot') != str(live) or type(record.get('port')) is not int or
            not 4310 <= record['port'] < 4320 or not isinstance(record.get('started'), str)):
        raise ValueError('server identity')
    if kill_launcher:
        if process_identity(record['pid'], proc) != record['started']:
            raise ValueError('server identity')
        candidates = launchers(live, proc)
        if len(candidates) != 1:
            raise ValueError('launcher identity')
        pid, started = next(iter(candidates.items()))
        # Recheck command, uid and start time immediately before the one signal.
        if pid == record['pid'] or launchers(live, proc) != {pid: started}:
            raise ValueError('launcher changed')
        os.kill(pid, signal.SIGKILL)
        until = time.monotonic() + 5
        while launchers(live, proc) and time.monotonic() < until:
            time.sleep(.1)
    if launchers(live, proc):
        raise ValueError('launcher remains')
    proof = dict(launcherGone=True, pid=record['pid'], started=record['started'], port=record['port'])
    try:
        identity = process_identity(record['pid'], proc)
    except (FileNotFoundError, ProcessLookupError):
        return dict(proof, server='gone')
    if identity is None:
        # A zombie (exited, not yet reaped) is gone too, not a surviving server.
        return dict(proof, server='gone')
    if identity != record['started']:
        raise ValueError('server did not survive')
    return proof


def probe(operation, home, repository, commit, old):
    if operation in ('kill-launcher', 'survivor'):
        return survivor(home, kill_launcher=operation == 'kill-launcher')
    live, state = home / 'campaign-board', home / '.campaign-board'
    journal_file = state / 'update-journal.json'
    journal = json.loads(regular(journal_file)) if journal_file.exists() else None
    head = regular(live / '.git/HEAD').decode().removesuffix('\n')
    if operation == 'journal':
        return {'journal': journal.get('state') if journal and head == commit and journal.get('newX') == commit else None}
    if operation == 'env-moved':
        if not journal or journal.get('state') not in ('moving:0', 'moved:0') or head != old:
            return {'moved': False}
        stage = Path(journal['staging'])
        before = json.loads(regular(state / 'ci-update-buyer.json'))
        moved = (stage.parent == home and stage.name.startswith('.campaign-board-update-') and
                 journal['carry'][0]['path'] == '.env.local' and not os.path.lexists(live / '.env.local') and
                 sha(regular(stage / '.env.local')) == before['env'])
        return {'moved': moved}
    if operation == 'no-server':
        # Check Linux too: Windows forwarding being absent must not hide a server.
        for port in range(4310, 4320):
            try:
                with socket.create_connection(('127.0.0.1', port), timeout=.2):
                    return {'noServer': False}
            except OSError:
                pass
        return {'noServer': True}
    if operation == 'seed':
        env = regular(live / '.env.local')
        lines = [line.split('=', 1)[1] for line in env.decode().splitlines() if line.startswith('CAMPAIGN_COUNCIL_DATA_DIR=')]
        if len(lines) != 1:
            raise ValueError('data directory missing')
        data = Path(json.loads(lines[0]))
        if not data.is_absolute() or not data.is_dir() or data == live or live in data.parents:
            raise ValueError('data directory invalid')
        data_marker, runs_marker = data / '.ci-update-buyer', live / 'runs/ci-update-finished/run.json'
        # pathlib's parents=True applies mode only to the leaf directory.
        # Use a private mask for every new ancestor and marker: otherwise WSL's
        # usual 022 creates runs/ as 755 and doctor rejects legacy client data.
        previous_mask = os.umask(0o077)
        try:
            runs_marker.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            for marker in (data_marker, runs_marker):
                with marker.open('xb') as stream:
                    stream.write(b'{"id":"ci-update-finished","stages":[{"id":"draft","status":"done"}]}\n')
            (state / 'ci-update-buyer.json').write_text(json.dumps({'data': str(data_marker), 'env': sha(env)}))
            (state / 'ci-update-buyer.json').chmod(0o600)
        finally:
            os.umask(previous_mask)
    evidence = json.loads(regular(state / 'ci-update-buyer.json'))
    modules_expected = sha((sha(regular(live / 'package-lock.json')) + ' ' +
                            json.loads(regular(live / 'install/tools.lock.json'))['node']['version'] + '\n').encode())
    previous = any(p.is_dir() and not p.is_symlink() and regular(p / '.git/HEAD').decode() == old + '\n'
                   for p in home.glob('.campaign-board-previous-' + old + '-*'))
    return dict(head=head, trackedClean=tracked_clean(live, repository, commit, state),
                data=sha(regular(Path(evidence['data']))), runs=sha(regular(live / 'runs/ci-update-finished/run.json')),
                env=sha(regular(live / '.env.local')), modules=sha(regular(live / 'node_modules/.campaign-board-lock.sha256')),
                modulesExpected=modules_expected, previous=previous, journal=journal['state'] if journal else None,
                noUpdateFolders=not any(home.glob('.campaign-board-update-*')))


def main():
    operation, repository, commit, old = sys.argv[1:]
    if (operation not in ('seed', 'snapshot', 'rollback', 'journal', 'env-moved', 'no-server', 'kill-launcher', 'survivor') or
            not re.fullmatch(r'[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}', repository) or
            repository.split('/')[1] in ('.', '..') or
            not all(re.fullmatch('[a-f0-9]{40}', value) for value in (commit, old))):
        raise ValueError('arguments')
    home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    print(json.dumps(probe(operation, home, repository, commit, old)))


if __name__ == '__main__':
    main()
