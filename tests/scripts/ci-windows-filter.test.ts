import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  parseEndpoints, filterScripts, createInterceptor, assertDownloadSessions,
  filterEvidence, sessionEvidence, wslReachCommand, resolveUpstreams,
  tlsCredentials, sessionSource, sourceEvidence, createFilterActions, FILTER_PHASES, privateCommand,
} from '../../scripts/ci-windows-filter.mjs';

import { runInstallation } from '../../scripts/ci-windows-install.mjs';
const LISTED_HOSTS = parseEndpoints(await fs.readFile('install/endpoints.txt', 'utf8')).length;

const disposals: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const dispose of disposals.splice(0).reverse()) await dispose(); });

it('reads the single endpoint list, preserving one-based non-comment entry indices', async () => {
  const hosts = parseEndpoints(await fs.readFile('install/endpoints.txt', 'utf8'));
  // Derived from the file so a new endpoint does not break this test (#79 added two).
  const listed = (await fs.readFile('install/endpoints.txt', 'utf8')).split('\n')
    .filter(line => /^[^#\s]+ (?:both|mac|windows)$/.test(line.trim())).length;
  expect(hosts).toHaveLength(listed);
  expect(listed).toBeGreaterThanOrEqual(13);
  expect(hosts[0]).toEqual({ host: 'github.com', index: 1 });
  expect(parseEndpoints('# comment\na.test mac\nb.test both\nb.test windows\nc.test windows\n'))
    .toEqual([{ host: 'b.test', index: 2 }, { host: 'c.test', index: 4 }]);
  for (const bad of ['', 'evil;cmd both', 'a.test linux', 'a.test both extra']) {
    expect(() => parseEndpoints(bad)).toThrow('FILTER_ENDPOINTS');
  }
});

it('generates ASCII scripts with memory-only PKCS#8 credentials and symmetric owned cleanup', () => {
  const scripts = filterScripts({ directory: 'C:\\runner\\filter', hosts: [{ host: 'one.test', index: 1 }], ownerPid: 123 });
  for (const script of Object.values(scripts)) expect(script).toMatch(/^[\x00-\x7f]*$/);
  expect(scripts.certificates).toContain('New-SelfSignedCertificate');
  expect(scripts.certificates).toContain('CA=true');
  expect(scripts.certificates).toContain('CertSign');
  expect(scripts.certificates).toContain('-DnsName $hosts');
  expect(scripts.certificates).toContain('$store.Add($public)');
  expect(scripts.certificates).toContain("X509Store('Root', 'LocalMachine')");
  expect(scripts.certificates).toContain('Cert:\\LocalMachine\\Root\\');
  expect(scripts.certificates.match(/-CertStoreLocation 'Cert:\\LocalMachine\\My'/g)).toHaveLength(2);
  expect(scripts.redirect).toContain("-split '\\r?\\n'");
  expect(scripts.cleanup).toContain("@('Root', 'My', 'CA')");
  expect(scripts.cleanup).toContain('if (Test-Path -LiteralPath $certificate) { $failed = $true }');
  expect(scripts.cleanup).toContain('ReadAllText($hostsFile).Contains($marker)');
  expect(scripts.cleanup).toContain('if (Get-NetFirewallRule -Name $rule');
  expect(scripts.cleanup).toContain('if (Get-NetFirewallHyperVRule -Name $name');
  expect(scripts.certificates).toContain('Pkcs8PrivateBlob');
  expect(scripts.certificates).toContain('-KeyExportPolicy Exportable');
  expect(scripts.certificates.indexOf("'root.key'")).toBeLessThan(scripts.certificates.indexOf('$root = New-SelfSignedCertificate'));
  expect(scripts.certificates.indexOf("'leaf.key'")).toBeLessThan(scripts.certificates.indexOf('$leaf = New-SelfSignedCertificate'));
  expect(scripts.certificates).toContain('-Container $rootKey');
  expect(scripts.certificates).toContain('-Container $leafKey');
  expect(scripts.certificates.indexOf('Where-Object { $_.Subject -in $subjects }')).toBeLessThan(scripts.certificates.indexOf('[IO.Directory]::CreateDirectory'));
  expect(scripts.removeCertificates).toContain("'certificates.owned'");
  expect(scripts.removeCertificates).toContain('Where-Object { $_.Subject -eq $subject }');
  expect(scripts.removeCertificates).toContain('CngKey]::Exists($keyName, $provider, $options)');
  expect(scripts.removeCertificates).toContain('$key.Delete()');
  expect(scripts.certificates).toContain('RSACertificateExtensions]::GetRSAPrivateKey($leaf)');
  expect(scripts.certificates).toContain('FILTER_KEY_UNSUPPORTED');
  expect(scripts.certificates).toContain('trusted = [int](Test-Path');
  expect(scripts.certificates).toContain('$leaf.RawData');
  expect(scripts.certificates).not.toMatch(/Pfx|password|passphrase/i);
  expect(scripts.certificates).toContain('[Console]::Out.Write');
  expect(scripts.certificates).not.toMatch(/\$env:.*(?:password|passphrase)|WriteAll\w+\([^\n]*(?:password|passphrase)|Export-PfxCertificate/i);
  expect(scripts.redirect).toContain('# CampaignBoard-CI-Filter');
  expect(scripts.cleanup).toContain('# CampaignBoard-CI-Filter');
  expect(scripts.cleanup).toContain('[regex]::Replace');
  expect(scripts.cleanup).toContain('[IO.File]::WriteAllBytes');
  for (const rule of ['CampaignBoard-CI-Filter-HTTPS', 'CampaignBoard-CI-Filter-WSL']) {
    expect(scripts.redirect).toContain(rule); expect(scripts.cleanup).toContain(rule);
  }
  expect(scripts.redirect).toContain('-Profile Any');
  expect(scripts.egress).toContain('-Direction Outbound');
  expect(scripts.egress).toContain('-RemotePorts 443');
  expect(scripts.egress).toContain('-RemoteAddresses $blocked -Action Block');
  expect(scripts.egress).toContain("@('TCP', 'UDP')");
  expect(scripts.egress).toContain("@('::/0')");
  expect(scripts.egress).toContain("$blocked = @('::/0') + $blocked4");
  expect(scripts.egress).not.toMatch(/0\.0\.0\.0-|-255\.255\.255\.255/);
  expect(scripts.egress).toContain('FILTER_EGRESS_UNSUPPORTED');
  expect(scripts.egress).toContain('{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}');
  expect(scripts.redirect).not.toContain('New-NetFirewallHyperVRule');
  expect(scripts.egress).toContain('Get-NetFirewallHyperVVMSetting -PolicyStore ActiveStore -Name $creator');
  expect(scripts.egress).toContain("Get-NetFirewallHyperVVMSetting -PolicyStore ActiveStore -Name $creator");
  expect(scripts.egress).toContain('Get-NetFirewallHyperVRule -PolicyStore ActiveStore -Name $name');
  expect(scripts.egress).toContain("if ([string]$r.EnforcementStatus -eq 'OK') { $enforced++ }");
  expect(scripts.egress).toContain('!(Compare-Object $have @($expectedAddresses))');
  expect(scripts.egress).toContain('Get-NetIPAddress -AddressFamily IPv4');
  expect(scripts.cleanup.indexOf('[IO.File]::WriteAllBytes')).toBeLessThan(scripts.cleanup.indexOf('Stop-Process'));
  expect(scripts.cleanup.indexOf('Stop-Process')).toBeLessThan(scripts.cleanup.indexOf("foreach ($kind"));
  expect(scripts.cleanup).toContain('StartTime.ToUniversalTime().Ticks');
});

it('checks every WSL mapping and a bounded TCP connection without modifying Linux hosts', () => {
  const command = wslReachCommand([{ host: 'one.test', index: 1 }], '10.0.0.4', '192.0.2.10', 'before');
  expect(command.slice(0, 4)).toEqual(['-d', 'Ubuntu-24.04', '-u', 'root']);
  expect(command.join(' ')).toContain('getent ahosts');
  expect(command.join(' ')).toContain('/usr/bin/timeout');
  expect(command.join(' ')).toContain('/dev/tcp/10.0.0.4/443');
  expect(command.join(' ')).not.toContain('/etc/hosts');
  expect(command.join(' ')).toContain('/dev/tcp/192.0.2.10/443');
  expect(command.join(' ')).toContain('FILTER_EGRESS_BEFORE_OK');
  const after = wslReachCommand([], '10.0.0.4', '192.0.2.10', 'after').at(-1)!;
  expect(after).toContain('FILTER_EGRESS_OPEN');
  expect(after).toContain('for attempt in 1 2 3');
  expect(after).toContain('/dev/tcp/192.0.2.10/80');
  expect(after).toContain('ip -o -4 addr show dev eth0');
  expect(after).toContain('/usr/bin/head -n1');
  expect(() => wslReachCommand([], '127.0.0.1;bad', '192.0.2.10')).toThrow();
});

it('resolves before redirect with a hosts-independent DNS fallback', async () => {
  const calls: string[] = [];
  const result = await resolveUpstreams([{ host: 'one.test', index: 1 }], async (host: string, fallback: boolean) => {
    calls.push(`${host}:${fallback}`);
    if (!fallback) throw new Error('unavailable');
    return ['192.0.2.1', '192.0.2.2'];
  });
  expect(calls).toEqual(['one.test:false', 'one.test:true']);
  expect(result.get('one.test')).toEqual(['192.0.2.1', '192.0.2.2']);
});

it('rejects bypass per download phase, including independent npm and Python groups', () => {
  const counts = new Map([['nodejs.org', 1], ['downloads.claude.ai', 1], ['registry.npmjs.org', 1],
    ['files.pythonhosted.org', 1], ['playwright.download.prss.microsoft.com', 1], ['storage.googleapis.com', 1]]);
  for (const step of ['node', 'python', 'claude-install', 'deps', 'browser']) expect(() => assertDownloadSessions(step, counts)).not.toThrow();
  for (const [step, host] of [['node', 'nodejs.org'], ['claude-install', 'downloads.claude.ai'],
    ['deps', 'registry.npmjs.org'], ['python', 'files.pythonhosted.org'], ['browser', 'playwright.download.prss.microsoft.com'], ['browser', 'storage.googleapis.com']]) {
    expect(() => assertDownloadSessions(step, new Map(counts).set(host, 0))).toThrow('FILTER_BYPASSED');
  }
});

it('emits only fixed words and integer endpoint indices', () => {
  expect(filterEvidence(13, 1)).toBe('@@ci filter root-trusted=1 hosts=13');
  expect(filterEvidence(13, 0)).toBe('@@ci filter root-trusted=0 hosts=13');
  expect(filterEvidence(13, 1, 1, 1)).toBe('@@ci filter root-trusted=1 hosts=13 wsl-reach=1 egress-blocked=1');
  expect(sessionEvidence([{ host: 'one.test', index: 2 }], new Map([['one.test', 3]])))
    .toEqual(['@@ci filter-sessions host=2 n=3']);
  expect(() => filterEvidence(13, 2)).toThrow();
});

const openssl = spawnSync('openssl', ['version']).status === 0;
let credentialPromise: Promise<{ key: Buffer; cert: Buffer; ca: Buffer; keyDer: Buffer; certDer: Buffer }>;
function ephemeralCredentials() {
  return credentialPromise ??= (async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ci-filter-tls-'));
    try {
      await fs.writeFile(path.join(dir, 'extensions'), 'subjectAltName=DNS:allowed.test,DNS:cdn.playwright.dev\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n');
      const run = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
      run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'root-key', '-out', 'root-cert', '-subj', '/CN=CI Test Root', '-days', '1']);
      run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf-key', '-out', 'request', '-subj', '/CN=allowed.test']);
      run(['x509', '-req', '-in', 'request', '-CA', 'root-cert', '-CAkey', 'root-key', '-CAcreateserial', '-out', 'leaf-cert', '-days', '1', '-extfile', 'extensions']);
      run(['pkcs8', '-topk8', '-nocrypt', '-in', 'leaf-key', '-outform', 'DER', '-out', 'key-der']);
      run(['x509', '-in', 'leaf-cert', '-outform', 'DER', '-out', 'cert-der']);
      return { key: await fs.readFile(path.join(dir, 'leaf-key')), cert: await fs.readFile(path.join(dir, 'leaf-cert')),
        ca: await fs.readFile(path.join(dir, 'root-cert')), keyDer: await fs.readFile(path.join(dir, 'key-der')),
        certDer: await fs.readFile(path.join(dir, 'cert-der')) };
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  })();
}
it.skipIf(!openssl)('loads test-time PKCS#8 DER and DER certificate into Node without a PFX password', async () => {
  const credentials = await ephemeralCredentials();
  const options = tlsCredentials({ key: credentials.keyDer.toString('base64'), cert: credentials.certDer.toString('base64') });
  expect(new X509Certificate(options.cert).checkPrivateKey(createPrivateKey(options.key))).toBe(true);
  expect(() => tls.createSecureContext(options)).not.toThrow();
});

describe.skipIf(!openssl)('real TLS interceptor with ephemeral certificates', () => {
  let credentials: Awaited<ReturnType<typeof ephemeralCredentials>>;
  beforeAll(async () => { credentials = await ephemeralCredentials(); });
  async function fixture(options = {}, respond = (socket: tls.TLSSocket) => { socket.pipe(socket); }) {
    const upstream = tls.createServer(credentials, socket => { socket.on('error', () => {}); respond(socket); });
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject);
      upstream.listen(0, '127.0.0.1', resolve);
    });
    disposals.push(() => new Promise<void>(resolve => upstream.close(() => resolve())));
    const proxy = createInterceptor({ tlsOptions: credentials, upstreamCa: credentials.ca,
      upstreams: new Map([['allowed.test', ['127.0.0.1']]]), upstreamPort: (upstream.address() as net.AddressInfo).port,
      idleMs: 150, ...options });
    await proxy.listen(0, '127.0.0.1');
    disposals.push(() => proxy.close());
    return { proxy, port: (proxy.server.address() as net.AddressInfo).port };
  }
  function client(port: number, servername: string) {
    const socket = tls.connect({ host: '127.0.0.1', port, servername, ca: credentials.ca });
    socket.on('error', () => {});
    disposals.push(async () => { socket.destroy(); });
    return socket;
  }
  it('pipes bytes over verified TLS, counts sessions, and closes idle connections', async () => {
    const { proxy, port } = await fixture();
    const socket = client(port, 'allowed.test');
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
    const echo = new Promise<Buffer>(resolve => socket.once('data', resolve));
    socket.write('hello filter');
    expect((await echo).toString()).toBe('hello filter');
    expect(proxy.snapshot().get('allowed.test')).toBe(1);
    expect(proxy.snapshot('wsl').get('allowed.test')).toBe(0);
    await closed;
    expect(socket.destroyed).toBe(true);
  });
  it.each(['outside.test', ''])('refuses SNI %j without an upstream session', async servername => {
    const { proxy, port } = await fixture();
    const socket = client(port, servername);
    await new Promise<void>(resolve => socket.once('close', () => resolve()));
    expect(proxy.snapshot().get('allowed.test')).toBe(0);
  });
  it('refuses unlisted SNI at the interceptor and propagates an injected browser failure', async () => {
    const { proxy, port } = await fixture({ upstreams: new Map([['cdn.playwright.dev', ['127.0.0.1']]]) }, socket => {
      socket.once('data', () => socket.end('HTTP/1.1 302 Found\r\nLocation: https://outside.test/artifact\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
    });
    const first = client(port, 'cdn.playwright.dev');
    const response = new Promise<Buffer>(resolve => first.once('data', resolve));
    first.write('GET /browser HTTP/1.1\r\nHost: cdn.playwright.dev\r\n\r\n');
    const location = /Location: ([^\r]+)/.exec((await response).toString())![1];
    // This exercises SNI refusal at the listener, not direct network egress.
    const redirected = client(port, new URL(location).hostname);
    let connected = false;
    redirected.once('secureConnect', () => { connected = true; });
    await new Promise<void>(resolve => redirected.once('close', () => resolve()));
    expect(connected).toBe(false);
    expect(proxy.snapshot().get('cdn.playwright.dev')).toBe(1);
    const f = await installation({ browser: connected ? 'ok/BROWSER_OK' : 'fail/BROWSER_FAILED' });
    expect(f.exit).toBe(1);
    expect(f.output.join('\n')).toContain('step=browser status=fail code=BROWSER_FAILED');
    expect(f.output).not.toContain('@@ci filter-check step=browser code=FILTER_OK');
  });
  it('does not accept an untrusted upstream or count it as interception', async () => {
    const { proxy, port } = await fixture({ upstreamCa: [...tls.rootCertificates] });
    const socket = client(port, 'allowed.test');
    socket.write('must not pass');
    await new Promise<void>(resolve => socket.once('close', () => resolve()));
    expect(proxy.snapshot().get('allowed.test')).toBe(0);
  });
  it('bounds even pre-handshake sockets and fails closed on session exhaustion', async () => {
    const { proxy, port } = await fixture({ maxSessions: 1 });
    const raw = net.connect(port, '127.0.0.1');
    await new Promise<void>(resolve => raw.once('close', () => resolve()));
    const socket = client(port, 'allowed.test');
    await new Promise<void>(resolve => socket.once('close', () => resolve()));
    expect(() => proxy.assertHealthy()).toThrow('FILTER_LIMIT');
  });
});

it('requires every manifest endpoint during net-probe and GitHub during clone', () => {
  const hosts = parseEndpoints('github.com both\napi.anthropic.com both\n');
  const counts = new Map(hosts.map(({ host }) => [host, 1]));
  expect(() => assertDownloadSessions('net-probe', counts, hosts)).not.toThrow();
  expect(() => assertDownloadSessions('clone', counts, hosts)).not.toThrow();
  for (const { host } of hosts) {
    expect(() => assertDownloadSessions('net-probe', new Map(counts).set(host, 0), hosts)).toThrow('FILTER_BYPASSED');
  }
  expect(() => assertDownloadSessions('clone', new Map([['api.anthropic.com', 1]]), hosts)).toThrow('FILTER_BYPASSED');
});

it.each([
  ['127.0.0.1', 'windows'], ['::1', 'windows'], ['::ffff:10.0.0.4', 'windows'],
  ['172.20.0.1', 'wsl'], ['::ffff:172.20.0.1', 'wsl'], ['172.20.8.5', 'wsl'], ['::ffff:172.20.8.5', 'wsl'],
  ['172.21.8.5', 'unknown'], ['2001:db8::1', 'unknown'],
])('classifies session source %s as %s', (address, source) => {
  expect(sessionSource(address, ['10.0.0.4', '172.20.0.1'], '172.20.8.5/20')).toBe(source);
});

it.each([
  Buffer.from('127.0.0.1 localhost\r\n# unrelated\r\n'),
  Buffer.from('127.0.0.1 localhost\n# unrelated\n'),
  Buffer.from('127.0.0.1 localhost\n# no final newline'),
  Buffer.from('\ufeff127.0.0.1 localhost\r\n# BOM\r\n'),
  Buffer.from('\ufeff127.0.0.1 localhost'),
])('round trips hosts bytes and preserves unrelated additions: %j', original => {
  const scripts = filterScripts({ directory: 'C:\\temp\\filter', hosts: [{ host: 'one.test', index: 1 }], ownerPid: 1 });
  // Port the ASCII append and Latin-1 byte-preserving replacement from PowerShell.
  // Extract the actual regexes so this fixture also catches changes to cleanup.
  const patterns = [...scripts.restore.matchAll(/\[regex\]::Replace\(\$text, '([^']+)', ''\)/g)].map(m => m[1]);
  expect(patterns).toHaveLength(2);
  const addition = '\r\n# CampaignBoard-CI-Filter\r\n10.0.0.4 one.test # CampaignBoard-CI-Filter\r\n';
  const unrelated = Buffer.from('\n# added by somebody else\n');
  let text = Buffer.concat([original, Buffer.from(addition), unrelated]).toString('latin1');
  for (const pattern of patterns) text = text.replace(new RegExp(pattern.replace('(?m)', ''), pattern.startsWith('(?m)') ? 'gm' : 'g'), '');
  expect(Buffer.from(text, 'latin1')).toEqual(Buffer.concat([original, unrelated]));
});

async function actionFixture(options: { cleanupFailure?: string; parentFailure?: boolean; redirectReply?: string; reachReply?: string; beforeReply?: string; policyReply?: string; policyThrows?: boolean; slow?: string; trusted?: number; certReply?: string } = {}) {
  const hosts = parseEndpoints(await fs.readFile('install/endpoints.txt', 'utf8'));
  const credentials = await ephemeralCredentials();
  const counts = new Map(hosts.map(({ host }) => [host, 5]));
  const windows = new Map(counts);
  const resources = new Set<string>();
  const output: string[] = [], events: string[] = [], environments: Record<string, string>[] = [];
  const runtime = Object.assign(new EventEmitter(), { pid: 123, exit: (code: number) => { events.push(`exit:${code}`); } });
  let timer: () => unknown = () => {};
  let release: () => void = () => {};
  const slow = new Promise<void>(resolve => { release = resolve; });
  const pause = async (name: string, signal: AbortSignal) => {
    if (options.slow !== name) return;
    signal.addEventListener('abort', () => { events.push('stop-child'); }, { once: true });
    await slow;
    events.push('child-closed');
  };
  const context = { filterStep: 'node' };
  const scripts = filterScripts({ directory: path.join(os.tmpdir(), 'job-a-filter'), hosts, ownerPid: 123 });
  const actions = createFilterActions({ root: process.cwd(),
    env: { RUNNER_TEMP: os.tmpdir(), CAMPAIGN_BOARD_TEST: 'secret', campaign_board_state_dir: 'secret', WSLENV: 'secret', wsl_utf8: 'secret' },
    emit: (line: string) => { output.push(line); if (line.startsWith('@@ci filter-sessions')) events.push('evidence'); },
    actions: async (name: string) => {
      events.push(`parent:${name}`);
      if (name === 'cleanup' && options.parentFailure) throw new Error('PARENT_CLEANUP');
      if (name === 'release') return { curlPrefix: 'C:/fixture-curl.mjs' };
      if (name === 'linux-user') return 'runner';
    },
    dependencies: {
      runtime,
      setTimeout: (callback: () => unknown, ms: number) => { expect(ms).toBe(70 * 60000); timer = callback; return 1234; },
      clearTimeout: (id: number) => { expect(id).toBe(1234); events.push('cancel'); },
      resolveUpstreams: async () => new Map(hosts.map(({ host }) => [host, ['192.0.2.10']])),
      powershell: async (body: string, env: Record<string, string>, control?: { signal: AbortSignal }) => {
        environments.push(env);
        const name = Object.entries(scripts).find(([, value]) => body === value)?.[0];
        expect(name).toBeDefined(); events.push(name!);
        if (control) await pause(name!, control.signal);
        // Simulate mutations completing even after stop was requested.
        if (name === 'certificates') { resources.add('certificates'); resources.add('keys'); }
        if (name === 'redirect') { resources.add('hosts'); resources.add('inbound'); }
        if (name === 'egress') resources.add('egress');
        if (name === 'restore') for (const resource of ['hosts', 'inbound', 'egress']) resources.delete(resource);
        if (name === 'removeCertificates') { resources.delete('certificates'); resources.delete('keys'); }
        if (name === options.cleanupFailure) throw new Error('private failure details');
        if (name === 'certificates') return options.certReply ?? JSON.stringify({ key: credentials.keyDer.toString('base64'), cert: credentials.certDer.toString('base64'), trusted: options.trusted ?? 1 });
        if (name === 'redirect') return options.redirectReply ?? JSON.stringify({ address: '10.0.0.4', windowsAddresses: ['10.0.0.4'] });
        if (name === 'egress' && options.policyThrows) throw new Error('private failure details');
        if (name === 'egress') return options.policyReply ?? JSON.stringify({ active: 1, v6: 1, setting: 2, rules: 3, enforced: 0, matched: 3, windowsAddresses: ['10.0.0.4', '172.20.0.1'] });
        return '';
      },
      privateCommand: async (executable: string, args: string[], env: Record<string, string>, timeout: number, control: { signal: AbortSignal }) => {
        const before = args.at(-1)!.includes('FILTER_EGRESS_BEFORE_OK');
        events.push(before ? 'before' : 'after');
        await pause(before ? 'before' : 'after', control.signal);
        expect(executable).toBe('wsl.exe'); expect(timeout).toBe(before ? 30000 : 45000);
        expect(args.at(-1)).toContain('/dev/tcp/192.0.2.10/443');
        environments.push(env);
        return before ? (options.beforeReply ?? 'FILTER_WSL_REACH\nFILTER_EGRESS_BEFORE_OK\n')
          : (options.reachReply ?? 'FILTER_EGRESS_BLOCKED\nFILTER_WSL_SUBNET 172.20.8.5/20\nFILTER_V6_NONE\n');
      },
      createInterceptor: ({ tlsOptions }: { tlsOptions: tls.TlsOptions }) => {
        expect(() => tls.createSecureContext(tlsOptions)).not.toThrow();
        return {
          listen: async () => { events.push('listen'); }, close: async () => { events.push('close'); if (options.cleanupFailure === 'close') throw new Error('close failed'); },
          assertHealthy: () => {},
          setSources: (addresses: string[], subnet: string) => { expect(addresses).toContain('172.20.0.1'); expect(subnet).toBe('172.20.8.5/20'); },
          snapshot: (source: string) => new Map(source === 'wsl' ? counts : [...counts].map(([host, n]) => [host, n + (windows.get(host) ?? 0)])),
          sources: () => ({ wsl: [...counts.values()].reduce((sum, n) => sum + n, 0), windows: [...windows.values()].reduce((sum, n) => sum + n, 0), unknown: 0 }),
        };
      },
    },
  });
  return { actions, context, counts, windows, hosts, output, events, environments, runtime, release, resources, timer: () => timer() };
}

describe.skipIf(!openssl)('filter action lifecycle and actual phase orchestration with injected processes', () => {
  it.each(['certificates', 'redirect', 'egress', 'before', 'after'])('stops and awaits a slow %s child before signal cleanup', async slow => {
    const f = await actionFixture({ slow });
    const setupStage = ['certificates', 'redirect'].includes(slow);
    if (!setupStage) await f.actions('filter-setup', f.context);
    const running = f.actions(setupStage ? 'filter-setup' : 'filter-wsl-reach', f.context).catch(() => {});
    while (!f.events.includes(slow)) await new Promise(resolve => setImmediate(resolve));
    f.runtime.emit('SIGTERM');
    await new Promise(resolve => setImmediate(resolve));
    expect(f.events).toContain('stop-child');
    expect(f.events).not.toContain('restore');
    expect(f.events).not.toContain('finalize');
    expect(f.events).not.toContain('exit:1');
    f.release();
    await running;
    await new Promise(resolve => setImmediate(resolve));
    expect(f.events.indexOf('child-closed')).toBeLessThan(f.events.indexOf('restore'));
    expect(f.events.indexOf('removeCertificates')).toBeLessThan(f.events.indexOf('finalize'));
    expect(f.events.at(-1)).toBe('exit:1');
    expect([...f.resources]).toEqual([]);
    if (slow === 'certificates') expect(f.events).not.toContain('listen');
    if (slow === 'before') expect(f.events).not.toContain('egress');
  });
  it('subtracts fresh baselines and counts sessions from any source (WSL NAT shows the host address)', async () => {
    const f = await actionFixture();
    await f.actions('filter-setup', f.context);
    expect(f.events).not.toContain('egress');
    await f.actions('filter-wsl-reach', f.context);
    expect(f.events.indexOf('before')).toBeLessThan(f.events.indexOf('egress'));
    expect(f.events.indexOf('egress')).toBeLessThan(f.events.indexOf('after'));
    await f.actions('filter-before-phase', f.context);
    await expect(f.actions('filter-after-phase', f.context)).rejects.toThrow('FILTER_BYPASSED');
    await f.actions('filter-before-phase', f.context);
    // Real WSL NAT: Ubuntu's sessions arrive with a Windows host address.
    f.windows.set('nodejs.org', 50);
    await f.actions('filter-after-phase', f.context);
    await f.actions('filter-before-phase', f.context);
    await expect(f.actions('filter-after-phase', f.context)).rejects.toThrow('FILTER_BYPASSED');
    await f.actions('cleanup', f.context);
    expect(f.events.indexOf('parent:cleanup')).toBeLessThan(f.events.indexOf('evidence'));
    expect(f.events.indexOf('evidence')).toBeLessThan(f.events.indexOf('restore'));
    expect(f.events.indexOf('restore')).toBeLessThan(f.events.indexOf('close'));
    expect(f.events.indexOf('close')).toBeLessThan(f.events.indexOf('removeCertificates'));
    expect(f.output.at(-1)).toBe('@@ci filter-cleanup code=FILTER_CLEAN');
    expect(f.output).toContain(`@@ci filter root-trusted=1 hosts=${LISTED_HOSTS}`);
    expect(f.output).toContain(`@@ci filter root-trusted=1 hosts=${LISTED_HOSTS} wsl-reach=1 egress-blocked=1`);
    for (const env of f.environments) {
      expect(env.CAMPAIGN_BOARD_CI_RUNNER).toBe('1');
      expect(Object.values(env)).not.toContain('secret');
    }
  });
  it.each(['restore', 'close', 'removeCertificates', 'finalize'])('reports cleanup failure and still attempts later stages: %s', async cleanupFailure => {
    const f = await actionFixture({ cleanupFailure });
    await f.actions('filter-setup', f.context);
    await expect(f.actions('cleanup', f.context)).rejects.toThrow('FILTER_CLEANUP_FAILED');
    expect(f.events).toContain('close'); expect(f.events).toContain('removeCertificates');
    if (cleanupFailure !== 'finalize') expect(f.events).not.toContain('finalize');
    expect(f.output.at(-1)).toBe('@@ci filter-cleanup code=FILTER_CLEANUP_FAILED');
    expect(f.output.join('\n')).not.toContain('private failure details');
  });
  it('tears down even when Job A cleanup fails', async () => {
    const f = await actionFixture({ parentFailure: true });
    await f.actions('filter-setup', f.context);
    await expect(f.actions('cleanup', f.context)).rejects.toThrow('PARENT_CLEANUP');
    expect(f.output.at(-1)).toBe('@@ci filter-cleanup code=FILTER_CLEAN');
  });
  it.each(['SIGINT', 'SIGTERM', 'lifetime'])('tears down and exits once on %s', async signal => {
    const f = await actionFixture();
    await f.actions('filter-setup', f.context);
    if (signal === 'lifetime') f.timer(); else f.runtime.emit(signal);
    await new Promise(resolve => setImmediate(resolve));
    expect(f.events.at(-1)).toBe('exit:1');
    expect(f.events.filter(e => e === 'close')).toHaveLength(1);
    expect(f.runtime.listenerCount('SIGINT')).toBe(0); expect(f.runtime.listenerCount('SIGTERM')).toBe(0);
    expect(f.output.at(-1)).toBe('@@ci filter-cleanup code=FILTER_CLEAN');
  });
  it.each([
    [{ policyReply: 'FILTER_EGRESS_UNSUPPORTED' }, 'filter-wsl-reach', 'FILTER_EGRESS_UNSUPPORTED'],
    [{ certReply: 'FILTER_KEY_UNSUPPORTED' }, 'filter-setup', 'FILTER_KEY_UNSUPPORTED'],
    [{ trusted: 0 }, 'filter-setup', 'FILTER_TRUST'],
    [{ beforeReply: '' }, 'filter-wsl-reach', 'FILTER_WSL_UNREACHABLE'],
    [{ reachReply: 'FILTER_EGRESS_OPEN\n' }, 'filter-wsl-reach', 'FILTER_EGRESS_OPEN'],
    [{ beforeReply: 'FILTER_WSL_REACH\nFILTER_EGRESS_CONTROL\n' }, 'filter-wsl-reach', 'FILTER_EGRESS_CONTROL'],
    [{ reachReply: 'FILTER_EGRESS_CONTROL\n' }, 'filter-wsl-reach', 'FILTER_EGRESS_CONTROL'],
    [{ reachReply: '' }, 'filter-wsl-reach', 'FILTER_EGRESS_CONTROL'],
    [{ reachReply: 'FILTER_EGRESS_BLOCKED\nFILTER_WSL_SUBNET \n' }, 'filter-wsl-reach', 'FILTER_WSL_SUBNET'],
    [{ policyReply: '{"active":0}' }, 'filter-wsl-reach', 'FILTER_EGRESS_UNSUPPORTED'],
    [{ policyThrows: true }, 'filter-wsl-reach', 'FILTER_HYPERV_RULE'],
    [{ policyReply: 'FILTER_HYPERV_RULE rule=tcp fqid=HRESULT_0x80070057,New-NetFirewallHyperVRule hresult=-2147467259 native=87 cim=0' }, 'filter-wsl-reach', 'FILTER_HYPERV_RULE'],
    [{ policyReply: 'FILTER_HYPERV_RULE rule=tcp fqid=bad text hresult=1' }, 'filter-wsl-reach', 'FILTER_HYPERV_RULE'],
    [{ policyReply: JSON.stringify({ active: 1, v6: 0, setting: 1, rules: 3, enforced: 3, matched: 3, windowsAddresses: ['10.0.0.4'] }), reachReply: 'FILTER_EGRESS_BLOCKED\nFILTER_WSL_SUBNET 172.20.8.5/20\nFILTER_V6_ROUTE\n' }, 'filter-wsl-reach', 'FILTER_EGRESS_V6'],
    [{ policyReply: JSON.stringify({ active: 1, v6: 0, setting: 1, rules: 3, enforced: 3, matched: 3, windowsAddresses: ['10.0.0.4'] }), reachReply: 'FILTER_EGRESS_BLOCKED\nFILTER_WSL_SUBNET 172.20.8.5/20\nFILTER_V6_UNKNOWN\n' }, 'filter-wsl-reach', 'FILTER_EGRESS_V6'],
  ] as const)('fails closed with fixed evidence for %j', async (options, action, code) => {
    const f = await actionFixture(options);
    if (action !== 'filter-setup') await f.actions('filter-setup', f.context);
    await expect(f.actions(action, f.context)).rejects.toThrow(code);
    await f.actions('cleanup', f.context);
    if (code !== 'FILTER_WSL_SUBNET') expect(f.output.join('\n')).not.toContain('egress-blocked=1');
    if ('beforeReply' in options || code === 'FILTER_WSL_UNREACHABLE') expect(f.events).not.toContain('egress');
    if (action === 'filter-setup') expect(f.output).not.toContain(`@@ci filter root-trusted=1 hosts=${LISTED_HOSTS}`);
  });

  it('measures Python, npm, clone and all net-probe endpoints during their actual phases', async () => {
    const f = await installation();
    expect(f.exit).toBe(0);
    for (const step of FILTER_PHASES) expect(f.output).toContain(`@@ci filter-check step=${step} code=FILTER_OK`);
  });
  it.each([
    ['clone', 'skip/CLONE_PRESENT'], ['node', 'skip/NODE_PRESENT'], ['python', 'skip/PYTHON_PRESENT'],
    ['claude-install', 'skip/CLAUDE_PRESENT'], ['deps', 'skip/DEPS_PRESENT'], ['browser', 'skip/BROWSER_PRESENT'],
  ])('rejects cached %s even with fresh traffic (Claude can fetch only its manifest)', async (step, result) => {
    const f = await installation({ [step]: result });
    expect(f.exit).toBe(1);
    expect(f.output.join('\n')).toContain(`step=${step} got=unexpected/${result}`);
    expect(f.output).not.toContain(`@@ci filter-check step=${step} code=FILTER_OK`);
    expect(f.output).not.toContain(`@@ci filter-check step=${step} code=FILTER_BYPASSED`);
  });
  it('preserves an injected browser failure despite the positive intercepted session counter', async () => {
    // Inject a product failure; a positive counter must never override it.
    const f = await installation({ browser: 'fail/BROWSER_FAILED' });
    expect(f.counts.get('cdn.playwright.dev')).toBeGreaterThan(5);
    expect(f.exit).toBe(1);
    expect(f.output.join('\n')).toContain('step=browser status=fail code=BROWSER_FAILED');
    expect(f.output).not.toContain('@@ci filter-check step=browser code=FILTER_OK');
    expect(f.output.at(-1)).toBe('@@ci filter-cleanup code=FILTER_CLEAN');
  });
});

async function installation(overrides: Record<string, string> = {}) {
  const f = await actionFixture();
  const phases: Record<string, string[]> = {
    'net-probe': f.hosts.map(h => h.host), clone: ['github.com'], node: ['nodejs.org'],
    python: ['pypi.org', 'files.pythonhosted.org'], 'claude-install': ['downloads.claude.ai'],
    deps: ['registry.npmjs.org'], browser: ['cdn.playwright.dev', 'storage.googleapis.com'],
  };
  const results: Record<string, string> = {
    bootstrap: 'ok/BOOT_OK', network: 'ok/NET_INSPECTED', 'enable-wsl': 'skip/WSL_PRESENT', distro: 'ok/DISTRO_OK',
    ca: 'ok/CA_IMPORTED', source: 'ok/SOURCE_SAVED', 'linux-name': 'ok/LINUX_NAME_SAVED', provision: 'ok/WSLCONF_UPDATED',
    'net-probe': 'ok/NET_OK', clone: 'ok/CLONE_OK', node: 'ok/NODE_OK', python: 'ok/PYTHON_OK',
    'claude-install': 'ok/CLAUDE_INSTALLED', 'claude-status': 'need-user/CLAUDE_LOGIN', deps: 'ok/DEPS_OK',
    browser: 'ok/BROWSER_OK', configure: 'ok/CONFIGURE_OK', shortcut: 'ok/SHORTCUT_CREATED',
    'answers-ready': 'need-user/ANSWERS_NONE', 'login-wait': 'ok/CLAUDE_READY', ...overrides,
  };
  let doctor = 0;
  const exit = await runInstallation({ mode: 'filter', platform: 'win32',
    env: { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted', GITHUB_REPOSITORY: 'fixture/project', GITHUB_SHA: 'a'.repeat(40) },
    clock: { now: () => 0, sleep: async () => {} }, actions: f.actions,
    runner: async ({ step, operation }: { step: string, operation?: string }) => {
      // Worker phases run as board.ps1 start then wait; the worker downloads
      // between them, so counters advance on the terminal wait.
      if (operation === 'start') return { stdout: `@@board step=${step} status=start code=WORKER_STARTED\n`, stderr: '', exitCode: 0 };
      // Counters advance inside the product call, exactly where each real
      // shell step downloads, never inside the fixture's measurement hooks.
      for (const host of phases[step] ?? []) f.counts.set(host, f.counts.get(host)! + 1);
      const pair = step === 'doctor' ? (doctor++ ? 'ok/DOCTOR_OK' : 'fail/DOCTOR_FAIL') : results[step];
      const [status, code] = pair.split('/');
      return { stdout: `@@board step=${step} status=${status} code=${code}\n`, stderr: '',
        exitCode: ({ ok: 0, skip: 0, 'need-user': 10, fail: 20 } as Record<string, number>)[status] };
    }, emit: (line: string) => f.output.push(line), record: async () => {}, diagnose: async () => {},
  });
  return { ...f, exit };
}

it.each(['0.0.0.0', '0.0.0.1', '10.0.0.4', '127.255.255.255', '128.0.0.0', '255.255.255.254', '255.255.255.255'])(
  'blocks all IPv4 except exactly interceptor %s as 32 prefixes, plus all IPv6', address => {
    const { egress } = filterScripts({ directory: 'C:\\temp\\filter', hosts: [], ownerPid: 1 });
    // Pin the generated arithmetic to the port below (uint64 and Floor, no signed
    // 32-bit bitwise shifts that would wrap at 128.0.0.0).
    expect(egress).toContain('[uint64]$number = [uint64]$octets[0] * 16777216 + [uint64]$octets[1] * 65536 + [uint64]$octets[2] * 256 + [uint64]$octets[3]');
    expect(egress).toContain('for ($p = 1; $p -le 32; $p++) {');
    expect(egress).toContain('$size = [uint64][math]::Pow(2, 32 - $p)');
    expect(egress).toContain('$net = ([uint64][math]::Floor($number / $size) -bxor 1) * $size');
    expect(egress).toContain("$blocked4 += (IPv4-Text ([uint64]$net)) + '/' + $p");
    expect(egress).toContain('([math]::Floor($n / 16777216) % 256), ([math]::Floor($n / 65536) % 256), ([math]::Floor($n / 256) % 256), ($n % 256)');
    expect(egress).toContain('-RemoteAddresses $address -Action Allow');
    expect(egress).toContain('-RemoteAddresses $blocked -Action Block');
    expect(egress).toContain('-RemoteAddresses $blocked4 -Action Block');
    const number = (ip: string) => ip.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);
    const text = (n: number) => [16777216, 65536, 256, 1].map(divisor => Math.floor(n / divisor) % 256).join('.');
    const n = number(address);
    const prefixes = Array.from({ length: 32 }, (_, i) => {
      const p = i + 1, size = 2 ** (32 - p);
      const q = Math.floor(n / size);
      return { base: (q % 2 === 0 ? q + 1 : q - 1) * size, size, p };
    });
    expect(text(n)).toBe(address);
    // Disjoint, aligned, never containing the interceptor, and covering all other 2^32 - 1 addresses.
    for (const { base, size } of prefixes) {
      expect(base % size === 0).toBe(true);
      expect(n >= base && n < base + size).toBe(false);
      expect(number(text(base))).toBe(base);
    }
    expect(prefixes.reduce((sum, { size }) => sum + size, 0)).toBe(2 ** 32 - 1);
    for (const neighbor of [n - 1, n + 1].filter(v => v >= 0 && v <= 4294967295)) {
      expect(prefixes.some(({ base, size }) => neighbor >= base && neighbor < base + size)).toBe(true);
    }
  });

it('reports which Hyper-V rule failed with a sanitized error id, and retries Block rules IPv4-only once', () => {
  const { egress } = filterScripts({ directory: 'C:\\temp\\filter', hosts: [], ownerPid: 1 });
  expect(egress).toContain("$id = ([string]$record.FullyQualifiedErrorId) -replace '\\s+', '_'");
  expect(egress).toContain("if ($id -cnotmatch '\\A(?:HRESULT_0x[0-9A-Fa-f]{1,8}|Windows_System_Error_[0-9]{1,10}|[A-Za-z]{1,60}),New-NetFirewallHyperVRule\\z') { $id = 'other' }");
  expect(egress).toContain("} catch { Rule-Failure @(Rule-Text 'allow' $_) }");
  expect(egress).toContain("Rule-Failure @((Rule-Text $protocol.ToLowerInvariant() $first), (Rule-Text ($protocol.ToLowerInvariant() + '4') $_))");
  expect(egress).toContain("$record.Exception.NativeErrorCode");
  expect(egress).toContain("CimInstanceProperties['error_Code'].Value");
  expect(egress).toContain('$v6 = 0');
});

it.each([
  ['before', 0, 0, 'FILTER_EGRESS_BEFORE_OK', 1],
  ['before', 1, 0, 'FILTER_EGRESS_CONTROL', 1],
  ['after', 1, 0, 'FILTER_EGRESS_BLOCKED', 3],
  ['after', 1, 1, 'FILTER_EGRESS_CONTROL', 3],
  ['after', 0, 0, 'FILTER_EGRESS_OPEN', 1],
  ['after', 2, 0, 'FILTER_EGRESS_OPEN', 2],
] as const)('executes generated %s probe: HTTPS=%s control=%s', (stage, https, http, expected, attempts) => {
  const script = wslReachCommand([], '10.0.0.4', '192.0.2.10', stage).at(-1)!;
  // Execute the generated shell control flow with only OS/network calls stubbed.
  const stubs = `attempts=0
probe() {
  case "$*" in
    */10.0.0.4/443*) return 0 ;;
    */192.0.2.10/443*) attempts=$((attempts + 1)); printf 'ATTEMPT\\n'
      if [ '${https}' = 2 ]; then [ "$attempts" -eq 2 ]; return $?; fi
      return ${https} ;;
    */192.0.2.10/80*) return ${http} ;;
    *) return 99 ;;
  esac
}
ip_fixture() { if [ "$1" = -6 ]; then return 0; fi; printf '1: eth0 inet 172.20.8.5/20\\n2: eth0 inet 172.20.8.6/20\\n'; }
`;
  // For the retry case: fail once, then succeed. Success must stop the loop.
  const result = spawnSync('/bin/bash', ['--norc'], { input: stubs + script.replaceAll('/usr/bin/timeout', 'probe').replaceAll('/usr/sbin/ip', 'ip_fixture'), encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain(expected + '\n');
  expect(result.stdout.match(/ATTEMPT/g)).toHaveLength(attempts);
  if (expected === 'FILTER_EGRESS_BLOCKED') expect(result.stdout).toContain('FILTER_WSL_SUBNET 172.20.8.5/20\nFILTER_V6_NONE\n');
  else expect(result.stdout).not.toContain('FILTER_EGRESS_BLOCKED');
});

it('waits for child close after cancellation and keeps both output streams out of errors', async () => {
  const signal = new AbortController();
  const stdout = new PassThrough();
  let killed = false, settled = false;
  const child = Object.assign(new EventEmitter(), { stdout, kill: () => { killed = true; } });
  const operation = privateCommand('fixture.exe', [], process.env, 1000, {
    signal: signal.signal,
    spawnProcess: ((_executable: string, _args: string[], options: { stdio: string[] }) => {
      expect(options.stdio).toEqual(['ignore', 'pipe', 'ignore']);
      return child;
    }) as unknown as typeof import('node:child_process').spawn,
  }).catch(error => { settled = true; return error.message; });
  stdout.write('PRIVATE-KEY-BYTES LEAF-DER BASE64-KEY-MATERIAL');
  signal.abort();
  await new Promise(resolve => setImmediate(resolve));
  expect(killed).toBe(true);
  expect(settled).toBe(false);
  stdout.write('LATE-PRIVATE-KEY-BYTES');
  child.emit('close', 0);
  expect(await operation).toBe('FILTER_CANCELLED');
});

it.skipIf(!openssl)('never sends private key or leaf DER pipe output into failure diagnostics', async () => {
  const credentials = await ephemeralCredentials();
  const secrets = [credentials.key.toString(), credentials.keyDer.toString('base64'), credentials.certDer.toString('base64')];
  const f = await actionFixture({ certReply: secrets.join('\n') });
  await expect(f.actions('filter-setup', f.context)).rejects.toThrow('FILTER_CERTIFICATES');
  await f.actions('cleanup', f.context);
  for (const secret of secrets) expect(f.output.join('\n')).not.toContain(secret);
  // Real subprocess failure also discards stdout and stderr, without redactTail.
  await expect(privateCommand(process.execPath, ['-e', "process.stdout.write('PRIVATE-KEY-BYTES'); process.stderr.write('LEAF-DER'); process.exitCode = 1"], process.env))
    .rejects.toThrow(/^FILTER_COMMAND$/);
  const source = await fs.readFile('scripts/ci-windows-filter.mjs', 'utf8');
  expect(source).not.toMatch(/import[^;]*(?:createCapture|redactTail)/);
});

it('every generated TCP probe fails when the connection cannot open (no close-of-unopened-descriptor success)', async () => {
  const scripts = [
    ...wslReachCommand([{ host: 'one.test', index: 1 }], '10.0.0.4', '192.0.2.10', 'before'),
    ...wslReachCommand([], '10.0.0.4', '192.0.2.10', 'after'),
  ].join('\n');
  const probes = [...scripts.matchAll(/bash --norc -c '([^']*\/dev\/tcp\/[^']*)'/g)].map(m => m[1]);
  expect(probes.length).toBeGreaterThanOrEqual(3);
  const server = net.createServer(socket => socket.destroy());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const open = (server.address() as net.AddressInfo).port;
  const closedServer = net.createServer();
  await new Promise<void>(resolve => closedServer.listen(0, '127.0.0.1', () => resolve()));
  const closed = (closedServer.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => closedServer.close(() => resolve()));
  try {
    for (const probe of probes) {
      const to = (port: number) => probe.replace(/\/dev\/tcp\/[0-9.]+\/[0-9]+/, `/dev/tcp/127.0.0.1/${port}`);
      expect(spawnSync('/bin/bash', ['--norc', '-c', to(closed)], { stdio: 'ignore' }).status, probe).not.toBe(0);
      expect(spawnSync('/bin/bash', ['--norc', '-c', to(open)], { stdio: 'ignore' }).status, probe).toBe(0);
    }
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

it('requires the browser payload host (storage.googleapis.com) as well as the Playwright CDN in the browser phase', () => {
  const cdnOnly = new Map([['cdn.playwright.dev', 2]]);
  expect(() => assertDownloadSessions('browser', cdnOnly)).toThrow('FILTER_BYPASSED');
  expect(() => assertDownloadSessions('browser', new Map([['cdn.playwright.dev', 2], ['storage.googleapis.com', 1]]))).not.toThrow();
});

describe('Hyper-V policy read-back is evidence, the WSL probe is the proof', () => {
  it.skipIf(!openssl)('reports the read-back as fixed integers and still requires the differential probe', async () => {
    const f = await actionFixture();
    await f.actions('filter-setup', f.context);
    await f.actions('filter-wsl-reach', f.context);
    expect(f.output).toContain('@@ci filter-egress-policy v6=1 setting=2 rules=3 enforced=0 matched=3');
    expect(f.output.join('\n')).toContain('egress-blocked=1');
    await f.actions('cleanup', f.context);
  });
  it.skipIf(!openssl)('maps out-of-range read-back values to -1 and an open probe still fails', async () => {
    const f = await actionFixture({ policyReply: JSON.stringify({ active: 1, setting: 99, rules: 'x', enforced: 3, matched: -2, windowsAddresses: ['10.0.0.4'] }), reachReply: 'FILTER_EGRESS_OPEN\n' });
    await f.actions('filter-setup', f.context);
    await expect(f.actions('filter-wsl-reach', f.context)).rejects.toThrow('FILTER_EGRESS_OPEN');
    expect(f.output).toContain('@@ci filter-egress-policy v6=-1 setting=-1 rules=-1 enforced=3 matched=-1');
    expect(f.output.join('\n')).not.toContain('egress-blocked=1');
    await f.actions('cleanup', f.context);
  });
  it('generated egress script never fails on read-back values and restores an enabled WSL firewall setting', () => {
    const scripts = filterScripts({ directory: 'C:/runner/temp/filter', hosts: [{ host: 'one.test', index: 1 }], ownerPid: 1 });
    const egress = scripts.egress;
    const readback = egress.slice(egress.indexOf('# Read the applied policy as evidence only'));
    expect(readback).not.toContain('FILTER_EGRESS_UNSUPPORTED');
    expect(readback).not.toMatch(/\bthrow\b|exit 1/);
    expect(egress).toContain("Set-NetFirewallHyperVVMSetting -Name $creator -Enabled True -ErrorAction Stop");
    expect(egress.indexOf("'hyperv-setting.owned'), $local)")).toBeLessThan(egress.indexOf('Set-NetFirewallHyperVVMSetting -Name $creator -Enabled True'));
    expect(egress).toContain('-PolicyStore PersistentStore');
    // Every read-back statement sits inside a try, so no value or missing property can end the script.
    const loop = readback.slice(readback.indexOf('foreach ($name in $hypervNames) {'));
    expect(loop.split('\n')[1].trim()).toBe('try {');
    expect(readback).toContain('$have = @($r.RemoteAddresses | Where-Object { $_ })');
    expect(readback).toContain('$have.Count -and !(Compare-Object $have @($expectedAddresses))');
    const cleanup = Object.values(scripts).find(value => value.includes("$settingFile = Join-Path $directory 'hyperv-setting.owned'"))!;
    expect(cleanup).toContain("-Enabled $original -ErrorAction Stop");
    expect(cleanup).toContain('if ($restored -ne $original) { $failed = $true }');
    expect(egress).not.toMatch(/[^\x00-\x7f]|[\u2013\u2014]/);
  });
});

it.skipIf(!openssl)('prints the failing Hyper-V rule as one fixed evidence line', async () => {
  const f = await actionFixture({ policyReply: 'FILTER_HYPERV_RULE rule=udp fqid=Windows_System_Error_87,New-NetFirewallHyperVRule hresult=-2147467259 native=87 cim=0\nFILTER_HYPERV_RULE rule=udp4 fqid=other hresult=-2146233088 native=0 cim=87' });
  await f.actions('filter-setup', f.context);
  await expect(f.actions('filter-wsl-reach', f.context)).rejects.toThrow('FILTER_HYPERV_RULE');
  expect(f.output).toContain('@@ci filter-hyperv-rule rule=udp fqid=Windows_System_Error_87,New-NetFirewallHyperVRule hresult=-2147467259 native=87 cim=0');
  expect(f.output).toContain('@@ci filter-hyperv-rule rule=udp4 fqid=other hresult=-2146233088 native=0 cim=87');
  await f.actions('cleanup', f.context);
});

it.skipIf(!openssl)('never forwards a rule reply that is not one of the known id shapes', async () => {
  const f = await actionFixture({ policyReply: 'FILTER_HYPERV_RULE rule=tcp fqid=private_customer_token_ABC123,New-NetFirewallHyperVRule hresult=1 native=0 cim=0' });
  await f.actions('filter-setup', f.context);
  await expect(f.actions('filter-wsl-reach', f.context)).rejects.toThrow('FILTER_HYPERV_RULE');
  expect(f.output.join('\n')).not.toContain('private_customer_token');
  expect(f.output).toContain('@@ci filter-hyperv-rule rule=unknown');
  await f.actions('cleanup', f.context);
});

it.each([
  ['absent', 0, '', 'FILTER_V6_NONE'],
  ['present', 0, '', 'FILTER_V6_NONE'],
  ['present', 0, 'default via fe80::1 dev eth0', 'FILTER_V6_ROUTE'],
  ['present', 1, '', 'FILTER_V6_UNKNOWN'],
])('reports IPv6 routes only from a successful query (kernel IPv6 %s, ip exit %i, route %j)', (kernel, exit, route, expected) => {
  const script = wslReachCommand([], '10.0.0.4', '192.0.2.10', 'after').at(-1)!;
  const stubs = `probe() { case "$*" in */443*) return 1 ;; */80*) return 0 ;; *) return 99 ;; esac; }
ip_fixture() { if [ "$1" = -6 ]; then printf '%s' '${route}'; [ -n '${route}' ] && printf '\\n'; return ${exit}; fi; printf '1: eth0 inet 172.20.8.5/20\\n'; }
`;
  const kernelPath = kernel === 'present' ? '/bin/sh' : '/nonexistent/if_inet6';
  const body = script.replaceAll('/usr/bin/timeout', 'probe').replaceAll('/usr/sbin/ip', 'ip_fixture').replace('/proc/net/if_inet6', kernelPath);
  const result = spawnSync('/bin/bash', ['--norc'], { input: stubs + body, encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('FILTER_EGRESS_BLOCKED\n');
  expect(result.stdout.trim().split('\n').at(-1)).toBe(expected);
});

it('counts the WSL NAT gateway as WSL (third real run counted no WSL sessions) and Windows host addresses as Windows', () => {
  // Windows processes reach the interceptor from the host's own address (10.0.0.4 here).
  expect(sessionSource('172.20.0.1', ['10.0.0.4', '172.20.0.1'], '172.20.8.5/20')).toBe('wsl');
  expect(sessionSource('10.0.0.4', ['10.0.0.4', '172.20.0.1'], '172.20.8.5/20')).toBe('windows');
  expect(sessionSource('10.0.0.4', ['10.0.0.4'], undefined)).toBe('windows');
  expect(sessionSource('172.20.0.1', ['10.0.0.4', '172.20.0.1'], undefined)).toBe('windows');
});
it('prints per-source session totals as fixed integers', () => {
  expect(sourceEvidence({ wsl: 3, windows: 2, unknown: 0 })).toBe('@@ci filter-sources wsl=3 windows=2 unknown=0');
  expect(sourceEvidence({ wsl: -1, windows: 'x', unknown: 1.5 })).toBe('@@ci filter-sources wsl=-1 windows=-1 unknown=-1');
});
