// Narrow data operations for the Mac completion commands. Never emit raw errors.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

function claudeValue(value) {
  if (!path.isAbsolute(value) || /[$'"`\\\x00-\x1f\x7f-\x9f]/.test(value) || !fs.statSync(value).isFile()) throw new Error();
  fs.accessSync(value, fs.constants.X_OK);
  return `'${value}'`;
}

function atomic(file, contents, original) {
  const temporary = path.join(path.dirname(file), `.board-env.${randomBytes(16).toString('hex')}`);
  try {
    fs.writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 });
    if (original) {
      const current = fs.lstatSync(file);
      if (['dev', 'ino', 'mtimeMs', 'ctimeMs'].some(key => current[key] !== original[key])) throw new Error();
    }
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

async function available(port) {
  const bound = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', error => error.code === 'EADDRINUSE' ? resolve(false) : reject(error));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(error => error ? reject(error) : resolve(true)));
  });
  if (!bound) return false;
  // A wildcard listener can coexist with the probe on macOS. Check reachability.
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const finish = value => { socket.destroy(); resolve(value); };
    socket.once('connect', () => finish(false));
    socket.once('error', () => finish(true));
    socket.setTimeout(500, () => finish(true));
  });
}

async function main([command, file, value]) {
  if (command === 'claude-path') { claudeValue(file); return; }
  if (command === 'configure-present') {
    const { withConfigurationLock, readAnswers, clearIncompleteMarker } = await import('../../scripts/configure-client.mjs');
    const { importTypeScriptModule } = await import('../../scripts/doctor.mjs');
    const { default: nextEnv } = await import('@next/env');
    await withConfigurationLock(file, async () => {
      const envFile = path.join(file, '.env.local');
      let original = fs.lstatSync(envFile);
      if (!original.isFile() || original.uid !== process.getuid()) throw new Error();
      // A killed publisher may leave its exclusive staging name linked here.
      // Recover only matching, owned regular files while holding configure's lock.
      if (original.nlink > 1) {
        for (const name of fs.readdirSync(file)) {
          if (!/^\.env\.local\.[a-f0-9]{32}\.tmp$/.test(name)) continue;
          const staging = path.join(file, name), stat = fs.lstatSync(staging);
          if (stat.isFile() && stat.uid === original.uid && stat.dev === original.dev && stat.ino === original.ino) fs.unlinkSync(staging);
        }
        original = fs.lstatSync(envFile);
      }
      if (!original.isFile() || original.uid !== process.getuid() || original.nlink !== 1) throw new Error();
      const fd = fs.openSync(envFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      let contents;
      try {
        const opened = fs.fstatSync(fd);
        if (opened.dev !== original.dev || opened.ino !== original.ino) throw new Error();
        contents = fs.readFileSync(fd, 'utf8');
      } finally { fs.closeSync(fd); }
      // Parse only the saved file; inherited settings cannot supply a profile.
      const inherited = process.env;
      let env;
      try {
        process.env = {};
        [, env] = nextEnv.processEnv([{ path: '.env.local', contents, env: {} }], file, { error() {}, info() {} }, true);
      } finally { process.env = inherited; }
      if (!env.CAMPAIGN_COUNCIL_CLIENT_PROFILE) throw new Error();
      const { loadClientProfile } = await importTypeScriptModule(file, 'config/clientProfile');
      const profile = await loadClientProfile({ env, cwd: file });
      if (value) {
        const answers = await readAnswers(value);
        if (profile.tenant.displayName !== answers.name.trim() || profile.brand.publicName !== answers.name.trim()
          || profile.brand.facts.length !== 1 || profile.brand.facts[0] !== answers.fact.trim()) throw new Error();
      }
      await clearIncompleteMarker(path.dirname(path.resolve(file, env.CAMPAIGN_COUNCIL_CLIENT_PROFILE)), file,
        profile.tenant.displayName, profile.brand.facts[0]);
    });
    return;
  }
  if (command === 'port') {
    for (let port = 4310; port <= 4319; port++) {
      if (await available(port)) { console.log(port); return; }
    }
    throw new Error();
  }
  if (command === 'preview') {
    // Read only this setting; .env.local is data, never shell input.
    const text = fs.readFileSync(file, 'utf8');
    const matches = [...text.matchAll(/^\s*(?:export\s+)?PREVIEW_PORT\s*=\s*([^\r\n]*)/gm)];
    if (!matches.length) { console.log('4322'); return; }
    if (matches.length !== 1) throw new Error();
    const match = /^(?:"(\d+)"|'(\d+)'|(\d+))\s*(?:#.*)?$/.exec(matches[0][1]);
    const port = Number(match?.[1] ?? match?.[2] ?? match?.[3]);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error();
    console.log(port); return;
  }
  if (command === 'doctor-result') {
    const report = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (report.schema !== 1 || typeof report.ok !== 'boolean' || !Array.isArray(report.checks)) throw new Error();
    let failed = false;
    const ids = new Set();
    for (const check of report.checks) {
      if (!check || !['pass', 'warn', 'fail'].includes(check.status)) throw new Error();
      if (check.status !== 'fail') continue;
      failed = true;
      if (typeof check.id === 'string' && /^[a-z0-9-]{1,40}$/.test(check.id)) ids.add(check.id);
    }
    for (const id of ids) console.log(id);
    if (failed || !report.ok) process.exitCode = 20;
    return;
  }
  if (command === 'claude-env') {
    const encoded = claudeValue(value);
    const original = fs.lstatSync(file);
    if (!original.isFile() || original.uid !== process.getuid() || original.nlink !== 1) throw new Error();
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let bytes;
    try {
      const opened = fs.fstatSync(fd);
      if (opened.dev !== original.dev || opened.ino !== original.ino) throw new Error();
      bytes = fs.readFileSync(fd);
    } finally { fs.closeSync(fd); }
    const line = `CAMPAIGN_COUNCIL_CLAUDE_BIN=${encoded}\n`;
    // Latin-1 permits byte-for-byte preservation of unrelated lines.
    let text = bytes.toString('latin1').replace(/^[ \t]*(?:export[ \t]+)?CAMPAIGN_COUNCIL_CLAUDE_BIN[ \t]*=[^\r\n]*(?:\r?\n|$)/gm, '');
    if (text && !text.endsWith('\n')) text += '\n';
    const replacement = Buffer.concat([Buffer.from(text, 'latin1'), Buffer.from(line)]);
    if (!bytes.equals(replacement)) atomic(file, replacement, original);
    return;
  }
  throw new Error();
}
main(process.argv.slice(2)).catch(error => { process.exitCode = error.code === 'CONFIGURE_BUSY' ? 10 : 20; });
