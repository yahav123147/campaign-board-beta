import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepare, check } from '../../scripts/release-windows.mjs';
import { cleanup, snapshot, write, git } from './release-fixture';
afterEach(async () => { vi.unstubAllGlobals(); await cleanup(); });
const line = `win-v0.1.0 ${'a'.repeat(40)} ${'b'.repeat(64)}\n`;
async function release(chain: string, ignore?: string) {
  const { root } = await snapshot();
  await write(root, 'install/windows/predecessors.txt', chain);
  if (ignore !== undefined) await write(root, '.gitignore', ignore);
  await git(root, 'add', '.'); await git(root, 'commit', '-qm', 'chain');
  return { root, ...await prepare({ root, repo: 'example/client', tag: 'win-v1.2.3' }) };
}
describe('release predecessor validation', { timeout: 30000 }, () => {
it.each([line.replace('0.1.0', '1.2.3'), line.replace('0.1.0', '2.0.0'), line.replace('0.1.0', '00.1.0'), line + line, line.replace('a'.repeat(40), 'bad'), line + '\n', line.replace('win', 'wín')])('rejects an invalid predecessor chain %s', async chain => {
  const r = await release(chain);
  await expect(check({ root: r.root, revision: r.Y })).rejects.toThrow(/predecessor/i);
});
it('checks newX ignore rules rather than working tree rules', async () => {
  const r = await release(line, '/dist\n');
  await fs.writeFile(path.join(r.root, '.gitignore'), 'node_modules/\n.next/\n.env.local\nruns/\n');
  await expect(check({ root: r.root, revision: r.Y })).rejects.toThrow(/ignore/i);
});
it.each(['commit', 'manifest'])('rejects a published predecessor %s mismatch', async kind => {
  const r = await release(line);
  await expect(check({ root: r.root, revision: r.Y, publishedPredecessor: async () => ({ X: kind === 'commit' ? 'c'.repeat(40) : 'a'.repeat(40), manifest: Buffer.from('wrong') }) })).rejects.toThrow(/predecessor/i);
});
it('accepts matching published predecessor data', async () => {
  const { createHash } = await import('node:crypto');
  const manifest = Buffer.from('# commit ' + 'a'.repeat(40) + '\n');
  const r = await release(line.replace('b'.repeat(64), createHash('sha256').update(manifest).digest('hex')));
  const seen: string[] = [];
  expect((await check({ root: r.root, revision: r.Y, publishedPredecessor: async (tag: string) => { seen.push(tag); return { X: 'a'.repeat(40), manifest }; } })).RELEASE_CHECK).toBe('ok');
  expect(seen).toEqual(['win-v0.1.0']);
});

it.each(['valid', 'network', 'unavailable', 'stream-failure', 'wrong-commit', 'wrong-manifest'])('validates actual local release branch and published ZIP (%s)', async mode => {
  const { createHash } = await import('node:crypto');
  const { root } = await snapshot();
  await write(root, 'install/windows/predecessors.txt', '');
  await git(root, 'add', '.'); await git(root, 'commit', '-qm', 'first release');
  const old = await prepare({ root, repo: 'example/client', tag: 'win-v0.1.0' });
  const zip = await fs.readFile(old.ZIP);
  let offset = 0, manifest: Buffer | undefined;
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const nameLength = zip.readUInt16LE(offset + 26), extra = zip.readUInt16LE(offset + 28), size = zip.readUInt32LE(offset + 18);
    const start = offset + 30 + nameLength + extra;
    const name = zip.subarray(offset + 30, offset + 30 + nameLength).toString();
    if (name === 'campaign-council/MANIFEST.sha256') manifest = zip.subarray(start, start + size);
    offset = start + size;
  }
  expect(manifest).toBeDefined();
  const chain = `win-v0.1.0 ${mode === 'wrong-commit' ? 'f'.repeat(40) : old.X} ${mode === 'wrong-manifest' ? 'f'.repeat(64) : createHash('sha256').update(manifest!).digest('hex')}\n`;
  await write(root, 'install/windows/predecessors.txt', chain);
  await git(root, 'add', '.'); await git(root, 'commit', '-qm', 'next release');
  const next = await prepare({ root, repo: 'example/client', tag: 'win-v0.1.1' });
  if (['network', 'unavailable', 'stream-failure'].includes(mode)) {
    const guide = await git(root, 'show', `${old.Y}:INSTALL-WITH-CLAUDE-WINDOWS.md`);
    await fs.unlink(old.ZIP);
    const fetcher = vi.fn(async (url: string) => {
      if (mode === 'unavailable') throw new Error('offline');
      if (mode === 'stream-failure' && url.endsWith('/board.zip')) return new Response(new ReadableStream({start(controller) { controller.error(new Error('connection lost')); }}));
      return new Response(url.endsWith('/board.zip') ? zip : guide + '\n');
    });
    vi.stubGlobal('fetch', fetcher);
    if (['unavailable', 'stream-failure'].includes(mode)) {
      await expect(check({ root, revision: next.Y, network: true })).rejects.toThrow(/predecessor/i);
      expect((await check({ root, revision: next.Y, network: false })).PREDECESSORS_UNVERIFIED).toBe('win-v0.1.0');
      return;
    }
    const result = await check({ root, revision: next.Y, network: true });
    expect(result.RELEASE_CHECK).toBe('ok');
    expect(result.PREDECESSORS_UNVERIFIED).toBeUndefined(); expect(fetcher).toHaveBeenCalledTimes(3);
  } else if (mode === 'valid') expect(await check({ root, revision: next.Y })).toMatchObject({ RELEASE_CHECK: 'ok' });
  else await expect(check({ root, revision: next.Y })).rejects.toThrow(/predecessor/i);
});

});
