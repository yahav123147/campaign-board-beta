#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { importTypeScriptModule } from '../../scripts/doctor.mjs';

try {
  const url = process.argv[2] ?? '';
  if (!/^http:\/\/127\.0\.0\.1:431[0-9]\/?$/.test(url) || /[\r\n]/.test(url)) process.exit(1);
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const { windowsBrowserLaunch } = await importTypeScriptModule(root, 'orchestrator/windowsBrowser');
  const launch = windowsBrowserLaunch(url);
  if (!launch) process.exit(1);
  const child = spawn(launch.command, launch.args, { stdio: 'ignore' });
  child.on('error', () => { process.exitCode = 1; });
  child.on('close', code => { process.exitCode = code === 0 ? 0 : 1; });
} catch {
  process.exitCode = 1;
}
