import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { powershells } from './shells';
import { fileCommand } from './file-command';
const exec = promisify(execFile), root = process.cwd(), dirs: string[] = [];
const q = (s: string) => "'" + s.replaceAll("'", "''") + "'";
afterEach(async () => { await Promise.all(dirs.splice(0).map(p => fs.rm(p, { recursive: true, force: true }))); });
async function temp() { const p = await fs.mkdtemp(path.join(os.tmpdir(), 'update-plumbing-')); dirs.push(p); return p; }
it('ships the authenticated predecessor and every update payload in required archives', async () => {
  expect(await fs.readFile('install/windows/predecessors.txt', 'ascii')).toBe('win-v0.1.0 24430100cbccdaa3e6c7d95d66a04252bf5e89bc 90ae6ebdb0c036cc135a510b208a05e616e87e5b9083cd19c84b9034f6077d58\n');
  const packager = await fs.readFile('scripts/package-client.mjs', 'utf8');
  const phases = await fs.readFile('install/windows/lib/phases.ps1', 'utf8');
  for (const file of ['install/windows/predecessors.txt', 'install/wsl/update.py', 'install/wsl/update.sh']) {
    expect(packager.split('const REQUIRED_ARCHIVE_FILES')[1].split(']);')[0]).toContain(file);
    expect(phases).toContain(file);
  }
});
it('routes the guide through update-check before clone and all finishing steps', async () => {
  const guide = await fs.readFile('INSTALL-WITH-CLAUDE-WINDOWS.md', 'utf8');
  expect(guide.indexOf('board.ps1 update-check')).toBeGreaterThan(guide.indexOf('board.ps1 source'));
  expect(guide.indexOf('board.ps1 update-check')).toBeLessThan(guide.indexOf('board.ps1 start clone'));
  expect(guide).toContain('יש לך כבר בורד מותקן. לעדכן אותו לגרסה החדשה? העסקים, הקמפיינים וההתחברות ל-Claude נשמרים.');
  expect(guide).toContain('board.ps1 start advance --stop-board');
  expect(guide).toContain('לסגור את הבורד בשבילך?');
  expect(guide).not.toContain('**Update:** Not available yet');
});

it('documents every updater result and bounded port recovery', async () => {
  const source = await fs.readFile('install/wsl/update.py', 'utf8');
  const guide = await fs.readFile('INSTALL-WITH-CLAUDE-WINDOWS.md', 'utf8');
  for (const code of new Set(source.match(/\b(?:UPDATE_[A-Z_]+|RUN_AS_ROOT)\b/g))) expect(guide, code).toContain(code);
  for (const file of ['INSTALL-WITH-CLAUDE-WINDOWS.md', 'install/PROTOCOL.md']) {
    expect(await fs.readFile(file, 'utf8')).toMatch(/UPDATE_PORT_IN_USE[^\n]*after a restart[^\n]*support/);
  }
});
it.each(['INSTALL-WITH-CLAUDE-WINDOWS.md', 'install/PROTOCOL.md'])('requires consent for a different pending release in %s', async file => {
  expect(await fs.readFile(file, 'utf8')).toMatch(/UPDATE_JOURNAL_PENDING[^\n]*different release[^\n]*consent question[^\n]*before[^\n]*advance/);
});
it('uses catalog messages for completion warnings and neutral automatic recovery', async () => {
  const messages = JSON.parse(await fs.readFile('install/messages-he.json', 'utf8'));
  expect(messages['doctor.update_journal']).toContain('לא ניתן לסמן שהעדכון הסתיים');
  expect(messages.UPDATE_JOURNAL_PENDING).toBe('העדכון הקודם לא הסתיים. ממשיכים אותו עכשיו.');
  expect(messages.UPDATE_STAGE_RETAINED).toBe('תיקיית עזר של העדכון נשארה במחשב. לא צריך למחוק אותה.');
  expect(messages.UPDATE_ROLLED_BACK).toBe('העדכון בוטל והבורד חזר לגרסה הקודמת. ממשיכים לנסות שוב.');
  const board = await fs.readFile('install/windows/board.ps1', 'utf8');
  expect(board).toContain("Get-BoardMessage 'doctor.update_journal'");
  expect(board).toContain('@@warning code=UPDATE_JOURNAL');
});

// Exercise cb_doctor itself, including the EXIT trap and its single terminal line.
describe.skipIf(process.platform === 'win32')('Windows doctor update completion', () => {
  it.each(['success', 'mark-fails', 'doctor-fails', 'no-journal', 'mac'])('%s', async mode => {
    const dir = await temp();
    await fs.mkdir(path.join(dir, '.git'));
    await fs.writeFile(path.join(dir, '.git/HEAD'), 'a'.repeat(40) + '\n');
    if (mode !== 'no-journal') await fs.writeFile(path.join(dir, 'update-journal.json'), '{}');
    await fs.mkdir(path.join(dir, 'install/wsl'), { recursive: true });
    await fs.writeFile(path.join(dir, 'install/wsl/update.sh'), `#!/bin/bash\nprintf '%s\\n' "$@" > '${dir}/called'\nexit ${mode === 'mark-fails' ? 20 : 0}\n`);
    const script = `cb_board_root=$1
source "$1/install/mac/finish.sh"
source "$1/install/linux/run.sh"
cb_finish_init() { cb_state=$2; cb_board_root=$2; cb_tools_system=${mode === 'mac' ? 'Darwin' : 'Linux'}; }
cb_finish_claude_valid() { return 0; }
cb_mac_tool() { printf '%s' "$2"; }
cb_mac_foreground_bound() { return ${mode === 'doctor-fails' ? 20 : 0}; }
cb_line() { printf '@@board step=%s status=%s code=%s\\n' "$@"; }
# Replace initializer with literal paths because cb_doctor invokes it without args.
cb_finish_init() { cb_state=${q(dir)}; cb_board_root=${q(dir)}; cb_tools_system=${mode === 'mac' ? 'Darwin' : 'Linux'}; }
cb_linux_body() { cb_doctor; }
cb_new_attempt() { printf '%s' aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; }
cb_lock_acquire() { return 0; }
cb_tools_platform() { return 0; }
cb_tools_linux_env() { return 0; }
cb_tools_init() { cb_log=/dev/null; }
cb_install_record() { return 0; }
cb_linux_run doctor`;
    const r = await exec('/bin/bash', ['-c', script, 'test', root, dir]).then(r => ({ ...r, code: 0 }), e => e);
    expect(r.code).toBe(mode === 'doctor-fails' ? 20 : 0);
    expect(r.stdout.match(/@@board /g)).toHaveLength(1);
    expect(r.stdout).toContain(mode === 'doctor-fails' ? 'DOCTOR_FAIL' : 'DOCTOR_OK');
    if (['success', 'mark-fails'].includes(mode)) expect(await fs.readFile(path.join(dir, 'called'), 'utf8')).toBe('finish-done\n' + 'a'.repeat(40) + '\n');
    else await expect(fs.stat(path.join(dir, 'called'))).rejects.toThrow();
    if (mode === 'mark-fails') expect(r.stdout).toContain('תמיכה');
  });
});
for (const shell of powershells.length ? powershells : ['unavailable']) describe.skipIf(!powershells.length)(`update admission (${shell})`, () => {
  it.each([['clone', 'advance'], ['advance', 'deps'], ['advance', 'advance']])('refuses %s then %s by identity', async (owner, requested) => {
    const dir = await temp();
    const script = `$ErrorActionPreference='Stop'
. ${q(path.join(root, 'install/windows/lib/entry.ps1'))}
. ${q(path.join(root, 'install/windows/lib/worker.ps1'))}
$env:CAMPAIGN_BOARD_TEST='1'
$lock=Open-WorkerLock ${q(path.join(dir, owner))}
Write-WorkerOwner $lock (Get-WorkerIdentity $PID)
$lock.Dispose()
$r=Start-BoardWorker ${q(dir)} ${q(requested)}
$r | ConvertTo-Json -Compress`;
    const r = await fileCommand(shell, ['-NoProfile', '-Command', script], { cwd: dir, env: process.env, timeout: 20000 });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).code).toBe('UPDATE_BUSY');
  });
  it.each([['advance', 'clone'], ['clone', 'advance']])('admits dead %s owners and stale markers for %s', async (owner, requested) => {
    const dir = await temp();
    for (const suffix of ['.lock', '.started.json']) await fs.writeFile(path.join(dir, owner + suffix), JSON.stringify({pid:2147483647,created:'1'}));
    const r = await fileCommand(shell, ['-NoProfile', '-Command', `$ErrorActionPreference='Stop'; $env:CAMPAIGN_BOARD_TEST='1'; . ${q(path.join(root, 'install/windows/lib/entry.ps1'))}; . ${q(path.join(root, 'install/windows/lib/worker.ps1'))}; $lock=Open-EntryLock ${q(dir)} 'admission.lock'; try { Test-WorkerAdmission ${q(dir)} ${q(requested)} -IncludeSelf } finally { $lock.Dispose() }`], {cwd:dir,env:process.env,timeout:20000});
    expect(r.code, r.stderr).toBe(0); expect(r.stdout.trim()).toBe('True');
  });
  it('refuses a held conflicting phase lock', async () => {
    const dir = await temp();
    const r = await fileCommand(shell, ['-NoProfile', '-Command', `$ErrorActionPreference='Stop'; . ${q(path.join(root, 'install/windows/lib/entry.ps1'))}; . ${q(path.join(root, 'install/windows/lib/worker.ps1'))}; $lock=Open-WorkerLock ${q(path.join(dir, 'clone'))}; try { Test-WorkerAdmission ${q(dir)} 'advance' } finally { $lock.Dispose() }`], {cwd:dir,env:process.env,timeout:20000});
    expect(r.code, r.stderr).toBe(0); expect(r.stdout.trim()).toBe('False');
  });
  it('caps cumulative owner checks under admission at fifteen seconds', async () => {
    const dir = await temp();
    const r = await fileCommand(shell, ['-NoProfile', '-Command', `$ErrorActionPreference='Stop'; . ${q(path.join(root, 'install/windows/lib/entry.ps1'))}; . ${q(path.join(root, 'install/windows/lib/worker.ps1'))}
$clock=@{ElapsedMilliseconds=0}; $script:calls=0
function Test-WorkerIdentity { param($Owner, $OperationTimeoutSec, $OwnerPath) $script:calls++; $clock.ElapsedMilliseconds += 5000; return $false }
$admitted=Test-WorkerAdmission ${q(dir)} 'advance' -Clock $clock
@{admitted=$admitted;calls=$script:calls} | ConvertTo-Json -Compress`], {cwd:dir,env:process.env,timeout:20000});
    expect(r.code, r.stderr).toBe(0); expect(JSON.parse(r.stdout)).toEqual({admitted:false,calls:3});
  });
  it.each(['owner', 'launcher', 'fallback-owner', 'fallback-launcher'])('shares the admission deadline through the full start path (%s)', async mode => {
    const dir = await temp();
    const r = await fileCommand(shell, ['-NoProfile', '-Command', `$ErrorActionPreference='Stop'
$env:CAMPAIGN_BOARD_TEST='1'
. ${q(path.join(root, 'install/windows/lib/native.ps1'))}
. ${q(path.join(root, 'install/windows/lib/entry.ps1'))}
. ${q(path.join(root, 'install/windows/lib/worker.ps1'))}
$clock=@{ElapsedMilliseconds=0}; $script:fallback=$false; $script:checks=0; $script:launches=0; $script:tasks=0; $script:timeouts=@()
function Test-WorkerIdentity {
    param($Owner, $OperationTimeoutSec, $OwnerPath)
    if (!$OwnerPath) { return $false } # Outside admission: initial child is gone.
    $script:checks++
    if ($script:fallback -eq $${mode.startsWith('fallback-') ? 'true' : 'false'}) {
        $script:timeouts += $OperationTimeoutSec
        $clock.ElapsedMilliseconds += $(if ($script:checks -eq 1) { 10000 } else { ${mode.endsWith('owner') ? '5000' : '4000'} })
    }
    return $false
}
function Get-WorkerIdentity {
    param($ProcessId, $OperationTimeoutSec)
    if ($script:fallback -eq $${mode.startsWith('fallback-') ? 'true' : 'false'}) {
        $script:timeouts += $OperationTimeoutSec; $clock.ElapsedMilliseconds += 1000
    }
    return @{pid=$PID;created='1'}
}
function Set-WorkerLost { param($Base,$Phase,$Attempt,[ref]$Reconciled,$Clock,$DeadlineMs) $Reconciled.Value=$true }
function Start-WorkerProcess { $script:launches++; return $null }
function Start-WorkerTask { $script:tasks++; return $null }
function Wait-WorkerMarker { $script:fallback=$true; $script:checks=0; $clock.ElapsedMilliseconds=0; return $false }
$r=Start-BoardWorker ${q(dir)} 'clone' -Clock $clock
# An overrun must release admission, with no subsequent launch or task.
$lock=Open-EntryLock ${q(dir)} 'admission.lock'; $lock.Dispose()
@{code=$r.code;exitCode=$r.exitCode;launches=$script:launches;tasks=$script:tasks;timeouts=$script:timeouts} | ConvertTo-Json -Compress`], {cwd:dir,env:process.env,timeout:20000});
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({code:'UPDATE_BUSY', exitCode:10, launches:mode.startsWith('fallback-') ? 1 : 0, tasks:0, timeouts:mode.endsWith('owner') ? [5,5] : [5,5,1]});
  });
  it('continues to marker wait when post-Create identity exhausts admission', async () => {
    const dir = await temp();
    const r = await fileCommand(shell, ['-NoProfile', '-Command', `$ErrorActionPreference='Stop'
$env:CAMPAIGN_BOARD_TEST='1'
. ${q(path.join(root, 'install/windows/lib/native.ps1'))}
. ${q(path.join(root, 'install/windows/lib/entry.ps1'))}
. ${q(path.join(root, 'install/windows/lib/worker.ps1'))}
$clock=@{ElapsedMilliseconds=0}; $script:waited=$false
function Test-WorkerIdentity { return $false }
function Get-WorkerIdentity { return @{pid=$PID;created='1'} }
function Set-WorkerLost { param($Base,$Phase,$Attempt,[ref]$Reconciled,$Clock,$DeadlineMs) $Reconciled.Value=$true }
function Start-WorkerProcess { $clock.ElapsedMilliseconds=16000; return @{pid=$PID;created='UNKNOWN'} }
function Wait-WorkerMarker { $script:waited=$true; return $true }
$r=Start-BoardWorker ${q(dir)} 'advance' -Clock $clock
$lock=Open-EntryLock ${q(dir)} 'admission.lock'; $lock.Dispose()
@{code=$r.code; waited=$script:waited} | ConvertTo-Json -Compress`], {cwd:dir,env:process.env,timeout:20000});
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({code:'WORKER_STARTED',waited:true});
  });
  it('keeps update-check foreground and carries stop-board as a literal worker argument', async () => {
    const dir = await temp();
    const r = await fileCommand(shell, ['-NoProfile', '-Command', `. ${q(path.join(root, 'install/windows/lib/entry.ps1'))}; . ${q(path.join(root, 'install/windows/lib/worker.ps1'))}; if (Test-WorkerPhase 'update-check') { throw 'worker check' }; if (!(Test-WorkerPhase 'advance')) { throw 'missing advance' }; $encoded=Get-WorkerEncodedCommand 'advance' '${'a'.repeat(32)}' -StopBoard; [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($encoded))`], { cwd: dir, env: process.env, timeout: 20000 });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('$config.arguments');
  });
});

for (const shell of powershells.length ? powershells : ['unavailable']) describe.skipIf(!powershells.length)(`update staging (${shell})`, () => {
  async function fixture(mode: string) {
    const { createHash } = await import('node:crypto');
    const hash = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
    const dir = await temp(), state = path.join(dir, 'CampaignBoard'), newX = 'a'.repeat(40);
    const oldX = (mode === 'resumed' ? 'd' : 'b').repeat(40), originalX = (mode === 'resumed' ? 'b' : 'd').repeat(40);
    const release = path.join(state, 'releases', newX), old = path.join(state, 'releases', oldX);
    await fs.mkdir(release, { recursive: true }); await fs.mkdir(old);
    await fs.cp(path.join(root, 'install'), path.join(release, 'install'), { recursive: true });
    // Keep an X0 decoy too: after exchange, the protocol selects X1, not X0.
    const original = path.join(state, 'releases', originalX); await fs.mkdir(original);
    const originalManifest = '# commit ' + originalX + '\n';
    await fs.writeFile(path.join(original, 'MANIFEST.sha256'), originalManifest);
    const oldManifest = '# commit ' + oldX + '\n';
    const chain = `win-v0.1.0 ${originalX} ${hash(originalManifest)}\nwin-v0.2.0 ${oldX} ${hash(oldManifest)}\n`;
    await fs.writeFile(path.join(release, 'install/windows/predecessors.txt'), chain);
    if (mode !== 'missing') await fs.writeFile(path.join(old, 'MANIFEST.sha256'), mode === 'tampered' ? 'wrong' : oldManifest);
    const names = ['install/wsl/update.py', 'install/wsl/update.sh', 'install/windows/predecessors.txt', 'install/messages-he.json'];
    const manifest = '# commit ' + newX + '\n' + (await Promise.all(names.map(async p => hash(await fs.readFile(path.join(release, p))) + '  ' + p + '\n'))).join('');
    await fs.writeFile(path.join(release, 'MANIFEST.sha256'), manifest);
    await fs.writeFile(path.join(state, 'current.json'), JSON.stringify({ commit: newX, zipSha256: 'c'.repeat(64), manifestSha256: hash(manifest) }));
    await fs.writeFile(path.join(state, 'source.json'), JSON.stringify({ commit: newX, repository: 'example/board' }));
    const mock = `$ErrorActionPreference='Stop'
$env:CAMPAIGN_BOARD_TEST='1'; $env:CAMPAIGN_BOARD_LOCALAPPDATA=${q(dir)}
. ${q(path.join(root, 'install/windows/lib/native.ps1'))}
. ${q(path.join(root, 'install/windows/lib/entry.ps1'))}
. ${q(path.join(root, 'install/windows/lib/phases.ps1'))}
function Resolve-PhaseName { return @{ Name='board'; Result=$null } }
function Confirm-PhaseOwner { return (New-PhaseResult 'ok' 'USER_OURS') }
function Resolve-WslHome { return @{ Success=$true; Home='/home/board' } }
function Invoke-Wsl {
  param([string]$User, [Alias('Home')][string]$LinuxHome, [string[]]$Arguments, [byte[]]$Stdin, [int]$TimeoutMs)
  if ($null -eq $Stdin) { $Stdin = @() }
  [IO.File]::AppendAllText(${q(path.join(dir, 'calls'))}, ((@{ user=$User; home=$LinuxHome; args=$Arguments; stdin=[Convert]::ToBase64String($Stdin); timeout=$TimeoutMs } | ConvertTo-Json -Compress) + [Environment]::NewLine))
  $text=''
  if ($Arguments[0] -ceq '/usr/bin/python3') {
    $text=if ($Arguments -ccontains '/home/board/.campaign-board-upd-tmp-Abcd1234') { if ($Arguments.Count -eq 5) { '1:2' } else { 'REMOVED' } } elseif ($Arguments -ccontains 'check') { '@@board step=update-check status=ok code=UPDATE_AVAILABLE' } else { '@@board step=update-check status=ok code=UPDATE_SOURCE oldX=${oldX}' }
  } elseif ($Arguments[0] -ceq '/usr/bin/mktemp') { $text='/home/board/.campaign-board-upd-tmp-Abcd1234' }
  elseif ($Arguments[0] -ceq '/usr/bin/bash') { $text='@@board step=advance status=ok code=UPDATE_ADVANCED' }
  return @{ Code=''; TimedOut=$false; StdoutTruncated=$false; ExitCode=0; Stdout=$text; Stderr='@@diag update reason=socket-orphan pid=0 comm=unknown inode=0' }
}
function Copy-WslUserBytes {
 param([string]$User, [string]$LinuxHome, [string]$Target, [byte[]]$Bytes, [int]$TimeoutMs)
 [IO.File]::AppendAllText(${q(path.join(dir, 'copies'))}, ((@{user=$User;home=$LinuxHome;target=$Target;bytes=[Convert]::ToBase64String($Bytes)} | ConvertTo-Json -Compress) + [Environment]::NewLine))
 return $true
}
`;
    return { dir, mock, oldManifest, chain };
  }
  it.each(['valid', 'resumed', 'missing', 'tampered'])('authenticates the old manifest before staging (%s)', async mode => {
    const f = await fixture(mode);
    const r = await fileCommand(shell, ['-NoProfile', '-Command', f.mock + "Invoke-PhaseUpdate -Operation advance -StopBoard | ConvertTo-Json -Compress"], { cwd: f.dir, env: process.env, timeout: 20000 });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout).Code).toBe(['valid', 'resumed'].includes(mode) ? 'UPDATE_ADVANCED' : 'UPDATE_UNKNOWN');
    const calls = (await fs.readFile(path.join(f.dir, 'calls'), 'utf8')).trim().split('\n').map(s => JSON.parse(s));
    if (!['valid', 'resumed'].includes(mode)) { expect(calls).toHaveLength(1); await expect(fs.stat(path.join(f.dir, 'copies'))).rejects.toThrow(); return; }
    const copies = (await fs.readFile(path.join(f.dir, 'copies'), 'utf8')).trim().split('\n').map(s => JSON.parse(s));
    expect(copies).toHaveLength(6);
    for (const c of copies) { expect(c.user).toBe('board'); expect(c.target).toMatch(/^\/home\/board\/\.campaign-board-upd-tmp-Abcd1234\//); }
    expect(Buffer.from(copies.find(c => c.target.endsWith('/OLD-MANIFEST.sha256')).bytes, 'base64').toString()).toBe(f.oldManifest);
    expect(await fs.readFile(path.join(f.dir, 'CampaignBoard/advance.stderr.log'), 'utf8')).toContain('@@diag update reason=socket-orphan');
    const advance = calls.find(c => c.args[0] === '/usr/bin/bash');
    expect(advance.args.at(-1)).toBe('--stop-board');
    expect(calls.at(-1).args).toContain('/home/board/.campaign-board-upd-tmp-Abcd1234');
    expect(Buffer.from(calls.at(-1).stdin, 'base64').toString()).toContain('os.unlink');
    expect(advance.args.slice(0, 4)).toEqual(['/usr/bin/bash', '--norc', '/home/board/.campaign-board-upd-tmp-Abcd1234/update.sh', 'advance']);
  });
  it.each(['clear', 'capture', 'both'])('preserves advance success when diagnostic log writes fail (%s)', async failure => {
    const f = await fixture('valid');
    const source = f.mock + `
$script:originalWriteAtomic = (Get-Command Write-AtomicUtf8).ScriptBlock
$script:logWrites = 0
function Write-AtomicUtf8 {
 param([string]$Path, [string]$Text, [switch]$AllowAclFallback)
 if ($Path.EndsWith('advance.stderr.log')) {
   $script:logWrites++
   if ('${failure}' -eq 'both' -or ('${failure}' -eq 'clear' -and $script:logWrites -eq 1) -or ('${failure}' -eq 'capture' -and $script:logWrites -eq 2)) { throw [IO.IOException]::new('log unavailable') }
 }
 & $script:originalWriteAtomic -Path $Path -Text $Text -AllowAclFallback:$AllowAclFallback
}
$outcome = Invoke-PhaseUpdate -Operation advance
@{ outcome=$outcome; writes=$script:logWrites } | ConvertTo-Json -Compress`;
    const r = await fileCommand(shell, ['-NoProfile', '-Command', source], { cwd: f.dir, env: process.env, timeout: 20000 });
    expect(r.code, r.stderr).toBe(0);
    const actual = JSON.parse(r.stdout);
    expect(actual.outcome.Code).toBe('UPDATE_ADVANCED');
    expect(actual.writes).toBe(2);
    const calls = (await fs.readFile(path.join(f.dir, 'calls'), 'utf8')).trim().split('\n').map(s => JSON.parse(s));
    expect(calls.filter(c => c.args[0] === '/usr/bin/bash')).toHaveLength(1);
    expect(calls.at(-1).args).toContain('/home/board/.campaign-board-upd-tmp-Abcd1234');
  });
  it.each([['1', '1'], ['1', '0'], ['0', '1'], ['0', '0']])('forwards the fixed CI fault only with both gates (%s/%s)', async (test, ci) => {
    const f = await fixture('valid');
    const source = f.mock + `
function Get-EntryRoot { return ${q(path.join(f.dir, 'CampaignBoard'))} }
$env:CAMPAIGN_BOARD_TEST='${test}'; $env:CAMPAIGN_BOARD_CI_RUNNER='${ci}'; $env:CAMPAIGN_BOARD_CI_UPDATE_CRASH='after-env'
Invoke-PhaseUpdate -Operation advance | ConvertTo-Json -Compress`;
    const r = await fileCommand(shell, ['-NoProfile', '-Command', source], { cwd: f.dir, env: process.env, timeout: 20000 });
    expect(r.code, r.stderr).toBe(0);
    const calls = (await fs.readFile(path.join(f.dir, 'calls'), 'utf8')).trim().split('\n').map(s => JSON.parse(s));
    // Stage cleanup runs after advance; select the advance call itself.
    const advance = calls.filter(c => c.args.some((a: string) => a.endsWith('/update.sh')));
    expect(advance).toHaveLength(1);
    const args = advance[0].args;
    if (test === '1' && ci === '1') expect(args.slice(0, 5)).toEqual(['/usr/bin/env', 'CAMPAIGN_BOARD_TEST=1', 'CAMPAIGN_BOARD_CI_RUNNER=1', 'CAMPAIGN_BOARD_CI_UPDATE_CRASH=after-env', '/usr/bin/bash']);
    else { expect(args[0]).toBe('/usr/bin/bash'); expect(args.join(' ')).not.toContain('CAMPAIGN_BOARD_'); }
  });
  it('executes update-check from authenticated stdin without staging or writing', async () => {
    const f = await fixture('valid');
    const r = await fileCommand(shell, ['-NoProfile', '-Command', f.mock + "Invoke-PhaseUpdate -Operation check | ConvertTo-Json -Compress"], { cwd: f.dir, env: process.env, timeout: 20000 });
    expect(r.code, r.stderr).toBe(0); expect(JSON.parse(r.stdout).Code).toBe('UPDATE_AVAILABLE');
    const calls = (await fs.readFile(path.join(f.dir, 'calls'), 'utf8')).trim().split('\n').map(s => JSON.parse(s));
    expect(calls).toHaveLength(1);
    expect(calls[0].args.slice(0, 5)).toEqual(['/usr/bin/python3', '-I', '-S', '-', 'check']);
    expect(Buffer.from(calls[0].stdin, 'base64')).toEqual(await fs.readFile('install/wsl/update.py'));
    expect(Buffer.from(calls[0].args.at(-1), 'base64').toString()).toBe(f.chain);
    await expect(fs.stat(path.join(f.dir, 'copies'))).rejects.toThrow();
  });
  it('preserves doctor warning through a worker terminal record without failing doctor', async () => {
    const f = await fixture('valid');
    const r = await fileCommand(shell, ['-NoProfile', '-Command', f.mock + `
. ${q(path.join(root, 'install/windows/lib/worker.ps1'))}
$r=Convert-PhaseResult @{ Code=''; TimedOut=$false; StdoutTruncated=$false; ExitCode=0; Stdout="@@warning code=UPDATE_JOURNAL\n@@board step=doctor status=ok code=DOCTOR_OK" } 'doctor'
$record=New-WorkerResult 'doctor' '${'a'.repeat(32)}' $r.Status $r.Code $r.ExitCode -UpdateWarning:$r.UpdateWarning
ConvertTo-WorkerResult $record 'doctor' '${'a'.repeat(32)}' | ConvertTo-Json -Compress`], { cwd: f.dir, env: process.env, timeout: 20000 });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ code: 'DOCTOR_OK', exitCode: 0, updateWarning: true });
  });
});

// Run the exact read-only Python HEAD/journal probe on non-Windows hosts too.
describe.skipIf(process.platform === 'win32')('Windows update HEAD probe', () => {
  it.each(['head', 'fresh', 'recover', 'swapping-before', 'swapping-after', 'superseded', 'done', 'done-mismatch', 'rolled-back', 'moving:2', 'corrupt-journal', 'git-symlink', 'head-symlink', 'symbolic-head'])('%s', async mode => {
    const dir = await temp(), live = path.join(dir, 'campaign-board');
    await fs.mkdir(path.join(live, '.git'), { recursive: true });
    await fs.mkdir(path.join(dir, '.campaign-board'));
    await fs.writeFile(path.join(live, '.git/HEAD'), 'a'.repeat(40) + '\n');
    if (mode === 'fresh') await fs.rm(live, { recursive: true });
    if (['recover', 'swapping-before', 'swapping-after', 'superseded', 'done', 'done-mismatch', 'rolled-back', 'moving:2'].includes(mode)) {
      const exchanged = ['recover', 'swapping-after', 'superseded', 'done'].includes(mode);
      const id = (await fs.stat(live)).ino;
      await fs.writeFile(path.join(dir, '.campaign-board/update-journal.json'), JSON.stringify({state:mode === 'recover' ? 'swapped' : mode.startsWith('swapping-') ? 'swapping' : mode === 'done-mismatch' ? 'done' : mode, oldX:exchanged ? 'b'.repeat(40) : 'a'.repeat(40), newX:exchanged ? 'a'.repeat(40) : 'b'.repeat(40), liveInode:exchanged ? id + 1 : id, stageInode:exchanged ? id : id + 1}));
    }
    if (mode === 'corrupt-journal') await fs.writeFile(path.join(dir, '.campaign-board/update-journal.json'), '{');
    if (mode === 'symbolic-head') await fs.writeFile(path.join(live, '.git/HEAD'), 'ref: refs/heads/main\n');
    if (mode === 'git-symlink') { await fs.rename(path.join(live, '.git'), path.join(dir, 'git')); await fs.symlink(path.join(dir, 'git'), path.join(live, '.git')); }
    if (mode === 'head-symlink') { await fs.rename(path.join(live, '.git/HEAD'), path.join(dir, 'HEAD')); await fs.symlink(path.join(dir, 'HEAD'), path.join(live, '.git/HEAD')); }
    const source = await fs.readFile('install/windows/lib/phases.ps1', 'utf8');
    const probe = source.split("$headProbe = @'\n")[1].split("\n'@")[0];
    const r = await exec('python3', ['-I', '-S', '-c', probe, dir]);
    expect(r.stderr).toBe('');
    expect(r.stdout.trim()).toBe(['head', 'recover', 'swapping-before', 'swapping-after', 'superseded', 'done', 'rolled-back', 'moving:2'].includes(mode) ? '@@board step=update-check status=ok code=UPDATE_SOURCE oldX=' + 'a'.repeat(40) : mode === 'fresh' ? 'NONE' : ['corrupt-journal', 'done-mismatch'].includes(mode) ? 'JOURNAL' : 'UNKNOWN');
  });
});

// Execute the exact staged-file cleanup, including adversarial filesystem entries.
describe.skipIf(process.platform === 'win32')('Windows advance stage cleanup', () => {
  it.each(['owned', 'partial', 'extra', 'edited', 'symlink', 'hardlink', 'replaced', 'stage-link'])('%s', async mode => {
    const dir = await temp(), stage = path.join(dir, '.campaign-board-upd-tmp-Abcd1234');
    await fs.mkdir(stage, {mode:0o700});
    const names = ['update.py', 'update.sh', 'messages-he.json', 'MANIFEST.sha256', 'OLD-MANIFEST.sha256', 'predecessors.txt'];
    const {createHash} = await import('node:crypto');
    const hashes = Object.fromEntries(names.map(name => [name, createHash('sha256').update(name).digest('hex')]));
    for (const name of names) await fs.writeFile(path.join(stage, name), name);
    const identity = await fs.stat(stage), pin = `${identity.dev}:${identity.ino}`;
    const outside = path.join(dir, 'outside'); await fs.writeFile(outside, 'keep');
    if (mode === 'partial') await fs.unlink(path.join(stage, 'update.sh'));
    if (mode === 'extra') await fs.writeFile(path.join(stage, 'buyer'), 'keep');
    if (mode === 'edited') await fs.writeFile(path.join(stage, 'update.py'), 'edited');
    if (mode === 'symlink' || mode === 'hardlink') { await fs.unlink(path.join(stage, 'update.py')); if (mode === 'symlink') await fs.symlink(outside, path.join(stage, 'update.py')); else await fs.link(outside, path.join(stage, 'update.py')); }
    if (mode === 'replaced' || mode === 'stage-link') { await fs.rename(stage, stage + '-saved'); if (mode === 'replaced') await fs.mkdir(stage, {mode:0o700}); else await fs.symlink(stage + '-saved', stage); }
    const source = await fs.readFile('install/windows/lib/phases.ps1', 'utf8');
    const probe = source.split("$cleanupProbe = @'\n")[1]?.split("\n'@")[0];
    expect(probe).toBeDefined();
    const r = await exec('python3', ['-I', '-S', '-c', probe!, stage, pin, Buffer.from(JSON.stringify(hashes)).toString('base64')]);
    expect(r.stderr).toBe('');
    expect(r.stdout.trim()).toBe(['owned', 'partial'].includes(mode) ? 'REMOVED' : 'RETAINED');
    expect(await fs.readFile(outside, 'utf8')).toBe('keep');
    if (['owned', 'partial'].includes(mode)) await expect(fs.lstat(stage)).rejects.toThrow();
    else expect(await fs.lstat(stage)).toBeDefined();
  });
});
