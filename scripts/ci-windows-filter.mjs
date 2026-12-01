// Disposable Job A filter fixture. No product trust or networking code lives here.
import fs from 'node:fs/promises';
import path from 'node:path';
import tls from 'node:tls';
import { isIPv4 } from 'node:net';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ensure = (value, code) => { if (!value) throw new Error(code); };
const ps = value => "'" + value.replaceAll("'", "''") + "'";
const MARKER = '# CampaignBoard-CI-Filter';
const RULE = 'CampaignBoard-CI-Filter-HTTPS';
const HYPERV_RULE = 'CampaignBoard-CI-Filter-WSL';
export const FILTER_PHASES = ['net-probe', 'clone', 'node', 'python', 'claude-install', 'deps', 'browser'];

export function tlsCredentials(credentials) {
  const key = Buffer.from(credentials.key, 'base64');
  try {
    return { key: createPrivateKey({ key, format: 'der', type: 'pkcs8' }).export({ format: 'pem', type: 'pkcs8' }),
      cert: new X509Certificate(Buffer.from(credentials.cert, 'base64')).toString() };
  } finally { key.fill(0); }
}

const ipv4Number = address => address.split('.').reduce((n, part) => n * 256 + Number(part), 0);
export function sessionSource(address, windowsAddresses, wslSubnet) {
  address = address?.replace(/^::ffff:/, '');
  if (address === '::1' || address?.startsWith('127.')) return 'windows';
  // Inside the WSL subnet counts as WSL, including the Windows-side vEthernet
  // gateway: WSL NAT may present a VM connection to the host's own address with
  // the gateway as source (third real run: zero WSL sessions while Ubuntu's probe
  // went through the interceptor; filter-sources evidence confirms or refutes it).
  // Windows processes reach the interceptor from the host's own addresses.
  const [network, prefix] = wslSubnet?.split('/') ?? [];
  if (isIPv4(address ?? '') && isIPv4(network ?? '') && /^([0-9]|[12][0-9]|3[0-2])$/.test(prefix ?? '')) {
    const size = 2 ** (32 - Number(prefix));
    if (Math.floor(ipv4Number(address) / size) === Math.floor(ipv4Number(network) / size)) return 'wsl';
  }
  return windowsAddresses.includes(address) ? 'windows' : 'unknown';
}

export function parseEndpoints(source) {
  const result = [], seen = new Set();
  let index = 0;
  for (const line of source.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    index++;
    const match = /^\s*([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)\s+(both|windows|mac)\s*$/.exec(line);
    ensure(match, 'FILTER_ENDPOINTS');
    const [, host, platform] = match;
    if (platform !== 'mac' && !seen.has(host)) { result.push({ host, index }); seen.add(host); }
  }
  ensure(result.length > 0, 'FILTER_ENDPOINTS');
  return result;
}

// resolve4 uses c-ares DNS queries, never the Windows hosts file. Cache every
// address before redirect. Retry failed DNS using explicit public resolvers;
// TLS tries each cached A record, retaining the real hostname for verification.
async function dnsQuery(host, fallback) {
  const resolver = new Resolver({ timeout: 4000, tries: 2 });
  if (fallback) resolver.setServers(['1.1.1.1', '8.8.8.8']);
  return resolver.resolve4(host);
}
export async function resolveUpstreams(hosts, query = dnsQuery) {
  return new Map(await Promise.all(hosts.map(async ({ host }) => {
    let addresses;
    try { addresses = await query(host, false); } catch { /* Fixed DNS fallback. */ }
    if (!addresses?.length) {
      try { addresses = await query(host, true); } catch { throw new Error('FILTER_DNS'); }
    }
    ensure(addresses?.length && addresses.every(isIPv4), 'FILTER_DNS');
    return [host, [...new Set(addresses)]];
  })));
}

/** @param {{ tlsOptions: import('node:tls').TlsOptions, upstreams: Map<string, string[]>, upstreamCa?: import('node:tls').SecureContextOptions['ca'], upstreamPort?: number, idleMs?: number, maxSessions?: number, maxActive?: number }} options */
export function createInterceptor({ tlsOptions, upstreams, upstreamCa = tls.rootCertificates,
  upstreamPort = 443, idleMs = 30000, maxSessions = 50000, maxActive = 256 }) {
  const counts = new Map([...upstreams.keys()].map(host => [host, 0]));
  const wslCounts = new Map(counts);
  const sourceTotals = { wsl: 0, windows: 0, unknown: 0 };
  let windowsAddresses = [], wslSubnet;
  const sockets = new Set();
  let sessions = 0, active = 0, unhealthy = false, closed = false;
  const context = tls.createSecureContext(tlsOptions);
  const server = tls.createServer({ ...tlsOptions, minVersion: 'TLSv1.2', handshakeTimeout: idleMs,
    // HTTP/1.1 is transparent to this byte pipe; do not negotiate a protocol the
    // independent upstream connection might not select.
    ALPNProtocols: ['http/1.1'],
    SNICallback: (host, callback) => callback(upstreams.has(host) ? null : new Error('FILTER_SNI'), context),
  }, client => {
    const host = client.servername;
    if (!upstreams.has(host) || closed) { client.destroy(); return; }
    client.on('error', () => {});
    client.pause();
    let upstream, attempt = 0, ended = false;
    const finish = () => { ended = true; client.destroy(); upstream?.destroy(); };
    client.once('close', finish);
    client.setTimeout(idleMs, finish);
    const connect = () => {
      if (ended || attempt >= upstreams.get(host).length) { finish(); return; }
      const candidate = tls.connect({ host: upstreams.get(host)[attempt++], port: upstreamPort,
        servername: host, rejectUnauthorized: true, ca: upstreamCa, ALPNProtocols: ['http/1.1'], minVersion: 'TLSv1.2' });
      upstream = candidate;
      sockets.add(candidate);
      let verified = false;
      const failed = () => {
        candidate.destroy();
        if (verified) finish();
        else if (!ended) connect();
      };
      // A single failure path also handles a stalled upstream handshake.
      let failedOnce = false;
      const failOnce = () => { if (!failedOnce) { failedOnce = true; failed(); } };
      candidate.on('error', failOnce);
      candidate.once('close', () => { sockets.delete(candidate); if (verified) finish(); });
      candidate.setTimeout(Math.min(idleMs, 10000), failOnce);
      candidate.once('secureConnect', () => {
        verified = true;
        candidate.setTimeout(idleMs);
        // Count only real application sessions, after upstream verification.
        // Windows certificate-only probes cannot satisfy download evidence.
        client.once('data', () => {
          counts.set(host, counts.get(host) + 1);
          const source = sessionSource(client.remoteAddress, windowsAddresses, wslSubnet);
          sourceTotals[source] += 1;
          if (source === 'wsl') wslCounts.set(host, wslCounts.get(host) + 1);
        });
        client.pipe(candidate).pipe(client);
        client.resume();
      });
    };
    connect();
  });
  server.on('connection', socket => {
    if (++sessions > maxSessions || active >= maxActive || closed) {
      unhealthy = true; socket.destroy(); return;
    }
    active++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => { active--; sockets.delete(socket); });
    // Applies before TLS too, including bare TCP reachability probes.
    socket.setTimeout(idleMs, () => socket.destroy());
  });
  server.on('tlsClientError', () => {});
  server.on('error', () => { unhealthy = true; });
  return {
    server,
    listen: (port = 443, address = '0.0.0.0') => new Promise((resolve, reject) => {
      const fail = () => reject(new Error('FILTER_LISTEN'));
      server.once('error', fail);
      server.listen(port, address, () => { server.removeListener('error', fail); resolve(); });
    }),
    setSources: (addresses, subnet) => { windowsAddresses = addresses; wslSubnet = subnet; },
    snapshot: (source = 'all') => new Map(source === 'wsl' ? wslCounts : counts),
    sources: () => ({ ...sourceTotals }),
    assertHealthy: () => ensure(!unhealthy && !closed, 'FILTER_LIMIT'),
    close: async () => {
      closed = true;
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}

// These are assertions about download phases, not an interception host list.
// Interception and SANs always come from endpoints.txt alone.
export function assertDownloadSessions(step, counts, hosts = []) {
  const groups = {
    'net-probe': hosts.map(({ host }) => [host]), clone: [['github.com']],
    node: [['nodejs.org']], 'claude-install': [['downloads.claude.ai']],
    python: [['pypi.org', 'files.pythonhosted.org']], deps: [['registry.npmjs.org']],
    // Chrome for Testing payloads come from storage.googleapis.com after a 307 from cdn.playwright.dev.
    browser: [['cdn.playwright.dev', 'playwright.download.prss.microsoft.com'], ['storage.googleapis.com']],
  };
  ensure(groups[step]?.length && groups[step].every(group => group.some(host => (counts.get(host) ?? 0) > 0)), 'FILTER_BYPASSED');
}
export function filterEvidence(hosts, trusted, reach, blocked) {
  ensure(Number.isSafeInteger(hosts) && hosts > 0 && [0, 1].includes(trusted), 'FILTER_EVIDENCE');
  if (reach === undefined) return `@@ci filter root-trusted=${trusted} hosts=${hosts}`;
  ensure([0, 1].includes(reach) && [0, 1].includes(blocked), 'FILTER_EVIDENCE');
  return `@@ci filter root-trusted=${trusted} hosts=${hosts} wsl-reach=${reach} egress-blocked=${blocked}`;
}
export function sourceEvidence(totals) {
  const n = key => (Number.isSafeInteger(totals?.[key]) && totals[key] >= 0 ? totals[key] : -1);
  return `@@ci filter-sources wsl=${n('wsl')} windows=${n('windows')} unknown=${n('unknown')}`;
}
export function sessionEvidence(hosts, counts) {
  return hosts.map(({ host, index }) => {
    const count = counts.get(host) ?? 0;
    ensure(Number.isSafeInteger(index) && index > 0 && Number.isSafeInteger(count) && count >= 0, 'FILTER_EVIDENCE');
    return `@@ci filter-sessions host=${index} n=${count}`;
  });
}
export function wslReachCommand(hosts, address, upstreamAddress, stage = 'after') {
  ensure(isIPv4(address) && isIPv4(upstreamAddress) && address !== upstreamAddress, 'FILTER_ADDRESS');
  ensure(['before', 'after'].includes(stage), 'FILTER_EVIDENCE');
  for (const { host } of hosts) ensure(/^[a-z0-9.-]+$/.test(host), 'FILTER_ENDPOINTS');
  const connect = port => `/usr/bin/timeout 8 /usr/bin/bash --norc -c 'exec 3<>/dev/tcp/${upstreamAddress}/${port} && exec 3>&-' 2>/dev/null`;
  // The same cached GitHub address is used in both stages and the port-80 control.
  const script = stage === 'before' ? `set -euo pipefail
for host in ${hosts.map(h => h.host).join(' ')}; do
  addresses=$(/usr/bin/getent ahosts "$host" | /usr/bin/awk '{print $1}' | /usr/bin/sort -u)
  [ "$addresses" = '${address}' ] || exit 1
done
/usr/bin/timeout 8 /usr/bin/bash --norc -c 'exec 3<>/dev/tcp/${address}/443 && exec 3>&-'
printf 'FILTER_WSL_REACH\\n'
if ${connect(443)}; then
  printf 'FILTER_EGRESS_BEFORE_OK\\n'
else
  printf 'FILTER_EGRESS_CONTROL\\n'
fi
` : `set -euo pipefail
for attempt in 1 2 3; do
  if ${connect(443)}; then
    printf 'FILTER_EGRESS_OPEN\\n'
    exit 0
  fi
done
if ! ${connect(80)}; then
  printf 'FILTER_EGRESS_CONTROL\\n'
  exit 0
fi
printf 'FILTER_EGRESS_BLOCKED\\n'
subnet=$(/usr/sbin/ip -o -4 addr show dev eth0 | /usr/bin/awk '{print $4}' | /usr/bin/head -n1) || subnet=''
printf 'FILTER_WSL_SUBNET %s\\n' "$subnet"
# No IPv6 only if the kernel has no IPv6 at all, or a SUCCESSFUL query is empty.
if [ ! -e /proc/net/if_inet6 ]; then
  printf 'FILTER_V6_NONE\\n'
elif v6route=$(/usr/sbin/ip -6 route show default 2>/dev/null); then
  if [ -n "$v6route" ]; then printf 'FILTER_V6_ROUTE\\n'; else printf 'FILTER_V6_NONE\\n'; fi
else
  printf 'FILTER_V6_UNKNOWN\\n'
fi
`;
  return ['-d', 'Ubuntu-24.04', '-u', 'root', '--exec', '/usr/bin/env', '-i', '/usr/bin/bash', '--norc', '-c', script];
}

export function filterScripts({ directory, hosts, ownerPid }) {
  ensure(Number.isInteger(ownerPid) && ownerPid > 0, 'FILTER_OWNER');
  for (const { host } of hosts) ensure(/^[a-z0-9.-]+$/.test(host), 'FILTER_ENDPOINTS');
  const common = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$directory = ${ps(directory)}
$hostsFile = Join-Path $env:SystemRoot 'System32/drivers/etc/hosts'
$marker = '${MARKER}'
$rule = '${RULE}'
$hypervRule = '${HYPERV_RULE}'
$hosts = @(${hosts.map(({ host }) => ps(host)).join(',')})
`;
  const certificates = common + String.raw`
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'FILTER_ADMIN' }
if (Test-Path -LiteralPath $directory) { throw 'FILTER_STALE' }
# Reserve the fixed subjects before any mutation, so interrupted creation can
# be recovered even if it never reached the thumbprint write.
$subjects = @('CN=Campaign Board CI Filter Root', 'CN=Campaign Board CI Filter Leaf')
foreach ($storeName in @('Root', 'My', 'CA')) {
  if (Get-ChildItem -LiteralPath ('Cert:\LocalMachine\' + $storeName) | Where-Object { $_.Subject -in $subjects }) { throw 'FILTER_STALE' }
}
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
$acl.SetOwner($identity.User)
$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($identity.User, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
$null = [IO.Directory]::CreateDirectory($directory, $acl)
` + `$owner = Get-Process -Id ${ownerPid}
` + String.raw`
@{ pid = $owner.Id; ticks = [string]$owner.StartTime.ToUniversalTime().Ticks } | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $directory 'owner.json') -Encoding ASCII
[IO.File]::WriteAllText((Join-Path $directory 'certificates.owned'), '')
$rootKey = 'CampaignBoard-CI-Filter-' + [guid]::NewGuid().ToString('N')
$leafKey = 'CampaignBoard-CI-Filter-' + [guid]::NewGuid().ToString('N')
# Container names are ownership metadata, never private key material.
[IO.File]::WriteAllText((Join-Path $directory 'root.key'), $rootKey)
[IO.File]::WriteAllText((Join-Path $directory 'leaf.key'), $leafKey)
$root = New-SelfSignedCertificate -Provider 'Microsoft Software Key Storage Provider' -Container $rootKey -Type Custom -Subject 'CN=Campaign Board CI Filter Root' -CertStoreLocation 'Cert:\LocalMachine\My' -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 -KeyExportPolicy NonExportable -KeyUsage CertSign,CRLSign -TextExtension @('2.5.29.19={critical}{text}CA=true&pathlength=0') -NotAfter (Get-Date).AddDays(1)
[IO.File]::WriteAllText((Join-Path $directory 'root.thumb'), $root.Thumbprint)
$public = [Security.Cryptography.X509Certificates.X509Certificate2]::new([byte[]]$root.RawData)
$store = New-Object Security.Cryptography.X509Certificates.X509Store('Root', 'LocalMachine')
$store.Open('ReadWrite')
try { $store.Add($public) } finally { $store.Close() }
if (!(Test-Path -LiteralPath ('Cert:\LocalMachine\Root\' + $root.Thumbprint))) { throw 'FILTER_TRUST' }
$leaf = New-SelfSignedCertificate -Provider 'Microsoft Software Key Storage Provider' -Container $leafKey -Type Custom -Subject 'CN=Campaign Board CI Filter Leaf' -DnsName $hosts -Signer $root -CertStoreLocation 'Cert:\LocalMachine\My' -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 -KeyExportPolicy Exportable -KeyUsage DigitalSignature,KeyEncipherment -TextExtension @('2.5.29.19={critical}{text}CA=false', '2.5.29.37={text}1.3.6.1.5.5.7.3.1') -NotAfter (Get-Date).AddHours(12)
[IO.File]::WriteAllText((Join-Path $directory 'leaf.thumb'), $leaf.Thumbprint)
$rsa = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($leaf)
if ($rsa -isnot [Security.Cryptography.RSACng]) { [Console]::Out.Write('FILTER_KEY_UNSUPPORTED'); exit 0 }
try { $key = $rsa.Key.Export([Security.Cryptography.CngKeyBlobFormat]::Pkcs8PrivateBlob) }
finally { $rsa.Dispose() }
# Only the anonymous stdout pipe carries private key bytes; never capture logs.
try {
  [Console]::Out.Write((@{ key = [Convert]::ToBase64String($key); cert = [Convert]::ToBase64String($leaf.RawData); trusted = [int](Test-Path -LiteralPath ('Cert:\LocalMachine\Root\' + $root.Thumbprint)) } | ConvertTo-Json -Compress))
} finally { [Array]::Clear($key, 0, $key.Length) }
`;
  const redirect = common + String.raw`
# Select the default-route interface's IPv4 address, usable from WSL NAT as well
# as Windows. The in-distro check proves that assumption on this actual runner.
$routes = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -AddressFamily IPv4 | Sort-Object @{Expression={ $_.RouteMetric + $_.InterfaceMetric }})
$address = $null
foreach ($route in $routes) {
  $candidate = @(Get-NetIPAddress -InterfaceIndex $route.InterfaceIndex -AddressFamily IPv4 | Where-Object { $_.AddressState -eq 'Preferred' -and !$_.SkipAsSource -and $_.IPAddress -notmatch '^(127\.|169\.254\.|0\.)' })
  if ($candidate.Count) { $address = $candidate[0].IPAddress; break }
}
if (!$address) { throw 'FILTER_ADDRESS' }
if (Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue) { throw 'FILTER_STALE' }
# Record ownership before creating rules so a partial setup can be cleaned up.
[IO.File]::WriteAllText((Join-Path $directory 'firewall.owned'), '')
$null = New-NetFirewallRule -Name $rule -DisplayName $rule -Direction Inbound -Action Allow -Protocol TCP -LocalPort 443 -LocalAddress $address -Profile Any
[IO.File]::WriteAllText((Join-Path $directory 'interceptor.address'), $address)
$original = [IO.File]::ReadAllText($hostsFile)
if ($original.Contains($marker)) { throw 'FILTER_STALE' }
# Refuse existing entries for intercepted names instead of changing other lines.
foreach ($line in ($original -split '\r?\n')) {
  $fields = @(($line -split '#', 2)[0].Trim() -split '\s+')
  foreach ($field in ($fields | Select-Object -Skip 1)) { if ($field -in $hosts) { throw 'FILTER_HOSTS_CONFLICT' } }
}
[IO.File]::WriteAllText((Join-Path $directory 'hosts.owned'), '')
# The initial marked separator also handles a hosts file with no final newline.
$newline = [string][char]13 + [char]10
$addition = $newline + $marker + $newline + (($hosts | ForEach-Object { $address + ' ' + $_ + ' ' + $marker }) -join $newline) + $newline
[IO.File]::AppendAllText($hostsFile, $addition, (New-Object Text.UTF8Encoding $false))
Clear-DnsClientCache
foreach ($hostName in $hosts) {
  $resolved = @([Net.Dns]::GetHostAddresses($hostName) | ForEach-Object { $_.IPAddressToString } | Select-Object -Unique)
  if ($resolved.Count -ne 1 -or $resolved[0] -cne $address) { throw 'FILTER_WINDOWS_MAPPING' }
}
[Console]::Out.Write((@{ address = $address; windowsAddresses = @(Get-NetIPAddress -AddressFamily IPv4 | ForEach-Object { $_.IPAddress }) } | ConvertTo-Json -Compress))
`;
  const egress = common + String.raw`
$address = [IO.File]::ReadAllText((Join-Path $directory 'interceptor.address'))
foreach ($command in @('New-NetFirewallHyperVRule', 'Get-NetFirewallHyperVRule', 'Remove-NetFirewallHyperVRule', 'Get-NetFirewallHyperVVMSetting', 'Set-NetFirewallHyperVVMSetting')) {
  if (!(Get-Command $command -ErrorAction SilentlyContinue)) { [Console]::Out.Write('FILTER_EGRESS_UNSUPPORTED'); exit 0 }
}
$hypervNames = @($hypervRule, ($hypervRule + '-TCP'), ($hypervRule + '-UDP'))
foreach ($name in $hypervNames) {
  if (Get-NetFirewallHyperVRule -Name $name -ErrorAction SilentlyContinue) { throw 'FILTER_STALE' }
}
[IO.File]::WriteAllText((Join-Path $directory 'hyperv.owned'), '')
# Block rules exclude the interceptor: a blanket Block would override Allow.
function IPv4-Text([uint64]$n) {
  return ((@(([math]::Floor($n / 16777216) % 256), ([math]::Floor($n / 65536) % 256), ([math]::Floor($n / 256) % 256), ($n % 256)) | ForEach-Object { [string]$_ }) -join '.')
}
$octets = $address.Split('.')
[uint64]$number = [uint64]$octets[0] * 16777216 + [uint64]$octets[1] * 65536 + [uint64]$octets[2] * 256 + [uint64]$octets[3]
# The complement of one /32 as 32 network prefixes (a.b.c.d/n); prefix form is
# what every Windows firewall API accepts. Prefix p flips bit (32 - p) of the
# interceptor address and clears the lower bits.
$blocked4 = @()
for ($p = 1; $p -le 32; $p++) {
  $size = [uint64][math]::Pow(2, 32 - $p)
  $net = ([uint64][math]::Floor($number / $size) -bxor 1) * $size
  $blocked4 += (IPv4-Text ([uint64]$net)) + '/' + $p
}
$blocked = @('::/0') + $blocked4
$creator = '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}'
# Public evidence for a refused rule: the error id with whitespace as '_', kept
# only if it has one of the known shapes (HRESULT hex, Windows System Error
# number, or a plain identifier) followed by the cmdlet name; else 'other'. The
# real codes come as integers, each read on its own with 0 as the default.
function Rule-Text([string]$rule, $record) {
  $id = ([string]$record.FullyQualifiedErrorId) -replace '\s+', '_'
  if ($id -cnotmatch '\A(?:HRESULT_0x[0-9A-Fa-f]{1,8}|Windows_System_Error_[0-9]{1,10}|[A-Za-z]{1,60}),New-NetFirewallHyperVRule\z') { $id = 'other' }
  $hr = 0; $native = 0; $cim = 0
  try { $hr = [int64]$record.Exception.HResult } catch { $hr = 0 }
  try { $native = [int64]$record.Exception.NativeErrorCode } catch { $native = 0 }
  try { $cim = [int64]$record.Exception.ErrorData.CimInstanceProperties['error_Code'].Value } catch { $cim = 0 }
  return ('FILTER_HYPERV_RULE rule=' + $rule + ' fqid=' + $id + ' hresult=' + $hr + ' native=' + $native + ' cim=' + $cim)
}
function Rule-Failure([string[]]$lines) { [Console]::Out.Write(($lines -join [string][char]10)); exit 0 }
try {
  $null = New-NetFirewallHyperVRule -Name $hypervRule -DisplayName $hypervRule -Direction Outbound -VMCreatorId $creator -Protocol TCP -Enabled True -RemotePorts 443 -RemoteAddresses $address -Action Allow -ErrorAction Stop
} catch { Rule-Failure @(Rule-Text 'allow' $_) }
$v6 = 1
foreach ($protocol in @('TCP', 'UDP')) {
  $name = $hypervRule + '-' + $protocol
  try {
    $null = New-NetFirewallHyperVRule -Name $name -DisplayName $name -Direction Outbound -VMCreatorId $creator -Protocol $protocol -Enabled True -RemotePorts 443 -RemoteAddresses $blocked -Action Block -ErrorAction Stop
  } catch {
    # Retry IPv4 only once (mixed families may be refused); the WSL probe still decides.
    $first = $_
    try {
      $null = New-NetFirewallHyperVRule -Name $name -DisplayName $name -Direction Outbound -VMCreatorId $creator -Protocol $protocol -Enabled True -RemotePorts 443 -RemoteAddresses $blocked4 -Action Block -ErrorAction Stop
      $v6 = 0
    } catch { Rule-Failure @((Rule-Text $protocol.ToLowerInvariant() $first), (Rule-Text ($protocol.ToLowerInvariant() + '4') $_)) }
  }
}
# Read the applied policy as evidence only (fixed integers). The before/after/control
# connection probe from inside WSL is the proof; the read-back's value formats vary
# across Windows builds (Enabled may read NotConfigured, EnforcementStatus may read
# NotApplicable for working rules), so they must not decide the job.
function Setting-Code($value) { switch ([string]$value) { 'True' { 1 } 'False' { 0 } default { 2 } } }
$setting = 3
try {
  $settings = @(Get-NetFirewallHyperVVMSetting -PolicyStore ActiveStore -Name $creator -ErrorAction Stop)
  if ($settings.Count -eq 1) { $setting = Setting-Code $settings[0].Enabled }
} catch { $setting = 3 }
if ($setting -eq 0) {
  # The WSL VM firewall is off. Snapshot the LOCAL (persistent) value exactly
  # (True, False or NotConfigured) before enabling; cleanup restores and verifies it.
  # Any failure here only lowers the evidence; the WSL probe still decides.
  try {
    $local = [string](@(Get-NetFirewallHyperVVMSetting -PolicyStore PersistentStore -Name $creator -ErrorAction Stop)[0].Enabled)
    if ($local -in @('True', 'False', 'NotConfigured')) {
      [IO.File]::WriteAllText((Join-Path $directory 'hyperv-setting.owned'), $local)
      Set-NetFirewallHyperVVMSetting -Name $creator -Enabled True -ErrorAction Stop
      $setting = 10 + (Setting-Code (@(Get-NetFirewallHyperVVMSetting -PolicyStore ActiveStore -Name $creator -ErrorAction Stop)[0].Enabled))
    } else { $setting = 13 }
  } catch { $setting = 13 }
}
$found = 0; $enforced = 0; $matched = 0
foreach ($name in $hypervNames) {
  try {
    $active = @(Get-NetFirewallHyperVRule -PolicyStore ActiveStore -Name $name -ErrorAction Stop)
    if ($active.Count -ne 1) { continue }
    $found++
    $r = $active[0]
    if ([string]$r.EnforcementStatus -eq 'OK') { $enforced++ }
    $expectedAction = if ($name -eq $hypervRule) { 'Allow' } else { 'Block' }
    $expectedProtocols = if ($name -eq ($hypervRule + '-UDP')) { @('17', 'UDP') } else { @('6', 'TCP') }
    $expectedAddresses = if ($name -eq $hypervRule) { @($address) } elseif ($v6) { $blocked } else { $blocked4 }
    $have = @($r.RemoteAddresses | Where-Object { $_ })
    if ([string]$r.Enabled -eq 'True' -and [string]$r.Direction -eq 'Outbound' -and [string]$r.Action -eq $expectedAction -and
        [string]$r.Protocol -in $expectedProtocols -and (@($r.RemotePorts) -join ',') -eq '443' -and
        $have.Count -and !(Compare-Object $have @($expectedAddresses))) { $matched++ }
  } catch { }
}
[Console]::Out.Write((@{ active = 1; v6 = $v6; setting = $setting; rules = $found; enforced = $enforced; matched = $matched; windowsAddresses = @(Get-NetIPAddress -AddressFamily IPv4 | ForEach-Object { $_.IPAddress }) } | ConvertTo-Json -Compress))
`;
  const restoreBody = String.raw`
try {
  if (Test-Path -LiteralPath (Join-Path $directory 'hosts.owned')) {
    $encoding = [Text.Encoding]::GetEncoding(28591)
    $text = $encoding.GetString([IO.File]::ReadAllBytes($hostsFile))
    # Preserve unrelated bytes, including the original encoding/BOM. Remove
    # only our marker lines and separator, never restore an old snapshot.
    $text = [regex]::Replace($text, '(?m)^[0-9.]+ [a-z0-9.-]+ # CampaignBoard-CI-Filter\r?\n', '')
    $text = [regex]::Replace($text, '\r?\n# CampaignBoard-CI-Filter\r?\n', '')
    [IO.File]::WriteAllBytes($hostsFile, $encoding.GetBytes($text))
    Clear-DnsClientCache
    if ([IO.File]::ReadAllText($hostsFile).Contains($marker)) { $failed = $true }
  }
} catch { $failed = $true }
try {
  if (Test-Path -LiteralPath (Join-Path $directory 'firewall.owned')) {
    Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    if (Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue) { $failed = $true }
  }
} catch { $failed = $true }
try {
  if (Test-Path -LiteralPath (Join-Path $directory 'hyperv.owned')) {
    foreach ($name in @($hypervRule, ($hypervRule + '-TCP'), ($hypervRule + '-UDP'))) {
      Get-NetFirewallHyperVRule -Name $name -ErrorAction SilentlyContinue | Remove-NetFirewallHyperVRule
      if (Get-NetFirewallHyperVRule -Name $name -ErrorAction SilentlyContinue) { $failed = $true }
    }
  }
} catch { $failed = $true }
try {
  $settingFile = Join-Path $directory 'hyperv-setting.owned'
  if (Test-Path -LiteralPath $settingFile) {
    $original = [IO.File]::ReadAllText($settingFile)
    if ($original -notin @('True', 'False', 'NotConfigured')) { throw 'FILTER_HYPERV_SETTING' }
    Set-NetFirewallHyperVVMSetting -Name '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Enabled $original -ErrorAction Stop
    $restored = [string](@(Get-NetFirewallHyperVVMSetting -PolicyStore PersistentStore -Name '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -ErrorAction Stop)[0].Enabled)
    if ($restored -ne $original) { $failed = $true }
  }
} catch { $failed = $true }
`;
  const certificateCleanupBody = String.raw`
foreach ($kind in @('root', 'leaf')) {
  try {
    $thumbs = @()
    $file = Join-Path $directory ($kind + '.thumb')
    if (Test-Path -LiteralPath $file) {
      $thumb = [IO.File]::ReadAllText($file)
      if ($thumb -cnotmatch '\A[A-F0-9]{40}\z') { throw 'FILTER_STATE' }
      $thumbs += $thumb
    }
    if (Test-Path -LiteralPath (Join-Path $directory 'certificates.owned')) {
      $subject = 'CN=Campaign Board CI Filter ' + $kind
      foreach ($storeName in @('Root', 'My', 'CA')) {
        $thumbs += @(Get-ChildItem -LiteralPath ('Cert:\LocalMachine\' + $storeName) | Where-Object { $_.Subject -eq $subject } | ForEach-Object { $_.Thumbprint })
      }
    }
    foreach ($thumb in ($thumbs | Select-Object -Unique)) {
      foreach ($storeName in @('Root', 'My', 'CA')) {
        $certificate = 'Cert:\LocalMachine\' + $storeName + '\' + $thumb
        if (Test-Path -LiteralPath $certificate) {
          if ($storeName -eq 'My') { Remove-Item -LiteralPath $certificate -DeleteKey -Force }
          else { Remove-Item -LiteralPath $certificate -Force }
        }
        if (Test-Path -LiteralPath $certificate) { $failed = $true }
      }
    }
  } catch { $failed = $true }
  try {
    # Also recover a key created before its certificate could be persisted.
    $keyFile = Join-Path $directory ($kind + '.key')
    if (Test-Path -LiteralPath $keyFile) {
      $keyName = [IO.File]::ReadAllText($keyFile)
      if ($keyName -cnotmatch '\ACampaignBoard-CI-Filter-[0-9a-f]{32}\z') { throw 'FILTER_STATE' }
      $provider = [Security.Cryptography.CngProvider]::MicrosoftSoftwareKeyStorageProvider
      $options = [Security.Cryptography.CngKeyOpenOptions]::MachineKey
      if ([Security.Cryptography.CngKey]::Exists($keyName, $provider, $options)) {
        $key = [Security.Cryptography.CngKey]::Open($keyName, $provider, $options)
        try { $key.Delete() } finally { $key.Dispose() }
      }
      if ([Security.Cryptography.CngKey]::Exists($keyName, $provider, $options)) { $failed = $true }
    }
  } catch { $failed = $true }
}
`;
  const startCleanup = common + "if (!(Test-Path -LiteralPath $directory)) { exit 0 }\n$failed = $false\n";
  const finish = "if ($failed) { exit 1 }\n";
  const restore = startCleanup + restoreBody + finish;
  const removeCertificates = startCleanup + certificateCleanupBody + finish;
  const finalize = common + "if (Test-Path -LiteralPath $directory) { Remove-Item -LiteralPath $directory -Recurse -Force }\n";
  const cleanup = startCleanup + restoreBody + String.raw`# Only stop the exact owner process recorded at setup, never a reused PID.
try {
  $ownerFile = Join-Path $directory 'owner.json'
  if (Test-Path -LiteralPath $ownerFile) {
    $owner = Get-Content -LiteralPath $ownerFile -Raw | ConvertFrom-Json
` + `    if ([int]$owner.pid -ne ${ownerPid}) {
` + String.raw`
      $process = Get-Process -Id ([int]$owner.pid) -ErrorAction SilentlyContinue
      if ($process -and [string]$process.StartTime.ToUniversalTime().Ticks -ceq $owner.ticks -and $process.ProcessName -eq 'node') {
        Stop-Process -Id $process.Id -Force
      }
    }
  }
} catch { $failed = $true }
` + certificateCleanupBody + finish + finalize;
  return { certificates, redirect, egress, restore, removeCertificates, finalize, cleanup };
}

// Do not route fixture commands through createCapture/redactTail. The certificate
// reply contains the private key. All output remains bounded and in memory;
// errors at this boundary are fixed codes, including process startup failures.
/** @param {string} executable @param {string[]} args @param {NodeJS.ProcessEnv} env
 * @param {number} timeoutMs
 * @param {{ signal?: AbortSignal, spawnProcess?: typeof spawn }} options */
export function privateCommand(executable, args, env, timeoutMs = 120000, { signal, spawnProcess = spawn } = {}) {
  return new Promise((resolve, reject) => {
    ensure(!signal?.aborted, 'FILTER_CANCELLED');
    let child;
    try { child = spawnProcess(executable, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { reject(new Error('FILTER_COMMAND')); return; }
    let output = '', stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      output = '';
      child.kill();
      // kill() only requests termination. Never settle before close: cleanup
      // must wait until this child can no longer create certificates or rules.
    };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', bytes => {
      if (stopped) return;
      if (output.length + bytes.length > 128 * 1024) stop();
      else output += bytes.toString('utf8');
    });
    child.once('error', () => { stopped = true; output = ''; });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (code === 0 && !stopped) resolve(output);
      else reject(new Error(signal?.aborted ? 'FILTER_CANCELLED' : 'FILTER_COMMAND'));
      output = '';
    });
    if (signal?.aborted) stop();
  });
}
const powershell = (body, env, options) => privateCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', body], env, 120000, options);

// Match the driver's fixture environment: remove installer hooks and inherited
// WSL forwarding, then add only the CI marker and explicit WSL output settings.
export function filterEnvironment(env) {
  return { ...Object.fromEntries(Object.entries(env).filter(([key]) => !/^CAMPAIGN_BOARD_|^(?:WSL_UTF8|WSLENV)$/i.test(key))),
    CAMPAIGN_BOARD_CI_RUNNER: '1' };
}

/** @param {any} options */
export function createFilterActions({ root, env, emit, actions, dependencies = {} }) {
  const runPS = dependencies.powershell ?? powershell;
  const runPrivate = dependencies.privateCommand ?? privateCommand;
  const makeInterceptor = dependencies.createInterceptor ?? createInterceptor;
  const resolve = dependencies.resolveUpstreams ?? resolveUpstreams;
  const runtime = dependencies.runtime ?? process;
  const schedule = dependencies.setTimeout ?? setTimeout;
  const cancel = dependencies.clearTimeout ?? clearTimeout;
  const directory = path.join(env.RUNNER_TEMP, 'job-a-filter');
  const clean = filterEnvironment(env);
  const controller = new AbortController();
  const pending = new Set();
  const track = async operation => {
    ensure(!controller.signal.aborted, 'FILTER_CANCELLED');
    const promise = Promise.resolve().then(operation);
    pending.add(promise);
    try {
      const result = await promise;
      ensure(!controller.signal.aborted, 'FILTER_CANCELLED');
      return result;
    } finally { pending.delete(promise); }
  };
  const setupPS = body => track(() => runPS(body, clean, { signal: controller.signal }));
  let hosts, scripts, interceptor, address, windowsAddresses, upstreamAddress, trusted, baseline, lifetime, signals, teardownPromise;
  const teardown = () => teardownPromise ??= (async () => {
    cancel(lifetime);
    if (signals) for (const signal of ['SIGTERM', 'SIGINT']) runtime.removeListener(signal, signals);
    controller.abort();
    await Promise.allSettled([...pending]);
    let failed = false;
    try { if (interceptor) emit(sourceEvidence(interceptor.sources())); } catch { failed = true; }
    try { if (interceptor) for (const line of sessionEvidence(hosts, interceptor.snapshot('all'))) emit(line); }
    catch { failed = true; }
    // Attempt every stage even when a prior removal failed. Keep ownership
    // records for the external always-cleanup unless every stage succeeded.
    try { if (scripts) await runPS(scripts.restore, clean); } catch { failed = true; }
    try { await interceptor?.close(); } catch { failed = true; }
    interceptor = undefined;
    try { if (scripts) await runPS(scripts.removeCertificates, clean); } catch { failed = true; }
    if (!failed && scripts) {
      try { await runPS(scripts.finalize, clean); } catch { failed = true; }
    }
    emit(`@@ci filter-cleanup code=${failed ? 'FILTER_CLEANUP_FAILED' : 'FILTER_CLEAN'}`);
    ensure(!failed, 'FILTER_CLEANUP_FAILED');
  })();
  return async (action, context) => {
    if (action === 'filter-setup') {
      hosts = parseEndpoints(await fs.readFile(path.join(root, 'install/endpoints.txt'), 'utf8'));
      context.hostCount = hosts.length;
      const upstreams = await resolve(hosts);
      upstreamAddress = upstreams.get('github.com')?.[0];
      ensure(isIPv4(upstreamAddress ?? ''), 'FILTER_DNS');
      scripts = filterScripts({ directory, hosts, ownerPid: runtime.pid });
      signals = async () => {
        try { await teardown(); } catch { /* teardown already emitted a fixed code */ }
        finally { runtime.exit(1); }
      };
      for (const signal of ['SIGTERM', 'SIGINT']) runtime.once(signal, signals);
      lifetime = schedule(() => { emit('@@ci filter code=FILTER_LIFETIME'); void signals(); }, 70 * 60000);
      let credentials, reply;
      try { reply = await setupPS(scripts.certificates); }
      catch { throw new Error('FILTER_CERTIFICATES'); }
      ensure(reply.trim() !== 'FILTER_KEY_UNSUPPORTED', 'FILTER_KEY_UNSUPPORTED');
      try { credentials = JSON.parse(reply); }
      catch { throw new Error('FILTER_CERTIFICATES'); }
      finally { reply = undefined; }
      trusted = credentials.trusted;
      ensure(trusted === 1, 'FILTER_TRUST');
      try { interceptor = makeInterceptor({ tlsOptions: tlsCredentials(credentials), upstreams }); }
      catch { throw new Error('FILTER_TLS'); }
      finally { credentials = undefined; }
      await track(() => interceptor.listen());
      try { reply = await setupPS(scripts.redirect); }
      catch { throw new Error('FILTER_REDIRECT'); }
      try { ({ address, windowsAddresses } = JSON.parse(reply)); }
      catch { throw new Error('FILTER_REDIRECT'); }
      ensure(isIPv4(address) && Array.isArray(windowsAddresses) && windowsAddresses.every(isIPv4), 'FILTER_ADDRESS');
      emit(filterEvidence(hosts.length, trusted));
      return;
    }
    if (action === 'filter-wsl-reach') {
      let reachable = false, blocked = false;
      const probe = stage => track(() => runPrivate('wsl.exe', wslReachCommand(hosts, address, upstreamAddress, stage),
        { ...clean, WSL_UTF8: '1', WSLENV: '' }, stage === 'before' ? 30000 : 45000, { signal: controller.signal }));
      try {
        let before = '';
        try { before = await probe('before'); } catch { /* Fixed evidence below. */ }
        reachable = before.split('\n').includes('FILTER_WSL_REACH');
        ensure(reachable, 'FILTER_WSL_UNREACHABLE');
        ensure(before.split('\n').includes('FILTER_EGRESS_BEFORE_OK'), 'FILTER_EGRESS_CONTROL');
        let policy, reply;
        // Rule creation itself failed (cmdlets present): its own fixed code.
        try { reply = await setupPS(scripts.egress); } catch { throw new Error('FILTER_HYPERV_RULE'); }
        const ruleLine = /^FILTER_HYPERV_RULE rule=(allow|tcp|udp|tcp4|udp4) fqid=((?:HRESULT_0x[0-9A-Fa-f]{1,8}|Windows_System_Error_[0-9]{1,10}|[A-Za-z]{1,60}),New-NetFirewallHyperVRule|other) hresult=(-?\d{1,20}) native=(-?\d{1,20}) cim=(-?\d{1,20})$/;
        const replyLines = reply.trim().split(/\r?\n/);
        if (replyLines[0]?.startsWith('FILTER_HYPERV_RULE')) {
          for (const line of replyLines.slice(0, 2)) {
            const m = ruleLine.exec(line.trim());
            emit(m ? `@@ci filter-hyperv-rule rule=${m[1]} fqid=${m[2]} hresult=${m[3]} native=${m[4]} cim=${m[5]}` : '@@ci filter-hyperv-rule rule=unknown');
          }
          throw new Error('FILTER_HYPERV_RULE');
        }
        // Missing Hyper-V firewall cmdlets reply with the fixed unsupported word.
        try { policy = JSON.parse(reply); } catch { throw new Error('FILTER_EGRESS_UNSUPPORTED'); }
        ensure(policy.active === 1, 'FILTER_EGRESS_UNSUPPORTED');
        const policyInt = (value, max) => (Number.isSafeInteger(value) && value >= 0 && value <= max ? value : -1);
        emit(`@@ci filter-egress-policy v6=${policyInt(policy.v6, 1)} setting=${policyInt(policy.setting, 13)} rules=${policyInt(policy.rules, 3)} enforced=${policyInt(policy.enforced, 3)} matched=${policyInt(policy.matched, 3)}`);
        windowsAddresses = policy.windowsAddresses;
        ensure(Array.isArray(windowsAddresses) && windowsAddresses.length && windowsAddresses.every(isIPv4), 'FILTER_ADDRESS');
        let after = '';
        try { after = await probe('after'); } catch { /* No controlled proof on process failure. */ }
        const lines = after.split('\n');
        ensure(!lines.includes('FILTER_EGRESS_OPEN'), 'FILTER_EGRESS_OPEN');
        ensure(lines.includes('FILTER_EGRESS_BLOCKED') && !lines.includes('FILTER_EGRESS_CONTROL'), 'FILTER_EGRESS_CONTROL');
        // IPv4-only Block rules are a proof only if WSL has no IPv6 default route.
        ensure(policy.v6 === 1 || (lines.includes('FILTER_V6_NONE') && !lines.includes('FILTER_V6_ROUTE')), 'FILTER_EGRESS_V6');
        blocked = true;
        const match = /^FILTER_WSL_SUBNET ([0-9.]+\/(?:[0-9]|[12][0-9]|3[0-2]))$/m.exec(after);
        ensure(match && isIPv4(match[1].split('/')[0]), 'FILTER_WSL_SUBNET');
        interceptor.setSources(windowsAddresses, match[1]);
      } finally {
        emit(filterEvidence(hosts.length, trusted, Number(reachable), Number(blocked)));
      }
      return;
    }
    if (action === 'filter-verify') { interceptor.assertHealthy(); return; }
    if (action === 'filter-before-phase') {
      // All sources count: WSL NAT presents Ubuntu's connections with a Windows
      // host address (real run 46579586712: wsl=0 windows=15 for net-probe's 15
      // hosts). The egress proof already shows Ubuntu can reach HTTPS only through
      // this interceptor, and no Windows process fetches these hosts during the
      // measured Linux phases. Per-source totals stay as evidence.
      interceptor.assertHealthy(); baseline = interceptor.snapshot('all'); return;
    }
    if (action === 'filter-after-phase') {
      interceptor.assertHealthy();
      const delta = new Map([...interceptor.snapshot('all')].map(([host, n]) => [host, n - (baseline.get(host) ?? 0)]));
      try { assertDownloadSessions(context.filterStep, delta, hosts); }
      catch {
        emit(sourceEvidence(interceptor.sources()));
        emit(`@@ci filter-check step=${context.filterStep} code=FILTER_BYPASSED`); throw new Error('FILTER_BYPASSED');
      }
      emit(`@@ci filter-check step=${context.filterStep} code=FILTER_OK`);
      return;
    }
    if (action === 'cleanup') {
      try { return await actions(action, context); }
      finally { await teardown(); }
    }
    return actions(action, context);
  };
}

export async function cleanupFilter(env = process.env) {
  ensure(process.platform === 'win32' && env.GITHUB_ACTIONS === 'true'
    && env.RUNNER_ENVIRONMENT === 'github-hosted' && env.RUNNER_TEMP, 'FILTER_REFUSED');
  const scripts = filterScripts({ directory: path.join(env.RUNNER_TEMP, 'job-a-filter'), hosts: [], ownerPid: process.pid });
  await powershell(scripts.cleanup, filterEnvironment(env));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2] !== '--cleanup') process.exitCode = 2;
  else cleanupFilter().then(() => process.stdout.write('@@ci filter-cleanup code=FILTER_CLEAN\n')).catch(() => {
    process.stdout.write('@@ci filter-cleanup code=FILTER_CLEANUP_FAILED\n'); process.exitCode = 1;
  });
}
