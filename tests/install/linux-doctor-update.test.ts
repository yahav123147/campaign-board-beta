import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const repo = process.cwd(), temporary: string[] = [];
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
function write(file: string, text: string, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode });
}
afterEach(() => { for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe.skipIf(process.platform === 'win32')('Linux doctor after a checkout swap', () => {
  it.each([false, true])('retains the real legacy-data privacy check (unsafe=%s)', unsafe => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-update-'))); temporary.push(base);
    const root = path.join(base, 'campaign-board'), state = path.join(base, 'state');
    const old = 'a'.repeat(40), current = 'b'.repeat(40);
    fs.cpSync(path.join(repo, 'install'), path.join(root, 'install'), { recursive: true });
    write(path.join(root, '.git/HEAD'), old + '\n');
    write(path.join(state, 'install-state.json'), JSON.stringify({ boardRoot: root, releaseCommit: old,
      completedSteps: [{ step: 'doctor', completedAt: '2026-01-01T00:00:00Z' }] }));
    // Seed with the real update driver's probe under WSL's ordinary umask.
    write(path.join(root, '.env.local'), `CAMPAIGN_COUNCIL_DATA_DIR=${JSON.stringify(path.join(base, 'data'))}\nPREVIEW_PORT=4322\n`);
    fs.mkdirSync(path.join(base, 'data'));
    write(path.join(root, 'package-lock.json'), '{}');
    write(path.join(root, 'node_modules/.campaign-board-lock.sha256'), 'fixture');
    write(path.join(state, `ci-tracked-${old}.json`), '{}');
    const seeded = spawnSync('python3', ['-I', '-c', `import os,pathlib,runpy,sys
m=runpy.run_path(sys.argv[1]); os.umask(0o022)
# The probe's home layout is fixed; only its state directory differs in this fixture.
home=pathlib.Path(sys.argv[2]); (home/'.campaign-board').symlink_to(home/'state', target_is_directory=True)
m['probe']('seed',home,'o/r',sys.argv[3],sys.argv[3])`, path.join(repo, 'scripts/ci-windows-install-update-probe.py'), base, old], { encoding: 'utf8' });
    expect(seeded.status, seeded.stderr).toBe(0);
    if (unsafe) fs.chmodSync(path.join(root, 'runs'), 0o755);
    // Mimic the updater's retained directories and new detached checkout.
    fs.renameSync(root, root + '.previous'); fs.mkdirSync(root);
    for (const name of fs.readdirSync(root + '.previous')) fs.renameSync(path.join(root + '.previous', name), path.join(root, name));
    write(path.join(root, '.git/HEAD'), current + '\n');
    write(path.join(state, 'update-journal.json'), JSON.stringify({ state: 'swapped', newX: current }));
    write(path.join(root, 'install/wsl/update.sh'), `printf '%s\\n' "$@" > ${quote(path.join(base, 'finish-called'))}\n`);
    // Isolate hardware/network/auth checks; execute the product's actual data
    // checks and formatter, followed by its real shell wrapper/result parser.
    write(path.join(root, 'scripts/doctor-checks.mjs'), fs.readFileSync(path.join(repo, 'scripts/doctor.mjs'), 'utf8') + '\nexport { dataDirectoryChecks };\n');
    for (const name of ['orchestrator/claudeBin.mjs', 'scripts/browser-executable.mjs']) write(path.join(root, name), fs.readFileSync(path.join(repo, name), 'utf8'));
    write(path.join(root, 'scripts/doctor.mjs'), `import { dataDirectoryChecks, formatDoctorJson, loadRelevantEnvironment } from './doctor-checks.mjs';
const checks = await dataDirectoryChecks(process.cwd(), await loadRelevantEnvironment(process.cwd()));
console.log(formatDoctorJson(checks)); process.exitCode = checks.some(c => c.status === 'fail') ? 1 : 0;\n`);
    const version = JSON.parse(fs.readFileSync(path.join(root, 'install/tools.lock.json'), 'utf8')).node.version;
    const node = path.join(state, `tools/node-v${version}-linux-x64/bin/node`);
    fs.mkdirSync(path.dirname(node), { recursive: true }); fs.symlinkSync(process.execPath, node);
    const claude = path.join(state, '.local/share/claude/versions/9.9.9'); write(claude, '\x7fELFfixture', 0o700);
    write(path.join(state, 'env'), `export PATH=/usr/bin:/bin\nexport CAMPAIGN_COUNCIL_CLAUDE_BIN=${quote(claude)}\n`);
    write(path.join(base, 'uname'), '#!/bin/bash\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; esac\n', 0o700);
    write(path.join(base, 'os-release'), 'ID=ubuntu\nVERSION_ID=24.04\n');
    const result = spawnSync('/bin/bash', ['--norc', '-uc', `cb_board_root=$1
source "$1/install/linux/run.sh"
source "$1/install/lib/install-state.sh"
# Simulate the prior steps returning PRESENT; keep real locking and recording.
cb_linux_body() {
  if [ "$1" = doctor ]; then
    source "$cb_board_root/install/mac/finish.sh"
    # Socket binding is unavailable in some host test sandboxes.
    cb_finish_node() {
      if [ "$2" = port ]; then printf '4310\\n'
      else /usr/bin/env -i "\${cb_env[@]}" "$cb_node_dir/bin/node" "$@"; fi
    }
    cb_doctor
  elif [ "$1" = claude-install ]; then cb_line "$1" skip CLAUDE_PRESENT
  elif [ "$1" = configure ]; then cb_line "$1" ok CONFIGURE_PRESENT
  else cb_line "$1" skip "$(printf '%s' "$1" | tr 'a-z-' 'A-Z_')_PRESENT"; fi
}
for step in node python claude-install deps browser configure; do cb_linux_run "$step" || exit $?; done
cb_linux_run doctor`, 'test', root], { encoding: 'utf8', timeout: 25000, env: { ...process.env,
      CAMPAIGN_BOARD_TEST: '1', CAMPAIGN_BOARD_STATE_DIR: state, CAMPAIGN_BOARD_UNAME: path.join(base, 'uname'), CAMPAIGN_BOARD_OS_RELEASE: path.join(base, 'os-release') } });
    expect(result.status, result.stdout + result.stderr).toBe(unsafe ? 20 : 0);
    expect(result.stdout).toContain(unsafe ? 'code=DOCTOR_FAIL' : 'code=DOCTOR_OK');
    const report = JSON.parse(fs.readFileSync(path.join(state, 'logs/doctor.log'), 'utf8'));
    expect(report.checks.find((c: any) => c.id === 'legacy-data-directory').status).toBe(unsafe ? 'fail' : 'warn');
    const installed = JSON.parse(fs.readFileSync(path.join(state, 'install-state.json'), 'utf8'));
    expect(installed.releaseCommit).toBe(current);
    expect(installed.completedSteps.map((s: any) => s.step)).toEqual(['node', 'python', 'claude-install', 'deps', 'browser', 'configure', ...(unsafe ? [] : ['doctor'])]);
    expect(fs.existsSync(path.join(base, 'finish-called'))).toBe(!unsafe);
  }, 30000);
});
