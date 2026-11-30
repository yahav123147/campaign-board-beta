// Privacy boundary: every output key is constructed here; every value is gated.
import fs from 'node:fs';
import { claudeValue } from './finish.mjs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
const version = /^[0-9]+(\.[0-9]+){1,3}$/;
const step = /^[a-z0-9][a-z0-9-]{0,39}$/;
const status = /^(start|ok|skip|need-user|fail|running|lost)$/;
const code = /^[A-Z][A-Z0-9_]{0,39}$/;
function read(file, limit = 2097152, encoding = 'utf8') {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const s = fs.fstatSync(fd);
    if (!s.isFile() || s.size > limit || s.uid !== process.getuid()) throw new Error();
    return fs.readFileSync(fd, encoding);
  } finally { fs.closeSync(fd); }
}
function json(file) { try { return JSON.parse(read(file)); } catch { return null; } }
function directory(file) {
  const s = fs.lstatSync(file);
  if (!s.isDirectory() || s.uid !== process.getuid()) throw new Error();
}
function run(command, args, timeout = 10000, cwd) {
  return new Promise(resolve => {
    let text = '', size = 0, settled = false;
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: process.env.HOME, NEXT_TELEMETRY_DISABLED: '1' } });
    const finish = (value, stop = false) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (stop && child.exitCode === null) child.kill('SIGKILL');
      // A wrapper's descendants must not keep the output pipe or deadline alive.
      child.stdout.destroy(); child.unref(); resolve(value);
    };
    const timer = setTimeout(() => finish('', true), timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      size += Buffer.byteLength(chunk);
      if (size > 2097152) finish('', true); else text += chunk;
    });
    child.on('error', () => finish('', true));
    child.on('close', () => finish(text.trim()));
  });
}
function shellLiteral(text) {
  if (/^'[^']*'$/.test(text)) return Buffer.from(text.slice(1,-1),'latin1').toString('utf8');
  if (text.startsWith("$'") && text.endsWith("'")) {
    const body = text.slice(2,-1);
    if (/(^|[^\\])'/.test(body)) throw new Error();
    const pieces = [];
    for (let i=0;i<body.length;) {
      if (body[i] !== '\\') {
        const next = body.indexOf('\\',i), end = next < 0 ? body.length : next;
        pieces.push(Buffer.from(body.slice(i,end),'latin1')); i=end; continue;
      }
      const match = /^\\([0-7]{1,3}|x[0-9a-fA-F]{1,2}|[\\'])/.exec(body.slice(i));
      if (!match) throw new Error();
      const escape=match[1];
      pieces.push(/^[0-7x]/.test(escape) ? Buffer.from([parseInt(escape[0]==='x'?escape.slice(1):escape,escape[0]==='x'?16:8)]) : Buffer.from(escape));
      i+=match[0].length;
    }
    return Buffer.concat(pieces).toString('utf8');
  }
  let value = '';
  for (let i=0;i<text.length;i++) {
    if (text[i] === '\\') { if (++i === text.length) throw new Error(); value += text[i]; }
    else { if (/[\s$'"`;&|<>(){}]/.test(text[i])) throw new Error(); value += text[i]; }
  }
  return Buffer.from(value,'latin1').toString('utf8');
}
async function main([state, root, home, sysctl, sw, df, uvVersion]) {
  directory(state);
  const lines = [];
  const put = (key, value, pattern) => lines.push(`${key}=${typeof value === 'string' && pattern.test(value) ? value : 'unknown'}`);
  put('format', '1', /^1$/);
  put('macos', await run(sw, ['-productVersion']), version);
  const arm = await run(sysctl, ['-n', 'hw.optional.arm64']);
  put('chip', arm === '1' ? 'arm64' : arm === '0' || arm === '' ? await run(sysctl, ['-n', 'hw.machine']) : '', /^(arm64|x86_64)$/);
  const ram = await run(sysctl, ['-n', 'hw.memsize']);
  put('ram_gb', /^[0-9]{1,16}$/.test(ram) ? String(Math.floor(Number(ram) / 1073741824)) : '', /^[0-9]{1,8}$/);
  const free = (await run(df, ['-Pk', home])).split('\n')[1]?.trim().split(/\s+/)[3] ?? '';
  put('disk_free_gb', /^[0-9]{1,16}$/.test(free) ? String(Math.floor(Number(free) * 1024 / 1000000000)) : '', /^[0-9]{1,8}$/);
  put('version.node', (await run(process.execPath, ['--version'])).replace(/^v/, ''), version);
  put('version.uv', (await run(path.join(state, 'tools', `uv-${uvVersion}`, 'uv'), ['--version'])).split(/\s+/)[1], version);
  put('version.python', (await run(path.join(home, '.campaign-council-venv/bin/python'), ['--version'])).replace(/^Python /, ''), version);
  // Decode only literal Bash printf %q syntax, without evaluating shell code.
  let cli;
  try {
    const lines = read(path.join(state, 'env'),2097152,'latin1').split('\n').filter(line => line.startsWith('export CAMPAIGN_COUNCIL_CLAUDE_BIN='));
    if (lines.length !== 1) throw new Error();
    cli = shellLiteral(lines[0].slice('export CAMPAIGN_COUNCIL_CLAUDE_BIN='.length));
    claudeValue(cli);
  } catch { cli = undefined; }
  put('version.claude', cli ? (await run(cli, ['--version'])).split(/\s+/)[0] : '', version);
  const install = json(path.join(state, 'install-state.json'));
  put('release_commit', install?.releaseCommit, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
  const completed = new Set();
  if (Array.isArray(install?.completedSteps)) for (const entry of install.completedSteps.slice(0, 500)) {
    if (entry?.step === 'claude-status' || typeof entry?.step !== 'string' || !step.test(entry.step) || completed.has(entry.step)) continue;
    completed.add(entry.step);
    put(`completed.${entry.step}`, entry.completedAt, /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]Z$/);
  }
  const phases = path.join(state, 'phases');
  try {
    directory(phases);
    for (const name of fs.readdirSync(phases).sort().slice(0, 2000)) {
      const id = name.endsWith('.json') ? name.slice(0, -5) : '';
      if (!step.test(id)) continue;
      const phase = json(path.join(phases, name));
      put(`phase.${id}.status`, phase?.status, status);
      const last = typeof phase?.last === 'string' ? /^@@board step=([a-z0-9][a-z0-9-]{0,39}) status=(start|ok|skip|need-user|fail|running|lost) code=([A-Z][A-Z0-9_]{0,39})(?: attempt=[a-f0-9]{32})?$/.exec(phase.last) : null;
      put(`phase.${id}.code`, last?.[1] === id ? last[3] : '', code);
    }
  } catch { /* Interrupted installs can have no phase directory. */ }
  let doctor;
  try { doctor = JSON.parse(await run(process.execPath, [path.join(root, 'scripts/doctor.mjs'), '--json'], 90000, root)); } catch { /* no diagnostic text is retained */ }
  const checks = new Set();
  if (Array.isArray(doctor?.checks)) for (const check of doctor.checks.slice(0, 500)) {
    if (typeof check?.id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(check.id) || checks.has(check.id)) continue;
    checks.add(check.id);
    put(`doctor.${check.id}`, check.status, /^(pass|warn|fail)$/);
  }
  const folder = path.join(state, 'support');
  try { fs.mkdirSync(folder, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  directory(folder); fs.chmodSync(folder, 0o700);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const name = `board-support-${stamp}.txt`;
  const temp = path.join(folder, `.support-${randomBytes(16).toString('hex')}`);
  try {
    fs.writeFileSync(temp, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
    directory(state); directory(folder);
    fs.renameSync(temp, path.join(folder, name));
  } finally { fs.rmSync(temp, { force: true }); }
  console.log(name);
}
try { await main(process.argv.slice(2)); } catch { process.exitCode = 2; }
