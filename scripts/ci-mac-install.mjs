#!/usr/bin/env node
// Disposable public hosted Mac runners only. Never a buyer installer.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validPins, summaryRow, redactTail, probeBoard, doctorWithoutLogin, doctorAllPass,
  STAND_IN_CREDENTIALS, PREVIEW_FIXTURE_SCRIPT, PREVIEW_MARKER } from './ci-windows-install.mjs';

const MINUTE = 60000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ensure = (value, code = 'CI_MAC_CHECK_FAILED') => { if (!value) throw new Error(code); };
const workerSteps = new Set(['platform', 'node', 'python', 'claude-install', 'deps', 'browser', 'configure']);
// One table for all accepted machine results, including intermediate worker results.
// PROTOCOL.md Mac sections. A clean install must actually install Claude.
export const EXPECTED = Object.freeze({
  'bootstrap-prepare': ['ok/PREPARE_OK'], 'bootstrap-save-instructions': ['ok/INSTRUCTIONS_SAVED'],
  'bootstrap-check': ['ok/CHECK_OK', 'ok/CHECK_NOTES'], 'bootstrap-clt': ['skip/CLT_PRESENT'],
  'bootstrap-clone': ['ok/CLONE_OK'],
  start: ['start/WORKER_STARTED', 'running/WORKER_RUNNING'], wait: ['running/WORKER_RUNNING'],
  platform: ['ok/PLATFORM_OK'], node: ['ok/NODE_OK', 'skip/NODE_PRESENT'],
  python: ['ok/PYTHON_OK', 'skip/PYTHON_PRESENT'],
  'claude-find': ['need-user/CLAUDE_CLI_MISSING', 'ok/CLAUDE_FOUND'],
  'claude-install': ['ok/CLAUDE_INSTALLED'], 'claude-find-installed': ['ok/CLAUDE_FOUND'],
  'claude-status': ['need-user/CLAUDE_LOGIN'], deps: ['ok/DEPS_OK', 'skip/DEPS_PRESENT'],
  browser: ['ok/BROWSER_OK', 'skip/BROWSER_PRESENT'], 'answers-ready': ['ok/ANSWERS_NONE'],
  configure: ['ok/CONFIGURE_OK', 'ok/CONFIGURE_PRESENT'], doctor: ['fail/DOCTOR_FAIL'],
  launcher: ['ok/LAUNCHER_OK', 'ok/LAUNCHER_HOME'], 'doctor-ready': ['ok/DOCTOR_OK'],
  'first-start': ['ok/FIRST_START_OK', 'need-user/FIRST_START_MANUAL'], stop: ['ok/STOP_OK'],
  'uninstall-preview': ['need-user/UNINSTALL_CONFIRM'], uninstall: ['ok/UNINSTALL_OK'],
});
export const PHASE_MINUTES = Object.freeze({ platform: 5, node: 5, python: 8, 'claude-install': 6,
  deps: 10, browser: 6, configure: 5 });
export const ANSWERS = Object.freeze({ name: 'Example Paper Kites',
  fact: 'Test workshop: \u05e1\u05d3\u05e0\u05ea \u05e2\u05e4\u05d9\u05e4\u05d5\u05e0\u05d9\u05dd.' });
const LEFT = Object.freeze({ state: 0, launcher: 0, jobs: 0, plists: 0, venv: 0, tools: 0,
  credential: 0, board: 1, business: 1 });

export function macRefusal(platform, env) {
  if (platform !== 'darwin' || env.RUNNER_ENVIRONMENT !== 'github-hosted'
    || env.GITHUB_ACTIONS !== 'true' || env.CAMPAIGN_BOARD_CI_RUNNER !== '1') return true;
  try { validPins(env); return false; } catch { return true; }
}
function absolute(value) {
  ensure(typeof value === 'string' && value.startsWith('/') && value !== '/'
    && !/[\x00-\x1f\x7f-\x9f]/.test(value) && !value.split('/').includes('..'), 'CI_MAC_PATH');
  return value;
}
export function bootstrapHash(guide) {
  const blocks = [...guide.matchAll(/<!-- BEGIN MAC ENTRY SHA256 -->\n([\s\S]*?)<!-- END MAC ENTRY SHA256 -->/g)];
  ensure(blocks.length === 1, 'CI_MAC_HASH');
  const rows = [...blocks[0][1].matchAll(/^([a-f0-9]{64})  install\/mac\/bootstrap\.sh$/gm)];
  ensure(rows.length === 1, 'CI_MAC_HASH');
  return rows[0][1];
}
export function macEnvironment(base, home) {
  // Allowlist: no test hooks, inherited auth, custom Node loaders or Git overrides.
  const keys = ['PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'USER', 'LOGNAME', 'SHELL',
    'RUNNER_TEMP', 'RUNNER_ENVIRONMENT', 'GITHUB_ACTIONS', 'GITHUB_REPOSITORY', 'GITHUB_SHA'];
  return { ...Object.fromEntries(keys.filter(key => base[key] !== undefined).map(key => [key, base[key]])),
    ...(home ? { HOME: absolute(home) } : {}), CAMPAIGN_BOARD_CI_RUNNER: '1',
    NEXT_TELEMETRY_DISABLED: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
}
// Windows parseProtocol deliberately rejects Mac start/attempt and nested check
// lines. Keep it unchanged and enforce the Mac grammar here instead.
export function parseMacProtocol(result, step) {
  ensure(!result.timedOut && !result.truncated, 'CI_MAC_TIMEOUT_OR_TRUNCATED');
  const lines = result.stdout.split(/\r?\n/).filter(line => line.trim());
  const machine = lines.filter(line => line.includes('@@board'));
  const nested = step === 'bootstrap-check';
  ensure(machine.length === (nested ? 2 : 1) && machine.at(-1) === lines.at(-1), 'CI_MAC_PROTOCOL');
  const parsed = machine.map(line => {
    const match = /^@@board step=([a-z0-9][a-z0-9-]{0,39}) status=(start|ok|skip|running|need-user|fail) code=([A-Z][A-Z0-9_]{0,39})(?: attempt=([a-f0-9]{32}))?$/.exec(line);
    ensure(match, 'CI_MAC_PROTOCOL');
    const [, name, status, code, attempt] = match;
    ensure((!attempt && !['start', 'running'].includes(status)) || workerSteps.has(name), 'CI_MAC_PROTOCOL');
    ensure(status !== 'start' || Boolean(attempt), 'CI_MAC_PROTOCOL');
    ensure(({ start: 0, ok: 0, skip: 0, running: 30, 'need-user': 10, fail: 20 })[status] === result.exitCode, 'CI_MAC_PROTOCOL');
    return { line, step: name, status, code, attempt, pair: `${status}/${code}` };
  });
  const last = parsed.at(-1);
  ensure(last.step === step, 'CI_MAC_PROTOCOL');
  if (nested) ensure(parsed[0].step === 'check' && parsed[0].pair === last.pair, 'CI_MAC_PROTOCOL');
  return { ...last, lines: machine };
}
export function assertLeftovers(items, emit) {
  for (const key of Object.keys(LEFT)) {
    ensure(items[key] === 0 || items[key] === 1, 'CI_MAC_LEFTOVERS');
    emit(`@@ci left-${key}=${items[key]}`);
  }
  ensure(Object.entries(LEFT).every(([key, expected]) => items[key] === expected), 'CI_MAC_LEFTOVERS');
}
export function redactMacTail(raw, home) {
  // The shared helper validates allowed home paths but deliberately retains
  // them. Job M must additionally replace the account-home spelling.
  const hidden = raw.split(/\r?\n/).map(line => /password|credential|email|organi[sz]ation|org(?:Name|Id)|account(?:Name|Id)/i.test(line)
    ? '[redacted]' : line).join('\n');
  const safe = redactTail(hidden, home);
  if (!home) return safe;
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = home.split(/[\\/]+/).map(escape).join('[\\\\/]+');
  return safe.replace(new RegExp(pattern, 'gi'), '<home>');
}
export function macDiagnosticFiles(result, previous) {
  return [...new Set([result, previous].filter(value => value && !/^(?:auth-|credential-)/.test(value.step ?? ''))
    .flatMap(value => [value.stdoutFile, value.stderrFile]).filter(Boolean))];
}

/** All effects, including the clock and diagnostics, are injected. @param {any} options */
export async function runMacInstallation({ platform, env, runner, actions, clock, emit, record, diagnose }) {
  if (macRefusal(platform, env)) { emit('@@ci mac-refused=1'); return 2; }
  const context = { ...validPins(env), deadline: clock.now() + 36 * MINUTE };
  let active = 'account', expected = 'exit=0', started = clock.now(), last, failure = 'failed', outcome = 1;
  const remaining = () => { const ms = context.deadline - clock.now(); ensure(ms > 0, 'CI_MAC_DEADLINE'); return ms; };
  const begin = (step, want) => { remaining(); active = step; expected = want; started = clock.now(); last = undefined; failure = 'failed'; };
  const report = async got => {
    await record({ step: active, expected, got, seconds: (clock.now() - started) / 1000 });
    emit(`@@ci step=${active} result=${got}`);
  };
  const action = async (name, want = 'ok') => {
    begin(name, want);
    const value = await actions(name, { ...context, timeoutMs: Math.min(remaining(), 6 * MINUTE) });
    remaining(); await report('ok'); return value;
  };
  const command = async (step, executable, args, timeoutMs, protocolStep, accepted) => {
    begin(step, accepted ? accepted.join(', ') : 'exit=0');
    last = await runner({ step, executable, args, timeoutMs: Math.min(timeoutMs, remaining()),
      env: macEnvironment(env, context.home), protocolStep });
    remaining();
    if (!protocolStep) {
      ensure(last.exitCode === 0 && !last.timedOut && !last.truncated, 'CI_MAC_COMMAND');
      await report('exit=0'); return last.stdout;
    }
    const parsed = parseMacProtocol(last, protocolStep);
    for (const line of parsed.lines) emit(line);
    failure = `unexpected/${parsed.pair}`;
    ensure(accepted.includes(parsed.pair), 'CI_MAC_UNEXPECTED_RESULT');
    failure = 'failed';
    await report(parsed.pair); return parsed;
  };
  const board = (step, args = [step], protocolStep = step, accepted = EXPECTED[step], bound = 2 * MINUTE) =>
    command(step, context.board, args, bound, protocolStep, accepted);
  const phase = async step => {
    const deadline = Math.min(context.deadline, clock.now() + PHASE_MINUTES[step] * MINUTE);
    const first = await board(`start-${step}`, ['start', step], step, EXPECTED.start, Math.min(30000, deadline - clock.now()));
    // Count as well as clock bounds makes even a broken instant-running adapter finite.
    for (let calls = 0; calls < PHASE_MINUTES[step] * 60; calls++) {
      ensure(clock.now() < deadline, 'CI_MAC_PHASE_TIMEOUT');
      const polled = await board(step, ['wait', step], step, [...EXPECTED[step], ...EXPECTED.wait],
        Math.min(120000, deadline - clock.now()));
      ensure(!first.attempt || polled.attempt === first.attempt, 'CI_MAC_ATTEMPT_CHANGED');
      if (polled.status !== 'running') return polled;
      await clock.sleep(Math.min(1000, Math.max(0, deadline - clock.now())));
    }
    throw new Error('CI_MAC_PHASE_TIMEOUT');
  };
  try {
    const account = (await command('account', '/usr/bin/id', ['-un'], 10000)).trim();
    ensure(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(account), 'CI_MAC_ACCOUNT');
    context.account = account;
    const homeText = await command('home', '/usr/bin/dscl', ['.', '-read', '/' + ['Users', account].join('/'), 'NFSHomeDirectory'], 10000);
    const matched = /^NFSHomeDirectory:\s*(\/[^\r\n]+)\s*$/.exec(homeText);
    ensure(matched, 'CI_MAC_HOME'); context.home = absolute(matched[1].trim());
    context.board = path.posix.join(context.home, 'campaign-board/board.sh');
    await action('preflight', 'fresh account board/state paths');
    context.hash = bootstrapHash(await action('guide', 'one pinned bootstrap hash'));
    context.temp = absolute((await command('temp', '/usr/bin/mktemp', ['-d'], 10000)).trim());
    await action('remember-temp');
    context.bootstrap = path.posix.join(context.temp, 'bootstrap.sh');
    await command('download', '/usr/bin/env', ['CURL_SSL_BACKEND=secure-transport', '/usr/bin/curl', '-q', '-fsS',
      '--proto', '=https', '--connect-timeout', '15', '--max-time', '120', '--retry', '0', '--max-filesize', '1048576',
      '--output', context.bootstrap, `https://raw.githubusercontent.com/${context.repository}/${context.commit}/install/mac/bootstrap.sh`], 130000);
    await action('checksum-file');
    await command('checksum', '/usr/bin/shasum', ['-a', '256', '-c', path.posix.join(context.temp, 'bootstrap.sha256')], 10000);
    for (const step of ['prepare', 'save-instructions', 'check', 'clt', 'clone']) {
      await command(`bootstrap-${step}`, '/bin/bash', [context.bootstrap, context.repository, context.commit, step],
        step === 'clone' || step === 'check' ? 10 * MINUTE : 3 * MINUTE, `bootstrap-${step}`, EXPECTED[`bootstrap-${step}`]);
    }
    await action('checkout-verified');
    for (const step of ['platform', 'node', 'python']) await phase(step);
    const found = await board('claude-find');
    if (found.code === 'CLAUDE_FOUND') { emit('@@ci claude-preinstalled=1'); await action('quarantine-claude'); }
    await phase('claude-install');
    await board('claude-find-installed', ['claude-find'], 'claude-find');
    await board('claude-status');
    await phase('deps'); await phase('browser');
    await board('answers-ready'); await action('answers'); await phase('configure');
    await board('doctor');
    const before = await action('doctor-report', 'only claude-oauth fails');
    ensure(doctorWithoutLogin(before), 'CI_MAC_DOCTOR');
    ensure(await action('python-sandbox', 'installed Python imports and allowed I/O pass; outside I/O denied') === true, 'CI_MAC_SANDBOX');
    emit('@@ci python-sandbox=pass');
    await board('launcher'); await action('inventory');
    const login = await action('stand-in-login', 'installed CLI recognizes fake Max credentials');
    emit(`@@ci stand-in-login=${login === true ? 'ok' : 'failed'}`);
    ensure(login === true, 'CI_MAC_STAND_IN');
    await board('doctor-ready', ['doctor'], 'doctor');
    const after = await action('doctor-ready-report', 'all pass or warn; OAuth and Max pass');
    ensure(doctorAllPass(after), 'CI_MAC_DOCTOR');
    const first = await board('first-start');
    const terminal = first.code === 'FIRST_START_OK' && await action('probe-terminal', 'two board HTTP 200 markers or fallback');
    if (!terminal) { await action('launch-background'); await action('probe-board', 'two board HTTP 200 markers'); }
    emit(`@@ci first-start-mode=${terminal ? 'terminal' : 'background'}`);
    await action('preview-fixture', 'landing build and two preview HTTP 200 markers');
    await action('worker-evidence', 'real launchd caller-group kill and main-worker kill recovery');
    // Evidence: the guide's stop runs under bash -x (stderr stays in a private
    // file; diagnose prints only its redacted tail when stop fails).
    await command('stop', '/bin/bash', ['-x', context.board, 'stop'], 2 * MINUTE, 'stop', EXPECTED.stop);
    await action('settle-launcher');
    await board('uninstall-preview', ['uninstall'], 'uninstall');
    await board('uninstall', ['uninstall', '--yes'], 'uninstall', EXPECTED.uninstall, 3 * MINUTE);
    await action('remove-stand-in');
    assertLeftovers(await action('leftovers', 'owned install removed; board and business kept'), emit);
    outcome = 0;
  } catch {
    // Never print exception messages: they can contain paths, auth JSON or output.
    await report(failure);
    if (active === 'stand-in-login') emit('@@ci stand-in-login=failed');
    try { await diagnose(active, last, context); } catch { emit('@@ci diagnostic=unavailable'); }
    // Stop folds every internal failure into PROTOCOL_ERROR. Evidence only: a
    // second, traced stop (the guide's command under bash -x), redacted tail.
    if (active === 'stop') {
      try { await actions('stop-trace', { ...context, timeoutMs: 120000 }); } catch { emit('@@ci stop-trace=unavailable'); }
    }
  } finally {
    try { await actions('cleanup', { ...context, timeoutMs: 90000 }); emit('@@ci cleanup=ok'); }
    catch { emit('@@ci cleanup=failed'); outcome = 1; }
  }
  return outcome;
}

async function readBounded(file, tail = false, limit = 1024 * 1024) {
  const handle = await fs.open(file, 'r');
  try {
    const size = (await handle.stat()).size, bytes = Buffer.alloc(Math.min(size, limit));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, tail ? Math.max(0, size - bytes.length) : 0);
    return { text: bytes.subarray(0, bytesRead).toString('utf8'), truncated: size > limit };
  } finally { await handle.close(); }
}
// No shell interpolation, inherited stdio or unbounded pipe buffers. Killing a
// caller session never kills a launchd worker; cleanup uses its launchd label.
export function createMacCapture(directory, baseEnv) {
  let index = 0, last;
  const capture = async spec => {
    const stem = `${Date.now()}-${String(++index).padStart(3, '0')}-${spec.step}`;
    const stdoutFile = path.join(directory, stem + '.stdout.log'), stderrFile = path.join(directory, stem + '.stderr.log');
    const out = await fs.open(stdoutFile, 'wx', 0o600), err = await fs.open(stderrFile, 'wx', 0o600);
    let timedOut = false;
    let exitCode;
    try {
      exitCode = await new Promise(resolve => {
        let timer, settled = false;
        const child = spawn(spec.executable, spec.args, { cwd: spec.cwd, env: spec.env ?? baseEnv,
          detached: true, stdio: ['ignore', out.fd, err.fd] });
        const finish = code => { if (!settled) { settled = true; clearTimeout(timer); resolve(code); } };
        child.once('error', () => finish(-1));
        child.once('exit', code => finish(code ?? -1));
        timer = setTimeout(() => {
          timedOut = true;
          try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
          finish(-1);
        }, spec.timeoutMs);
      });
    } finally { await out.close(); await err.close(); }
    const stdout = await readBounded(stdoutFile);
    last = { step: spec.step, exitCode, timedOut, stdout: stdout.text, truncated: stdout.truncated, stdoutFile, stderrFile };
    return last;
  };
  return { capture, last: () => last };
}

// Supplemental CI probes run the product's own environment initializer, pinned
// Node and doctor. A file, not bash -c: paths are positional argv, never code.
export const PROBE_SHELL = `#!/bin/bash
set -eu
cb_board_root=$1
source "$cb_board_root/install/mac/finish.sh"
cb_finish_init
case "$2" in
  doctor)
    cb_port=$(cb_finish_node "$cb_helper" port)
    cb_preview=$(cb_finish_node "$cb_helper" preview "$cb_board_root/.env.local")
    cb_env+=("PORT=$cb_port" "PREVIEW_PORT=$cb_preview")
    cd -- "$cb_board_root"
    cb_finish_node "$cb_board_root/scripts/doctor.mjs" --json ;;
  metadata)
    cd -- "$cb_board_root"
    cb_finish_node "$3" ;;
  python-sandbox)
    cd -- "$cb_board_root"
    cb_finish_node "$3" "$4" ;;
  preview)
    cb_preview=$(cb_finish_node "$cb_helper" preview "$cb_board_root/.env.local")
    cb_env+=("PREVIEW_PORT=$cb_preview")
    cd -- "$cb_board_root"
    cb_finish_node "$3" ;;
  *) exit 2 ;;
esac
`;
export const METADATA_SCRIPT = `import { pathToFileURL } from 'node:url';
const root = process.cwd();
const { loadRelevantEnvironment } = await import(pathToFileURL(root + '/scripts/doctor.mjs'));
const env = await loadRelevantEnvironment(root);
console.log(JSON.stringify({ node: process.execPath, claude: process.env.CAMPAIGN_COUNCIL_CLAUDE_BIN,
  data: env.CAMPAIGN_COUNCIL_DATA_DIR, profile: env.CAMPAIGN_COUNCIL_CLIENT_PROFILE }));
`;

// The product doctor currently checks Python imports and sandbox-exec presence,
// but has no python-sandbox id. This separate CI probe exercises the installed
// runtime and actual product read grants without changing the product report.
export const PYTHON_PROBE_SCRIPT = String.raw`
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
let folder;
try {
  if (process.platform !== 'darwin') throw new Error();
  const root = process.cwd();
  const { importTypeScriptModule, resolveDoctorPython } = await import(pathToFileURL(root + '/scripts/doctor.mjs'));
  const { buildMacProcessSandboxProfile } = await importTypeScriptModule(root, 'orchestrator/processSandbox');
  const { installerSandboxReads } = await importTypeScriptModule(root, 'orchestrator/installerSandboxReads');
  const python = resolveDoctorPython();
  if (!path.isAbsolute(python)) throw new Error();
  const venv = path.dirname(path.dirname(python));
  const reads = installerSandboxReads(venv);
  if (!reads.length) throw new Error();
  folder = await fs.mkdtemp(path.join(process.argv[2], 'python-sandbox-'));
  const allowed = path.join(folder, 'allowed');
  await fs.mkdir(allowed, { mode: 0o700 });
  const denied = path.join(folder, 'denied.txt');
  await fs.writeFile(denied, 'private fixture', { mode: 0o600 });
  const script = path.join(allowed, 'probe.py');
  await fs.writeFile(script, [
    'import pathlib, sys',
    'import PIL, numpy, scipy, certifi',
    'allowed, denied = map(pathlib.Path, sys.argv[1:])',
    'target = allowed / "output.txt"',
    'target.write_text("sandbox fixture")',
    'assert target.read_text() == "sandbox fixture"',
    'for operation in (lambda: denied.read_text(), lambda: denied.write_text("escaped")):',
    '    try: operation()',
    '    except PermissionError: pass',
    '    else: raise RuntimeError("sandbox boundary failed")',
    'print("CI_PYTHON_SANDBOX_OK")',
  ].join('\n'), { mode: 0o600 });
  const profile = buildMacProcessSandboxProfile(await fs.realpath(python), {
    readPaths: [venv, ...reads, allowed], writePaths: [allowed], network: 'none', workingDirectory: allowed,
  });
  // Retain the venv spelling when invoking Python so pyvenv.cfg is honored;
  // Seatbelt's executable permission uses the resolved interpreter identity.
  const passed = await new Promise(resolve => {
    let output = '', timer;
    const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, python, '-I', '-B', script, allowed, denied], {
      cwd: allowed, env: { PATH: '/usr/bin:/bin', HOME: allowed, TMPDIR: allowed }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', chunk => { if (output.length < 4096) output += chunk; process.stdout.write(chunk); });
    child.stderr.on('data', chunk => process.stderr.write(chunk));
    child.once('error', () => { clearTimeout(timer); resolve(false); });
    child.once('close', code => { clearTimeout(timer); resolve(code === 0 && output.trim() === 'CI_PYTHON_SANDBOX_OK'); });
    timer = setTimeout(() => { child.kill('SIGKILL'); resolve(false); }, 30000);
  });
  if (!passed || await fs.readFile(denied, 'utf8') !== 'private fixture') throw new Error();
} catch {
  process.exitCode = 1;
} finally {
  if (folder) await fs.rm(folder, { recursive: true, force: true });
}
`;

async function startBackground(spec, directory, env) {
  const out = await fs.open(path.join(directory, spec.step + '.stdout.log'), 'a', 0o600);
  const err = await fs.open(path.join(directory, spec.step + '.stderr.log'), 'a', 0o600);
  try {
    const child = spawn(spec.executable, spec.args, { cwd: spec.cwd, env, detached: true, stdio: ['ignore', out.fd, err.fd] });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    return child;
  } finally { await out.close(); await err.close(); }
}

/** Thin hosted-runner effects; injectable capture/request for adapter tests. */
export function createMacActions({ root, directory, env, capture, emit, request = fetch, files = fs,
  clock = { now: Date.now, sleep }, background = startBackground }) {
  const fs = files;
  const exists = async file => {
    try { await fs.lstat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
  const journalFile = path.join(directory, 'owned.json');
  let journal = {}, launcher, preview;
  const save = async () => {
    const temporary = journalFile + '.tmp';
    await fs.writeFile(temporary, JSON.stringify(journal), { mode: 0o600 });
    await fs.rename(temporary, journalFile);
  };
  const load = async () => {
    if (await exists(journalFile)) journal = JSON.parse(await fs.readFile(journalFile, 'utf8'));
  };
  const run = (step, executable, args, ctx, timeoutMs = 30000) => {
    const remaining = ctx.effectDeadline === undefined ? (ctx.timeoutMs ?? 90000) : ctx.effectDeadline - clock.now();
    ensure(remaining > 0, 'CI_MAC_ACTION_TIMEOUT');
    return capture({ step, executable, args, cwd: root, env: macEnvironment(env, ctx.home), timeoutMs: Math.min(remaining, timeoutMs) });
  };
  const checked = async (...args) => {
    const r = await run(...args);
    ensure(r.exitCode === 0 && !r.timedOut && !r.truncated); return r;
  };
  const helper = async () => {
    await fs.writeFile(path.join(directory, 'probe.sh'), PROBE_SHELL, { mode: 0o700 });
    await fs.writeFile(path.join(directory, 'metadata.mjs'), METADATA_SCRIPT, { mode: 0o600 });
  };
  const metadata = async ctx => {
    await helper();
    const r = await checked('metadata', '/bin/bash', [path.join(directory, 'probe.sh'), path.dirname(ctx.board),
      'metadata', path.join(directory, 'metadata.mjs')], ctx);
    const data = JSON.parse(r.stdout);
    absolute(data.node); absolute(data.claude);
    return data;
  };
  const security = (step, args, ctx) => run(step, '/usr/bin/security', args, ctx, 15000);
  const credentialArgs = ctx => ['-s', 'Claude Code-credentials', '-a', ctx.account];
  const auth = async ctx => {
    const r = await run('auth-status', journal.claude, ['auth', 'status', '--json'], ctx, 25000);
    if (r.exitCode !== 0 || r.timedOut || r.truncated) return false;
    try { const status = JSON.parse(r.stdout); return status.loggedIn === true && status.subscriptionType === 'max'; }
    catch { return false; }
  };
  const removeCredential = async ctx => {
    if (journal.keychain) {
      const r = await security('credential-remove', ['delete-generic-password', ...credentialArgs(ctx)], ctx);
      ensure(!r.timedOut && [0, 44].includes(r.exitCode));
      const absent = await security('credential-absent', ['find-generic-password', ...credentialArgs(ctx)], ctx);
      ensure(absent.exitCode === 44 && !absent.timedOut);
      journal.keychain = false; await save();
    }
    if (journal.credentialFile) {
      // This exact path was reserved by preflight and journaled before creation.
      await fs.rm(path.join(ctx.home, '.claude/.credentials.json'), { force: true });
      journal.credentialFile = false; await save();
    }
  };
  const boardProbe = async (ctx, budget) => {
    const deadline = clock.now() + Math.min(budget, ctx.timeoutMs);
    let count = 0, firstPort;
    while (count < 2 && clock.now() < deadline) {
      const serverFile = path.join(ctx.home, '.campaign-board/server.json');
      let state;
      try { state = JSON.parse(await fs.readFile(serverFile, 'utf8')); } catch { /* not published yet */ }
      const port = state?.port;
      if (!Number.isInteger(port) || port < 4310 || port > 4319) { await clock.sleep(250); continue; }
      ensure(state.boardRoot === path.dirname(ctx.board) && (!firstPort || firstPort === port));
      firstPort = port;
      // Reuse Job A's marker checks, but only request the product-recorded port.
      const got = await probeBoard({ request: (url, options) => {
        if (Number(new URL(url).port) !== port) return Promise.reject(new Error('CI_MAC_OTHER_PORT'));
        return request(url, options);
      }, clock, deadlineMs: Math.max(1, deadline - clock.now()), log: async rows => {
        await fs.appendFile(path.join(directory, 'board-probes.jsonl'), JSON.stringify(rows) + '\n', { mode: 0o600 });
      } });
      ensure(got === port); count++;
      if (count < 2) await clock.sleep(500);
    }
    ensure(count === 2, 'CI_MAC_BOARD_PROBE');
  };
  const stopChild = async child => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try { process.kill(-child.pid, 'SIGTERM'); } catch { return; }
    const end = clock.now() + 5000;
    while (child.exitCode === null && child.signalCode === null && clock.now() < end) await clock.sleep(100);
    if (child.exitCode === null && child.signalCode === null) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  };
  const rememberChild = async (kind, child, ctx) => {
    const r = await checked('background-identity', '/bin/ps', ['-o', 'lstart=', '-p', String(child.pid)], ctx);
    ensure(r.stdout.trim());
    journal.background ??= {};
    journal.background[kind] = { pid: child.pid, started: r.stdout.trim() }; await save();
  };
  const stopRecorded = async (kind, ctx) => {
    const entry = journal.background?.[kind];
    if (!entry) return;
    ensure(Number.isInteger(entry.pid) && entry.pid > 1 && typeof entry.started === 'string');
    const signal = async value => {
      const current = await run('background-check', '/bin/ps', ['-o', 'lstart=', '-p', String(entry.pid)], ctx);
      ensure(!current.timedOut);
      if (current.exitCode !== 0 || current.stdout.trim() !== entry.started) return false;
      await checked('background-stop', '/bin/kill', [value, '--', `-${entry.pid}`], ctx);
      return true;
    };
    if (await signal('-TERM')) { await clock.sleep(1000); await signal('-KILL'); }
    delete journal.background[kind]; await save();
  };
  return async (name, ctx) => {
    ctx = { ...ctx, effectDeadline: clock.now() + (ctx.timeoutMs ?? 90000) };
    const state = ctx.home && path.join(ctx.home, '.campaign-board');
    switch (name) {
      case 'preflight': {
        for (const file of [state, path.dirname(ctx.board), path.join(ctx.home, '.campaign-council-venv'),
          path.join(ctx.home, '.claude/.credentials.json')]) ensure(!await exists(file), 'CI_MAC_PREFLIGHT');
        const absent = await security('credential-preflight', ['find-generic-password', ...credentialArgs(ctx)], ctx);
        ensure(absent.exitCode === 44 && !absent.timedOut, 'CI_MAC_EXISTING_CREDENTIAL');
        const jobs = await checked('jobs-preflight', '/bin/launchctl', ['list'], ctx);
        ensure(!jobs.stdout.includes('il.campaign-board.'), 'CI_MAC_EXISTING_JOBS');
        journal = { home: ctx.home, account: ctx.account, board: ctx.board, owned: true };
        await save(); return;
      }
      case 'guide': return fs.readFile(path.join(root, 'INSTALL-WITH-CLAUDE.md'), 'utf8');
      case 'remember-temp': journal.temp = ctx.temp; await save(); return;
      case 'checksum-file':
        await fs.writeFile(path.join(ctx.temp, 'bootstrap.sha256'), `${ctx.hash}  ${ctx.bootstrap}\n`, { flag: 'wx', mode: 0o600 }); return;
      case 'checkout-verified': journal.verified = true; await save(); return;
      case 'answers':
        await fs.writeFile(path.join(state, 'answers.json'), JSON.stringify(ANSWERS), { flag: 'wx', mode: 0o600 }); return;
      case 'quarantine-claude': {
        const data = await metadata(ctx);
        journal.quarantine = [];
        // Also hide the standard user link if PATH resolved a different image
        // CLI. Otherwise the worker could skip installation via that fallback.
        for (const original of new Set([data.claude, path.join(ctx.home, '.local/bin/claude')])) {
          if (!await exists(original)) continue;
          const backup = original + '.job-m-backup';
          ensure(!await exists(backup));
          journal.quarantine.push({ original, backup }); await save();
          await fs.rename(original, backup);
        }
        return;
      }
      case 'doctor-report': case 'doctor-ready-report': {
        await helper();
        const r = await run(name, '/bin/bash', [path.join(directory, 'probe.sh'), path.dirname(ctx.board), 'doctor'], ctx, 100000);
        ensure(!r.timedOut && !r.truncated && r.exitCode === (name === 'doctor-report' ? 1 : 0));
        return JSON.parse(r.stdout);
      }
      case 'python-sandbox': {
        const file = path.join(directory, 'python-probe.mjs');
        await fs.writeFile(file, PYTHON_PROBE_SCRIPT, { mode: 0o600 });
        const r = await run(name, '/bin/bash', [path.join(directory, 'probe.sh'), path.dirname(ctx.board),
          'python-sandbox', file, directory], ctx, 60000);
        return r.exitCode === 0 && !r.timedOut && !r.truncated && r.stdout.trim() === 'CI_PYTHON_SANDBOX_OK';
      }
      case 'inventory': {
        const data = await metadata(ctx);
        journal.claude = data.claude;
        journal.data = absolute(data.data); journal.profile = absolute(data.profile);
        journal.profileBytes = await fs.readFile(journal.profile, 'utf8');
        journal.launcher = absolute((await fs.readFile(path.join(state, 'launcher.path'), 'utf8')).trim());
        ensure([ctx.home, path.join(ctx.home, 'Desktop')].includes(path.dirname(journal.launcher)));
        journal.labels = (await fs.readdir(path.join(state, 'launchd'))).filter(f => /^il\.campaign-board\.[a-z-]+\.[a-f0-9]{32}\.plist$/.test(f));
        await save(); return;
      }
      case 'stand-in-login': {
        // macOS default storage: generic password, service Claude Code-credentials,
        // account id -un. See https://code.claude.com/docs/en/authentication#credential-management
        // and https://github.com/anthropics/claude-code/issues/77697.
        // No -U: never overwrite an existing item. Trust only the two readers.
        journal.keychain = true;
        // Preflight reserved this absent path too: a CLI version may mirror
        // Keychain into its file fallback while probing the fake login.
        journal.credentialFile = true; await save();
        const added = await security('credential-add', ['add-generic-password', ...credentialArgs(ctx),
          '-T', '/usr/bin/security', '-T', await fs.realpath(journal.claude), '-w', STAND_IN_CREDENTIALS], ctx);
        if (added.exitCode === 0 && !added.timedOut && await auth(ctx)) return true;
        await removeCredential(ctx);
        // Current CLI supports a private-file fallback when Keychain is unavailable.
        // The installed binary, and later both product doctors, must honor it.
        await fs.mkdir(path.join(ctx.home, '.claude'), { recursive: true, mode: 0o700 });
        journal.credentialFile = true; await save();
        await fs.writeFile(path.join(ctx.home, '.claude/.credentials.json'), STAND_IN_CREDENTIALS, { flag: 'wx', mode: 0o600 });
        return auth(ctx);
      }
      case 'probe-terminal':
        try { await boardProbe(ctx, 105000); return true; } catch { return false; }
      case 'launch-background':
        launcher = await background({ step: 'launcher', executable: journal.launcher, args: [], cwd: path.dirname(ctx.board) }, directory, macEnvironment(env, ctx.home));
        await rememberChild('launcher', launcher, ctx); return;
      case 'probe-board': await boardProbe(ctx, 120000); return;
      case 'preview-fixture': {
        const file = path.join(directory, 'preview.mjs');
        await fs.writeFile(file, PREVIEW_FIXTURE_SCRIPT, { mode: 0o600 });
        preview = await background({ step: 'preview', executable: '/bin/bash',
          args: [path.join(directory, 'probe.sh'), path.dirname(ctx.board), 'preview', file], cwd: path.dirname(ctx.board) }, directory, macEnvironment(env, ctx.home));
        try {
          await rememberChild('preview', preview, ctx);
          const deadline = clock.now() + Math.min(ctx.timeoutMs, 5 * MINUTE);
          let count = 0;
          while (clock.now() < deadline && count < 2) {
            ensure(preview.exitCode === null && preview.signalCode === null);
            const log = await fs.readFile(path.join(directory, 'preview.stdout.log'), 'utf8').catch(() => '');
            const port = Number(log.match(/^@@fixture port=(\d+)$/m)?.[1]);
            if (log.includes('@@fixture ready') && port >= 1024 && port <= 65535) {
              try {
                const r = await request(`http://127.0.0.1:${port}/`, { redirect: 'error', signal: AbortSignal.timeout(Math.min(5000, Math.max(1, deadline - clock.now()))) });
                const ok = r.status === 200 && (await r.text()).includes(PREVIEW_MARKER);
                count = ok ? count + 1 : 0;
              } catch { count = 0; }
            }
            if (count < 2) await clock.sleep(500);
          }
          ensure(count === 2); emit('@@ci mac-preview=pass');
        } finally {
          await stopChild(preview);
          if (journal.background) { delete journal.background.preview; await save(); }
        }
        return;
      }
      case 'worker-evidence': {
        // Both required kill tests already exist under this opt-in. Capture the
        // test runner output privately and require a nonzero test count in JSON.
        const report = path.join(directory, 'workers.json');
        const workerTemp = path.join(directory, 'worker-temp');
        await fs.mkdir(workerTemp, { recursive: true, mode: 0o700 });
        const r = await capture({ step: name, executable: process.execPath,
          args: [path.join(root, 'node_modules/vitest/vitest.mjs'), 'run', 'tests/install/mac-worker.test.ts',
            '-t', 'real launchd', '--maxWorkers=2', '--reporter=json', '--outputFile=' + report], cwd: root,
          env: { ...macEnvironment(env, ctx.home), TMPDIR: workerTemp, CAMPAIGN_BOARD_REAL_LAUNCHD: '1' }, timeoutMs: Math.min(ctx.timeoutMs, 4 * MINUTE) });
        ensure(r.exitCode === 0 && !r.timedOut);
        const tests = JSON.parse(await fs.readFile(report, 'utf8')).testResults.flatMap(t => t.assertionResults);
        for (const title of ["survives termination of the launching shell's whole process group",
          'launchd reaps the selftest child after main-process SIGKILL, then start marks lost']) {
          ensure(tests.some(t => t.title === title && t.status === 'passed'));
        }
        emit('@@ci worker-caller-kill=pass'); emit('@@ci worker-main-kill=pass'); return;
      }
      case 'settle-launcher': {
        await stopChild(launcher);
        const deadline = Math.min(ctx.effectDeadline, clock.now() + 15000);
        while (clock.now() < deadline) {
          const processes = await checked('launcher-settle', '/bin/ps', ['-axo', 'command='], ctx);
          if (!processes.stdout.includes(journal.launcher)) return;
          await clock.sleep(250);
        }
        throw new Error('CI_MAC_LAUNCHER_EXIT');
      }
      case 'stop-trace': {
        const r = await run('stop-trace', '/bin/bash', ['-x', ctx.board, 'stop'], ctx, 120000);
        emit(`@@ci stop-trace-exit=${Number.isInteger(r.exitCode) ? r.exitCode : 'none'}`);
        for (const file of [r.stdoutFile, r.stderrFile].filter(Boolean)) {
          const raw = (await readBounded(file, true, 12288)).text;
          for (const line of redactMacTail(raw, ctx.home).split('\n')) emit('@@ci stop-trace=' + JSON.stringify(line));
        }
        return;
      }
      case 'remove-stand-in': await removeCredential(ctx); return;
      case 'leftovers': {
        const jobs = await checked('jobs-after', '/bin/launchctl', ['list'], ctx);
        const credential = await security('credential-after', ['find-generic-password', ...credentialArgs(ctx)], ctx);
        ensure(!credential.timedOut && [0, 44].includes(credential.exitCode));
        const plists = await fs.readdir(path.join(state, 'launchd')).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
        const agents = await fs.readdir(path.join(ctx.home, 'Library/LaunchAgents')).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
        return { state: Number(await exists(state)), launcher: Number(await exists(journal.launcher)),
          jobs: Number(jobs.stdout.includes('il.campaign-board.')),
          plists: Number(plists.length > 0 || agents.some(f => f.startsWith('il.campaign-board.'))),
          venv: Number(await exists(path.join(ctx.home, '.campaign-council-venv'))), tools: Number(await exists(path.join(state, 'tools'))),
          credential: Number(credential.exitCode === 0 || await exists(path.join(ctx.home, '.claude/.credentials.json'))),
          board: Number(await exists(ctx.board)), business: Number(await exists(journal.data)
            && await fs.readFile(journal.profile, 'utf8').catch(() => '') === journal.profileBytes) };
      }
      case 'cleanup': {
        await load();
        if (!journal.owned) return;
        // Works in a second process after a failed/cancelled install. Never use
        // caller HOME or reconstruct ownership from arbitrary existing files.
        const saved = { home: absolute(journal.home), account: journal.account, board: absolute(journal.board),
          timeoutMs: 30000, effectDeadline: ctx.effectDeadline };
        const errors = [];
        const attempt = async fn => { try { await fn(); } catch { errors.push(true); } };
        // Credential removal is independent of every other cleanup failure.
        await attempt(() => removeCredential(saved));
        await attempt(() => stopChild(preview));
        await attempt(() => stopRecorded('preview', saved));
        await attempt(async () => {
          if (journal.verified && await exists(path.join(saved.home, '.campaign-board'))) {
            const r = await run('cleanup-stop', saved.board, ['stop'], saved);
            ensure(r.exitCode === 0 && !r.timedOut);
          }
        });
        await attempt(() => stopChild(launcher));
        await attempt(() => stopRecorded('launcher', saved));
        await attempt(async () => {
          const folders = [path.join(saved.home, '.campaign-board/launchd')];
          const workerTemp = path.join(directory, 'worker-temp');
          for (const entry of await fs.readdir(workerTemp).catch(e => { if (e.code === 'ENOENT') return []; throw e; })) {
            if (/^mac-worker-[A-Za-z0-9]+$/.test(entry)) folders.push(path.join(workerTemp, entry, 'launchd'));
          }
          const uid = (await checked('cleanup-uid', '/usr/bin/id', ['-u'], saved)).stdout.trim();
          ensure(/^\d+$/.test(uid));
          for (const folder of folders) {
            const files = await fs.readdir(folder).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
            for (const file of files.filter(f => /^il\.campaign-board\.[a-z-]+\.[a-f0-9]{32}\.plist$/.test(f))) {
              const label = file.slice(0, -6);
              await run('cleanup-job', '/bin/launchctl', ['bootout', `gui/${uid}/${label}`], saved);
              const r = await run('cleanup-job-check', '/bin/launchctl', ['list', label], saved);
              ensure(r.exitCode !== 0 && !r.timedOut);
            }
          }
        });
        await attempt(async () => {
          for (const item of journal.quarantine ?? []) {
            if (await exists(item.backup)) {
              await fs.rm(item.original, { force: true });
              await fs.rename(item.backup, item.original);
            }
          }
        });
        await attempt(async () => { if (journal.temp) await fs.rm(journal.temp, { recursive: true, force: true }); });
        ensure(errors.length === 0, 'CI_MAC_CLEANUP'); return;
      }
      default: throw new Error('CI_MAC_ACTION');
    }
  };
}

export async function main(argv = process.argv.slice(2)) {
  const env = process.env, emit = line => process.stdout.write(line + '\n');
  if (macRefusal(process.platform, env) || !env.RUNNER_TEMP || (argv.length && (argv.length !== 1 || argv[0] !== '--cleanup'))) {
    emit('@@ci mac-refused=1'); return 2;
  }
  const directory = path.join(absolute(env.RUNNER_TEMP), 'job-m');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const { capture, last } = createMacCapture(directory, macEnvironment(env));
  const actions = createMacActions({ root: process.cwd(), directory, env, capture, emit });
  if (argv[0] === '--cleanup') {
    try { await actions('cleanup', {}); emit('@@ci cleanup=ok'); return 0; }
    catch { emit('@@ci cleanup=failed'); return 1; }
  }
  const summary = path.join(directory, 'summary.md');
  await fs.writeFile(summary, '# Mac clean installation (Job M full)\n\n| Step | Expected | Got | Seconds |\n| --- | --- | --- | --- |\n', { mode: 0o600 });
  const code = await runMacInstallation({ platform: process.platform, env, runner: capture, actions,
    clock: { now: () => performance.now(), sleep }, emit,
    record: row => fs.appendFile(summary, summaryRow(row)),
    diagnose: async (step, result, context) => {
      // Auth output is never eligible for a tail, even on a parse failure.
      if (/stand-in|credential/.test(step)) { emit('@@ci diagnostic=auth-output-withheld'); return; }
      const files = macDiagnosticFiles(result, last());
      if (context.home && workerSteps.has(step)) files.push(path.join(context.home, '.campaign-board/logs', step + '.log'));
      for (const file of new Set(files.filter(Boolean))) {
        try {
          const raw = (await readBounded(file, true, 16384)).text;
          // redactTail handles credential words, email addresses and home paths.
          // JSON-encode each physical line first to neutralize terminal controls.
          for (const line of redactMacTail(raw, context.home).split('\n')) emit('@@ci diagnostic=' + JSON.stringify(line));
        } catch { emit('@@ci diagnostic=unavailable'); }
      }
    },
  });
  process.stdout.write(await fs.readFile(summary, 'utf8'));
  return code;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => { process.exitCode = code; }).catch(() => {
    process.stderr.write('@@ci mac-driver=failed\n'); process.exitCode = 1;
  });
}
