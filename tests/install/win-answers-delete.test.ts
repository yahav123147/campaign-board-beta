import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { powershells } from './shells';

const exec = promisify(execFile);
const temporary: string[] = [];
const original = 'original private answers';
const digest = createHash('sha256').update(original).digest('hex').toUpperCase();
afterEach(async () => { await Promise.all(temporary.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true }))); });

for (const shell of powershells.length ? powershells : ['unavailable']) {
  describe.skipIf(process.platform !== 'win32' || !powershells.length)(`answers handle deletion (${shell})`, { timeout: 60000 }, () => {
    async function fixture(body: string, test = '1') {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'board-answers-delete-'));
      temporary.push(dir);
      const file = path.join(dir, 'answers.json'), replacement = path.join(dir, 'replacement.json');
      await fs.writeFile(file, original);
      await fs.writeFile(replacement, 'replacement private answers');
      const script = path.join(dir, 'test.ps1');
      await fs.writeFile(script, `$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
. $env:NATIVE_LIB
Initialize-NativeAnswers
$file = $env:ANSWERS_FILE
$replacement = $env:REPLACEMENT_FILE
${body}
`);
      const result = await exec(shell, ['-NoProfile', '-NonInteractive', '-File', script], {
        timeout: 30000,
        env: { ...process.env, CAMPAIGN_BOARD_TEST: test, NATIVE_LIB: path.resolve('install/windows/lib/native.ps1'), ANSWERS_FILE: file, REPLACEMENT_FILE: replacement, SENT_HASH: digest },
      });
      expect(result.stderr).toBe('');
      return { file, replacement, value: JSON.parse(result.stdout) };
    }

    it('deletes matching bytes through the opened handle', async () => {
      const f = await fixture('[BoardInstallAnswersV1]::DeleteIfMatches($file, $env:SENT_HASH, $null) | ConvertTo-Json');
      expect(f.value).toBe(true);
      await expect(fs.stat(f.file)).rejects.toThrow();
    });
    it('keeps a replacement whose digest differs from the sent bytes', async () => {
      const f = await fixture(`[IO.File]::Replace($replacement, $file, [NullString]::Value)
[BoardInstallAnswersV1]::DeleteIfMatches($file, $env:SENT_HASH, $null) | ConvertTo-Json`);
      expect(f.value).toBe(false);
      expect(await fs.readFile(f.file, 'utf8')).toBe('replacement private answers');
    });
    it.each(['replace', 'write', 'rename'])('blocks %s after hashing and closes without deleting either file on hook failure', async mode => {
      const operation = mode === 'replace' ? '[IO.File]::Replace($replacement, $file, [NullString]::Value)' : mode === 'write' ? '[IO.File]::WriteAllText($file, "changed")' : '[IO.File]::Move($file, "$file.moved")';
      const f = await fixture(`$script:entered = $false
$hook = [Action]{ $script:entered = $true; ${operation} }
$deleted = [BoardInstallAnswersV1]::DeleteIfMatches($file, $env:SENT_HASH, $hook)
@{ Entered = $script:entered; Deleted = $deleted; Original = [IO.File]::ReadAllText($file); Replacement = [IO.File]::ReadAllText($replacement) } | ConvertTo-Json
# Both handles must have closed: replacement can now proceed and must survive.
[IO.File]::Replace($replacement, $file, "$file.original")`);
      expect(f.value).toEqual({ Entered: true, Deleted: false, Original: original, Replacement: 'replacement private answers' });
      expect(await fs.readFile(f.file, 'utf8')).toBe('replacement private answers');
      expect(await fs.readFile(f.file + '.original', 'utf8')).toBe(original);
    });
    it('keeps answers while a writer holds a competing handle', async () => {
      const f = await fixture(`$writer = [IO.File]::Open($file, 'Open', 'Write', ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
try { [BoardInstallAnswersV1]::DeleteIfMatches($file, $env:SENT_HASH, $null) | ConvertTo-Json }
finally { $writer.Dispose() }`);
      expect(f.value).toBe(false);
      expect(await fs.readFile(f.file, 'utf8')).toBe(original);
    });
    it('does not run the after-hash hook outside test mode', async () => {
      const f = await fixture('[BoardInstallAnswersV1]::DeleteIfMatches($file, $env:SENT_HASH, [Action]{ throw "test hook ran" }) | ConvertTo-Json', '0');
      expect(f.value).toBe(true);
      await expect(fs.stat(f.file)).rejects.toThrow();
    });
    it('refuses a directory reparse point without touching its target', async () => {
      const f = await fixture(`[IO.File]::Delete($file)
$target = "$file.target"
[void][IO.Directory]::CreateDirectory($target)
[IO.File]::WriteAllText((Join-Path $target 'keep'), 'keep')
New-Item -ItemType Junction -Path $file -Target $target | Out-Null
[BoardInstallAnswersV1]::DeleteIfMatches($file, $env:SENT_HASH, $null) | ConvertTo-Json`);
      expect(f.value).toBe(false);
      expect(await fs.readFile(path.join(f.file + '.target', 'keep'), 'utf8')).toBe('keep');
      expect((await fs.lstat(f.file)).isSymbolicLink()).toBe(true);
    });
  });
}

it('uses handle deletion for both answers paths, with no path-based delete remaining', async () => {
  const phases = await fs.readFile('install/windows/lib/phases.ps1', 'utf8');
  const answers = phases.split('function Invoke-PhaseAnswersReady')[1].split('function Invoke-PhaseClaudeLogin')[0];
  expect(answers).not.toContain('[IO.File]::Delete');
  expect(answers).toContain('[BoardInstallAnswersV1]::DeleteIfMatches($answers, $sentHash, $null)');
  const native = await fs.readFile('install/windows/lib/native.ps1', 'utf8');
  expect(native).toContain('SetFileInformationByHandle');
  expect(native).toContain('GetFileInformationByHandle');
  expect(native).toContain('sha.ComputeHash(stream)');
});
