import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runMacInstallation, EXPECTED, PHASE_MINUTES, bootstrapHash, parseMacProtocol,
  macEnvironment, createMacCapture, createMacActions, assertLeftovers, redactMacTail, macDiagnosticFiles, ANSWERS, PYTHON_PROBE_SCRIPT } from '../../scripts/ci-mac-install.mjs';
import { STAND_IN_CREDENTIALS } from '../../scripts/ci-windows-install.mjs';

const env = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', CAMPAIGN_BOARD_CI_RUNNER: '1',
  GITHUB_REPOSITORY: 'fixture-owner/fixture-project', GITHUB_SHA: 'a'.repeat(40), HOME: '/wrong-home' };
const home = '/fixture home/runner';
const attempt = 'b'.repeat(32);
const guide = `<!-- BEGIN MAC ENTRY SHA256 -->\n\`\`\`text\n${'c'.repeat(64)}  install/mac/bootstrap.sh\n\`\`\`\n<!-- END MAC ENTRY SHA256 -->`;
const baseline = { checks: [{ id: 'python-modules', status: 'pass' }, { id: 'claude-oauth', status: 'fail' }] };
const ready = { checks: [{ id: 'python-modules', status: 'pass' }, { id: 'claude-oauth', status: 'pass' },
  { id: 'claude-max-subscription', status: 'pass' }] };
const leftovers = { state: 0, launcher: 0, jobs: 0, plists: 0, venv: 0, tools: 0, credential: 0, board: 1, business: 1 };
const result = (step: string, pair: string, worker = false) => {
  const [status, code] = pair.split('/');
  return { stdout: `@@board step=${step} status=${status} code=${code}${worker ? ` attempt=${attempt}` : ''}\n`,
    stderr: '', exitCode: ({ start: 0, ok: 0, skip: 0, running: 30, 'need-user': 10, fail: 20 } as Record<string, number>)[status] };
};
function harness() {
  let time = 0;
  const calls: any[] = [], events: string[] = [], output: string[] = [], rows: any[] = [];
  const options = { platform: 'darwin', env,
    clock: { now: () => time, sleep: async (ms: number) => { time += ms; } },
    runner: async (spec: any): Promise<any> => {
      calls.push(spec); events.push(spec.step); time += 100;
      const stdout = ({ account: 'runner\n', home: `NFSHomeDirectory:\n ${home}\n`, temp: '/tmp/fixture bootstrap\n' } as Record<string, string>)[spec.step];
      if (stdout) return { exitCode: 0, stdout };
      if (['download', 'checksum'].includes(spec.step)) return { exitCode: 0, stdout: '' };
      if (spec.args[0] === 'start') return result(spec.protocolStep, 'start/WORKER_STARTED', true);
      const pair = EXPECTED[spec.step as keyof typeof EXPECTED][0];
      const r = result(spec.protocolStep, pair, spec.args[0] === 'wait');
      if (spec.step === 'bootstrap-check') r.stdout = result('check', pair).stdout + r.stdout;
      return r;
    },
    actions: async (name: string, _context?: any): Promise<any> => {
      events.push(name);
      if (name === 'guide') return guide;
      if (name === 'doctor-report') return baseline;
      if (name === 'doctor-ready-report') return ready;
      if (name === 'stand-in-login') return true;
      if (name === 'python-sandbox') return true;
      if (name === 'probe-terminal') return true;
      if (name === 'leftovers') return leftovers;
    },
    emit: (line: string) => output.push(line), record: async (row: any) => { rows.push(row); },
    diagnose: async () => { events.push('diagnose'); },
  };
  return { options, calls, events, output, rows };
}
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true }); });

describe('Job M full installation with injected effects', () => {
  it.each([
    ['linux', env], ['win32', env], ['darwin', { ...env, RUNNER_ENVIRONMENT: 'self-hosted' }],
    ['darwin', { ...env, GITHUB_ACTIONS: 'false' }], ['darwin', { ...env, CAMPAIGN_BOARD_CI_RUNNER: '' }],
    ['darwin', { ...env, GITHUB_SHA: 'main' }], ['darwin', { ...env, GITHUB_REPOSITORY: 'owner/..' }],
    ['darwin', { ...env, GITHUB_SHA: 'a'.repeat(40) + '\n' }],
  ])('refuses before any effects: %s %j', async (platform, environment) => {
    const h = harness();
    expect(await runMacInstallation({ ...h.options, platform, env: environment })).toBe(2);
    expect(h.events).toEqual([]);
    expect(h.output).toEqual(['@@ci mac-refused=1']);
  });

  it('follows the guide, with separate absolute argv calls and installed-checkout dependencies', async () => {
    const h = harness(); expect(await runMacInstallation(h.options)).toBe(0);
    expect(h.calls.map(c => c.step)).toEqual(['account', 'home', 'temp', 'download', 'checksum',
      'bootstrap-prepare', 'bootstrap-save-instructions', 'bootstrap-check', 'bootstrap-clt', 'bootstrap-clone',
      'start-platform', 'platform', 'start-node', 'node', 'start-python', 'python', 'claude-find',
      'start-claude-install', 'claude-install', 'claude-find-installed', 'claude-status',
      'start-deps', 'deps', 'start-browser', 'browser', 'answers-ready', 'start-configure', 'configure',
      'doctor', 'launcher', 'doctor-ready', 'first-start', 'stop', 'uninstall-preview', 'uninstall']);
    const curl = h.calls.find(c => c.step === 'download');
    expect(curl.executable).toBe('/usr/bin/env');
    expect(curl.args).toEqual(['CURL_SSL_BACKEND=secure-transport', '/usr/bin/curl', '-q', '-fsS', '--proto', '=https',
      '--connect-timeout', '15', '--max-time', '120', '--retry', '0', '--max-filesize', '1048576',
      '--output', '/tmp/fixture bootstrap/bootstrap.sh',
      `https://raw.githubusercontent.com/${env.GITHUB_REPOSITORY}/${env.GITHUB_SHA}/install/mac/bootstrap.sh`]);
    expect(h.calls.find(c => c.step === 'checksum').args).toEqual(['-a', '256', '-c', '/tmp/fixture bootstrap/bootstrap.sha256']);
    for (const call of h.calls) {
      expect(path.posix.isAbsolute(call.executable)).toBe(true);
      if (call.executable === '/bin/bash') expect(call.args).not.toContain('-c');
    }
  });

  it('keeps all product commands in the real account home and enforces finite bounds', async () => {
    const h = harness(); await runMacInstallation(h.options);
    for (const call of h.calls) {
      expect(call.timeoutMs).toBeGreaterThan(0);
      expect(call.timeoutMs).toBeLessThanOrEqual(600000);
      expect(call.env.CAMPAIGN_BOARD_TEST).toBeUndefined();
      if (call.protocolStep && !call.step.startsWith('bootstrap-')) expect(call.executable).toBe(`${home}/campaign-board/board.sh`);
    }
    expect(h.calls.some(c => c.args.includes('claude-login'))).toBe(false);
    expect(h.events.indexOf('answers')).toBeGreaterThan(h.events.indexOf('answers-ready'));
    expect(h.events.indexOf('worker-evidence')).toBeLessThan(h.events.indexOf('stop'));
    expect(h.events.slice(-3)).toEqual(['remove-stand-in', 'leftovers', 'cleanup']);
    expect(h.output).toContain('@@ci python-sandbox=pass');
    expect(h.output).toContain('@@ci stand-in-login=ok');
    expect(h.output).toContain('@@ci first-start-mode=terminal');
    expect(h.output.join('\n')).not.toContain(home);
    expect(h.output.join('\n')).not.toContain(STAND_IN_CREDENTIALS);
  });

  it('records preinstalled Claude and still requires an actual install', async () => {
    const h = harness(), run = h.options.runner;
    h.options.runner = async spec => spec.step === 'claude-find' ? result('claude-find', 'ok/CLAUDE_FOUND') : run(spec);
    expect(await runMacInstallation(h.options)).toBe(0);
    expect(h.output).toContain('@@ci claude-preinstalled=1');
    expect(h.events).toContain('quarantine-claude');
    expect(EXPECTED['claude-install']).toEqual(['ok/CLAUDE_INSTALLED']);
  });

  it.each([true, false])('uses the stored launcher if Terminal cannot serve the board: manual=%s', async manual => {
    const h = harness(), run = h.options.runner, action = h.options.actions;
    h.options.runner = async spec => spec.step === 'first-start' && manual
      ? result('first-start', 'need-user/FIRST_START_MANUAL') : run(spec);
    h.options.actions = async (name, ctx) => name === 'probe-terminal' ? false : action(name, ctx);
    expect(await runMacInstallation(h.options)).toBe(0);
    expect(h.events).toContain('launch-background');
    expect(h.events).toContain('probe-board');
    expect(h.output).toContain('@@ci first-start-mode=background');
  });

  it('bounds repeated running results even with a nonadvancing command clock', async () => {
    const h = harness(), run = h.options.runner;
    h.options.runner = async spec => spec.step === 'node' ? result('node', 'running/WORKER_RUNNING', true) : run(spec);
    expect(await runMacInstallation(h.options)).toBe(1);
    expect(h.calls.some(c => c.step === 'start-python')).toBe(false);
    expect(h.events.at(-1)).toBe('cleanup');
    expect(h.rows.at(-1).step).toBe('node');
  });

  it.each(['checksum', 'bootstrap-clone', 'deps', 'stand-in-login', 'stop', 'uninstall', 'leftovers'])('cleans up on failure of %s', async failure => {
    const h = harness(), run = h.options.runner, action = h.options.actions;
    h.options.runner = async spec => { if (spec.step === failure) throw new Error('private@example.test ' + home); return run(spec); };
    h.options.actions = async (name, ctx) => { if (name === failure) throw new Error(STAND_IN_CREDENTIALS); return action(name, ctx); };
    expect(await runMacInstallation(h.options)).toBe(1);
    expect(h.events.at(-1)).toBe('cleanup');
    expect(h.output.join('\n')).not.toMatch(/private@|accessToken|fixture home/);
    if (failure === 'stop') expect(h.events.slice(-2)).toEqual(['diagnose', 'cleanup']);
    if (failure === 'checksum') expect(h.calls.some(c => c.step === 'bootstrap-prepare')).toBe(false);
  });

  it.each([false, undefined, 'pass'])('requires actual passing sandbox evidence: %s', async status => {
    const h = harness(), action = h.options.actions;
    h.options.actions = async (name, ctx) => name === 'python-sandbox' ? status : action(name, ctx);
    expect(await runMacInstallation(h.options)).toBe(1);
    expect(h.events).not.toContain('stand-in-login');
  });

  it('fails if credential cleanup fails even after a successful install', async () => {
    const h = harness(), action = h.options.actions;
    h.options.actions = async (name, ctx) => { if (name === 'cleanup') throw new Error('cleanup failed'); return action(name, ctx); };
    expect(await runMacInstallation(h.options)).toBe(1);
  });
});

describe('Mac protocol, pins and environment', () => {
  it('reads only the single pinned bootstrap hash block', () => {
    expect(bootstrapHash(guide)).toBe('c'.repeat(64));
    expect(() => bootstrapHash(guide + guide)).toThrow();
    expect(() => bootstrapHash(guide.replace('c'.repeat(64), 'main'))).toThrow();
  });
  it('accepts exactly the nested check result and enforces agreement', () => {
    const r = result('bootstrap-check', 'ok/CHECK_NOTES');
    r.stdout = result('check', 'ok/CHECK_NOTES').stdout + r.stdout;
    expect(parseMacProtocol(r, 'bootstrap-check').pair).toBe('ok/CHECK_NOTES');
    expect(() => parseMacProtocol({ ...r, stdout: r.stdout.replace('step=check status=ok code=CHECK_NOTES', 'step=check status=ok code=CHECK_OK') }, 'bootstrap-check')).toThrow();
  });
  it.each(['', 'garbage', '@@board step=node status=ok code=NODE_OK extra=bad',
    '@@board step=node status=ok code=NODE_OK\n@@board step=node status=ok code=NODE_OK',
    '@@board step=node status=ok code=NODE_OK\ntrailing'])('rejects malformed output: %j', stdout => {
    expect(() => parseMacProtocol({ stdout, exitCode: 0 }, 'node')).toThrow();
  });
  it('checks exit codes, attempt IDs and timeouts', () => {
    expect(parseMacProtocol(result('deps', 'start/WORKER_STARTED', true), 'deps').attempt).toBe(attempt);
    expect(() => parseMacProtocol({ ...result('deps', 'running/WORKER_RUNNING', true), exitCode: 0 }, 'deps')).toThrow();
    expect(() => parseMacProtocol({ ...result('node', 'ok/NODE_OK', true), timedOut: true }, 'node')).toThrow();
  });
  it('strips hook, provider and credential overrides while keeping the CI resource flag', () => {
    const clean: Record<string, any> = macEnvironment({ ...env, CAMPAIGN_BOARD_TEST: '1', campaign_board_state_dir: '/tmp/bad',
      CLAUDE_CONFIG_DIR: '/tmp/bad', ANTHROPIC_API_KEY: 'secret', NODE_OPTIONS: '--bad' }, home);
    expect(clean.HOME).toBe(home);
    expect(clean.CAMPAIGN_BOARD_CI_RUNNER).toBe('1');
    for (const key of ['CAMPAIGN_BOARD_TEST', 'campaign_board_state_dir', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'NODE_OPTIONS']) expect(clean[key]).toBeUndefined();
  });
  it('redacts home paths as well as credentials and organization fields', () => {
    const runnerHome = '/' + ['Users', 'runner'].join('/');
    const raw = `${runnerHome}/board failed\n${runnerHome.toUpperCase()}/board failed\npassword=secret\norganization=private-company\nprivate@example.test\naccessToken=secret`;
    const safe = redactMacTail(raw, runnerHome);
    expect(safe).toContain('<home>/board failed');
    expect(safe).not.toMatch(/secret|private|runner/i);
    expect(safe.split('\n').slice(-4)).toEqual(Array(4).fill('[redacted]'));
  });
  it('never diagnoses stale auth JSON after the next command fails before capture', () => {
    expect(macDiagnosticFiles(undefined, { step: 'auth-status', stdoutFile: 'auth.json', stderrFile: 'auth.err' })).toEqual([]);
    expect(macDiagnosticFiles({ step: 'doctor', stdoutFile: 'doctor.log' },
      { step: 'credential-add', stdoutFile: 'credential.log' })).toEqual(['doctor.log']);
  });
  it.each(['\u0000', '\u0001', '\t', '\b', '\r', '\u001b', '\u007f', '\u0085', '\u009f'])('redacts secret words split by control %j', control => {
    for (const word of ['password', 'credential', 'email', 'organization', 'organisation', 'orgName', 'orgId', 'accountName', 'accountId', 'accessToken', 'Authorization']) {
      const raw = `${word.slice(0, 4)}${control}${word.slice(4)}=fixture-secret`;
      expect(redactMacTail(raw, home), JSON.stringify(raw)).toBe('[redacted]');
    }
    expect(redactMacTail(`organi${control}zation=fixture-secret`, home)).toBe('[redacted]');
    expect(redactMacTail(`progress${control} ok\nnext line`, home)).toBe('progress ok\nnext line');
  });
  it.each(['\u200b', '\u200e', '\u2060', '\u00ad', '\ufeff'])('redacts secret words split by Unicode format %j', format => {
    expect(redactMacTail(`pass${format}word: x\ne${format}mail\nordinary line`, home))
      .toBe('[redacted]\n[redacted]\nordinary line');
  });
  it('asserts every removed and intentionally kept item', () => {
    expect(() => assertLeftovers(leftovers, () => {})).not.toThrow();
    for (const key of Object.keys(leftovers)) expect(() => assertLeftovers({ ...leftovers, [key]: 1 - leftovers[key as keyof typeof leftovers] }, () => {})).toThrow();
    expect(() => assertLeftovers({}, () => {})).toThrow();
    expect(Object.values(PHASE_MINUTES).every(n => n > 0 && n <= 10)).toBe(true);
  });
});

// Memory filesystem keeps native Mac adapters testable even on Windows. All
// commands, Keychain responses, HTTP and time are fakes; no local install runs.
function adapterHarness() {
  const contents = new Map<string, string>();
  const normalize = (file: string) => file.replaceAll('\\', '/');
  const missing = () => Object.assign(new Error('missing fixture'), { code: 'ENOENT' });
  const files: any = {
    lstat: async (file: string) => { if (!contents.has(normalize(file))) throw missing(); return {}; },
    readFile: async (file: string) => { const text = contents.get(normalize(file)); if (text === undefined) throw missing(); return text; },
    writeFile: async (file: string, text: string, options: any = {}) => {
      file = normalize(file); if (options.flag === 'wx' && contents.has(file)) throw new Error('exists'); contents.set(file, text);
    },
    appendFile: async (file: string, text: string) => { file = normalize(file); contents.set(file, (contents.get(file) ?? '') + text); },
    rename: async (from: string, to: string) => { from = normalize(from); to = normalize(to); if (!contents.has(from)) throw missing(); contents.set(to, contents.get(from)!); contents.delete(from); },
    rm: async (file: string) => { contents.delete(normalize(file)); },
    mkdir: async (file: string) => { contents.set(normalize(file), ''); },
    realpath: async (file: string) => normalize(file),
    readdir: async (folder: string) => [...contents.keys()].filter(key => key.startsWith(normalize(folder) + '/'))
      .map(key => key.slice(normalize(folder).length + 1)).filter(key => !key.includes('/')),
  };
  const ctx = { home, account: 'runner', board: home + '/campaign-board/board.sh', timeoutMs: 90000 };
  const directory = '/fixture logs/job-m';
  const state = home + '/.campaign-board';
  const calls: any[] = [], output: string[] = [];
  let keychain = false, recognizeKeychain = true, time = 0;
  const capture = async (spec: any) => {
    calls.push(spec);
    const answer = (stdout = '', exitCode = 0) => ({ stdout, exitCode, timedOut: false, truncated: false });
    if (spec.executable === '/usr/bin/security') {
      if (spec.args[0] === 'find-generic-password') return answer('', keychain ? 0 : 44);
      if (spec.args[0] === 'delete-generic-password') { const was = keychain; keychain = false; return answer('', was ? 0 : 44); }
      if (spec.args[0] === 'add-generic-password') { keychain = true; return answer(); }
    }
    if (spec.step === 'metadata') return answer(JSON.stringify({ node: home + '/node/bin/node', claude: home + '/.local/bin/claude',
      data: home + '/business/data', profile: home + '/business/profile.json' }));
    if (spec.step === 'auth-status') return answer(JSON.stringify({ loggedIn: (keychain && recognizeKeychain)
      || contents.has(home + '/.claude/.credentials.json'), subscriptionType: 'max', email: 'private@example.test' }));
    if (spec.step === 'cleanup-uid') return answer('501\n');
    if (spec.step === 'doctor-report') return answer(JSON.stringify(baseline), 1);
    if (spec.step === 'doctor-ready-report') return answer(JSON.stringify(ready));
    return answer();
  };
  const options = { root: '/fixture checkout', directory, env, capture, emit: (text: string) => output.push(text), files,
    clock: { now: () => time, sleep: async (ms: number) => { time += ms; } } };
  const actions = createMacActions(options);
  const inventory = async () => {
    contents.set(state, '');
    contents.set(ctx.board, 'board');
    contents.set(home + '/business/data', '');
    contents.set(home + '/business/profile.json', '{"fixture":true}');
    contents.set(state + '/launcher.path', home + '/Desktop/Board.command\n');
    contents.set(home + '/Desktop/Board.command', 'launcher');
    await actions('inventory', ctx);
  };
  return { actions, options, ctx, calls, contents, files, output, inventory, state, directory,
    fallback: () => { recognizeKeychain = false; }, hasKeychain: () => keychain };
}

// The adapters run POSIX fake commands; Windows runners cover the pure parts.
describe.skipIf(process.platform === 'win32')('Mac effect adapters with fake native commands', () => {
  it.each(['delete', 'verify', 'throw', 'file'])('attempts both credential removals and journals each success when %s fails', async failure => {
    const h = adapterHarness();
    await h.actions('preflight', h.ctx); await h.inventory();
    await h.actions('stand-in-login', h.ctx);
    const credential = home + '/.claude/.credentials.json';
    h.contents.set(credential, STAND_IN_CREDENTIALS);
    const journalFile = h.directory + '/owned.json';
    h.contents.set(journalFile, JSON.stringify({ ...JSON.parse(h.contents.get(journalFile)!), credentialFile: true }));
    const capture = h.options.capture, rm = h.files.rm;
    let fileAttempted = false;
    h.files.rm = async (file: string) => {
      if (file.replaceAll('\\', '/') === credential) {
        fileAttempted = true;
        if (failure === 'file') throw new Error('fixture removal failure');
      }
      await rm(file);
    };
    const cleanup = createMacActions({ ...h.options, capture: async (spec: any) => {
      if (spec.step === 'credential-remove' && failure === 'throw') throw new Error('fixture Keychain failure');
      if ((spec.step === 'credential-remove' && failure === 'delete')
        || (spec.step === 'credential-absent' && failure === 'verify')) return { exitCode: 1, stdout: '' };
      return capture(spec);
    } });
    await expect(cleanup('cleanup', {})).rejects.toThrow();
    expect(fileAttempted).toBe(true);
    expect(h.contents.has(credential)).toBe(failure === 'file');
    expect(JSON.parse(h.contents.get(journalFile)!)).toMatchObject({
      keychain: failure !== 'file', credentialFile: failure === 'file',
    });
    h.files.rm = rm;
    await createMacActions(h.options)('cleanup', {});
    expect(h.hasKeychain()).toBe(false);
    expect(h.contents.has(credential)).toBe(false);
  });

  it.each([false, true])('verifies the installed CLI and removes owned stand-ins in a new cleanup process: file=%s', async fallback => {
    const h = adapterHarness();
    await h.actions('preflight', h.ctx); await h.inventory();
    if (fallback) h.fallback();
    expect(await h.actions('stand-in-login', h.ctx)).toBe(true);
    expect(h.hasKeychain()).toBe(!fallback);
    expect(h.contents.has(home + '/.claude/.credentials.json')).toBe(fallback);
    const create = h.calls.find(c => c.args[0] === 'add-generic-password');
    expect(create.args).toContain(STAND_IN_CREDENTIALS);
    expect(create.args).toContain('Claude Code-credentials');
    expect(create.args).not.toContain('-U');
    expect(h.output.join('\n')).not.toMatch(/private@|accessToken|fixture home/);
    const cleanup = createMacActions(h.options);
    await cleanup('cleanup', {});
    await cleanup('cleanup', {});
    expect(h.hasKeychain()).toBe(false);
    expect(h.contents.has(home + '/.claude/.credentials.json')).toBe(false);
  });

  it('records ownership before the credential command so cleanup can recover a failed add', async () => {
    const h = adapterHarness(); await h.actions('preflight', h.ctx); await h.inventory();
    const capture = h.options.capture;
    h.options.capture = async spec => {
      const r = await capture(spec);
      if (spec.step === 'credential-add') throw new Error('lost caller after write');
      return r;
    };
    // A separate adapter reloads the persisted journal through cleanup.
    const original = createMacActions({ ...h.options, capture: h.options.capture });
    await original('cleanup', {});
    await expect(original('stand-in-login', h.ctx)).rejects.toThrow();
    expect(h.hasKeychain()).toBe(true);
    await createMacActions(h.options)('cleanup', {});
    expect(h.hasKeychain()).toBe(false);
  });

  it.each([
    [0, 'CI_PYTHON_SANDBOX_OK\n', true], [0, '', false], [1, 'CI_PYTHON_SANDBOX_OK\n', false],
  ])('requires both sandbox exit and boundary evidence: %s %j', async (exitCode, stdout, expected) => {
    const h = adapterHarness();
    const actions = createMacActions({ ...h.options, capture: async () => ({ exitCode, stdout }) });
    expect(await actions('python-sandbox', h.ctx)).toBe(expected);
    const script = h.contents.get(h.directory + '/python-probe.mjs')!;
    expect(script).toContain('probePythonSandbox(root');
    expect(script).toContain('requireInstallerReads: true');
    expect(script).toContain('if (!result.ok) throw new Error()');
  });

  it('writes exactly the guide answers JSON and exact checksum file without interpolation', async () => {
    const h = adapterHarness();
    await h.actions('answers', h.ctx);
    expect(h.contents.get(h.state + '/answers.json')).toBe(JSON.stringify(ANSWERS));
    expect(Object.keys(JSON.parse(h.contents.get(h.state + '/answers.json')!))).toEqual(['name', 'fact']);
    expect(ANSWERS.fact).toMatch(/[\u0590-\u05ff]/);
    await h.actions('checksum-file', { ...h.ctx, temp: '/tmp/fixture space', hash: 'c'.repeat(64), bootstrap: '/tmp/fixture space/bootstrap.sh' });
    expect(h.contents.get('/tmp/fixture space/bootstrap.sha256')).toBe('c'.repeat(64) + '  /tmp/fixture space/bootstrap.sh\n');
  });

  it('requires unchanged business data and checks the actual uninstall inventory', async () => {
    const h = adapterHarness(); await h.actions('preflight', h.ctx); await h.inventory();
    h.contents.delete(h.state); h.contents.delete(h.state + '/launcher.path');
    h.contents.delete(home + '/Desktop/Board.command');
    expect(await h.actions('leftovers', h.ctx)).toEqual(leftovers);
    h.contents.set(home + '/business/profile.json', 'modified');
    expect((await h.actions('leftovers', h.ctx)).business).toBe(0);
    h.contents.set(h.state + '/tools', '');
    expect((await h.actions('leftovers', h.ctx)).tools).toBe(1);
  });

  it('probes only the state-recorded board port twice using the shared marker checks', async () => {
    const h = adapterHarness();
    h.contents.set(h.state + '/server.json', JSON.stringify({ port: 4317, boardRoot: path.dirname(h.ctx.board) }));
    const urls: string[] = [];
    const actions = createMacActions({ ...h.options, request: (async (url: string) => {
      urls.push(url);
      return { status: 200, text: async () => '<html lang="he" dir="rtl"> --font-heebo /_next/' };
    }) as any });
    expect(await actions('probe-terminal', h.ctx)).toBe(true);
    expect(urls).toEqual(['http://127.0.0.1:4317', 'http://127.0.0.1:4317']);
  });

  it('never touches an existing account installation when preflight refuses', async () => {
    const h = adapterHarness();
    h.contents.set(h.state, 'existing');
    await expect(h.actions('preflight', h.ctx)).rejects.toThrow();
    await h.actions('cleanup', {});
    expect(h.contents.get(h.state)).toBe('existing');
    expect(h.calls).toEqual([]);
  });
});

describe('Private command capture', () => {
  it('keeps stdout and stderr in files, returns no stderr and preserves argv paths', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-ci-capture-')); roots.push(root);
    const { capture } = createMacCapture(root, process.env);
    const r = await capture({ step: 'fixture', executable: process.execPath,
      args: ['-e', 'process.stdout.write(process.argv[1]); process.stderr.write("private@example.test");', 'path with spaces'], timeoutMs: 10000 });
    expect(r.stdout).toBe('path with spaces');
    expect(r.exitCode).toBe(0);
    expect(r).not.toHaveProperty('stderr');
    expect(await fs.readFile(r.stderrFile, 'utf8')).toBe('private@example.test');
    if (process.platform !== 'win32') expect((await fs.stat(r.stdoutFile)).mode & 0o777).toBe(0o600);
  });
  it('generates syntactically valid native probe JavaScript without executing it', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-ci-probe-')); roots.push(root);
    const file = path.join(root, 'probe.mjs');
    await fs.writeFile(file, PYTHON_PROBE_SCRIPT);
    const { capture } = createMacCapture(root, process.env);
    expect((await capture({ step: 'syntax', executable: process.execPath, args: ['--check', file], timeoutMs: 10000 })).exitCode).toBe(0);
  });
});

describe('Job M workflow contract', () => {
  it('uses manual public-only jobs, both architectures, exact pins and unconditional cleanup', async () => {
    // One file so workflow_dispatch on a preview ref runs both Job M jobs
    // (GitHub dispatches only workflows that already exist on the default branch).
    const whole = await fs.readFile('.github/workflows/mac-install.yml', 'utf8');
    const start = whole.indexOf('\n  mac-install:\n');
    expect(start).toBeGreaterThan(0);
    const text = whole.slice(start), old = whole.slice(0, start);
    expect(old).toContain('  mac-worker:');
    expect(old.match(/if: github\.event\.repository\.private == false/g)).toHaveLength(1);
    expect(whole).not.toMatch(/^on:[\s\S]*?(pull_request|push|schedule):/m);
    expect(whole).toContain('workflow_dispatch:');
    expect(whole).not.toMatch(/pull_request:|push:|schedule:|upload-artifact/);
    expect(old).toContain('contents: read');
    expect(text).toContain('if: github.event.repository.private == false');
    expect(text).toContain('persist-credentials: false');
    expect(text).toContain('fail-fast: false');
    expect(text).toContain('runner: [macos-15, macos-15-intel]');
    expect(text).toContain('timeout-minutes: 45');
    for (const action of old.matchAll(/uses: (actions\/[^\s]+@[a-f0-9]{40})/g)) expect(text).toContain(action[1]);
    expect(text).toContain('npm ci --ignore-scripts --no-audit --no-fund');
    expect(text).toContain('if: always()');
    expect(text).toContain('node scripts/ci-mac-install.mjs --cleanup');
    expect(text).toContain('$RUNNER_TEMP/job-m/summary.md');
    expect(text).toContain('GITHUB_STEP_SUMMARY');
    expect(text).not.toMatch(/[\u2013\u2014]/);
  });
});
