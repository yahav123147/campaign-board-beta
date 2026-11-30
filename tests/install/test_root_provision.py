"""Pure tests plus opt-in tests for a disposable Ubuntu 24.04 root container."""
import json
import base64
import contextlib
import os
from pathlib import Path
import re
import random
import stat
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, mock_open, patch

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "install/wsl/root-provision.sh"
SOURCE = SCRIPT.read_text(encoding="utf-8")
PYTHON = re.split(r'"\$python_command" -I(?: -S)? -c \'\n', SOURCE, maxsplit=1)[1].split("\n' \"$@\"", 1)[0]
LIB = {}
# The production entry point is Linux-only; portable tests never install handlers.
with patch.object(signal, "SIGHUP", getattr(signal, "SIGHUP", 1), create=True):
    exec(compile(PYTHON.split("# ROOT_MAIN\n")[0], str(SCRIPT), "exec"), LIB)


def filesystem_snapshot(root):
    return {str(path.relative_to(root)): (path.lstat().st_mode, path.lstat().st_mtime_ns)
            for path in [root, *root.rglob("*")]}

class PureTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.env = patch.dict(os.environ, {"CAMPAIGN_BOARD_TEST": "1", "CAMPAIGN_BOARD_ROOT": str(self.root)})
        self.env.start()
        self.addCleanup(self.env.stop)

    def write_owned_config(self, name):
        marker = LIB["read"](LIB["MARKER"]) or b""
        LIB["set_user_record"](marker, name, (1001, "T"))
        entry = SimpleNamespace(pw_uid=1001, pw_gecos="campaign-board-T", pw_dir=str(self.root))
        with patch.dict(LIB, account=lambda name: entry):
            return LIB["write_wslconf"](name)

    def test_edit_bytes(self):
        cases = [
            (b"", b"[user]\ndefault=board\n"),
            (b"[user]\n", b"[user]\ndefault=board\n"),
            (b"[user]", b"[user]\ndefault=board\n"),
            (b"[User]\n DeFaUlT = old  ; keep\n", b"[User]\n DeFaUlT = board  ; keep\n"),
            (b"[user]\ndefault=old", b"[user]\ndefault=board"),
            (b"[User]\r\ndefault = old\r\n", b"[User]\r\ndefault = board\r\n"),
            (b"[User]\r\n; hello\r\n", b"[User]\r\ndefault=board\r\n; hello\r\n"),
            (b"[boot]\r\nsystemd=true", b"[boot]\r\nsystemd=true\r\n[user]\r\ndefault=board\r\n"),
            (b"keyBefore=100%\n# comment\n[boot]\nsystemd=true\n[user]\ndefault=old # keep\n; comment\n[boot]\ncamelCase=50%\n",
             b"keyBefore=100%\n# comment\n[boot]\nsystemd=true\n[user]\ndefault=board # keep\n; comment\n[boot]\ncamelCase=50%\n"),
            (b"[boot]\nx=y\n", b"[boot]\nx=y\n[user]\ndefault=board\n"),
        ]
        for original, expected in cases:
            with self.subTest(original=original):
                self.assertEqual(LIB["edit_wslconf"](original, "board"), expected)
                self.assertEqual(LIB["edit_wslconf"](expected, "board"), expected)

    @unittest.skipIf(sys.platform == "win32", "POSIX filesystem permissions")
    def test_backup_once_and_missing_file(self):
        for initial in (None, b"", b"[User]\ndefault=old\n"):
            with self.subTest(initial=initial):
                etc = self.root / "etc"
                shutil.rmtree(etc, ignore_errors=True)
                etc.mkdir()
                target = etc / "wsl.conf"
                backup = etc / "wsl.conf.campaign-board.bak"
                if initial is not None:
                    target.write_bytes(initial)
                self.write_owned_config("board")
                self.assertEqual(target.read_bytes(), LIB["edit_wslconf"](initial or b"", "board"))
                self.assertEqual(backup.read_bytes(), initial or b"")
                self.write_owned_config("board2")
                self.assertEqual(backup.read_bytes(), initial or b"")
                self.assertEqual(self.write_owned_config("board2"), ("skip", "WSLCONF_PRESENT"))
                self.assertEqual(target.stat().st_mode & 0o777, 0o644)

    def test_owner_is_read_only_and_requires_completed_uid_token_record(self):
        entry = SimpleNamespace(pw_uid=1001, pw_gecos="campaign-board-T", pw_dir=str(self.root))
        for marker, candidate, expected in [
            (b"board:1001:T\n", entry, ("ok", "USER_OURS")),
            (None, entry, ("need-user", "USER_NOT_OURS")),
            (b"board:1002:T\n", entry, ("need-user", "USER_NOT_OURS")),
            (b"board:1001:X\n", entry, ("need-user", "USER_NOT_OURS")),
            (b"board:pending:T\n", entry, ("need-user", "USER_NOT_OURS")),
            (b"board:1001:T\n", None, ("need-user", "USER_NOT_OURS")),
        ]:
            with self.subTest(marker=marker, candidate=candidate), patch.dict(LIB, read_owner_marker=lambda: marker,
                    account=lambda name: candidate, atomic=lambda *args: self.fail("owner wrote"),
                    run=lambda *args: self.fail("owner ran a command")):
                self.assertEqual(LIB["owner"]("board"), expected)
        self.assertEqual(LIB["arguments"](["owner", "board"]), ["owner", "board"])
        with self.assertRaisesRegex(LIB["Refused"], "ROOT_USAGE"):
            LIB["arguments"](["owner", "root"])

    def test_owner_reads_without_creating_or_chmodding_state(self):
        entry = SimpleNamespace(pw_uid=1001, pw_gecos="campaign-board-T", pw_dir=str(self.root))
        with patch.dict(LIB, account=lambda name: entry):
            with patch("os.mkdir", side_effect=AssertionError("owner mkdir")), patch("os.fchmod", side_effect=AssertionError("owner chmod")):
                self.assertEqual(LIB["owner"]("board"), ("need-user", "USER_NOT_OURS"))
            LIB["atomic"](LIB["MARKER"], b"board:1001:T\n", 0o600)
            marker = self.root / LIB["MARKER"].lstrip("/")
            before = marker.stat()
            with patch("os.mkdir", side_effect=AssertionError("owner mkdir")), patch("os.fchmod", side_effect=AssertionError("owner chmod")):
                self.assertEqual(LIB["owner"]("board"), ("ok", "USER_OURS"))
            self.assertEqual(marker.stat().st_mtime_ns, before.st_mtime_ns)
            self.assertEqual(marker.read_bytes(), b"board:1001:T\n")

    @unittest.skipIf(sys.platform == "win32", "POSIX file locking")
    def test_owner_complete_dispatch_never_mutates_filesystem(self):
        entry = SimpleNamespace(pw_uid=1001, pw_gecos="campaign-board-T", pw_dir=str(self.root))
        state = self.root / "var/lib/campaign-board"
        for kind, expected in [("absent", "USER_NOT_OURS"), ("ours", "USER_OURS"), ("foreign", "USER_NOT_OURS"), ("missing-lock", "USER_NOT_OURS")]:
            with self.subTest(kind=kind):
                if state.exists():
                    shutil.rmtree(state)
                if kind != "absent":
                    state.mkdir(parents=True, mode=0o700)
                    (state / "created-users").write_bytes(b"board:1001:T\n" if kind != "foreign" else b"board:1002:T\n")
                    (state / "created-users").chmod(0o600)
                    if kind != "missing-lock":
                        (state / "lock").touch(mode=0o600)
                before = filesystem_snapshot(self.root)
                lines = []
                with patch.dict(LIB, account=lambda name: entry, install_signal_handlers=lambda: None,
                                interrupted_signal=None, progress=lambda *args: lines.append(args)), patch("os.chdir"), \
                        patch("os.mkdir", side_effect=AssertionError("owner mkdir")), \
                        patch("os.fchmod", side_effect=AssertionError("owner chmod")):
                    self.assertEqual(LIB["main"](["owner", "board"]), 0 if kind == "ours" else 10)
                self.assertEqual(lines[-1], ("root-owner", "ok" if kind == "ours" else "need-user", expected))
                self.assertEqual(filesystem_snapshot(self.root), before)

    def test_owner_prologue_and_dispatch_action_lists_agree(self):
        import ast
        prologue = set(re.search(r"    ([a-z|\-]+)\) step=root-", SOURCE).group(1).split("|"))
        module = ast.parse(PYTHON)
        main = next(node for node in module.body if isinstance(node, ast.FunctionDef) and node.name == "main")
        actions = next(node.value for node in ast.walk(main) if isinstance(node, ast.Assign) and
                       any(isinstance(target, ast.Name) and target.id == "actions" for target in node.targets))
        self.assertEqual(prologue, {key.value for key in actions.keys})

    @unittest.skipIf(sys.platform == "win32", "POSIX file locking")
    def test_owner_lock_refuses_unsafe_paths_and_contention_without_repairs(self):
        import fcntl
        state = self.root / "var/lib/campaign-board"
        state.mkdir(parents=True, mode=0o700)
        lock = state / "lock"
        def dispatch():
            lines = []
            with patch.dict(LIB, install_signal_handlers=lambda: None, interrupted_signal=None,
                            progress=lambda *args: lines.append(args)), patch("os.chdir"):
                self.assertEqual(LIB["main"](["owner", "board"]), 20)
            return lines[-1][2]
        for kind in ("mode", "parent-mode", "symlink", "hardlink", "fifo", "parent-link", "uid"):
            with self.subTest(kind=kind):
                lock.touch(mode=0o600)
                if kind == "mode": lock.chmod(0o644)
                if kind == "parent-mode": state.chmod(0o755)
                if kind == "hardlink": os.link(lock, state / "other")
                if kind in ("symlink", "fifo"):
                    lock.unlink()
                    if kind == "symlink": lock.symlink_to("missing")
                    else: os.mkfifo(lock)
                if kind == "parent-link":
                    state.rename(state.with_name("saved"))
                    state.symlink_to("saved")
                before = filesystem_snapshot(self.root)
                if kind == "uid":
                    real_fstat = os.fstat
                    def wrong_uid(fd):
                        info = real_fstat(fd)
                        return SimpleNamespace(st_mode=info.st_mode, st_uid=info.st_uid + 1, st_nlink=info.st_nlink)
                    with patch("os.fstat", side_effect=wrong_uid):
                        self.assertEqual(dispatch(), "ROOT_FAILED")
                else:
                    self.assertEqual(dispatch(), "ROOT_FAILED")
                self.assertEqual(filesystem_snapshot(self.root), before)
                if kind == "parent-link":
                    state.unlink()
                    state.with_name("saved").rename(state)
                lock.unlink()
                if kind == "hardlink": (state / "other").unlink()
                state.chmod(0o700)
        lock.touch(mode=0o600)
        with lock.open("rb") as held, patch.dict(os.environ, CAMPAIGN_BOARD_ACTION_LOCK_WAIT="0.05"):
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            before = filesystem_snapshot(self.root)
            self.assertEqual(dispatch(), "ROOT_BUSY")
            self.assertEqual(filesystem_snapshot(self.root), before)

    def test_test_overrides_are_gated(self):
        with patch.dict(os.environ, {"CAMPAIGN_BOARD_TEST": "0", "CAMPAIGN_BOARD_APT_GET": "/bad/tool"}):
            self.assertEqual(LIB["command"]("apt-get"), "/usr/bin/apt-get")
            self.assertEqual(LIB["override"]("ROOT", "/"), "/")
        with patch.dict(os.environ, {"CAMPAIGN_BOARD_APT_GET": "relative"}), self.assertRaises(LIB["Refused"]):
            LIB["command"]("apt-get")

    @unittest.skipIf(sys.platform == "win32", "POSIX filesystem permissions")
    def test_uninstall_only_ours_and_preserves_changed_default(self):
        from types import SimpleNamespace
        entry = SimpleNamespace(pw_uid=1000, pw_gecos="campaign-board-T", pw_dir=str(self.root))
        calls = []
        def fake_run(args):
            calls.append(args)
            return SimpleNamespace(returncode=0)
        with patch.dict(LIB, account=lambda name: entry, run=fake_run):
            self.assertEqual(LIB["uninstall_user"]("board"), ("skip", "USER_NOT_OURS"))
            self.assertEqual(calls, [])
            LIB["atomic"](LIB["MARKER"], b"board:1000:T\nother:1001:T\n", 0o600)
            LIB["atomic"](LIB["WSLCONF"], b"[user]\ndefault=someone\n")
            LIB["atomic"](LIB["BACKUP"], b"original\n")
            self.assertEqual(LIB["uninstall_user"]("board"), ("ok", "USER_REMOVED"))
            self.assertEqual(LIB["read"](LIB["WSLCONF"]), b"[user]\ndefault=someone\n")
            self.assertEqual(LIB["read"](LIB["MARKER"]), b"other:1001:T\n")
            self.assertEqual(calls[0][-3:], ["-r", "--", "board"])
            LIB["atomic"](LIB["MARKER"], b"board:1000:T\n", 0o600)
            def system_account(name):
                raise LIB["Refused"]("USER_CONFLICT")
            with patch.dict(LIB, account=system_account):
                self.assertEqual(LIB["uninstall_user"]("board"), ("skip", "USER_NOT_OURS"))
            self.assertEqual(len(calls), 1)

    @patch.dict(sys.modules, grp=SimpleNamespace())
    def test_existing_user_and_ubuntu(self):
        from types import SimpleNamespace
        with patch.dict(LIB, read=lambda path: None, account=lambda name: SimpleNamespace(pw_uid=1000, pw_gecos="campaign-board-T", pw_dir=str(self.root))):
            self.assertEqual(LIB["user"]("ubuntu"), ("skip", "USER_NOT_OURS"))
        with patch.dict(LIB, read=lambda path: None, account=lambda name: None), self.assertRaises(LIB["Refused"]) as raised:
            LIB["user"]("ubuntu")
        self.assertEqual(str(raised.exception), "USER_CONFLICT")

    @unittest.skipIf(sys.platform == "win32", "POSIX account database")
    def test_uid_bounds_group_conflict_and_stale_marker(self):
        for uid in (999, 1000, 59999, 60000, 65534):
            entry = SimpleNamespace(pw_uid=uid, pw_dir=str(self.root))
            with patch("pwd.getpwnam", return_value=entry):
                if 1000 <= uid < 60000:
                    self.assertEqual(LIB["account"]("board"), entry)
                else:
                    with self.assertRaisesRegex(LIB["Refused"], "USER_CONFLICT"):
                        LIB["account"]("board")
        with patch.dict(LIB, account=lambda name: None), patch("grp.getgrnam", return_value=object()), patch.dict(LIB, run=lambda *args: self.fail("must not create user")):
            with self.assertRaisesRegex(LIB["Refused"], "USER_CONFLICT"):
                LIB["user"]("board")
        LIB["atomic"](LIB["MARKER"], b"board:1001\nother:1003\n", 0o600)
        with patch.dict(LIB, account=lambda name: SimpleNamespace(pw_uid=1002, pw_dir=str(self.root)), run=lambda *args: self.fail("must not delete user")):
            self.assertEqual(LIB["uninstall_user"]("board"), ("skip", "USER_NOT_OURS"))
            self.assertEqual(LIB["user"]("board"), ("skip", "USER_NOT_OURS"))
        self.assertEqual(LIB["read"](LIB["MARKER"]), b"board:1001\nother:1003\n")

    @unittest.skipIf(sys.platform == "win32", "POSIX filesystem permissions")
    def test_uninstall_restores_before_delete_and_resumes_after_delete(self):
        for original in (None, b"", b"[boot]\nsystemd=true\n"):
            with self.subTest(original=original):
                shutil.rmtree(self.root / "etc", ignore_errors=True)
                if original is not None:
                    LIB["atomic"](LIB["WSLCONF"], original)
                self.write_owned_config("board")
                LIB["atomic"](LIB["MARKER"], b"board:1001:T\n", 0o600)
                entry = SimpleNamespace(pw_uid=1001, pw_gecos="campaign-board-T", pw_dir=str(self.root))
                def deleted(args):
                    self.assertEqual(LIB["read"](LIB["WSLCONF"]), original)
                    raise LIB["Refused"]("ROOT_INTERRUPTED")
                with patch.dict(LIB, account=lambda name: entry, run=deleted):
                    with self.assertRaisesRegex(LIB["Refused"], "ROOT_INTERRUPTED"):
                        LIB["uninstall_user"]("board")
                with patch.dict(LIB, account=lambda name: None, run=lambda *args: self.fail("already deleted")):
                    self.assertEqual(LIB["uninstall_user"]("board"), ("ok", "USER_REMOVED"))
                self.assertEqual(LIB["read"](LIB["MARKER"]), b"")
                self.assertEqual(LIB["read"](LIB["WSLCONF"]), original)
                self.assertEqual(LIB["read"](LIB["BACKUP"]), original or b"")
                self.assertFalse((self.root / "etc/wsl.conf.campaign-board.absent").exists())

    @unittest.skipIf(sys.platform == "win32", "POSIX filesystem permissions")
    def test_uninstall_validates_backup_before_userdel(self):
        self.write_owned_config("board")
        LIB["atomic"](LIB["MARKER"], b"board:1001:T\n", 0o600)
        backup = self.root / "etc/wsl.conf.campaign-board.bak"
        backup.unlink()
        backup.symlink_to(self.root / "etc/wsl.conf")
        with patch.dict(LIB, account=lambda name: SimpleNamespace(pw_uid=1001, pw_gecos="campaign-board-T"), run=lambda *args: self.fail("unsafe backup must prevent deletion")):
            with self.assertRaises((ValueError, OSError)):
                LIB["uninstall_user"]("board")

    @unittest.skipIf(sys.platform == "win32", "POSIX filesystem permissions")
    def test_uninstall_restore_failure_and_userdel_failure_are_retryable(self):
        LIB["atomic"](LIB["WSLCONF"], b"original\n")
        self.write_owned_config("board")
        LIB["atomic"](LIB["MARKER"], b"board:1001:T\n", 0o600)
        real_atomic = LIB["atomic"]
        def fail_restore(path, *args, **kwargs):
            if path == LIB["WSLCONF"]:
                raise OSError("restore failed")
            return real_atomic(path, *args, **kwargs)
        with patch.dict(LIB, account=lambda name: SimpleNamespace(pw_uid=1001, pw_gecos="campaign-board-T")):
            with patch.dict(LIB, atomic=fail_restore, run=lambda *args: self.fail("restore must precede userdel")):
                with self.assertRaises(OSError):
                    LIB["uninstall_user"]("board")
            with patch.dict(LIB, run=lambda *args: SimpleNamespace(returncode=1)):
                with self.assertRaisesRegex(LIB["Refused"], "USER_FAILED"):
                    LIB["uninstall_user"]("board")
            self.assertEqual(LIB["read"](LIB["WSLCONF"]), b"original\n")
            self.assertEqual(LIB["read"](LIB["MARKER"]), b"board:1001:T\n")
            with patch.dict(LIB, run=lambda *args: SimpleNamespace(returncode=0)):
                self.assertEqual(LIB["uninstall_user"]("board"), ("ok", "USER_REMOVED"))
            self.assertEqual(LIB["read"](LIB["MARKER"]), b"")

    @unittest.skipIf(sys.platform == "win32", "POSIX shell")
    def test_hostile_shell_environment_and_minimal_python_environment(self):
        marker = self.root / "startup-ran"
        startup = self.root / "startup"
        startup.write_text('echo unsafe > "' + str(marker) + '"\n')
        hostile = dict(os.environ, BASH_ENV=str(startup), ENV=str(startup), PYTHONPATH=str(self.root), PYTHONHOME=str(self.root), LD_PRELOAD="/nonexistent/board-test.so", IFS="bad", CAMPAIGN_BOARD_TEST="0", CAMPAIGN_BOARD_CLEAN="1")
        for prefix in (["/usr/bin/env", "-i", "/bin/bash", "-p"], ["/bin/bash", "-p"]):
            result = subprocess.run([*prefix, str(SCRIPT), "invalid"], env=hostile, capture_output=True)
            self.assertEqual(result.returncode, 20)
            self.assertFalse(marker.exists())
        # Replace only the root gate in a fixture so non-root hosts can inspect
        # the actual shell-to-Python launch and re-exec path.
        probe = self.root / "python-probe"
        probe.write_text('#!' + sys.executable + '\nimport json, os\nprint(json.dumps(dict(os.environ)))\n')
        probe.chmod(0o700)
        shell = self.root / "shell.sh"
        shell.write_text(SOURCE.replace('[ "$(/usr/bin/id -u)" = 0 ] || fail ROOT_REQUIRED', ':'))
        hostile.pop("CAMPAIGN_BOARD_CLEAN")
        hostile.update(CAMPAIGN_BOARD_TEST="1", CAMPAIGN_BOARD_PYTHON=str(probe), CAMPAIGN_BOARD_UNKNOWN="discard")
        result = subprocess.run(["/bin/bash", "-p", str(shell), "invalid"], env=hostile, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        environment = json.loads(result.stdout)
        # macOS itself adds this setting when starting a framework Python.
        platform_keys = {"__CF_USER_TEXT_ENCODING"} if sys.platform == "darwin" else set()
        self.assertLessEqual(set(environment), platform_keys | {"PATH", "LC_ALL", "LC_CTYPE", "CAMPAIGN_BOARD_TEST", "CAMPAIGN_BOARD_ROOT", "CAMPAIGN_BOARD_PYTHON"})
        self.assertFalse(marker.exists())

    @unittest.skipIf(sys.platform == "win32" or getattr(os, "getuid", lambda: 0)() == 0, "requires a non-root POSIX account")
    def test_shell_refuses_non_root(self):
        result = subprocess.run(["/usr/bin/env", "-i", "/bin/bash", "-p", str(SCRIPT), "user", "board"], capture_output=True)
        self.assertEqual(result.returncode, 20)
        self.assertEqual(result.stdout, b"@@board step=root-user status=fail code=ROOT_REQUIRED\n")

    def test_names(self):
        for name in ("board", "_board", "a-b_2", "a" * 32, "ubuntu"):
            LIB["validate_name"](name)
        for name in ("", "-x", "A", "a" * 33, "a b", "a\n", "a;id", "../x", "root", "daemon", "systemd-test", "messagebus", "syslog", "www-data", "nobody", "admin", "sudo", "adm", "wheel", "staff", "lxd", "docker", "plugdev", "netdev", "users"):
            with self.subTest(name=name), self.assertRaises(LIB["Refused"]):
                LIB["validate_name"](name)

    def test_packages_and_static_contract(self):
        names = [line.strip() for line in (ROOT / "install/linux-apt-packages.txt").read_text().splitlines() if line.strip() and not line.startswith("#")]
        self.assertEqual(LIB["PACKAGES"], names)
        self.assertEqual(len(names), len(set(names)))
        self.assertTrue(all(re.fullmatch(r"[a-z0-9][a-z0-9+.-]*", name) for name in names))
        for forbidden in (r"\$(?:HOME\b|\{HOME)", r"\beval\b", r"wsl\.exe", r"--terminate", "[\u2013\u2014]"):
            self.assertNotRegex(SOURCE, forbidden)
        self.assertIn("PATH=/usr/sbin:/usr/bin:/sbin:/bin", SOURCE)
        self.assertIn('"$python_command" -I -S -c', SOURCE)
        shell = SOURCE.split('"$python_command" -I', 1)[0]
        self.assertNotRegex(shell, r"\bsudo\b")
        self.assertNotRegex(re.sub(r"^DENIED = .*\n", "", PYTHON, flags=re.M), r"\bsudo\b")
        self.assertNotIn('command("sudo")', PYTHON)
        self.assertIn("umask 022", SOURCE)
        self.assertIn("LC_ALL=C", SOURCE)
        # Executable package and service commands occur only in packages().
        body = PYTHON.split("def packages():", 1)[1].split("\ndef ", 1)[0]
        remainder = PYTHON.replace(body, "")
        for command in ("apt-get", "dpkg", "dpkg-query", "systemctl"):
            self.assertNotIn('command("' + command + '")', remainder)
        messages = json.loads((ROOT / "install/messages-he.json").read_text(encoding="utf-8"))
        for code in set(re.findall(r'"((?:ROOT|APT|PACKAGES|USER|WSLCONF|CA)_[A-Z_]+)"', PYTHON)):
            self.assertRegex(messages[code], r"[\u0590-\u05ff]")

    def test_usage_before_mutation(self):
        for args in ([], ["bad\ninput"], ["packages", "extra"], ["user"], ["user", "board", "extra"], ["ca", "file"], ["uninstall-ca", "extra"]):
            with self.subTest(args=args), self.assertRaises(LIB["Refused"]) as raised:
                LIB["arguments"](args)
            self.assertEqual(str(raised.exception), "ROOT_USAGE")
        self.assertEqual(list(self.root.iterdir()), [])

    @unittest.skipIf(sys.platform == "win32", "POSIX filesystem permissions")
    def test_refuses_symlinks_and_writable_parents(self):
        etc = self.root / "etc"
        etc.mkdir()
        outside = self.root / "outside"
        outside.write_bytes(b"untouched")
        (etc / "wsl.conf").symlink_to(outside)
        with self.assertRaises((ValueError, OSError)):
            self.write_owned_config("board")
        self.assertEqual(outside.read_bytes(), b"untouched")
        (etc / "wsl.conf").unlink()
        etc.chmod(0o777)
        with self.assertRaises((ValueError, OSError)):
            self.write_owned_config("board")

    def test_ca_der_envelope_rejected_before_openssl(self):
        good = (ROOT / "tests/install/fixtures/network-certs/windows-root.crt.txt").read_bytes()
        der = base64.b64decode(b"".join(good.splitlines()[1:-1]))
        length_bytes = der[1] & 0x7f
        self.assertTrue(der[1] & 0x80)
        content = der[2 + length_bytes:]
        variants = {
            "trailing bytes": der + b"junk",
            "second sequence": der + der,
            "truncated sequence": der[:-1],
            "indefinite length": b"\x30\x80" + content + b"\x00\x00",
            "non-minimal leading zero": b"\x30" + bytes([0x81 + length_bytes, 0]) + der[2:],
            "non-minimal long form": b"\x30\x81\x01\x00",
            "five length bytes": b"\x30\x85\x00\x00\x00" + len(content).to_bytes(2, "big") + content,
            "truncated length": b"\x30\x82\x01",
            "non-SEQUENCE tag": b"\x31" + der[1:],
            "missing length": b"\x30",
            "empty payload": b"",
        }
        for variant, payload in variants.items():
            with self.subTest(variant=variant):
                data = b"-----BEGIN CERTIFICATE-----\n" + base64.encodebytes(payload) + b"-----END CERTIFICATE-----\n"
                openssl = Mock(return_value=SimpleNamespace(returncode=0, stdout=payload))
                with patch.dict(LIB, execute=openssl), self.assertRaises(LIB["Refused"]) as raised:
                    LIB["validate_ca"](data)
                self.assertEqual(str(raised.exception), "CA_INVALID")
                openssl.assert_not_called()

    def test_ca_valid_der_envelope_reaches_openssl(self):
        good = (ROOT / "tests/install/fixtures/network-certs/windows-root.crt.txt").read_bytes()
        der = base64.b64decode(b"".join(good.splitlines()[1:-1]))
        # OpenSSL still owns certificate semantics after the independent envelope check.
        for variant, payload in (("fixture", der), ("short form", b"\x30\x00"),
                                 ("long form", b"\x30\x81\x80" + b"\x00" * 128)):
            with self.subTest(variant=variant):
                data = b"-----BEGIN CERTIFICATE-----\n" + base64.encodebytes(payload) + b"-----END CERTIFICATE-----\n"
                openssl = Mock(side_effect=[SimpleNamespace(returncode=0, stdout=value)
                                           for value in (payload, b"CA:TRUE", good)])
                with patch.dict(LIB, execute=openssl):
                    self.assertEqual(LIB["validate_ca"](data), good)
                self.assertEqual(openssl.call_count, 3)

    @unittest.skipUnless(sys.platform.startswith("linux"), "LibreSSL lacks x509 -ext; certificate semantics require Ubuntu OpenSSL")
    def test_ca_validation(self):
        openssl = shutil.which("openssl")
        self.assertIsNotNone(openssl)
        with patch.dict(LIB, command=lambda name: openssl):
            for ca in (True, False):
                cert = self.root / ("ca.pem" if ca else "leaf.pem")
                subprocess.run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(self.root / "key"), "-out", str(cert), "-days", "1", "-subj", "/CN=Test", "-addext", "basicConstraints=critical,CA:" + str(ca).upper()], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            good = (self.root / "ca.pem").read_bytes()
            der = base64.b64decode(b"".join(good.splitlines()[1:-1]))
            hidden = [b"-----BEGIN CERTIFICATE-----\n" + base64.encodebytes(der + extra) + b"-----END CERTIFICATE-----\n" for extra in (der, b"binary junk\x00")]
            LIB["validate_ca"](good)
            LIB["validate_ca"](b" \n" + good + b"\t")
            for data in (*hidden, good + good, (self.root / "leaf.pem").read_bytes(), b"junk" + good, good + b"junk", b" " * 65537, b"-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----"):
                with self.subTest(data=data[:30]):
                    with self.assertRaises(LIB["Refused"]) as raised:
                        LIB["validate_ca"](data)
                    self.assertEqual(str(raised.exception), "CA_INVALID")


    @unittest.skipUnless(os.name == "posix", "POSIX shell")
    def test_clean_environment_guard_and_shell_cwd(self):
        shell = self.root / "shell.sh"
        shell.write_text(SOURCE.replace('[ "$(/usr/bin/id -u)" = 0 ] || fail ROOT_REQUIRED', ':'))
        result = subprocess.run(["/bin/bash", "-p", str(shell), "user", "board"],
                                env={"CAMPAIGN_BOARD_CLEAN": "1", "UNEXPECTED": "1"}, capture_output=True, timeout=5)
        self.assertEqual(result.returncode, 20)
        self.assertIn(b"code=ROOT_FAILED", result.stdout)
        probe = self.root / "probe"
        probe.write_text("#!" + sys.executable + "\nimport os\nprint(os.getcwd())\n")
        probe.chmod(0o700)
        result = subprocess.run(["/bin/bash", "-p", str(shell), "invalid"], cwd=self.root,
                                env={"CAMPAIGN_BOARD_TEST": "1", "CAMPAIGN_BOARD_PYTHON": str(probe)}, capture_output=True)
        self.assertEqual(result.stdout, b"/\n")

    @unittest.skipUnless(os.name == "posix", "POSIX filesystem")
    def test_wslconf_undo_preserves_buyer_bytes(self):
        cases = [
            (b"[User]\r\n DeFaUlT = old  ; keep\r\n", b"[User]\r\n DeFaUlT = old  ; buyer\r\n", b"[User]\r\n DeFaUlT = board  ; buyer\r\n"),
            (b"[user]\n; keep\n", b"[user]\n; buyer\n", b"[user]\ndefault=board\n; buyer\n"),
            (b"[boot]\nsystemd=true\n", b"[boot]\nsystemd=false\n", b"[boot]\nsystemd=false\n[user]\ndefault=board\n"),
        ]
        for original, expected, edited in cases:
            with self.subTest(original=original):
                shutil.rmtree(self.root / "etc", ignore_errors=True)
                LIB["atomic"](LIB["WSLCONF"], original)
                self.write_owned_config("board")
                LIB["atomic"](LIB["WSLCONF"], edited + b"[network]\n# buyer 100%\n")
                LIB["atomic"](LIB["MARKER"], b"board:1001:T\n", 0o600)
                with patch.dict(LIB, account=lambda name: SimpleNamespace(pw_uid=1001, pw_gecos="campaign-board-T"), run=lambda *a, **kw: SimpleNamespace(returncode=0)):
                    self.assertEqual(LIB["uninstall_user"]("board"), ("ok", "USER_REMOVED"))
                self.assertEqual(LIB["read"](LIB["WSLCONF"]), expected + b"[network]\n# buyer 100%\n")
                self.assertEqual(LIB["read"](LIB["BACKUP"]), original)

    @unittest.skipUnless(os.name == "posix", "POSIX filesystem")
    def test_missing_backup_and_missing_undo(self):
        original = b"[boot]\nsystemd=true\n"
        LIB["atomic"](LIB["WSLCONF"], original)
        self.write_owned_config("board")
        LIB["remove"](LIB["BACKUP"])
        LIB["atomic"](LIB["MARKER"], b"board:1001:T\n", 0o600)
        with patch.dict(LIB, account=lambda name: SimpleNamespace(pw_uid=1001, pw_gecos="campaign-board-T"), run=lambda *a, **kw: SimpleNamespace(returncode=0)):
            self.assertEqual(LIB["uninstall_user"]("board"), ("ok", "USER_REMOVED"))
        self.assertEqual(LIB["read"](LIB["WSLCONF"]), original)
        LIB["atomic"](LIB["WSLCONF"], b"[user]\ndefault=board\n# buyer\n")
        LIB["atomic"](LIB["MARKER"], b"board:1001:T\n", 0o600)
        with patch.dict(LIB, account=lambda name: SimpleNamespace(pw_uid=1001, pw_gecos="campaign-board-T"), run=lambda *a, **kw: SimpleNamespace(returncode=0)):
            self.assertEqual(LIB["uninstall_user"]("board"), ("ok", "USER_REMOVED"))
        self.assertEqual(LIB["read"](LIB["WSLCONF"]), b"[user]\n# buyer\n")


    def test_undo_unterminated_lines_and_buyer_section_additions(self):
        for original in (b"[user]", b"[boot]\nsystemd=true", b"[boot]\r\nsystemd=true"):
            record = LIB["undo_record"](original)
            installed = LIB["edit_wslconf"](original, "board")
            self.assertEqual(LIB["undo_wslconf"](installed, "board", record), original)
        original = b"[boot]\nsystemd=true\n"
        record = LIB["undo_record"](original)
        installed = LIB["edit_wslconf"](original, "board") + b"# buyer\nextra=value\n"
        self.assertEqual(LIB["undo_wslconf"](installed, "board", record), original + b"[user]\n# buyer\nextra=value\n")

    def test_unterminated_separator_with_later_buyer_sections(self):
        for newline in (b"\n", b"\r\n"):
            for original in (b"[user]", b"[boot]" + newline + b"systemd=true"):
                with self.subTest(newline=newline, original=original):
                    record = LIB["undo_record"](original)
                    installed = LIB["edit_wslconf"](original, "board")
                    added = b"[network]" + newline + b"hostname=buyer" + newline
                    self.assertEqual(LIB["undo_wslconf"](installed + added, "board", record), original + (b"\n" if original == b"[user]" else newline) + added)

    @unittest.skipUnless(os.name == "posix", "POSIX filesystem")
    def test_undo_original_survives_failed_config_write_and_retry(self):
        for previous in (None, "board"):
            with self.subTest(previous=previous):
                shutil.rmtree(self.root / "etc", ignore_errors=True)
                original = b"[User]\r\n default = buyer ; keep\r\n"
                LIB["atomic"](LIB["WSLCONF"], original)
                if previous:
                    self.write_owned_config(previous)
                before = LIB["read"](LIB["WSLCONF"])
                real_atomic = LIB["atomic"]
                def fail_config(path, *args, **kwargs):
                    if path == LIB["WSLCONF"]:
                        raise OSError("injected config failure after undo")
                    return real_atomic(path, *args, **kwargs)
                with patch.dict(LIB, atomic=fail_config), self.assertRaises(OSError):
                    self.write_owned_config("board2")
                self.assertEqual(LIB["read"](LIB["WSLCONF"]), before)
                undo = LIB["read"](LIB["UNDO"])
                self.write_owned_config("board2")
                self.assertEqual(LIB["read"](LIB["UNDO"]), undo)
                LIB["atomic"](LIB["MARKER"], b"board2:1001:T\n", 0o600)
                with patch.dict(LIB, account=lambda name: SimpleNamespace(pw_uid=1001, pw_gecos="campaign-board-T"), run=lambda *a, **kw: SimpleNamespace(returncode=0)):
                    LIB["uninstall_user"]("board2")
                self.assertEqual(LIB["read"](LIB["WSLCONF"]), original)

    def test_run_isolates_account_and_certificate_commands(self):
        for command in ("useradd", "passwd", "userdel", "update-ca-certificates"):
            with self.subTest(command=command), patch.dict(LIB, execute=lambda *args, **kwargs: kwargs):
                self.assertTrue(LIB["run"]([command]).get("start_new_session"))

    def test_main_installs_handlers_before_chdir(self):
        handlers = {}
        def chdir(path):
            self.assertEqual(set(handlers), set(LIB["SIGNALS"]))
            handlers[signal.SIGINT](signal.SIGINT, None)
        with patch("signal.signal", side_effect=lambda sig, handler: handlers.update({sig: handler})), patch("os.chdir", side_effect=chdir), patch.dict(LIB, progress=lambda *a: None, action_lock=contextlib.nullcontext, user=lambda name: ("ok", "USER_CREATED"), interrupted_signal=None):
            self.assertEqual(LIB["main"](["user", "board"]), 20)

    @unittest.skipUnless(os.name == "posix", "POSIX signal handlers")
    def test_final_progress_closed_pipe_preserves_exit_status(self):
        for status, expected in (("ok", 0), ("fail", 20)):
            program = PYTHON.split("# ROOT_MAIN\n")[0] + '\naction_lock = contextlib.nullcontext\ndef user(name):\n    sys.stdin.readline()\n    return ' + repr((status, "USER_CREATED" if status == "ok" else "USER_FAILED")) + '\nsys.exit(main(["user", "board"]))\n'
            child = subprocess.Popen([sys.executable, "-I", "-S", "-c", program], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            self.assertIn(b"ROOT_STARTED", child.stdout.readline())
            child.stdout.close()
            child.stdout = None
            _, errors = child.communicate(input=b"continue\n", timeout=10)
            self.assertEqual(child.returncode, expected, errors)
            self.assertEqual(errors, b"")


class AccountTests(unittest.TestCase):
    """Portable account behavior: no grp, pwd or POSIX filesystem dependency."""
    def setUp(self):
        self.files = {}
        self.entry = None
        self.next_uid = 1001
        self.calls = []
        def missing(name):
            raise KeyError(name)
        def atomic(path, data, *a, **kw):
            self.files[path] = data
        def run(args, **kwargs):
            self.calls.append(args)
            if args[0].endswith("useradd"):
                pending = self.files[LIB["MARKER"]].decode().strip().split(":")
                self.assertEqual(pending[:2], ["board", "pending"])
                self.assertRegex(pending[2], r"^[0-9a-f]{16}$")
                self.entry = SimpleNamespace(pw_uid=self.next_uid, pw_gecos=args[args.index("-c") + 1], pw_dir="/")
            if args[0].endswith("userdel"):
                self.entry = None
            return SimpleNamespace(returncode=0)
        self.run = run
        self.atomic = atomic
        for context in (patch.dict(sys.modules, grp=SimpleNamespace(getgrnam=missing)),
                        patch.dict(LIB, account=lambda n: self.entry, read=self.files.get, atomic=atomic,
                                   remove=lambda p: self.files.pop(p, None), run=run, interrupted_signal=None, mail_directory=lambda root: "/var/mail"),
                        patch("os.path.isdir", return_value=True),
                        patch.dict(LIB, parent=lambda path: contextlib.nullcontext((123, path))),
                        patch("os.lstat", side_effect=FileNotFoundError)):
            context.start()
            self.addCleanup(context.stop)

    def own(self, name="board", uid=1001, token="T"):
        LIB["set_user_record"](self.files.get(LIB["MARKER"], b""), name, (uid, token))
        self.entry = SimpleNamespace(pw_uid=uid, pw_gecos="campaign-board-" + token, pw_dir="/")

    def test_buyer_account_then_board_preserves_current_configuration(self):
        cases = (
            (b"[user]\ndefault=alice\n", b"[user]\ndefault=carol\n"),
            (None, b"[boot]\nsystemd=true\n[user]\ndefault=carol\n"),
            (None, b"[user]\ndefault=carol\n"),
        )
        for initial, current in cases:
            for abandoned in (False, True):
                with self.subTest(initial=initial, current=current, abandoned=abandoned):
                    self.files.clear()
                    if initial is not None:
                        self.files[LIB["WSLCONF"]] = initial
                    if abandoned:
                        self.own("bob", token="OLD")
                        def fail_config(path, data, *args, **kwargs):
                            if path == LIB["WSLCONF"]:
                                raise OSError("abandoned config write")
                            self.atomic(path, data, *args, **kwargs)
                        with patch.dict(LIB, atomic=fail_config), self.assertRaises(OSError):
                            LIB["wslconf"]("bob")
                        self.files.pop(LIB["MARKER"])
                    else:
                        self.entry = SimpleNamespace(pw_uid=1500, pw_gecos="buyer", pw_dir="/")
                        LIB["wslconf"]("bob")
                        self.assertNotIn(LIB["UNDO"], self.files)
                        before = dict(self.files)
                        self.assertEqual(LIB["uninstall_user"]("bob"), ("skip", "USER_NOT_OURS"))
                        self.assertEqual(self.files, before)
                    self.files[LIB["WSLCONF"]] = current
                    self.own()
                    LIB["wslconf"]("board")
                    LIB["uninstall_user"]("board")
                    self.assertEqual(self.files[LIB["WSLCONF"]], current)

    def test_existing_home_or_mail_refused_without_useradd(self):
        for path in ("/home/board", "/var/mail/board"):
            with self.subTest(path=path):
                def lstat(candidate, **kwargs):
                    # A read-only existence check: no folder handle, no link following, nothing created.
                    self.assertEqual(kwargs, {})
                    if str(candidate).endswith(path):
                        return object()
                    raise FileNotFoundError(candidate)
                with patch("os.lstat", side_effect=lstat), self.assertRaisesRegex(LIB["Refused"], "USER_CONFLICT"):
                    LIB["user"]("board")
                self.assertEqual(self.calls, [])
                self.assertNotIn(LIB["MARKER"], self.files)

    def test_useradd_uses_checked_home(self):
        LIB["user"]("board")
        args = self.calls[0]
        self.assertIn("-d", args)
        self.assertEqual(args[args.index("-d") + 1], "/home/board")

    def test_signal_during_create_records_and_locks_before_interrupt(self):
        def signalled(args, **kwargs):
            result = self.run(args, **kwargs)
            if args[0].endswith("useradd"):
                LIB["interrupted_signal"] = signal.SIGTERM
            return result
        with patch.dict(LIB, run=signalled):
            with self.assertRaisesRegex(LIB["Refused"], "ROOT_INTERRUPTED"):
                LIB["user"]("board")
        self.assertRegex(self.files[LIB["MARKER"]], rb"^board:1001:[0-9a-f]{16}\n$")
        self.assertTrue(self.calls[-1][0].endswith("passwd"))
        LIB["interrupted_signal"] = None
        self.assertEqual(LIB["user"]("board"), ("skip", "USER_PRESENT"))
        self.assertEqual(LIB["uninstall_user"]("board"), ("ok", "USER_REMOVED"))

    def test_pending_recovery_and_missing_account(self):
        self.files[LIB["MARKER"]] = b"board:pending:T\n"
        self.entry = SimpleNamespace(pw_uid=1001, pw_gecos="campaign-board-T", pw_dir="/")
        self.assertEqual(LIB["user"]("board"), ("skip", "USER_PRESENT"))
        self.assertEqual(self.files[LIB["MARKER"]], b"board:1001:T\n")
        self.assertTrue(self.calls[-1][0].endswith("passwd"))
        self.entry = None
        self.files[LIB["MARKER"]] = b"board:pending:OLD\n"
        self.assertEqual(LIB["user"]("board"), ("ok", "USER_CREATED"))
        self.assertNotIn(b"OLD", self.files[LIB["MARKER"]])

    def test_same_uid_different_gecos_and_legacy_are_not_ours(self):
        self.entry = SimpleNamespace(pw_uid=1001, pw_gecos="buyer", pw_dir="/")
        for record in (b"board:1001:T\n", b"board:pending:T\n", b"board:1001\n"):
            self.files[LIB["MARKER"]] = record
            self.assertEqual(LIB["user"]("board"), ("skip", "USER_NOT_OURS"))
            self.assertEqual(LIB["uninstall_user"]("board"), ("skip", "USER_NOT_OURS"))
            self.assertEqual(self.calls, [])

    def test_cleanup_failure_at_each_unlink_then_retry_and_reinstall(self):
        # Discover every cleanup unlink, then inject one failure at each boundary.
        def seed():
            self.files.clear()
            self.next_uid = 1001
            self.files[LIB["MARKER"]] = b"board:1001:T\n"
            self.files[LIB["WSLCONF"]] = b"[user]\ndefault=board\n"
            self.files[LIB["UNDO"]] = json.dumps({"case": "section", "absent": True}).encode()
            self.files[LIB["BACKUP"]] = b""
            self.entry = SimpleNamespace(pw_uid=1001, pw_gecos="campaign-board-T", pw_dir="/")
        seed()
        paths = []
        def tracking(path):
            paths.append(path)
            self.files.pop(path, None)
        with patch.dict(LIB, remove=tracking):
            LIB["uninstall_user"]("board")
        self.assertIn("/var/lib/campaign-board/uninstall-board", paths)
        for failing in paths:
            with self.subTest(path=failing):
                seed()
                def remove(path):
                    if path == failing:
                        raise OSError("injected unlink failure")
                    self.files.pop(path, None)
                with patch.dict(LIB, remove=remove), self.assertRaises(OSError):
                    LIB["uninstall_user"]("board")
                self.assertIn(b"board:1001:T", self.files[LIB["MARKER"]])
                self.assertEqual(LIB["uninstall_user"]("board"), ("ok", "USER_REMOVED"))
                self.next_uid = 1002
                self.assertEqual(LIB["user"]("board"), ("ok", "USER_CREATED"))
                self.assertIn(b"board:1002:", self.files[LIB["MARKER"]])
                self.assertEqual(LIB["uninstall_user"]("board"), ("ok", "USER_REMOVED"))


    def test_final_marker_failure_after_pending_unlink_is_retryable(self):
        LIB["user"]("board")
        def fail_marker(path, data, *a, **kw):
            if path == LIB["MARKER"]:
                raise OSError("marker write failed")
            self.atomic(path, data, *a, **kw)
        with patch.dict(LIB, atomic=fail_marker), self.assertRaises(OSError):
            LIB["uninstall_user"]("board")
        self.assertIsNone(self.entry)
        self.assertNotIn("/var/lib/campaign-board/uninstall-board", self.files)
        self.assertIn(b"board:1001:", self.files[LIB["MARKER"]])
        self.assertEqual(LIB["uninstall_user"]("board"), ("ok", "USER_REMOVED"))

    def test_stale_uninstall_removed_on_create_or_pending_upgrade(self):
        pending = "/var/lib/campaign-board/uninstall-board"
        self.files[pending] = b"old uid and token"
        LIB["user"]("board")
        self.assertNotIn(pending, self.files)
        self.files[pending] = b"old uid and token"
        self.files[LIB["MARKER"]] = b"board:pending:T\n"
        self.entry.pw_gecos = "campaign-board-T"
        LIB["user"]("board")
        self.assertNotIn(pending, self.files)


class WslconfStateTests(unittest.TestCase):
    """Real provisioner logic with only storage and account commands in memory."""
    def setUp(self):
        self.files = {}
        self.accounts = {}
        self.writes = []
        self.fail_at = None
        self.fail_after = False
        def atomic(path, data, mode=0o644, once=False):
            self.writes.append(path)
            failing = len(self.writes) == self.fail_at
            if failing and not self.fail_after:
                raise OSError("injected before atomic write")
            if not once or path not in self.files:
                self.files[path] = data
            if failing:
                raise OSError("injected after atomic write")
        def run(args, **kwargs):
            if args[0].endswith("userdel"):
                self.accounts.pop(args[-1], None)
            return SimpleNamespace(returncode=0)
        context = patch.dict(LIB, read=self.files.get, atomic=atomic,
                             remove=lambda p: self.files.pop(p, None),
                             account=self.accounts.get, run=run, interrupted_signal=None)
        context.start()
        self.addCleanup(context.stop)

    def reset(self, initial):
        self.files.clear()
        self.accounts.clear()
        self.fail_at = None
        self.writes.clear()
        if initial is not None:
            self.files[LIB["WSLCONF"]] = initial

    def own(self, name, token="T"):
        uid = {"board": 1001, "board2": 1002, "bob": 1003}[name]
        self.accounts[name] = SimpleNamespace(pw_uid=uid, pw_gecos="campaign-board-" + token, pw_dir="/")
        LIB["set_user_record"](self.files.get(LIB["MARKER"], b""), name, (uid, token))

    def buyer(self, name="bob"):
        self.accounts[name] = SimpleNamespace(pw_uid=1500, pw_gecos="buyer", pw_dir="/")

    def fail_config(self, name, after=False):
        atomic = LIB["atomic"]
        def fail(path, *args, **kwargs):
            if path == LIB["WSLCONF"] and not after:
                raise OSError("before wsl.conf")
            atomic(path, *args, **kwargs)
            if path == LIB["WSLCONF"]:
                raise OSError("after wsl.conf")
        with patch.dict(LIB, atomic=fail), self.assertRaises(OSError):
            LIB["wslconf"](name)

    def test_review_buyer_edits_replace_abandoned_or_completed_state(self):
        cases = (
            (b"[user]\ndefault=alice\n", b"[user]\ndefault=carol\n"),
            (None, b"[boot]\nsystemd=true\n[user]\ndefault=carol\n"),
            (None, b"[user]\ndefault=carol\n"),
        )
        for initial, buyer_file in cases:
            for first in ("buyer", "failed", "completed"):
                for old_name, new_name in (("board", "board"), ("bob", "board"), ("board", "board2")):
                    for token in ("T", "NEW"):
                        with self.subTest(initial=initial, first=first, old=old_name, new=new_name, token=token):
                            self.reset(initial)
                            if first == "buyer":
                                self.buyer(old_name)
                                LIB["wslconf"](old_name)
                                self.assertEqual(LIB["uninstall_user"](old_name), ("skip", "USER_NOT_OURS"))
                            else:
                                self.own(old_name)
                                if first == "failed":
                                    self.fail_config(old_name)
                                else:
                                    LIB["wslconf"](old_name)
                            self.files[LIB["WSLCONF"]] = buyer_file
                            self.own(new_name, token)
                            LIB["wslconf"](new_name)
                            LIB["uninstall_user"](new_name)
                            LIB["uninstall_user"](old_name)
                            self.assertEqual(self.files.get(LIB["WSLCONF"]), buyer_file)
                            self.assertNotIn(LIB["UNDO"], self.files)

    def test_switch_failure_retry_and_uninstall_in_both_orders(self):
        original = b"[user]\ndefault=buyer\n"
        for token in ("T", "U"):
            for boundary in ("success", "before", "after"):
                for retry in (False, True):
                    for order in (("board", "board2"), ("board2", "board")):
                        with self.subTest(token=token, boundary=boundary, retry=retry, order=order):
                            self.reset(original)
                            self.own("board")
                            self.own("board2", token)
                            LIB["wslconf"]("board")
                            undo = self.files[LIB["UNDO"]]
                            if boundary == "success":
                                LIB["wslconf"]("board2")
                            else:
                                self.fail_config("board2", after=boundary == "after")
                            self.assertEqual(self.files[LIB["UNDO"]], undo)
                            if retry:
                                LIB["wslconf"]("board2")
                            for name in order:
                                LIB["uninstall_user"](name)
                            self.assertEqual(self.files.get(LIB["WSLCONF"]), original)
                            self.assertNotIn(LIB["UNDO"], self.files)

    def test_first_write_failure_boundaries_then_retry(self):
        for initial in (None, b"", b"[user]\ndefault=alice\n"):
            for after in (False, True):
                with self.subTest(initial=initial, after=after):
                    self.reset(initial)
                    self.own("board")
                    self.fail_config("board", after=after)
                    undo = self.files[LIB["UNDO"]]
                    LIB["wslconf"]("board")
                    self.assertEqual(self.files[LIB["UNDO"]], undo)
                    LIB["uninstall_user"]("board")
                    self.assertEqual(self.files.get(LIB["WSLCONF"]), initial)

    def test_buyer_selection_clears_undo_and_uninstall_never_changes_other_default(self):
        for via_command in (False, True):
            for selected in ("bob", None):
                self.reset(b"[user]\ndefault=alice\n")
                self.own("board")
                self.own("board2", "U")
                self.buyer()
                LIB["wslconf"]("board")
                LIB["wslconf"]("board2")
                if via_command and selected:
                    LIB["wslconf"](selected)
                    self.assertNotIn(LIB["UNDO"], self.files)
                else:
                    self.files[LIB["WSLCONF"]] = b"[user]\n" + (b"default=bob\n" if selected else b"")
                before = self.files[LIB["WSLCONF"]]
                for name in ("board2", "board"):
                    LIB["uninstall_user"](name)
                    self.assertEqual(self.files[LIB["WSLCONF"]], before)
                self.assertNotIn(LIB["UNDO"], self.files)

    def test_missing_undo_is_not_created_while_owned_default_is_current(self):
        self.reset(b"[user]\ndefault=board\n# buyer\n")
        self.own("board")
        self.own("board2", "U")
        for name in ("board", "board2"):
            LIB["wslconf"](name)
            self.assertNotIn(LIB["UNDO"], self.files)
        LIB["uninstall_user"]("board")
        self.assertEqual(self.files[LIB["WSLCONF"]], b"[user]\ndefault=board2\n# buyer\n")
        LIB["uninstall_user"]("board2")
        self.assertEqual(self.files[LIB["WSLCONF"]], b"[user]\n# buyer\n")

    def test_pending_target_refused_before_any_write(self):
        for gecos in ("campaign-board-T", "buyer"):
            self.reset(b"[user]\ndefault=alice\n")
            self.accounts["board"] = SimpleNamespace(pw_uid=1001, pw_gecos=gecos)
            self.files[LIB["MARKER"]] = b"board:pending:T\n"
            before = dict(self.files)
            with self.assertRaisesRegex(LIB["Refused"], "USER_FAILED"):
                LIB["wslconf"]("board")
            self.assertEqual(self.files, before)

    def test_pending_or_mismatched_current_account_is_buyer_state(self):
        for record, entry in ((b"bob:pending:T\n", SimpleNamespace(pw_uid=1003, pw_gecos="campaign-board-T")),
                              (b"bob:1003:T\n", SimpleNamespace(pw_uid=1004, pw_gecos="campaign-board-T")),
                              (b"bob:1003:T\n", SimpleNamespace(pw_uid=1003, pw_gecos="buyer"))):
            original = b"[user]\ndefault=bob\n"
            self.reset(original)
            self.files[LIB["MARKER"]] = record
            self.accounts["bob"] = entry
            self.own("board")
            LIB["wslconf"]("board")
            LIB["uninstall_user"]("board")
            self.assertEqual(self.files[LIB["WSLCONF"]], original)

    def test_buyer_selection_discards_stale_undo_even_if_config_write_fails(self):
        self.reset(b"[user]\ndefault=carol\n")
        self.buyer()
        self.files[LIB["UNDO"]] = b"stale record"
        self.fail_config("bob")
        self.assertNotIn(LIB["UNDO"], self.files)
        self.assertEqual(self.files[LIB["WSLCONF"]], b"[user]\ndefault=carol\n")

    def test_failed_userdel_then_buyer_edit_does_not_reapply_undo(self):
        # Seed 719 shape: deleting a later restored default exposes an older
        # owned default. The completed restore must already have retired undo.
        original = b"[user]\ndefault=alice\n"
        self.reset(original)
        self.own("board2")
        LIB["wslconf"]("board2")
        self.files[LIB["WSLCONF"]] += b"Default = board2\n"
        with patch.dict(LIB, run=lambda *a, **kw: SimpleNamespace(returncode=1)):
            with self.assertRaisesRegex(LIB["Refused"], "USER_FAILED"):
                LIB["uninstall_user"]("board2")
        self.assertEqual(self.files[LIB["WSLCONF"]], b"[user]\ndefault=board2\nDefault = alice\n")
        self.assertNotIn(LIB["UNDO"], self.files)
        self.files[LIB["WSLCONF"]] = b"[user]\ndefault=board2\n# buyer edit\n"
        LIB["uninstall_user"]("board2")
        self.assertEqual(self.files[LIB["WSLCONF"]], b"[user]\n# buyer edit\n")

    def test_model_fuzz_detects_undo_lifecycle_mutations(self):
        mutations = {
            "M2": ("uninstall_user", "validate_ca",
                   '    if not owned_default(config_default(updated), marker):\n        remove(UNDO)',
                   '    remove(UNDO)'),
            "M5": ("write_wslconf", "wslconf", 'remove(UNDO)', 'pass'),
        }
        for label, (start, end, old, new) in mutations.items():
            with self.subTest(mutation=label):
                source = PYTHON.split("def " + start + "(", 1)[1].split("def " + end + "(", 1)[0]
                self.assertIn(old, source)
                mutant = "def " + start + "(" + source.replace(old, new)
                with patch.dict(LIB):
                    exec(compile(mutant, str(SCRIPT) + ":" + label, "exec"), LIB)
                    case = WslconfStateTests("test_model_fuzz_buyer_bytes_and_atomic_failures")
                    result = unittest.TestResult()
                    result.failfast = True
                    case.run(result)
                self.assertFalse(result.errors, result.errors)
                self.assertTrue(result.failures, label + " escaped the fuzz oracle")


    def test_model_fuzz_buyer_bytes_and_atomic_failures(self):
        # The oracle is a document model, never the production parser/editor or
        # serialized undo. B is the buyer document at the last takeover. Buyer
        # changes outside the value are retained in the live document fields.
        rng = random.Random(0xB04D05)
        config = LIB["WSLCONF"]
        coverage = set()

        def render(doc):
            nl = doc["nl"]
            data = doc["prefix"]
            if doc["header"]:
                data += b"[user]" + nl
                if doc["value"] is not None:
                    value = doc["value"].encode()
                    data += (b"default=" + value if doc["plain"] else b" default = " + value + b" ; keep") + nl
                data += doc["body"]
            data += doc["tail"]
            return data if doc["present"] or data else None

        def selected(doc, name):
            result = dict(doc, present=True, header=True, value=name)
            # The unchanged editor inserts a plain line when none existed.
            # Keep line formatting as an explicit part of the model.
            result["plain"] = doc["value"] is None or doc["plain"]
            if not doc["header"]:
                result["prefix"] += result["tail"]
                result["tail"] = b""
                if not render(doc):
                    result["nl"] = b"\n"
            return result

        for episode in range(100):
            nl = rng.choice((b"\n", b"\r\n"))
            kind = episode % 5
            doc = dict(present=kind != 0, prefix=b"[boot]" + nl + b"systemd=true" + nl if kind == 2 else b"",
                       header=kind >= 3, value="alice" if kind == 4 else None,
                       body=b"", tail=b"", nl=nl, plain=False)
            self.reset(render(doc))
            self.own("board")
            self.own("board2", "U")
            self.buyer()
            B = None
            # Deterministic lifecycle prefixes exercise M2 and M5 even when a
            # random trace would not select an owned account by hand.
            prefix = (("wslconf", "board"), ("wslconf", "board2"),
                      ("uninstall", "board"), ("uninstall", "board2")) if episode == 0 else (
                      ("wslconf", "board"), ("wslconf", "bob"),
                      ("set", "board2"), ("uninstall", "board2")) if episode == 1 else ()
            for step in range(40 + len(prefix)):
                with self.subTest(episode=episode, step=step):
                    forced = step < len(prefix)
                    action = prefix[step][0] if forced else rng.choice(("set", "remove", "comment", "key", "tail", "crlf", "wslconf", "wslconf", "uninstall", "uninstall"))
                    coverage.add(action)
                    if action in ("set", "remove", "comment", "key", "tail", "crlf"):
                        if action == "set":
                            doc = selected(doc, prefix[step][1] if forced else rng.choice(("alice", "carol")))
                        elif action == "remove":
                            doc["value"] = None
                        elif action == "comment":
                            doc["prefix"] = b"# buyer " + str(step).encode() + doc["nl"] + doc["prefix"]
                        elif action == "key":
                            doc["header"] = True
                            doc["body"] += b"# buyer key" + doc["nl"] + b"extra=value" + doc["nl"]
                        elif action == "tail":
                            doc["tail"] += b"[network]" + doc["nl"] + b"# buyer tail" + doc["nl"]
                        else:
                            for field in ("prefix", "body", "tail"):
                                doc[field] = doc[field].replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
                            doc["nl"] = b"\r\n"
                        doc["present"] = True
                        self.files[config] = render(doc)
                        continue

                    # Recreate fully removed accounts with fresh ownership.
                    for name in ("board", "board2"):
                        if name not in self.accounts and not LIB["user_record"](self.files.get(LIB["MARKER"], b""), name):
                            self.own(name, "T" + str(episode) + str(step))
                    owned = {n for n in ("board", "board2") if n in self.accounts}
                    name = prefix[step][1] if forced else rng.choice(("board", "board2", "bob") if action == "wslconf" else ("board", "board2"))
                    if action == "wslconf" and name not in self.accounts:
                        continue  # An interrupted uninstall must finish first.
                    before = dict(doc)
                    current_is_ours = doc["value"] in owned
                    candidate_B = B
                    if action == "wslconf":
                        expected = selected(doc, name)
                        if not current_is_ours and name in owned:
                            candidate_B = dict(doc)
                    else:
                        expected = dict(doc)
                        if doc["value"] == name:
                            expected["value"] = B["value"] if B is not None else None
                            if B is not None and not B["header"] and not doc["body"]:
                                expected["header"] = False
                            if B is not None and not B["present"]:
                                expected["present"] = False

                    self.writes.clear()
                    self.fail_at = None if forced else rng.choice((None, 1, 2, 3, 4))
                    self.fail_after = rng.choice((False, True))
                    committed = []
                    atomic = LIB["atomic"]
                    remove = LIB["remove"]
                    def observe_write(path, data, *args, **kwargs):
                        if path == config:
                            self.assertEqual(data, render(expected))
                        try:
                            atomic(path, data, *args, **kwargs)
                        finally:
                            # The fake writer commits iff it did not fail before
                            # this call. Track durability, including after errors.
                            if len(self.writes) != self.fail_at or self.fail_after:
                                committed.append(path)
                    def observe_remove(path):
                        if path == config:
                            self.assertIsNone(render(expected))
                            self.assertIsNotNone(B)
                            self.assertFalse(B["present"])
                            self.assertFalse(render(dict(expected, present=True)))
                            committed.append(path)
                        return remove(path)
                    failed = False
                    with patch.dict(LIB, atomic=observe_write, remove=observe_remove):
                        try:
                            LIB["wslconf" if action == "wslconf" else "uninstall_user"](name)
                        except OSError:
                            failed = True
                            coverage.add((action, self.fail_at, self.fail_after))
                            coverage.add((self.writes[-1], self.fail_after))
                    self.fail_at = None
                    if config in committed:
                        doc = expected
                        if action == "wslconf" and name in owned and not current_is_ours:
                            B = candidate_B
                        if doc["value"] not in owned:
                            B = None
                    elif not failed:
                        self.assertEqual(render(expected), render(doc))
                    # A completed action also retires abandoned state when a
                    # buyer edit already made a non-owned account current.
                    if not failed and doc["value"] not in owned:
                        B = None
                    self.assertEqual(self.files.get(config), render(doc))
                    if action == "uninstall" and before["value"] != name:
                        self.assertEqual(render(doc), render(before))
            # End every episode by uninstalling all owned accounts without faults.
            for name in ("board", "board2"):
                expected = dict(doc)
                if doc["value"] == name:
                    expected["value"] = B["value"] if B else None
                    if B and not B["header"] and not doc["body"]:
                        expected["header"] = False
                    if B and not B["present"]:
                        expected["present"] = False
                LIB["uninstall_user"](name)
                self.assertEqual(self.files.get(config), render(expected))
                doc = expected
                if doc["value"] not in self.accounts or doc["value"] == "bob":
                    B = None
        for action in ("wslconf", "uninstall"):
            for boundary in (1, 2):
                for after in (False, True):
                    self.assertIn((action, boundary, after), coverage)
        for path in (config, LIB["UNDO"], LIB["BACKUP"], LIB["MARKER"],
                     "/var/lib/campaign-board/uninstall-board",
                     "/var/lib/campaign-board/uninstall-board2"):
            for after in (False, True):
                self.assertIn((path, after), coverage)


class LoginDefsTests(unittest.TestCase):
    def check(self, data, expected=None, mode=stat.S_IFREG, size=None):
        stream = mock_open(read_data=data)
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
        with patch("os.open", return_value=42) as opened, patch("os.fstat", return_value=SimpleNamespace(st_mode=mode, st_size=len(data) if size is None else size)), patch("os.fdopen", stream):
            if expected is None:
                with self.assertRaisesRegex(LIB["Refused"], "USER_CONFLICT"):
                    LIB["mail_directory"]("/fixture")
            else:
                self.assertEqual(LIB["mail_directory"]("/fixture"), expected)
            opened.assert_called_once_with("/fixture/etc/login.defs", flags)
            if mode == stat.S_IFREG and (size is None or size <= 1048576):
                stream().read.assert_called_once_with(1048577)

    def test_shadow_values_and_missing_file(self):
        for data, expected in ((b'  # MAIL_DIR /ignored\nMAIL_DIR "/srv/mail"  \n', "/srv/mail"),
                               (b"MAIL_DIR /srv/mail#boxes\n", "/srv/mail#boxes"),
                               (b"MAIL_DIR /srv/mail boxes \t\n", "/srv/mail boxes"),
                               (b'MAIL_DIR "/srv/mail boxes"\nMAIL_FILE .mail\n', "/srv/mail boxes"),
                               (b"MAIL_FILE .mail\n", "/var/mail")):
            with self.subTest(data=data):
                self.check(data, expected)
        with patch("os.open", side_effect=FileNotFoundError):
            self.assertEqual(LIB["mail_directory"]("/fixture"), "/var/mail")

    def test_long_lines_and_nul_bytes_refuse(self):
        # shadow splits a line of 1023 or more bytes into fgets chunks and
        # stops a record at NUL; either could make it use another directory.
        for data in (b"#" * 1023 + b"MAIL_DIR /srv/buyer\n",
                     b"#" * 1022 + b"\nMAIL_DIR /srv/x" + b" " * 1020 + b"\n",
                     b"MAIL_DIR /srv/a\0/srv/b\n",
                     b"# \0\nMAIL_DIR /srv/a\n"):
            with self.subTest(data=data[:40]):
                self.check(data)
        self.check(b"#" * 1021 + b"\nMAIL_DIR /srv/mail\n", "/srv/mail")
        # Pin the exact fgets boundary: 1022 bytes plus LF is one record.
        self.check(b"MAIL_DIR /srv/" + b"a" * 1008 + b"\n", "/srv/" + "a" * 1008)
        self.check(b"MAIL_DIR /srv/" + b"a" * 1008, "/srv/" + "a" * 1008)
        self.check(b"MAIL_DIR /srv/" + b"a" * 1009 + b"\n")
        self.check(b"MAIL_DIR /srv/" + b"a" * 1008 + b"\r\n")

    def test_shadow_quote_termination_whitespace_and_last_match(self):
        for data, expected in (
            (b'MAIL_DIR "/srv/mail" # custom spool\n', "/srv/mail"),
            (b"MAIL_DIR /srv/mail\n", "/srv/mail"),
            (b'MAIL_DIR \t"" /srv/mail"\t # comment\r\n', "/srv/mail"),
            (b"MAIL_DIR /srv/mail\v\f\r\n", "/srv/mail"),
            (b'MAIL_DIR /ignored\nMAIL_DIR "/srv/mail" # last\n', "/srv/mail"),
            (b'MAIL_DIR "/ignored"\nMAIL_DIR /srv/mail\n', "/srv/mail"),
            (b"MAIL_DIR /srv/mail\nMAIL_DIR\n", "/srv/mail"),
            (b"\vMAIL_DIR /ignored\nMAIL_DIR\v/ignored\n", "/var/mail"),
        ):
            with self.subTest(data=data):
                self.check(data, expected)

    def test_ambiguous_quote_suffix_and_embedded_carriage_return_refused(self):
        for data in (b'MAIL_DIR "/srv/mail"x\n',
                     b'MAIL_DIR "/srv/mail" ; comment\n',
                     b"MAIL_DIR /srv/mail\rjunk\n",
                     b"MAIL_DIR /srv/mail\vMAIL_FILE .mail\n",
                     b'MAIL_DIR "/srv/mail\rjunk"\n'):
            with self.subTest(data=data):
                self.check(data)

    def test_nonabsolute_fifo_and_oversized_refused(self):
        self.check(b"MAIL_DIR relative\n")
        self.check(b"", mode=stat.S_IFIFO)
        self.check(b"", size=1048577)
        self.check(b"#" * 1048577, size=0)  # Growth after fstat is capped too.

    def test_mail_dir_and_var_mail_checked_even_with_mail_file(self):
        def missing(name):
            raise KeyError(name)
        for leftover in ("/srv/mailboxes/board", "/var/mail/board", "/home/board"):
            def lstat(path):
                if path == leftover:
                    return object()
                raise FileNotFoundError(path)
            with self.subTest(leftover=leftover), patch.dict(sys.modules, grp=SimpleNamespace(getgrnam=missing)), patch.dict(LIB, account=lambda n: None, read=lambda p: None, parent=lambda p: self.fail("read only"), run=lambda *a, **kw: self.fail("no useradd"), atomic=lambda *a, **kw: self.fail("no pending marker"), override=lambda name, default: default), patch("os.open", return_value=42), patch("os.fstat", return_value=SimpleNamespace(st_mode=stat.S_IFREG, st_size=64)), patch("os.fdopen", mock_open(read_data=b'MAIL_DIR "/srv/mailboxes" # custom spool\nMAIL_FILE .mail\n')), patch("os.lstat", side_effect=lstat):
                with self.assertRaisesRegex(LIB["Refused"], "USER_CONFLICT"):
                    LIB["user"]("board")

    @unittest.skipUnless(os.name == "posix", "POSIX FIFO")
    def test_real_fifo_does_not_hang(self):
        with tempfile.TemporaryDirectory() as root:
            etc = Path(root) / "etc"
            etc.mkdir()
            os.mkfifo(etc / "login.defs")
            program = PYTHON.split("# ROOT_MAIN\n")[0] + '\ntry:\n    mail_directory(sys.argv[1])\nexcept Refused as error:\n    print(error)\n'
            result = subprocess.run([sys.executable, "-I", "-S", "-c", program, root], capture_output=True, timeout=3)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, b"USER_CONFLICT\n")


@unittest.skipIf(sys.platform == "win32", "POSIX command fixtures")
class CommandTests(unittest.TestCase):
    def invocation(self, *args):
        # Execute the exact isolated Python block without the shell root gate.
        # Every writable path and privileged command is redirected to a fixture.
        return [sys.executable, "-I", "-S", "-c", PYTHON, *args]

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.calls = self.root / "calls"
        self.env = dict(os.environ, CAMPAIGN_BOARD_TEST="1", CAMPAIGN_BOARD_ROOT=str(self.root), CAMPAIGN_BOARD_SYSTEMD="1", CAMPAIGN_BOARD_LOCK_WAIT="10", CAMPAIGN_BOARD_LOCK_POLL="0.05")
        self.env["CAMPAIGN_BOARD_OPENSSL"] = shutil.which("openssl")
        # Ubuntu has root:syslog 0775 /var/log; packages must never need it.
        (self.root / "var/log").mkdir(parents=True)
        (self.root / "var/log").chmod(0o775)
        for command, body in {
            "apt-get": "echo apt-noise; exit 0",
            "dpkg": "echo dpkg-noise; exit 0",
            "dpkg-query": "exit 1",
            "systemctl": "exit 0",
        }.items():
            self.fake(command, body)

    def fake(self, command, body):
        target = self.root / command
        target.write_text('#!/bin/bash\nprintf "%s\\n" "' + command + ' $*" >> "' + str(self.calls) + '"\n' + body + '\n')
        target.chmod(0o700)
        self.env["CAMPAIGN_BOARD_" + command.upper().replace("-", "_")] = str(target)

    def run_action(self, *args, data=b"", code=None, timeout=60):
        result = subprocess.run(self.invocation(*args), input=data, env=self.env, capture_output=True, timeout=timeout)
        self.assertEqual(result.stderr, b"")
        self.assertIn(result.returncode, (0, 20))
        if code:
            self.assertIn(("code=" + code + "\n").encode(), result.stdout)
            self.assertEqual(result.returncode, 20 if code in ("APT_BUSY", "APT_FAILED", "USER_CONFLICT", "ROOT_USAGE", "ROOT_BUSY", "ROOT_FAILED", "CA_FAILED", "CA_INVALID") else 0)
        self.assertTrue(all(line.startswith(b"@@board ") for line in result.stdout.splitlines()))
        return result


    def test_apt_lists_lock_retry_and_deadline(self):
        flag = self.root / "apt-first"
        message = 'echo "E: Could not get lock /var/lib/apt/lists/lock. It is held by process 1 (apt-get)" >&2; exit 100'
        self.fake("apt-get", 'if [ ! -e "' + str(flag) + '" ]; then touch "' + str(flag) + '"; ' + message + '; fi')
        self.run_action("packages", code="PACKAGES_INSTALLED")
        self.assertEqual(sum(line.endswith(" update") for line in self.calls.read_text().splitlines()), 2)
        self.assertIn("Could not get lock", (self.root / "var/lib/campaign-board/provision.log").read_text())
        self.calls.unlink()
        self.fake("apt-get", message)
        self.env["CAMPAIGN_BOARD_LOCK_WAIT"] = "0.3"
        self.run_action("packages", code="APT_BUSY")
        self.assertTrue(self.calls.read_text().endswith("systemctl start unattended-upgrades\n"))

    def test_python_and_children_start_from_root(self):
        self.fake("dpkg", '[ "$PWD" = / ] || exit 1')
        result = subprocess.run(self.invocation("packages"), cwd=self.root, env=self.env, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stdout)

    def test_action_lock_timeout_and_safe_file(self):
        import fcntl
        lock = self.root / "var/lib/campaign-board/lock"
        lock.parent.mkdir(parents=True)
        self.env["CAMPAIGN_BOARD_ACTION_LOCK_WAIT"] = "0.1"
        with lock.open("w") as stream:
            fcntl.flock(stream, fcntl.LOCK_EX)
            self.run_action("user", "board", code="ROOT_BUSY")
            self.assertFalse(self.calls.exists())
        self.assertEqual(lock.stat().st_mode & 0o777, 0o600)
        lock.unlink()
        outside = self.root / "outside"
        outside.write_bytes(b"buyer")
        lock.symlink_to(outside)
        self.run_action("user", "board", code="ROOT_FAILED")
        self.assertEqual(outside.read_bytes(), b"buyer")

    def test_ca_update_without_symlink_never_records_success(self):
        cert = self.root / "input.crt"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(self.root / "key"), "-out", str(cert), "-days", "1", "-subj", "/CN=Link", "-addext", "basicConstraints=critical,CA:TRUE"], check=True, capture_output=True)
        self.fake("update-ca-certificates", "exit 0")
        self.run_action("ca", data=b" \n" + cert.read_bytes() + b"\t", code="CA_FAILED")
        self.assertFalse((self.root / "var/lib/campaign-board/ca-success").exists())
        self.assertEqual((self.root / "usr/local/share/ca-certificates/campaign-board-filter.crt").read_bytes(), cert.read_bytes())

    def test_packages_restore_success_and_failure(self):
        for failure in (False, True):
            self.calls.unlink(missing_ok=True)
            self.fake("apt-get", "echo apt-noise; exit " + ("1" if failure else "0"))
            self.run_action("packages", code="APT_FAILED" if failure else "PACKAGES_INSTALLED")
            calls = self.calls.read_text()
            self.assertIn("systemctl stop unattended-upgrades", calls)
            self.assertTrue(calls.endswith("systemctl start unattended-upgrades\n"))
            self.assertIn("dpkg --configure -a", calls)
            self.assertIn("apt-get -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confold -y update", calls)
            if not failure:
                self.assertIn("--no-install-recommends install " + " ".join(LIB["PACKAGES"]), calls)
            log = self.root / "var/lib/campaign-board/provision.log"
            self.assertEqual(log.stat().st_mode & 0o777, 0o600)
            self.assertEqual(log.parent.stat().st_mode & 0o777, 0o700)
            self.assertIn("apt-noise", log.read_text())
            self.assertEqual(list((self.root / "var/log").iterdir()), [])

    def test_present_inactive_and_no_systemd(self):
        self.fake("dpkg-query", 'printf "install ok installed"')
        self.run_action("packages", code="PACKAGES_PRESENT")
        self.assertNotIn("apt-get", self.calls.read_text())
        self.fake("dpkg-query", "exit 1")
        self.fake("systemctl", 'if [ "$1" = is-active ]; then exit 3; fi')
        self.calls.unlink()
        self.run_action("packages", code="PACKAGES_INSTALLED")
        self.assertNotIn("systemctl stop", self.calls.read_text())
        self.assertNotIn("systemctl start", self.calls.read_text())
        self.fake("systemctl", 'if [ "$1" = is-active ]; then exit 4; fi; exit 5')
        self.run_action("packages", code="PACKAGES_INSTALLED")
        self.env["CAMPAIGN_BOARD_SYSTEMD"] = "0"
        self.calls.unlink()
        self.run_action("packages", code="PACKAGES_INSTALLED")
        self.assertNotIn("systemctl", self.calls.read_text())

    def test_lock_timeout_and_retry(self):
        self.env["CAMPAIGN_BOARD_LOCK_WAIT"] = "0.3"
        import fcntl
        lock = self.root / "var/lib/dpkg/lock-frontend"
        lock.parent.mkdir(parents=True)
        with lock.open("w") as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            self.run_action("packages", code="APT_BUSY")
            self.assertNotIn("apt-get", self.calls.read_text())
            self.assertTrue(self.calls.read_text().endswith("systemctl start unattended-upgrades\n"))
            # The timeout was checked above; allow native filesystem latency
            # while checking recovery after the held lock is released.
            self.env["CAMPAIGN_BOARD_LOCK_WAIT"] = "3"
            child = subprocess.Popen(self.invocation("packages"), env=self.env, stdout=subprocess.PIPE)
            time.sleep(0.15)
            fcntl.flock(held, fcntl.LOCK_UN)
            output, _ = child.communicate(timeout=10)
            self.assertEqual(child.returncode, 0, output)

    def test_posix_lock_timeout_and_retry(self):
        self.env["CAMPAIGN_BOARD_LOCK_WAIT"] = "0.3"
        import fcntl
        lock = self.root / "var/lib/dpkg/lock-frontend"
        lock.parent.mkdir(parents=True)
        with lock.open("w") as held:
            fcntl.lockf(held, fcntl.LOCK_EX)
            self.run_action("packages", code="APT_BUSY")
            # Keep the timeout assertion short, but give recovery room on macOS.
            self.env["CAMPAIGN_BOARD_LOCK_WAIT"] = "3"
            child = subprocess.Popen(self.invocation("packages"), env=self.env, stdout=subprocess.PIPE)
            time.sleep(0.15)
            fcntl.lockf(held, fcntl.LOCK_UN)
            output, _ = child.communicate(timeout=10)
            self.assertEqual(child.returncode, 0, output)

    def test_dpkg_lock_diagnostic_retry(self):
        flag = self.root / "first-dpkg"
        self.fake("dpkg", 'if [ ! -e "' + str(flag) + '" ]; then touch "' + str(flag) + '"; echo "dpkg: frontend lock was locked by another process" >&2; exit 2; fi')
        self.run_action("packages", code="PACKAGES_INSTALLED")
        self.assertEqual(self.calls.read_text().count("dpkg --configure -a"), 2)

    def test_stop_timeout_is_apt_busy(self):
        self.env["CAMPAIGN_BOARD_STOP_TIMEOUT"] = "0.1"
        self.fake("systemctl", 'if [ "$1" = stop ]; then exec sleep 30; fi')
        started = time.monotonic()
        self.run_action("packages", code="APT_BUSY")
        self.assertLess(time.monotonic() - started, 20)
        self.assertNotIn("dpkg --configure", self.calls.read_text())
        self.assertTrue(self.calls.read_text().endswith("systemctl start unattended-upgrades\n"))

    def test_inactive_service_restored_on_success_failure_and_interrupt(self):
        state = self.root / "service-active"
        self.fake("systemctl", 'case "$1" in is-active) [ -e "' + str(state) + '" ] || exit 3;; stop) rm -f "' + str(state) + '";; esac')
        for outcome in ("success", "failure", "interrupt"):
            with self.subTest(outcome=outcome):
                self.calls.unlink(missing_ok=True)
                self.fake("dpkg", 'touch "' + str(state) + '"; sleep 0.3; echo finished >> "' + str(self.calls) + '"')
                self.fake("apt-get", "exit " + ("1" if outcome == "failure" else "0"))
                if outcome != "interrupt":
                    self.run_action("packages", code="APT_FAILED" if outcome == "failure" else "PACKAGES_INSTALLED")
                else:
                    child = subprocess.Popen(self.invocation("packages"), env=self.env, stdout=subprocess.PIPE)
                    try:
                        deadline = time.monotonic() + 20
                        while not state.exists():
                            self.assertLess(time.monotonic(), deadline)
                            time.sleep(0.01)
                        child.send_signal(signal.SIGTERM)
                        output, _ = child.communicate(timeout=10)
                        self.assertIn(b"code=ROOT_INTERRUPTED", output)
                    finally:
                        if child.poll() is None:
                            child.kill()
                            child.wait()
                self.assertFalse(state.exists())
                calls = self.calls.read_text()
                self.assertTrue(calls.endswith("systemctl stop unattended-upgrades\n"))
                self.assertLess(calls.index("finished\n"), calls.rindex("systemctl stop"))

    def test_ca_interrupted_update_then_retry(self):
        cert = self.root / "input.crt"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(self.root / "key"), "-out", str(cert), "-days", "1", "-subj", "/CN=Retry", "-addext", "basicConstraints=critical,CA:TRUE"], check=True, capture_output=True)
        self.fake("update-ca-certificates", 'sleep 0.5; mkdir -p "' + str(self.root / "etc/ssl/certs") + '"; ln -sf "' + str(self.root / "usr/local/share/ca-certificates/campaign-board-filter.crt") + '" "' + str(self.root / "etc/ssl/certs/campaign-board-filter.pem") + '"')
        with cert.open("rb") as source:
            child = subprocess.Popen(self.invocation("ca"), stdin=source, env=self.env, stdout=subprocess.PIPE)
            try:
                deadline = time.monotonic() + 20
                while not self.calls.exists():
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.01)
                child.send_signal(signal.SIGTERM)
                output, _ = child.communicate(timeout=10)
                self.assertIn(b"code=ROOT_INTERRUPTED", output)
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait()
        self.assertTrue((self.root / "usr/local/share/ca-certificates/campaign-board-filter.crt").exists())
        self.run_action("ca", data=cert.read_bytes(), code="CA_IMPORTED")
        self.assertEqual(self.calls.read_text().count("update-ca-certificates"), 2)
        self.run_action("ca", data=cert.read_bytes(), code="CA_PRESENT")
        self.assertEqual(self.calls.read_text().count("update-ca-certificates"), 2)
        # Whitespace variants have the same canonical certificate and hash.
        self.run_action("ca", data=b" \n" + cert.read_bytes().replace(b"\n", b"\r\n") + b"\t", code="CA_PRESENT")
        self.assertEqual(self.calls.read_text().count("update-ca-certificates"), 2)

    def test_signal_restores_service(self):
        self.fake("dpkg", 'sleep 0.5; echo finished >> "' + str(self.calls) + '"')
        child = subprocess.Popen(self.invocation("packages"), env=self.env, stdout=subprocess.PIPE, start_new_session=True)
        try:
            deadline = time.monotonic() + 20
            while not self.calls.exists() or "dpkg --configure" not in self.calls.read_text():
                self.assertLess(time.monotonic(), deadline)
                time.sleep(0.02)
            os.killpg(child.pid, signal.SIGINT)
            output, _ = child.communicate(timeout=10)
            self.assertEqual(child.returncode, 20, output)
            self.assertIn(b"code=ROOT_INTERRUPTED", output)
            self.assertIn("finished\n", self.calls.read_text())
            self.assertNotIn("apt-get", self.calls.read_text())
            self.assertTrue(self.calls.read_text().endswith("systemctl start unattended-upgrades\n"))
        finally:
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()

@unittest.skipUnless(os.environ.get("CAMPAIGN_BOARD_DOCKER_TESTS") == "1", "requires disposable Ubuntu root container")
class LinuxTests(CommandTests):
    def invocation(self, *args):
        # Production uses env -i /usr/bin/bash -p. Pass only explicit test hooks.
        hooks = [key + "=" + value for key, value in self.env.items() if key.startswith("CAMPAIGN_BOARD_")]
        return ["/usr/bin/env", "-i", *hooks, "/usr/bin/bash", "-p", str(SCRIPT), *args]

    def setUp(self):
        self.assertEqual(sys.platform, "linux")
        self.assertEqual(os.getuid(), 0)
        super().setUp()

    def test_owner_shell_dispatch_is_read_only(self):
        import pwd
        name = "cbowner_" + str(os.getpid())
        subprocess.run(["useradd", "-M", "-c", "campaign-board-T", name], check=True)
        self.addCleanup(lambda: subprocess.run(["userdel", name], capture_output=True))
        uid = pwd.getpwnam(name).pw_uid
        state = self.root / "var/lib/campaign-board"
        for kind in ("absent", "ours", "foreign", "missing-lock"):
            with self.subTest(kind=kind):
                if state.exists(): shutil.rmtree(state)
                if kind != "absent":
                    state.mkdir(parents=True, mode=0o700)
                    (state / "created-users").write_text(f"{name}:{uid}:{'T' if kind != 'foreign' else 'X'}\n")
                    (state / "created-users").chmod(0o600)
                    if kind != "missing-lock": (state / "lock").touch(mode=0o600)
                before = filesystem_snapshot(self.root)
                value = subprocess.run(self.invocation("owner", name), input=b"", env=self.env, capture_output=True, timeout=10)
                self.assertEqual(value.stderr, b"")
                self.assertEqual(value.returncode, 0 if kind == "ours" else 10, value.stdout)
                self.assertIn(b"status=ok code=USER_OURS" if kind == "ours" else b"status=need-user code=USER_NOT_OURS", value.stdout)
                self.assertEqual(filesystem_snapshot(self.root), before)

    def test_leftover_home_and_mail_are_preserved(self):
        import pwd
        self.env.pop("CAMPAIGN_BOARD_ROOT")
        self.fake("useradd", '/usr/sbin/useradd "$@"')
        for kind in ("home", "mail"):
            with self.subTest(kind=kind):
                name = "cbr3_" + str(os.getpid()) + kind
                with self.assertRaises(KeyError):
                    pwd.getpwnam(name)
                next_uid = max([999] + [entry.pw_uid for entry in pwd.getpwall() if 1000 <= entry.pw_uid < 60000]) + 1
                if kind == "home":
                    path = Path("/home") / name
                    path.mkdir()
                    self.addCleanup(shutil.rmtree, path)
                    keep = path / "keep"
                    keep.write_bytes(b"buyer files")
                    os.chown(path, next_uid, next_uid)
                else:
                    keep = Path("/var/mail") / name
                    with keep.open("xb") as stream:
                        stream.write(b"buyer mail")
                    self.addCleanup(keep.unlink)
                os.chown(keep, next_uid, next_uid)
                expected = keep.read_bytes()
                # Never let test cleanup delete the buyer fixture via userdel -r.
                self.addCleanup(lambda name=name: subprocess.run(["userdel", name], capture_output=True))
                self.run_action("user", name, code="USER_CONFLICT")
                self.assertEqual(keep.read_bytes(), expected)
                self.assertEqual(keep.stat().st_uid, next_uid)
                self.assertFalse(self.calls.exists())
                with self.assertRaises(KeyError):
                    pwd.getpwnam(name)


    def test_useradd_signal_and_concurrent_user_runs(self):
        import pwd
        for interrupt in (True, False):
            name = "cbr2_" + str(os.getpid()) + ("s" if interrupt else "c")
            self.addCleanup(lambda name=name: subprocess.run(["userdel", "-r", name], capture_output=True))
            ready = self.root / (name + "-ready")
            self.fake("useradd", '/usr/sbin/useradd "$@" || exit $?; touch "' + str(ready) + '"; sleep 0.5')
            first = subprocess.Popen(self.invocation("user", name), env=self.env, stdout=subprocess.PIPE)
            try:
                deadline = time.monotonic() + 10
                while not ready.exists():
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.01)
                if interrupt:
                    first.send_signal(signal.SIGTERM)
                else:
                    # The second call must wait for the first to finish passwd.
                    self.run_action("user", name, code="USER_PRESENT")
                output, _ = first.communicate(timeout=10)
                self.assertEqual(first.returncode, 20 if interrupt else 0, output)
                self.assertIn(b"ROOT_INTERRUPTED" if interrupt else b"USER_CREATED", output)
            finally:
                if first.poll() is None:
                    first.kill()
                    first.wait()
            entry = pwd.getpwnam(name)
            record = (name + ":" + str(entry.pw_uid) + ":" + entry.pw_gecos.removeprefix("campaign-board-") + "\n").encode()
            self.assertIn(record, (self.root / "var/lib/campaign-board/created-users").read_bytes())
            self.assertIn(" L ", subprocess.check_output(["passwd", "-S", name], text=True))
            self.run_action("user", name, code="USER_PRESENT")
            self.run_action("uninstall-user", name, code="USER_REMOVED")

    def test_user_config_and_uninstall(self):
        name = "cbtest_" + str(os.getpid())
        self.addCleanup(lambda: subprocess.run(["userdel", "-r", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        self.run_action("user", name, code="USER_CREATED")
        self.run_action("user", name, code="USER_PRESENT")
        self.assertIn(" L ", subprocess.check_output(["passwd", "-S", name], text=True))
        marker = self.root / "var/lib/campaign-board/created-users"
        import pwd
        self.assertEqual(marker.read_text(), name + ":" + str(pwd.getpwnam(name).pw_uid) + ":" + pwd.getpwnam(name).pw_gecos.removeprefix("campaign-board-") + "\n")
        self.assertEqual(marker.stat().st_mode & 0o777, 0o600)
        etc = self.root / "etc"
        etc.mkdir()
        original = b"[boot]\nsystemd=true\n"
        (etc / "wsl.conf").write_bytes(original)
        self.run_action("wslconf", name, code="WSLCONF_UPDATED")
        self.run_action("wslconf", name, code="WSLCONF_PRESENT")
        self.run_action("uninstall-user", name, code="USER_REMOVED")
        self.assertEqual((etc / "wsl.conf").read_bytes(), original)
        self.run_action("uninstall-user", name, code="USER_NOT_OURS")
        self.assertFalse(self.calls.exists())
        self.assertNotEqual(subprocess.run(["getent", "passwd", name], capture_output=True).returncode, 0)

    def test_real_ca_import_and_removal(self):
        cert = self.root / "input.crt"
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(self.root / "key"), "-out", str(cert), "-days", "1", "-subj", "/CN=Board Integration", "-addext", "basicConstraints=critical,CA:TRUE"], check=True, capture_output=True)
        # The integration container is disposable. Exercise the real trust store.
        self.env.pop("CAMPAIGN_BOARD_ROOT")
        # The real update-ca-certificates rebuild takes 15-40 s on a loaded host.
        self.addCleanup(lambda: self.run_action("uninstall-ca", timeout=300))
        self.run_action("ca", data=cert.read_bytes(), code="CA_IMPORTED", timeout=300)
        self.run_action("ca", data=cert.read_bytes(), code="CA_PRESENT", timeout=300)
        self.run_action("uninstall-ca", code="CA_REMOVED", timeout=300)
        self.assertFalse(Path("/usr/local/share/ca-certificates/campaign-board-filter.crt").exists())
        self.assertFalse(self.calls.exists())



@unittest.skipUnless(os.environ.get("CAMPAIGN_BOARD_DOCKER_REAL_APT") == "1", "requires disposable Ubuntu 24.04 amd64 with network")
class RealAptTests(unittest.TestCase):
    def test_real_packages_twice(self):
        self.assertEqual(sys.platform, "linux")
        self.assertEqual(os.getuid(), 0)
        self.assertIn('VERSION_ID="24.04"', Path("/etc/os-release").read_text())
        self.assertEqual(subprocess.check_output(["dpkg", "--print-architecture"]).strip(), b"amd64")
        for code in (b"PACKAGES_INSTALLED", b"PACKAGES_PRESENT"):
            result = subprocess.run(["/usr/bin/env", "-i", "/usr/bin/bash", "-p", str(SCRIPT), "packages"], capture_output=True, timeout=1800)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn(b"code=" + code, result.stdout)
            self.assertTrue(all(line.startswith(b"@@board ") for line in result.stdout.splitlines()))


if __name__ == "__main__":
    unittest.main()
