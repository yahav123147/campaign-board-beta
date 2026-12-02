import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  runInstallation, selectMode, productCommand, parseProtocol, productEnvironment, assertProductEnvironment,
  stageBootstrap, parseBootstrapTokens, fakeCurlSource, redactTail, summaryRow, WSL_CONF,
  verifyWslConf, doctorWithoutLogin, doctorAllPass, STAND_IN_CREDENTIALS, standInLoginCommand, PHASE_MINUTES, BOARD_MARKER,
  createActions, createCapture, probeBoard, diagnosticFiles,
  PRODUCT_STATUS_SCRIPT, stageProbeScript,
  PREVIEW_FIXTURE_SCRIPT, PREVIEW_MARKER, previewFixtureCommand, WORKER_TIMEOUT_MS,
} from '../../scripts/ci-windows-install.mjs';
import { validateClientArchiveContents } from '../../scripts/package-client.mjs';
import { cleanup, snapshot, temporaryRoots } from './release-fixture';
const exec = promisify(execFile);
const repository = ['fixture-owner', 'fixture-project'].join('/');
const commit = 'a'.repeat(40);
const env = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_REPOSITORY: repository,
  GITHUB_SHA: commit, CAMPAIGN_BOARD_CI_RUNNER: '1', CAMPAIGN_BOARD_TEST: '1', CAMPAIGN_BOARD_CURL_EXE: 'bad',
  campaign_board_state_dir: 'bad', USERPROFILE: 'C:\\Users\\runner' };
const successful: Record<string, string> = {
  bootstrap: 'ok/BOOT_OK', 'enable-wsl': 'running/UAC_STARTED', 'wait-enable-wsl': 'ok/WSL_ENABLED',
  distro: 'ok/DISTRO_OK', ca: 'skip/NET_CLEAN', source: 'ok/SOURCE_SAVED', 'linux-name': 'ok/LINUX_NAME_SAVED',
  provision: 'ok/WSLCONF_UPDATED', network: 'ok/NET_CLEAN', 'net-probe': 'ok/NET_OK', clone: 'ok/CLONE_OK',
  node: 'ok/NODE_OK', python: 'ok/PYTHON_OK', 'claude-install': 'ok/CLAUDE_INSTALLED',
  'claude-status': 'need-user/CLAUDE_LOGIN', deps: 'ok/DEPS_OK', browser: 'ok/BROWSER_OK',
  'answers-ready': 'need-user/ANSWERS_NONE', 'login-wait': 'ok/CLAUDE_READY', configure: 'ok/CONFIGURE_OK', doctor: 'fail/DOCTOR_FAIL', shortcut: 'ok/SHORTCUT_CREATED',
};
const native = (step: string, pair: string) => {
  const [status, code] = pair.split('/');
  return { stdout: `notice\n@@board step=${step} status=${status} code=${code}\n`, stderr: '',
    exitCode: ({ start: 0, ok: 0, skip: 0, 'need-user': 10, fail: 20, running: 30 } as Record<string, number>)[status] };
};
function harness(overrides: Record<string, string[] | undefined> = {}) {
  let time = 0, doctorCalls = 0;
  const calls: any[] = [], events: string[] = [], rows: any[] = [], output: string[] = [];
  const options = { platform: 'win32', env, clock: { now: () => time, sleep: async (ms: number) => { time += ms; } },
    runner: async (spec: any) => {
      calls.push(spec); events.push(spec.operation ? `${spec.operation}-${spec.step}` : spec.step); time += 1000;
      if (spec.operation === 'start') return native(spec.step, overrides[`start-${spec.step}`]?.shift() ?? 'start/WORKER_STARTED');
      if (spec.step.startsWith('probe-')) return { stdout: '', stderr: '', exitCode: 0 };
      return native(spec.step, overrides[spec.step]?.shift() ?? (spec.step === 'doctor' && doctorCalls++ > 0 ? 'ok/DOCTOR_OK' : successful[spec.step]));
    },
    actions: async (name: string) => {
      events.push(name);
      if (name === 'release') return { curlPrefix: 'C:\\temp\\fake-curl.mjs' };
      if (name === 'linux-user') return 'runner' as string;
    },
    emit: (line: string) => output.push(line), record: async (row: any) => { rows.push(row); },
    diagnose: async () => { events.push('diagnose'); },
  };
  return { options, calls, events, rows, output };
}
afterEach(cleanup);

describe('Job A core, with no network or Windows processes', () => {
  it.each([
    ['linux', env, 'Windows'], ['darwin', env, 'Windows'],
    ['win32', { ...env, RUNNER_ENVIRONMENT: 'self-hosted' }, 'github-hosted'],
    ['win32', { ...env, GITHUB_ACTIONS: 'false' }, 'GITHUB_ACTIONS'],
  ])('refuses unsupported execution %s %j', async (platform, environment, reason) => {
    const h = harness();
    expect(await runInstallation({ ...h.options, platform, env: environment })).toBe(2);
    expect(h.events).toEqual([]); expect(h.output.join('\n')).toContain(reason);
  });

  it('executes the required chain, configuration and checks in order, then stops the board', async () => {
    const h = harness(); expect(await runInstallation(h.options)).toBe(0);
    expect(h.events).toEqual(['preflight', 'release', 'bootstrap', 'network', 'enable-wsl', 'wait-enable-wsl', 'record-distro', 'distro', 'source',
      'seed-wslconf', 'linux-name', 'linux-user', 'start-provision', 'wait-provision', 'linux-user', 'check-wslconf', 'start-net-probe', 'wait-net-probe',
      'start-clone', 'wait-clone', 'start-node', 'wait-node', 'start-python', 'wait-python', 'start-claude-install', 'wait-claude-install', 'claude-status', 'start-deps', 'wait-deps', 'start-browser', 'wait-browser', 'answers-ready', 'answers', 'start-configure', 'wait-configure', 'answers-gone',
      'doctor-baseline', 'start-doctor', 'wait-doctor', 'doctor-diagnostics', 'doctor-report', 'onedrive-desktop', 'shortcut', 'check-shortcut', 'launch-gate',
      'stand-in-login', 'start-login-wait', 'wait-login-wait', 'doctor-baseline', 'start-doctor', 'wait-doctor', 'doctor-report', 'launch-board', 'stop-board', 'preview-fixture', 'cleanup']);
    for (const call of h.calls) {
      expect(call.timeoutMs).toBeGreaterThan(0);
      if (['network', 'shortcut'].includes(call.step)) expect(call.kind).toBe('board');
      if (call.step === 'ca') expect(call.kind).toBe('phase');
      assertProductEnvironment(call.env, call.kind);
      expect(call.env.CAMPAIGN_BOARD_TEST).toBe(call.kind === 'board' ? undefined : '1');
    }
    expect(h.rows.find(row => row.step === 'launch-gate').expected).toBe('launcher stops at the doctor gate (no login in part 1)');
    expect(h.rows.find(row => row.step === 'doctor').got).toBe('fail/DOCTOR_FAIL');
    expect(h.output.join('\n')).toContain('@@board step=bootstrap status=ok code=BOOT_OK');
  });

  it('runs filter setup before bootstrap and verifies WSL before CA, with inspected results', async () => {
    expect(selectMode(['--filter'])).toBe('filter');
    expect(() => selectMode(['--filter', '--cleanup'])).toThrow();
    const h = harness({ network: ['ok/NET_INSPECTED'], ca: ['ok/CA_IMPORTED'] });
    expect(await runInstallation({ ...h.options, mode: 'filter' })).toBe(0);
    expect(h.events.indexOf('filter-setup')).toBeLessThan(h.events.indexOf('bootstrap'));
    expect(h.events.indexOf('filter-wsl-reach')).toBeGreaterThan(h.events.indexOf('distro'));
    expect(h.events.indexOf('filter-wsl-reach')).toBeLessThan(h.events.indexOf('start-ca'));
    expect(h.events.filter(e => e === 'filter-before-phase')).toHaveLength(7);
    expect(h.events.filter(e => e === 'filter-after-phase')).toHaveLength(7);
    for (const step of ['net-probe', 'clone', 'node', 'python', 'claude-install', 'deps', 'browser']) {
      // The measurement spans the whole worker start/wait cycle.
      const index = h.events.indexOf(`start-${step}`);
      expect(h.events.slice(index - 1, index + 3)).toEqual(['filter-before-phase', `start-${step}`, `wait-${step}`, 'filter-after-phase']);
    }
    expect(h.events).toContain('stand-in-login');
    expect(h.events).toContain('launch-board');
    expect(h.events).not.toContain('preview-fixture');
    expect(h.events.at(-1)).toBe('cleanup');
  });
  it.each(['ok/NET_CLEAN', 'fail/NET_UNTRUSTED'])('keeps filter failures red and diagnosed: %s', async network => {
    const h = harness({ network: [network] });
    expect(await runInstallation({ ...h.options, mode: 'filter' })).toBe(1);
    expect(h.events.slice(-2)).toEqual(['diagnose', 'cleanup']);
    expect(h.events).not.toContain('start-ca');
  });
  it('reports the fixed bypass code and cleans up after a filtered download', async () => {
    const h = harness({ network: ['ok/NET_INSPECTED'], ca: ['ok/CA_IMPORTED'] });
    const action = h.options.actions;
    h.options.actions = async name => {
      if (name === 'filter-after-phase') throw new Error('FILTER_BYPASSED');
      return action(name);
    };
    expect(await runInstallation({ ...h.options, mode: 'filter' })).toBe(1);
    expect(h.output.join('\n')).toContain('FILTER_BYPASSED');
    expect(h.events.slice(-2)).toEqual(['diagnose', 'cleanup']);
  });

  it('uses byte-exact documented Bash-tool payloads for every product phase', async () => {
    const protocol = await fs.readFile('install/PROTOCOL.md', 'utf8');
    const start = protocol.indexOf('Use these exact invocations in the Bash tool');
    expect(start).toBeGreaterThanOrEqual(0);
    const block = protocol.slice(start).match(/```bash\n([\s\S]*?)```/);
    expect(block).not.toBeNull();
    const lines = block![1].trim().split('\n');
    expect(lines).toHaveLength(3);
    const payloads = lines.slice(1).map(line => {
      const match = /^powershell\.exe -NoProfile -ExecutionPolicy Bypass -Command '([^']*)'$/.exec(line);
      expect(match).not.toBeNull();
      return match![1];
    });
    const h = harness(); await runInstallation(h.options);
    for (const call of h.calls) {
      const tail = call.operation ? `${call.operation} ${call.step}` : call.step === 'source' ? `source ${repository} ${commit}`
        : call.step === 'shortcut' ? 'shortcut runner'
        : ['board', 'bootstrap'].includes(call.kind) || ['linux-name', 'network', 'ca'].includes(call.step)
          ? call.step : `${call.step} runner`;
      const expected = call.kind === 'bootstrap' ? payloads[0]
        : payloads[1].replace('enable-wsl', tail).replace('install/windows/board.ps1',
          call.kind === 'phase' ? 'install/windows/phase-test.ps1' : 'install/windows/board.ps1');
      expect(call.command).toBe(expected);
      expect(call.executable).toBe('powershell.exe');
      expect(call.args).toEqual(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', expected]);
      expect(call.verbatim).not.toBe(true);
    }
    expect(() => productCommand('board', 'source', [repository + "';bad", commit])).toThrow();
  });

  it.each(['', '@@board step=node status=ok code=NODE_OK\n@@board step=node status=ok code=NODE_OK',
    '@@board step=node status=ok code=NODE_OK\ngarbage', '@@board step=node status=ok code=NODE_OK extra=yes',
    '@@board step=python status=ok code=NODE_OK', ' @@board step=node status=ok code=NODE_OK'])('rejects malformed protocol %j', stdout => {
    expect(() => parseProtocol({ stdout, exitCode: 0 }, 'node')).toThrow(/PROTOCOL_ERROR/);
  });
  it('checks exit status and permits only the documented extra fields', () => {
    expect(() => parseProtocol(native('node', 'ok/NODE_OK'), 'node')).not.toThrow();
    expect(() => parseProtocol({ ...native('node', 'ok/NODE_OK'), exitCode: 10 }, 'node')).toThrow();
    expect(() => parseProtocol({ ...native('node', 'ok/NODE_OK'), timedOut: true }, 'node')).toThrow(/TIMEOUT/);
    expect(parseProtocol({ stdout: '@@board step=network status=need-user code=NET_BLOCKED hosts=example.test', exitCode: 10 }, 'network').code).toBe('NET_BLOCKED');
    expect(() => parseProtocol({ stdout: '@@board step=node status=ok code=NODE_OK hosts=example.test', exitCode: 0 }, 'node')).toThrow();
  });
  it('polls UAC and retries distro first run at most three times after the first call', async () => {
    const h = harness({ 'enable-wsl': ['running/UAC_STARTED'], 'wait-enable-wsl': ['running/WSL_INSTALLING', 'running/UAC_WAITING', 'ok/WSL_ENABLED'],
      distro: Array(4).fill('need-user/DISTRO_FIRST_RUN') });
    expect(await runInstallation(h.options)).toBe(1);
    expect(h.calls.filter(c => c.step === 'wait-enable-wsl')).toHaveLength(3);
    expect(h.calls.filter(c => c.step === 'distro')).toHaveLength(4);
    expect(h.calls.some(c => c.step === 'source')).toBe(false);
    expect(h.events.slice(-2)).toEqual(['diagnose', 'cleanup']);
  });
  it.each(['ok/WSL_ENABLED', 'skip/WSL_PRESENT'])('does not poll after final enable result %s', async pair => {
    const h = harness({ 'enable-wsl': [pair], distro: ['need-user/DISTRO_FIRST_RUN', 'ok/DISTRO_OK'] });
    expect(await runInstallation(h.options)).toBe(0);
    expect(h.calls.some(call => call.step === 'wait-enable-wsl')).toBe(false);
    expect(h.calls.filter(call => call.step === 'distro')).toHaveLength(2);
  });
  it.each(['CI_DISTRO_PREEXISTING', 'CI_PREFLIGHT_FAILED'])('stops before installation when preflight fails: %s', async code => {
    const h = harness(); const action = h.options.actions;
    h.options.actions = async name => { if (name === 'preflight') throw new Error(code); return action(name); };
    expect(await runInstallation(h.options)).toBe(1);
    expect(h.calls).toEqual([]);
    expect(h.rows.at(-1)).toMatchObject({ step: 'preflight', got: code });
    expect(h.events.at(-1)).toBe('cleanup');
  });
  it('keeps cleanup failure diagnostic only', async () => {
    const h = harness(); const action = h.options.actions;
    h.options.actions = async name => { if (name === 'cleanup') throw new Error('unavailable'); return action(name); };
    expect(await runInstallation(h.options)).toBe(0);
    expect(h.output.join('\n')).toContain('cleanup=failed');
  });
  it('bounds WSL waiting to thirty minutes including enable time', async () => {
    const h = harness({ 'enable-wsl': ['running/UAC_STARTED'], 'wait-enable-wsl': Array(10).fill('running/WSL_INSTALLING') });
    let now = 0;
    h.options.clock.now = () => now;
    const runner = h.options.runner;
    h.options.runner = async spec => {
      if (['enable-wsl', 'wait-enable-wsl'].includes(spec.step)) now += Math.min(spec.timeoutMs, 9 * 60000);
      return runner(spec);
    };
    expect(await runInstallation(h.options)).toBe(1);
    expect(now).toBeLessThanOrEqual(30 * 60000);
    expect(h.rows.at(-1).got).toContain('TIMEOUT');
  });
  it('records restart as its own red finding and stops', async () => {
    const h = harness({ 'wait-enable-wsl': ['need-user/RESTART_REQUIRED'] });
    expect(await runInstallation(h.options)).toBe(1);
    expect(h.output.join('\n')).toContain('runner cannot restart');
    expect(h.rows.find(row => row.step === 'wait-enable-wsl').got).toBe('need-user/RESTART_REQUIRED');
    expect(h.calls.some(c => c.step === 'distro')).toBe(false);
  });
  it('does not accept a logged-in Claude or a different doctor outcome', async () => {
    for (const override of [{ 'claude-status': ['ok/CLAUDE_READY'] }, { doctor: ['ok/DOCTOR_OK'] }, { doctor: ['fail/PROTOCOL_ERROR'] }]) {
      const h = harness(override); expect(await runInstallation(h.options)).toBe(1);
    }
    expect(doctorWithoutLogin({ checks: [{ id: 'claude-oauth', status: 'fail' }, { id: 'node', status: 'pass' }] })).toBe(true);
    expect(doctorWithoutLogin({ checks: [{ id: 'claude-oauth', status: 'fail' }, { id: 'node', status: 'fail' }] })).toBe(false);
    expect(doctorWithoutLogin({ checks: [] })).toBe(false);
  });
  it('removes inherited hooks case-insensitively and asserts every environment', () => {
    expect(Object.keys(productEnvironment(env, 'board')).filter(k => /^CAMPAIGN_BOARD_/i.test(k))).toEqual(['CAMPAIGN_BOARD_CI_RUNNER']);
    expect(() => assertProductEnvironment(env, 'phase')).toThrow();
    expect(() => assertProductEnvironment({ CAMPAIGN_BOARD_TEST: '1' }, 'board')).toThrow();
    expect(() => assertProductEnvironment({ CAMPAIGN_BOARD_CURL_EXE: 'node' }, 'phase')).toThrow();
  });
  it('preserves wsl.conf bytes and uses the documented timeout margins', () => {
    expect(verifyWslConf('[boot]\nsystemd=true\n' + WSL_CONF + '[user]\ndefault=runner\n', 'runner', '[boot]\nsystemd=true\n')).toBe(true);
    expect(verifyWslConf(WSL_CONF + '[user]\ndefault=runner\n', 'runner', '[boot]\nsystemd=true\n')).toBe(false);
    expect(PHASE_MINUTES).toMatchObject({ 'linux-name': 42, network: 4, 'claude-status': 4, shortcut: 17 });
  });
  it('stops and cleans up when an evidence check or launch gate fails', async () => {
    for (const failed of ['check-wslconf', 'doctor-report', 'check-shortcut', 'launch-gate']) {
      const h = harness(); const action = h.options.actions;
      h.options.actions = async name => { if (name === failed) throw new Error('CI_CHECK_FAILED'); return action(name); };
      expect(await runInstallation(h.options)).toBe(1);
      expect(h.rows.at(-1).step).toBe(failed); expect(h.events.at(-1)).toBe('cleanup');
    }
  });
});

it('substitutes exactly the three bootstrap pins and nothing else', async () => {
  const template = await fs.readFile('install/windows/bootstrap.ps1', 'utf8');
  const pins = { url: `https://github.com/${repository}/releases/download/ci-job-a/board.zip`, sha256: 'b'.repeat(64), commit };
  const staged = stageBootstrap(template, pins);
  expect(staged).toBe(template.replace('__BOARD_ZIP_URL__', pins.url).replace('__BOARD_ZIP_SHA256__', pins.sha256).replace('__BOARD_COMMIT__', commit));
  expect(() => stageBootstrap(template + '__BOARD_COMMIT__', pins)).toThrow();
  expect(() => stageBootstrap(template.replace('__BOARD_COMMIT__', ''), pins)).toThrow();
});

it.each(["'--unknown'", "'--retry', '1024'", '$dynamic', "'-q', '-q'"])(
  'refuses unknown or malformed bootstrap tokens: %s', async replacement => {
    const template = await fs.readFile('install/windows/bootstrap.ps1', 'utf8');
    expect(() => parseBootstrapTokens(template.replace("'-q'", replacement))).toThrow('CI_BOOTSTRAP_TOKENS');
    expect(() => parseBootstrapTokens('')).toThrow('CI_BOOTSTRAP_TOKENS');
    expect(() => parseBootstrapTokens(template + template)).toThrow('CI_BOOTSTRAP_TOKENS');
  },
);

it('fake curl copies only the pinned zip to a new relative -o name and refuses other input', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-test-')); temporaryRoots.push(root);
  const zip = path.join(root, 'source.zip'), script = path.join(root, 'curl.mjs');
  const url = `https://github.com/${repository}/releases/download/ci-job-a/board.zip`;
  const flags = parseBootstrapTokens(await fs.readFile('install/windows/bootstrap.ps1', 'utf8'));
  await fs.writeFile(zip, 'zip bytes'); await fs.writeFile(script, fakeCurlSource(zip, url, flags));
  await exec(process.execPath, [script, ...flags, '-o', 'board-' + 'a'.repeat(32) + '.zip.part', url], { cwd: root });
  expect(await fs.readFile(path.join(root, 'board-' + 'a'.repeat(32) + '.zip.part'), 'utf8')).toBe('zip bytes');
  for (const args of [[...flags, '-o', 'board-' + 'b'.repeat(32) + '.zip.part', url + 'bad'],
    [...flags.slice(1), '-o', 'board-' + 'b'.repeat(32) + '.zip.part', url],
    [...flags, '-o', 'board-' + 'a'.repeat(32) + '.zip.part', url], [...flags, '-o', '../escape.zip', url],
    [...flags, '-o', path.join(root, 'absolute.zip'), url], [...flags, '-o', 'source.zip', url], ['--version'], [...flags, '-o', 'x', url, 'extra']]) {
    await expect(exec(process.execPath, [script, ...args], { cwd: root })).rejects.toThrow();
  }
  expect(await fs.readFile(zip, 'utf8')).toBe('zip bytes');
});

it('captures process output privately to files and retains the native exit code', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-capture-')); temporaryRoots.push(root);
  const { capture } = createCapture(root, process.env);
  const result = await capture({ step: 'fixture', executable: process.execPath,
    args: ['-e', "process.stdout.write('fixture stdout'); process.stderr.write('fixture stderr'); process.exitCode=30"], timeoutMs: 5000 });
  expect(result.exitCode).toBe(30); expect(result.timedOut).toBe(false);
  expect(await fs.readFile(result.stdoutFile, 'utf8')).toBe('fixture stdout');
  expect(await fs.readFile(result.stderrFile, 'utf8')).toBe('fixture stderr');
});

it('uses clean real-boundary commands for root fixture, desktop verification and cleanup', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-adapters-')); temporaryRoots.push(root);
  const original = '[boot]\nsystemd=true\n';
  const calls: any[] = [];
  const capture = async (spec: any) => {
    calls.push(spec);
    return { exitCode: 0, timedOut: false, truncated: false, stdout: spec.step === 'seed-wslconf-original' ? Buffer.from(original).toString('base64')
      : spec.step === 'check-wslconf' ? Buffer.from(original + WSL_CONF + '[user]\ndefault=runner\n').toString('base64') : '' };
  };
  const actions = createActions({ root: process.cwd(), directory: root, env: { ...env, LOCALAPPDATA: root }, capture, emit: () => {} });
  await fs.writeFile(path.join(root, 'distro-registered'), 'Ubuntu-24.04\n');
  for (const action of ['seed-wslconf', 'check-wslconf', 'check-shortcut', 'cleanup']) await actions(action, { name: 'runner' });
  for (const call of calls) { assertProductEnvironment(call.env, 'board'); expect(call.env.CAMPAIGN_BOARD_TEST).toBeUndefined(); }
  expect(calls[0].args.at(-1)).toBe('if [ -f /etc/wsl.conf ]; then base64 -w0 /etc/wsl.conf; fi');
  expect(await fs.readFile(path.join(root, 'wsl-conf-original'), 'utf8')).toBe(original);
  expect(calls[1].args.at(-1)).toContain('>> /etc/wsl.conf');
  for (const call of calls) {
    expect(call.env.WSL_UTF8).toBe(call.executable === 'wsl.exe' ? '1' : undefined);
    expect(call.env.WSLENV).toBe(call.executable === 'wsl.exe' ? '' : undefined);
  }
  const verify = calls.find(call => call.step === 'check-shortcut').args.at(-1);
  expect(verify).toContain("[Environment]::GetFolderPath('Desktop')");
  expect(verify).toContain('[BoardInstallShellLinkV1]::Read($record.Path)');
  expect(verify).toContain("[Environment]::SystemDirectory) 'wsl.exe'");
  // Windows reports System32 vs system32 differently between the record and the
  // shell link (real run 46458334850): paths compare case-insensitively, the
  // arguments stay exact.
  expect(verify).toContain('$link.TargetPath -ine $record.TargetPath');
  expect(verify).toContain('$link.WorkingDirectory -ine $record.WorkingDirectory');
  expect(verify).toContain('$link.Arguments -cne $record.Arguments');
  expect(calls.at(-1).args).toEqual(['--terminate', 'Ubuntu-24.04']);
});

it.each(['empty', 'shipped', 'no-newline', 'user-section', 'bad-seed', 'bad-check'])(
  'validates shipped wsl.conf and captured base64: %s', async outcome => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-wslconf-')); temporaryRoots.push(root);
    const original = outcome === 'empty' ? '' : outcome === 'no-newline' ? '[boot]'
      : outcome === 'user-section' ? '[user]\ndefault=existing\n' : '[boot]\nsystemd=true\n';
    const calls: string[] = [], output: string[] = [];
    const actions = createActions({ root: process.cwd(), directory: root, env: { ...env, LOCALAPPDATA: root },
      emit: (line: string) => { output.push(line); }, capture: async (spec: any) => {
        calls.push(spec.step);
        const checking = spec.step === 'check-wslconf';
        const encoded = Buffer.from(checking ? original + WSL_CONF + '[user]\ndefault=runner\n' : original).toString('base64');
        return { exitCode: 0, timedOut: false, stdout: ' \r\n' + encoded
          + ((checking && outcome === 'bad-check') || (!checking && outcome === 'bad-seed') ? '!' : '') + '\r\n' };
      } });
    if (['no-newline', 'user-section', 'bad-seed'].includes(outcome)) {
      await expect(actions('seed-wslconf', {})).rejects.toThrow('CI_WSLCONF_SHIPPED');
      expect(calls).toEqual(['seed-wslconf-original']);
    } else {
      await actions('seed-wslconf', {});
      expect(output).toContain(`@@ci wslconf-shipped-bytes=${Buffer.byteLength(original)}`);
      expect(await fs.readFile(path.join(root, 'wsl-conf-original'), 'utf8')).toBe(original);
      if (outcome === 'bad-check') await expect(actions('check-wslconf', { name: 'runner' })).rejects.toThrow('CI_WSLCONF_CHANGED');
      else await expect(actions('check-wslconf', { name: 'runner' })).resolves.toBeUndefined();
    }
  },
);

it.each(['doctor-gate', 'server-started', 'early-exit', 'timeout', 'outer-timeout', 'null-exit', 'capture-error', 'missing-catalog'])(
  'checks launch-gate with private output and cleans up: %s', async outcome => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-gate-')); temporaryRoots.push(root);
    const state = path.join(root, 'CampaignBoard');
    const release = path.join(state, 'releases', commit, 'install');
    await fs.mkdir(release, { recursive: true });
    await fs.writeFile(path.join(state, 'current.json'), JSON.stringify({ commit }));
    const catalog = JSON.parse(await fs.readFile('install/messages-he.json', 'utf8'));
    const doctorText = catalog['launcher.doctor'];
    await fs.writeFile(path.join(release, 'messages-he.json'), JSON.stringify({ 'launcher.doctor': doctorText }));
    await fs.writeFile(path.join(root, 'distro-registered'), 'Ubuntu-24.04\n');
    if (outcome === 'missing-catalog') await fs.unlink(path.join(release, 'messages-he.json'));
    const calls: any[] = [], urls: string[] = [], output: string[] = [];
    const actions = createActions({ root: process.cwd(), directory: root,
      env: { ...env, LOCALAPPDATA: root }, emit: (line: string) => { output.push(line); },
      capture: async (spec: any) => {
        calls.push(spec);
        if (spec.step === 'launch-gate') {
          expect(spec.timeoutMs).toBe(360000);
          expect(spec.args.at(-1)).toMatch(/-PassThru;\s*\$null = \$p.Handle;/);
          expect(spec.args.at(-1).indexOf('$p.Handle')).toBeLessThan(spec.args.at(-1).indexOf('$p.WaitForExit'));
          expect(spec.env.WSL_UTF8).toBeUndefined(); expect(spec.env.WSLENV).toBeUndefined();
          if (outcome === 'capture-error') throw new Error('capture failed');
          expect(spec.args.at(-1)).toContain('$p.WaitForExit(300000)');
          expect(spec.args.at(-1)).toContain('-FilePath $link.TargetPath -ArgumentList $link.Arguments -WorkingDirectory $link.WorkingDirectory');
          await fs.writeFile(path.join(root, 'board.stdout.log'), outcome === 'early-exit' ? 'early failure' : doctorText);
          return { exitCode: outcome === 'timeout' ? 124 : outcome === 'null-exit' ? null : outcome === 'outer-timeout' ? -1 : 20, timedOut: outcome === 'outer-timeout', truncated: false, stdout: '' };
        }
        return { exitCode: 0, timedOut: false, stdout: '' };
      },
      request: async (url: any, options: any) => {
        urls.push(String(url));
        expect(options.redirect).toBe('manual');
        expect(options.signal).toBeInstanceOf(AbortSignal);
        if (outcome === 'server-started' && String(url).endsWith('4319')) return new Response('', { status: 503 });
        throw new Error('connection refused');
      },
    });
    const h = harness(); const fakeAction = h.options.actions;
    h.options.actions = async name => {
      if (['launch-gate', 'cleanup'].includes(name)) { await actions(name, {}); return; }
      return fakeAction(name);
    };
    expect(await runInstallation(h.options)).toBe(outcome === 'doctor-gate' ? 0 : 1);
    expect(h.rows.find(row => row.step === 'launch-gate')).toMatchObject({ step: 'launch-gate', got: outcome === 'doctor-gate' ? 'ok'
      : ['timeout', 'outer-timeout'].includes(outcome) ? 'CI_LAUNCH_TIMEOUT' : 'CI_LAUNCH_UNEXPECTED' });
    if (['doctor-gate', 'server-started'].includes(outcome)) {
      expect(urls).toEqual(Array.from({ length: 10 }, (_, i) => `http://127.0.0.1:${4310 + i}`));
    }
    expect(output.filter(line => line.startsWith('@@ci launch-gate '))).toHaveLength(1);
    expect(output.find(line => line.startsWith('@@ci launch-gate '))).toMatch(/^@@ci launch-gate exit=-?\d+ doctor-text=[01] port-answered=[01]$/);
    if (outcome === 'doctor-gate') expect(output).toContain('@@ci launch-gate exit=20 doctor-text=1 port-answered=0');
    if (outcome === 'server-started') expect(output).toContain('@@ci launch-gate exit=20 doctor-text=1 port-answered=1');
    expect(calls.at(-1).args).toEqual(['--terminate', 'Ubuntu-24.04']);
    expect([...output, ...h.output].join('\n')).not.toContain(doctorText);
  },
);

it('passes the real privacy scanner with all new deliverables', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-privacy-')); temporaryRoots.push(root);
  for (const file of ['scripts/ci-windows-install.mjs', 'tests/scripts/ci-windows-install.test.ts', '.github/workflows/windows-install.yml', 'install/PROTOCOL.md']) {
    const target = path.join(root, file); await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(file, target);
  }
  await expect(validateClientArchiveContents(root)).resolves.toBeUndefined();
});

it('renders safe summary rows and masks entire sensitive lines in only the last forty lines', () => {
  const runner = 'C:\\Users\\runner';
  const lines = [...Array.from({ length: 45 }, (_, i) => `line ${i}`), 'token abc', 'Authorization: value',
    'contact test@example.test', 'C:\\Users\\someone\\file', '/home/someone/file', '/' + 'Users' + '/someone/file', runner + '\\file'];
  const tail = redactTail(lines.join('\n'), runner);
  expect(tail.split('\n')).toHaveLength(40); expect(tail).not.toContain('line 0\n');
  expect(tail.match(/\[redacted\]/g)).toHaveLength(6); expect(tail).toContain(runner);
  expect(summaryRow({ step: 'node', expected: 'ok/NODE_OK', got: 'ok/NODE_OK', seconds: 1.25 })).toBe('| node | ok/NODE_OK | ok/NODE_OK | 1.25 |\n');
  expect(summaryRow({ step: 'x|\ny', expected: 'a', got: 'b', seconds: 0 })).not.toContain('x|\ny');
  expect(summaryRow({ step: 'wait-enable-wsl', expected: 'ok', got: 'need-user/RESTART_REQUIRED', seconds: 0 })).toContain('runner cannot restart');
});

it('probes only the ten loopback ports, requires 200 and board HTML, and bounds retries with a fake clock', async () => {
  const urls: string[] = [];
  let time = 0;
  const clock = { now: () => time, sleep: async (ms: number) => { time += ms; } };
  const html = BOARD_MARKER + '<body style="font-family: var(--font-heebo)"><script src="/_next/app.js"></script>';
  const request = async (url: string, options: any) => {
    urls.push(url); expect(options.redirect).toBe('error'); expect(options.signal).toBeInstanceOf(AbortSignal);
    return { status: url.endsWith('4319') ? 200 : 503, text: async () => html };
  };
  expect(await probeBoard({ request, clock, deadlineMs: 240000, log: async () => {} })).toBe(4319);
  expect(urls).toEqual(Array.from({ length: 10 }, (_, i) => `http://127.0.0.1:${4310 + i}`));
  for (const response of [{ status: 200, text: async () => '<html>different app</html>' }, { status: 503, text: async () => html }]) {
    time = 0;
    await expect(probeBoard({ request: async () => response, clock, deadlineMs: 240000, log: async () => {} })).rejects.toThrow('CI_HTTP_TIMEOUT');
    expect(time).toBe(240000);
  }
});

it('builds the same commit zip as release-windows, including its manifest header', async () => {
  const { root, X } = await snapshot();
  // Existing release tests assert the process-wide temporary directory list.
  // Isolate this extra real build so --maxWorkers=2 cannot race those assertions.
  const temporary = path.join(root, 'private-temp'); await fs.mkdir(temporary);
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', `
    import path from 'node:path';
    const [root, commit, repo, driver, release] = process.argv.slice(1);
    const { buildCiRelease } = await import(driver);
    const { prepare } = await import(release);
    const released = await prepare({ root, repo, tag: 'win-v1.2.3' });
    const built = await buildCiRelease({ root, commit, destination: path.join(root, 'ci.zip') });
    process.stdout.write(JSON.stringify({ built, released }));
  `, root, X, repository, pathToFileURL(path.resolve('scripts/ci-windows-install.mjs')).href,
  pathToFileURL(path.resolve('scripts/release-windows.mjs')).href], {
    env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary }, timeout: 25000,
  });
  const { built, released } = JSON.parse(stdout);
  const bytes = await fs.readFile(built.zip);
  expect(bytes).toEqual(await fs.readFile(released.ZIP)); expect(built.sha256).toBe(released.ZIP_SHA256);
  expect(bytes.includes(Buffer.from(`# commit ${X}\n`))).toBe(true);
}, 30000);

it('pins a dispatch-only public Windows workflow and the app marker', async () => {
  const workflow = await fs.readFile('.github/workflows/windows-install.yml', 'utf8');
  const existing = await fs.readFile('.github/workflows/check-files.yml', 'utf8');
  expect(workflow).toMatch(/^name: Windows installation phases \(Job A\)$/m);
  expect(workflow).toMatch(/on:\n  workflow_dispatch:\n/);
  expect(workflow).not.toMatch(/^  (push|pull_request|schedule):/m);
  expect(workflow).toContain('if: github.event.repository.private == false');
  expect(workflow).toContain('runs-on: windows-2025'); expect(workflow).toContain('timeout-minutes: 60');
  expect(workflow).toContain('contents: read'); expect(workflow).toContain('persist-credentials: false');
  expect(workflow).toContain('node-version-file: .nvmrc'); expect(workflow).toContain('package-manager-cache: false');
  expect(workflow).not.toMatch(/setup-wsl|upload-artifact|secrets\.|fetch-depth:/i);
  for (const action of ['checkout', 'setup-node']) {
    const pattern = new RegExp(`actions/${action}@([a-f0-9]{40})`);
    expect(workflow.match(pattern)?.[1]).toBe(existing.match(pattern)?.[1]);
  }
  expect(workflow).toContain('[IO.File]::AppendAllText($env:GITHUB_STEP_SUMMARY, $text, (New-Object Text.UTF8Encoding $false))');
  expect(workflow).not.toContain('Out-File');
  expect(workflow).toContain('shell: powershell'); expect(workflow).toContain('if: always()');
  expect(workflow).toContain('GITHUB_REPOSITORY: ${{ github.repository }}');
  expect(workflow).toContain('GITHUB_SHA: ${{ github.sha }}');
  for (const run of workflow.split(/\n      - /).filter(s => s.includes('run:'))) {
    expect(run.slice(run.indexOf('run:'))).not.toContain('${{');
  }
  expect(workflow).not.toMatch(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+/);
  expect(await fs.readFile('app/layout.tsx', 'utf8')).toContain(BOARD_MARKER);
  for (const file of ['scripts/ci-windows-install.mjs', 'tests/scripts/ci-windows-install.test.ts', '.github/workflows/windows-install.yml']) {
    expect(await fs.readFile(file, 'utf8')).not.toMatch(/[\u2013\u2014]/);
  }
});

it.each([
  String.raw`{"path":"C:\\Users\\someone\\file"}`,
  String.raw`{"path":"C:\\\\Users\\\\someone\\\\file"}`,
  String.raw`{"path":"C:\/Users\/someone\/file"}`,
  'C:%5CUsers%5Cbob', 'C:%5cUsers%2fbob', 'C:%255CUsers%255Cbob',
  String.raw`C:\Users\runner%2Fbob\file`, String.raw`C:\Users\runner%5Cbob`,
  'C:%5CUsers%5Crunner%252Fbob%5Cfile', 'C:%252525255CUsers%252525255Cbob', String.raw`C:\Users\runner\a%2Fb`,
  '{"home":"/root"}', "cannot change directory to '/root': Permission denied", 'cd /root;',
  'file:///C:/%55sers/bob/file', 'C:%u005CUsers%u005Cbob', 'C:%%35CUsers%%35Cbob', String.raw`C:\Users\runner\..\bob\secret`,
  'C://' + 'Users' + '//someone//file', '//home//someone//file',
])('redacts the entire escaped home path line: %s', line => {
  expect(redactTail(line, 'C:\\Users\\runner')).toBe('[redacted]');
});
it('keeps a path inside the runner home itself', () => {
  expect(redactTail(String.raw`C:\Users\runner\work\x`, 'C:\\Users\\runner')).toBe(String.raw`C:\Users\runner\work\x`);
});
it('keeps protocol lines while masking email and isolates diagnostics to the failing step', () => {
  const board = '@@board step=node status=fail code=NODE_FAILED';
  expect(redactTail(board + '\ncontact test@example.test', '')).toBe(board + '\n[redacted]');
  const previous = { step: 'browser', stdoutFile: 'previous.stdout', stderrFile: 'previous.stderr' };
  expect(diagnosticFiles('answers', undefined, previous)).toEqual([]);
  expect(diagnosticFiles('linux-user', undefined, previous)).toEqual([]);
  expect(diagnosticFiles('browser', undefined, previous)).toEqual(['previous.stderr', 'previous.stdout']);
  expect(diagnosticFiles('launch-gate', previous, previous)).toEqual([]);
});
it('reserves WSL encoding overrides for raw driver calls', () => {
  for (const kind of ['board', 'phase', 'bootstrap']) {
    const cleaned = productEnvironment({ ...env, wsl_utf8: '1', WsLeNv: 'HOME/u' }, kind);
    expect(Object.keys(cleaned).filter(key => /^(WSL_UTF8|WSLENV)$/i.test(key))).toEqual([]);
  }
});
it.each(['0', '1', 'unknown'])('guards fresh distro registration and cleanup: %s', async registered => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-distro-')); temporaryRoots.push(root);
  const calls: any[] = [], output: string[] = [];
  const context = {};
  const actions = createActions({ root: process.cwd(), directory: root, env: { ...env, LOCALAPPDATA: root },
    emit: (line: string) => { output.push(line); }, capture: async (spec: any) => {
      calls.push(spec);
      return { exitCode: 0, stdout: spec.step === 'ubuntu-registered' ? registered : '1', timedOut: false };
    } });
  // Neither old intent nor a stale ownership marker authorizes termination.
  await fs.writeFile(path.join(root, 'launch-requested'), 'Ubuntu-24.04\n');
  await fs.writeFile(path.join(root, 'distro-registered'), 'Ubuntu-24.04\n');
  if (registered === '0') {
    await actions('preflight', context);
    await actions('record-distro', context);
    expect(await fs.readFile(path.join(root, 'distro-registered'), 'utf8')).toBe('Ubuntu-24.04\n');
    await actions('cleanup', context);
    expect(calls.at(-1).args).toEqual(['--terminate', 'Ubuntu-24.04']);
  } else {
    await expect(actions('preflight', context)).rejects.toThrow(registered === '1' ? 'CI_DISTRO_PREEXISTING' : 'CI_PREFLIGHT_FAILED');
    await expect(actions('record-distro', context)).rejects.toThrow();
    await actions('cleanup', context);
    expect(calls.some(call => call.step === 'cleanup')).toBe(false);
    await expect(fs.access(path.join(root, 'distro-registered'))).rejects.toThrow();
  }
});
it.each(['first-report', 'one-new', 'stale', 'two-new', 'replaced', 'no-baseline'])(
  'requires exactly one new doctor report from this run: %s', async outcome => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-doctor-')); temporaryRoots.push(root);
    const report = JSON.stringify({ checks: [{ id: 'claude-oauth', status: 'fail' }] }) + '\n';
    const old = JSON.stringify({ run: 'before', checks: [{ id: 'claude-oauth', status: 'fail' }] }) + '\n';
    const actions = createActions({ root: process.cwd(), directory: root, env: { ...env, LOCALAPPDATA: root },
      emit: () => {}, capture: async (spec: any) => ({ exitCode: 0, timedOut: false,
        stdout: outcome === 'first-report' ? (spec.step === 'doctor-baseline' ? '' : report)
          : spec.step === 'doctor-baseline' || outcome === 'stale' ? old
          : outcome === 'replaced' ? report : old + report.repeat(outcome === 'two-new' ? 2 : 1) }) });
    const context = { name: 'runner' };
    if (outcome !== 'no-baseline') await actions('doctor-baseline', context);
    if (['first-report', 'one-new'].includes(outcome)) await expect(actions('doctor-report', context)).resolves.toBeUndefined();
    else await expect(actions('doctor-report', context)).rejects.toThrow('CI_DOCTOR_REPORT_STALE');
  },
);


it.each(['enable-wsl', 'wait-enable-wsl'])('prints evidence and probes after %s fail or need-user only', async step => {
  for (const pair of ['fail/WSL_INSTALL_FAILED', 'need-user/RESTART_REQUIRED']) {
    const h = harness({ [step]: [pair] });
    const runner = h.options.runner;
    h.options.runner = async spec => {
      if (!spec.step.startsWith('probe-')) return runner(spec);
      h.calls.push(spec); h.events.push(spec.step);
      return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
    };
    expect(await runInstallation(h.options)).toBe(1);
    expect(h.events.indexOf('wsl-install-evidence')).toBeGreaterThan(h.events.indexOf(step));
    const probes = h.calls.filter(call => call.step.startsWith('probe-'));
    expect(probes.map(call => call.args)).toEqual([
      ['--status'], ['"--status"'],
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PRODUCT_STATUS_SCRIPT],
      ['--list', '--online'], ['--install', '-d', 'Ubuntu-24.04', '--no-launch', '--web-download'], ['-l', '-v'],
    ]);
    expect(probes.map(call => call.executable)).toEqual(['wsl.exe', 'wsl.exe', 'powershell.exe', 'wsl.exe', 'wsl.exe', 'wsl.exe']);
    expect(probes.map(call => call.verbatim)).toEqual([false, true, false, false, false, false]);
    expect(probes.map(call => call.timeoutMs)).toEqual([120000, 120000, 120000, 120000, 900000, 120000]);
    expect(PRODUCT_STATUS_SCRIPT).not.toContain('"');
    for (const probe of probes) {
      expect(probe.env.WSL_UTF8).toBe('1'); expect(probe.env.WSLENV).toBe('');
      expect(probe.env.CAMPAIGN_BOARD_TEST).toBeUndefined();
      expect(h.rows.find(row => row.step === probe.step)).toMatchObject({ got: 'exit=0 timedOut=false' });
      expect(h.output).toContain(`@@ci probe=${probe.step.slice(6)} exit=0 timedOut=false`);
    }
    expect(h.events.indexOf('wsl-install-evidence')).toBeLessThan(h.events.indexOf(probes[0].step));
    expect(h.rows.find(row => row.step === step).got).toBe(pair);
    expect(h.events.at(-1)).toBe('cleanup');
  }
});

it.each([{}, { network: ['fail/NET_FAILED'] }])('does not collect WSL install evidence on success or unrelated failure: %j', async overrides => {
  const h = harness(overrides); await runInstallation(h.options);
  expect(h.events).not.toContain('wsl-install-evidence');
  expect(h.calls.some(call => call.step.startsWith('probe-'))).toBe(false);
});

it.each([-1, 0, 2147942405, null, 'malformed', 'missing', 'invalid-json'])('filters recorded WSL evidence: %s', async exitCode => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-evidence-')); temporaryRoots.push(root);
  const phases = path.join(root, 'CampaignBoard', 'phases'); await fs.mkdir(phases, { recursive: true });
  const output = [...Array.from({ length: 45 }, (_, i) => `line ${i}`), 'C:\\Users\\someone\\private', env.USERPROFILE + '\\fixture'].join('\r\n').split('').join('\u0000');
  const record = exitCode === 'malformed' ? { exitCode: '20', state: {}, features: [5], output: {} }
    : { exitCode, state: 'failed', features: ['Enabled', 'EnablePending'], output };
  if (exitCode !== 'missing') await fs.writeFile(path.join(phases, 'enable-wsl.json'), exitCode === 'invalid-json' ? '{' : JSON.stringify(record));
  const lines: string[] = [];
  const actions = createActions({ root: process.cwd(), directory: root, env: { ...env, LOCALAPPDATA: root },
    capture: async () => { throw new Error('no process needed'); }, emit: (line: string) => { lines.push(line); } });
  await actions('wsl-install-evidence', {});
  if (typeof exitCode === 'string') {
    expect(lines).toEqual(['@@ci wsl-install exitCode=unknown hex=unknown state=unknown features=unknown', '@@ci wsl-output: unknown']);
  } else {
    const hex = exitCode === null ? 'unknown' : '0x' + (exitCode >>> 0).toString(16).padStart(8, '0');
    expect(lines[0]).toBe(`@@ci wsl-install exitCode=${exitCode} hex=${hex} state=failed features=Enabled,EnablePending`);
    expect(lines.slice(1)).toHaveLength(40);
    expect(lines).toContain('@@ci wsl-output: [redacted]');
    expect(lines).toContain('@@ci wsl-output: ' + env.USERPROFILE + '\\fixture');
    expect(lines.join('\n')).not.toMatch(/\u0000|\r|someone|line 0\n/);
  }
});

it('prints only filtered probe file tails and continues after probe failures and timeouts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-probes-')); temporaryRoots.push(root);
  const file = path.join(root, 'probe.log');
  await fs.writeFile(file, [...Array.from({ length: 30 }, (_, i) => `probe line ${i}`), 'C:\\Users\\someone\\private'].join('\r\n').split('').join('\u0000'));
  const h = harness({ 'wait-enable-wsl': ['fail/WSL_INSTALL_FAILED'] });
  const runner = h.options.runner; let count = 0;
  h.options.runner = async spec => {
    if (!spec.step.startsWith('probe-')) return runner(spec);
    h.calls.push(spec); count++;
    if (count === 2) throw new Error('private capture exception');
    return { stdout: 'raw must not print', stderr: '', stdoutFile: file, stderrFile: file, exitCode: -1, timedOut: count === 3 };
  };
  expect(await runInstallation(h.options)).toBe(1);
  expect(count).toBe(6);
  expect(h.rows.filter(row => row.step.startsWith('probe-'))).toHaveLength(6);
  expect(h.output.join('\n')).not.toMatch(/someone|private|raw must not print|probe line 0\n/);
  expect(h.output.join('\n')).toContain('timedOut=true');
  // Five probes print their 20-line tails; the probe whose capture threw prints '(empty)'.
  expect(h.output.filter(line => line.startsWith('@@ci probe-output: '))).toHaveLength(101);
  expect(h.output).toContain('@@ci probe-output: (empty)');
});
it('checks the whole physical line before showing only the last progress segment', () => {
  const home = 'C:\\Users\\runner';
  for (const separator of ['\r', '\u2028', '\u2029', '\u0085']) {
    expect(redactTail(`Authorization:${separator}Bearer synthetic-private-value`, home)).toBe('[redacted]');
    expect(redactTail(`C:\\Users\\${separator}bob\\secret`, home)).toBe('[redacted]');
    expect(redactTail(`ok${separator}C:\\Users\\bob\\secret`, home)).toBe('[redacted]');
    expect(redactTail(`progress 10%${separator}progress 100%`, home)).toBe('progress 100%');
  }
  for (const line of ['C:\\Users\\\tbob\\secret', 'C:\\Users\\ bob', 'C:\\Users\\"bob"', 'C:\\Users\\', 'C:\\Users\\runner2\\x', '/home/bob',
    'C:\\Users\\runner\u00e9\\secret', 'C:\\Users\\runner smith\\secret', 'C:\\Users\\runner+private', 'C:\\Users\\runner(2)\\x',
    'C:\\Users.\\bob\\x', 'C:\\Documents and Settings\\bob', 'C:\\U\u0000sers\\bob', 't\u0000oken=abc', 'C:\\Users\\runner is here',
    "C:\\Users\\runner'private/secret", String.raw`{"path":"C:\\Users\\runner\u0027private\\secret"}`, String.raw`C:\\Users\\runner\x27private`, String.raw`C:\\Users\\runner\047private`, String.raw`C:\\Users\\runner\u{27}private`, 'C:\\Users\\runner,private', 'C:\\Users\\runner;private', '"C:\\Users\\runner": ok']) {
    expect(redactTail(line, home)).toBe('[redacted]');
  }
  for (const line of ['C:\\Users\\runner', 'C:\\Users\\runner\\x', 'C:/' + 'Users' + '/runner/AppData', 'progress 50% done']) {
    expect(redactTail(line, home)).toBe(line);
  }
  expect(redactTail('step\r\r', home)).toBe('step');
});

const stageResult = (step: string, Stdout = '', Stderr = '') => ({ step, ExitCode: 0, Code: null,
  TimedOut: false, StdoutTruncated: false, StderrTruncated: false, Stdout, Stderr });
it.each(['net-probe', 'clone'])('collects product staging evidence after %s fails and stays red', async step => {
  const h = harness({ [step]: ['fail/CLONE_STAGE_FAILED'] });
  const runner = h.options.runner;
  h.options.runner = async spec => {
    if (!spec.step.startsWith('probe-stage')) return runner(spec);
    h.calls.push(spec); h.events.push(spec.step);
    const records = spec.step === 'probe-stage-account'
      ? [stageResult('account', 'runner:x:1000:1000::/home/runner:/bin/bash\n')]
      : ['terminate', 'mktemp-1', 'cd-root', 'stdin-read', 'stdin-owner', 'install', 'cleanup-1', 'mktemp-2', 'cleanup-2'].map(s => stageResult(s,
        '/home/runner/.campaign-board-stage-Ab123456\nrunner notice\rprogress\tend\n' + 'line\n'.repeat(25), 'Authorization: secret'));
    return { exitCode: 0, stderr: '', stdout: records.map(r => JSON.stringify(r)).join('\n') };
  };
  expect(await runInstallation(h.options)).toBe(1);
  const probes = h.calls.filter(c => c.step.startsWith('probe-stage'));
  expect(probes).toHaveLength(2);
  for (const probe of probes) {
    expect(probe.executable).toBe('powershell.exe');
    expect(probe.cwd).toBe(process.cwd());
    expect(probe.args.slice(0, -1)).toEqual(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']);
    const script = probe.args.at(-1);
    expect(script).not.toContain('"');
    expect(script.indexOf('lib/native.ps1')).toBeLessThan(script.indexOf('lib/entry.ps1'));
    expect(Object.keys(probe.env).some(k => /^CAMPAIGN_BOARD_|^(WSL_UTF8|WSLENV)$/i.test(k))).toBe(false);
  }
  expect(probes[0].args.at(-1)).toContain("Invoke-Wsl -User root -Arguments @('/usr/bin/getent', 'passwd', $name)");
  const script = probes[1].args.at(-1);
  const ordered = [
    "Invoke-NativeWslCommand -Arguments @('--terminate','Ubuntu-24.04') -TimeoutMs 60000",
    "Write-StageResult 'terminate' $r", 'foreach ($attempt', "Write-StageResult ('mktemp-' + $attempt) $r",
    'foreach ($match in $stages)', 'if ($attempt -eq 1)',
    "Invoke-Wsl -User root -Home $linuxHome -Arguments @('/usr/bin/pwd')",
    "Write-StageResult 'cd-root' $r",
    "Invoke-Wsl -User $name -Home $linuxHome -Arguments @('/usr/bin/sha256sum') -Stdin $probeBytes",
    "Write-StageResult 'stdin-read' $r",
    "Invoke-Wsl -User $name -Home $linuxHome -Arguments @('/usr/bin/ls','-lL','/proc/self/fd/0') -Stdin $probeBytes",
    "Write-StageResult 'stdin-owner' $r", "Write-StageResult 'install' $r",
  ];
  for (const [i, fragment] of ordered.entries()) {
    expect(script).toContain(fragment);
    if (i) expect(script.indexOf(fragment)).toBeGreaterThan(script.indexOf(ordered[i - 1]));
  }
  expect(script).toContain("($stage + '/probe.txt')) -Stdin $probeBytes");
  for (const step of ['terminate', 'cd-root', 'stdin-read', 'stdin-owner']) {
    expect(h.output).toContain(`@@ci stage-probe step=${step} exit=0 code=none timedOut=false`);
  }
  for (const fragment of ["'/usr/bin/mktemp'", "'/usr/bin/install'", "'/dev/stdin'", "'/usr/bin/rm'", '-Home $linuxHome', '-TimeoutMs 60000', '[Text.Encoding]::UTF8.GetBytes', '[char]10']) expect(script).toContain(fragment);
  expect(h.rows.filter(r => r.expected === 'diagnostic only')).toHaveLength(10);
  expect(h.output).toContain('@@ci stage-probe step=mktemp-1 exit=0 code=none timedOut=false');
  expect(h.output).toContain('@@ci stage-stdout: "<linux-home>/.campaign-board-stage-Ab123456"');
  expect(h.output).toContain('@@ci stage-stdout: "<linux-name> notice\\rprogress\\tend"');
  expect(h.output).toContain('@@ci stage-stderr: [redacted]');
  expect(h.output.filter(l => l.startsWith('@@ci stage-stdout:'))).toHaveLength(181);
  expect(h.output.join('\n')).not.toContain('/home/runner');
  expect(h.events.indexOf('probe-stage-account')).toBeGreaterThan(h.events.indexOf(step));
  expect(h.events.at(-1)).toBe('cleanup');
});
it.each([{}, { 'net-probe': ['fail/NET_FAILED'] }, { clone: ['fail/CLONE_FAILED'] }])('does not probe staging on other outcomes %j', async overrides => {
  const h = harness(overrides); await runInstallation(h.options);
  expect(h.calls.some(c => c.step.startsWith('probe-stage'))).toBe(false);
});
it.each(['{', JSON.stringify({ step: 'account' }), JSON.stringify(stageResult('account', 'runner:x:1:1::relative:/bin/bash\n')),
  JSON.stringify(stageResult('account', 'other:x:1:1::/home/other:/bin/bash\n')),
  JSON.stringify(stageResult('account', 'runner:x:1:1::/home/runner\nextra:/bin/bash\n'))])('refuses malformed staging evidence or invalid accounts %s', async stdout => {
  const h = harness({ 'net-probe': ['fail/CLONE_STAGE_FAILED'] });
  const runner = h.options.runner;
  h.options.runner = async spec => {
    if (!spec.step.startsWith('probe-stage')) return runner(spec);
    h.calls.push(spec); return { stdout, stderr: '', exitCode: 0 };
  };
  expect(await runInstallation(h.options)).toBe(1);
  expect(h.calls.filter(c => c.step.startsWith('probe-stage'))).toHaveLength(1);
  expect(h.output).toContain('@@ci stage-probe parse=failed');
});
it.each(['bad-name\n', '../bad', 'Upper', 'a'.repeat(33)])('refuses invalid saved staging name %j', async name => {
  const h = harness({ 'net-probe': ['fail/CLONE_STAGE_FAILED'] });
  const actions = h.options.actions;
  h.options.actions = async action => action === 'linux-user' ? name : actions(action);
  expect(await runInstallation(h.options)).toBe(1);
  expect(h.calls.some(c => c.step.startsWith('probe-stage'))).toBe(false);
});

it.each(['relative', '/home/../private', '/home/name\n', '/home/name"', '', '/'])('refuses unsafe stage probe homes %j', home => {
  expect(() => stageProbeScript('runner', home)).toThrow('CI_LINUX_HOME_INVALID');
});
it.each(['malformed', 'timeout', 'throw', 'probe-failure'])('keeps failure and summary evidence when staging has %s', async outcome => {
  const h = harness({ clone: ['fail/CLONE_STAGE_FAILED'] });
  const runner = h.options.runner;
  const actions = h.options.actions;
  h.options.actions = async action => action === 'linux-user' ? 'token' : actions(action);
  h.options.runner = async spec => {
    if (!spec.step.startsWith('probe-stage')) return runner(spec);
    h.calls.push(spec);
    if (spec.step === 'probe-stage-account') return { stdout: JSON.stringify(stageResult('account', 'token:x:1:1::/home/token:/bin/bash\n')), stderr: '', exitCode: 0 };
    if (outcome === 'throw') throw new Error('private exception');
    return { stdout: outcome === 'malformed' ? '{' : JSON.stringify({ ...stageResult('mktemp-1', '/home/token token\rnotice\n'), ExitCode: null, Code: 'NATIVE_TIMEOUT', TimedOut: true }),
      stderr: '', exitCode: 0, timedOut: outcome === 'timeout' };
  };
  expect(await runInstallation(h.options)).toBe(1);
  expect(h.output).toContain('@@ci stage-stdout: "<linux-name>:x:1:1::<linux-home>:/bin/bash"');
  if (outcome === 'probe-failure') {
    expect(h.output).toContain('@@ci stage-probe step=mktemp-1 exit=null code=NATIVE_TIMEOUT timedOut=true');
    expect(h.output).toContain('@@ci stage-stdout: "<linux-home> <linux-name>\\rnotice"');
  } else {
    expect(h.output).toContain(outcome === 'malformed' ? '@@ci stage-probe parse=failed line=1' : '@@ci stage-probe parse=failed');
    expect(h.rows.at(-1)).toMatchObject({ expected: 'diagnostic only', got: 'parse=failed' });
  }
  expect(h.output.join('\n')).not.toMatch(/private exception|\/home\/token/);
});

it.each(['invalid-line', 'late-throw', 'null-without-timeout'])('preserves valid staging records with %s', async outcome => {
  const h = harness({ clone: ['fail/CLONE_STAGE_FAILED'] });
  const runner = h.options.runner;
  h.options.runner = async spec => {
    if (!spec.step.startsWith('probe-stage')) return runner(spec);
    if (spec.step === 'probe-stage-account') return { stdout: JSON.stringify(stageResult('account', 'runner:x:1:1::/home/runner:/bin/bash\n')), stderr: '', exitCode: 0 };
    const lines = [JSON.stringify(stageResult('terminate')), JSON.stringify(stageResult('mktemp-1'))];
    if (outcome === 'invalid-line') lines.splice(1, 0, 'private malformed content');
    if (outcome === 'null-without-timeout') lines.splice(1, 0, JSON.stringify({ ...stageResult('stdin-read'), ExitCode: null }));
    // PowerShell writes two records, then throws: stdout survives the nonzero exit.
    return { stdout: lines.join('\r\n') + '\r\n', stderr: 'private exception', exitCode: outcome === 'late-throw' ? 1 : 0 };
  };
  expect(await runInstallation(h.options)).toBe(1);
  for (const step of ['terminate', 'mktemp-1']) {
    expect(h.output).toContain(`@@ci stage-probe step=${step} exit=0 code=none timedOut=false`);
    expect(h.rows.some(r => r.step === `probe-stage-${step}`)).toBe(true);
  }
  expect(h.output).toContain(outcome === 'late-throw' ? '@@ci stage-probe script-exit=1' : '@@ci stage-probe parse=failed line=2');
  expect(h.output.join('\n')).not.toContain('private');
});

 it('requires both login checks to pass while allowing warnings', () => {
  const checks = [{ id: 'claude-oauth', status: 'pass' }, { id: 'claude-max-subscription', status: 'pass' }];
  expect(doctorAllPass({ checks })).toBe(true);
  expect(doctorAllPass({ checks: [...checks, { id: 'optional', status: 'warn' }] })).toBe(true);
  expect(doctorAllPass({ checks: [checks[0]] })).toBe(false);
  expect(doctorAllPass({ checks: [{ ...checks[0], status: 'fail' }, checks[1]] })).toBe(false);
  expect(doctorAllPass({ checks: [] })).toBe(false);
 });
 it('uses fixed fake credentials and a validated user with a clean WSL environment', () => {
  expect(STAND_IN_CREDENTIALS).not.toContain("'");
  const credentials = JSON.parse(STAND_IN_CREDENTIALS).claudeAiOauth;
  expect(credentials).toEqual({ accessToken: 'ci-stand-in-not-a-token', refreshToken: 'ci-stand-in-not-a-token',
    expiresAt: 4102444800000, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' });
  const command = standInLoginCommand('runner');
  expect(command.slice(0, -1)).toEqual(['-d', 'Ubuntu-24.04', '-u', 'runner', '--exec', '/usr/bin/env', '-i', '/usr/bin/bash', '--norc', '-c']);
  const script = command.at(-1);
  expect(script).toMatch(/^[\x00-\x7f]*$/);
  for (const fragment of ['getent passwd', 'umask 077', 'set -C', 'CLAUDE_CONFIG_DIR', 'auth status --json', 'chmod 600']) expect(script).toContain(fragment);
  for (const name of ['bad\n', '../bad', 'Upper', "a';bad"]) expect(() => standInLoginCommand(name)).toThrow('CI_LINUX_NAME_INVALID');
 });
 it.each(['launch-board', 'stand-in-login', 'stop-board', 'preview-fixture'])('keeps %s diagnostics private', step => {
  expect(diagnosticFiles(step, { stdoutFile: 'private', stderrFile: 'private' })).toEqual([]);
 });

it('builds ASCII PowerShell OneDrive scripts and verifies the Desktop in a fresh process', async () => {
  const calls: any[] = [];
  const actions = createActions({ root: process.cwd(), directory: '/tmp', env: { ...env, LOCALAPPDATA: '/tmp' },
    emit: () => {}, capture: async (spec: any) => { calls.push(spec); return { exitCode: 0, stdout: '' }; } });
  await actions('onedrive-desktop', {});
  await actions('check-shortcut', {});
  expect(calls).toHaveLength(3);
  for (const call of calls) {
    expect(call.args.at(-1)).not.toContain('"');
    expect(call.args.at(-1)).toMatch(/^[\x00-\x7f]*$/);
  }
  expect(calls[0].args.at(-1)).toContain('-PropertyType ExpandString');
  expect(calls[0].args.at(-1)).toContain('User Shell Folders');
  expect(calls[0].args.at(-1)).toContain('Shell Folders');
  expect(calls[0].args.at(-1)).toContain('%USERPROFILE%');
  expect(calls[1].args.at(-1)).toContain("[Environment]::GetFolderPath('Desktop') -ine $desktop");
  expect(calls[2].args.at(-1)).toContain("Get-BoardMessage 'SHORTCUT_NAME'");
  expect(calls[2].args.at(-1)).toContain("Join-Path $env:USERPROFILE 'Desktop'");
});
it.each(['opened', 'url', 'none', 'early-exit', 'unstable', 'second-throws', 'second-exit', 'body-exit', 'browser-exit', 'timeout', 'kill-failed', 'kill-nonzero', 'cancel-failed', 'missing-pid', 'late-exit'])(
  'launches privately, verifies twice and collects stop evidence: %s', async outcome => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-board-')); temporaryRoots.push(root);
    const state = path.join(root, 'CampaignBoard');
    const catalogDir = path.join(state, 'releases', commit, 'install');
    await fs.mkdir(catalogDir, { recursive: true });
    await fs.writeFile(path.join(state, 'current.json'), JSON.stringify({ commit }));
    await fs.writeFile(path.join(catalogDir, 'messages-he.json'), JSON.stringify(Object.fromEntries(['doctor', 'timeout', 'failed', 'ports', 'already_starting', 'win.opened', 'win.url', 'win.keep_open'].map(key => ['launcher.' + key, key.replace('win.', '') + ' text {private}']))));
    const lines: string[] = [], specs: any[] = [], urls: string[] = [];
    let time = 0, stopping = false;
    const observedText = outcome === 'early-exit' ? 'doctor' : outcome;
    const launcher = { exitCode: outcome === 'early-exit' ? 20 : null as number | null };
    const context = { name: 'runner' };
    const actions = createActions({ root: process.cwd(), directory: root, env: { ...env, LOCALAPPDATA: root },
      clock: { now: () => time, sleep: async (ms: number) => { time += ms; if (outcome === 'browser-exit') launcher.exitCode = 20; } },
      emit: (line: string) => lines.push(line),
      background: async (spec: any) => {
        specs.push(spec);
        if (outcome !== 'missing-pid') await fs.writeFile(path.join(root, 'launch-board.pid'), '1234');
        await fs.writeFile(path.join(root, 'launch-board.stdout.log'), observedText + ' text private home');
        return launcher;
      },
      capture: async (spec: any) => { specs.push(spec); stopping = true; if (outcome === 'kill-failed') throw new Error('private'); return { exitCode: outcome === 'kill-nonzero' ? 5 : 0 }; },
      request: async (url: string) => {
        urls.push(url);
        if (stopping) {
          if (outcome === 'cancel-failed') return { status: 503, body: { cancel: async () => { throw new Error('private'); } } };
          throw new Error('closed');
        }
        if (outcome === 'second-exit' && urls.length > 10) launcher.exitCode = 20;
        if (outcome === 'second-throws' && urls.length > 10) throw new Error('private');
        if (outcome === 'timeout') return { status: 503, text: async () => 'private' };
        return { status: 200, text: async () => {
          if (outcome === 'body-exit' && urls.length > 10) launcher.exitCode = 20;
          return outcome === 'unstable' && urls.length > 10 ? 'wrong' : BOARD_MARKER + '--font-heebo /_next/';
        } };
      },
    });
    if (['early-exit', 'unstable', 'second-throws', 'second-exit', 'body-exit', 'browser-exit', 'timeout'].includes(outcome)) {
      await expect(actions('launch-board', context)).rejects.toThrow(outcome === 'timeout' ? 'CI_HTTP_TIMEOUT'
        : outcome.endsWith('exit') ? 'CI_LAUNCH_UNEXPECTED' : 'CI_HTTP_UNSTABLE');
      if (outcome.endsWith('exit')) expect(lines).toContain('@@ci launch-board exit=20');
      if (outcome === 'early-exit') expect(urls).toEqual([]);
      if (outcome === 'timeout') {
        expect(time).toBe(5 * 60000);
        expect(launcher.exitCode).toBeNull();
        expect(lines.filter(line => line.startsWith('@@ci board-probe '))).toEqual([
          '@@ci board-probe ' + Array.from({ length: 10 }, (_, i) => `${4310 + i}=503`).join(' '),
        ]);
      } else expect(lines.some(line => line.startsWith('@@ci board-probe '))).toBe(false);
    } else {
      await actions('launch-board', context);
      expect(urls).toHaveLength(11);
      expect(urls.at(-1)).toBe('http://127.0.0.1:4310');
      expect(lines).toContain('@@ci board-port=4310');
      expect(lines).toContain('@@ci browser=' + (['opened', 'url'].includes(outcome) ? outcome : 'none'));
      if (outcome === 'late-exit') {
        // The launcher dies after launch-board's last check (evidence read, summary write).
        launcher.exitCode = 20;
        await expect(actions('stop-board', context)).rejects.toThrow('CI_LAUNCH_EXITED');
        expect(lines).toContain('@@ci launch-board exit=20');
        expect(specs).toHaveLength(1);
        expect(lines.some(line => line.startsWith('@@ci stop-after-kill'))).toBe(false);
      } else {
      await actions('stop-board', context);
      if (outcome === 'missing-pid') {
        expect(specs).toHaveLength(1);
        expect(urls).toHaveLength(11);
        expect(lines).toContain('@@ci stop-after-kill=skipped');
      } else {
        expect(specs.at(-1).args).toEqual(['/PID', '1234', '/T', '/F']);
        expect(urls.length).toBeGreaterThan(11);
        expect(lines).toContain(`@@ci stop-after-kill taskkill-exit=${outcome === 'kill-failed' ? -1 : outcome === 'kill-nonzero' ? 5 : 0} port-answered=${outcome === 'cancel-failed' ? 1 : 0}`);
      }
      }
    }
    expect(lines.filter(line => line.startsWith('@@ci launch-board-text '))).toEqual([
      '@@ci launch-board-text ' + ['doctor', 'timeout', 'failed', 'ports', 'already_starting', 'opened', 'url', 'keep_open'].map(key => `${key}=${Number((observedText + ' text ').includes(key + ' text '))}`).join(' '),
    ]);
    const script = specs[0].args.at(-1);
    expect(script).not.toContain('"'); expect(script).toMatch(/^[\x00-\x7f]*$/);
    for (const fragment of ['shortcut.json', '$link.TargetPath', '$link.Arguments', '$link.WorkingDirectory', '-WindowStyle Hidden', '-RedirectStandardOutput', '$p.Id', 'exit $p.ExitCode']) expect(script).toContain(fragment);
    expect(lines.join('\n')).not.toMatch(/private|home/);
  });
it('does not let stop evidence failure change a successful installation', async () => {
  const h = harness(); const actions = h.options.actions;
  h.options.actions = async name => { if (name === 'stop-board') throw new Error('private'); return actions(name); };
  expect(await runInstallation(h.options)).toBe(0);
  expect(h.events.at(-1)).toBe('cleanup');
  expect(h.output).toContain('@@ci stop-after-kill=failed');
  expect(h.output.join('\n')).not.toContain('port-answered=');
});

it('fails the installation when the launcher exited before stop-board', async () => {
  const h = harness(); const actions = h.options.actions;
  h.options.actions = async name => { if (name === 'stop-board') throw new Error('CI_LAUNCH_EXITED'); return actions(name); };
  expect(await runInstallation(h.options)).toBe(1);
  expect(h.events.at(-1)).toBe('cleanup');
  expect(h.output.join('\n')).not.toContain('stop-after-kill=failed');
});

it('checks generated stand-in bash syntax when bash is installed', async ctx => {
  try { await exec('bash', ['--version']); }
  catch (error: any) { if (error.code === 'ENOENT') { ctx.skip(); return; } throw error; }
  await exec('bash', ['-n', '-c', standInLoginCommand('runner').at(-1)!]);
  expect(standInLoginCommand('runner').at(-1)).toContain('[ ! -L "$home/.campaign-board/env" ] || exit 1');
});
it('rejects OAuth failure in the action report after stand-in login', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-doctor-')); temporaryRoots.push(root);
  const report = JSON.stringify({ checks: [{ id: 'claude-oauth', status: 'fail' }, { id: 'claude-max-subscription', status: 'pass' }] }) + '\n';
  const actions = createActions({ root: process.cwd(), directory: root, env: { ...env, LOCALAPPDATA: root },
    emit: () => {}, capture: async (spec: any) => ({ exitCode: 0, stdout: spec.step === 'doctor-report' ? report : '' }) });
  const context = { name: 'runner', standInLogin: false };
  await actions('stand-in-login', context);
  context.standInLogin = true;
  await actions('doctor-baseline', context);
  await expect(actions('doctor-report', context)).rejects.toThrow('CI_DOCTOR_UNEXPECTED_FAILURE');
});
it('keeps a second DOCTOR_FAIL red and never launches the board', async () => {
  const h = harness({ doctor: ['fail/DOCTOR_FAIL', 'fail/DOCTOR_FAIL'] });
  expect(await runInstallation(h.options)).toBe(1);
  expect(h.events).toContain('stand-in-login');
  expect(h.events).not.toContain('launch-board');
  expect(h.events.at(-1)).toBe('cleanup');
});

it('uses a fixed ASCII preview module and the installed account, Node and environment', async () => {
  expect(PREVIEW_FIXTURE_SCRIPT).not.toContain("'");
  expect(PREVIEW_FIXTURE_SCRIPT).toMatch(/^[\x00-\x7f]*$/);
  expect(PREVIEW_FIXTURE_SCRIPT).not.toMatch(/[A-Za-z]:\\|\/mnt\/|CAMPAIGN_BOARD_|platform-acceptance/);
  for (const text of ['importTypeScriptModule', 'loadRelevantEnvironment', 'loadClientProfile',
    'profile.landing?.workspacePath', 'orchestrator/landingBuild', 'runLandingBuild', 'startPreviewServer', 'stopPreview',
    'SIGTERM', '10 * 60_000', '@@fixture ready']) expect(PREVIEW_FIXTURE_SCRIPT).toContain(text);
  const args = previewFixtureCommand('runner');
  expect(args.slice(0, -1)).toEqual(standInLoginCommand('runner').slice(0, -1));
  const script = args.at(-1)!;
  expect(script).toMatch(/^[\x00-\x7f]*$/);
  for (const text of ['getent passwd', 'source "$home/.campaign-board/env"', 'install-state.json', 'boardRoot',
    'cb_tools_node_path', 'NODE_OPTIONS=', 'NODE_PATH=', 'preview "$cb_board_root/.env.local"',
    'cd -- "$cb_board_root"', '--input-type=module -e']) expect(script).toContain(text);
  expect(script).toContain(PREVIEW_FIXTURE_SCRIPT);
  expect(script).not.toContain('CAMPAIGN_BOARD_TEST');
  for (const name of ['bad\n', '../bad', 'Upper', "a';bad"]) expect(() => previewFixtureCommand(name)).toThrow('CI_LINUX_NAME_INVALID');
  await exec('bash', ['-n', '-c', script]);
  const page = await fs.readFile('templates/landing/src/app/page.tsx', 'utf8');
  expect(page).toContain(PREVIEW_MARKER);
});

it('passes the module byte for byte through the bash prelude and uses finish preview port', async context => {
  try { await exec('bash', ['--version']); } catch { context.skip(); return; }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-prelude-')); temporaryRoots.push(root);
  const home = path.join(root, 'fake home');
  const board = path.join(root, 'board root');
  const nodeDir = path.join(home, '.campaign-board/tools/node');
  await fs.mkdir(path.join(nodeDir, 'bin'), { recursive: true });
  await fs.mkdir(path.join(board, 'install/lib'), { recursive: true });
  await fs.writeFile(path.join(home, '.campaign-board/env'), 'export PREVIEW_PORT=1111\n');
  await fs.writeFile(path.join(home, '.campaign-board/install-state.json'), JSON.stringify({ boardRoot: board }));
  await fs.writeFile(path.join(board, 'install/lib/tools.sh'), 'cb_tools_node_path() { cb_node_dir="$cb_tools/node"; }\n');
  const record = path.join(root, 'argv.json');
  await fs.writeFile(path.join(nodeDir, 'bin/node'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === ${JSON.stringify(path.join(board, 'install/lib/finish.mjs'))}) {
  if (args[1] !== 'preview' || args[2] !== ${JSON.stringify(path.join(board, '.env.local'))}) process.exit(2);
  process.stdout.write('5432\\n');
} else {
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args, port: process.env.PREVIEW_PORT }));
}
`, { mode: 0o700 });
  // Replace only OS account lookup boundaries; execute the generated prelude,
  // including real env/state/tools sourcing, finish call and shell quoting.
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const script = previewFixtureCommand('runner').at(-1)!
    .replace('/usr/bin/id -un', 'printf runner')
    .replace('/usr/bin/id -u', 'printf 1000')
    .replace('/usr/bin/getent passwd "$account" | /usr/bin/cut -d: -f6', `printf '%s' ${quote(home)}`);
  await exec('bash', ['--norc', '-c', script]);
  const result = JSON.parse(await fs.readFile(record, 'utf8'));
  expect(result.args).toEqual(['--input-type=module', '-e', PREVIEW_FIXTURE_SCRIPT]);
  expect(result.port).toBe('5432');
});

it.each(['refused-once', 'never-ok', 'poll-exit', 'deadline-ready', 'invalid-pid', 'ok', 'delayed', 'build-exit', 'server-exit', 'early-exit', 'timeout', 'partial-line', 'invalid-port',
  'wrong-marker', 'missing-html', 'missing-next', 'status', 'second-status', 'second-throws', 'body-exit',
  'spawn-failed', 'kill-failed', 'kill-nonzero', 'missing-pid', 'stop-answered', 'cancel-failed', 'fractional-status'])(
  'runs the preview fixture privately with bounded readiness, two Windows fetches and stop evidence: %s', async outcome => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-preview-')); temporaryRoots.push(directory);
    const lines: string[] = [], specs: any[] = [], urls: string[] = [];
    const processState = { exitCode: null as number | null, pid: outcome === 'missing-pid' ? undefined : 1234 };
    let time = 0, stopping = false, probes = 0;
    const privateLog = 'private token /home/buyer C:\\Users\\buyer\n';
    const progress = '@@fixture pid=9876\n@@fixture port=5432\n@@fixture built\n@@fixture started\n@@fixture ready\n';
    const stdout = path.join(directory, 'preview-fixture.stdout.log');
    const actions = createActions({ root: process.cwd(), directory, env: { ...env, LOCALAPPDATA: directory },
      emit: (line: string) => lines.push(line),
      clock: { now: () => time, sleep: async (ms: number) => {
        // The runner's clock is performance.now(): fractional milliseconds.
        time += ms + (outcome === 'fractional-status' ? 0.25 : 0);
        if (outcome === 'delayed' || (outcome === 'deadline-ready' && time >= 300000)) await fs.writeFile(stdout, privateLog + progress);
      } },
      background: async (spec: any) => {
        specs.push(spec);
        if (outcome === 'spawn-failed') throw new Error(privateLog);
        const text = outcome === 'build-exit' ? '@@fixture port=5432\n'
          : outcome === 'server-exit' ? '@@fixture port=5432\n@@fixture built\n'
          : ['timeout', 'delayed', 'deadline-ready'].includes(outcome) ? ''
          : outcome === 'partial-line' ? progress.trimEnd()
          : outcome === 'invalid-pid' ? progress.replace('9876', '12;bad')
          : outcome === 'invalid-port' ? progress.replace('5432', '99999') : progress;
        await fs.writeFile(stdout, privateLog + text);
        if (['build-exit', 'server-exit', 'early-exit'].includes(outcome)) processState.exitCode = 1;
        return processState;
      },
      capture: async (spec: any) => {
        specs.push(spec); stopping = true;
        if (outcome === 'kill-failed') throw new Error(privateLog);
        return { exitCode: outcome === 'kill-nonzero' ? 5 : 0 };
      },
      request: async (url: string) => {
        urls.push(url);
        if (stopping || (outcome === 'missing-pid' && probes === 2)) {
          if (['stop-answered', 'cancel-failed'].includes(outcome)) return { status: 503, body: { cancel: async () => {
            if (outcome === 'cancel-failed') throw new Error(privateLog);
          } } };
          throw new Error(privateLog);
        }
        probes++;
        if (outcome === 'poll-exit') { processState.exitCode = 1; throw new Error(privateLog); }
        if (outcome === 'never-ok' || (outcome === 'refused-once' && probes === 1)) throw new Error(privateLog);
        if (outcome === 'second-throws' && probes === 2) throw new Error(privateLog);
        return { status: ['status', 'fractional-status'].includes(outcome) || (outcome === 'second-status' && probes === 2) ? 503 : 200,
          text: async () => {
            if (outcome === 'body-exit' && probes === 2) processState.exitCode = 1;
            return (outcome === 'missing-html' ? '' : '<html>') +
              (outcome === 'wrong-marker' && probes === 2 ? 'wrong' : PREVIEW_MARKER) +
              (outcome === 'missing-next' ? '' : '/_next/') + privateLog;
          } };
      },
    });
    const success = ['refused-once', 'deadline-ready', 'ok', 'delayed', 'kill-failed', 'kill-nonzero', 'missing-pid', 'stop-answered', 'cancel-failed'].includes(outcome);
    if (success) {
      await actions('preview-fixture', { name: 'runner' });
      expect(probes).toBe(outcome === 'refused-once' ? 3 : 2);
      expect(lines).toContain('@@ci preview-port=5432');
      expect(lines).toContain('@@ci preview-fixture=ok');
      expect(lines.some(line => line.startsWith('@@ci preview-flags '))).toBe(false);
    } else {
      await expect(actions('preview-fixture', { name: 'runner' })).rejects.toThrow(['never-ok', 'status', 'fractional-status'].includes(outcome) ? 'CI_PREVIEW_HTTP_TIMEOUT' : /^CI_PREVIEW_/);
      const flags = lines.filter(line => line.startsWith('@@ci preview-flags '));
      expect(flags).toHaveLength(1);
      expect(flags[0]).toMatch(/^@@ci preview-flags setup=[01] built=[01] started=[01] ready-line=[01] answered=[01] status=\d+$/);
      if (outcome === 'spawn-failed' || outcome === 'timeout') expect(flags[0]).toBe('@@ci preview-flags setup=0 built=0 started=0 ready-line=0 answered=0 status=0');
      if (outcome === 'build-exit') expect(flags[0]).toBe('@@ci preview-flags setup=1 built=0 started=0 ready-line=0 answered=0 status=0');
      if (outcome === 'server-exit') expect(flags[0]).toBe('@@ci preview-flags setup=1 built=1 started=0 ready-line=0 answered=0 status=0');
      if (['status', 'second-status', 'fractional-status'].includes(outcome)) expect(flags[0]).toBe('@@ci preview-flags setup=1 built=1 started=1 ready-line=1 answered=1 status=503');
      expect(lines).not.toContain('@@ci preview-fixture=ok');
    }
    if (outcome === 'never-ok') {
      expect(time).toBe(60000);
      expect(lines).toContain('@@ci preview-flags setup=1 built=1 started=1 ready-line=1 answered=0 status=0');
    }
    if (outcome === 'poll-exit') expect(probes).toBe(1);
    const linuxStop = specs.find(spec => spec.args.includes('/usr/bin/kill'));
    if (['ok', 'refused-once', 'never-ok', 'poll-exit', 'missing-pid'].includes(outcome)) {
      expect(linuxStop.args).toEqual(['-d', 'Ubuntu-24.04', '-u', 'runner', '--exec', '/usr/bin/kill', '-TERM', '9876']);
    }
    if (outcome === 'invalid-pid') expect(linuxStop).toBeUndefined();
    if (['timeout', 'partial-line'].includes(outcome)) expect(time).toBe(5 * 60000);
    if (['build-exit', 'server-exit', 'early-exit'].includes(outcome)) expect(time).toBe(0);
    expect(lines).toContain(`@@ci preview-stop port-answered=${Number(['stop-answered', 'cancel-failed'].includes(outcome))}`);
    expect(urls.every(url => url === 'http://127.0.0.1:5432/')).toBe(true);
    expect(specs[0]).toMatchObject({ executable: 'wsl.exe', args: previewFixtureCommand('runner'), stem: 'preview-fixture' });
    expect(specs[0].env).toEqual({ ...productEnvironment({ ...env, LOCALAPPDATA: directory }, 'board'), WSL_UTF8: '1', WSLENV: '' });
    if (!['spawn-failed', 'missing-pid'].includes(outcome)) expect(specs.at(-1).args).toEqual(['/PID', '1234', '/T', '/F']);
    expect(lines.join('\n')).not.toMatch(/private|token|buyer|Users|home/);
    expect(lines.every(line => /^[\x20-\x7e]+$/.test(line))).toBe(true);
  });

it('fails and cleans up when the preview fixture fails after stop-board', async () => {
  const h = harness(); const actions = h.options.actions;
  h.options.actions = async name => { if (name === 'preview-fixture') throw new Error('CI_PREVIEW_FAILED'); return actions(name); };
  expect(await runInstallation(h.options)).toBe(1);
  expect(h.events).toContain('stop-board');
  expect(h.rows.at(-1)).toMatchObject({ step: 'preview-fixture', got: 'CI_PREVIEW_FAILED' });
  expect(h.events.slice(-2)).toEqual(['diagnose', 'cleanup']);
});

it.each(['ready', 'linux-http-fails', 'build-fails', 'server-fails'])('executes the exact preview module with product doubles: %s', async outcome => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-module-')); temporaryRoots.push(root);
  await fs.mkdir(path.join(root, 'scripts'));
  // The only replaced boundary is the installed doctor's loader. The fixed
  // module itself executes unchanged, including signal and lifetime handling.
  await fs.writeFile(path.join(root, 'scripts/doctor.mjs'), `
import fs from 'node:fs/promises';
import path from 'node:path';
const workspace = path.join(process.cwd(), 'profile-selected-landing');
globalThis.fetch = async (url) => {
  if (url !== 'http://127.0.0.1:5432/') throw new Error('url');
  return { status: ${JSON.stringify(outcome)} === 'linux-http-fails' ? 503 : 200 };
};
export async function loadRelevantEnvironment(root) {
  if (root !== process.cwd()) throw new Error('root');
  return { profileSelected: true };
}
export async function importTypeScriptModule(root, specifier) {
  if (root !== process.cwd()) throw new Error('root');
  if (specifier === 'config/clientProfile') return { loadClientProfile: async ({env, cwd}) => {
    if (!env.profileSelected || cwd !== root) throw new Error('profile');
    return { landing: { workspacePath: workspace } };
  } };
  if (specifier === 'orchestrator/childProcessRegistry') {
    let pending;
    const shutdownTrackedChildren = () => pending ??= fs.writeFile('shutdown', '1');
    process.once('SIGTERM', () => { void shutdownTrackedChildren().finally(() => process.exit(143)); });
    return { shutdownTrackedChildren };
  }
  if (specifier === 'orchestrator/previewServer') return {
    PREVIEW_PORT: 5432,
    startPreviewServer: async (log, working, dependencies) => {
      if (working !== workspace || dependencies !== workspace || !(await fs.readFile(log, 'utf8')).includes('build output')) throw new Error('server args');
      if (${JSON.stringify(outcome)} === 'server-fails') throw new Error('private server failure');
    },
    stopPreview: () => { process.stdout.write('stopped\\n'); }
  };
  if (specifier === 'orchestrator/landingBuild') return { runLandingBuild: async (working, dependencies, signal, log) => {
    if (working !== workspace || dependencies !== workspace || !(signal instanceof AbortSignal) || !path.isAbsolute(log)) throw new Error('build args');
    if (${JSON.stringify(outcome)} === 'build-fails') throw new Error('private build failure');
    return 'build output';
  } };
  throw new Error('unexpected module');
}
`);
  const child = spawn(process.execPath, ['--input-type=module', '-e', PREVIEW_FIXTURE_SCRIPT], {
    cwd: root, env: { ...process.env, HOME: root, NODE_OPTIONS: '', NODE_PATH: '' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '', terminated = false;
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  try {
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (!terminated && stdout.includes('@@fixture ready\n')) { terminated = true; child.kill('SIGTERM'); }
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    expect(code).toBe(outcome === 'ready' ? 143 : 1);
    expect(stderr).toBe('');
    expect(stdout).toBe(`@@fixture pid=${child.pid}\n@@fixture port=5432\n` + (outcome === 'build-fails' ? '' : '@@fixture built\n') +
      (outcome === 'ready' ? '@@fixture started\n@@fixture ready\n' : outcome === 'linux-http-fails' ? '@@fixture started\n' : '') + 'stopped\n');
    expect(await fs.readFile(path.join(root, 'shutdown'), 'utf8')).toBe('1');
  } finally { clearTimeout(timer); child.kill('SIGKILL'); }
});

it('loads the real fixture product modules through the plain Node product loader', async () => {
  const result = await exec(process.execPath, ['--input-type=module', '-e', `
    import { importTypeScriptModule } from './scripts/doctor.mjs';
    const root = process.cwd();
    const timer = setTimeout(() => { process.stderr.write('loader timeout'); process.exit(1); }, 5000);
    try {
      const { loadClientProfile } = await importTypeScriptModule(root, 'config/clientProfile');
      const { runLandingBuild, resolveNextCli } = await importTypeScriptModule(root, 'orchestrator/landingBuild');
      const { startPreviewServer, stopPreview } = await importTypeScriptModule(root, 'orchestrator/previewServer');
      if (![loadClientProfile, runLandingBuild, resolveNextCli, startPreviewServer, stopPreview].every(fn => typeof fn === 'function')) process.exitCode = 1;
    } finally { clearTimeout(timer); }
  `], { cwd: process.cwd(), timeout: 10000, env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' } });
  expect(result.stderr).toBe('');
}, 12000);

it('ties worker budgets to production, protocol and the buyer wait limit', async () => {
  const source = await fs.readFile('install/windows/lib/worker.ps1', 'utf8');
  const protocol = await fs.readFile('install/PROTOCOL.md', 'utf8');
  const guide = await fs.readFile('INSTALL-WITH-CLAUDE-WINDOWS.md', 'utf8');
  for (const [phase, budget] of Object.entries(WORKER_TIMEOUT_MS)) {
    const entry = source.match(new RegExp("(?:'" + phase + "'|\\b" + phase + ") = @\\(([^)]+)\\)"))!;
    expect(entry, phase).not.toBeNull();
    expect(budget).toBe(300000 + entry[1].split(',').map(Number).reduce((a, b) => a + b, 0));
    const row = protocol.split('## Windows background worker')[1].split('\n').find(line => line.startsWith('| ') && line.split(' | ')[0].slice(2).split(', ').includes(phase));
    expect(row, phase).toBeDefined();
    expect(row, phase).toMatch(new RegExp(' \\| ' + budget + ' \\|$'));
    expect(guide).toContain('start ' + phase);
  }
  expect(protocol).toContain('| net-probe | selection 3000000 + owner 720000 + home 120000 + mktemp 120000 + two staged files 720000 (three calls each) + probe 330000 (30000 + 20000 per Windows endpoint, 15 hosts) + cleanup 30000 | 5340000 |');
  expect(source).toContain('$budget = 110000');
  expect(guide).toContain('110 seconds per worker wait');
});
it.each(['start/WORKER_STARTED', 'running/WORKER_RUNNING'])('polls production workers after %s and emits fixed evidence', async started => {
  const h = harness({ 'start-node': [started], node: ['running/WORKER_RUNNING', 'skip/NODE_PRESENT'] });
  expect(await runInstallation(h.options)).toBe(0);
  const calls = h.calls.filter(c => c.step === 'node');
  expect(calls.map(c => c.operation)).toEqual(['start', 'wait', 'wait']);
  for (const c of calls) { expect(c.kind).toBe('board'); expect(c.env.CAMPAIGN_BOARD_TEST).toBeUndefined(); }
  expect(h.output).toContain(`@@ci worker step=node start=${started.startsWith('start') ? 0 : 30} waits=2 got=skip/NODE_PRESENT`);
  expect(h.output).toContain('@@ci step=ca got=skip/NET_CLEAN seconds=0.00');
  expect(h.calls.some(c => c.step === 'ca')).toBe(false);
});
it('bounds repeated worker waits and never starts the next phase on timeout', async () => {
  const h = harness({ node: Array(10000).fill('running/WORKER_RUNNING') });
  expect(await runInstallation(h.options)).toBe(1);
  expect(h.calls.filter(c => c.step === 'node' && c.operation === 'wait').length).toBeLessThanOrEqual(WORKER_TIMEOUT_MS.node / 1000);
  expect(h.calls.some(c => c.step === 'python')).toBe(false);
  expect(h.rows.at(-1).got).toBe('CI_WORKER_TIMEOUT');
});
it.each(['ok/NODE_OK', 'skip/NODE_PRESENT', 'fail/ADDTYPE_TEMP', 'need-user/CLAUDE_LOGIN', 'running/WRONG'])('checks worker terminal and running results: %s', async pair => {
  const h = harness({ node: [pair] });
  expect(await runInstallation(h.options)).toBe(['ok/NODE_OK', 'skip/NODE_PRESENT'].includes(pair) ? 0 : 1);
});
it('writes fixture answers in the state root after answers-ready reports none (guide step 8) and keeps them off argv', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-answers-')); temporaryRoots.push(root);
  await fs.mkdir(path.join(root, 'CampaignBoard'));
  const actions = createActions({ root: process.cwd(), directory: root, env: { ...env, LOCALAPPDATA: root }, emit: () => {}, capture: async () => {} });
  await actions('answers', {});
  expect(JSON.parse(await fs.readFile(path.join(root, 'CampaignBoard/answers.json'), 'utf8'))).toEqual({ name: 'Example Paper Kites', fact: 'A fictional shop making paper kites for workshops.' });
  const h = harness(); expect(await runInstallation(h.options)).toBe(0);
  expect(h.events.indexOf('answers-ready')).toBeLessThan(h.events.indexOf('answers'));
  expect(h.events.indexOf('answers')).toBeLessThan(h.events.indexOf('start-configure'));
  expect(JSON.stringify(h.calls)).not.toMatch(/Paper Kites|fictional shop|answers.json/);
});

it.each([
  ['provision', 'skip/WSLCONF_PRESENT'], ['net-probe', 'ok/NET_OK'],
  ['clone', 'skip/CLONE_PRESENT'], ['node', 'skip/NODE_PRESENT'], ['python', 'skip/PYTHON_PRESENT'],
  ['claude-install', 'skip/CLAUDE_PRESENT'], ['deps', 'skip/DEPS_PRESENT'], ['browser', 'skip/BROWSER_PRESENT'],
  ['configure', 'ok/CONFIGURE_PRESENT'], ['doctor', 'fail/DOCTOR_FAIL'], ['login-wait', 'ok/CLAUDE_READY'],
])('accepts only the phase-specific terminal contract for %s', async (phase, pair) => {
  const h = harness({ [phase]: phase === 'doctor' ? [pair, 'ok/DOCTOR_OK'] : [pair] });
  expect(await runInstallation(h.options)).toBe(0);
  expect(h.output).toContain(`@@ci worker step=${phase} start=0 waits=1 got=${pair}`);
  const wrong = harness({ [phase]: ['ok/WRONG_PHASE'] });
  expect(await runInstallation(wrong.options)).toBe(1);
  expect(wrong.rows.at(-1)).toMatchObject({ step: phase, got: 'ok/WRONG_PHASE' });
});
it.each(['ok/CA_IMPORTED', 'skip/CA_PRESENT', 'fail/NET_ROOT_CHANGED'])('runs CA only after inspected network and checks %s', async pair => {
  const h = harness({ network: ['ok/NET_INSPECTED'], ca: [pair] });
  expect(await runInstallation(h.options)).toBe(pair.startsWith('fail') ? 1 : 0);
  expect(h.calls.filter(c => c.step === 'ca').map(c => [c.kind, c.operation])).toEqual([['board', 'start'], ['board', 'wait']]);
  expect(h.events.indexOf('wait-ca')).toBeLessThan(h.events.indexOf('source') === -1 ? Infinity : h.events.indexOf('source'));
});
it.each(['need-user/ANSWERS_NONE', 'ok/ANSWERS_PRESENT', 'ok/CONFIGURE_READY', 'ok/ANSWERS_RETAINED', 'need-user/ANSWERS_BUSY', 'fail/ADDTYPE_TEMP'])('checks answers-ready before writing answers and starting configure: %s', async pair => {
  // A fresh runner must report none; anything else means stale state or a fault.
  const h = harness({ 'answers-ready': [pair] });
  const fresh = pair === 'need-user/ANSWERS_NONE';
  expect(await runInstallation(h.options)).toBe(fresh ? 0 : 1);
  expect(h.events.includes('answers')).toBe(fresh);
  expect(h.events.includes('start-configure')).toBe(fresh);
});
it.each(['ok/WRONG', 'start/WRONG', 'fail/ADDTYPE_TEMP'])('rejects an invalid worker start: %s', async pair => {
  const h = harness({ 'start-node': [pair] });
  expect(await runInstallation(h.options)).toBe(1);
  expect(h.events).not.toContain('wait-node');
  expect(h.output.filter(line => line.startsWith('@@ci worker step=node '))).toHaveLength(1);
});
it('validates worker attempt metadata, running codes and exit codes', () => {
  const result = { ...native('node', 'running/WORKER_RUNNING'), stdout: `@@board step=node status=running code=WORKER_RUNNING attempt=${'a'.repeat(32)}\n` };
  expect(parseProtocol(result, 'node', 'wait').pair).toBe('running/WORKER_RUNNING');
  for (const changed of [{ ...result, exitCode: 0 }, { ...result, stdout: result.stdout.replace('WORKER_RUNNING', 'OTHER') },
    { ...result, stdout: result.stdout.replace('a'.repeat(32), 'private-path') }]) {
    expect(() => parseProtocol(changed, 'node', 'wait')).toThrow('PROTOCOL_ERROR');
  }
  expect(() => parseProtocol(native('node', 'start/WORKER_STARTED'), 'node', 'wait')).toThrow('PROTOCOL_ERROR');
  expect(() => parseProtocol(result, 'node')).toThrow('PROTOCOL_ERROR');
});

it('records one complete worker duration across start and repeated waits', async () => {
  const h = harness({ node: ['running/WORKER_RUNNING', 'ok/NODE_OK'] });
  expect(await runInstallation(h.options)).toBe(0);
  expect(h.rows.filter(row => row.step === 'node')).toEqual([
    { step: 'node', expected: 'ok/NODE_OK, skip/NODE_PRESENT', got: 'ok/NODE_OK', seconds: 4 },
  ]);
});

it('fails when the answers file is still in the state root after configure (buyer data left behind)', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'job-a-answers-gone-')); temporaryRoots.push(root);
  await fs.mkdir(path.join(root, 'CampaignBoard'));
  const actions = createActions({ root: process.cwd(), directory: root, env: { ...env, LOCALAPPDATA: root }, emit: () => {}, capture: async () => {} });
  await actions('answers', {});
  await expect(actions('answers-gone', {})).rejects.toThrow('CI_ANSWERS_LEFT');
  await fs.rm(path.join(root, 'CampaignBoard/answers.json'));
  await expect(actions('answers-gone', {})).resolves.toBeUndefined();
  const h = harness(); expect(await runInstallation(h.options)).toBe(0);
  expect(h.events.indexOf('wait-configure')).toBeLessThan(h.events.indexOf('answers-gone'));
  expect(h.events.indexOf('answers-gone')).toBeLessThan(h.events.indexOf('start-doctor'));
});

it('prints only updater machine diagnostics from the private advance log', async () => {
  const output: string[] = [];
  const line = '@@diag update reason=socket-unattributed pid=0 comm=unknown inode=1234';
  const actions = createActions({ root: process.cwd(), directory: '/tmp', env: { ...env, LOCALAPPDATA: '/tmp' },
    emit: (s: string) => output.push(s), capture: async (spec: any) => {
      expect(spec.step).toBe('advance-diagnostics');
      expect(spec.args.join(' ')).toContain('advance.stderr.log');
      return {exitCode:0, stdout: `private text\n${line}\n@@diag update reason=bad pid=0 comm=/home/buyer inode=0\n`};
    } });
  await actions('advance-diagnostics', {});
  expect(output).toEqual([line]);
});

it('collects diagnostics for an accepted advance refusal returned by start and wait', async () => {
  const h = harness({ 'start-advance': ['need-user/UPDATE_BUSY'], advance: ['need-user/UPDATE_BUSY'] });
  const result = await runInstallation({ ...h.options, mode: 'update',
    afterLaunch: async ({worker}: any) => { await worker('advance', ['need-user/UPDATE_BUSY']); } });
  expect(result).toBe(0);
  expect(h.events.filter(e => e === 'advance-diagnostics')).toHaveLength(2);
});

it.each(['fail/DOCTOR_FAIL', 'fail/STEP_TIMEOUT'])('collects doctor evidence before cleanup and preserves %s', async pair => {
  const h = harness({ doctor: [pair, 'ok/DOCTOR_OK'] });
  h.options.actions = async name => {
    h.events.push(name);
    if (name === 'release') return { curlPrefix: 'fake' };
    if (name === 'linux-user') return 'runner';
    if (name === 'doctor-diagnostics') throw Error('evidence unavailable');
  };
  const code = await runInstallation(h.options);
  expect(code).toBe(pair === 'fail/DOCTOR_FAIL' ? 0 : 1);
  expect(h.events.filter(e => e === 'doctor-diagnostics')).toHaveLength(1);
  expect(h.events.indexOf('doctor-diagnostics')).toBeLessThan(h.events.indexOf('cleanup'));
  expect(h.output).toContain('@@ci doctor diagnostics=unavailable');
});

it('reads bounded doctor evidence as the board user and redacts report and private log', async () => {
  const calls: any[] = [], output: string[] = [];
  const last = JSON.stringify({ schema: 1, ok: false, checks: [{ id: 'legacy-data-directory', status: 'fail', summary: 'mode 755' }] });
  const actions = createActions({ root: process.cwd(), directory: '/tmp/fixture', env: { ...env, LOCALAPPDATA: '/tmp/local' },
    emit: (line: string) => output.push(line), capture: async (spec: any) => {
      calls.push(spec); return { exitCode: 0, stdout: '{"schema":1,"ok":true,"checks":[]}\n' + last + '\nAuthorization: secret-canary\n' };
    } });
  await actions('doctor-diagnostics', { name: 'board' });
  expect(calls).toHaveLength(1);
  expect(calls[0].args.slice(0, 4)).toEqual(['-d', 'Ubuntu-24.04', '-u', 'board']);
  expect(calls[0].args.at(-1)).toContain('/usr/bin/tail -c 65536');
  expect(calls[0].env).toMatchObject({ WSLENV: '', WSL_UTF8: '1' });
  expect(output.join('\n')).toContain(last);
  expect(output.join('\n')).toContain('@@ci doctor-run-log');
  expect(output.join('\n')).not.toContain('secret-canary');
  expect(output.join('\n')).toContain('[redacted]');
});
