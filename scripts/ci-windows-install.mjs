#!/usr/bin/env node
// Job A is a disposable, public GitHub Windows runner experiment, not an installer.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildReleaseZip } from './package-client.mjs';
import { createFilterActions, FILTER_PHASES } from './ci-windows-filter.mjs';

const MINUTE = 60000;
const PS_ARGS = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command'];
const CURRENT = "$current = Get-Content -LiteralPath (Join-Path $env:LOCALAPPDATA 'CampaignBoard/current.json') -Raw -Encoding UTF8 | ConvertFrom-Json; ";
const RELEASE = "(Join-Path (Join-Path $env:LOCALAPPDATA 'CampaignBoard/releases') $current.commit)";
export const BOARD_MARKER = '<html lang="he" dir="rtl">'; // app/layout.tsx root layout.
export const PREVIEW_MARKER = '\u05e1\u05d1\u05d9\u05d1\u05ea \u05d3\u05e4\u05d9 \u05d4\u05e0\u05d7\u05d9\u05ea\u05d4 \u05de\u05d5\u05db\u05e0\u05d4';
export const WSL_CONF = '# Job A preserves this comment byte-for-byte\n[automount]\nenabled=true\n';
export const ANSWERS = { name: 'Example Paper Kites', fact: 'A fictional shop making paper kites for workshops.' };
// Retained foreground bounds, including the existing two-minute margin.
export const PHASE_MINUTES = Object.freeze({ 'linux-name': 42, network: 4,
  'claude-status': 4, shortcut: 17 });
// Production worker ceilings include setup, cleanup and publication. Tests tie
// these values to Get-WorkerPhaseTimeout and the protocol table.
export const WORKER_TIMEOUT_MS = Object.freeze({ ca: 1215000, provision: 9300000,
  'net-probe': 5340000, clone: 5880000, node: 5040000, python: 5040000,
  'claude-install': 5340000, deps: 5940000, browser: 5940000, configure: 6060000,
  doctor: 4440000, 'login-wait': 900000, advance: 1800000 });
const WORKER_CALL_MS = 600000; // Buyer's maximum tool timeout, including startup.
const WORKER_POLL_MS = 1000;
const EXPECTED = {
  status: ['ok/STATUS_READY', 'ok/STATUS_ENABLED'],
  'update-check': ['ok/UPDATE_AVAILABLE'], advance: ['ok/UPDATE_ADVANCED'],
  bootstrap: ['ok/BOOT_OK'], 'enable-wsl': ['ok/WSL_ENABLED', 'skip/WSL_PRESENT', 'running/UAC_STARTED'],
  'wait-enable-wsl': ['ok/WSL_ENABLED', 'running/WSL_INSTALLING', 'running/UAC_WAITING'],
  distro: ['ok/DISTRO_OK', 'need-user/DISTRO_FIRST_RUN'], source: ['ok/SOURCE_SAVED'],
  'linux-name': ['ok/LINUX_NAME_SAVED'], provision: ['ok/WSLCONF_UPDATED', 'skip/WSLCONF_PRESENT'],
  network: ['ok/NET_CLEAN', 'ok/NET_INSPECTED'], ca: ['ok/CA_IMPORTED', 'skip/CA_PRESENT'], 'net-probe': ['ok/NET_OK'], clone: ['ok/CLONE_OK', 'skip/CLONE_PRESENT'],
  node: ['ok/NODE_OK', 'skip/NODE_PRESENT'], python: ['ok/PYTHON_OK', 'skip/PYTHON_PRESENT'],
  'claude-install': ['ok/CLAUDE_INSTALLED', 'skip/CLAUDE_PRESENT'], 'claude-status': ['need-user/CLAUDE_LOGIN'],
  deps: ['ok/DEPS_OK', 'skip/DEPS_PRESENT'], browser: ['ok/BROWSER_OK', 'skip/BROWSER_PRESENT'],
  configure: ['ok/CONFIGURE_OK', 'ok/CONFIGURE_PRESENT'],
  'answers-ready': ['need-user/ANSWERS_NONE'],
  'login-wait': ['ok/CLAUDE_READY'],
  // PROTOCOL Linux core uses the shared doctor contract: DOCTOR_OK or DOCTOR_FAIL,
  // never need-user. scripts/doctor.mjs fails claude-oauth without login. Accept
  // only DOCTOR_FAIL here, then require its report to contain only that failure.
  // An infrastructure failure with the same code must not be accepted as no-login.
  doctor: ['fail/DOCTOR_FAIL'], shortcut: ['ok/SHORTCUT_CREATED', 'skip/SHORTCUT_PRESENT'],
};
function ensure(condition, code) { if (!condition) throw new Error(code); }
const full = (pattern, value) => typeof value === 'string' && !/[\r\n]/.test(value) && pattern.test(value);
export function validPins(env) {
  ensure(full(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/, env.GITHUB_REPOSITORY)
    && !['.', '..'].includes(env.GITHUB_REPOSITORY.split('/')[1]), 'CI_REPOSITORY_INVALID');
  ensure(full(/^[0-9a-fA-F]{40}$/, env.GITHUB_SHA), 'CI_COMMIT_INVALID');
  return { repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA.toLowerCase() };
}
export function refusal(platform, env) {
  if (platform !== 'win32') return 'Job A requires Windows (process.platform win32).';
  if (env.RUNNER_ENVIRONMENT !== 'github-hosted') return 'Job A requires RUNNER_ENVIRONMENT=github-hosted.';
  if (env.GITHUB_ACTIONS !== 'true') return 'Job A requires GITHUB_ACTIONS=true.';
  return '';
}
export function productCommand(kind, step, args = []) {
  ensure(['bootstrap', 'board', 'phase'].includes(kind) && (Object.hasOwn(EXPECTED, step) || (kind === 'board' && ['start', 'wait'].includes(step) && (args.length === 1 || (step === 'start' && args.length === 2 && args[0] === 'advance' && args[1] === '--stop-board')) && Object.hasOwn(WORKER_TIMEOUT_MS, args[0]))), 'CI_COMMAND_INVALID');
  for (const arg of args) ensure(full(/^[A-Za-z0-9_./-]+$/, arg) && !arg.includes('..'), 'CI_ARGUMENT_INVALID');
  const prefix = '$ProgressPreference="SilentlyContinue"; $ErrorActionPreference="Stop"; ';
  const command = prefix + (kind === 'bootstrap'
    ? '& (Join-Path $env:LOCALAPPDATA "CampaignBoard/bootstrap.ps1"); exit $LASTEXITCODE'
    : `${CURRENT.replaceAll("'", '"')}& (Join-Path ${RELEASE.replaceAll("'", '"')} "install/windows/${kind === 'phase' ? 'phase-test' : 'board'}.ps1") ${[step, ...args].join(' ')}; exit $LASTEXITCODE`);
  // Pass the documented Bash -Command payload without its shell single quotes.
  // createCapture leaves windowsVerbatimArguments false: libuv wraps this argv
  // element in double quotes and escapes its inner quotes with backslashes.
  // Windows argv decoding restores the literal quotes before PowerShell parses
  // the script. Do not pre-escape them or add another PowerShell process.
  return { executable: 'powershell.exe', args: [...PS_ARGS, command], command, kind, step };
}
export function productEnvironment(base, kind, bootstrap = {}) {
  const env = Object.fromEntries(Object.entries(base).filter(([key]) => !/^CAMPAIGN_BOARD_|^(?:WSL_UTF8|WSLENV)$/i.test(key)));
  env.CAMPAIGN_BOARD_CI_RUNNER = '1';
  if (kind === 'bootstrap' || kind === 'phase') env.CAMPAIGN_BOARD_TEST = '1';
  if (kind === 'bootstrap') Object.assign(env, bootstrap);
  assertProductEnvironment(env, kind);
  return env;
}
export function assertProductEnvironment(env, kind) {
  const allowed = new Set(['CAMPAIGN_BOARD_CI_RUNNER']);
  if (kind === 'bootstrap' || kind === 'phase') allowed.add('CAMPAIGN_BOARD_TEST');
  if (kind === 'bootstrap') { allowed.add('CAMPAIGN_BOARD_CURL_EXE'); allowed.add('CAMPAIGN_BOARD_CURL_PREFIX'); }
  for (const [key, value] of Object.entries(env)) {
    if (/^CAMPAIGN_BOARD_/i.test(key)) {
      ensure(allowed.has(key), 'CI_HOOK_LEAK');
      if (key === 'CAMPAIGN_BOARD_TEST' || key === 'CAMPAIGN_BOARD_CI_RUNNER') ensure(value === '1', 'CI_HOOK_VALUE');
    }
  }
}
export function parseProtocol(result, step, operation = '') {
  ensure(!result.timedOut, 'CI_STEP_TIMEOUT');
  ensure(!result.truncated, 'PROTOCOL_ERROR');
  const lines = result.stdout.split(/\r?\n/).filter(line => line.trim() !== '');
  const boards = lines.filter(line => line.includes('@@board'));
  ensure(boards.length === 1 && boards[0] === lines.at(-1), 'PROTOCOL_ERROR');
  const line = boards[0];
  const match = /^@@board step=([a-z0-9][a-z0-9-]{0,39}) status=(ok|skip|need-user|fail|running|start) code=([A-Z][A-Z0-9_]{0,39})(?: attempt=([a-f0-9]{32}))?(?: hosts=([a-z0-9.-]+(?:,[a-z0-9.-]+)*))?$/.exec(line);
  ensure(match && match[1] === step, 'PROTOCOL_ERROR');
  const [, , status, code, attempt, hosts] = match;
  const worker = ['start', 'wait'].includes(operation) && Object.hasOwn(WORKER_TIMEOUT_MS, step);
  ensure(status !== 'start' || (worker && operation === 'start' && code === 'WORKER_STARTED'), 'PROTOCOL_ERROR');
  ensure(!attempt || worker || ['enable-wsl', 'wait-enable-wsl'].includes(step), 'PROTOCOL_ERROR');
  ensure(!hosts || (['network', 'net-probe'].includes(step) && status === 'need-user' && code === 'NET_BLOCKED'), 'PROTOCOL_ERROR');
  ensure(status !== 'running' || (worker && code === 'WORKER_RUNNING') || ['enable-wsl', 'wait-enable-wsl'].includes(step), 'PROTOCOL_ERROR');
  ensure(({ start: 0, ok: 0, skip: 0, 'need-user': 10, fail: 20, running: 30 })[status] === result.exitCode, 'PROTOCOL_ERROR');
  return { line, status, code, pair: `${status}/${code}` };
}
export function stageBootstrap(template, { url, sha256, commit }) {
  ensure(full(/^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/releases\/download\/ci-job-a\/board\.zip$/, url), 'CI_URL_INVALID');
  ensure(full(/^[0-9a-f]{64}$/, sha256) && full(/^[0-9a-f]{40}$/, commit), 'CI_PIN_INVALID');
  for (const [placeholder, value] of [['__BOARD_ZIP_URL__', url], ['__BOARD_ZIP_SHA256__', sha256], ['__BOARD_COMMIT__', commit]]) {
    ensure(template.split(placeholder).length === 2, 'CI_BOOTSTRAP_PLACEHOLDERS');
    template = template.replace(placeholder, value);
  }
  return template;
}
export const buildCiRelease = buildReleaseZip; // Same exported builder release-windows calls, unchanged bytes.
export function parseBootstrapTokens(template) {
  const lines = template.split(/\r?\n/).filter(line => /^\s*\$tokens\s*=/.test(line));
  ensure(lines.length === 1, 'CI_BOOTSTRAP_TOKENS');
  const match = /^\s*\$tokens\s*=\s*@\(\$prefix\)\s*\+\s*@\(((?:'[^'\r\n]+'\s*,\s*)+)'-o'\s*,\s*\$PartName\s*,\s*\$BoardZipUrl\s*\)\s*$/.exec(lines[0]);
  ensure(match, 'CI_BOOTSTRAP_TOKENS');
  const tokens = [...match[1].matchAll(/'([^']+)'/g)].map(token => token[1]);
  // Validate flag/value pairs, not just individual words, without fixing order.
  const allowed = new Map([
    ['-q', null], ['-fsSL', null], ['--proto', '=https'], ['--proto-redir', '=https'],
    ['--max-filesize', '268435456'], ['--ssl-revoke-best-effort', null], ['--retry', '3'],
    ['--speed-limit', '1024'], ['--speed-time', '60'],
  ]);
  const seen = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const flag = tokens[i];
    ensure(allowed.has(flag) && !seen.has(flag), 'CI_BOOTSTRAP_TOKENS');
    seen.add(flag);
    const value = allowed.get(flag);
    if (value !== null) ensure(tokens[++i] === value, 'CI_BOOTSTRAP_TOKENS');
  }
  return tokens;
}
export function fakeCurlSource(zip, url, tokens) {
  // No network, config, arbitrary filenames, traversal, overwrite or alternate URL.
  return `import fs from 'node:fs';
const args = process.argv.slice(2);
const flags = ${JSON.stringify([...tokens, '-o'])};
if (args.length !== flags.length + 2 || !flags.every((v, i) => args[i] === v)
    || !/^board-[a-f0-9]{32}\\.zip\\.part$/.test(args[flags.length])
    || args[flags.length + 1] !== ${JSON.stringify(url)}) process.exit(2);
try { fs.copyFileSync(${JSON.stringify(zip)}, args[flags.length], fs.constants.COPYFILE_EXCL); }
catch { process.exit(2); }
`;
}
export function verifyWslConf(contents, name, original) {
  return Buffer.from(contents).equals(Buffer.concat([Buffer.from(original), Buffer.from(WSL_CONF + `[user]\ndefault=${name}\n`)]));
}
export function doctorWithoutLogin(report) {
  if (!Array.isArray(report?.checks) || !report.checks.length) return false;
  if (!report.checks.every(check => full(/^[a-z0-9-]{1,40}$/, check.id) && ['pass', 'warn', 'fail'].includes(check.status))) return false;
  const failed = report.checks.filter(check => check.status === 'fail');
  return failed.length === 1 && failed[0].id === 'claude-oauth';
}
export function doctorAllPass(report) {
  const checks = report?.checks;
  return Array.isArray(checks) && checks.length > 0
    && checks.every(check => full(/^[a-z0-9-]{1,40}$/, check.id) && ['pass', 'warn'].includes(check.status))
    && ['claude-oauth', 'claude-max-subscription'].every(id => checks.some(check => check.id === id && check.status === 'pass'));
}
export const STAND_IN_CREDENTIALS = JSON.stringify({ claudeAiOauth: {
  accessToken: 'ci-stand-in-not-a-token', refreshToken: 'ci-stand-in-not-a-token', expiresAt: 4102444800000,
  scopes: ['user:inference', 'user:profile'], subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x',
} });
export function standInLoginCommand(name) {
  ensure(full(/^[a-z_][a-z0-9_-]{0,31}$/, name), 'CI_LINUX_NAME_INVALID');
  // The saved environment is the same file cb_tools_linux_env sources. Nothing
  // inherited from Windows chooses the account, config directory or executable.
  const script = `set -euo pipefail
umask 077
account=$(/usr/bin/id -un)
home=$(/usr/bin/getent passwd "$account" | /usr/bin/cut -d: -f6)
[ -n "$home" ] && [ -f "$home/.campaign-board/env" ] && [ ! -L "$home/.campaign-board/env" ] || exit 1
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
source "$home/.campaign-board/env"
export HOME="$home"
config=\${CLAUDE_CONFIG_DIR:-$HOME/.claude}
case "$config" in /*) ;; *) exit 1;; esac
[ ! -L "$config" ]
/usr/bin/mkdir -p -- "$config"
/bin/chmod 700 -- "$config"
set -C
printf '%s\\n' '${STAND_IN_CREDENTIALS}' > "$config/.credentials.json"
/bin/chmod 600 -- "$config/.credentials.json"
case "\${CAMPAIGN_COUNCIL_CLAUDE_BIN-}" in /*) ;; *) exit 1;; esac
export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
"$CAMPAIGN_COUNCIL_CLAUDE_BIN" auth status --json | /usr/bin/python3 -I -c 'import json,sys; r=json.load(sys.stdin); sys.exit(0 if r.get("loggedIn") is True and r.get("subscriptionType")=="max" else 1)'
`;
  return ['-d', 'Ubuntu-24.04', '-u', name, '--exec', '/usr/bin/env', '-i', '/usr/bin/bash', '--norc', '-c', script];
}

// TEST-only fixed module, run solely by this hosted-runner driver. No product
// hook, profile edit or acceptance-file write enables it for buyer launches.
export const PREVIEW_FIXTURE_SCRIPT = String.raw`
const root = process.cwd();
const controller = new AbortController();
let stopPreview = () => {};
let shutdownTrackedChildren = async () => {};
let closing = false;
const stop = async (code) => {
  if (closing) return;
  closing = true;
  clearTimeout(lifetime);
  controller.abort();
  stopPreview();
  await shutdownTrackedChildren();
  process.exit(code);
};
const lifetime = setTimeout(() => { void stop(1); }, 10 * 60_000);
try {
  const { pathToFileURL } = await import("node:url");
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { importTypeScriptModule, loadRelevantEnvironment } = await import(pathToFileURL(root + "/scripts/doctor.mjs"));
  const { loadClientProfile } = await importTypeScriptModule(root, "config/clientProfile");
  const profile = await loadClientProfile({ env: await loadRelevantEnvironment(root), cwd: root });
  const workspace = profile.landing?.workspacePath;
  if (!workspace || !path.isAbsolute(workspace)) throw new Error("CI_PREVIEW_WORKSPACE");
  const log = path.join(process.env.HOME, ".campaign-board/logs/preview-fixture.log");
  await fs.mkdir(path.dirname(log), { recursive: true, mode: 0o700 });
  await fs.writeFile(log, "", { flag: "wx", mode: 0o600 });
  ({ shutdownTrackedChildren } = await importTypeScriptModule(root, "orchestrator/childProcessRegistry"));
  // Register after the registry: its shared shutdown promise exits first
  // (143 for SIGTERM, 130 for SIGINT); our handler still stops the preview.
  process.once("SIGTERM", () => { void stop(0); });
  process.once("SIGINT", () => { void stop(0); });
  process.stdout.write("@@fixture pid=" + process.pid + "\n");
  const { runLandingBuild } = await importTypeScriptModule(root, "orchestrator/landingBuild");
  const preview = await importTypeScriptModule(root, "orchestrator/previewServer");
  ({ stopPreview } = preview);
  process.stdout.write("@@fixture port=" + preview.PREVIEW_PORT + "\n");
  await fs.appendFile(log, await runLandingBuild(workspace, workspace, controller.signal, log));
  process.stdout.write("@@fixture built\n");
  await preview.startPreviewServer(log, workspace, workspace);
  process.stdout.write("@@fixture started\n");
  const response = await fetch("http://127.0.0.1:" + preview.PREVIEW_PORT + "/", { signal: AbortSignal.timeout(10000) });
  await response.body?.cancel();
  if (response.status !== 200) throw new Error("CI_PREVIEW_LINUX_HTTP");
  process.stdout.write("@@fixture ready\n");
} catch {
  await stop(1);
}
`;

export function previewFixtureCommand(name) {
  ensure(full(/^[a-z_][a-z0-9_-]{0,31}$/, name), 'CI_LINUX_NAME_INVALID');
  const script = `set -euo pipefail
umask 077
account=$(/usr/bin/id -un)
[ "$(/usr/bin/id -u)" != 0 ] || exit 1
home=$(/usr/bin/getent passwd "$account" | /usr/bin/cut -d: -f6)
[ -n "$home" ] && [ -f "$home/.campaign-board/env" ] && [ ! -L "$home/.campaign-board/env" ] || exit 1
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
source "$home/.campaign-board/env"
export HOME="$home"
cb_board_root=$(/usr/bin/python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["boardRoot"])' "$home/.campaign-board/install-state.json")
case "$cb_board_root" in /*) ;; *) exit 1;; esac
source "$cb_board_root/install/lib/tools.sh"
cb_tools="$home/.campaign-board/tools"
cb_tools_node_path
[ -x "$cb_node_dir/bin/node" ] || exit 1
export NODE_OPTIONS= NODE_PATH=
cd -- "$cb_board_root"
PREVIEW_PORT=$("$cb_node_dir/bin/node" "$cb_board_root/install/lib/finish.mjs" preview "$cb_board_root/.env.local")
export PREVIEW_PORT
exec "$cb_node_dir/bin/node" --input-type=module -e '${PREVIEW_FIXTURE_SCRIPT}'
`;
  return ['-d', 'Ubuntu-24.04', '-u', name, '--exec', '/usr/bin/env', '-i', '/usr/bin/bash', '--norc', '-c', script];
}
export function redactTail(text, runnerHome) {
  // Hygiene only. Every check runs on the whole physical line (split on LF or
  // CRLF only), so a carriage return or Unicode line separator can never split
  // a credential word from its value or a home folder from its owner's name.
  // A line is hidden for credential words, email/domain text, any
  // percent-encoded byte (also %uXXXX and %%), a backslash escape (\uXXXX,
  // \u{...}, \xXX, octal), a '..' path step, /root, or any
  // /users, /home or /documents and settings segment that is not followed by
  // exactly the runner's home and then the end of the line or a separator;
  // NULs are removed first.
  // Nothing is decoded or resolved. Only then does a visible line keep just its
  // last non-empty progress segment (what a console shows after CR overwrites).
  const separators = value => value.replace(/[\\/]+/g, '/').toLowerCase();
  const runnerPath = separators(runnerHome || '').replace(/\/$/, '').replace(/^[a-z]:/, '');
  return text.trimEnd().split(/\r?\n/).slice(-40).map(raw => {
    const line = raw.replaceAll('\u0000', '');
    if (/token|Authorization|(?<!@)@[a-z0-9]|%(?:[0-9a-f]{2}|u[0-9a-f]{4}|%)|\\(?:u\{?[0-9a-f]{2}|x[0-9a-f]{2}|[0-7]{3})|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(line)) return '[redacted]';
    const form = separators(line);
    if (/\/root(?![a-z0-9_.-])/.test(form)) return '[redacted]';
    // After the runner's exact home only the end of the line or a separator may
    // follow: a separator is the one character no folder name can contain.
    for (const match of form.matchAll(/\/(?:users|home|documents and settings)/g)) {
      const rest = form.slice(match.index);
      if (!/^\/(?:users|home)\/[a-z0-9_.$-]/.test(runnerPath) || !rest.startsWith(runnerPath)
        || !/^(?:$|\/)/.test(rest.slice(runnerPath.length))) return '[redacted]';
    }
    const segments = line.split(/[\r\u2028\u2029\u0085]/).filter(segment => segment.trim());
    return segments.length ? segments[segments.length - 1] : '';
  }).join('\n');
}
export function diagnosticFiles(step, result, last) {
  if (['launch-gate', 'launch-board', 'stand-in-login', 'stop-board', 'preview-fixture'].includes(step)) return []; // Launcher and fixture output stay private.
  const captured = result ?? (last?.step === step ? last : undefined);
  return [captured?.stderrFile, captured?.stdoutFile].filter(Boolean);
}
function evidenceTail(text, prefix, limit, home, emit) {
  const normalized = text.replaceAll('\u0000', '').trimEnd();
  if (!normalized.replace(/[\s\u2028\u2029\u0085]/g, '')) { emit(prefix + '(empty)'); return; }
  for (const line of redactTail(normalized, home).split('\n').slice(-limit)) {
    emit(redactTail(prefix + line, home));
  }
}

// Quoted-argument check: the product quotes every wsl.exe argument, and the
// probes compare quoted and unquoted --status plus the product's own launcher.
export const PRODUCT_STATUS_SCRIPT = "$ErrorActionPreference = 'Stop'; " +
  ". (Join-Path (Get-Location) 'install/windows/lib/native.ps1'); " +
  ". (Join-Path (Get-Location) 'install/windows/lib/entry.ps1'); " +
  "$r = Invoke-NativeWslCommand -Arguments @('--status'); " +
  "Write-Output ('product-exit=' + $r.ExitCode); Write-Output $r.Stdout; Write-Output $r.Stderr";
// Keep the -Command payload free of double quotes for Windows PowerShell argv.
const STAGE_HEADER = "$ErrorActionPreference = 'Stop'; " +
  ". (Join-Path (Get-Location) 'install/windows/lib/native.ps1'); " +
  ". (Join-Path (Get-Location) 'install/windows/lib/entry.ps1'); " +
  'function Write-StageResult($step, $r) { ' +
  '[ordered]@{ step=$step; ExitCode=$r.ExitCode; Code=$r.Code; TimedOut=$r.TimedOut; ' +
  'StdoutTruncated=$r.StdoutTruncated; StderrTruncated=$r.StderrTruncated; Stdout=$r.Stdout; Stderr=$r.Stderr } | ConvertTo-Json -Compress }; ';
export function stageProbeScript(name, home) {
  ensure(full(/^[a-z_][a-z0-9_-]{0,31}$/, name), 'CI_LINUX_NAME_INVALID');
  const header = STAGE_HEADER + `$name = '${name}'; `;
  if (home === undefined) return header +
    "$r = Invoke-Wsl -User root -Arguments @('/usr/bin/getent', 'passwd', $name) -TimeoutMs 60000; Write-StageResult 'account' $r";
  ensure(full(/^\/[A-Za-z0-9._/-]+$/, home) && !/(^|\/)\.\.(\/|$)/.test(home), 'CI_LINUX_HOME_INVALID');
  return header + `$linuxHome = '${home}'; ` + String.raw`
$r = Invoke-NativeWslCommand -Arguments @('--terminate','Ubuntu-24.04') -TimeoutMs 60000
Write-StageResult 'terminate' $r
$probeBytes = [Text.Encoding]::UTF8.GetBytes('probe' + [char]10)
foreach ($attempt in @(1, 2)) {
  $r = Invoke-Wsl -User $name -Home $linuxHome -Arguments @('/usr/bin/mktemp', '-d', ($linuxHome + '/.campaign-board-stage-XXXXXXXX')) -TimeoutMs 60000
  Write-StageResult ('mktemp-' + $attempt) $r
  $pattern = '(?m)^' + [regex]::Escape($linuxHome + '/.campaign-board-stage-') + '[A-Za-z0-9]{8}(?=\r?$)'
  $stages = [regex]::Matches($r.Stdout, $pattern)
  foreach ($match in $stages) {
    $stage = $match.Value
    try {
      if ($attempt -eq 1) {
        $r = Invoke-Wsl -User root -Home $linuxHome -Arguments @('/usr/bin/pwd') -TimeoutMs 60000
        Write-StageResult 'cd-root' $r
        $r = Invoke-Wsl -User $name -Home $linuxHome -Arguments @('/usr/bin/sha256sum') -Stdin $probeBytes -TimeoutMs 60000
        Write-StageResult 'stdin-read' $r
        $r = Invoke-Wsl -User $name -Home $linuxHome -Arguments @('/usr/bin/ls','-lL','/proc/self/fd/0') -Stdin $probeBytes -TimeoutMs 60000
        Write-StageResult 'stdin-owner' $r
        $r = Invoke-Wsl -User $name -Home $linuxHome -Arguments @('/usr/bin/install', '-m', '0600', '/dev/stdin', ($stage + '/probe.txt')) -Stdin $probeBytes -TimeoutMs 60000
        Write-StageResult 'install' $r
      }
    } finally {
      $r = Invoke-Wsl -User $name -Home $linuxHome -Arguments @('/usr/bin/rm', '-rf', '--', $stage) -TimeoutMs 60000
      Write-StageResult ('cleanup-' + $attempt) $r
    }
  }
}`;
}
async function parseStageResults(result, report, failure) {
  const lines = result.stdout.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  for (const [index, line] of lines.entries()) {
    let r;
    try {
      r = JSON.parse(line);
      ensure(r && full(/^(account|terminate|mktemp-[12]|cd-root|stdin-read|stdin-owner|install|cleanup-[12])$/, r.step)
        && (Number.isInteger(r.ExitCode) || (r.ExitCode === null && r.TimedOut === true))
        && (r.Code === null || full(/^[A-Z][A-Z0-9_]{0,63}$/, r.Code))
        && ['TimedOut', 'StdoutTruncated', 'StderrTruncated'].every(key => typeof r[key] === 'boolean')
        && typeof r.Stdout === 'string' && typeof r.Stderr === 'string', 'CI_STAGE_PARSE');
    } catch {
      await failure(`parse=failed line=${index + 1}`);
      continue;
    }
    await report(r);
  }
  if (Number.isInteger(result.exitCode) && result.exitCode !== 0) await failure(`script-exit=${result.exitCode}`);
  if (result.timedOut || result.truncated || lines.length === 0) await failure('parse=failed');
}
async function stageEvidenceProbes({ name, runner, env, clock, emit, record }) {
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !/^CAMPAIGN_BOARD_|^(WSL_UTF8|WSLENV)$/i.test(key)));
  const capture = script => runner({ step: script.includes("Write-StageResult 'account'") ? 'probe-stage-account' : 'probe-stage',
    executable: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    cwd: process.cwd(), timeoutMs: 7 * MINUTE, env: clean });
  let home;
  const report = async (r, started) => {
    const got = `exit=${r.ExitCode} code=${r.Code || 'none'} timedOut=${r.TimedOut}`;
    emit(`@@ci stage-probe step=${r.step} ${got}`);
    for (const stream of ['Stdout', 'Stderr']) {
      // Substitute before serialization/redaction; serialize before redactTail so
      // progress CRs and other control characters remain visible, not overwritten.
      const masked = r[stream].replaceAll(home, '<linux-home>').replaceAll(name, '<linux-name>');
      const lines = masked.split('\n');
      if (lines.at(-1) === '') lines.pop();
      for (const line of lines.slice(0, 20)) emit(`@@ci stage-${stream.toLowerCase()}: ` + redactTail(JSON.stringify(line), env.USERPROFILE));
    }
    await record({ step: 'probe-stage-' + r.step, expected: 'diagnostic only', got, seconds: (clock.now() - started) / 1000 });
  };
  const failure = async got => {
    emit(`@@ci stage-probe ${got}`);
    await record({ step: 'probe-stage-evidence', expected: 'diagnostic only', got: got.startsWith('parse=failed') ? 'parse=failed' : got, seconds: 0 });
  };
  try {
    let started = clock.now();
    const account = [];
    await parseStageResults(await capture(stageProbeScript(name)), r => account.push(r), failure);
    ensure(account.length === 1 && account[0].step === 'account', 'CI_STAGE_PARSE');
    const r = account[0];
    ensure(r.ExitCode === 0 && !r.Code && !r.TimedOut && !r.StdoutTruncated, 'CI_STAGE_ACCOUNT');
    const fields = r.Stdout.replace(/\r?\n$/, '').split(':');
    ensure(fields.length === 7 && fields[0] === name && !/[\r\n]/.test(fields.join(':')), 'CI_STAGE_ACCOUNT');
    home = fields[5];
    const script = stageProbeScript(name, home); // Validate before emitting account output or running as the user.
    await report(r, started);
    started = clock.now();
    await parseStageResults(await capture(script), probe => report(probe, started), failure);
  } catch {
    await failure('parse=failed');
  }
}

export function evidenceProbes(root) {
  return [
    // Quick probes get 2 minutes so the --web-download experiment fits the job.
    { name: 'wsl-status', executable: 'wsl.exe', args: ['--status'], minutes: 2 },
    { name: 'wsl-status-quoted', executable: 'wsl.exe', args: ['"--status"'], minutes: 2, verbatim: true },
    { name: 'product-status', executable: 'powershell.exe', minutes: 2, cwd: root,
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PRODUCT_STATUS_SCRIPT] },
    { name: 'wsl-online', executable: 'wsl.exe', args: ['--list', '--online'], minutes: 2 },
    { name: 'wsl-web-download', executable: 'wsl.exe', args: ['--install', '-d', 'Ubuntu-24.04', '--no-launch', '--web-download'], minutes: 15 },
    { name: 'wsl-list', executable: 'wsl.exe', args: ['-l', '-v'], minutes: 2 },
  ];
}

async function wslEvidenceProbes({ runner, env, clock, emit, record }) {
  for (const { name, executable, args, minutes, verbatim, cwd } of evidenceProbes(process.cwd())) {
    const started = clock.now();
    let result;
    try {
      result = await runner({ step: 'probe-' + name, executable, args, verbatim: verbatim === true, cwd,
        timeoutMs: minutes * MINUTE, env: { ...productEnvironment(env, 'board'), WSL_UTF8: '1', WSLENV: '' } });
    } catch { result = { exitCode: -1, timedOut: false }; }
    const exitCode = Number.isInteger(result.exitCode) ? result.exitCode : -1;
    const got = `exit=${exitCode} timedOut=${result.timedOut === true}`;
    emit(redactTail(`@@ci probe=${name} ${got}`, env.USERPROFILE));
    const tails = [];
    for (const file of [result.stdoutFile, result.stderrFile].filter(Boolean)) tails.push(await tailFile(file));
    evidenceTail(tails.join('\n'), '@@ci probe-output: ', 20, env.USERPROFILE, emit);
    await record({ step: 'probe-' + name, expected: 'diagnostic only', got, seconds: (clock.now() - started) / 1000 });
  }
}
export function summaryRow({ step, expected, got, seconds }) {
  const cell = value => String(value).replace(/[|\r\n<>]/g, ' ');
  if (got === 'need-user/RESTART_REQUIRED') got += ' (runner cannot restart)';
  return `| ${cell(step)} | ${cell(expected)} | ${cell(got)} | ${Number(seconds).toFixed(2)} |\n`;
}

// Probe from the Windows driver, with all ports sharing one explicit budget.
/** The request, clock and evidence sink are injectable; tests never fetch. */
export async function probeBoard({ request, clock, log, deadlineMs, checkLauncher = async () => {} }) {
  ensure(Number.isFinite(deadlineMs) && deadlineMs > 0, 'CI_HTTP_BUDGET');
  const deadline = clock.now() + deadlineMs;
  // Concurrent ports keep a silent server from multiplying the deadline.
  while (clock.now() < deadline) {
    await checkLauncher();
    const responses = await Promise.all(Array.from({ length: 10 }, async (_, offset) => {
      const port = 4310 + offset;
      try {
        const response = await request(`http://127.0.0.1:${port}`, {
          redirect: 'error', signal: AbortSignal.timeout(Math.max(1, Math.min(5000, Math.ceil(deadline - clock.now())))),
        });
        const html = await response.text();
        return { port, status: response.status, board: html.includes(BOARD_MARKER) && html.includes('--font-heebo') && html.includes('/_next/') };
      } catch { return { port, status: 0, board: false }; }
    }));
    await log(responses);
    await checkLauncher();
    const found = responses.find(response => response.status === 200 && response.board);
    if (found) return found.port;
    await clock.sleep(Math.min(1000, Math.max(0, deadline - clock.now())));
  }
  throw new Error('CI_HTTP_TIMEOUT');
}

/** Pure orchestration. All effects, including time, are injected. @param {any} options */
export async function runInstallation({ platform, env, runner, actions, clock, emit, record, diagnose, mode = 'a', afterLaunch }) {
  const a2 = mode === 'a2', filter = mode === 'filter';
  const expectedResults = filter ? { ...EXPECTED, network: ['ok/NET_INSPECTED'], ca: ['ok/CA_IMPORTED'],
    ...Object.fromEntries(FILTER_PHASES.map(step => [step, EXPECTED[step].filter(pair => pair.startsWith('ok/'))])) } : EXPECTED;
  if (!['a', 'a2', 'filter', 'update'].includes(mode)) { emit('@@ci a2-refused=1'); return 2; }
  const reason = refusal(platform, env);
  if (reason) { emit(a2 ? '@@ci a2-refused=1' : reason); return 2; }
  let context;
  try { context = validPins(env); } catch { emit(a2 ? '@@ci a2-refused=1' : 'Job A requires a valid GITHUB_REPOSITORY and GITHUB_SHA.'); return 2; }
  let active = '', expected = '', started = 0, result, recorded = false;
  const begin = (step, expectation) => { active = step; expected = expectation; started = clock.now(); result = undefined; recorded = false; };
  const report = async got => {
    const seconds = (clock.now() - started) / 1000;
    await record({ step: active, expected, got, seconds }); recorded = true;
    emit(a2 ? `@@ci step=${active} result=${got} seconds=${Math.ceil(seconds)}`
      : `@@ci step=${active} got=${got} seconds=${seconds.toFixed(2)}`);
  };
  const effect = async (name, expectation = 'ok') => {
    begin(name, expectation);
    const value = await actions(name, context);
    await report('ok'); return value;
  };
  const product = async (kind, step, args = [], timeoutMs, accepted = expectedResults[step], operation = '') => {
    if (!operation) begin(step, accepted.join(', '));
    const extra = kind === 'bootstrap' ? { CAMPAIGN_BOARD_CURL_EXE: process.execPath, CAMPAIGN_BOARD_CURL_PREFIX: context.curlPrefix } : {};
    const spec = { ...productCommand(kind, operation || step, operation ? [step, ...args] : args), step, operation, timeoutMs, env: productEnvironment(env, kind, extra) };
    // Assert the actual environment handed to the runner, not just a template.
    assertProductEnvironment(spec.env, kind);
    result = undefined;
    result = await runner(spec);
    const parsed = parseProtocol(result, step, operation);
    if (step === 'advance' && ['fail', 'need-user'].includes(parsed.status)) {
      // Worker stderr is private and is not part of board wait's protocol output.
      // Collect it even for expected refusals, before acceptance or cleanup.
      try { await actions('advance-diagnostics', context); }
      catch { emit('@@ci advance diagnostics=unavailable'); }
    }
    if (operation && accepted.includes(parsed.pair) && (operation === 'start' || parsed.status === 'running')) return parsed;
    // A2 exposes strictly parsed pairs, never arbitrary protocol extras.
    if (a2) {
      await report(accepted.includes(parsed.pair) ? parsed.pair : `unexpected/${parsed.pair}`);
      if (parsed.status === 'fail' && !accepted.includes(parsed.pair)) {
        // Evidence is diagnostic only and must finish before credential cleanup.
        try { await actions('a2-evidence', { ...context, failedPhase: step }); } catch {}
      }
      ensure(accepted.includes(parsed.pair), 'CI_UNEXPECTED_RESULT');
      return parsed;
    }
    emit(parsed.line);
    await report(filter && !accepted.includes(parsed.pair) ? `unexpected/${parsed.pair}` : parsed.pair);
    if (parsed.code === 'RESTART_REQUIRED') emit('@@ci RESTART_REQUIRED: runner cannot restart; this is an installation finding.');
    if (['enable-wsl', 'wait-enable-wsl'].includes(step) && ['fail', 'need-user'].includes(parsed.status)) {
      await actions('wsl-install-evidence', context);
      await wslEvidenceProbes({ runner, env, clock, emit, record });
    }
    if (['net-probe', 'clone'].includes(step) && parsed.pair === 'fail/CLONE_STAGE_FAILED') {
      await stageEvidenceProbes({ name: context.name, runner, env, clock, emit, record });
    }
    ensure(accepted.includes(parsed.pair), 'CI_UNEXPECTED_RESULT');
    return parsed;
  };
  const phase = (step, withName = true, accepted = expectedResults[step]) => product('phase', step, withName ? [context.name] : [],
    PHASE_MINUTES[step] * MINUTE, accepted);
  const worker = async (step, accepted = expectedResults[step], args = []) => {
    // Filter mode measures intercepted sessions across the whole start/wait cycle.
    const measured = filter && FILTER_PHASES.includes(step);
    if (measured) { context.filterStep = step; await effect('filter-before-phase'); }
    const doctorEvidence = async () => {
      if (step !== 'doctor' || a2) return;
      try { await actions('doctor-diagnostics', context); }
      catch { emit('@@ci doctor diagnostics=unavailable'); }
    };
    let terminal;
    try { terminal = await runWorker(step, accepted, args); }
    catch (error) { await doctorEvidence(); throw error; }
    if (terminal.status === 'fail') await doctorEvidence();
    if (measured) await effect('filter-after-phase');
    return terminal;
  };
  const runWorker = async (step, accepted, args) => {
    begin(step, accepted.join(', '));
    const deadline = clock.now() + WORKER_TIMEOUT_MS[step];
    // An iteration bound also protects against an incorrectly stalled clock.
    const maxWaits = Math.ceil(WORKER_TIMEOUT_MS[step] / WORKER_POLL_MS);
    let startExit = -1, waits = 0, got = 'fail/CI_WORKER_FAILED';
    try {
      const launch = await product('board', step, args, Math.min(WORKER_CALL_MS, deadline - clock.now()),
        ['start/WORKER_STARTED', 'running/WORKER_RUNNING', ...accepted], 'start');
      startExit = result.exitCode;
      got = launch.pair;
      while (waits < maxWaits) {
        const remaining = deadline - clock.now();
        ensure(remaining > 0, 'CI_WORKER_TIMEOUT');
        waits++;
        const terminal = await product('board', step, [], Math.min(WORKER_CALL_MS, remaining),
          [...accepted, 'running/WORKER_RUNNING'], 'wait');
        got = terminal.pair;
        if (terminal.status !== 'running') return terminal;
        await clock.sleep(Math.min(WORKER_POLL_MS, Math.max(0, deadline - clock.now())));
      }
      throw new Error('CI_WORKER_TIMEOUT');
    } catch (error) {
      if (startExit === -1 && Number.isInteger(result?.exitCode)) startExit = result.exitCode;
      got = 'fail/' + (/^(?:CI_[A-Z0-9_]+|PROTOCOL_ERROR)$/.test(error.message) ? error.message : 'CI_WORKER_FAILED');
      if (error.message === 'CI_UNEXPECTED_RESULT' && result) {
        got = parseProtocol(result, step, waits ? 'wait' : 'start').pair;
      }
      throw error;
    } finally {
      emit(`@@ci worker step=${step} start=${startExit} waits=${waits} got=${got}`);
    }
  };
  try {
    await effect('preflight', 'Ubuntu-24.04 absent');
    Object.assign(context, await effect('release'));
    if (filter) await effect('filter-setup');
    await product('bootstrap', 'bootstrap', [], 17 * MINUTE);
    const network = await product('board', 'network', [], PHASE_MINUTES.network * MINUTE);
    if (a2) {
      // The second call must replace the existing private network record.
      await product('board', 'network', [], PHASE_MINUTES.network * MINUTE, [network.pair]);
      await effect('a2-import', 'runner export and per-user import');
    }
    const deadline = clock.now() + 30 * MINUTE;
    let enabled = await product('board', 'enable-wsl', [], 10 * MINUTE, a2 ? ['skip/WSL_PRESENT'] : EXPECTED['enable-wsl']);
    // Final ok/skip needs no polling. wait-enable-wsl requires an elevation request.
    while (enabled.status === 'running') {
      begin('wait-enable-wsl', 'ok/WSL_ENABLED within 30 minutes');
      const remaining = deadline - clock.now(); ensure(remaining > 0, 'CI_WSL_TIMEOUT');
      enabled = await product('board', 'wait-enable-wsl', [], Math.min(9.5 * MINUTE, remaining));
      if (enabled.status === 'running') await clock.sleep(Math.min(1000, Math.max(0, deadline - clock.now())));
    }
    await effect('record-distro');
    for (let attempt = 0; ; attempt++) {
      const distro = await product('board', 'distro', [], 6 * MINUTE,
        attempt < 3 ? EXPECTED.distro : ['ok/DISTRO_OK']);
      if (distro.code !== 'DISTRO_FIRST_RUN') break;
      await clock.sleep(5000);
    }
    if (filter) await effect('filter-wsl-reach');
    if (network.code === 'NET_INSPECTED') await worker('ca');
    else { begin('ca', 'skip/NET_CLEAN'); await report('skip/NET_CLEAN'); }
    await product('board', 'source', [context.repository, context.commit], 2 * MINUTE);
    await effect('seed-wslconf');
    await phase('linux-name', false);
    context.name = await effect('linux-user');
    await worker('provision');
    // Provision may resolve a creation race by selecting a different owned name.
    context.name = await effect('linux-user');
    await effect('check-wslconf');
    for (const step of ['net-probe', 'clone', 'node', 'python', 'claude-install']) await worker(step);
    await phase('claude-status');
    for (const step of ['deps', 'browser']) await worker(step);
    // Guide step 8 on a fresh install: answers-ready reports none, the answers
    // are written to the state root (never on argv), then configure runs.
    await product('board', 'answers-ready', [], WORKER_CALL_MS);
    await effect('answers');
    await worker('configure');
    // Configure's receipt deletes the unchanged Windows answers file (buyer data).
    await effect('answers-gone', 'state-root answers.json removed after configure');
    await effect('doctor-baseline'); await worker('doctor');
    await effect('doctor-report', 'only claude-oauth fails without login');
    await effect(a2 ? 'native-desktop' : 'onedrive-desktop');
    await product('board', 'shortcut', [context.name], PHASE_MINUTES.shortcut * MINUTE); await effect('check-shortcut', 'real Desktop link targeting System32 wsl.exe');
    // PROTOCOL first-start opens an independent visible console. Hosted runners
    // instead run the exact stored shortcut command in the background. launch.sh
    // still enforces doctor, which must stop this no-login launch.
    await effect('launch-gate', 'launcher stops at the doctor gate (no login in part 1)');
    await effect('stand-in-login');
    context.standInLogin = true;
    await worker('login-wait');
    await effect('doctor-baseline'); await worker('doctor', ['ok/DOCTOR_OK']);
    await effect('doctor-report', 'all checks pass or warn; OAuth and Max pass');
    await effect('launch-board', 'Windows HTTP 200 with board marker twice');
    if (mode === 'update') {
      ensure(typeof afterLaunch === 'function', 'CI_UPDATE_CALLBACK');
      await afterLaunch({ context, effect, product, worker });
    }
    try { await effect('stop-board', 'diagnostic only'); }
    catch (error) {
      if (error?.message === 'CI_LAUNCH_EXITED') throw error;
      emit(a2 ? '@@ci a2-stop=failed' : '@@ci stop-after-kill=failed');
    }
    if (filter) { await effect('filter-verify'); emit('@@ci filter-preview=skipped'); }
    else if (a2) emit('@@ci a2-preview=skipped');
    else if (mode === 'update') emit('@@ci update-preview=skipped');
    else await effect('preview-fixture', 'Windows HTTP 200 with landing fixture marker twice');
    return 0;
  } catch (error) {
    if (!recorded) await report((a2 || mode === 'update' ? /^(?:CI_[A-Z0-9_]+|PROTOCOL_ERROR)$/ : /^(?:CI_[A-Z_]+|FILTER_[A-Z_]+|PROTOCOL_ERROR)$/).test(error.message) ? error.message : a2 ? 'CI_A2_FAILED' : 'CI_DRIVER_FAILED');
    if (!a2) await diagnose(active, result);
    return 1;
  } finally {
    try { await actions('cleanup', context); } catch { emit(a2 ? '@@ci a2-cleanup=failed' : '@@ci cleanup=failed (diagnostic only)'); }
  }
}

// CLI adapters. Raw stdout and stderr go to files, never the job console.
export function createCapture(directory, baseEnv) {
  let index = 0;
  let last;
  const capture = async spec => {
    const stem = `${String(++index).padStart(3, '0')}-${spec.step}`;
    const stdoutFile = path.join(directory, stem + '.stdout.log');
    const stderrFile = path.join(directory, stem + '.stderr.log');
    const out = await fs.open(stdoutFile, 'wx'), err = await fs.open(stderrFile, 'wx');
    let timedOut = false;
    let exitCode;
    try {
      exitCode = await new Promise(resolve => {
        let done = false, timer;
        const child = spawn(spec.executable, spec.args, { env: spec.env ?? baseEnv, cwd: spec.cwd,
          windowsHide: true, windowsVerbatimArguments: spec.verbatim === true, stdio: [spec.stdin === undefined ? 'ignore' : 'pipe', out.fd, err.fd] });
        const finish = code => { if (!done) { done = true; clearTimeout(timer); resolve(code); } };
        if (spec.stdin !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(spec.stdin); }
        child.on('error', () => finish(-1));
        child.on('exit', code => finish(code ?? -1));
        timer = setTimeout(() => {
          timedOut = true;
          // Kill both outer and inner PowerShell. A lost child cannot keep this
          // capture pending forever; taskkill has its own short fallback bound.
          if (child.pid) {
            const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
            const killTimer = setTimeout(() => { killer.kill(); finish(-1); }, 5000);
            killer.on('error', () => { clearTimeout(killTimer); child.kill(); finish(-1); });
            killer.on('exit', () => { clearTimeout(killTimer); finish(-1); });
          } else finish(-1);
        }, spec.timeoutMs);
      });
    } finally { await out.close(); await err.close(); }
    const readBounded = async file => {
      const handle = await fs.open(file, 'r');
      try {
        const size = (await handle.stat()).size;
        const bytes = Buffer.alloc(Math.min(size, 1024 * 1024));
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        return { text: bytes.subarray(0, bytesRead).toString('utf8'), truncated: size > bytes.length };
      } finally { await handle.close(); }
    };
    const stdout = await readBounded(stdoutFile);
    last = { step: spec.diagnosticStep ?? spec.step, stdout: stdout.text, stderr: '', exitCode, timedOut, truncated: stdout.truncated, stdoutFile, stderrFile };
    return last;
  };
  return { capture, last: () => last };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const quotePS = value => "'" + value.replaceAll("'", "''") + "'";
const ROOT_ARGS = ['-d', 'Ubuntu-24.04', '-u', 'root', '--exec', '/usr/bin/env', '-i', '/usr/bin/bash', '--norc', '-c'];

// ASCII payload builds Hebrew shell folder names without PowerShell argv quoting.
export const ONEDRIVE_PATH = "$word = -join ([char[]]@(0x5d3,0x5d5,0x5d2,0x5de,0x5d4)); " +
  "$folder = -join ([char[]]@(0x5e9,0x5d5,0x5dc,0x5d7,0x5df,0x20,0x5d4,0x5e2,0x5d1,0x5d5,0x5d3,0x5d4)); " +
  String.raw`$unexpanded = '%USERPROFILE%\OneDrive - ' + $word + '\' + $folder; $desktop = [Environment]::ExpandEnvironmentVariables($unexpanded); `;

export async function startBackground({ executable, args, env, directory, stem = 'launch-supervisor' }) {
  const out = await fs.open(path.join(directory, stem + '.stdout.log'), 'wx');
  const err = await fs.open(path.join(directory, stem + '.stderr.log'), 'wx');
  const state = { exitCode: null };
  try {
    const child = spawn(executable, args, { env, windowsHide: true, stdio: ['ignore', out.fd, err.fd] });
    child.on('error', () => { state.exitCode = -1; });
    child.on('exit', code => { state.exitCode = code ?? -1; });
    state.pid = child.pid;
    child.unref();
    return state;
  } finally { await out.close(); await err.close(); }
}

export const SHORTCUT_CHECK = `${CURRENT}. (Join-Path ${RELEASE} 'install/windows/lib/native.ps1'); . (Join-Path ${RELEASE} 'install/windows/lib/entry.ps1'); . (Join-Path ${RELEASE} 'install/windows/lib/phases.ps1');
Initialize-PhaseShellLink;
$record = Get-Content -LiteralPath (Join-Path $env:LOCALAPPDATA 'CampaignBoard/shortcut.json') -Raw -Encoding UTF8 | ConvertFrom-Json;
if (!(Test-Path -LiteralPath $record.Path -PathType Leaf) -or [IO.Path]::GetDirectoryName($record.Path) -ine [Environment]::GetFolderPath('Desktop') -or [IO.Path]::GetExtension($record.Path) -ine '.lnk') { throw 'CI_SHORTCUT_PATH' };
$link = [BoardInstallShellLinkV1]::Read($record.Path);
if ($link.TargetPath -ine (Join-Path ([Environment]::SystemDirectory) 'wsl.exe') -or $link.TargetPath -ine $record.TargetPath -or $link.Arguments -cne $record.Arguments -or $link.WorkingDirectory -ine $record.WorkingDirectory) { throw 'CI_SHORTCUT_TARGET' };`;

/** Effects are injectable for tests (fetch, background starts, clock). @param {any} options */
export function createActions({ root, directory, env, capture, emit, request = fetch, background = startBackground, clock = { now: Date.now, sleep } }) {
  const clean = productEnvironment(env, 'board');
  const wslEnv = { ...clean, WSL_UTF8: '1', WSLENV: '' };
  const state = path.join(env.LOCALAPPDATA, 'CampaignBoard');
  const distroMarker = path.join(directory, 'distro-registered');
  const registered = "if (Test-Path -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss') { [int](@(Get-ChildItem -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss' | Get-ItemProperty | Where-Object { $_.DistributionName -ceq 'Ubuntu-24.04' }).Count -gt 0) } else { 0 }";
  let distroAbsent = false, doctorBaseline, launcher, boardPort;
  const powershell = (step, body, timeoutMs = 2 * MINUTE) => capture({ step, executable: 'powershell.exe',
    args: [...PS_ARGS, "$ErrorActionPreference='Stop'; " + body], timeoutMs, env: clean });
  const raw = async (step, executable, args, timeoutMs = 2 * MINUTE) => {
    const result = await capture({ step, executable, args, timeoutMs, env: executable === 'wsl.exe' ? wslEnv : clean });
    ensure(!result.timedOut && result.exitCode === 0 && !result.truncated, 'CI_CHECK_FAILED'); return result.stdout;
  };
  const rootShell = (step, script) => raw(step, 'wsl.exe', [...ROOT_ARGS, script]);
  // Account paths come from getent, never Windows HOME or interpolated shell text.
  const doctorLog = (step, name, tail = false) => raw(step, 'wsl.exe', ['-d', 'Ubuntu-24.04', '-u', name,
    '--exec', '/usr/bin/env', '-i', '/usr/bin/bash', '--norc', '-c',
    'account=$(/usr/bin/id -un); home=$(/usr/bin/getent passwd "$account" | /usr/bin/cut -d: -f6); log="$home/.campaign-board/logs/doctor.log"; if [ -f "$log" ]; then ' + (tail ? '/usr/bin/tail -c 65536 --' : '/usr/bin/cat') + ' "$log"; fi']);
  const checkedPS = async (step, body, timeoutMs) => {
    const result = await powershell(step, body, timeoutMs);
    ensure(!result.timedOut && result.exitCode === 0 && !result.truncated, 'CI_CHECK_FAILED'); return result.stdout;
  };
  const shortcut = SHORTCUT_CHECK;
  return async (action, context) => {
    switch (action) {
      case 'advance-diagnostics': {
        const text = await checkedPS('advance-diagnostics',
          `$p = Join-Path ${quotePS(state)} 'advance.stderr.log'; if (Test-Path -LiteralPath $p) { [Console]::Write([IO.File]::ReadAllText($p)) }`, 30000);
        // An allowlist keeps arbitrary native stderr and process-controlled data private.
        for (const line of text.split(/\r?\n/)) {
          if (/^@@diag update reason=[A-Za-z0-9:._-]+ pid=[0-9]+ comm=(?:unknown|node|next-server|bash|python3|editor) inode=[0-9]+$/.test(line)) emit(line);
        }
        return;
      }
      case 'wsl-install-evidence': {
        let evidence;
        try { evidence = JSON.parse((await fs.readFile(path.join(state, 'phases', 'enable-wsl.json'), 'utf8')).replace(/^\uFEFF/, '')); }
        catch { /* Missing or malformed records are evidence too. */ }
        const code = evidence?.exitCode;
        const validCode = Number.isInteger(code) && code >= -2147483648 && code <= 4294967295;
        const exitCode = code === null ? 'null' : validCode ? code : 'unknown';
        const hex = validCode ? '0x' + (code >>> 0).toString(16).padStart(8, '0') : 'unknown';
        const observedState = ['requested', 'ok', 'failed', 'cancelled'].includes(evidence?.state) ? evidence.state : 'unknown';
        const features = Array.isArray(evidence?.features) && evidence.features.every(value => full(/^[A-Za-z][A-Za-z0-9]{0,63}$/, value))
          ? evidence.features.join(',') : 'unknown';
        emit(redactTail(`@@ci wsl-install exitCode=${exitCode} hex=${hex} state=${observedState} features=${features}`, env.USERPROFILE));
        evidenceTail(typeof evidence?.output === 'string' ? evidence.output : 'unknown', '@@ci wsl-output: ', 40, env.USERPROFILE, emit);
        return;
      }
      case 'preflight': {
        distroAbsent = false;
        await fs.rm(distroMarker, { force: true });
        let ubuntuRegistered = 'unknown';
        const probes = [
          ['windows-build', "[Environment]::OSVersion.Version.Build"],
          ['system-drive-free-bytes', "$drive = Get-PSDrive -Name $env:SystemDrive.TrimEnd(':'); [long]$drive.Free"],
          ['ubuntu-registered', registered],
          ['administrator-token', "[int](@([Security.Principal.WindowsIdentity]::GetCurrent().Claims | Where-Object { $_.Value -eq 'S-1-5-32-544' }).Count -gt 0)"],
        ];
        for (const [step, body] of probes) {
          try {
            const result = await powershell(step, body, 30000);
            const value = result.stdout.trim();
            const observed = result.exitCode === 0 && !result.timedOut && !result.truncated && /^\d+$/.test(value) ? value : 'unknown';
            if (step === 'ubuntu-registered') ubuntuRegistered = observed;
            emit(`@@ci ${step}=${observed}`);
          } catch { emit(`@@ci ${step}=unknown`); }
        }
        ensure(ubuntuRegistered !== '1', 'CI_DISTRO_PREEXISTING');
        ensure(ubuntuRegistered === '0', 'CI_PREFLIGHT_FAILED');
        distroAbsent = true;
        for (const flag of ['--status', '--version']) {
          try {
            const result = await capture({ step: 'preflight-wsl-' + flag.slice(2), executable: 'wsl.exe', args: [flag], env: wslEnv, timeoutMs: 30000 });
            emit(`@@ci wsl-${flag.slice(2)}-exit=${result.exitCode} timedOut=${result.timedOut}`);
          } catch { emit(`@@ci wsl-${flag.slice(2)}-exit=unknown`); }
        }
        return;
      }
      case 'record-distro': {
        ensure(distroAbsent, 'CI_DISTRO_OWNERSHIP');
        ensure((await checkedPS(action, registered, 30000)).trim() === '1', 'CI_DISTRO_OWNERSHIP');
        await fs.writeFile(distroMarker, 'Ubuntu-24.04\n', { flag: 'wx' });
        return;
      }
      case 'release': {
        // Keep potentially slow Git/ZIP work bounded in a child of this CLI.
        await raw('release-build', process.execPath, [fileURLToPath(import.meta.url), '--build-zip'], 10 * MINUTE);
        const built = JSON.parse(await fs.readFile(path.join(directory, 'release.json'), 'utf8'));
        const url = `https://github.com/${context.repository}/releases/download/ci-job-a/board.zip`;
        const template = await fs.readFile(path.join(root, 'install/windows/bootstrap.ps1'), 'utf8');
        const tokens = parseBootstrapTokens(template);
        await fs.mkdir(state, { recursive: true });
        await fs.writeFile(path.join(state, 'bootstrap.ps1'), stageBootstrap(template, { url, sha256: built.sha256, commit: context.commit }));
        // Bootstrap permits only ASCII curl tokens, including forward slashes.
        // GitHub's RUNNER_TEMP has no spaces; fail clearly if that ever changes.
        const curlPrefix = path.join(directory, 'fake-curl.mjs').replaceAll('\\', '/');
        ensure(/^[A-Za-z0-9._:/=@+,-]+$/.test(curlPrefix), 'CI_CURL_PREFIX_INVALID');
        await fs.writeFile(curlPrefix, fakeCurlSource(built.zip, url, tokens));
        return { curlPrefix };
      }
      case 'seed-wslconf': {
        // Base64 preserves the shipped bytes across the Windows capture boundary.
        const encoded = (await rootShell(action + '-original', 'if [ -f /etc/wsl.conf ]; then base64 -w0 /etc/wsl.conf; fi')).trim();
        ensure(/^[A-Za-z0-9+/]*={0,2}$/.test(encoded), 'CI_WSLCONF_SHIPPED');
        const original = Buffer.from(encoded, 'base64');
        ensure(original.length === 0 || original.at(-1) === 0x0a, 'CI_WSLCONF_SHIPPED');
        ensure(!/^\s*\[user\]/im.test(original.toString('utf8')), 'CI_WSLCONF_SHIPPED');
        emit(`@@ci wslconf-shipped-bytes=${original.length}`);
        await fs.writeFile(path.join(directory, 'wsl-conf-original'), original);
        // Fixed ASCII fixture only, no interpolated user data in root shell text.
        await rootShell(action, "printf '# Job A preserves this comment byte-for-byte\\n[automount]\\nenabled=true\\n' >> /etc/wsl.conf"); return;
      }
      case 'linux-user': {
        const { name } = JSON.parse(await fs.readFile(path.join(state, 'linux-user.json'), 'utf8'));
        ensure(full(/^[a-z_][a-z0-9_-]{0,31}$/, name), 'CI_LINUX_NAME_INVALID'); return name;
      }
      case 'check-wslconf': {
        const encoded = (await rootShell(action, 'base64 -w0 /etc/wsl.conf')).trim();
        ensure(/^[A-Za-z0-9+/]*={0,2}$/.test(encoded), 'CI_WSLCONF_CHANGED');
        const contents = Buffer.from(encoded, 'base64');
        const original = await fs.readFile(path.join(directory, 'wsl-conf-original'));
        ensure(verifyWslConf(contents, context.name, original), 'CI_WSLCONF_CHANGED'); return;
      }
      case 'answers': await fs.writeFile(path.join(state, 'answers.json'), JSON.stringify(ANSWERS) + '\n'); return;
      case 'answers-gone': ensure(!(await fs.stat(path.join(state, 'answers.json')).then(() => true, error => {
        if (error?.code === 'ENOENT') return false; throw error;
      })), 'CI_ANSWERS_LEFT'); return;
      case 'doctor-diagnostics': {
        ensure(full(/^[a-z_][a-z0-9_-]{0,31}$/, context.name), 'CI_LINUX_NAME_INVALID');
        const log = await doctorLog(action, context.name, true);
        // Linux run.sh's private stderr log and the appended JSON report share
        // logs/doctor.log. Read once as the account, before any cleanup.
        let report, entry;
        for (const line of log.split(/\r?\n/).reverse()) {
          try {
            const value = JSON.parse(line);
            if (value?.schema === 1 && typeof value.ok === 'boolean' && Array.isArray(value.checks)) {
              report = value; entry = line; break;
            }
          } catch { /* A partial tail or private stderr is not a JSON report. */ }
        }
        emit('@@ci doctor-last-json (last retained entry; may predate this attempt)');
        emit(entry ? redactTail(entry, env.USERPROFILE) : '(unavailable)');
        // Keep validated check identities useful even if a private summary
        // causes the whole JSON line to be redacted by Job A's tail filter.
        const ids = report?.checks?.filter(check => check?.status === 'fail').map(check => check.id);
        if (ids?.every(id => full(/^[a-z0-9-]{1,40}$/, id))) emit('@@ci doctor-failures=' + ids.join(','));
        evidenceTail(log, '@@ci doctor-run-log: ', 40, env.USERPROFILE, emit);
        return;
      }
      case 'doctor-baseline': {
        doctorBaseline = undefined;
        const log = await doctorLog(action, context.name);
        ensure(log === '' || log.endsWith('\n'), 'CI_DOCTOR_REPORT_STALE');
        doctorBaseline = { name: context.name, log }; return;
      }
      case 'doctor-report': {
        ensure(doctorBaseline?.name === context.name, 'CI_DOCTOR_REPORT_STALE');
        const stdout = await doctorLog(action, context.name);
        ensure(stdout.startsWith(doctorBaseline.log), 'CI_DOCTOR_REPORT_STALE');
        const added = stdout.slice(doctorBaseline.log.length);
        ensure(/^[^\r\n]+\n$/.test(added), 'CI_DOCTOR_REPORT_STALE');
        doctorBaseline = undefined;
        const report = JSON.parse(added);
        const ids = report?.checks?.filter(check => check.status === 'fail').map(check => check.id);
        if (Array.isArray(ids) && ids.every(id => full(/^[a-z0-9-]{1,40}$/, id))) emit('@@ci doctor-failures=' + ids.join(','));
        ensure((context.standInLogin ? doctorAllPass : doctorWithoutLogin)(report), 'CI_DOCTOR_UNEXPECTED_FAILURE'); return;
      }
      case 'stand-in-login': {
        await raw(action, 'wsl.exe', standInLoginCommand(context.name));
        emit('@@ci stand-in-login=ok'); return;
      }
      case 'onedrive-desktop': {
        await checkedPS(action, ONEDRIVE_PATH + String.raw`
$base = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\';
$null = New-ItemProperty -LiteralPath ($base + 'User Shell Folders') -Name Desktop -Value $unexpanded -PropertyType ExpandString -Force;
$null = New-ItemProperty -LiteralPath ($base + 'Shell Folders') -Name Desktop -Value $desktop -PropertyType String -Force;
$null = [IO.Directory]::CreateDirectory($desktop);`);
        // A fresh process must see the redirected shell folder.
        await checkedPS(action, ONEDRIVE_PATH + "if ([Environment]::GetFolderPath('Desktop') -ine $desktop) { throw 'CI_DESKTOP_PATH' }");
        return;
      }
      case 'check-shortcut': await checkedPS(action, shortcut + ONEDRIVE_PATH + `
if ([IO.Path]::GetDirectoryName($record.Path) -ine $desktop) { throw 'CI_SHORTCUT_PATH' };
$nameText = Get-BoardMessage 'SHORTCUT_NAME';
if ([IO.Path]::GetFileName($record.Path) -cne ($nameText + '.lnk') -or (Test-Path -LiteralPath (Join-Path (Join-Path $env:USERPROFILE 'Desktop') ($nameText + '.lnk')))) { throw 'CI_SHORTCUT_PATH' };`); return;
      case 'launch-gate': {
        let exitCode = -1, doctorSeen = false, portAnswered = false;
        try {
          const current = JSON.parse(await fs.readFile(path.join(state, 'current.json'), 'utf8'));
          ensure(full(/^[0-9a-f]{40}$/, current.commit), 'CI_LAUNCH_UNEXPECTED');
          const catalog = JSON.parse(await fs.readFile(path.join(state, 'releases', current.commit, 'install/messages-he.json'), 'utf8'));
          const doctorText = catalog['launcher.doctor'];
          ensure(typeof doctorText === 'string' && doctorText.length > 0, 'CI_LAUNCH_UNEXPECTED');
          const stdout = path.join(directory, 'board.stdout.log'), stderr = path.join(directory, 'board.stderr.log');
          const result = await powershell(action, shortcut + `
$p = Start-Process -FilePath $link.TargetPath -ArgumentList $link.Arguments -WorkingDirectory $link.WorkingDirectory -WindowStyle Hidden -RedirectStandardOutput ${quotePS(stdout)} -RedirectStandardError ${quotePS(stderr)} -PassThru;
$null = $p.Handle;
$p.Id | Set-Content -LiteralPath ${quotePS(path.join(directory, 'board.pid'))} -Encoding ASCII;
if (!$p.WaitForExit(300000)) { exit 124 };
$p.WaitForExit();
if ($null -eq $p.ExitCode) { exit 125 };
exit $p.ExitCode;`, 6 * MINUTE);
          exitCode = Number.isInteger(result.exitCode) ? result.exitCode : -1;
          // Read privately for matching only. Never include launcher stdout in diagnostics.
          doctorSeen = (await fs.readFile(stdout, 'utf8').catch(() => '')).includes(doctorText);
          const answers = await Promise.all(Array.from({ length: 10 }, async (_, offset) => {
            try {
              const response = await request(`http://127.0.0.1:${4310 + offset}`, {
                redirect: 'manual', signal: AbortSignal.timeout(5000),
              });
              await response.body?.cancel().catch(() => {});
              return true;
            } catch { return false; }
          }));
          portAnswered = answers.some(Boolean);
          ensure(!result.timedOut && exitCode !== 124, 'CI_LAUNCH_TIMEOUT');
          ensure(exitCode === 20 && !result.truncated && doctorSeen && !portAnswered, 'CI_LAUNCH_UNEXPECTED');
          return;
        } catch (error) {
          if (error.message === 'CI_LAUNCH_TIMEOUT') throw error;
          throw new Error('CI_LAUNCH_UNEXPECTED');
        } finally {
          emit(`@@ci launch-gate exit=${exitCode} doctor-text=${Number(doctorSeen)} port-answered=${Number(portAnswered)}`);
        }
      }
      case 'launch-board': {
        const stdout = path.join(directory, 'launch-board.stdout.log');
        const stderr = path.join(directory, 'launch-board.stderr.log');
        const pidFile = path.join(directory, 'launch-board.pid');
        const current = JSON.parse(await fs.readFile(path.join(state, 'current.json'), 'utf8'));
        ensure(full(/^[0-9a-f]{40}$/, current.commit), 'CI_LAUNCH_UNEXPECTED');
        const catalog = JSON.parse(await fs.readFile(path.join(state, 'releases', current.commit, 'install/messages-he.json'), 'utf8'));
        const texts = Object.fromEntries(['doctor', 'timeout', 'failed', 'ports', 'already_starting', 'win.opened', 'win.url', 'win.keep_open'].map(key => {
          const value = catalog['launcher.' + key];
          ensure(typeof value === 'string' && value.split('{')[0].length > 0, 'CI_LAUNCH_UNEXPECTED');
          return [key.replace('win.', ''), value.split('{')[0]];
        }));
        let lastRound = [];
        try {
          launcher = await background({ executable: 'powershell.exe', env: clean,
            args: [...PS_ARGS, "$ErrorActionPreference='Stop'; " + shortcut + `
$p = Start-Process -FilePath $link.TargetPath -ArgumentList $link.Arguments -WorkingDirectory $link.WorkingDirectory -WindowStyle Hidden -RedirectStandardOutput ${quotePS(stdout)} -RedirectStandardError ${quotePS(stderr)} -PassThru;
$null = $p.Handle;
$p.Id | Set-Content -LiteralPath ${quotePS(pidFile)} -Encoding ASCII;
$p.WaitForExit();
if ($null -eq $p.ExitCode) { exit 125 };
exit $p.ExitCode;`], directory });
          const checkLauncher = async () => {
            if (launcher.exitCode !== null) {
              emit(`@@ci launch-board exit=${Number.isInteger(launcher.exitCode) ? launcher.exitCode : -1}`);
              throw new Error('CI_LAUNCH_UNEXPECTED');
            }
          };
          // launch.sh: up to 90s doctor + 120s HTTP + setup/browser margin.
          boardPort = await probeBoard({ request, clock, log: async round => { lastRound = round; }, deadlineMs: 5 * MINUTE, checkLauncher });
          try {
            await checkLauncher();
            const response = await request(`http://127.0.0.1:${boardPort}`, { redirect: 'error', signal: AbortSignal.timeout(10000) });
            await checkLauncher();
            const html = await response.text();
            await checkLauncher();
            ensure(response.status === 200 && html.includes(BOARD_MARKER) && html.includes('--font-heebo') && html.includes('/_next/'), 'CI_HTTP_UNSTABLE');
          } catch (error) {
            if (error.message === 'CI_LAUNCH_UNEXPECTED') throw error;
            await checkLauncher();
            throw new Error('CI_HTTP_UNSTABLE');
          }
          emit(`@@ci board-port=${boardPort}`);
          // The launcher's own HTTP and browser attempts can finish after ours.
          let browser = 'none';
          const deadline = clock.now() + 15000;
          do {
            await checkLauncher();
            const output = await fs.readFile(stdout, 'utf8').catch(() => '');
            for (const kind of ['opened', 'url']) {
              const text = texts[kind];
              if (text && output.includes(text)) browser = kind;
            }
            if (browser !== 'none') break;
            await clock.sleep(500);
          } while (clock.now() < deadline);
          await checkLauncher();
          emit(`@@ci browser=${browser}`); return;
        } catch (error) {
          if (error.message === 'CI_HTTP_TIMEOUT') {
            emit('@@ci board-probe ' + Array.from({ length: 10 }, (_, offset) => {
              const port = 4310 + offset;
              const status = lastRound.find(result => result.port === port)?.status;
              return `${port}=${Number.isInteger(status) ? status : 0}`;
            }).join(' '));
          }
          throw error;
        } finally {
          const output = await fs.readFile(stdout, 'utf8').catch(() => '');
          emit('@@ci launch-board-text ' + Object.entries(texts).map(([key, text]) => `${key}=${Number(output.includes(text))}`).join(' '));
        }
      }
      case 'stop-board': {
        let kill = 'skipped';
        const pid = (await fs.readFile(path.join(directory, 'launch-board.pid'), 'utf8').catch(() => '')).trim();
        // The board must still be running when we stop it: an exit after
        // launch-board's last check (its evidence reads, the summary write, this
        // pid read) is a launch failure, never swallowed as stop evidence.
        if (launcher && launcher.exitCode !== null) {
          emit(`@@ci launch-board exit=${Number.isInteger(launcher.exitCode) ? launcher.exitCode : -1}`);
          throw new Error('CI_LAUNCH_EXITED');
        }
        if (full(/^[1-9][0-9]*$/, pid)) {
          kill = -1;
          try {
            const result = await capture({ step: action, executable: 'taskkill.exe', args: ['/PID', pid, '/T', '/F'], timeoutMs: 10000, env: clean });
            if (Number.isInteger(result.exitCode)) kill = result.exitCode;
          } catch { /* Still probe after a failed kill. */ }
        }
        if (kill === 'skipped') { emit('@@ci stop-after-kill=skipped'); return; }
        let answered = false;
        const deadline = clock.now() + 30000;
        while (clock.now() < deadline) {
          let response;
          try {
            response = await request(`http://127.0.0.1:${boardPort}`, { redirect: 'manual', signal: AbortSignal.timeout(Math.max(1, Math.min(2000, Math.ceil(deadline - clock.now())))) });
            answered = true;
          } catch { answered = false; break; }
          try { await response.body?.cancel(); } catch { /* HTTP already answered. */ }
          await clock.sleep(Math.min(1000, Math.max(0, deadline - clock.now())));
        }
        emit(`@@ci stop-after-kill taskkill-exit=${kill} port-answered=${Number(answered)}`); return;
      }
      case 'preview-fixture': {
        let fixture, port, linuxPid, setup = false, built = false, started = false, ready = false, answered = false, status = 0;
        const checkAlive = () => ensure(fixture?.exitCode === null, 'CI_PREVIEW_EXITED');
        try {
          // A direct, hidden wsl.exe child avoids another PowerShell quoting
          // boundary. Its stdout/stderr stay in private, separate files.
          fixture = await background({ executable: 'wsl.exe', args: previewFixtureCommand(context.name),
            env: wslEnv, directory, stem: 'preview-fixture' });
          // Four minutes for the build/setup plus the product server's 60s wait.
          const deadline = clock.now() + 5 * MINUTE;
          while (true) {
            const output = await fs.readFile(path.join(directory, 'preview-fixture.stdout.log'), 'utf8').catch(() => '');
            // Only complete, exact lines count. Partial writes cannot announce readiness.
            const lines = output.split(/\r?\n/).slice(0, -1);
            built = lines.includes('@@fixture built');
            started = lines.includes('@@fixture started');
            ready = lines.includes('@@fixture ready');
            const pids = lines.filter(line => line.startsWith('@@fixture pid='));
            if (pids.length) {
              ensure(pids.length === 1 && /^@@fixture pid=[1-9][0-9]*$/.test(pids[0]), 'CI_PREVIEW_PID');
              const value = Number(pids[0].slice('@@fixture pid='.length));
              ensure(Number.isSafeInteger(value) && value > 1 && value <= 2147483647, 'CI_PREVIEW_PID');
              linuxPid = value;
            }
            const ports = lines.filter(line => line.startsWith('@@fixture port='));
            setup = ports.length > 0;
            if (ports.length) {
              ensure(ports.length === 1 && /^@@fixture port=[0-9]{4,5}$/.test(ports[0]), 'CI_PREVIEW_PORT');
              const value = Number(ports[0].slice('@@fixture port='.length));
              ensure(Number.isInteger(value) && value >= 1024 && value <= 65535, 'CI_PREVIEW_PORT');
              port = value;
            }
            checkAlive();
            if (ready || clock.now() >= deadline) break;
            await clock.sleep(Math.min(1000, Math.max(0, deadline - clock.now())));
          }
          ensure(ready, 'CI_PREVIEW_TIMEOUT');
          ensure(built && started && port, 'CI_PREVIEW_READY');
          const fetchPreview = async (timeoutMs) => {
            checkAlive();
            answered = false;
            status = 0;
            const response = await request(`http://127.0.0.1:${port}/`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
            answered = true;
            status = Number.isInteger(response.status) && response.status >= 100 && response.status <= 599 ? response.status : 0;
            checkAlive();
            const html = await response.text();
            checkAlive();
            return status === 200 && html.includes('<html') && html.includes('/_next/') && html.includes(PREVIEW_MARKER);
          };
          // WSL discovers localhost listeners asynchronously after Linux readiness.
          const httpDeadline = clock.now() + MINUTE;
          let reachable = false;
          while (clock.now() < httpDeadline) {
            checkAlive();
            try { reachable = await fetchPreview(Math.max(1, Math.min(2000, Math.ceil(httpDeadline - clock.now())))); }
            catch { checkAlive(); }
            if (reachable) break;
            await clock.sleep(Math.min(1000, Math.max(0, httpDeadline - clock.now())));
          }
          ensure(reachable, 'CI_PREVIEW_HTTP_TIMEOUT');
          ensure(await fetchPreview(10000), 'CI_PREVIEW_HTTP');
          emit(`@@ci preview-port=${port}`);
          emit('@@ci preview-fixture=ok');
        } catch (error) {
          emit(`@@ci preview-flags setup=${Number(setup)} built=${Number(built)} started=${Number(started)} ready-line=${Number(ready)} answered=${Number(answered)} status=${status}`);
          throw new Error(/^CI_PREVIEW_[A-Z_]+$/.test(error?.message) ? error.message : 'CI_PREVIEW_FAILED');
        } finally {
          // Stop evidence never replaces a fixture result, including a build failure.
          if (linuxPid) {
            try {
              await capture({ step: action, executable: 'wsl.exe',
                args: ['-d', 'Ubuntu-24.04', '-u', context.name, '--exec', '/usr/bin/kill', '-TERM', String(linuxPid)],
                timeoutMs: 10000, env: wslEnv });
            } catch { /* Still stop the Windows host and probe. Distro cleanup follows. */ }
          }
          if (Number.isSafeInteger(fixture?.pid) && fixture.pid > 0) {
            try {
              await capture({ step: action, executable: 'taskkill.exe', args: ['/PID', String(fixture.pid), '/T', '/F'], timeoutMs: 10000, env: clean });
            } catch { /* Probe even when taskkill fails. Distro cleanup follows. */ }
          }
          let portAnswered = false;
          const deadline = clock.now() + 30000;
          while (port && clock.now() < deadline) {
            let response;
            try {
              response = await request(`http://127.0.0.1:${port}/`, { redirect: 'manual', signal: AbortSignal.timeout(Math.max(1, Math.min(2000, Math.ceil(deadline - clock.now())))) });
              portAnswered = true;
            } catch { portAnswered = false; break; }
            try { await response.body?.cancel(); } catch { /* The port answered. */ }
            await clock.sleep(Math.min(1000, Math.max(0, deadline - clock.now())));
          }
          emit(`@@ci preview-stop port-answered=${Number(portAnswered)}`);
        }
        return;
      }
      case 'cleanup': {
        const owned = await fs.readFile(distroMarker, 'utf8').catch(() => '');
        if (owned !== 'Ubuntu-24.04\n') { emit('@@ci cleanup=no-owned-distro'); return; }
        // Only terminate a distro absent at preflight and registered by this job.
        // Never unregister it. Cleanup cannot change the job result.
        const result = await capture({ step: 'cleanup', executable: 'wsl.exe', args: ['--terminate', 'Ubuntu-24.04'], timeoutMs: 30000, env: wslEnv });
        emit(`@@ci cleanup-wsl-terminate-exit=${result.exitCode} timedOut=${result.timedOut}`);
        return;
      }
      default: throw new Error('CI_ACTION_INVALID');
    }
  };
}

export async function tailFile(file) {
  try {
    const handle = await fs.open(file, 'r');
    try {
      const size = (await handle.stat()).size, start = Math.max(0, size - 64 * 1024);
      const buffer = Buffer.alloc(size - start);
      await handle.read(buffer, 0, buffer.length, start);
      return buffer.toString('utf8');
    } finally { await handle.close(); }
  } catch { return ''; }
}
export function selectMode(argv) {
  if (!argv.length) return 'a';
  if (argv.length === 1 && ['--a2', '--filter', '--cleanup', '--build-zip', '--update-from-published', '--cleanup-update'].includes(argv[0])) return argv[0].slice(2);
  throw new Error('CI_ARGUMENT_INVALID');
}
export async function main(argv = process.argv.slice(2)) {
  const env = process.env, emit = line => process.stdout.write(line + '\n');
  let mode;
  // Preserve Job A's refusal-before-argument-validation ordering.
  if (!argv.includes('--a2')) {
    const reason = refusal(process.platform, env);
    if (reason) { emit(reason); return 2; }
  }
  try { mode = selectMode(argv); } catch { emit(argv.includes('--a2') ? '@@ci a2-refused=1' : 'Job A: invalid arguments.'); return 2; }
  if (['update-from-published', 'cleanup-update'].includes(mode)) {
    const { runPublishedUpdate } = await import('./ci-windows-install-update.mjs');
    return runPublishedUpdate({ platform: process.platform, env, emit, cleanup: mode === 'cleanup-update' });
  }
  if (mode === 'a2') {
    const { runA2 } = await import('./ci-windows-install-a2.mjs');
    return runA2({ platform: process.platform, env, emit });
  }
  if (!env.RUNNER_TEMP || !env.LOCALAPPDATA) { emit('Job A requires RUNNER_TEMP and LOCALAPPDATA.'); return 2; }
  const directory = path.join(env.RUNNER_TEMP, 'job-a');
  await fs.mkdir(directory, { recursive: true });
  if (argv[0] === '--build-zip') {
    try {
      const { commit } = validPins(env);
      const built = await buildCiRelease({ root: process.cwd(), commit, destination: path.join(directory, 'board.zip') });
      await fs.writeFile(path.join(directory, 'release.json'), JSON.stringify(built)); return 0;
    } catch { emit('CI_RELEASE_BUILD_FAILED'); return 1; }
  }
  const { capture, last } = createCapture(directory, productEnvironment(env, 'board'));
  let diagnosticStep;
  const performAction = createActions({ root: process.cwd(), directory, env,
    capture: spec => capture({ ...spec, diagnosticStep }), emit });
  const actions = (action, context) => { diagnosticStep = action; return performAction(action, context); };
  if (argv[0] === '--cleanup') {
    try { await actions('cleanup', {}); } catch { emit('@@ci cleanup=failed (diagnostic only)'); }
    return 0;
  }
  await fs.writeFile(path.join(directory, 'summary.md'), '# Windows installation phases (Job A)\n\n| Step | Expected | Got | Seconds |\n| --- | --- | --- | --- |\n');
  const installationActions = mode === 'filter' ? createFilterActions({ root: process.cwd(), env, emit, actions }) : actions;
  return runInstallation({ platform: process.platform, env, runner: capture, actions: installationActions, mode,
    clock: { now: () => performance.now(), sleep }, emit,
    record: row => fs.appendFile(path.join(directory, 'summary.md'), summaryRow(row)),
    diagnose: async (step, result) => {
      for (const file of diagnosticFiles(step, result, last())) {
        emit(`@@ci diagnostic=${path.basename(file)}`);
        emit(redactTail(await tailFile(file), env.USERPROFILE));
      }
    },
  });
}
export function startMain(run = main) {
  let settled = false;
  const pendingExit = () => { if (!settled) process.exitCode = 13; };
  process.on('beforeExit', pendingExit);
  process.on('exit', pendingExit);
  const finish = code => {
    settled = true;
    process.removeListener('beforeExit', pendingExit);
    process.removeListener('exit', pendingExit);
    process.exitCode = code;
  };
  // A2 imports the shared helpers from this module. Finish module evaluation
  // before awaiting that adapter, avoiding a circular top-level-await deadlock.
  Promise.resolve().then(run).then(finish).catch(() => {
    process.stderr.write(process.argv.includes('--a2') ? '@@ci a2-driver=failed\n'
      : process.argv.some(arg => ['--update-from-published','--cleanup-update'].includes(arg)) ? '@@ci windows-update driver=ci-windows-install-update.mjs failed\n'
      : 'Job A driver failed. Raw output remains in RUNNER_TEMP/job-a.\n');
    finish(1);
  });
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) startMain();
