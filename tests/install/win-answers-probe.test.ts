import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true }))); });

// Execute the exact stdin script even on hosts without PowerShell or WSL.
describe.skipIf(process.platform === 'win32')('Windows owned-user answers readiness probe', () => {
  it.each(['none', 'retained', 'ready', 'busy', 'invalid', 'unsafe'])('handles %s without exposing answers or running configure', async mode => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'win-answers-probe-')); temporary.push(home);
    const board = path.join(home, 'campaign-board'), inbox = path.join(home, '.campaign-board/inbox');
    await fs.mkdir(path.join(board, 'install/lib'), { recursive: true });
    await fs.mkdir(inbox, { recursive: true });
    const source = await fs.readFile('install/windows/lib/phases.ps1', 'utf8');
    const probe = source.split("$probe = @'\n")[1].split("\n'@")[0];
    expect(probe).toBeTruthy();
    if (mode === 'retained') await fs.writeFile(path.join(inbox, 'answers.json'), 'PRIVATE ANSWERS');
    if (mode === 'unsafe') await fs.symlink(path.join(home, 'missing'), path.join(inbox, 'answers.json'));
    if (mode !== 'none') await fs.writeFile(path.join(board, '.env.local'), 'PRIVATE CONFIG');
    await fs.writeFile(path.join(board, 'install/lib/tools.sh'), 'cb_tools_node_path() { cb_node_dir="$cb_tools/node"; }\n');
    const nodeDir = path.join(home, '.campaign-board/tools/node/bin');
    await fs.mkdir(nodeDir, { recursive: true });
    await fs.writeFile(path.join(nodeDir, 'node'), `#!/bin/bash
[ "$2" = configure-present ] && [ "$4" = --read-only ] || exit 22
[ -z "\${PRIVATE_INHERITED-}" ] && [ -z "\${NODE_OPTIONS-}" ] || exit 23
printf 'PRIVATE HELPER OUTPUT\\n'
exit ${mode === 'busy' ? 10 : mode === 'invalid' ? 20 : 0}
`, { mode: 0o700 });
    const r = spawnSync('/bin/bash', ['--norc', '-p', '-s'], { cwd: home, input: probe + '\n', encoding: 'utf8', timeout: 5000,
      env: { ...process.env, PRIVATE_INHERITED: 'secret', NODE_OPTIONS: '--invalid' } });
    const code = mode === 'retained' ? 'ANSWERS_RETAINED' : mode === 'ready' ? 'CONFIGURE_READY' : mode === 'busy' ? 'CONFIGURE_BUSY' : mode === 'unsafe' ? 'ENTRY_STATE' : 'ANSWERS_NONE';
    const status = ['retained', 'ready'].includes(mode) ? 'ok' : mode === 'unsafe' ? 'fail' : 'need-user';
    expect(r.status, r.stderr).toBe(status === 'ok' ? 0 : status === 'fail' ? 20 : 10);
    expect(r.stdout).toBe(`@@board step=answers-ready status=${status} code=${code}\n`);
    expect(r.stderr).toBe('');
    if (mode === 'retained') expect(await fs.readFile(path.join(inbox, 'answers.json'), 'utf8')).toBe('PRIVATE ANSWERS');
    expect((await fs.readdir(inbox)).length).toBe(['retained', 'unsafe'].includes(mode) ? 1 : 0);
  });
});
