import fs from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const read = (file: string) => fs.readFile(`install/windows/${file}`, 'utf8');
const body = (source: string, name: string) => source.split(`function ${name} {`)[1].split('\nfunction ')[0];
const phaseBounds = (text: string) => [...text.matchAll(/Get-PhaseTimeout (\d+)/g)].map(m => Number(m[1]));

describe('Windows aggregate phase deadlines', () => {
  it('sums every sequential body bound, including cold account selection, retries and cleanup', async () => {
    const phases = await read('lib/phases.ps1'), network = await read('lib/network.ps1');
    const rootInstall = phaseBounds(body(phases, 'Install-PhaseRootScript'));
    expect(rootInstall).toEqual([300000, 300000]);
    const install = rootInstall.reduce((a, b) => a + b, 0);
    const name = body(phases, 'Get-PhaseLinuxName');
    expect(phaseBounds(name)).toEqual([120000, 120000]); // passwd then group, or passwd then owner
    const candidates = [...name.matchAll(/'(board[2-9]?)'/g)].length + 1; // Windows name plus nine fallbacks
    expect(candidates).toBe(10);
    const ownerCall = Number(body(phases, 'Confirm-PhaseOwner').match(/'owner' \$Name (\d+)/)![1]);
    expect(ownerCall).toBe(120000);
    const selection = install + candidates * (120000 + Math.max(120000, ownerCall));
    const owner = install + ownerCall;
    const provision = body(phases, 'Invoke-PhaseProvision');
    const packages = Number(provision.match(/'packages' '' (\d+)/)![1]);
    const rootAction = Number(body(phases, 'Invoke-PhaseRootAction').match(/\$TimeoutMs = (\d+)/)![1]);
    expect(provision).toContain('-Excluded $excluded -RootReady -After $account.Name');
    expect(name).toContain('if (!$pastPrevious)');
    const clone = phaseBounds(body(phases, 'Invoke-PhaseClone'));
    expect(clone).toEqual([120000, 120000, 900000]); // home, mktemp, clone.sh
    // Each staged file is three bounded user calls (create, dd from fd 0, sha256sum).
    const copy = body(phases, 'Copy-WslUserBytes');
    expect([...copy.matchAll(/Get-PhaseTimeout \$TimeoutMs/g)]).toHaveLength(3);
    const copyCall = Number(body(phases, 'Invoke-PhaseClone').match(/Copy-WslUserBytes [^\n]*-TimeoutMs (\d+)/)![1]);
    expect(copyCall).toBe(120000);
    const staging = 2 * 3 * copyCall;
    expect(body(phases, 'Invoke-PhaseClone')).toContain("@('clone.sh', 'MANIFEST.sha256')");
    const linux = body(phases, 'Invoke-PhaseLinuxStep');
    expect(phaseBounds(linux)).toEqual([120000, 120000]); // home, answers
    const linuxTimes = Object.fromEntries([...linux.split('$timeouts = @{')[1].split('}')[0].matchAll(/'?([a-z-]+)'? = (\d+)/g)].map(m => [m[1], Number(m[2])]));
    const probe = body(network, 'Invoke-PhaseNetProbe');
    expect(phaseBounds(probe)).toEqual([120000, 120000]); // home, mktemp
    expect(Number(probe.match(/Copy-WslUserBytes [^\n]*-TimeoutMs (\d+)/)![1])).toBe(copyCall);
    expect(probe).toContain("@('net-probe.sh', 'endpoints.txt')");
    expect(probe).toContain('30000 + 20000 * $hostsList.Count');
    const hosts = (await fs.readFile('install/endpoints.txt', 'utf8')).split('\n').filter(line => /\s(?:windows|both)$/.test(line)).length;
    const cleanup = Number(probe.match(/\$cleanupTimeout = (\d+)/)![1]);
    expect(cleanup).toBe(30000);
    expect(probe.split('finally {')[1]).not.toContain('Get-PhaseTimeout');
    expect(phaseBounds(body(network, 'Invoke-PhaseCa'))).toEqual([300000]);
    const tls = Number(network.match(/while \(clock.ElapsedMilliseconds < (\d+)\)/)![1]);
    const expected: Record<string, number[]> = {
      'distro-install': [1200000], 'distro-version': [1200000], selftest: [999000],
      ca: [tls, install, 300000],
      // Candidate selection advances monotonically; include one extra saved-account user attempt.
      provision: [selection, install, packages, (candidates + 1) * rootAction, rootAction],
      advance: [1500000], // Hard 1800 s aggregate cap; Get-PhaseTimeout clips every nested call.
      clone: [selection, owner, clone[0], clone[1], staging, clone[2]],
      'net-probe': [selection, owner, 120000, 120000, staging, 30000 + 20000 * hosts, cleanup],
      'login-wait': [Number(body(phases, 'Invoke-PhaseLoginWait').match(/\$deadline = (\d+)/)![1])],
    };
    for (const step of ['node', 'python', 'claude-install', 'deps', 'browser', 'configure', 'doctor']) {
      expected[step] = [selection, owner, 120000, ...(step === 'configure' ? [120000] : []), linuxTimes[step]];
    }
    const worker = body(await read('lib/worker.ps1'), 'Get-WorkerPhaseTimeout');
    const actual = Object.fromEntries([...worker.matchAll(/'?([a-z-]+)'? = @\(([\d, ]+)\)/g)].map(m => [m[1], m[2].split(',').map(Number)]));
    expect(actual).toEqual(expected);
    expect(actual.advance.reduce((a, b) => a + b, 300000)).toBe(1800000);
    expect(body(phases, 'Invoke-PhaseUpdate')).toContain('Get-PhaseTimeout 1800000');
    expect(worker).toContain('$deadline = 300000');
    expect(worker).toContain('foreach ($bound in $bounds[$Phase]) { $deadline += $bound }');
    expect(await read('worker.ps1')).toContain('(Get-WorkerPhaseTimeout $phase) - 60000');
    for (const bounds of Object.values(actual)) {
      const deadline = bounds.reduce((a, b) => a + b, 300000);
      expect(deadline - 60000).toBeGreaterThan(bounds.reduce((a, b) => a + b, 0));
    }
  });
  it('uses the record-reader host grammar on both network write paths', async () => {
    const network = await read('lib/network.ps1');
    const host = '[a-z0-9]+(?:[.-][a-z0-9]+)*';
    expect(body(network, 'Get-NetworkHosts')).toContain(`(${host})`);
    expect(body(network, 'Invoke-PhaseNetProbe')).toContain(`(${host}(?:,${host})*)`);
  });
});
