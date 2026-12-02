import fs from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const phases = ['distro-install', 'distro-version', 'ca', 'provision', 'clone', 'advance', 'net-probe', 'node', 'python', 'claude-install', 'deps', 'browser', 'configure', 'doctor', 'login-wait'];
const commands = ['status', 'enable-wsl', 'wait-enable-wsl', 'distro', 'network', 'update-check', 'source', 'claude-status', 'claude-login', 'shortcut', 'first-start', 'start', 'wait', 'worker-clean', 'answers-ready'];
const read = (file: string) => fs.readFile(file, 'utf8');
describe('Windows worker wiring contract', () => {
  it('never deletes stale release folders, only stale partial download files', async () => {
    const bootstrap = await read('install/windows/bootstrap.ps1');
    const cleanup = bootstrap.split('# Only installer-named partial download files')[1].split('$archive =')[0];
    expect(cleanup).toContain('Get-ChildItem -LiteralPath $dl -Force');
    expect(cleanup).not.toContain('$releases');
    expect(cleanup).not.toMatch(/Directory\]::Delete|Remove-Item/);
    expect(cleanup).toContain('[IO.File]::Delete($item.FullName)');
    expect(bootstrap).not.toMatch(/Remove-BootTree|Test-BootTreeReparse/);
  });
  it('forwards the optional raw owner text through a local reference', async () => {
    const lib = await read('install/windows/lib/worker.ps1');
    const owner = lib.split('function Read-WorkerOwner')[1].split('function ')[0];
    expect(owner).toContain('-RawText ([ref]$text)');
    expect(owner).not.toMatch(/-RawText \$RawText/);
  });
  it('accepts exactly the production phases and gates selftest', async () => {
    const lib = await read('install/windows/lib/worker.ps1');
    const validator = lib.split('function Test-WorkerPhase')[1].split('function ')[0];
    expect([...validator.matchAll(/'([a-z-]+)'/g)].map(match => match[1])).toEqual(['selftest', ...phases]);
    expect(validator).toContain("$env:CAMPAIGN_BOARD_TEST -eq '1'");
    const cleanup = lib.split('function Clear-BoardWorkers')[1];
    for (const phase of phases) expect(cleanup).toContain(`'${phase}'`);
    const patterns = [...lib.matchAll(/CampaignBoard-\(([^)]+)\)/g)];
    expect(patterns).toHaveLength(2);
    for (const pattern of patterns) expect(pattern[1].split('|').sort()).toEqual(['selftest', ...phases].sort());
    const entry = await read('install/windows/lib/entry.ps1');
    const reservation = entry.match(/\(selftest\|([^)]*)\)/)![1];
    expect(['selftest', ...reservation.split('|')].sort()).toEqual(['selftest', ...phases].sort());
    const board = await read('install/windows/board.ps1');
    expect(board).toContain("(Test-WorkerPhase $args[1])");
    expect(board).not.toContain('phase-test.ps1');
  });
  it('loads bodies and uses a per-phase budget without changing worker creation', async () => {
    const worker = await read('install/windows/worker.ps1');
    for (const file of ['phases', 'network']) expect(worker).toContain(`'lib/${file}.ps1'`);
    for (const body of ['Ca', 'Provision', 'Clone', 'NetProbe', 'LinuxStep', 'LoginWait']) expect(worker).toContain(`Invoke-Phase${body}`);
    expect(worker).toContain('Get-WorkerPhaseTimeout');
    expect(worker).toContain("if ($env:CAMPAIGN_BOARD_TEST -eq '1' -and $env:CAMPAIGN_BOARD_WORKER_BODY_HOOK)");
    expect(await read('install/windows/lib/worker.ps1')).toContain('New-TimeSpan -Seconds ((Get-WorkerPhaseTimeout $Phase) / 1000)');
  });
});
describe('Windows buyer instructions', () => {
  it('ships a concise guide with single release pins and exact bootstrap bytes', async () => {
    const guide = await read('INSTALL-WITH-CLAUDE-WINDOWS.md');
    expect(guide.trimEnd().split('\n').length).toBeLessThan(250);
    expect(guide).not.toMatch(/[\u2013\u2014]/);
    for (const pin of ['RELEASE_ZIP_URL', 'RELEASE_ZIP_SHA256', 'RELEASE_COMMIT']) expect(guide.split(pin)).toHaveLength(2);
    const bootstrap = await read('install/windows/bootstrap.ps1');
    expect(bootstrap).toMatch(/^\$ProgressPreference = 'SilentlyContinue'\n/);
    const embedded = guide.split('```powershell bootstrap\n')[1].split('```')[0];
    expect(embedded).toBe(bootstrap.replace('__BOARD_ZIP_URL__', 'RELEASE_ZIP_URL').replace('__BOARD_ZIP_SHA256__', 'RELEASE_ZIP_SHA256').replace('__BOARD_COMMIT__', 'RELEASE_COMMIT'));
    for (const file of ['scripts/package-client.mjs', 'tests/scripts/package-client.test.ts']) expect(await read(file)).toContain('"INSTALL-WITH-CLAUDE-WINDOWS.md"');
  });
  it('covers every public command, names only catalog codes and uses the documented wrappers', async () => {
    const guide = await read('INSTALL-WITH-CLAUDE-WINDOWS.md');
    const prose = guide.replace(/```powershell bootstrap\n[^]*?```/, '');
    const named = [...prose.matchAll(/`board\.ps1 ([a-z-]+)/g)].map(match => match[1]);
    expect([...new Set(named)].sort()).toEqual(commands.toSorted());
    const board = await read('install/windows/board.ps1');
    const accepted = [...board.matchAll(/\$args\[0\] -c(?:in|notin) @\(([^)]*)\)/g)]
      .flatMap(match => [...match[1].matchAll(/'([a-z-]+)'/g)].map(value => value[1]));
    accepted.push(...[...board.matchAll(/\$args\[0\] -ceq '([a-z-]+)'/g)].map(match => match[1]));
    expect([...new Set(accepted)].sort()).toEqual(commands.toSorted());
    const documentedPhases = [...prose.matchAll(/`board\.ps1 (?:start|wait) ([a-z-]+)/g)].map(match => match[1]);
    expect([...new Set(documentedPhases)].sort()).toEqual(phases.filter(phase => !phase.startsWith('distro-')).sort());
    expect(await read('.gitattributes')).toContain('/INSTALL-WITH-CLAUDE-WINDOWS.md -export-ignore');
    const catalog = JSON.parse(await read('install/messages-he.json'));
    for (const code of prose.matchAll(/`([A-Z]+_[A-Z_]+)`/g)) expect(catalog[code[1]] || catalog['install.win.' + code[1]], code[1]).toBeTypeOf('string');
    const protocol = (await read('install/PROTOCOL.md')).split('## Windows entry')[1];
    const wrappers = [...prose.matchAll(/`(powershell\.exe [^`]+)`/g)].map(match => match[1]);
    expect(wrappers).toHaveLength(6);
    for (const form of wrappers) {
      expect(protocol).toContain(form);
      expect(form).toMatch(/-Command (?:\{ \$ProgressPreference='SilentlyContinue';|'\$ProgressPreference="SilentlyContinue";)/);
    }
  });
});

describe('Windows round-one guide routing', () => {
  it('resolves Write paths before bootstrap and documents timeout recovery', async () => {
    const guide = await read('INSTALL-WITH-CLAUDE-WINDOWS.md');
    expect(guide).toContain('Join-Path $env:LOCALAPPDATA "CampaignBoard"');
    expect(guide).toContain("Join-Path $env:LOCALAPPDATA 'CampaignBoard'");
    expect(guide).toContain('<state-root>\\bootstrap.ps1');
    expect(guide).toContain('<state-root>\\answers.json');
    expect(guide).toContain('Read bootstrap.ps1 before overwriting');
    expect(guide).not.toContain('allow 1200000');
    expect(guide).toContain('same bootstrap command once more');
    expect(guide).toContain('second cut-off');
  });
  it('maps every status, avoids a wait after WSL_PRESENT and probes before clone', async () => {
    const guide = await read('INSTALL-WITH-CLAUDE-WINDOWS.md');
    const first = guide.split('1. Run')[1].split('\n2.')[0];
    for (const code of ['STATUS_EMPTY', 'STATUS_READY', 'STATUS_RUNNING', 'STATUS_ENABLED', 'STATUS_CANCELLED', 'STATUS_FAILED', 'WSL_PRESENT']) expect(first).toContain(code);
    // WSL may already be present (WSL_PRESENT), so the consent line must not promise a prompt.
    expect(first).toContain("ייתכן שיקפוץ חלון שמבקש אישור: אם הוא קופץ, לחץ 'כן' (או 'Yes')");
    const second = guide.split('2. Run')[1].split('\n3.')[0];
    expect(second).toContain('WSL_MISSING'); expect(second).toContain('consent');
    const fourth = guide.split('4. Ask')[1].split('\n5.')[0];
    const order = ['start provision', 'start net-probe', 'source', 'start clone'].map(command => fourth.indexOf('board.ps1 ' + command));
    expect(order.every(index => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(fourth).toContain('CLONE_FOLDER_EXISTS');
    const eighth = guide.split('8. Run')[1].split('\n9.')[0];
    for (const code of ['answers-ready', 'ANSWERS_NONE', 'ANSWERS_PRESENT', '--replace']) expect(eighth).toContain(code);
    expect(await read('install/PROTOCOL.md')).toContain('before clone or other user downloads');
  });
});

describe('Windows round-two routing', () => {
  it('maps the actual worker launch results to wait in both instructions', async () => {
    const worker = await read('install/windows/lib/worker.ps1');
    expect(worker).toContain("'start' 'WORKER_STARTED' 0");
    expect(worker).toContain("'running' 'WORKER_RUNNING' 30");
    for (const file of ['INSTALL-WITH-CLAUDE-WINDOWS.md', 'install/PROTOCOL.md']) {
      expect((await read(file)).replace(/\s+/g, ' ')).toContain('start/WORKER_STARTED (exit 0) or running/WORKER_RUNNING (30) means call wait');
    }
  });
  it('resumes configure without questions and caps the WSL enable loop', async () => {
    const guide = await read('INSTALL-WITH-CLAUDE-WINDOWS.md');
    const eighth = guide.split('8. Run')[1].split('\n9.')[0];
    for (const code of ['ANSWERS_RETAINED', 'CONFIGURE_READY', 'CONFIGURE_PRESENT']) expect(eighth).toContain(code);
    expect(eighth).toContain('without asking');
    const second = guide.split('2. Run')[1].split('\n3.')[0];
    expect(second).toContain('second WSL_MISSING right after WSL_ENABLED');
    expect(second).toContain('after the restart');
    expect(second).toContain('support');
    expect(await read('install/PROTOCOL.md')).toContain("provision's apt downloads necessarily precede net-probe");
  });
  it('bounds bootstrap below the tool cap and rejects uppercase pointer commits everywhere', async () => {
    const bootstrap = await read('install/windows/bootstrap.ps1');
    expect(bootstrap).toContain('WaitForExit(480000)');
    expect(bootstrap).toContain("'--speed-limit', '1024', '--speed-time', '60'");
    for (const file of ['install/windows/board.ps1', 'install/windows/lib/phases.ps1']) {
      expect(await read(file)).not.toContain('[0-9a-fA-F]{40}');
    }
  });
});

describe('Windows round-three recovery', () => {
  it('routes contention back through answers-ready and caps bootstrap contention', async () => {
    const guide = await read('INSTALL-WITH-CLAUDE-WINDOWS.md');
    expect(guide).toContain('On ANSWERS_BUSY or CONFIGURE_BUSY, wait a minute and rerun step 8 from answers-ready.');
    expect(guide).toContain('third BOOT_BUSY in a row');
    expect(guide).toContain('restart the computer, then paste again; if it repeats, support');
  });
});
