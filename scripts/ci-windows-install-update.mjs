// Published v0.1.0 -> checked-out release, on a disposable public Windows runner.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildCiRelease, createActions, createCapture, fakeCurlSource, parseBootstrapTokens,
  diagnosticFiles, redactTail, tailFile, BOARD_MARKER, productEnvironment, refusal, runInstallation, SHORTCUT_CHECK, stageBootstrap, startBackground, summaryRow, validPins } from './ci-windows-install.mjs';

export const PUBLISHED = Object.freeze({ tag: 'win-v0.1.0', commit: '24430100cbccdaa3e6c7d95d66a04252bf5e89bc',
  guide: '9b5dfd0cee4357515ffa750fdd54609cff9a793d', sha256: 'bb52be78e728bcd92646c8e507e3db1a10b0680162e4246c87a5d92f1f318294' });
const MINUTE = 60000;
const ensure = (condition, code) => { if (!condition) throw new Error(code); };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const quotePS = value => "'" + value.replaceAll("'", "''") + "'";
const PS = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command'];
export function unreadablePids(text) {
  const pids = new Set();
  for (const line of text.split(/\r?\n/)) {
    const match = /^@@diag update reason=proc-unreadable pid=([1-9][0-9]*)(?: [^\r\n]*)?$/.exec(line);
    if (match && Number(match[1]) <= 2147483647) pids.add(Number(match[1]));
  }
  return [...pids].slice(0, 8);
}

export async function probeUnreadable({ root, capture, emit, env, name, pid, pids = [pid] }) {
  try {
    ensure(/^[a-z_][a-z0-9_-]{0,31}$/.test(name), 'CI_LINUX_NAME_INVALID');
    ensure(pids.length > 0 && pids.length <= 8 && pids.every(value => Number.isInteger(value) && value > 0 && value <= 2147483647), 'CI_UNREADABLE_PID');
    pid = pids[0];
    const stdin = await fs.readFile(path.join(root, 'scripts/ci-windows-install-unreadable-probe.py'), 'utf8');
    const result = await capture({ step: 'unreadable-probe', executable: 'wsl.exe',
      args: ['-d', 'Ubuntu-24.04', '-u', 'root', '--exec', '/usr/bin/env', '-i', '/usr/bin/python3', '-I', '-', pids.join(','), name],
      stdin, timeoutMs: 60000, env: { ...productEnvironment(env, 'board'), WSL_UTF8: '1', WSLENV: '' } });
    for (const line of (result.stdout || '').split(/\r?\n/)) {
      if (/^@@ci unreadable pid=[1-9][0-9]* [A-Za-z0-9_]+=/.test(line)) emit(line);
    }
    ensure(result.exitCode === 0 && !result.timedOut && !result.truncated, 'CI_UNREADABLE_PROBE_FAILED');
  } catch {
    // Evidence must never replace the original advance refusal.
    emit(`@@ci unreadable pid=${pid} probe=unavailable`);
  }
}
export function verifyPublishedZip(bytes, expected = PUBLISHED.sha256) {
  ensure(/^[a-f0-9]{64}$/.test(expected) && digest(bytes) === expected, 'CI_PUBLISHED_SHA256');
}
export function publishedBootstrap(guide, repository) {
  const blocks = [...guide.matchAll(/^```powershell bootstrap\r?\n([\s\S]*?)^```\s*$/gm)];
  ensure(blocks.length === 1, 'CI_PUBLISHED_GUIDE');
  const body = blocks[0][1];
  for (const [key, value] of Object.entries({ BoardZipUrl: `https://github.com/${repository}/releases/download/${PUBLISHED.tag}/board.zip`, BoardZipSha256: PUBLISHED.sha256, BoardCommit: PUBLISHED.commit })) {
    const lines = body.split(/\r?\n/).filter(line => line.startsWith('$' + key + ' = '));
    ensure(lines.length === 1 && lines[0] === `$${key} = '${value}'`, 'CI_PUBLISHED_GUIDE');
  }
  return body;
}
export function downloadSpec(env, url, destination) {
  ensure(typeof env.SystemRoot === 'string' && path.win32.isAbsolute(env.SystemRoot), 'CI_SYSTEM_ROOT');
  ensure(/^https:\/\/(github\.com|raw\.githubusercontent\.com)\//.test(url), 'CI_DOWNLOAD_URL');
  return { executable: path.win32.join(env.SystemRoot, 'System32', 'curl.exe'),
    args: ['-q', '--fail', '--silent', '--show-error', '--location', '--proto', '=https', '--proto-redir', '=https',
      '--ssl-revoke-best-effort', '--retry', '3', '--max-time', '480', '--max-filesize', '268435456', '--output', destination, url], timeoutMs: 10 * MINUTE };
}
export function assertSnapshot(snapshot, commit) {
  ensure(snapshot?.head === commit, 'CI_HEAD_MISMATCH');
  // In particular, never silently repair Next-generated tracked files in v0.1.0.
  ensure(snapshot.trackedClean === true, 'CI_TRACKED_CHANGED_AFTER_RUN');
  for (const key of ['data', 'runs', 'env', 'modules', 'modulesExpected']) ensure(/^[a-f0-9]{64}$/.test(snapshot[key]), 'CI_SNAPSHOT_INVALID');
  ensure(snapshot.modules === snapshot.modulesExpected, 'CI_DEPS_MARKER');
}
export function assertPreserved(before, after, commit, updated = true) {
  assertSnapshot(after, commit);
  ensure(['data', 'runs', 'env'].every(key => before[key] === after[key]), 'CI_BUYER_DATA_CHANGED');
  if (updated) {
    ensure(after.previous === true, 'CI_PREVIOUS_MISSING');
    ensure(after.journal === 'done', 'CI_LAUNCH_GATE_CLOSED');
    ensure(after.noUpdateFolders === true, 'CI_UPDATE_FOLDERS_REMAIN');
  } else {
    ensure([null, 'rolled-back'].includes(after.journal), 'CI_ROLLBACK_JOURNAL');
    ensure(before.modules === after.modules, 'CI_DEPS_MARKER');
  }
}
export function crashEnvironment(env, armed) {
  if (!armed) return env;
  ensure(env.CAMPAIGN_BOARD_CI_RUNNER === '1', 'CI_CRASH_GUARD');
  return { ...env, CAMPAIGN_BOARD_TEST: '1', CAMPAIGN_BOARD_CI_UPDATE_CRASH: 'after-env' };
}

// Uses the same strict protocol parser, worker polling/budgets, and effects as Job A.
export async function runUpdateLeg({ context, effect, product, worker, crash = false, survivor = false }) {
  await effect('buyer-markers');
  await effect('next-release');
  context.commit = context.nextCommit;
  await product('bootstrap', 'bootstrap', [], 17 * MINUTE);
  const status = await product('board', 'status', [], 2 * MINUTE, ['ok/STATUS_READY', 'ok/STATUS_ENABLED']);
  if (status.code === 'STATUS_READY') await product('board', 'enable-wsl', [], 10 * MINUTE, ['skip/WSL_PRESENT']);
  await product('board', 'distro', [], 6 * MINUTE, ['ok/DISTRO_OK']);
  await product('board', 'network', [], 4 * MINUTE, ['ok/NET_CLEAN']);
  await worker('provision', ['skip/WSLCONF_PRESENT']);
  await worker('net-probe', ['ok/NET_OK']);
  await product('board', 'source', [context.repository, context.commit], 2 * MINUTE);
  await product('board', 'update-check', [], 2 * MINUTE, ['ok/UPDATE_AVAILABLE']);
  if (survivor) {
    await effect('kill-launcher');
    const server = await effect('assert-server');
    if (server?.server === 'gone') await effect('launch-board');
    await worker('advance', ['need-user/UPDATE_BOARD_OPEN']);
    await worker('advance', ['need-user/UPDATE_BOARD_OPEN']);
    await worker('advance', ['ok/UPDATE_ADVANCED'], ['--stop-board']);
  } else {
    await worker('advance', ['need-user/UPDATE_BOARD_OPEN']);
    await effect('stop-board', 'board closed by terminating its console process tree');
    await effect('assert-stopped');
    if (crash) {
      await effect('arm-crash');
      try { await worker('advance', ['fail/PROTOCOL_ERROR']); }
      finally { await effect('disarm-crash'); }
      await effect('assert-env-moved');
      await effect('crash-launch-gate');
      const recovered = await worker('advance', ['need-user/UPDATE_ROLLED_BACK']);
      ensure(recovered.code === 'UPDATE_ROLLED_BACK', 'CI_CRASH_RECOVERY');
      await effect('assert-rollback');
      await product('board', 'update-check', [], 2 * MINUTE, ['need-user/UPDATE_JOURNAL_PENDING']);
    }
    await worker('advance', ['ok/UPDATE_ADVANCED']);
  }
  await worker('clone', ['skip/CLONE_PRESENT']);
  // The current guide orders Python before Claude; all steps are mandatory.
  for (const [step, accepted] of [
    ['node', ['ok/NODE_OK', 'skip/NODE_PRESENT']], ['python', ['ok/PYTHON_OK', 'skip/PYTHON_PRESENT']],
    ['claude-install', ['ok/CLAUDE_INSTALLED', 'skip/CLAUDE_PRESENT']],
  ]) await worker(step, accepted);
  await product('board', 'claude-status', [], 4 * MINUTE, ['ok/CLAUDE_READY']);
  await worker('deps', ['ok/DEPS_OK', 'skip/DEPS_PRESENT']);
  await worker('browser', ['ok/BROWSER_OK', 'skip/BROWSER_PRESENT']);
  await product('board', 'answers-ready', [], 10 * MINUTE, ['ok/CONFIGURE_READY']);
  await worker('configure', ['ok/CONFIGURE_PRESENT']);
  await effect('doctor-baseline');
  await worker('doctor', ['ok/DOCTOR_OK']);
  await effect('doctor-report');
  await effect('assert-done'); // Catches update-completion warnings even with DOCTOR_OK.
  await product('board', 'shortcut', [context.name], 17 * MINUTE);
  await effect('check-shortcut');
  await effect('launch-board'); // Job A's exact stored shortcut, two real Windows HTTP probes.
  await effect('assert-preserved');
}

export function createUpdateActions({ root, directory, env, capture, emit, base, assets, crashState, request = fetch, verifyZip = verifyPublishedZip }) {
  const clean = productEnvironment(env, 'board');
  const state = path.join(env.LOCALAPPDATA, 'CampaignBoard');
  let before, survivingServer;
  const checked = async spec => {
    const result = await capture({ env: clean, ...spec });
    ensure(result.exitCode === 0 && !result.timedOut && !result.truncated, 'CI_UPDATE_CHECK_FAILED');
    return result.stdout;
  };
  const stage = async (bootstrap, zip, url) => {
    await fs.mkdir(state, { recursive: true });
    await fs.writeFile(path.join(state, 'bootstrap.ps1'), bootstrap);
    const curlPrefix = path.join(directory, 'fake-curl.mjs').replaceAll('\\', '/');
    ensure(/^[A-Za-z0-9._:/=@+,-]+$/.test(curlPrefix), 'CI_CURL_PREFIX_INVALID');
    await fs.writeFile(curlPrefix, fakeCurlSource(zip, url, parseBootstrapTokens(bootstrap)));
    return curlPrefix;
  };
  const probe = async (operation, context) => {
    ensure(/^[a-z_][a-z0-9_-]{0,31}$/.test(context.name), 'CI_LINUX_NAME_INVALID');
    const script = await fs.readFile(path.join(root, 'scripts/ci-windows-install-update-probe.py'), 'utf8');
    const output = await checked({ step: operation, executable: 'wsl.exe', env: { ...clean, WSL_UTF8: '1', WSLENV: '' }, timeoutMs: 10 * MINUTE,
      args: ['-d', 'Ubuntu-24.04', '-u', context.name, '--cd', '~', '--exec', '/usr/bin/env', '-i', '/usr/bin/python3', '-I', '-',
        operation, context.repository, operation === 'seed' || operation === 'rollback' ? PUBLISHED.commit : context.nextCommit, PUBLISHED.commit], stdin: script });
    return JSON.parse(output);
  };
  const assertStopped = async () => {
    const responses = await Promise.all(Array.from({ length: 10 }, async (_, i) => {
      let response;
      try { response = await request(`http://127.0.0.1:${4310 + i}`, { redirect: 'manual', signal: AbortSignal.timeout(2000) }); }
      catch { return false; }
      try { await response.body?.cancel(); } catch { /* The port already answered. */ }
      return true;
    }));
    ensure(!responses.some(Boolean), 'CI_BOARD_STILL_OPEN');
  };
  return async (action, context) => {
    switch (action) {
      case 'advance-diagnostics': {
        try { await base(action, context); }
        finally {
          // The worker's diagnostics live here, not in board wait's stdout.
          const text = await fs.readFile(path.join(state, 'advance.stderr.log'), 'utf8').catch(() => '');
          const pids = unreadablePids(text);
          if (pids.length) await probeUnreadable({ root, capture, emit, env, name: context.name, pids });
        }
        return;
      }
      case 'release': {
        // Download exactly once; all three clean installations consume the same verified bytes.
        if (!assets.published) {
          const zip = path.join(assets.directory, 'published.zip'), guideFile = path.join(assets.directory, 'published-guide.md');
          const url = `https://github.com/${context.repository}/releases/download/${PUBLISHED.tag}/board.zip`;
          await checked({ step: 'download-published', ...downloadSpec(env, url, zip) });
          verifyZip(await fs.readFile(zip));
          await checked({ step: 'download-guide', ...downloadSpec(env, `https://raw.githubusercontent.com/${context.repository}/${PUBLISHED.guide}/INSTALL-WITH-CLAUDE-WINDOWS.md`, guideFile) });
          assets.published = { zip, url, bootstrap: publishedBootstrap(await fs.readFile(guideFile, 'utf8'), context.repository) };
          emit(`@@ci published tag=${PUBLISHED.tag} sha256=${PUBLISHED.sha256} X=${PUBLISHED.commit} Y=${PUBLISHED.guide}`);
        }
        const { bootstrap, zip, url } = assets.published;
        // Override only the initial install source; retain the checked-out X for N+1.
        return { curlPrefix: await stage(bootstrap, zip, url), nextCommit: context.commit, commit: PUBLISHED.commit };
      }
      case 'next-release': {
        if (!assets.next) {
          // Child keeps packaging bounded, just like Job A.
          await checked({ step: 'build-next', executable: process.execPath,
            args: [fileURLToPath(import.meta.url), '--build-next'], timeoutMs: 10 * MINUTE });
          assets.next = JSON.parse(await fs.readFile(path.join(assets.directory, 'release.json'), 'utf8'));
        }
        const url = `https://github.com/${context.repository}/releases/download/ci-job-a/board.zip`;
        const template = await fs.readFile(path.join(root, 'install/windows/bootstrap.ps1'), 'utf8');
        context.curlPrefix = await stage(stageBootstrap(template, { url, sha256: assets.next.sha256, commit: context.nextCommit }), assets.next.zip, url);
        return;
      }
      case 'buyer-markers':
        before = await probe('seed', context); assertSnapshot(before, PUBLISHED.commit);
        emit(`@@ci v010-tracked-clean=1 env-recorded=yes node-modules-marker-sha256=${before.modules}`);
        await fs.writeFile(path.join(directory, 'before.json'), JSON.stringify(before)); return;
      case 'assert-preserved': {
        const after = await probe('snapshot', context); assertPreserved(before, after, context.nextCommit);
        await fs.writeFile(path.join(directory, 'after.json'), JSON.stringify(after));
        emit('@@ci update-preserved data=1 runs=1 env-match=yes previous=1 tracked-clean=1 journal=done'); return;
      }
      case 'assert-rollback': assertPreserved(before, await probe('rollback', context), PUBLISHED.commit, false); return;
      case 'assert-done': ensure((await probe('journal', context)).journal === 'done', 'CI_LAUNCH_GATE_CLOSED'); return;
      case 'assert-env-moved': ensure((await probe('env-moved', context)).moved === true, 'CI_CRASH_NOT_REACHED'); return;
      case 'arm-crash': crashState.armed = true; return;
      case 'disarm-crash': crashState.armed = false; return;
      case 'assert-stopped': await assertStopped(); return;
      case 'kill-launcher': {
        survivingServer = await probe('kill-launcher', context);
        ensure(survivingServer.launcherGone === true && Number.isInteger(survivingServer.pid) && survivingServer.pid > 1 &&
          typeof survivingServer.started === 'string' && /^start=[^\s:]+:[0-9]+$/.test(survivingServer.started) &&
          Number.isInteger(survivingServer.port) && survivingServer.port >= 4310 && survivingServer.port < 4320, 'CI_SURVIVOR_IDENTITY');
        return;
      }
      case 'assert-server': {
        const current = await probe('survivor', context);
        ensure(survivingServer && current.launcherGone === true &&
          ['pid', 'started', 'port'].every(key => current[key] === survivingServer[key]), 'CI_SURVIVOR_IDENTITY');
        if (current.server === 'gone') {
          emit('@@ci survivor=not-reproducible server-died-with-launcher=1');
          return current;
        }
        let answered = false;
        try {
          const response = await request(`http://127.0.0.1:${current.port}`, {redirect:'error', signal:AbortSignal.timeout(2000)});
          const html = await response.text();
          answered = response.status === 200 && html.includes(BOARD_MARKER) && html.includes('--font-heebo') && html.includes('/_next/');
        } catch { /* A failed HTTP probe cannot prove survival. */ }
        ensure(answered, 'CI_SERVER_DID_NOT_SURVIVE');
        emit('@@ci launcher-killed launcher-gone=yes server-identity=yes server-still-answers=yes'); return;
      }
      case 'crash-launch-gate': {
        // The stored shortcut still names v0.1.0 launch.sh in the unswapped live folder.
        // Redirected stdin is EOF so its visible-console failure prompt cannot hang CI.
        const out = path.join(directory, 'crash-launch.stdout'), err = path.join(directory, 'crash-launch.stderr');
        const input = path.join(directory, 'empty-stdin'); await fs.writeFile(input, '');
        const result = await capture({ step: action, executable: 'powershell.exe', env: clean, timeoutMs: 3 * MINUTE,
          args: [...PS, "$ErrorActionPreference='Stop'; " + SHORTCUT_CHECK + `
$p = Start-Process -FilePath $link.TargetPath -ArgumentList $link.Arguments -WorkingDirectory $link.WorkingDirectory -WindowStyle Hidden -RedirectStandardInput ${quotePS(input)} -RedirectStandardOutput ${quotePS(out)} -RedirectStandardError ${quotePS(err)} -PassThru;
$null = $p.Handle;
try { if (!$p.WaitForExit(120000)) { exit 124 }; $p.WaitForExit(); exit $p.ExitCode }
finally { if (!$p.HasExited) { & taskkill.exe /PID $p.Id /T /F | Out-Null } }`] });
        const catalog = JSON.parse(await fs.readFile(path.join(state, 'releases', PUBLISHED.commit, 'install/messages-he.json'), 'utf8'));
        ensure(typeof catalog['launcher.failed'] === 'string' && catalog['launcher.failed'].length > 0, 'CI_CRASH_LAUNCH_GATE');
        ensure(!result.timedOut && !result.truncated && result.exitCode === 20 &&
          (await fs.readFile(out, 'utf8')).includes(catalog['launcher.failed']), 'CI_CRASH_LAUNCH_GATE');
        await assertStopped();
        ensure((await probe('no-server', context)).noServer === true, 'CI_CRASH_LAUNCH_GATE');
        // v0.1.0 suppresses preview helper stderr and emits only launcher.failed
        // for missing .env.local. assert-env-moved proves absence separately.
        emit('@@ci crash-launch-gate old-launcher=1 exit=20 no-server=1 cause-log=unavailable'); return;
      }
      default: return base(action, context);
    }
  };
}

export async function runPublishedUpdate({ platform, env, emit, cleanup = false,
  captureFactory = createCapture, actionsFactory = createActions, install = runInstallation }) {
  const identity = 'windows-update driver=ci-windows-install-update.mjs';
  const reason = refusal(platform, env);
  if (reason || !env.RUNNER_TEMP || !env.LOCALAPPDATA || env.CAMPAIGN_BOARD_CI_RUNNER !== '1') {
    emit(`@@ci ${identity} update-refused=1`); return 2;
  }
  const directory = path.join(env.RUNNER_TEMP, 'job-update');
  const summary = path.join(directory, 'summary.md');
  const assets = { directory };
  let active = 'transition/summary', lastCapture = () => undefined;
  const diagnose = async (step, result) => {
    emit(`@@ci ${identity} failed step=${step}`);
    for (const file of diagnosticFiles(step, result, lastCapture())) {
      emit(`@@ci diagnostic=${path.basename(file)}`);
      // Probe snapshots keep the env digest private even on a failed assertion.
      const tail = (await tailFile(file)).replace(/("env"\s*:\s*)"[^"]*"/g, '$1"[redacted]"');
      emit(redactTail(tail, env.USERPROFILE));
    }
  };
  const transition = async (step, operation) => {
    active = 'transition/' + step;
    const started = performance.now();
    await operation();
    await fs.appendFile(summary, summaryRow({step:active, expected:'ok', got:'ok', seconds:(performance.now()-started)/1000}));
  };
  try {
    await fs.mkdir(directory, { recursive: true });
    if (!cleanup) {
      await fs.writeFile(summary, '# windows-update: ci-windows-install-update.mjs\n\nPublished update, C3 retry, and surviving server recovery.\nThe board is closed by terminating its console process tree.\n\n| Step | Expected | Got | Seconds |\n| --- | --- | --- | --- |\n');
      await transition('pins', async () => validPins(env));
    }
    for (const leg of ['update', 'crash', 'survivor']) {
      active = `transition/${leg}-setup`;
      const legDirectory = path.join(directory, leg);
      await fs.mkdir(legDirectory, { recursive: true });
      const { capture, last } = captureFactory(legDirectory, productEnvironment(env, 'board'));
      lastCapture = last;
      let diagnosticStep, launches = 0;
      const trackedCapture = spec => capture({...spec, diagnosticStep});
      const base = actionsFactory({ root: process.cwd(), directory: legDirectory, env, capture: trackedCapture, emit,
        background: spec => startBackground({ ...spec, stem: `update-launch-${++launches}` }) });
      if (cleanup) {
        try { await base('cleanup', {}); }
        catch {
          await fs.appendFile(summary, summaryRow({step:`cleanup/${leg}`,expected:'ok',got:'CI_UPDATE_CLEANUP',seconds:0}));
          await diagnose('cleanup');
        }
        continue;
      }
      const crashState = { armed: false };
      const perform = createUpdateActions({ root: process.cwd(), directory: legDirectory, env, capture: trackedCapture, emit, base, assets, crashState });
      const actions = (action, context) => { diagnosticStep = action; return perform(action, context); };
      active = `transition/${leg}-installation`;
      const result = await install({ platform, env, mode: 'update', leg, actions, emit,
        runner: spec => capture({ ...spec, env: crashEnvironment(spec.env, crashState.armed && spec.step === 'advance' && spec.operation === 'start') }),
        clock: { now: () => performance.now(), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) },
        record: row => fs.appendFile(summary, summaryRow({ ...row, step: leg + '/' + row.step })), diagnose,
        afterLaunch: helpers => runUpdateLeg({ ...helpers, crash: leg === 'crash', survivor: leg === 'survivor' }),
      });
      if (result !== 0) {
        await fs.appendFile(summary, summaryRow({step:active,expected:'ok',got:'CI_UPDATE_LEG_FAILED',seconds:0}));
        emit(`@@ci ${identity} failed leg=${leg}`); return result;
      }
      if (leg !== 'survivor') {
        // Each scenario starts with an independent v0.1.0 install. Only discard
        // the disposable distro this driver's preflight proved absent and created.
        await transition(`${leg}-ownership`, async () => {
          ensure(await fs.readFile(path.join(legDirectory, 'distro-registered'), 'utf8').catch(() => '') === 'Ubuntu-24.04\n', 'CI_DISTRO_OWNERSHIP');
        });
        await transition(`${leg}-shortcut`, async () => {
          const result = await capture({ step: `${leg}-shortcut`, diagnosticStep: active, executable: 'powershell.exe',
            args: [...PS, "$ErrorActionPreference='Stop'; " + SHORTCUT_CHECK +
              "if (!(Test-PhaseOwnedFile $record.Path $record.Path $record.Sha256)) { throw 'CI_SHORTCUT_OWNERSHIP' }; Remove-Item -LiteralPath $record.Path -Force"],
            timeoutMs: 2 * MINUTE, env: productEnvironment(env, 'board') });
          ensure(result.exitCode === 0 && !result.timedOut && !result.truncated, 'CI_SHORTCUT_RESET');
        });
        await transition(`${leg}-distro`, async () => {
          const result = await capture({ step: `${leg}-distro`, diagnosticStep: active, executable: 'wsl.exe', args: ['--unregister', 'Ubuntu-24.04'],
            timeoutMs: 2 * MINUTE, env: productEnvironment(env, 'board') });
          ensure(result.exitCode === 0 && !result.timedOut && !result.truncated, 'CI_DISTRO_RESET');
        });
        await transition(`${leg}-state`, async () => {
          // Same parent guarantees a same-volume rename even when RUNNER_TEMP is D:.
          const archived = path.join(env.LOCALAPPDATA, 'CampaignBoard-ci-' + leg + '-' + randomUUID());
          await fs.rename(path.join(env.LOCALAPPDATA, 'CampaignBoard'), archived);
          await fs.rm(path.join(legDirectory, 'distro-registered'));
        });
      }
    }
    return 0;
  } catch (error) {
    const code = /^CI_[A-Z0-9_]+$/.test(error.message) ? error.message : 'CI_UPDATE_DRIVER_FAILED';
    await fs.appendFile(summary, summaryRow({step:active,expected:'ok',got:code,seconds:0})).catch(() => {});
    await diagnose(active).catch(() => emit(`@@ci ${identity} diagnostics=failed`));
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    ensure(process.argv.length === 3 && process.argv[2] === '--build-next' && !refusal(process.platform, process.env), 'CI_BUILD_REFUSED');
    const { commit } = validPins(process.env), directory = path.join(process.env.RUNNER_TEMP, 'job-update');
    const built = await buildCiRelease({ root: process.cwd(), commit, destination: path.join(directory, 'next.zip') });
    await fs.writeFile(path.join(directory, 'release.json'), JSON.stringify(built));
  } catch { process.stderr.write('CI_RELEASE_BUILD_FAILED\n'); process.exitCode = 1; }
}
