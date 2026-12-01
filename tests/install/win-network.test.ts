import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, X509Certificate } from "node:crypto";
import { rootCertificates } from "node:tls";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { powershells } from "./shells";

const exec = promisify(execFile), root = process.cwd(), temporary: string[] = [];
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const certificates = rootCertificates.slice(0, 2).map(pem => new X509Certificate(pem));
const pem = certificates[0].toString();
const fixtureCert = (name: string) => new X509Certificate(readFileSync(path.join(root, "tests/install/fixtures/network-certs", `${name}.crt.txt`)));
const windowsRoot = fixtureCert("windows-root"), mozillaRoot = fixtureCert("mozilla-root"), crossSigned = fixtureCert("mozilla-cross");
const copiedSkiRoot = fixtureCert("copied-ski-root"), nonCaRoot = fixtureCert("non-ca-root"), noConstraintsRoot = fixtureCert("no-constraints-root");
const mozillaList = `${hash(mozillaRoot.raw)} ${"11".repeat(20)}\n`;
const issuerMozilla = fixtureCert("issuer-mozilla-root"), issuerWindows = fixtureCert("issuer-windows-root");
const issuerCross = fixtureCert("issuer-cross"), issuerNoKey = fixtureCert("issuer-cross-no-key");
const issuerLeaf = fixtureCert("issuer-leaf"), issuerIntermediate = fixtureCert("issuer-intermediate");
const copiedSkiLeaf = fixtureCert("copied-ski-leaf"), wrongKeyCross = fixtureCert("issuer-cross-wrong-key");
const encodedSelfSigned = fixtureCert("encoded-self-signed-root");
const encodedDistinctSki = fixtureCert("encoded-self-signed-distinct-ski");
const issuerMozillaList = `${hash(issuerMozilla.raw)} ${"33".repeat(20)}\n`;
// Shared by the Windows persistence tests and the portable PowerShell classifier tests.
const akiCases = [
  { name: "real cross-sign sent outside the built chain", list: issuerMozillaList,
    built: [issuerLeaf, issuerIntermediate, issuerWindows], sent: [issuerLeaf, issuerIntermediate, issuerCross], exported: null },
  { name: "full built chain through the Mozilla root", list: issuerMozillaList,
    built: [issuerLeaf, issuerIntermediate, issuerCross, issuerMozilla], sent: [], exported: null },
  // No Mozilla fingerprint or non-root SKI matches; only the built AKI call can pass.
  { name: "cross-sign as Windows anchor with only the Mozilla issuer key listed", list: `${"0".repeat(64)} ${"33".repeat(20)}\n`,
    built: [issuerLeaf, issuerIntermediate, issuerCross], sent: [], exported: null },
  { name: "different-subject Mozilla AKI in a valid built chain", list: mozillaList,
    built: [copiedSkiLeaf, copiedSkiRoot], sent: [], exported: copiedSkiRoot },
  { name: "different-subject Mozilla AKI in a sent certificate", list: mozillaList,
    built: [copiedSkiRoot], sent: [copiedSkiLeaf], exported: copiedSkiRoot },
  { name: "sent certificate copying the root subject with a different public key", list: issuerMozillaList,
    built: [issuerLeaf, issuerIntermediate, issuerWindows], sent: [wrongKeyCross], exported: issuerWindows },
  { name: "self-signed anchor with differently encoded names and Mozilla AKI equal to SKI", list: issuerMozillaList,
    built: [encodedSelfSigned], sent: [], exported: encodedSelfSigned },
  { name: "sent self-signed certificate with differently encoded names and Mozilla AKI equal to SKI", list: issuerMozillaList,
    built: [encodedSelfSigned], sent: [encodedSelfSigned], exported: encodedSelfSigned },
  // SKI differs from the Mozilla AKI, so only the decoded-name self-issued rule rejects it.
  { name: "self-signed anchor with differently encoded names and a Mozilla AKI different from its SKI", list: issuerMozillaList,
    built: [encodedDistinctSki], sent: [], exported: encodedDistinctSki },
];
async function directory() { const dir = await fs.mkdtemp(path.join(os.tmpdir(), "board-network-")); temporary.push(dir); return dir; }
afterEach(async () => { await Promise.all(temporary.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true }))); });
async function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  try { return { ...await exec(file, args, { cwd, env, timeout: 120000 }), code: 0 }; }
  catch (error) { const r = error as { code: number; stdout: string; stderr: string }; if (typeof r.code !== "number") throw error; return r; }
}
function result(r: { code: number; stdout: string; stderr: string }, step: string, status: string, code: string, exit: number, hosts?: string) {
  expect(r.stderr).toBe(""); expect(r.code, r.stdout).toBe(exit);
  expect(r.stdout.trim().split(/\r?\n/).at(-1)).toBe(`@@board step=${step} status=${status} code=${code}${hosts === undefined ? "" : ` hosts=${hosts}`}`);
  expect(r.stdout.match(/@@board /g)).toHaveLength(1);
}
function chain(host: string, elements: number | X509Certificate[] = 0, trusted = true, reachable = true, invalid = false, sent: X509Certificate[] = []) {
  const certs = typeof elements === "number" ? [certificates[elements]] : elements;
  return { Host: host, ChainDer: certs.map(cert => cert.raw.toString("base64")), SentDer: sent.map(cert => cert.raw.toString("base64")), WindowsTrusted: trusted, Reachable: reachable, InvalidCertificate: invalid };
}
async function windowsFixture(clean: boolean | string = false, shell = powershells[0]) {
  const dir = await directory(), local = path.join(dir, "local folder's"), state = path.join(local, "CampaignBoard"), commit = "a".repeat(40);
  const release = path.join(state, "releases", commit);
  await fs.mkdir(release, { recursive: true }); await fs.cp(path.join(root, "install"), path.join(release, "install"), { recursive: true });
  await fs.writeFile(path.join(release, "install/endpoints.txt"), "# endpoints\na both\nb windows\nignored mac\n");
  await fs.writeFile(path.join(release, "install/mozilla-roots.txt"), typeof clean === "string" ? clean : clean ? `${hash(certificates[0].raw)} -\n` : `${"0".repeat(64)} -\n`);
  const names = ["install/endpoints.txt", "install/mozilla-roots.txt", "install/wsl/root-provision.sh", "install/wsl/net-probe.sh"];
  const manifest = `# commit ${commit}\n` + (await Promise.all(names.map(async name => `${hash(await fs.readFile(path.join(release, name)))}  ${name}\n`))).join("");
  await fs.writeFile(path.join(release, "MANIFEST.sha256"), manifest);
  await fs.writeFile(path.join(state, "current.json"), JSON.stringify({ commit, zipSha256: "b".repeat(64), manifestSha256: hash(manifest) }));
  await fs.writeFile(path.join(state, "linux-user.json"), JSON.stringify({ name: "board" }));
  const observation = path.join(dir, "observation.json"), record = path.join(dir, "calls.jsonl");
  await fs.writeFile(observation, JSON.stringify([chain("a"), chain("b")]));
  await fs.writeFile(path.join(dir, "fake.cjs"), `const fs=require('node:fs'), crypto=require('node:crypto'), args=process.argv.slice(2), chunks=[];
process.stdin.on('data', x=>chunks.push(x)); process.stdin.on('end',()=>{
 const bytes=Buffer.concat(chunks); fs.appendFileSync(process.env.RECORD,JSON.stringify({args,bytes:bytes.toString('base64')})+'\\n');
 const command=args[args.indexOf('--exec')+1];
 const isStage = args.some(a => a.includes('.campaign-board-stage-'));
 if (isStage && command === process.env.STAGE_HANG) { setInterval(() => {}, 1000); return; }
 const stageFile = target => 'stage-' + require('node:path').basename(target);
 if (command === '/usr/bin/install') {
   if (isStage) { if (process.env.COPY_FAIL) process.exit(1); fs.writeFileSync(stageFile(args.at(-1)), Buffer.alloc(0)); }
   else if (args.at(-1).startsWith('/root/')) fs.writeFileSync('root-bytes', bytes);
   return;
 }
 if (command === '/usr/bin/dd') {
   if (process.env.DD_FAIL) process.exit(1);
   const target = args.find(a => a.startsWith('of=')).slice(3);
   if (!fs.existsSync(stageFile(target))) process.exit(1);
   fs.writeFileSync(stageFile(target), bytes); return;
 }
 if (command === '/usr/bin/sha256sum') {
   if (isStage && process.env.HASH_FAIL) process.exit(1);
   const digest = (isStage ? process.env.STAGE_BAD_HASH : process.env.BAD_HASH) || require('node:crypto').createHash('sha256').update(fs.readFileSync(isStage ? stageFile(args.at(-1)) : 'root-bytes')).digest('hex');
   console.log(digest + '  ' + args.at(-1)); return;
 }
 if(command==='/usr/bin/getent'){console.log('board:x:1001:1001::/home/board:/bin/bash');return;}
 if(command==='/usr/bin/mktemp'){console.log('/home/board/.campaign-board-stage-Abcd1234');return;}
 if(command==='/usr/bin/rm')return;
 if(command==='/usr/bin/env'){const action=args.at(-1);
 if(action==='ca' && process.env.CA_TIMEOUT){setTimeout(()=>{},60000);return;}
 if(action==='ca' && process.env.CA_BUSY){console.log('@@board step=root-ca status=fail code=ROOT_BUSY');process.exit(20);}
 console.log('@@board step=root-'+(action==='board'?'owner':action)+' status=ok code='+(action==='ca'?'CA_IMPORTED':'USER_OURS'));return;}
 console.log(process.env.PROBE_LINE || '@@board step=net-probe status=ok code=NET_OK hosts=');process.exit(Number(process.env.PROBE_EXIT||0));
});`);
  const env = { ...process.env, CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_LOCALAPPDATA: local, CAMPAIGN_BOARD_NETWORK_OBSERVATION: observation,
    CAMPAIGN_BOARD_WSL_EXE: process.execPath, CAMPAIGN_BOARD_WSL_PREFIX: "fake.cjs", RECORD: record };
  const invoke = (step: string, extra = {}) => run(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(release, "install/windows", step === "network" ? "board.ps1" : "phase-test.ps1"), step], dir, { ...env, ...extra });
  const observe = (values: ReturnType<typeof chain>[]) => fs.writeFile(observation, JSON.stringify(values));
  const calls = async (): Promise<{ args: string[]; bytes: string }[]> => (await fs.readFile(record, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  return { dir, state, release, observation, record, env, invoke, observe, calls };
}
// On macOS/Ubuntu pwsh, the old chmod fallback rejected the fixture path's space
// and apostrophe (NATIVE_ARGUMENT_INVALID -> ENTRY_STATE), and Get-Item without
// -Force missed dot-temp files. Private-file protection now rejects Unix by design.
for (const shell of powershells.length ? powershells : ["unavailable"])
  describe.skipIf(!powershells.length || process.platform !== "win32")(`Windows network (${shell})`, { timeout: 120000 }, () => {
  it("compiles the native TLS helper on the selected PowerShell", async () => {
    const dir = await directory();
    const r = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", ". (Join-Path (Split-Path $env:NETWORK_LIBRARY) 'native.ps1'); . $env:NETWORK_LIBRARY; Initialize-NetworkProbe; [CampaignBoardNetworkProbe]::Fingerprint([byte[]](1,2,3))"], dir,
      { ...process.env, NETWORK_LIBRARY: path.join(root, "install/windows/lib/network.ps1") });
    expect(r.stderr).toBe(""); expect(r.code).toBe(0); expect(r.stdout.trim()).toBe(hash(Buffer.from([1, 2, 3])));
  });
  it.each([false, true])("protects a new file and an existing user-owned file (existing: %s)", async existing => {
    const dir = await directory(), target = path.join(dir, "private file's.bin");
    const script = `
$ErrorActionPreference = 'Stop'
. $env:NETWORK_LIBRARY
$target = $env:TARGET
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
Write-NetworkPrivateBytes $target ([byte[]]@(1))
if ($env:EXISTING -eq '1') {
    # Deliberately loosen the DACL, then exercise the real Replace path.
    $acl = Get-Acl -LiteralPath $target
    $everyone = New-Object Security.Principal.SecurityIdentifier 'S-1-1-0'
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule $everyone, 'Read', 'Allow'))
    if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::SetAccessControl((Get-Item -LiteralPath $target), $acl) }
    else { (Get-Item -LiteralPath $target).SetAccessControl($acl) }
    Write-NetworkPrivateBytes $target ([byte[]]@(2, 3))
    Set-NetworkPrivateFile $target
}
$acl = Get-Acl -LiteralPath $target
$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
if (!$acl.GetOwner([Security.Principal.SecurityIdentifier]).Equals($sid)) { throw 'OWNER' }
if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IsInherited -or
    !$rules[0].IdentityReference.Equals($sid) -or $rules[0].AccessControlType -ne 'Allow' -or
    $rules[0].FileSystemRights -ne 'FullControl') { throw 'DACL' }
`;
    const r = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", script], dir,
      { ...process.env, TARGET: target, EXISTING: existing ? "1" : "0", NETWORK_LIBRARY: path.join(root, "install/windows/lib/network.ps1") });
    expect(r.stderr).toBe(""); expect(r.code, r.stdout).toBe(0);
    expect(await fs.readFile(target)).toEqual(Buffer.from(existing ? [2, 3] : [1]));
    expect((await fs.readdir(dir)).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });
  it("refuses an existing file owned by another SID without changing its ACL or bytes", async context => {
    const dir = await directory(), target = path.join(dir, "foreign.bin");
    const script = `
$ErrorActionPreference = 'Stop'
. $env:NETWORK_LIBRARY
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal $identity
# Creating a real foreign-owner fixture needs elevation; A2 covers the standard owner.
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 77 }
[IO.File]::WriteAllBytes($env:TARGET, [byte[]]@(7))
$acl = New-Object Security.AccessControl.FileSecurity
$acl.SetOwner((New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-544'))
if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::SetAccessControl((Get-Item -LiteralPath $env:TARGET), $acl) }
else { (Get-Item -LiteralPath $env:TARGET).SetAccessControl($acl) }
$before = (Get-Acl -LiteralPath $env:TARGET).Sddl
foreach ($replace in @($false, $true)) {
    $refused = $false
    try {
        if ($replace) { Write-NetworkPrivateBytes $env:TARGET ([byte[]]@(9)) }
        else { Set-NetworkPrivateFile $env:TARGET }
    } catch { if ($_.Exception.Message -cne 'ENTRY_STATE') { throw }; $refused = $true }
    if (!$refused -or (Get-Acl -LiteralPath $env:TARGET).Sddl -cne $before) { throw 'NOT_REFUSED' }
}
exit 0
`;
    const r = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", script], dir,
      { ...process.env, TARGET: target, NETWORK_LIBRARY: path.join(root, "install/windows/lib/network.ps1") });
    if (r.code === 77) { context.skip(); return; }
    expect(r.stderr).toBe(""); expect(r.code, r.stdout).toBe(0);
    expect(await fs.readFile(target)).toEqual(Buffer.from([7]));
    expect(await fs.readdir(dir)).toEqual(["foreign.bin"]);
  });
  it("refuses file reparse points even for new-file protection without changing the target", async context => {
    const dir = await directory();
    const script = `
$ErrorActionPreference = 'Stop'
. $env:NETWORK_LIBRARY
$target = Join-Path $env:FIXTURE 'target'
$link = Join-Path $env:FIXTURE 'link'
[IO.File]::WriteAllBytes($target, [byte[]]@(7))
try { $null = New-Item -ItemType SymbolicLink -Path $link -Target $target }
catch {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal $identity
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 77 }
    throw
}
try {
    if (!((Get-Item -LiteralPath $link -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'FIXTURE' }
    $before = (Get-Acl -LiteralPath $target).Sddl
    foreach ($fresh in @($false, $true)) {
        $refused = $false
        try { Set-NetworkPrivateFile $link -NewFile:$fresh }
        catch { if ($_.Exception.Message -cne 'ENTRY_STATE') { throw }; $refused = $true }
        if (!$refused -or (Get-Acl -LiteralPath $target).Sddl -cne $before) { throw 'NOT_REFUSED' }
    }
    $refused = $false
    try { Write-NetworkPrivateBytes $link ([byte[]]@(9)) }
    catch { if ($_.Exception.Message -cne 'ENTRY_STATE') { throw }; $refused = $true }
    if (!$refused -or (Get-Acl -LiteralPath $target).Sddl -cne $before) { throw 'NOT_REFUSED' }
} finally { [IO.File]::Delete($link) }
exit 0
`;
    const r = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", script], dir,
      { ...process.env, FIXTURE: dir, NETWORK_LIBRARY: path.join(root, "install/windows/lib/network.ps1") });
    if (r.code === 77) { context.skip(); return; }
    expect(r.stderr).toBe(""); expect(r.code, r.stdout).toBe(0);
    expect(await fs.readFile(path.join(dir, "target"))).toEqual(Buffer.from([7]));
    expect(await fs.readdir(dir)).toEqual(["target"]);
  });
  it("records a clean Mozilla chain atomically and skips CA without WSL", async () => {
    const f = await windowsFixture(true, shell); result(await f.invoke("network"), "network", "ok", "NET_CLEAN", 0);
    const record = JSON.parse(await fs.readFile(path.join(f.state, "network.json"), "utf8"));
    expect(record).toMatchObject({ version: 1, inspectionRootFingerprint: null }); expect(Date.parse(record.observedAt)).not.toBeNaN(); expect(record.hosts).toHaveLength(2);
    expect(record.hosts[0]).toMatchObject({ Host: "a", Reachable: true, Fingerprint: hash(certificates[0].raw), Mozilla: true, WindowsTrusted: true });
    expect(record.hosts[0].KeyId).toMatch(/^[0-9a-f]+$/);
    result(await f.invoke("ca"), "ca", "skip", "NET_CLEAN", 0); await expect(fs.stat(f.record)).rejects.toThrow();
    expect((await fs.readdir(f.state)).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });
  it("exports trusted inspection PEM byte-exact and replaces the record", async () => {
    const f = await windowsFixture(false, shell);
    for (let i = 0; i < 2; i++) result(await f.invoke("network"), "network", "ok", "NET_INSPECTED", 0);
    expect(await fs.readFile(path.join(f.state, "filter.pem"), "utf8")).toBe(pem);
    expect(JSON.parse(await fs.readFile(path.join(f.state, "network.json"), "utf8"))).toMatchObject({ inspectionRootFingerprint: hash(certificates[0].raw) });
    if (process.platform !== "win32") expect((await fs.stat(path.join(f.state, "filter.pem"))).mode & 0o777).toBe(0o600);
    else {
      const acl = await run(shell, ["-NoProfile", "-Command", "$a=Get-Acl -LiteralPath $env:PEM; if (!$a.AreAccessRulesProtected -or @($a.Access | Where-Object IsInherited).Count) {exit 1}"], f.dir, { ...f.env, PEM: path.join(f.state, "filter.pem") });
      expect(acl.code).toBe(0);
    }
    expect((await fs.readdir(f.state)).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });
  it.each(["fingerprint", "cross-signed key"])("recognizes a Mozilla %s anywhere before a Windows-only root", async match => {
    const f = await windowsFixture(match === "fingerprint" ? `${hash(crossSigned.raw)} -\n` : mozillaList, shell);
    await f.observe([chain("a", [crossSigned, windowsRoot]), chain("b", [crossSigned, copiedSkiRoot])]);
    result(await f.invoke("network"), "network", "ok", "NET_CLEAN", 0);
    const record = JSON.parse(await fs.readFile(path.join(f.state, "network.json"), "utf8"));
    expect(record.inspectionRootFingerprint).toBeNull();
    expect(record.hosts.every((host: { Mozilla: boolean }) => host.Mozilla)).toBe(true);
    await expect(fs.stat(path.join(f.state, "filter.pem"))).rejects.toThrow();
    result(await f.invoke("ca"), "ca", "skip", "NET_CLEAN", 0);
    await expect(fs.stat(f.record)).rejects.toThrow();
  });
  it.each([true, false])("does not trust a self-issued root with copied Mozilla SKI and matching AKI (Windows trusted: %s)", async trusted => {
    const f = await windowsFixture(mozillaList, shell);
    await f.observe([chain("a", [copiedSkiRoot], trusted), chain("b", [copiedSkiRoot], trusted)]);
    result(await f.invoke("network"), "network", trusted ? "ok" : "fail", trusted ? "NET_INSPECTED" : "NET_UNTRUSTED", trusted ? 0 : 20);
    if (trusted) {
      expect(await fs.readFile(path.join(f.state, "filter.pem"), "utf8")).toBe(copiedSkiRoot.toString());
      const record = JSON.parse(await fs.readFile(path.join(f.state, "network.json"), "utf8"));
      expect(record.inspectionRootFingerprint).toBe(hash(copiedSkiRoot.raw));
      expect(record.hosts[0]).toMatchObject({ Mozilla: false, KeyId: "11".repeat(20) });
    } else {
      await expect(fs.stat(path.join(f.state, "filter.pem"))).rejects.toThrow();
      await expect(fs.stat(path.join(f.state, "network.json"))).rejects.toThrow();
    }
  });
  it.each(akiCases)("classifies $name and persists the expected PEM", async ({ list, built, sent, exported }) => {
    const f = await windowsFixture(list, shell);
    await f.observe([chain("a", built, true, true, false, sent), chain("b", built, true, true, false, sent)]);
    result(await f.invoke("network"), "network", "ok", exported ? "NET_INSPECTED" : "NET_CLEAN", 0);
    const record = JSON.parse(await fs.readFile(path.join(f.state, "network.json"), "utf8"));
    expect(record.inspectionRootFingerprint).toBe(exported ? hash(exported.raw) : null);
    expect(record.hosts.every((host: { Mozilla: boolean }) => host.Mozilla === !exported)).toBe(true);
    if (exported) expect(await fs.readFile(path.join(f.state, "filter.pem"), "utf8")).toBe(exported.toString());
    else {
      await expect(fs.stat(path.join(f.state, "filter.pem"))).rejects.toThrow();
      result(await f.invoke("ca"), "ca", "skip", "NET_CLEAN", 0);
      await expect(fs.stat(f.record)).rejects.toThrow();
    }
  });
  it("protects private files even when the OS environment variable is spoofed", async () => {
    const dir = await directory(), target = path.join(dir, "private file's.tmp");
    await fs.writeFile(target, "");
    const script = `
$ErrorActionPreference = 'Stop'
. $env:NETWORK_LIBRARY
Set-NetworkPrivateFile $env:TARGET -NewFile
[IO.File]::WriteAllText($env:TARGET, 'unchanged')
Set-NetworkPrivateFile $env:TARGET
$acl = Get-Acl -LiteralPath $env:TARGET
if (!$acl.AreAccessRulesProtected -or @($acl.Access | Where-Object IsInherited).Count) { exit 1 }
`;
    const r = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", script], dir,
      { ...process.env, OS: "Unix", TARGET: target, NETWORK_LIBRARY: path.join(root, "install/windows/lib/network.ps1") });
    expect(r.stderr).toBe(""); expect(r.code, r.stdout).toBe(0);
    expect(await fs.readFile(target, "utf8")).toBe("unchanged");
  });
  it.each([true, false])("exports only a trusted filter CA when no Mozilla identifier matches (trusted: %s)", async trusted => {
    const f = await windowsFixture(issuerMozillaList, shell);
    await f.observe([chain("a", [issuerWindows], trusted, true, false, [issuerNoKey]), chain("b", [issuerWindows], trusted)]);
    result(await f.invoke("network"), "network", trusted ? "ok" : "fail", trusted ? "NET_INSPECTED" : "NET_UNTRUSTED", trusted ? 0 : 20);
    if (trusted) expect(await fs.readFile(path.join(f.state, "filter.pem"), "utf8")).toBe(issuerWindows.toString());
    else await expect(fs.stat(path.join(f.state, "filter.pem"))).rejects.toThrow();
  });
  it("parses OpenSSL AKI DER and ignores AKI without keyIdentifier or malformed DER", async () => {
    const dir = await directory();
    const script = `
$ErrorActionPreference = 'Stop'
. (Join-Path (Split-Path $env:NETWORK_LIBRARY) 'native.ps1')
. $env:NETWORK_LIBRARY
Initialize-NetworkProbe
foreach ($name in @('issuer-cross', 'issuer-cross-no-key', 'copied-ski-root')) {
    $cert = New-Object Security.Cryptography.X509Certificates.X509Certificate2 (Join-Path $env:CERTS ($name + '.crt.txt'))
    try {
        $aki = @($cert.Extensions | Where-Object { $_.Oid.Value -ceq '2.5.29.35' })[0]
        $key = [CampaignBoardNetworkProbe]::AuthorityKeyIdentifier($aki.RawData)
        if ($name -ceq 'issuer-cross') {
            if ($key -cne ('33' * 20)) { throw 'wrong issuer key' }
        } elseif ($name -ceq 'copied-ski-root') {
            if ($key -cne ('11' * 20)) { throw 'wrong copied issuer key' }
            if ([Convert]::ToBase64String($cert.SubjectName.RawData) -cne [Convert]::ToBase64String($cert.IssuerName.RawData)) { throw 'not self-issued' }
        } elseif ($null -ne $key) { throw 'issuer/serial is not a keyIdentifier' }
    } finally { $cert.Dispose() }
}
foreach ($hex in @('', '30168014', '3003800201', '300380010100', '30808001010000', '3006800101800102', '3005800101a100', '308201', '300380ff01')) {
    [byte[]]$der = @(for ($i = 0; $i -lt $hex.Length; $i += 2) { [Convert]::ToByte($hex.Substring($i, 2), 16) })
    if ($null -ne [CampaignBoardNetworkProbe]::AuthorityKeyIdentifier($der)) { throw ('accepted malformed DER: ' + $hex) }
}
`;
    const r = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", script], dir,
      { ...process.env, NETWORK_LIBRARY: path.join(root, "install/windows/lib/network.ps1"), CERTS: path.join(root, "tests/install/fixtures/network-certs") });
    expect(r.stderr).toBe(""); expect(r.code).toBe(0);
  });
  it("does not accept a key-id-only match on the last cross-signed element", async () => {
    const f = await windowsFixture(mozillaList, shell);
    await f.observe([chain("a", [crossSigned]), chain("b", [crossSigned])]);
    result(await f.invoke("network"), "network", "ok", "NET_INSPECTED", 0);
    expect(await fs.readFile(path.join(f.state, "filter.pem"), "utf8")).toBe(crossSigned.toString());
  });
  it("keeps copied-SKI inspection roots in multiple-root detection", async () => {
    const f = await windowsFixture(mozillaList, shell);
    await f.observe([chain("a", [copiedSkiRoot]), chain("b", [windowsRoot])]);
    result(await f.invoke("network"), "network", "fail", "NET_MULTIPLE_ROOTS", 20);
    await expect(fs.stat(path.join(f.state, "filter.pem"))).rejects.toThrow();
  });
  it.each(["invalid TLS", "CA false", "missing constraints"])("refuses a Windows-trusted root with %s before saving", async kind => {
    const f = await windowsFixture(false, shell);
    const cert = kind === "CA false" ? nonCaRoot : kind === "missing constraints" ? noConstraintsRoot : windowsRoot;
    await f.observe([chain("a", [cert], true, true, kind === "invalid TLS"), chain("b")]);
    result(await f.invoke("network"), "network", "fail", "NET_UNTRUSTED", 20);
    await expect(fs.stat(path.join(f.state, "filter.pem"))).rejects.toThrow();
    await expect(fs.stat(path.join(f.state, "network.json"))).rejects.toThrow();
    await expect(fs.stat(f.record)).rejects.toThrow();
  });
  it.each([false, true])("protects record permissions before data and on replacement (clean: %s)", async clean => {
    const f = await windowsFixture(clean, shell);
    const script = `
$ErrorActionPreference = 'Stop'
foreach ($name in @('native', 'entry', 'phases', 'network')) { . (Join-Path $env:LIB ($name + '.ps1')) }
$originalPrivate = (Get-Command Set-NetworkPrivateFile).ScriptBlock
$script:protectedPaths = @()
function Set-NetworkPrivateFile {
    param([string]$Path, [switch]$NewFile)
    if ($Path.EndsWith('.tmp') -and (Get-Item -LiteralPath $Path -Force).Length -ne 0) { throw 'data before privacy' }
    $script:protectedPaths += $Path
    & $originalPrivate $Path -NewFile:$NewFile
}
for ($round = 0; $round -lt 2; $round++) {
    $script:protectedPaths = @()
    $observation = @(Get-NetworkObservation)
    Save-NetworkRecord $observation
    $paths = @((Join-Path (Get-EntryRoot) 'network.json'))
    if (!$env:CLEAN) { $paths += Join-Path (Get-EntryRoot) 'filter.pem' }
    if (@($script:protectedPaths | Where-Object { $_.EndsWith('.tmp') }).Count -ne $paths.Count) { throw 'unprotected temp' }
    foreach ($path in $paths) {
        if ($round -eq 1 -and $path -cnotin $script:protectedPaths) { throw 'unprotected replacement' }
        if ($env:OS -ceq 'Windows_NT') {
            $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
            $acl = Get-Acl -LiteralPath $path
            $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
            if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IsInherited -or $rules[0].IdentityReference -ne $sid -or $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') { throw 'not private' }
            if ($round -eq 0) {
                $everyone = New-Object Security.Principal.SecurityIdentifier 'S-1-1-0'
                $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule $everyone, 'FullControl', 'Allow'))
                Set-Acl -LiteralPath $path -AclObject $acl
            }
        } else {
            $mode = if ([Environment]::OSVersion.Platform -eq 'Unix' -and (Test-Path '/proc')) { & /usr/bin/stat -c '%a' $path } else { & /usr/bin/stat -f '%Lp' $path }
            if ($mode -cne '600') { throw 'not private' }
            if ($round -eq 0) { & /bin/chmod 0666 $path }
        }
    }
}
`;
    const r = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", script], f.dir, { ...f.env, LIB: path.join(f.release, "install/windows/lib"), CLEAN: clean ? "1" : "" });
    expect(r.stderr).toBe(""); expect(r.code).toBe(0);
    expect((await fs.readdir(f.state)).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });
  it.each(["untrusted", "multiple", "blocked"])("refuses %s observations without saving a root", async kind => {
    const f = await windowsFixture(false, shell); await f.observe(kind === "untrusted" ? [chain("a", 0, false), chain("b")] : kind === "multiple" ? [chain("a"), chain("b", 1)] : [chain("a", 0, true, false), chain("b", 0, true, false)]);
    const output = await f.invoke("network");
    if (kind === "blocked") { expect(output.stdout).toContain("a,b"); expect(output.stdout).not.toContain("{hosts}"); }
    result(output, "network", kind === "blocked" ? "need-user" : "fail", { untrusted: "NET_UNTRUSTED", multiple: "NET_MULTIPLE_ROOTS", blocked: "NET_BLOCKED" }[kind]!, kind === "blocked" ? 10 : 20, kind === "blocked" ? "a,b" : undefined);
    await expect(fs.stat(path.join(f.state, "filter.pem"))).rejects.toThrow(); await expect(fs.stat(f.record)).rejects.toThrow();
  });
  it.each(["all", "one"])("detects changed roots (%s) before any root call", async which => {
    const f = await windowsFixture(false, shell); await f.invoke("network"); await f.observe([chain("a", 1), chain("b", which === "all" ? 1 : 0)]);
    result(await f.invoke("ca"), "ca", "fail", which === "all" ? "NET_ROOT_CHANGED" : "NET_MULTIPLE_ROOTS", 20); await expect(fs.stat(f.record)).rejects.toThrow();
  });
  it("refuses altered saved PEM before any root call", async () => {
    const f = await windowsFixture(false, shell); await f.invoke("network");
    await fs.writeFile(path.join(f.state, "filter.pem"), certificates[1].toString());
    result(await f.invoke("ca"), "ca", "fail", "NET_ROOT_CHANGED", 20); await expect(fs.stat(f.record)).rejects.toThrow();
  });
  it.each(["inspection", "blocked", "invalid", "untrusted", "non-CA", "missing constraints"])("re-observes a clean record and detects %s before WSL", async kind => {
    const f = await windowsFixture(true, shell);
    result(await f.invoke("network"), "network", "ok", "NET_CLEAN", 0);
    const cert = kind === "non-CA" ? nonCaRoot : kind === "missing constraints" ? noConstraintsRoot : windowsRoot;
    await f.observe([chain("a", [cert], kind !== "untrusted", kind !== "blocked", kind === "invalid"), chain("b")]);
    result(await f.invoke("ca"), "ca", kind === "blocked" ? "need-user" : "fail", kind === "inspection" ? "NET_ROOT_CHANGED" : kind === "blocked" ? "NET_BLOCKED" : "NET_UNTRUSTED", kind === "blocked" ? 10 : 20, kind === "blocked" ? "a" : undefined);
    await expect(fs.stat(f.record)).rejects.toThrow();
    await expect(fs.stat(path.join(f.state, "filter.pem"))).rejects.toThrow();
  });
  it.each(["busy", "timeout"])("maps root CA %s to ROOT_WAIT", async kind => {
    const f = await windowsFixture(false, shell);
    result(await f.invoke("network"), "network", "ok", "NET_INSPECTED", 0);
    result(await f.invoke("ca", kind === "busy" ? { CA_BUSY: "1" } : { CA_TIMEOUT: "1", CAMPAIGN_BOARD_PHASE_TIMEOUT_MS: "15000" }), "ca", "fail", "ROOT_WAIT", 20);
    expect((await f.calls()).some(call => call.args.at(-1) === "ca")).toBe(true);
  });
  it("sends exact PEM on stdin at the root boundary, then stages a user probe", async () => {
    const f = await windowsFixture(false, shell); await f.invoke("network"); result(await f.invoke("ca"), "ca", "ok", "CA_IMPORTED", 0);
    result(await f.invoke("net-probe"), "net-probe", "ok", "NET_OK", 0);
    const calls = await f.calls(), ca = calls.find(c => c.args.at(-1) === "ca")!;
    expect(ca.args).toEqual(["-d", "Ubuntu-24.04", "-u", "root", "--exec", "/usr/bin/env", "-i", "/usr/bin/bash", "-p", "/root/campaign-board-provision.sh", "ca"]);
    expect(Buffer.from(ca.bytes, "base64")).toEqual(Buffer.from(pem));
    const stage = calls.filter(c => ["/usr/bin/install", "/usr/bin/dd", "/usr/bin/sha256sum"].some(command => c.args.includes(command)) && c.args.some(a => a.includes(".campaign-board-stage-")));
    expect(stage).toHaveLength(6);
    const userArgs = ["-d", "Ubuntu-24.04", "-u", "board", "--cd", "/home/board", "--exec"];
    for (const [i, name] of ["net-probe.sh", "endpoints.txt"].entries()) {
      const target = `/home/board/.campaign-board-stage-Abcd1234/${name}`;
      const [create, fill, verify] = stage.slice(i * 3, i * 3 + 3);
      expect(create.args).toEqual([...userArgs, "/usr/bin/install", "-m", "0600", "/dev/null", target]);
      expect(fill.args).toEqual([...userArgs, "/usr/bin/dd", `of=${target}`, "conv=notrunc,nocreat", "status=none"]);
      expect(verify.args).toEqual([...userArgs, "/usr/bin/sha256sum", target]);
      expect(create.bytes).toBe(""); expect(verify.bytes).toBe("");
      expect(Buffer.from(fill.bytes, "base64")).toEqual(await fs.readFile(path.join(f.release, name === "net-probe.sh" ? "install/wsl/net-probe.sh" : "install/endpoints.txt")));
    }
    for (const call of stage) for (const token of call.args) expect(token).toMatch(/^[A-Za-z0-9._:/=@+,-]+$/);
    expect(calls.find(c => c.args.at(-1)?.endsWith("net-probe.sh") && c.args.includes("--norc"))?.args.slice(-3)).toEqual(["/usr/bin/bash", "--norc", "/home/board/.campaign-board-stage-Abcd1234/net-probe.sh"]);
  });
  it.each([
    { COPY_FAIL: "1" }, { DD_FAIL: "1" }, { HASH_FAIL: "1" }, { STAGE_BAD_HASH: "0".repeat(64) },
    ...["/usr/bin/install", "/usr/bin/dd", "/usr/bin/sha256sum"].map(command => ({ STAGE_HANG: command, CAMPAIGN_BOARD_PHASE_TIMEOUT_MS: "1000" })),
  ])("rejects user staging failures before running the probe: %j", async extra => {
    const f = await windowsFixture(false, shell);
    result(await f.invoke("net-probe", extra), "net-probe", "fail", "CLONE_STAGE_FAILED", 20);
    const calls = await f.calls();
    expect(calls.some(call => call.args.includes("--norc") && call.args.some(arg => arg.endsWith("/net-probe.sh")))).toBe(false);
    expect(calls.at(-1)?.args).toContain("/usr/bin/rm");
  });
  it("propagates blocked hosts from Linux and rejects malformed probe output", async () => {
    const f = await windowsFixture(false, shell); await f.invoke("network");
    result(await f.invoke("net-probe", { PROBE_LINE: "@@board step=net-probe status=need-user code=NET_BLOCKED hosts=a,b", PROBE_EXIT: "10" }), "net-probe", "need-user", "NET_BLOCKED", 10, "a,b");
    result(await f.invoke("net-probe", { PROBE_LINE: "@@board step=net-probe status=ok code=NET_BLOCKED hosts=a" }), "net-probe", "fail", "PROTOCOL_ERROR", 20);
  });
});

for (const shell of powershells.length ? powershells : ["unavailable"])
  it.skipIf(!powershells.length || process.platform === "win32")(`refuses private-file protection on Unix despite a spoofed OS (${shell})`, async () => {
    const dir = await directory(), target = path.join(dir, "private file's.tmp");
    await fs.writeFile(target, "unchanged");
    const script = `
$ErrorActionPreference = 'Stop'
. $env:NETWORK_LIBRARY
try { Set-NetworkPrivateFile $env:TARGET; exit 1 }
catch { if ($_.Exception.Message -cne 'ENTRY_STATE') { throw } }
# A caught error leaves $? false, and -Command exits 1 unless the script exits explicitly.
exit 0
`;
    const r = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", script], dir,
      { ...process.env, OS: "Windows_NT", TARGET: target, NETWORK_LIBRARY: path.join(root, "install/windows/lib/network.ps1") });
    expect(r.stderr).toBe(""); expect(r.code, r.stdout).toBe(0);
    expect(await fs.readFile(target, "utf8")).toBe("unchanged");
  });

// Exercise the real classifier on any PowerShell host without changing certificate
// stores or bypassing the Windows-only private-file protection in production.
for (const shell of powershells.length ? powershells : ["unavailable"])
  describe.skipIf(!powershells.length)(`Network AKI classification (${shell})`, () => {
    it.each([
      ['$null', ''],
      ['@{ RawData = [byte[]]@() }', ''],
      ['@{ RawData = [byte[]]@(5, 0) }', 'BQA='],
    ])("normalizes mock encoded parameters %s", async (parameters, expected) => {
      const dir = await directory();
      const script = `. '${root}/install/windows/lib/network.ps1'
ConvertTo-NetworkParameters ([pscustomobject]@{ EncodedParameters = ${parameters} }) | ConvertTo-Json -Compress`;
      const r = await run(shell, ['-NoProfile', '-NonInteractive', '-Command', script], dir, process.env);
      expect(r.code, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout)).toBe(expected);
    });
    it.each(akiCases)("classifies $name", async ({ list, built, sent, exported }) => {
      const f = await windowsFixture(list, shell);
      await f.observe([chain("a", built, true, true, false, sent), chain("b", built, true, true, false, sent)]);
      const script = `
$ErrorActionPreference = 'Stop'
foreach ($name in @('native', 'entry', 'phases', 'network')) { . (Join-Path $env:LIB ($name + '.ps1')) }
$observation = @(Get-NetworkObservation)
@{ Decision = (Get-NetworkDecision $observation); Hosts = $observation } | ConvertTo-Json -Depth 20 -Compress
`;
      const r = await run(shell, ["-NoProfile", "-NonInteractive", "-Command", script], f.dir,
        { ...f.env, LIB: path.join(f.release, "install/windows/lib") });
      expect(r.stderr).toBe(""); expect(r.code, r.stdout).toBe(0);
      const output = JSON.parse(r.stdout);
      expect(output.Decision).toMatchObject({ Status: "ok", Code: exported ? "NET_INSPECTED" : "NET_CLEAN", ExitCode: 0 });
      expect(output.Hosts).toHaveLength(2);
      for (const host of output.Hosts) {
        expect(host.Mozilla).toBe(!exported);
        if (exported) expect(Buffer.from(host.Pem).toString("ascii")).toBe(exported.toString());
        else expect(host.Pem).toBeNull();
      }
    }, 120000);
  });

async function bashFixture() {
  const dir = await directory(), stage = path.join(dir, "stage"), home = path.join(dir, "account"); await fs.mkdir(stage, { mode: 0o700 }); await fs.mkdir(home);
  await fs.copyFile(path.join(root, "install/wsl/net-probe.sh"), path.join(stage, "net-probe.sh"));
  await fs.writeFile(path.join(stage, "endpoints.txt"), "# comment\n\na both\nb windows\nignored mac\nc both\n");
  const curl = path.join(dir, "curl"), getent = path.join(dir, "getent"), id = path.join(dir, "id"), record = path.join(dir, "curl.calls");
  await fs.writeFile(curl, '#!/bin/bash\nprintf "%s\\n" "$*|$SSL_CERT_FILE|$CURL_CA_BUNDLE|$REQUESTS_CA_BUNDLE|$NODE_EXTRA_CA_CERTS" >> "$RECORD"\ncase ",$BLOCKED," in *",${!#},"*) exit 60;; esac\n', { mode: 0o700 });
  await fs.writeFile(getent, `#!/bin/bash\nprintf 'board:x:1001:1001::%s:/bin/bash\\n' '${home}'\n`, { mode: 0o700 });
  await fs.writeFile(id, '#!/bin/bash\nprintf "%s\\n" "${TEST_UID:-1001}"\n', { mode: 0o700 });
  const env = { ...process.env, CAMPAIGN_BOARD_TEST: "1", CAMPAIGN_BOARD_NET_CURL: curl, CAMPAIGN_BOARD_NET_GETENT: getent, CAMPAIGN_BOARD_NET_ID: id, RECORD: record, BLOCKED: "", HOME: path.join(dir, "HOME-trap") };
  return { dir, record, env, invoke: (extra = {}) => run("/bin/bash", ["--norc", path.join(stage, "net-probe.sh")], dir, { ...env, ...extra }) };
}
describe.skipIf(process.platform === "win32")("WSL endpoint probe using local Bash", () => {
  it("checks only both/windows hosts, ignores HOME and loads CA variables", async () => {
    const f = await bashFixture(); result(await f.invoke(), "net-probe", "ok", "NET_OK", 0, "");
    const calls = (await fs.readFile(f.record, "utf8")).trim().split("\n"); expect(calls).toHaveLength(3);
    for (const [i, host] of ["a", "b", "c"].entries()) expect(calls[i]).toBe(`-q -sS --proto =https --max-time 20 -o /dev/null https://${host}/` + "|/etc/ssl/certs/ca-certificates.crt".repeat(4));
    await expect(fs.stat(f.env.HOME)).rejects.toThrow();
  });
  it("names two blocked hosts", async () => { const f = await bashFixture(); result(await f.invoke({ BLOCKED: "https://a/,https://b/" }), "net-probe", "need-user", "NET_BLOCKED", 10, "a,b"); });
  it("refuses root before curl", async () => { const f = await bashFixture(); result(await f.invoke({ TEST_UID: "0" }), "net-probe", "fail", "RUN_AS_ROOT", 20); await expect(fs.stat(f.record)).rejects.toThrow(); });
  it("refuses hooks outside test mode", async () => { const f = await bashFixture(); result(await f.invoke({ CAMPAIGN_BOARD_TEST: "0" }), "net-probe", "fail", "USAGE", 20); await expect(fs.stat(f.record)).rejects.toThrow(); });
});
it("keeps observation hooks gated, scripts ASCII and shell HOME unread", async () => {
  const ps = await fs.readFile("install/windows/lib/network.ps1", "utf8"), sh = await fs.readFile("install/wsl/net-probe.sh", "utf8");
  expect(ps).toMatch(/^[\x00-\x7f]*$/); expect(ps).not.toMatch(/Write-Host|Write-Output|\[Console\]/);
  expect(ps).toMatch(/if \(\$env:CAMPAIGN_BOARD_TEST -ceq '1' -and \$env:CAMPAIGN_BOARD_NETWORK_OBSERVATION\)/);
  expect(sh).toContain("set -euo pipefail"); expect(sh).not.toMatch(/\$(?:HOME\b|\{HOME)/);
  expect(ps + sh).not.toMatch(/[\u2013\u2014]/);
});
it("keeps Add-Type within the check helper's PowerShell 5.1 framework types", async () => {
  const network = await fs.readFile("install/windows/lib/network.ps1", "utf8");
  const check = await fs.readFile("install/check/check-windows.template.ps1", "utf8");
  const source = network.match(/Invoke-BoardAddType -TypeDefinition @'\r?\n([\s\S]*?)\r?\n'@/)![1];
  const baseline = check.slice(check.indexOf("public sealed class BoardTlsProbe"), check.indexOf("function Complete-Network"));
  expect(source).not.toMatch(/\bHashSet\b|\bLinq\b/);
  expect(network).not.toMatch(/-ReferencedAssemblies/i);
  expect(source).toMatch(/Dictionary<string,\s*bool>/);
  const allowedNamespaces = [...check.matchAll(/^using (System[\w.]*);$/gm)].map(match => match[1]);
  for (const match of source.matchAll(/^using ([\w.]+);$/gm)) expect(allowedNamespaces).toContain(match[1]);
  // Constructors stay within the check helper's framework types, plus the
  // existing X509Store in System's X509Certificates namespace.
  const types = [...source.matchAll(/\bnew\s+([A-Z]\w*)/g)].map(match => match[1]);
  for (const type of types) {
    if (["CampaignBoardNetworkProbe", "X509Store"].includes(type)) continue;
    expect(baseline, type).toMatch(new RegExp(`\\b${type}\\b`));
  }
});
it("uses real cross-sign and copied-SKI certificate fixtures", () => {
  expect(crossSigned.raw).not.toEqual(mozillaRoot.raw);
  expect(crossSigned.publicKey.export({ type: "spki", format: "der" })).toEqual(mozillaRoot.publicKey.export({ type: "spki", format: "der" }));
  expect(crossSigned.verify(windowsRoot.publicKey)).toBe(true);
  expect(copiedSkiRoot.publicKey.export({ type: "spki", format: "der" })).not.toEqual(mozillaRoot.publicKey.export({ type: "spki", format: "der" }));
  for (const cert of [nonCaRoot, noConstraintsRoot]) { expect(cert.ca).toBe(false); expect(cert.verify(cert.publicKey)).toBe(true); }
});
it("models a Windows-only root cross-signed by a different Mozilla issuer key", () => {
  expect(issuerCross.subject).toBe(issuerWindows.subject);
  expect(issuerCross.publicKey.export({ type: "spki", format: "der" })).toEqual(issuerWindows.publicKey.export({ type: "spki", format: "der" }));
  expect(issuerCross.verify(issuerMozilla.publicKey)).toBe(true);
  expect(issuerWindows.verify(issuerWindows.publicKey)).toBe(true);
  expect(issuerCross.raw).not.toEqual(issuerWindows.raw);
  expect(issuerCross.publicKey.export({ type: "spki", format: "der" })).not.toEqual(issuerMozilla.publicKey.export({ type: "spki", format: "der" }));
  expect(issuerMozillaList).not.toContain(hash(issuerCross.raw));
  expect(issuerMozillaList).not.toContain(hash(issuerWindows.raw));
  expect(issuerCross.subject).not.toBe(issuerCross.issuer);
  expect(issuerCross.subject).not.toBe(windowsRoot.subject);
  expect(issuerLeaf.verify(issuerIntermediate.publicKey)).toBe(true);
  expect(issuerIntermediate.verify(issuerCross.publicKey)).toBe(true);
  expect(issuerIntermediate.issuer).toBe(issuerCross.subject);
});
it("uses a valid copied-SKI leaf chain and a same-subject certificate with a different key", () => {
  expect(copiedSkiLeaf.ca).toBe(false);
  expect(copiedSkiLeaf.issuer).toBe(copiedSkiRoot.subject);
  expect(copiedSkiLeaf.verify(copiedSkiRoot.publicKey)).toBe(true);
  expect(copiedSkiLeaf.subject).not.toBe(copiedSkiRoot.subject);
  expect(wrongKeyCross.subject).toBe(issuerWindows.subject);
  expect(wrongKeyCross.subject).not.toBe(wrongKeyCross.issuer);
  expect(wrongKeyCross.publicKey.export({ type: "spki", format: "der" })).not.toEqual(issuerWindows.publicKey.export({ type: "spki", format: "der" }));
});
it("uses a self-signed fixture with differently encoded names and an SKI different from its AKI", () => {
  expect(encodedDistinctSki.verify(encodedDistinctSki.publicKey)).toBe(true);
  expect(encodedDistinctSki.subject).toBe(encodedDistinctSki.issuer);
  const name = Buffer.from("Board test encoded root");
  expect(encodedDistinctSki.raw.includes(Buffer.concat([Buffer.from([0x13, name.length]), name]))).toBe(true);
  expect(encodedDistinctSki.raw.includes(Buffer.concat([Buffer.from([0x0c, name.length]), name]))).toBe(true);
  expect(encodedDistinctSki.raw.includes(Buffer.concat([Buffer.from("0603551d0e04160414", "hex"), Buffer.alloc(20, 0x22)]))).toBe(true);
  expect(encodedDistinctSki.raw.includes(Buffer.concat([Buffer.from("0603551d23041830168014", "hex"), Buffer.alloc(20, 0x33)]))).toBe(true);
});
it("uses a self-signed fixture whose equal names have different DER encodings", () => {
  expect(encodedSelfSigned.verify(encodedSelfSigned.publicKey)).toBe(true);
  expect(encodedSelfSigned.subject).toBe(encodedSelfSigned.issuer);
  expect(encodedSelfSigned.ca).toBe(true);
  const name = Buffer.from("Board test encoded root");
  expect(encodedSelfSigned.raw.includes(Buffer.concat([Buffer.from([0x13, name.length]), name]))).toBe(true);
  expect(encodedSelfSigned.raw.includes(Buffer.concat([Buffer.from([0x0c, name.length]), name]))).toBe(true);
  // DER encodings of SKI (OCTET STRING) and AKI (SEQUENCE, context tag 0).
  const ski = Buffer.concat([Buffer.from("0603551d0e04160414", "hex"), Buffer.alloc(20, 0x33)]);
  const aki = Buffer.concat([Buffer.from("0603551d23041830168014", "hex"), Buffer.alloc(20, 0x33)]);
  expect(encodedSelfSigned.raw.includes(ski)).toBe(true);
  expect(encodedSelfSigned.raw.includes(aki)).toBe(true);
});
it("retains server-sent ExtraStore certificates in the TLS validation callback", async () => {
  const network = await fs.readFile("install/windows/lib/network.ps1", "utf8");
  const callback = network.slice(network.indexOf("private bool Validate("), network.indexOf("private void Tick("));
  expect(callback).toContain("chain.ChainPolicy.ExtraStore");
  expect(callback).toMatch(/SentDer\[i\]\s*=\s*.*\.RawData/);
  expect(callback).toMatch(/SentDer\s*=\s*ChainDer/);
});
it("tells buyers to rerun installation after untrusted or multiple-root help", async () => {
  const messages = JSON.parse(await fs.readFile("install/messages-he.json", "utf8"));
  for (const code of ["NET_UNTRUSTED", "NET_MULTIPLE_ROOTS"]) expect(messages[code]).toMatch(/ואז להדביק שוב את משפט ההתקנה\.$/);
});

for (const shell of powershells.length ? powershells : ['unavailable']) describe.skipIf(!powershells.length)(`Network budget regression (${shell})`, () => {
  it('rejects uppercase and malformed hosts before they can become worker records', async () => {
    const dir = await directory();
    const r = await run(shell, ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
. $env:NETWORK_LIBRARY
foreach ($hostName in @('GitHub.com', 'a..b', 'a--b', '-a', 'a.')) {
    $rejected = $false
    try { $null = Get-NetworkHosts ([Text.Encoding]::UTF8.GetBytes("$hostName both")) }
    catch { if ($_.Exception.Message -ceq 'ENTRY_STATE') { $rejected = $true } else { throw } }
    if (!$rejected) { throw 'Invalid host accepted' }
}
$hostsList = @(Get-NetworkHosts ([Text.Encoding]::UTF8.GetBytes("github.com both\`nnodejs.org windows\`nignored mac")))
if (($hostsList -join ',') -cne 'github.com,nodejs.org') { throw 'Wrong hosts' }
`], dir, { ...process.env, NETWORK_LIBRARY: path.join(root, 'install/windows/lib/network.ps1') });
    expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
  });
  it('still removes its stage with a fixed bound when the worker budget expires', async () => {
    const dir = await directory();
    const r = await run(shell, ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
. (Join-Path $env:PHASE_LIB 'phases.ps1')
. (Join-Path $env:PHASE_LIB 'network.ps1')
function Get-PhaseReleaseData { return @{ Files = @{ 'install/endpoints.txt' = @{ Bytes = [Text.Encoding]::UTF8.GetBytes('github.com both') }; 'install/wsl/net-probe.sh' = @{ Bytes = [byte[]](1) } } } }
function Resolve-PhaseName { return @{ Name = 'board'; Result = $null } }
function Confirm-PhaseOwner { return (New-PhaseResult 'ok' 'USER_OURS') }
function Resolve-WslHome { return @{ Success = $true; Home = '/home/board' } }
$script:removed = @()
$script:phaseWorkerBudget = @{ Clock = [Diagnostics.Stopwatch]::StartNew(); Deadline = 60000 }
function Invoke-Wsl {
    param($User, [Alias('Home')][string]$LinuxHome, $Arguments, $Stdin, $TimeoutMs)
    if ($Arguments[0] -ceq '/usr/bin/mktemp') { return @{ TimedOut = $false; Code = ''; StdoutTruncated = $false; ExitCode = 0; Stdout = '/home/board/.campaign-board-stage-Abcd1234' } }
    if ($Arguments[0] -ceq '/usr/bin/install') {
        $script:phaseWorkerBudget.Deadline = 0
        return @{ TimedOut = $false; Code = ''; ExitCode = 0 }
    }
    if ($Arguments[0] -ceq '/usr/bin/rm') { $script:removed += @{ Arguments = $Arguments; TimeoutMs = $TimeoutMs }; return }
    throw 'Unexpected native call'
}
$null = Invoke-PhaseNetProbe
@($script:removed) | ConvertTo-Json -Depth 5 -Compress
`], dir, { ...process.env, PHASE_LIB: path.join(root, 'install/windows/lib') });
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ Arguments: ['/usr/bin/rm', '-rf', '--', '/home/board/.campaign-board-stage-Abcd1234'], TimeoutMs: 30000 });
  });
});
