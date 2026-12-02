"""Read-only process evidence for the disposable Windows update CI runner."""
import os
import pathlib
import pwd
import sys
import time


def probe(pid, board, proc=pathlib.Path('/proc'), emit=print, *,
          clock=time.monotonic, budget=55):
    targets = [pid] if isinstance(pid, int) else list(pid)
    pid = targets[0]
    deadline = clock() + budget
    seen = set()

    def within_time():
        if clock() < deadline:
            return True
        field('limit', 'time')
        return False

    def field(key, value):
        # Keep process-controlled strings on one prefixed log line.
        value = str(value).encode('unicode_escape').decode('ascii')
        emit(f'@@ci unreadable pid={pid} {key}={value}')

    def read(key, operation):
        try:
            value = operation()
        except (OSError, ValueError) as error:
            field(key, 'unavailable:' + type(error).__name__)
            return None
        field(key, value)
        return value

    def chain(target):
        nonlocal pid
        pid = target
        while pid > 0 and pid not in seen:
            if not within_time():
                return
            if len(seen) >= 8:
                field('limit', 'pids')
                return
            seen.add(pid)
            item = proc / str(pid)
            field('gone', int(not item.exists()))
            read('uptime', lambda: (proc / 'uptime').read_text().strip())
            for key, path in (('proc', item), ('status', item / 'status')):
                owner = read(key + '_owner', path.stat)
                if owner is not None:
                    field(key + '_uid', owner.st_uid)
                    field(key + '_gid', owner.st_gid)
            status = read('status', lambda: (item / 'status').read_text())
            values = dict(line.split(':', 1) for line in (status or '').splitlines() if ':' in line)
            for key in ('Name', 'PPid', 'Uid', 'Gid', 'NoNewPrivs', 'Seccomp', 'CoreDumping',
                        'CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'):
                field(key, values.get(key, 'unavailable').strip())
            stat = read('stat', lambda: (item / 'stat').read_text().strip())
            # Field 9 is flags; modern kernels do not expose a dumpable stat field.
            # Preserve raw stat and flags as hints, without inferring dumpability.
            fields = stat.rsplit(') ', 1)[-1].split() if stat else []
            field('stat_flags', fields[6] if len(fields) > 6 else 'unavailable')
            field('stat_starttime', fields[19] if len(fields) > 19 else 'unavailable')
            read('comm', lambda: (item / 'comm').read_text().rstrip('\n'))
            for key in ('exe', 'cwd', 'ns/user', 'ns/pid'):
                read(key.replace('/', '_'), lambda key=key: os.readlink(item / key))
            read('cmdline', lambda: (item / 'cmdline').read_bytes().replace(b'\0', b' ').decode('utf8', errors='backslashreplace'))

            def count_fds():
                count = 0
                for fd in (item / 'fd').iterdir():
                    if not within_time():
                        raise TimeoutError('probe deadline')
                    try:
                        target = os.readlink(fd).removesuffix(' (deleted)')
                    except FileNotFoundError:
                        continue  # A descriptor can close during inspection.
                    if target == str(board) or target.startswith(str(board) + '/'):
                        count += 1
                return count

            read('board_fds', count_fds)
            if pid == 1:
                break
            parent = values.get('PPid', fields[1] if len(fields) > 1 else '').strip()
            if not parent.isdecimal():
                field('ancestors', 'unavailable')
                break
            pid = int(parent)

    for target in targets:
        if not within_time():
            return
        chain(target)

    # Always enumerate the live candidates, even if the reported PID vanished.
    # The same eight-PID evidence budget includes reported PIDs and ancestors.
    matches = 0
    try:
        for item in proc.iterdir():
            if not within_time():
                return
            if not item.name.isdecimal():
                continue
            try:
                status = (item / 'status').read_text()
                values = dict(line.split(':', 1) for line in status.splitlines() if ':' in line)
                euid = int(values.get('Uid', '').split()[1])
                root_owned = (item / 'status').stat().st_uid == 0
                capabilities = int(values.get('CapPrm', '0').strip(), 16)
                if euid == 0 or not (root_owned or capabilities):
                    continue
            except (OSError, ValueError, IndexError):
                continue  # Processes may exit during enumeration.
            matches += 1
            pid = int(item.name)
            field('sweep', 'match')
            chain(pid)
    except OSError as error:
        field('sweep', 'unavailable:' + type(error).__name__)
    pid = targets[0]
    field('sweep_matches', matches)


if __name__ == '__main__':
    sys.stdout.reconfigure(line_buffering=True)
    probe([int(value) for value in sys.argv[1].split(',')], pathlib.Path(pwd.getpwnam(sys.argv[2]).pw_dir) / 'campaign-board')
