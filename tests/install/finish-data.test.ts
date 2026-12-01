import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

// Next.js types make NODE_ENV required on ProcessEnv; child environments here are deliberately minimal.
const asEnv = (value: Record<string, string | undefined>) => value as NodeJS.ProcessEnv;

const helper = path.resolve('install/lib/finish.mjs');
let base: string;
beforeEach(() => { base = fs.mkdtempSync(path.join(os.tmpdir(), 'finish-data-')); });
afterEach(() => fs.rmSync(base, {recursive:true,force:true}));
const run = (...args: string[]) => spawnSync(process.execPath, [helper, ...args], {encoding:'utf8',timeout:10000});

it.skipIf(process.platform === 'win32')('checks existing configuration read-only without creating locks or recovering files', () => {
  fs.mkdirSync(path.join(base, 'config'));
  fs.writeFileSync(path.join(base, 'config/clientProfile.ts'), 'export async function loadClientProfile() { return { tenant: { displayName: "saved" }, brand: { publicName: "saved", facts: ["fact"] } }; }');
  const env = path.join(base, '.env.local'), lock = path.join(base, '.campaign-board-configure.lock');
  fs.writeFileSync(env, 'CAMPAIGN_COUNCIL_CLIENT_PROFILE=profile.json\n');
  expect(run('configure-present', base, '--read-only').status).toBe(20);
  expect(fs.existsSync(lock)).toBe(false);
  fs.writeFileSync(lock, 'keep', {mode: 0o644});
  const stage = path.join(base, '.env.local.' + 'a'.repeat(32) + '.tmp');
  fs.linkSync(env, stage);
  const before = [env, stage, lock].map(file => fs.statSync(file));
  const r = run('configure-present', base, '--read-only');
  expect(r.status, r.stderr).toBe(0); expect(r.stdout + r.stderr).toBe('');
  for (const [i, file] of [env, stage, lock].entries()) {
    const after = fs.statSync(file);
    expect([after.ino, after.nlink, after.mode, after.mtimeMs, after.ctimeMs]).toEqual([before[i].ino, before[i].nlink, before[i].mode, before[i].mtimeMs, before[i].ctimeMs]);
  }
  fs.linkSync(env, path.join(base, 'unrelated'));
  expect(run('configure-present', base, '--read-only').status).toBe(20);
});

it.skipIf(process.platform === 'win32')('keeps executable sources free of user prose and prohibited installer commands', () => {
  for (const file of ['board.sh', 'install/mac/finish.sh', 'install/mac/launcher.template.sh', 'install/steps/configure.sh', 'install/lib/finish.mjs', 'install/lib/install-state.sh']) {
    const source = fs.readFileSync(file,'utf8');
    expect(source).not.toMatch(/[\u0590-\u05ff\u2013\u2014]|\bsudo\b|\bnpx\b|npm install -g/);
    if (file.endsWith('.sh')) expect(spawnSync('/bin/bash',['-n',file]).status).toBe(0);
  }
});

it('selects 4311 when a real listener owns 4310', async context => {
  const server = net.createServer();
  const error = await new Promise<NodeJS.ErrnoException | undefined>(resolve => {
    server.once('error', resolve);
    server.listen({host:'127.0.0.1',port:4310,exclusive:true}, () => resolve(undefined));
  });
  if (error) {
    if (['EPERM','EACCES','EADDRINUSE'].includes(error.code ?? '')) context.skip(`Local listener unavailable: ${error.code}`);
    throw error;
  }
  try { const r = run('port'); expect(r.status, r.stderr).toBe(0); expect(r.stdout).toBe('4311\n'); }
  finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

it('extracts only a numeric preview port and never evaluates shell contents', () => {
  const file = path.join(base,'.env.local');
  fs.writeFileSync(file, `SECRET=private\nPREVIEW_PORT="4329"\nRUN=$(touch ${base}/executed)\n`);
  expect(run('preview',file).stdout).toBe('4329\n'); expect(fs.existsSync(path.join(base,'executed'))).toBe(false);
  fs.writeFileSync(file, 'PREVIEW_PORT=4329\nPREVIEW_PORT=4330\n'); expect(run('preview',file).status).toBe(20);
  fs.writeFileSync(file, 'PREVIEW_PORT=invalid\n'); expect(run('preview',file).status).toBe(20);
});

it('keeps only distinct valid failing ids and rejects inconsistent success', () => {
  const file = path.join(base,'doctor.json');
  fs.writeFileSync(file, JSON.stringify({schema:1,ok:true,checks:[
    {id:'python-modules',status:'fail',summary:'buyer@example.com'},
    {id:'python-sandbox',status:'fail',summary:'private output'},
    {id:'python-modules',status:'fail'}, {id:'x'.repeat(41),status:'fail'}, {id:'BAD',status:'fail'},
  ]}));
  const r = run('doctor-result',file); expect(r.status).toBe(20); expect(r.stdout).toBe('python-modules\npython-sandbox\n'); expect(r.stderr).toBe('');
});

it.skipIf(process.platform === 'win32').each([
  'claude', 'cli with spaces #hash', 'cli (native) @2.1',
])('round-trips the literal Claude path %s through installed Next env', async name => {
  const cli = path.join(base, name); fs.writeFileSync(cli,'#!/bin/sh\nexit 0\n',{mode:0o700});
  const file = path.join(base,'.env.local'); fs.writeFileSync(file, 'KEEP=original\n');
  const r = run('claude-env',file,cli); expect(r.status, r.stderr).toBe(0);
  const nextEnv = path.resolve('node_modules/@next/env');
  const parsed = spawnSync(process.execPath, ['-e', 'const {loadEnvConfig}=require(process.argv[1]); const {parsedEnv}=loadEnvConfig(process.argv[2]); console.log(JSON.stringify(parsedEnv));', nextEnv, base], {encoding:'utf8',env:asEnv({PATH:process.env.PATH})});
  expect(parsed.status,parsed.stderr).toBe(0);
  expect(JSON.parse(parsed.stdout)).toMatchObject({KEEP:'original',CAMPAIGN_COUNCIL_CLAUDE_BIN:cli});
  expect(fs.readFileSync(file,'utf8')).toContain(`CAMPAIGN_COUNCIL_CLAUDE_BIN='${cli}'\n`);
  const {parseRelevantDotEnv} = await import('../../scripts/doctor.mjs');
  expect(parseRelevantDotEnv(fs.readFileSync(file,'utf8')).CAMPAIGN_COUNCIL_CLAUDE_BIN).toBe(cli);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

it.skipIf(process.platform === 'win32').each(['$', "'", '"', '`', '\\', '\n', '\r', '\t', '\x7f', '\x85'])('rejects Claude path character %j without changing the environment', char => {
  const cli=path.join(base,`cli${char}name`), file=path.join(base,'.env.local');
  fs.writeFileSync(cli,'#!/bin/sh\nexit 0\n',{mode:0o700}); fs.writeFileSync(file,'KEEP=original\n');
  expect(run('claude-env',file,cli).status).toBe(20);
  expect(fs.readFileSync(file,'utf8')).toBe('KEEP=original\n');
});
