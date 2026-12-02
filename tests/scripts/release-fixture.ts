import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { packageClient, readClientTarGz } from "../../scripts/package-client.mjs";
const execFileAsync = promisify(execFile);
export const temporaryRoots: string[] = [];
const installerFiles = [
  "install/windows/predecessors.txt", "install/wsl/update.py", "install/wsl/update.sh",
  "install/windows/bootstrap.ps1",
  "install/windows/board.ps1",
  "install/windows/elevated-wsl-install.ps1",
  "install/windows/lib/native.ps1",
  "install/windows/lib/entry.ps1",
  "install/windows/lib/network.ps1", "install/wsl/net-probe.sh",
  "install/windows/lib/phases.ps1", "install/windows/phase-test.ps1", "install/wsl/clone.sh",
  "install/linux-apt-packages.txt", "install/wsl/root-provision.sh",
  "INSTALL-WITH-CLAUDE.md", "install/mac/bootstrap.sh",
  "board.sh", "orchestrator/claudeBin.mjs", "requirements-image-core.lock.txt",
  "install/mac/launch.sh", "install/mac/worker.sh", "install/mac/claude.sh",
  "install/mac/ops.sh", "install/lib/ops.pl", "install/lib/server.sh", "install/lib/support.mjs",
  "install/lib/update.sh", "install/lib/update-pin.pl", "install/steps/update.sh",
  "install/mac/finish.sh", "install/mac/launcher.template.sh", "install/lib/finish.mjs", "install/lib/install-state.sh", "install/steps/configure.sh",
  "install/lib/worker-signals.sh", "install/lib/tools.sh", "install/lib/mac-steps.sh", "install/lib/inspection.sh",
  "install/steps/selftest.sh", "install/steps/platform.sh", "install/steps/clt.sh", "install/steps/node.sh",
  "install/steps/python.sh", "install/steps/claude-install.sh", "install/steps/deps.sh", "install/steps/browser.sh",
  "install/tools.lock.json",
  "install/wsl/launch.sh", "install/wsl/open-browser.mjs", "install/wsl/login-window.sh", "install/steps/claude-status.sh", "install/lib/linux-auth.py",
];

async function write(root: string, relative: string, contents: string | Buffer) {
  const target = path.join(root, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, contents);
}

async function createRepository() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "campaign-client-package-"));
  temporaryRoots.push(root);
  await write(root, "package.json", JSON.stringify({
    name: "campaign-council",
    version: "1.2.3",
    private: true,
    scripts: {
      build: "echo build",
      dev: "echo dev",
      doctor: "echo doctor",
      start: "echo start",
      test: "echo test",
    },
  }));
  await write(root, "package-lock.json", JSON.stringify({
    name: "campaign-council",
    version: "1.2.3",
    lockfileVersion: 3,
    packages: { "": { name: "campaign-council", version: "1.2.3" } },
  }));
  await write(root, ".env.example", [
    "CAMPAIGN_COUNCIL_CLIENT_PROFILE=",
    "CAMPAIGN_COUNCIL_USE_DEVELOPMENT_PROFILE=0",
    "CAMPAIGN_COUNCIL_DATA_DIR=",
    "LANDING_PAGES_DIR=",
    "PORT=3000",
    "PREVIEW_PORT=4322",
    "META_GRAPH_API_VERSION=v26.0",
    "",
  ].join("\n"));
  await write(root, "config/client-profile.example.json", JSON.stringify({
    policies: {
      capabilities: {
        landingPageBuild: false,
        metaPixelRead: false,
        metaCampaignCreatePaused: false,
      },
    },
    meta: {
      accountId: null,
      pixelId: null,
      customConversionId: null,
      pageId: null,
      instagramActorId: null,
      domain: null,
      tokenKeychainService: null,
    },
  }));
  await write(root, ".gitignore", "/dist\nnode_modules/\n.next/\n.env.local\nruns/\n");
  await write(root, "README.md", "# Client package\n");
  await write(root, "app/api/runs/route.ts", "export const safe = true;\n");
  // הריפו האמיתי מכיל vitest.config.mts; הפיקסטורה חייבת לשקף סיומות שהסורק
  // חייב להכיר, אחרת שבירת אריזה אמיתית עוברת מתחת לרדאר (F101).
  await write(root, "vitest.config.mts", "export default {};\n");
  for (const required of [
    ...installerFiles,
    "config/clientProfile.ts",
    "config/standards/copy-standard.default.md",
    "config/standards/ads-standard.default.md",
    "config/standards/creative-standard.default.md",
    "config/standards/critics/copy-critic.default.md",
    "config/standards/critics/design-brief-critic.default.md",
    "config/standards/critics/design-strategy-standard.default.md",
    "config/standards/page-types/premium-lead-page.default.md",
    "config/standards/page-types/webinar-page.default.md",
    "config/standards/page-types/squeeze-page.default.md",
    "config/standards/page-types/upsell-page.default.md",
    "setup.sh",
    "install/PROTOCOL.md",
    "install/lib/protocol.sh",
    "scripts/configure-client.mjs",
    "scripts/linux-process-sandbox.py",
    "templates/landing/.gitignore",
    "templates/landing/next.config.ts",
    "templates/landing/package-lock.json",
    "templates/landing/package.json",
    "templates/landing/postcss.config.mjs",
    "templates/landing/public/robots.txt",
    "templates/landing/src/app/globals.css",
    "templates/landing/src/app/layout.tsx",
    "templates/landing/src/app/page.tsx",
    "templates/landing/tsconfig.json",
    "scripts/compose-ad.py",
    "scripts/openai-image.mjs",
    "scripts/sanitize-photo.py",
    "assets/fonts/Heebo.ttf",
    "vendor/landing-skill/SKILL.md",
    "vendor/landing-skill/INSTALL.md",
    "vendor/landing-skill/scripts/landing-qa.mjs",
    "vendor/landing-skill/scripts/orphanLines.mjs",
    "vendor/landing-skill/scripts/visibleBox.mjs",
    "vendor/landing-skill/scripts/harvest_brand.py",
    "vendor/landing-skill/scripts/ig_shot.mjs",
    "vendor/landing-skill/scripts/igOverlay.mjs",
    "vendor/course-mockups/render_screens.mjs",
    "vendor/course-mockups/renderPolicy.mjs",
    "vendor/course-mockups/detect_screens.py",
    "vendor/course-mockups/composite.py",
    "config/standards/mockups/base-devices.default.png",
    "config/standards/mockups/base-chapter.default.png",
    "app/page.tsx",
    "orchestrator/stageRegistry.ts",
    "orchestrator/landingBuild.ts",
    "scripts/doctor.mjs",
    "scripts/cutout.py",
    "scripts/check-visible-images.mjs",
    "scripts/measure-text-deserts.mjs",
    "scripts/shoot.mjs",
    "scripts/slice-shot.py",
    "requirements-image-core.txt",
    "next.config.ts",
    "tsconfig.json",
  ]) {
    await write(root, required, "fixture\n");
  }
  for (const file of ['SKILL.md', 'fixes.md', 'messages-he.md'])
    await write(root, 'client/claude-skill/campaign-board/' + file, 'skill fixture ' + file + '\n');
  await write(root, 'client/gitignore.install.txt', '# Installer-only source comment\n/AGENTS.md\n/CLAUDE.md\n/.claude/settings.local.json\n');
  await fs.cp(path.resolve("install"), path.join(root, "install"), { recursive: true });
  await fs.copyFile(path.resolve("INSTALL-WITH-CLAUDE.md"), path.join(root, "INSTALL-WITH-CLAUDE.md"));
  // The packager requires the Windows guide once the Windows worker ships it.
  await fs.copyFile(path.resolve("INSTALL-WITH-CLAUDE-WINDOWS.md"), path.join(root, "INSTALL-WITH-CLAUDE-WINDOWS.md")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  await execFileAsync("git", ["init", "-q", "--object-format=sha1"], { cwd: root });
  await execFileAsync("git", ["config", "core.autocrlf", "false"], { cwd: root });
  await execFileAsync("git", ["config", "commit.gpgsign", "false"], { cwd: root });
  await execFileAsync("git", ["add", "."], { cwd: root });
  await execFileAsync("git", [
    "-c", "user.name=Package Test",
    "-c", "user.email=package-test@localhost",
    "commit", "-qm", "fixture",
  ], { cwd: root });
  return root;
}

export const GUIDE = 'INSTALL-WITH-CLAUDE-WINDOWS.md';
export async function git(root: string, ...args: string[]) {
  return (await execFileAsync('git', ['-c', 'user.name=Release Test', '-c', 'user.email=release-test@localhost', '-c', 'commit.gpgsign=false', ...args], { cwd: root })).stdout.trim();
}
export async function snapshot() {
  const source = await createRepository();
  const packaged = await packageClient({ root: source });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'board-release-test-'));
  temporaryRoots.push(root);
  const time = Number(await git(source, 'show', '-s', '--format=%ct', 'HEAD'));
  for (const entry of readClientTarGz(await fs.readFile(packaged.archive), packaged.commit, time)) {
    if (entry.path.endsWith('/')) continue;
    const name = entry.path.slice('campaign-council/'.length);
    await write(root, name, entry.bytes);
    await fs.chmod(path.join(root, name), entry.mode & 0o777);
  }
  const bootstrap = await fs.readFile('install/windows/bootstrap.ps1', 'utf8');
  await write(root, GUIDE, '# Windows install\n\n```powershell bootstrap\n' + bootstrap
    .replace('__BOARD_ZIP_URL__', 'RELEASE_ZIP_URL').replace('__BOARD_ZIP_SHA256__', 'RELEASE_ZIP_SHA256')
    .replace('__BOARD_COMMIT__', 'RELEASE_COMMIT') + '```\n');
  await write(root, '.gitattributes', '* text=auto eol=lf\n/ignored.txt export-ignore\n/ignored-dir export-ignore\n');
  await write(root, 'ignored.txt', 'excluded\n');
  await write(root, 'ignored-dir/nested.txt', 'excluded\n');
  await write(root, 'executable.sh', '#!/bin/sh\nexit 0\n');
  await git(root, 'init', '-q', '--object-format=sha1');
  await git(root, 'config', 'core.autocrlf', 'false');
  await git(root, 'add', '.');
  await git(root, 'update-index', '--chmod=+x', 'executable.sh');
  await fs.chmod(path.join(root, 'executable.sh'), 0o755);
  await git(root, 'commit', '-qm', 'public snapshot');
  return { root, X: await git(root, 'rev-parse', 'HEAD') };
}
export async function cleanup() {
  await Promise.all(temporaryRoots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
}
export { write };

export async function promisorSentinel(root: string, setting: 'extension' | 'remote' | 'filter') {
  const marker = path.join(root, 'dist/uploadpack-marker');
  await fs.mkdir(path.dirname(marker), { recursive: true });
  await git(root, 'config', 'core.repositoryformatversion', '1');
  const [key, value] = setting === 'extension' ? ['extensions.partialClone', 'origin']
    : setting === 'filter' ? ['remote.origin.partialclonefilter', 'blob:none'] : ['remote.origin.promisor', 'true'];
  await git(root, 'config', key, value);
  await git(root, 'config', 'remote.origin.url', `file://${root}`);
  await git(root, 'config', 'remote.origin.uploadpack', `touch '${marker}'; exit 1;`);
  const missing = 'a'.repeat(40);
  const env = { ...process.env };
  delete env.GIT_NO_LAZY_FETCH;
  await execFileAsync('/usr/bin/git', ['cat-file', '-e', missing], { cwd: root, env }).catch(() => {});
  return { marker, missing };
}

export async function signatureSentinel(root: string, revision: string) {
  const marker = path.join(root, 'dist/gpg-marker');
  const helper = path.join(root, 'dist/gpg-probe');
  await write(root, 'dist/gpg-probe', `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  await fs.chmod(helper, 0o755);
  const raw = await git(root, 'cat-file', 'commit', revision);
  const signed = raw.replace('\n\n', '\ngpgsig -----BEGIN PGP SIGNATURE-----\n probe\n -----END PGP SIGNATURE-----\n\n');
  await write(root, 'dist/signed-commit', signed + '\n');
  const Y = await git(root, 'hash-object', '-t', 'commit', '-w', 'dist/signed-commit');
  await git(root, 'config', 'log.showSignature', 'true');
  await git(root, 'config', 'gpg.program', helper);
  await execFileAsync('/usr/bin/git', ['show', '-s', '--format=%P', Y], { cwd: root }).catch(() => {});
  return { marker, Y };
}

export async function misplacedParent(root: string, revision: string, X: string) {
  const raw = await git(root, 'cat-file', 'commit', revision);
  const moved = raw.replace(`\nparent ${X}\n`, '\n').replace(/(\ncommitter [^\n]*)\n/, `$1\nparent ${X}\n`);
  await write(root, 'dist/misplaced-parent', moved + '\n');
  return git(root, 'hash-object', '-t', 'commit', '-w', 'dist/misplaced-parent');
}

export async function hiddenTreeChange(root: string, revision: string, X: string, kind: 'gitlink' | 'empty subtree') {
  const records = (await git(root, 'ls-tree', '--full-tree', revision)).split('\n');
  if (kind === 'gitlink') {
    await write(root, '.gitmodules', '[submodule "hidden"]\n path = hidden\n url = ./unused\n');
    await git(root, 'config', 'submodule.hidden.ignore', 'all');
    records.push(`160000 commit ${X}\thidden`);
  } else {
    const empty = execFileAsync('git', ['mktree'], { cwd: root });
    empty.child.stdin!.end();
    records.push(`040000 tree ${(await empty).stdout.trim()}\thidden`);
  }
  const child = execFileAsync('git', ['mktree'], { cwd: root });
  child.child.stdin!.end(records.join('\n') + '\n');
  return git(root, 'commit-tree', (await child).stdout.trim(), '-p', X, '-m', 'hidden tree change');
}

// Probe discovery independently of execution, so a missing marker cannot hide a failure.
export async function supportsConfigHooks() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'board-hook-probe-'));
  try {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toUpperCase().startsWith('GIT_')) delete env[key];
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' });
    const templates = path.join(root, 'empty-templates');
    await fs.mkdir(templates);
    await execFileAsync('/usr/bin/git', ['init', '-q', `--template=${templates}`], { cwd: root, env });
    try {
      const { stdout } = await execFileAsync('/usr/bin/git', [
        '-c', 'hook.probe.event=reference-transaction', '-c', 'hook.probe.command=true',
        'hook', 'list', 'reference-transaction',
      ], { cwd: root, env });
      if (!stdout.split('\n').includes('probe')) throw new Error('Config hook discovery omitted probe.');
      return true;
    } catch (error) {
      const failure = error as { code?: number; stderr?: string };
      if (failure.code === 129 && !/git hook list/.test(failure.stderr ?? '')) return false;
      throw error;
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}
