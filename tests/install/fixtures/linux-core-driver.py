"""Ubuntu-only integration driver. Network fixtures run with real account paths."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import shlex
import shutil
import subprocess
import runpy
import sys
import tarfile

home = Path(pwd.getpwuid(os.getuid()).pw_dir)
assert os.getuid() != 0
root = home / "board space \u05d1"
state = home / ".campaign-board"
root.mkdir()
for item in ("install", "board.sh", "package-lock.json", "requirements-image-core.lock.txt"):
    source = Path("/source") / item
    if source.is_dir():
        shutil.copytree(source, root / item)
    else:
        shutil.copy2(source, root / item)
lock = json.loads((root / "install/tools.lock.json").read_text())
version = lock["node"]["version"]
uv_version = lock["uv"]["version"]
env = dict(os.environ, HOME="/nonexistent", PATH="/usr/bin:/bin", CAMPAIGN_BOARD_TEST="1")
fixtures = home / "fixtures"
fixtures.mkdir()


def write(file, text, executable=False):
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(text)
    file.chmod(0o700 if executable else 0o600)


def script(file, body):
    write(file, "#!/usr/bin/bash\nset -eu\n" + body + "\n", True)


def run(step, code, status=0, extra=None):
    child_env = {key: value for key, value in dict(env, **(extra or {})).items() if value is not None}
    result = subprocess.run(["/usr/bin/bash", "--norc", str(root / "board.sh"), "run", step], env=child_env, capture_output=True, text=True, timeout=600)
    # Show the log tails, not only their names, so a failure can be diagnosed.
    assert result.returncode == status, (step, result, {p.name: p.read_text(errors="replace")[-4000:] for p in (state / "logs").glob("*")})
    assert result.stderr == "", result
    lines = [line for line in result.stdout.splitlines() if line.startswith("@@board")]
    assert len(lines) == 1 and lines[0].endswith("code=" + code), result
    return result


def archive(top, files, asset, target):
    staging = fixtures / top
    for name, body in files.items():
        script(staging / name, body)
    archive_file = fixtures / (target + ".tgz")
    with tarfile.open(archive_file, "w:gz") as out:
        out.add(staging, arcname=top)
    asset["sha256"] = hashlib.sha256(archive_file.read_bytes()).hexdigest()


if sys.argv[1] == "real":
    run("node", "NODE_OK")
    run("python", "PYTHON_OK")
    run("node", "NODE_PRESENT")
    run("python", "PYTHON_PRESENT")
    run("claude-install", "CLAUDE_INSTALLED")
    run("claude-install", "CLAUDE_PRESENT")
    saved = subprocess.check_output(["/usr/bin/bash", "-c", 'source "$1"; printf "%s" "$CAMPAIGN_COUNCIL_CLAUDE_BIN"', "test", str(state / "env")], text=True)
    assert saved == str(home / ".local/bin/claude")
    binary = Path(saved).resolve()
    assert binary.parent == home / ".local/share/claude/versions" and not binary.is_symlink()
    manifest = subprocess.check_output(["/usr/bin/curl", "-q", "--proto", "=https", "-fsS", "--max-filesize", "65536", "https://downloads.claude.ai/claude-code-releases/" + binary.name + "/manifest.json"])
    entry = json.loads(manifest)["platforms"]["linux-x64"]
    assert binary.stat().st_size == entry["size"]
    # The real binary is about 400 MB: hash it in chunks to keep memory low.
    digest = hashlib.sha256()
    with binary.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            digest.update(chunk)
    assert digest.hexdigest() == entry["checksum"]
    print("Linux core integration passed (real downloads)")
    sys.exit(0)

archive("node-v" + version + "-linux-x64", {"bin/node": "echo v" + version, "bin/npm": "exit 0"}, lock["node"]["assets"]["linux-x64"], "node")
archive("uv-x86_64-unknown-linux-gnu", {"uv": '''
if [ "$1" = --version ]; then echo 'uv ''' + uv_version + ''''; exit; fi
[ "$UV_PYTHON" = /usr/bin/python3.12 ]
[ "$UV_PYTHON_DOWNLOADS" = never ]
[ "$UV_NATIVE_TLS" = 1 ] && [ "$UV_NO_CONFIG" = 1 ]
[ "$SSL_CERT_FILE" = /etc/ssl/certs/ca-certificates.crt ]
printf '%s\\n' "$*" >> ''' + shlex.quote(str(fixtures / "uv.args")) + '''
case "$1" in
venv)
  for last; do :; done
  /bin/mkdir -p "$last/bin"
  printf '#!/usr/bin/bash\\nexit 0\\n' > "$last/bin/python"
  /bin/chmod 700 "$last/bin/python"
  /bin/ln -sf python "$last/bin/python3" ;;
pip) [ "$2" = install ] ;;
*) exit 1 ;;
esac
'''}, lock["uv"]["assets"]["x86_64-unknown-linux-gnu"], "uv")
write(fixtures / "lock.json", json.dumps(lock))
env["CAMPAIGN_BOARD_TOOLS_LOCK"] = str(fixtures / "lock.json")
script(fixtures / "curl", '''
[ "$CURL_CA_BUNDLE" = /etc/ssl/certs/ca-certificates.crt ]
[ -z "${CURL_SSL_BACKEND-}" ]
out=''; url=''
while [ "$#" -gt 0 ]; do
  case "$1" in -o) out=$2; shift ;; https://*) url=$1 ;; esac
  shift
done
case "$url" in
https://downloads.claude.ai/claude-code-releases/*/manifest.json)
  /bin/cp ''' + shlex.quote(str(fixtures / "manifest.json")) + ''' "$out"; exit ;;
*node-v*) file=node ;; *uv-*) file=uv ;; *) exit 22 ;; esac
/bin/cp ''' + shlex.quote(str(fixtures)) + '''/"$file.tgz" "$out"
''')
env["CAMPAIGN_BOARD_CURL"] = str(fixtures / "curl")
run("node", "NODE_OK")
run("node", "NODE_PRESENT")
run("python", "PYTHON_OK")
run("python", "PYTHON_PRESENT")
uv_args = (fixtures / "uv.args").read_text()
assert "--require-hashes --only-binary :all:" in uv_args and "python install" not in uv_args
assert (home / ".campaign-council-venv/.campaign-board-lock.sha256").is_file()

with (state / "phases/node.lock").open("a") as held:
    fcntl.flock(held, fcntl.LOCK_EX)
    run("node", "STEP_BUSY", 30)
write(fixtures / "os-release", 'ID=ubuntu\nVERSION_ID="22.04"\n')
run("node", "PLATFORM_UNSUPPORTED", 20, {"CAMPAIGN_BOARD_OS_RELEASE": str(fixtures / "os-release")})

# npm receives only the saved environment and strict TLS settings.
node_dir = state / ("tools/node-v" + version + "-linux-x64")
script(node_dir / "bin/npm", """
[ "$*" = 'ci --ignore-scripts --no-audit --no-fund --userconfig=/dev/null --strict-ssl=true' ]
[ "$NODE_EXTRA_CA_CERTS" = /etc/ssl/certs/ca-certificates.crt ]
[ -z "${npm_config_registry-}" ] && [ -z "${NODE_OPTIONS-}" ]
/bin/mkdir -p node_modules/.bin
/usr/bin/touch node_modules/.package-lock.json
printf '#!/usr/bin/bash\\nexit 0\\n' > node_modules/.bin/next
/bin/cp node_modules/.bin/next node_modules/.bin/playwright
/bin/chmod 700 node_modules/.bin/next node_modules/.bin/playwright
""")
run("deps", "DEPS_OK", extra={"npm_config_registry": "https://invalid.example", "NODE_OPTIONS": "--invalid"})
run("deps", "DEPS_PRESENT")
cache = fixtures / "browser-cache"
artifacts = {
    "chromium-1234": "chrome-linux64/chrome",
    "chromium_headless_shell-1234": "chrome-headless-shell-linux64/chrome-headless-shell",
    "ffmpeg-1011": "ffmpeg-linux",
}
browser_script = 'case "$*" in\n"install --dry-run chromium")\n'
for directory in artifacts:
    browser_script += "printf '  Install location: %s\\n' " + shlex.quote(str(cache / directory)) + "\n"
browser_script += ';;\n"install chromium"|"install --force chromium")\n'
for directory, executable in artifacts.items():
    target = cache / directory / executable
    browser_script += "/bin/mkdir -p " + shlex.quote(str(target.parent)) + "\n"
    browser_script += "printf '#!/usr/bin/bash\\nexit 0\\n' > " + shlex.quote(str(target)) + "\n"
    browser_script += "/bin/chmod 700 " + shlex.quote(str(target)) + "\n"
browser_script += ';;\n*) exit 1 ;;\nesac'
script(root / "node_modules/.bin/playwright", browser_script)
run("browser", "BROWSER_OK")
run("browser", "BROWSER_PRESENT")
(cache / "ffmpeg-1011/ffmpeg-linux").unlink()
run("browser", "BROWSER_OK")

# Unauthenticated candidates must never run, even when they claim a valid version.
native_cli = runpy.run_path("/source/tests/install/fixtures/linux-native-cli.py")["native_cli"]
cli = home / ".local/bin/claude"
cli.parent.mkdir(parents=True, exist_ok=True)
native = home / ".local/share/claude/versions/9.9.9"
marker = fixtures / "claude-ran"
native_cli(native, "9.9.9", marker)
cli.symlink_to(native)


def manifest(file=native, **changes):
    entry = {"size": file.stat().st_size, "checksum": hashlib.sha256(file.read_bytes()).hexdigest()}
    entry.update(changes)
    write(fixtures / "manifest.json", json.dumps({"platforms": {"linux-x64": entry}}))


def refused():
    marker.unlink(missing_ok=True)
    run("claude-install", "CLAUDE_INSTALL_FAILED", 20)
    assert not marker.exists()


refused()  # No manifest, and fake curl refuses the installer.
manifest()
run("claude-install", "CLAUDE_PRESENT")
assert marker.exists()
assert str(cli) in (state / "env").read_text()
assert str(native) not in (state / "env").read_text()
# Replace the path exactly at execve, then invoke the actual Linux syscall.
# Only the previously authenticated descriptor may produce a marker.
replacement = fixtures / "replacement"
replacement_marker = fixtures / "replacement-ran"
native_cli(replacement, "6.6.6", replacement_marker)
marker.unlink()
race = subprocess.run(["/usr/bin/python3", "-I", "-c", '''
import os, runpy, sys
helper, candidate, home, manifest, replacement = sys.argv[1:]
execute = os.execve
def swap(file, argv, env):
    assert file.startswith('/proc/self/fd/')
    os.rename(candidate, candidate + '.verified')
    os.rename(replacement, candidate)
    execute(file, argv, env)
os.execve = swap
sys.argv = [helper, 'run', candidate, home, manifest]
runpy.run_path(helper, run_name='__main__')
''', str(root / "install/lib/linux-claude.py"), str(native), str(home), str(fixtures / "manifest.json"), str(replacement)], capture_output=True, text=True)
assert race.returncode == 0 and race.stdout == "9.9.9 (Claude Code)\n", race
assert marker.exists() and not replacement_marker.exists()
os.replace(str(native) + ".verified", native)
manifest(size=native.stat().st_size + 1)
refused()
manifest(checksum="0" * 64)
refused()
for invalid in ({"size": True}, {"size": 0}, {"size": "123"}, {"checksum": "A" * 64}):
    manifest(**invalid)
    refused()
manifest()
manifest_file = fixtures / "manifest.json"
write(manifest_file, manifest_file.read_text().ljust(65537))
assert manifest_file.stat().st_size == 65537
refused()
manifest()
native.chmod(0o720)
refused()
native.chmod(0o700)
alias = fixtures / "hardlink"
os.link(native, alias)
refused()
alias.unlink()
# Match the root-owned file's manifest to isolate the owner check.
write(state / "env", "export PATH=/usr/bin:/bin\n")
cli.unlink()
owned = native.parent / "8.8.8"
cli.symlink_to(owned)
manifest(owned)
refused()
assert not (home / "root-owned-ran").exists()
cli.unlink()
write(state / "env", "export CAMPAIGN_COUNCIL_CLAUDE_BIN=/usr/bin/true\n")
refused()
script(cli, "echo 99.0.0")
refused()
cli.unlink()
native_cli(native, "1.0.0", marker)
cli.symlink_to(native)
manifest()
run("claude-install", "CLAUDE_INSTALL_FAILED", 20)
native_cli(native, "9.9.9", marker)
manifest()
run("claude-install", "CLAUDE_PRESENT")
saved_env = (state / "env").read_text()
assert str(cli) in saved_env and str(native) not in saved_env

# Production ignores all test-only download and platform settings. Remove Node
# to force a real fetch; proxy failure keeps this fake lane off the network.
shutil.rmtree(node_dir)
production_marker = fixtures / "production-fake-curl-ran"
production_state = fixtures / "production-state"
production_env_marker = fixtures / "production-env-sourced"
write(production_state / "env", "touch " + shlex.quote(str(production_env_marker)) + "\n")
script(fixtures / "production-curl", "touch " + shlex.quote(str(production_marker)) + "; exit 22")
run("node", "DOWNLOAD_FAILED", 20, {
    "CAMPAIGN_BOARD_TEST": None, "CAMPAIGN_BOARD_OS_RELEASE": str(fixtures / "os-release"),
    "CAMPAIGN_BOARD_CURL": str(fixtures / "production-curl"),
    "CAMPAIGN_BOARD_TOOLS_LOCK": str(fixtures / "missing-lock"),
    "CAMPAIGN_BOARD_STATE_DIR": str(production_state),
    "https_proxy": "http://127.0.0.1:1", "HTTPS_PROXY": "http://127.0.0.1:1", "NO_PROXY": "", "no_proxy": "",
})
assert not production_marker.exists()
assert not production_env_marker.exists()
assert list(production_state.iterdir()) == [production_state / "env"]
run("node", "NODE_OK")

# A fixed Node stand-in tests shell routing and answer removal without downloading
# Node or installing npm dependencies in the fake lane.
node = state / ("tools/node-v" + version + "-linux-x64/bin/node")
doctor_marker = fixtures / "doctor-ran"
script(node, '''
case "$1" in
*/configure-client.mjs)
  [ "$2" = --answers ] && [ "$3" = ''' + shlex.quote(str(state / "inbox/answers.json")) + ''' ]
  [ -f "$3" ]
  case "$(/bin/cat ''' + shlex.quote(str(fixtures / "configure-mode")) + ''')" in
    invalid) echo '@@board step=configure status=fail code=CONFIGURE_ANSWERS_INVALID'; exit 20 ;;
    busy) echo '@@board step=configure status=need-user code=CONFIGURE_BUSY'; exit 10 ;;
    crash) exit 139 ;;
    mismatch) echo '@@board step=node status=ok code=NODE_OK'; exit 0 ;;
  esac
  printf 'KEEP=original\\n' > ''' + shlex.quote(str(root / ".env.local")) + '''
  echo '@@board step=configure status=ok code=CONFIGURE_OK' ;;
*/doctor.mjs)
  /usr/bin/touch ''' + shlex.quote(str(doctor_marker)) + '''
  "$CAMPAIGN_COUNCIL_CLAUDE_BIN" --version >/dev/null
  echo '{"schema":1,"ok":true,"checks":[]}' ;;
*)
  case "${2-}" in port) echo 4310 ;; preview) echo 4322 ;; esac ;;

esac
''')
write(state / "env", "export PATH=/usr/bin:/bin\nexport CAMPAIGN_COUNCIL_CLAUDE_BIN=" + shlex.quote(str(native)) + "\n")
write(state / "answers.json", '{"name":"Wrong source","fact":"Preserve"}')
answers = state / "inbox/answers.json"
write(answers, '{"name":"Example","fact":"Example fact"}')
for mode, code, status in [("invalid", "CONFIGURE_ANSWERS_INVALID", 20), ("busy", "CONFIGURE_BUSY", 10), ("crash", "CONFIGURE_FAILED", 20), ("mismatch", "CONFIGURE_FAILED", 20)]:
    write(fixtures / "configure-mode", mode)
    previous = answers.read_bytes()
    run("configure", code, status)
    assert answers.read_bytes() == previous
write(fixtures / "configure-mode", "ok")
# Configure, launcher and doctor independently reject an edited path or mode.
for bad_path in ("/usr/bin/true", str(native)):
    if bad_path == str(native):
        native.chmod(0o720)
    write(state / "env", "export CAMPAIGN_COUNCIL_CLAUDE_BIN=" + shlex.quote(bad_path) + "\n")
    run("configure", "CONFIGURE_FAILED", 20)
    assert answers.exists()
    result = subprocess.run(["/usr/bin/bash", "-c", 'cb_board_root=$1; source "$cb_board_root/install/mac/finish.sh"; cb_launcher', "test", str(root)], env=env, capture_output=True, text=True)
    assert result.returncode == 2, result
    run("doctor", "DOCTOR_FAIL", 20)
    assert not doctor_marker.exists()
native.chmod(0o700)
# Restore the actual saved install environment, then simulate a native update.
write(state / "env", saved_env)
updated = native.parent / "9.9.10"
native_cli(updated, "9.9.10", marker)
cli.unlink()
cli.symlink_to(updated)
native.unlink()
run("configure", "CONFIGURE_OK")
assert not answers.exists() and (state / "answers.json").exists()
result = subprocess.run(["/usr/bin/bash", "-c", 'cb_board_root=$1; source "$cb_board_root/install/mac/finish.sh"; cb_launcher', "test", str(root)], env=env, capture_output=True, text=True)
assert result.returncode == 0, result
run("doctor", "DOCTOR_OK")
assert doctor_marker.exists()
assert '"schema":1' in (state / "logs/doctor.log").read_text()
assert (state / "logs/doctor.log").stat().st_mode & 0o777 == 0o600
print("Linux core integration passed")
