import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildMacEntry } from "../../scripts/build-mac-entry.mjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  archiveEntryViolation,
  packageClient,
  validateArchiveEntries,
  validateClientArchiveContents,
  validateGitTree,
  transformClientTar,
} from "@/scripts/package-client.mjs";

const execFileAsync = promisify(execFile);
const temporaryRoots: string[] = [];

const installerFiles = [
  "install/windows/predecessors.txt", "install/wsl/update.py", "install/wsl/update.sh",
  "install/windows/bootstrap.ps1",
  "install/windows/board.ps1",
  "install/windows/worker.ps1",
  "install/windows/lib/worker.ps1",
  "install/windows/elevated-wsl-install.ps1",
  "install/windows/lib/native.ps1",
  "install/windows/lib/entry.ps1",
  "install/windows/lib/network.ps1", "install/wsl/net-probe.sh",
  "install/windows/lib/phases.ps1", "install/windows/phase-test.ps1", "install/wsl/clone.sh",
  "install/linux-apt-packages.txt", "install/wsl/root-provision.sh",
  "INSTALL-WITH-CLAUDE.md", "INSTALL-WITH-CLAUDE-WINDOWS.md", "install/mac/bootstrap.sh",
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
  await write(root, ".gitignore", "/dist\n");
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
  for (const guide of ["INSTALL-WITH-CLAUDE.md", "INSTALL-WITH-CLAUDE-WINDOWS.md"])
    await fs.copyFile(path.resolve(guide), path.join(root, guide));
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

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => fs.rm(root, {
    recursive: true,
    force: true,
  })));
});

describe("client archive path policy", () => {
  it("allows source routes named runs but blocks root run data", () => {
    expect(archiveEntryViolation("campaign-council/app/api/runs/route.ts")).toBeUndefined();
    expect(archiveEntryViolation("campaign-council/runs/private/state.json")).toMatch(/run data/);
  });

  it("allows only the inert root dotenv example", () => {
    expect(archiveEntryViolation("campaign-council/.env.example")).toBeUndefined();
    for (const entry of [
      "campaign-council/.env",
      "campaign-council/.env.local",
      "campaign-council/.env.production",
      "campaign-council/config/.env.example",
    ]) {
      expect(archiveEntryViolation(entry)).toMatch(/dotenv/);
    }
  });

  it("rejects private profiles, key material, duplicate paths, and missing setup files", () => {
    expect(archiveEntryViolation("campaign-council/config/client-profile.acme.json"))
      .toMatch(/client profile/);
    expect(archiveEntryViolation("campaign-council/certs/signing.pem")).toMatch(/credential/);
    expect(() => validateArchiveEntries([
      "campaign-council/",
      "campaign-council/README.md",
      "campaign-council/README.md",
    ])).toThrow(/duplicate archive entry/);
  });

  it("rejects symlinks and submodules in the committed tree", () => {
    expect(() => validateGitTree("120000 blob 0123456789abcdef\tlinked-file\0"))
      .toThrow(/symlinks or submodules/);
    expect(() => validateGitTree("160000 commit 0123456789abcdef\tvendor\0"))
      .toThrow(/symlinks or submodules/);
  });

  it("rejects tenant-specific content without embedding it in this fixture", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "campaign-client-content-"));
    temporaryRoots.push(root);
    await write(root, "source.ts", `export const workspace = "${["/", "Users", "/", "someone"].join("")}";\n`);

    await expect(validateClientArchiveContents(root)).rejects.toThrow(/developer home path/);
    const privateName = ["next", "-level", "-notes.md"].join("");
    expect(archiveEntryViolation(`campaign-council/${privateName}`)).toMatch(/entry name/);
  });
});

import { createHash } from "node:crypto";
import { clientContentViolation, privateTermViolation } from "@/scripts/package-client.mjs";

// Every packaging run now also regenerates and verifies the check files; the
// default 5 s is too short on a loaded machine. Use the install validation
// budget for packaging, including fixtures that assemble several archives.
const packageTestTimeout = 120_000;
vi.setConfig({ testTimeout: packageTestTimeout });

describe("private term hashes", () => {
  // Synthetic terms only: this file ships to clients, so the real private
  // names are never spelled here. The scanner matches them by hash.
  const sha = (text: string) => createHash("sha256").update(text.normalize("NFC").toLowerCase()).digest("hex");
  const hashes = new Map([
    [sha("zorbix"), "synthetic name"],
    [sha("קלמן"), "synthetic hebrew name"],
    [sha("blue harbor"), "synthetic pair"],
    [sha("424242"), "synthetic id"],
  ]);

  it("matches a whole word regardless of case, never inside a longer word", () => {
    expect(privateTermViolation("Meet ZORBIX today", hashes)).toBe("synthetic name");
    expect(privateTermViolation("zorbixes and prezorbix", hashes)).toBeUndefined();
  });

  it("matches a Hebrew word behind a one-letter prefix", () => {
    expect(privateTermViolation("שיחה עם לקלמן", hashes)).toBe("synthetic hebrew name");
    expect(privateTermViolation("מקלמנים", hashes)).toBeUndefined();
  });

  it("matches a two-word term across punctuation", () => {
    expect(privateTermViolation("see blue-harbor.webp", hashes)).toBe("synthetic pair");
  });

  it("separates digits from letters so an identifier inside a handle still matches", () => {
    expect(privateTermViolation("act_424242", hashes)).toBe("synthetic id");
    expect(privateTermViolation("act_4242420", hashes)).toBeUndefined();
  });

  it("runs as part of the archive content check", () => {
    expect(clientContentViolation("nothing private here")).toBeUndefined();
  });
});

it("refuses to package file types the privacy scanner does not inspect (F101)", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "campaign-client-ext-"));
  temporaryRoots.push(root);
  await write(root, "data/leads.csv", "name\nJane Doe\n");
  await expect(validateClientArchiveContents(root)).rejects.toThrow(/does not inspect/);
});

describe("packageClient", () => {
  it("refuses stale generated checks in a clean committed fixture", async () => {
    const root = await createRepository();
    await fs.appendFile(path.join(root, "install/check/check-mac.sh"), "# stale\n");
    await execFileAsync("git", ["add", "."], { cwd: root });
    await execFileAsync("git", ["-c", "user.name=Package Test", "-c", "user.email=package-test@localhost",
      "commit", "-qm", "stale check fixture"], { cwd: root });
    await expect(packageClient({ root })).rejects.toThrow(/check-mac.sh/);
  });

  it("requires every check artifact in the archive", async () => {
    const root = await createRepository();
    const { stdout } = await execFileAsync("git", ["ls-files"], { cwd: root });
    const entries = stdout.trim().split("\n").map(file => `campaign-council/${file}`);
    for (const file of ["rules.json", "messages-he.json", "endpoints.txt", "mozilla-roots.txt", "check/check-mac.sh", "check/check-windows.ps1"]) {
      expect(() => validateArchiveEntries(entries.filter(entry => entry !== `campaign-council/install/${file}`), true))
        .toThrow(`install/${file}`);
    }
  });

  it("scans ASCII PowerShell text and rejects any non-ASCII byte", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "campaign-ps1-"));
    temporaryRoots.push(root);
    await write(root, "check.ps1", "Write-Output 'safe'\n");
    await expect(validateClientArchiveContents(root)).resolves.toBeUndefined();
    await fs.appendFile(path.join(root, "check.ps1"), Buffer.from([0xff]));
    await expect(validateClientArchiveContents(root)).rejects.toThrow(/ASCII/);
    await write(root, "check.ps1", ["/", "Users", "/", "someone"].join(""));
    await expect(validateClientArchiveContents(root)).rejects.toThrow(/developer home path/);
  });

  it("builds a traceable archive and checksum from a clean repository", async () => {
    const root = await createRepository();
    const result = await packageClient({ root });
    expect(path.basename(result.archive)).toMatch(/^campaign-council-client-1\.2\.3-[0-9a-f]{12}\.tar\.gz$/);
    expect(path.basename(result.checksum)).toMatch(/^campaign-council-client-1\.2\.3-[0-9a-f]{12}\.sha256$/);

    const { stdout: listing } = await execFileAsync("tar", ["-tzf", result.archive]);
    expect(listing).toContain("campaign-council/app/api/runs/route.ts");
    expect(listing).toContain("campaign-council/install/PROTOCOL.md");
    expect(listing).toContain("campaign-council/install/lib/protocol.sh");
    for (const required of ["orchestrator/landingBuild.ts", "install/PROTOCOL.md", "install/lib/protocol.sh", ...installerFiles, ...["SKILL.md", "fixes.md", "messages-he.md"].map(name => ".claude/skills/campaign-board/" + name)]) {
      const entries = listing.trim().split("\n").filter((entry) => entry !== `campaign-council/${required}`);
      expect(() => validateArchiveEntries(entries)).toThrow(`missing required file: ${required}`);
    }
    const checksum = await fs.readFile(result.checksum, "utf8");
    expect(checksum).toMatch(new RegExp(`^[0-9a-f]{64}  ${path.basename(result.archive)}\\n$`));
    expect(await fs.readFile(result.checksum.replace(/\.sha256$/, '.info'), 'utf8'))
      .toMatch(/^# tar [0-9a-f]{64}\n# zlib .+\n$/);
    for (const [command, args] of [['sha256sum', ['-c', '--strict']], ['shasum', ['-a', '256', '-c']]] as const) {
      for (const file of [result.checksum, result.zipChecksum]) {
        try {
          await execFileAsync(command, [...args, path.basename(file)], { cwd: path.dirname(file) });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
    }

    const repeated = await packageClient({ root });
    expect(await fs.readFile(repeated.checksum, "utf8")).toBe(checksum);
  });

  it("refuses a committed dotenv file that is not export-ignored", async () => {
    const root = await createRepository();
    await write(root, ".env.production", "ACCESS_TOKEN=synthetic-test-value\n");
    await execFileAsync("git", ["add", "-f", ".env.production"], { cwd: root });
    await execFileAsync("git", [
      "-c", "user.name=Package Test",
      "-c", "user.email=package-test@localhost",
      "commit", "-qm", "unsafe env fixture",
    ], { cwd: root });

    await expect(packageClient({ root })).rejects.toThrow(/dotenv files/);
    await expect(fs.readdir(path.join(root, "dist"))).resolves.toEqual([]);
  });

  describe.skipIf(process.platform === 'win32')('Unix output links', () => {
    it("refuses uncommitted changes and a symbolic-link output directory", async () => {
      const dirtyRoot = await createRepository();
      await write(dirtyRoot, "README.md", "# Uncommitted change\n");
      await expect(packageClient({ root: dirtyRoot })).rejects.toThrow(/clean Git worktree/);

      const linkedRoot = await createRepository();
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), "campaign-client-output-"));
      temporaryRoots.push(outside);
      await fs.symlink(outside, path.join(linkedRoot, "dist"));
      await expect(packageClient({ root: linkedRoot })).rejects.toThrow(/real directory/);
    });
  });
});

it("produces canonical gzip and ZIP bytes across process settings and commits", async () => {
  const root = await createRepository();
  await write(root, "empty.txt", "");
  await write(root, "שלום.txt", "portable content\n".repeat(100));
  await write(root, 'x'.repeat(96) + 'é.txt', 'long NFC path\n');
  await write(root, 'y'.repeat(96) + 'e\u0301.txt', 'long NFD path\n');
  await write(root, 'é/' + 'z'.repeat(96) + '.txt', 'nested NFC path\n');
  await execFileAsync("git", ["add", "."], { cwd: root });
  await fs.chmod(path.join(root, "setup.sh"), 0o755);
  await execFileAsync("git", ["update-index", "--chmod=+x", "setup.sh"], { cwd: root });
  const commit = () => execFileAsync("git", ["-c", "user.name=Package Test", "-c", "user.email=package-test@localhost", "commit", "-qam", "portable fixture"], { cwd: root });
  await commit();
  const first = await packageClient({ root });
  const tar = await fs.readFile(first.archive);
  expect(tar.subarray(0, 10).toString("hex")).toBe("1f8b08000000000002ff");
  const { gunzipSync } = await import("node:zlib");
  const archived = await execFileAsync("git", ["-c", "tar.umask=0022", "archive", "--format=tar", "--prefix=campaign-council/", "HEAD"], { cwd: root, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
  const { readClientTarGz } = await import('@/scripts/package-client.mjs');
  const { gzipSync } = await import('node:zlib');
  const original = gzipSync(archived.stdout, { level: 9 });
  Buffer.from('1f8b08000000000002ff', 'hex').copy(original);
  expect(gunzipSync(tar)).toEqual(transformClientTar(archived.stdout, readClientTarGz(original)));
  const zip = await fs.readFile(first.zip);
  expect(await fs.readFile(first.zipChecksum, "utf8")).toBe(`${createHash("sha256").update(zip).digest("hex")}  ${path.basename(first.zip)}\n`);
  const second = await packageClient({ root });
  expect(await fs.readFile(second.archive)).toEqual(tar);
  expect(await fs.readFile(second.zip)).toEqual(zip);
  const { pathToFileURL } = await import("node:url");
  const moduleUrl = pathToFileURL(path.resolve("scripts/package-client.mjs")).href;
  const child = await execFileAsync(process.execPath, ["--input-type=module", "-e", `
    import { packageClient } from ${JSON.stringify(moduleUrl)};
    process.umask(0o077);
    console.log(JSON.stringify(await packageClient({ root: process.argv[1], outputDir: 'dist/other' })));
  `, root], { env: { ...process.env, TZ: "Pacific/Honolulu" } });
  const smokeSource = (await fs.readFile("scripts/ci-package-smoke.mjs", "utf8"))
    .split("const temporary =")[0]
    .replace('"./package-client.mjs"', JSON.stringify(moduleUrl))
    .replace("await packageClient()", "await packageClient({ root: process.argv[1] })");
  await execFileAsync(process.execPath, ["--input-type=module", "-e", smokeSource, root]);
  const third = JSON.parse(child.stdout);
  expect(path.dirname(third.zip)).toBe(path.join(root, "dist/other"));
  expect(await fs.readFile(third.archive)).toEqual(tar);
  expect(await fs.readFile(third.zip)).toEqual(zip);
  await execFileAsync("python3", ["-I", "-c", `
import zipfile, hashlib, subprocess, sys, tarfile
with zipfile.ZipFile(sys.argv[1]) as z, tarfile.open(sys.argv[2]) as t:
    assert z.testzip() is None
    names = z.namelist()
    assert 'campaign-council/' + 'x' * 96 + 'é.txt' in names
    assert 'campaign-council/שלום.txt' in names
    assert names[:-1] == sorted(names[:-1], key=lambda n: n.encode('utf-8'))
    assert names[-1] == 'campaign-council/MANIFEST.sha256'
    files = {m.name: t.extractfile(m).read() for m in t.getmembers() if m.isfile()}
    manifest_name = 'campaign-council/MANIFEST.sha256'
    assert set(names) == set(files) | {manifest_name}
    manifest = '# commit ' + sys.argv[4] + '\\n'
    methods = set()
    for info in z.infolist():
        assert not info.is_dir()
        assert info.date_time == (1980, 1, 1, 0, 0, 0)
        assert info.create_system == 3 and info.extract_version == 20
        assert not info.extra and not info.comment
        assert info.flag_bits == (0 if info.filename.isascii() else 2048)
        methods.add(info.compress_type)
        relative = info.filename.removeprefix('campaign-council/')
        source = relative.replace('.claude/skills/campaign-board/', 'client/claude-skill/campaign-board/', 1)
        mode = 0o100644 if info.filename == manifest_name else int(subprocess.check_output(
            ['git', 'ls-tree', 'HEAD', '--', source], cwd=sys.argv[3]).split()[0], 8)
        assert info.external_attr == mode << 16
        if info.filename == manifest_name: continue
        data = z.read(info)
        assert data == files[info.filename]
        original = subprocess.check_output(['git', 'show', 'HEAD:' + source], cwd=sys.argv[3])
        if relative == '.gitignore':
            appendix = subprocess.check_output(['git', 'show', 'HEAD:client/gitignore.install.txt'], cwd=sys.argv[3])
            original = original.rstrip(b'\\n') + b'\\n' + b'\\n'.join(line for line in appendix.split(b'\\n') if not line.startswith(b'#'))
        assert data == original
        manifest += hashlib.sha256(data).hexdigest() + '  ' + relative + '\\n'
    assert methods == {0}
    assert z.read(manifest_name).decode() == manifest
`, first.zip, first.archive, root, first.commit]);
  await write(root, "README.md", "# Changed commit\n");
  await commit();
  const changed = await packageClient({ root });
  expect(await fs.readFile(changed.archive)).not.toEqual(tar);
  expect(await fs.readFile(changed.zip)).not.toEqual(zip);
}, packageTestTimeout);

describe.skipIf(process.platform === 'win32')('Unix ZIP output links', () => {
  it("refuses unsafe ZIP outputs and output directories", async () => {
    const root = await createRepository();
    await expect(packageClient({ root, outputDir: "../outside" })).rejects.toThrow(/inside dist/);
    const packaged = await packageClient({ root });
    await fs.unlink(packaged.zip);
    await fs.symlink(path.join(root, "README.md"), packaged.zip);
    await expect(packageClient({ root })).rejects.toThrow(/non-regular package output/);
    expect(await fs.readFile(path.join(root, "README.md"), "utf8")).toBe("# Client package\n");
    await fs.unlink(packaged.zip);
    await fs.unlink(packaged.zipChecksum);
    await fs.symlink(path.join(root, "README.md"), packaged.zipChecksum);
    await expect(packageClient({ root })).rejects.toThrow(/non-regular package output/);
    await fs.unlink(packaged.zipChecksum);
    const info = packaged.checksum.replace(/\.sha256$/, '.info');
    await fs.unlink(info);
    await fs.symlink(path.join(root, 'README.md'), info);
    await expect(packageClient({ root })).rejects.toThrow(/non-regular package output/);
    await fs.symlink(root, path.join(root, "dist/linked"));
    await expect(packageClient({ root, outputDir: "dist/linked/output" })).rejects.toThrow(/real directory/);
  }, packageTestTimeout);

});

it("rejects ZIP64 inputs before reading their contents", async () => {
  const { writeClientZip } = await import("@/scripts/client-zip.mjs");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "campaign-client-limits-"));
  temporaryRoots.push(root);
  const readLargeBlob = async () => ({ size: 0x100000000, read: () => { throw new Error('Must not read ZIP64 content'); } });
  await expect(writeClientZip(path.join(root, "out.zip"), readLargeBlob,
    ["campaign-council/large.png"], "100644 blob abc\tlarge.png\0", "a".repeat(40)))
    .rejects.toThrow(/ZIP64/);
  await expect(writeClientZip(path.join(root, "out.zip"), readLargeBlob,
    Array.from({ length: 65534 }, (_, i) => `campaign-council/${i}.txt`), "", "a".repeat(40)))
    .rejects.toThrow(/65535 entries/);
});

const fixedEnv = { ...process.env, GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  GIT_AUTHOR_NAME: "Package Test", GIT_COMMITTER_NAME: "Package Test",
  GIT_AUTHOR_EMAIL: "package-test@localhost", GIT_COMMITTER_EMAIL: "package-test@localhost" };
const commitFixture = (root: string) => execFileAsync("git", ["-c", "commit.gpgsign=false", "commit", "-qam", "fixture"], { cwd: root, env: fixedEnv });

it("golden-hash fixture is portable across native platforms", async () => {
  const root = await createRepository();
  // A frozen copy of the install sources keeps these hashes independent of
  // later message or rule edits; refresh it only when the check generator's
  // output format changes (then update both hashes below).
  await fs.rm(path.join(root, "install"), { recursive: true, force: true });
  await fs.cp(path.resolve("tests/fixtures/golden-install"), path.join(root, "install"), { recursive: true });
  // Keep required Mac and Windows entries fixed too, independent of edits.
  // Adding required files (including landingBuild.ts and the Windows worker)
  // changes only the fixture content and therefore these hashes.
  for (const file of installerFiles) await write(root, file, "fixture\n");
  await write(root, "install/mac/bootstrap.sh", "CB_CHECK_SHA256='" + "0".repeat(64) + "'\nCB_INSTALL_SHA256='" + "0".repeat(64) + "'\n");
  await write(root, "INSTALL-WITH-CLAUDE.md", "<!-- BEGIN MAC ENTRY SHA256 -->\n<!-- END MAC ENTRY SHA256 -->\n");
  await buildMacEntry(root);
  await execFileAsync("git", ["config", "core.autocrlf", "true"], { cwd: root });
  await write(root, "שלום.txt", "portable content\n$Id$\n");
  await execFileAsync("git", ["add", "."], { cwd: root });
  // Rebuild a parentless commit with fixed metadata, independent of the initial fixture date.
  const { stdout: tree } = await execFileAsync("git", ["write-tree"], { cwd: root });
  const { stdout: commit } = await execFileAsync("git", ["commit-tree", tree.trim(), "-m", "golden fixture"], { cwd: root, env: fixedEnv });
  await execFileAsync("git", ["update-ref", "HEAD", commit.trim()], { cwd: root });
  const result = await packageClient({ root });
  const { gunzipSync } = await import("node:zlib");
  const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  const zipHash = digest(await fs.readFile(result.zip));
  const tarHash = digest(gunzipSync(await fs.readFile(result.archive)));
  // Includes required update.py, update.sh and predecessors.txt fixture bytes.
  // Archive cleanup removes the installer ignore source and strips its comments.
  expect({ zipHash, tarHash }).toEqual({
    zipHash: "ba49e5f95b25d9e84eacf9981a612c1e857ff1299dcf0e1b3a03647ed88124a6",
    tarHash: "49d2e6ec2b68475080b8f95cdf610815e844171503ef49778425236f857d3931",
  });
  expect(await fs.readFile(result.checksum.replace(/\.sha256$/, '.info'), 'utf8'))
    .toBe(`# tar ${tarHash}\n# zlib ${process.versions.zlib}\n`);
  try { await execFileAsync("unzip", ["-tq", result.zip]); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (process.env.PACKAGE_REPRO_ZIP) await fs.copyFile(result.zip, process.env.PACKAGE_REPRO_ZIP);
});

it.each(['bad:name.txt', 'bad*.txt', 'bad?.txt', 'bad".txt', 'bad<.txt', 'bad>.txt', 'bad|.txt', 'folder./x.txt', 'folder /x.txt',
  'COM¹.txt', 'LPT².md', 'COM³.txt', 'LPT¹.txt', 'LPT³.txt', 'CONIN$', 'CONOUT$.txt', 'CON .txt', 'CON  .txt', 'folder/COM¹/x.txt',
  ...['CON', 'PRN', 'AUX', 'NUL', ...Array.from({length: 9}, (_, i) => `COM${i+1}`), ...Array.from({length: 9}, (_, i) => `LPT${i+1}`)].flatMap(n => [n, n.toLowerCase()+'.txt']),
  'MANIFEST.sha256', 'manifest.SHA256/x'])('refuses non-portable tree name %s', name => {
  expect(() => validateGitTree(`100644 blob abc\t${name}\0`)).toThrow(/non-portable|reserved/);
});
it.each([['A/x.txt', 'a/y.txt'], ['A.txt', 'a.txt'], ['é/x.txt', 'e\u0301/y.txt'], ['A', 'a/x.txt']])('refuses normalized prefix collisions %s %s', (a, b) => {
  expect(() => validateGitTree(`100644 blob abc\t${a}\0` + `100644 blob def\t${b}\0`)).toThrow(/collision/);
});
it.each(['MANIFEST.sha256', 'manifest.SHA256/x'])('refuses committed manifest namespace %s', async name => {
  const root = await createRepository();
  await write(root, name, 'fixture\n');
  await execFileAsync('git', ['add', '.'], {cwd: root});
  await commitFixture(root);
  await expect(packageClient({root})).rejects.toThrow(/reserved/);
});
it('uses isolated Git and private Node extraction without invoking host tar', async () => {
  const root = await createRepository();
  const { pathToFileURL } = await import('node:url');
  const moduleUrl = pathToFileURL(path.resolve('scripts/package-client.mjs')).href;
  await execFileAsync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { promisify } from 'node:util';
    import fs from 'node:fs';
    import path from 'node:path';
    const original = promisify(childProcess.execFile);
    const originalSpawn = childProcess.spawn;
    const calls = [];
    let checkedContents = false;
    const inspectModes = directory => {
      if (process.platform !== 'win32') assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const target = path.join(directory, entry.name);
        if (entry.isDirectory()) inspectModes(target);
        else {
          assert.ok(entry.isFile());
          if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
        }
      }
    };
    const originalRm = fs.promises.rm;
    fs.promises.rm = async (target, ...args) => {
      const contents = path.join(target, 'contents');
      if (path.basename(target).startsWith('.package-') && fs.existsSync(contents)) {
        inspectModes(contents);
        checkedContents = true;
      }
      return originalRm(target, ...args);
    };
    const inspect = (file, args, options) => {
      assert.ok(!/^tar(?:[.]exe)?$/i.test(path.basename(file)), 'Must not invoke host tar');
      if (path.basename(file) === 'git') {
        const values = [...args, ...Object.values(options.env)];
        for (const value of values) {
          assert.ok(!value.includes('/dev/null'), value);
          assert.ok(!value.includes(String.fromCharCode(92, 92, 46, 92) + 'nul'), value);
        }
        const attribute = args.find(value => value.startsWith('core.attributesFile='));
        if (attribute) {
          const empty = attribute.slice('core.attributesFile='.length);
          assert.equal(options.env.GIT_CONFIG_GLOBAL, empty);
          assert.equal(options.env.GIT_CONFIG_NOSYSTEM, '1');
          assert.equal(fs.readFileSync(empty).length, 0);
          assert.equal(path.dirname(path.dirname(empty)), path.join(process.argv[1], 'dist'));
          assert.ok(path.basename(path.dirname(empty)).startsWith('.package-'));
          if (process.platform !== 'win32') assert.equal(fs.statSync(empty).mode & 0o777, 0o600);
          calls.push({ empty, args });
          if (args.includes('cat-file')) assert.equal(fs.existsSync(path.join(path.dirname(empty), 'contents')), false);
        }
      }
    };
    childProcess.execFile = Object.assign(function () {}, {
      [promisify.custom]: (file, args, options) => {
        inspect(file, args, options);
        return original(file, args, options);
      }
    });
    childProcess.spawn = (file, args, options) => {
      inspect(file, args, options);
      return originalSpawn(file, args, options);
    };
    syncBuiltinESMExports();
    const { packageClient } = await import(${JSON.stringify(moduleUrl)});
    await packageClient({ root: process.argv[1] });
    assert.equal(checkedContents, true);
    assert.equal(calls.length, 3);
    assert.ok(calls.some(call => call.args.includes('archive')));
    assert.ok(calls.some(call => call.args.includes('check-attr')));
    assert.ok(calls.some(call => call.args.includes('cat-file')));
    assert.equal(new Set(calls.map(call => call.empty)).size, 1);
    assert.ok(!fs.existsSync(calls[0].empty));
  `, root]);
});

it('privacy scans UTF-8 archive entries before publishing outputs', async () => {
  const root = await createRepository();
  await write(root, 'שלום.txt', ['/', 'Users', '/', 'someone'].join(''));
  await execFileAsync('git', ['add', '.'], { cwd: root });
  await commitFixture(root);
  await expect(packageClient({ root })).rejects.toThrow(/developer home path/);
  expect(await fs.readdir(path.join(root, 'dist'))).toEqual([]);
});

function tarMembers(tar: Buffer) {
  const members: { offset: number; header: Buffer; name: string; size: number }[] = [];
  for (let offset = 0; tar[offset];) {
    const header = tar.subarray(offset, offset + 512);
    const name = header.subarray(0, 100).toString("utf8").replace(/\0[\s\S]*$/, "");
    const size = Number.parseInt(header.subarray(124, 136).toString("ascii"), 8);
    members.push({ offset, header, name, size });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return members;
}

function updateTarChecksum(header: Buffer) {
  header.fill(32, 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(sum.toString(8).padStart(7, "0") + "\0", 148, "ascii");
}

async function refuseChangedTar(root: string, change: (tar: Buffer) => Buffer, reason: RegExp) {
  const chmod = fs.chmod.bind(fs);
  let changed = false;
  const mutate = vi.spyOn(fs, "chmod").mockImplementation(async (target, mode) => {
    await chmod(target, mode);
    if (String(target).endsWith(".tar")) {
      await fs.writeFile(target, change(await fs.readFile(target)));
      changed = true;
    }
  });
  const mkdir = vi.spyOn(fs, "mkdir");
  try {
    await expect(packageClient({ root })).rejects.toThrow(reason);
    expect(changed).toBe(true);
    expect(mkdir.mock.calls.some(([target]) => String(target).split(path.sep).includes("contents"))).toBe(false);
    expect(await fs.readdir(path.join(root, "dist"))).toEqual([]);
  } finally {
    mutate.mockRestore();
    mkdir.mockRestore();
  }
}

it.each(["CON/", "a.txt./", "unused/", "config/stand/"])("refuses unneeded tar directory %s before any extraction mkdir", async name => {
  const root = await createRepository();
  await refuseChangedTar(root, tar => {
    const directory = tarMembers(tar).find(member => member.name === "campaign-council/")!;
    const header = Buffer.from(directory.header);
    header.fill(0, 0, 100);
    header.write("campaign-council/" + name, 0, 100, "utf8");
    updateTarChecksum(header);
    return Buffer.concat([tar.subarray(0, directory.offset), header, tar.subarray(directory.offset)]);
  }, /directory.*Git tree/i);
});

it.each([false, true])("refuses a tar executable bit differing from Git (Git executable: %s)", async executable => {
  const root = await createRepository();
  if (executable) {
    await fs.chmod(path.join(root, "setup.sh"), 0o755);
    await execFileAsync("git", ["update-index", "--chmod=+x", "setup.sh"], { cwd: root });
    await commitFixture(root);
  }
  await refuseChangedTar(root, tar => {
    const entry = tarMembers(tar).find(member => member.name === "campaign-council/setup.sh")!;
    entry.header.write(executable ? "0000644\0" : "0000645\0", 100, "ascii");
    updateTarChecksum(entry.header);
    return tar;
  }, /executable.*Git/i);
});

it("refuses a tar global comment differing from the packaged commit", async () => {
  const root = await createRepository();
  await refuseChangedTar(root, tar => {
    const global = tarMembers(tar)[0];
    expect(global.header[156]).toBe("g".charCodeAt(0));
    const body = tar.subarray(global.offset + 512, global.offset + 512 + global.size);
    const start = body.indexOf("comment=") + "comment=".length;
    body[start] = body[start] === 97 ? 98 : 97;
    return tar;
  }, /commit/i);
});

it("refuses matching tar mtimes that differ from Git before scanning a privacy marker", async () => {
  const root = await createRepository();
  await refuseChangedTar(root, tar => {
    const members = tarMembers(tar);
    const timestamp = parseInt(members[0].header.subarray(136, 148).toString(), 8) + 1;
    for (const { header } of members) {
      header.write(timestamp.toString(8).padStart(11, "0") + "\0", 136, "ascii");
      updateTarChecksum(header);
    }
    const entry = members.find(member => member.name === "campaign-council/README.md")!;
    const marker = ["", "Users", "someone"].join("/");
    expect(entry.size).toBeGreaterThanOrEqual(marker.length);
    tar.write(marker, entry.offset + 512, "ascii");
    return tar;
  }, /mtime.*Git commit/i);
});

it("refuses an NFD tar spelling of an exact NFC Git filename", async () => {
  const root = await createRepository();
  await write(root, "é.txt", "normalization fixture\n");
  await execFileAsync("git", ["-c", "core.precomposeunicode=true", "add", "."], { cwd: root });
  await commitFixture(root);
  const { stdout } = await execFileAsync("git", ["ls-tree", "-rz", "--name-only", "HEAD"], { cwd: root });
  expect(stdout.split("\0")).toContain("é.txt");
  await refuseChangedTar(root, tar => {
    const entry = tarMembers(tar).find(member => member.name === "campaign-council/é.txt")!;
    expect(entry).toBeDefined();
    entry.header.fill(0, 0, 100);
    entry.header.write("campaign-council/e\u0301.txt", 0, 100, "utf8");
    updateTarChecksum(entry.header);
    return tar;
  }, /file set.*Git tree/i);
});

it("refuses oversized compressed input before reading the archive into memory", async () => {
  const root = await createRepository();
  const unlink = fs.unlink.bind(fs);
  let changed = false;
  const mutate = vi.spyOn(fs, "unlink").mockImplementation(async target => {
    if (String(target).endsWith(".tar")) {
      await fs.truncate(String(target) + ".gz", 64 * 1024 * 1024 + 1);
      changed = true;
    }
    await unlink(target);
  });
  const readFile = vi.spyOn(fs, "readFile");
  try {
    await expect(packageClient({ root })).rejects.toThrow(/compressed.*exceeds.*limit/i);
    expect(changed).toBe(true);
    expect(readFile.mock.calls.some(([target]) => String(target).endsWith(".tar.gz"))).toBe(false);
    expect(await fs.readdir(path.join(root, "dist"))).toEqual([]);
  } finally {
    mutate.mockRestore();
    readFile.mockRestore();
  }
});

it('isolates conflicting archive config and global attributes, rejects info attributes', async () => {
  const root = await createRepository();
  await write(root, 'identity.txt', '$Id$\n');
  await execFileAsync('git', ['add', '.'], {cwd: root});
  await commitFixture(root);
  const first = await packageClient({root});
  const bytes = await fs.readFile(first.zip);
  const tar = await fs.readFile(first.archive);
  await execFileAsync('git', ['config', 'tar.umask', '077'], {cwd: root});
  const attrs = path.join(root, '.git', 'global-attributes');
  await fs.writeFile(attrs, 'README.md export-ignore\n*.txt ident\n');
  await execFileAsync('git', ['config', 'core.attributesFile', attrs], {cwd: root});
  const globalConfig = path.join(root, '.git', 'global-config');
  await execFileAsync('git', ['config', '--file', globalConfig, 'core.attributesFile', attrs]);
  const { pathToFileURL } = await import('node:url');
  const moduleUrl = pathToFileURL(path.resolve('scripts/package-client.mjs')).href;
  const child = await execFileAsync(process.execPath, ['--input-type=module', '-e', `
    import { packageClient } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify(await packageClient({root: process.argv[1], outputDir: 'dist/..cache'})));
  `, root], {env: {...process.env, GIT_CONFIG_GLOBAL: globalConfig}});
  const next = JSON.parse(child.stdout);
  expect(await fs.readFile(next.zip)).toEqual(bytes);
  expect(await fs.readFile(next.archive)).toEqual(tar);
  await fs.writeFile(path.join(root, '.git', 'info', 'attributes'), '# local override\n');
  await expect(packageClient({root})).rejects.toThrow(/info.*attributes/);
}, packageTestTimeout);
it('honors a committed export-ignore and leaves the file out of both outputs', async () => {
  const root = await createRepository();
  await write(root, 'private-notes.txt', 'planning only\n');
  await write(root, '.gitattributes', '/private-notes.txt export-ignore\n');
  await execFileAsync('git', ['add', '.'], {cwd: root});
  await commitFixture(root);
  const result = await packageClient({root});
  const {stdout: tarList} = await execFileAsync('tar', ['-tzf', result.archive]);
  expect(tarList).not.toContain('private-notes.txt');
  const {stdout: zipList} = await execFileAsync('python3', ['-I', '-c', 'import sys, zipfile; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))', result.zip]);
  expect(zipList).toContain('campaign-council/.gitattributes');
  expect(zipList).not.toContain('private-notes.txt');
}, packageTestTimeout);
it.each(['export-subst', 'ident'])('refuses archive transformations from %s', async attribute => {
  const root = await createRepository();
  await write(root, 'extra.txt', '$Format:%H$\n$Id: expanded $\n');
  await write(root, '.gitattributes', `extra.txt ${attribute}\n`);
  await execFileAsync('git', ['add', '.'], {cwd: root});
  await commitFixture(root);
  await expect(packageClient({root})).rejects.toThrow(/Git tree|Git blob/);
});

it('allows filter=changed without a configured driver', async () => {
  const root = await createRepository();
  await write(root, 'extra.txt', 'a portable value\n');
  await write(root, '.gitattributes', 'extra.txt filter=changed\n');
  await execFileAsync('git', ['add', '.'], { cwd: root });
  await commitFixture(root);
  await expect(packageClient({ root })).resolves.toHaveProperty('zip');
});

it('refuses filter=changed when its configured smudge driver changes Git blob bytes', async () => {
  const root = await createRepository();
  await write(root, 'extra.txt', 'a portable value\n');
  await write(root, '.gitattributes', 'extra.txt filter=changed\n');
  await execFileAsync('git', ['add', '.'], { cwd: root });
  await commitFixture(root);
  await execFileAsync('git', ['config', 'filter.changed.smudge', 'sed s/a/Q/g'], { cwd: root });
  await expect(packageClient({ root })).rejects.toThrow(/Git blob/);
});

it('ignores blob replacements in both outputs and verifies the real Git blob', async () => {
  const root = await createRepository();
  const first = await packageClient({ root });
  const tar = await fs.readFile(first.archive);
  const zip = await fs.readFile(first.zip);
  const { stdout: oid } = await execFileAsync('git', ['rev-parse', 'HEAD:README.md'], { cwd: root });
  const replacement = path.join(root, '.git', 'replacement.txt');
  await fs.writeFile(replacement, 'replacement content\n');
  const { stdout: replaced } = await execFileAsync('git', ['hash-object', '-w', replacement], { cwd: root });
  await execFileAsync('git', ['replace', oid.trim(), replaced.trim()], { cwd: root });
  expect((await execFileAsync('git', ['show', 'HEAD:README.md'], { cwd: root })).stdout).toBe('replacement content\n');
  const second = await packageClient({ root });
  expect(await fs.readFile(second.archive)).toEqual(tar);
  expect(await fs.readFile(second.zip)).toEqual(zip);
  await execFileAsync('python3', ['-I', '-c', `
import subprocess, sys, tarfile, zipfile
real = subprocess.check_output(['git', '--no-replace-objects', 'cat-file', 'blob', sys.argv[4]], cwd=sys.argv[3])
with tarfile.open(sys.argv[1]) as t, zipfile.ZipFile(sys.argv[2]) as z:
    assert t.extractfile('campaign-council/README.md').read() == real
    assert z.read('campaign-council/README.md') == real
`, second.archive, second.zip, root, oid.trim()]);
}, packageTestTimeout);

it('export-ignore on a committed directory excludes every descendant', async () => {
  const root = await createRepository();
  await write(root, 'docs/example.md', 'internal planning\n');
  await write(root, 'docs/a/b.md', 'nested planning\n');
  await write(root, '.gitattributes', '/docs export-ignore\n');
  await execFileAsync('git', ['add', '.'], { cwd: root });
  await commitFixture(root);
  const result = await packageClient({ root });
  await execFileAsync('python3', ['-I', '-c', `
import sys, tarfile, zipfile
with tarfile.open(sys.argv[1]) as t, zipfile.ZipFile(sys.argv[2]) as z:
    assert not any(n.startswith('campaign-council/docs') for n in t.getnames() + z.namelist())
    assert b'docs/' not in z.read('campaign-council/MANIFEST.sha256')
`, result.archive, result.zip]);
});

it('reads committed attributes despite GIT_ATTR_SOURCE and attr.tree overrides', async () => {
  const root = await createRepository();
  await write(root, 'private-notes.txt', 'planning only\n');
  await write(root, '.gitattributes', '/README.md export-ignore\n');
  await execFileAsync('git', ['add', '.'], { cwd: root });
  await commitFixture(root);
  const { stdout: oldCommit } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: root });
  await write(root, '.gitattributes', '/private-notes.txt export-ignore\n');
  await commitFixture(root);
  const first = await packageClient({ root });
  const tar = await fs.readFile(first.archive);
  const zip = await fs.readFile(first.zip);
  await execFileAsync('git', ['config', 'attr.tree', oldCommit.trim()], { cwd: root });
  const { pathToFileURL } = await import('node:url');
  const moduleUrl = pathToFileURL(path.resolve('scripts/package-client.mjs')).href;
  const child = await execFileAsync(process.execPath, ['--input-type=module', '-e', `
    import { packageClient } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify(await packageClient({ root: process.argv[1] })));
  `, root], { env: { ...process.env, GIT_ATTR_SOURCE: oldCommit.trim() } });
  const second = JSON.parse(child.stdout);
  expect(await fs.readFile(second.archive)).toEqual(tar);
  expect(await fs.readFile(second.zip)).toEqual(zip);
});

it('ignores caller GIT_* variables that add configuration or redirect the repository', async () => {
  const root = await createRepository();
  const first = await packageClient({ root });
  const tar = await fs.readFile(first.archive);
  const zip = await fs.readFile(first.zip);
  const other = await createRepository();
  await write(other, 'other-only.txt', 'not this checkout\n');
  await execFileAsync('git', ['add', '.'], { cwd: other });
  await commitFixture(other);
  const marker = path.join(os.tmpdir(), `campaign-gitenv-marker-${process.pid}-${Date.now()}`);
  const hook = path.join(other, 'fsmonitor-hook.sh');
  await fs.writeFile(hook, `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
  const { pathToFileURL } = await import('node:url');
  const moduleUrl = pathToFileURL(path.resolve('scripts/package-client.mjs')).href;
  const child = await execFileAsync(process.execPath, ['--input-type=module', '-e', `
    import { packageClient } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify(await packageClient({ root: process.argv[1], outputDir: 'dist/env' })));
  `, root], { env: {
    ...process.env,
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: hook,
    GIT_CONFIG_PARAMETERS: `'core.fsmonitor'='${hook}'`,
    GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other,
    GIT_INDEX_FILE: path.join(other, '.git', 'index'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(other, '.git', 'objects'),
  } });
  const second = JSON.parse(child.stdout);
  expect(await fs.readFile(second.archive)).toEqual(tar);
  expect(await fs.readFile(second.zip)).toEqual(zip);
  await expect(fs.access(marker)).rejects.toThrow();
});

it('packagerGitEnvironment drops every GIT_ name in any case and keeps the rest', async () => {
  const { packagerGitEnvironment } = await import('@/scripts/package-client.mjs');
  const kept = packagerGitEnvironment({ PATH: "/bin", git_dir: "/x", Git_Config_Count: "1", GIT_CONFIG_KEY_0: "a", HOME: "/h", NOT_GIT_DIR: "y" } as unknown as NodeJS.ProcessEnv);
  expect(kept).toEqual({ PATH: '/bin', HOME: '/h', NOT_GIT_DIR: 'y' });
  expect(Object.isFrozen(kept)).toBe(true);
});

it('accepts a clean CRLF checkout while packaging the unchanged LF Git blobs', async () => {
  const root = await createRepository();
  const first = await packageClient({ root });
  const tar = await fs.readFile(first.archive);
  const zip = await fs.readFile(first.zip);
  await execFileAsync('git', ['config', 'core.autocrlf', 'true'], { cwd: root });
  await fs.unlink(path.join(root, 'README.md'));
  await execFileAsync('git', ['checkout-index', 'README.md'], { cwd: root });
  expect(await fs.readFile(path.join(root, 'README.md'), 'utf8')).toBe('# Client package\r\n');
  await execFileAsync('git', ['add', 'README.md'], { cwd: root });
  expect((await execFileAsync('git', ['status', '--porcelain'], { cwd: root })).stdout).toBe('');
  const second = await packageClient({ root });
  expect(await fs.readFile(second.archive)).toEqual(tar);
  expect(await fs.readFile(second.zip)).toEqual(zip);
});

it('packages more than 16 MiB of aggregate Git blobs without truncation', async () => {
  const root = await createRepository();
  const binary = Buffer.from(Array.from({ length: 400 * 1024 }, (_, index) => index % 256));
  for (let index = 0; index < 50; index++) {
    await write(root, `assets/large-${index}.png`, Buffer.concat([Buffer.from(`file ${index}\n`), binary]));
  }
  await execFileAsync('git', ['add', '.'], { cwd: root });
  await commitFixture(root);
  const result = await packageClient({ root });
  await execFileAsync('python3', ['-I', '-c', `
import hashlib, sys, tarfile, zipfile
with tarfile.open(sys.argv[1]) as t, zipfile.ZipFile(sys.argv[2]) as z:
    assert z.testzip() is None
    manifest = z.read('campaign-council/MANIFEST.sha256').decode()
    total = 0
    for i in range(50):
        relative = f'assets/large-{i}.png'
        name = 'campaign-council/' + relative
        data = f'file {i}\\n'.encode() + bytes(range(256)) * 1600
        assert z.read(name) == t.extractfile(name).read() == data
        assert hashlib.sha256(data).hexdigest() + '  ' + relative + '\\n' in manifest
        total += len(data)
    assert total > 16 * 1024 * 1024
`, result.archive, result.zip]);
}, packageTestTimeout);

it('pins Node and manual native reproduction workflow', async () => {
  expect((await fs.readFile('.nvmrc', 'utf8')).trim()).toBe('24.13.0');
  const workflow = await fs.readFile('.github/workflows/package-repro.yml', 'utf8');
  const client = await fs.readFile('.github/workflows/client-checks.yml', 'utf8');
  expect(client).toContain('node-version-file: .nvmrc');
  for (const value of ['workflow_dispatch:', 'contents: read', 'macos-15', 'ubuntu-24.04', 'windows-latest',
    'node-version-file: .nvmrc', '-t golden-hash', 'shell: powershell', 'shell: pwsh']) expect(workflow).toContain(value);
  for (const action of workflow.matchAll(/uses: (actions\/[^\s]+)/g)) expect(client).toContain(action[1]);
});

it.each(['.nvmrc', 'scripts/ci-package-windows.ps1', 'install/lib/ops.pl'])('privacy scans shipped configuration and scripts: %s', async name => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'campaign-client-scan-'));
  temporaryRoots.push(root);
  await write(root, name, '24.13.0\n');
  await expect(validateClientArchiveContents(root)).resolves.toBeUndefined();
  await write(root, name, ['/', 'Users', '/', 'someone'].join(''));
  await expect(validateClientArchiveContents(root)).rejects.toThrow(/developer home path/);
});

describe.skipIf(process.platform === 'win32')('extracted skill with local dependency link', () => {
  it.each([false, true])('transforms archive skill paths with folder parity and passes the extracted skill suite (retained client file: %s)', async retainedClientFile => {
    const root = await createRepository();
    if (retainedClientFile) await write(root, 'client/keep.txt', 'retained client file\n');
    const skillSource = await fs.access('client/claude-skill/campaign-board').then(
      () => 'client/claude-skill/campaign-board', () => '.claude/skills/campaign-board');
    for (const file of ['SKILL.md', 'fixes.md', 'messages-he.md'])
      await write(root, 'client/claude-skill/campaign-board/' + file,
        await fs.readFile(path.resolve(skillSource, file)));
    for (const file of ['board.sh', 'guides/stuck.md', 'scripts/doctor.mjs', 'tests/install/mac-skill.test.ts',
      'tsconfig.json', 'vitest.config.mts',
      'scripts/package-client.mjs', 'scripts/client-zip.mjs', 'scripts/build-check-files.mjs',
      'scripts/build-mac-entry.mjs', 'scripts/release-git.mjs']) await write(root, file, await fs.readFile(file));
    await execFileAsync('git', ['add', '.'], { cwd: root });
    await commitFixture(root);
    const result = await packageClient({ root });
    const extracted = path.join(root, 'extracted');
    await fs.mkdir(extracted);
    await execFileAsync('python3', ['-I', '-c', `
import sys, tarfile, zipfile, pathlib
with tarfile.open(sys.argv[1]) as t, zipfile.ZipFile(sys.argv[2]) as z:
    tar_dirs = {m.name.rstrip('/') for m in t.getmembers() if m.isdir()}
    zip_dirs = {str(parent) for name in z.namelist() for parent in pathlib.PurePosixPath(name).parents if str(parent) != '.'}
    assert tar_dirs <= zip_dirs, (tar_dirs - zip_dirs)
    assert ('campaign-council/client' in tar_dirs) == (sys.argv[5] == 'true')
    # Destination directories are intentionally implicit in both archives.
    for name in ['.claude', '.claude/skills', '.claude/skills/campaign-board']:
        assert 'campaign-council/' + name not in tar_dirs
    for names, read in [(t.getnames(), lambda n: t.extractfile(n).read()), (z.namelist(), z.read)]:
        assert not any(n.startswith('campaign-council/client/claude-skill/') for n in names)
        assert 'campaign-council/client/gitignore.install.txt' not in names
        for file in ['SKILL.md', 'fixes.md', 'messages-he.md']:
            assert read('campaign-council/.claude/skills/campaign-board/' + file) == (pathlib.Path(sys.argv[3]) / 'client/claude-skill/campaign-board' / file).read_bytes()
        assert read('campaign-council/.gitignore') == b'/dist\\n/AGENTS.md\\n/CLAUDE.md\\n/.claude/settings.local.json\\n'
    if hasattr(tarfile, 'data_filter'):
        t.extractall(sys.argv[4], filter='data')
    else:
        destination = pathlib.Path(sys.argv[4]).resolve()
        def inside(name):
            resolved = (destination / name).resolve()
            return resolved == destination or destination in resolved.parents
        for member in t.getmembers():
            name = pathlib.PurePosixPath(member.name)
            assert not name.is_absolute() and '..' not in name.parts
            assert inside(name) and (member.isfile() or member.isdir() or member.issym() or member.islnk())
            if member.issym() or member.islnk():
                link = pathlib.PurePosixPath(member.linkname)
                assert not link.is_absolute() and '..' not in link.parts
                target = name.parent / link if member.issym() else link
                assert inside(target)
        t.extractall(sys.argv[4])
    zip_root = pathlib.Path(sys.argv[4] + '-zip')
    z.extractall(zip_root)
    folders = lambda root: {str(p.relative_to(root)) for p in root.rglob('*') if p.is_dir()}
    assert folders(pathlib.Path(sys.argv[4])) == folders(zip_root)
`, result.archive, result.zip, root, extracted, String(retainedClientFile)]);
    const packagedRoot = path.join(extracted, 'campaign-council');
    await fs.symlink(path.resolve('node_modules'), path.join(packagedRoot, 'node_modules'), 'dir');
    const tested = await execFileAsync(process.execPath, [path.resolve('node_modules/vitest/vitest.mjs'),
      'run', 'tests/install/mac-skill.test.ts', '--maxWorkers=1'], { cwd: packagedRoot });
    expect(tested.stdout).toMatch(/1 passed/);
  }, 120_000);
});

it('uses full ustar and PAX paths and refuses prefixed transformed entries', async () => {
  const root = await createRepository();
  // A name tail resembling a skill must not rename an unrelated prefixed entry.
  const nested = 'nested/'.repeat(12) + 'client/claude-skill/campaign-board/SKILL.md';
  const long = 'long/'.repeat(60) + 'client/claude-skill/campaign-board/SKILL.md';
  await write(root, nested, 'nested skill text\n');
  await write(root, long, 'PAX skill text\n');
  await execFileAsync('git', ['add', '.'], { cwd: root });
  await commitFixture(root);
  const result = await packageClient({ root });
  await execFileAsync('python3', ['-I', '-c', `
import sys, tarfile, zipfile
with tarfile.open(sys.argv[1]) as t, zipfile.ZipFile(sys.argv[2]) as z:
    for name, text in [(sys.argv[3], b'nested skill text\\n'), (sys.argv[4], b'PAX skill text\\n')]:
        full = 'campaign-council/' + name
        assert t.extractfile(full).read() == z.read(full) == text
`, result.archive, result.zip, nested, long]);
  const header = Buffer.alloc(512);
  header.write('SKILL.md');
  header.write('00000000000\0', 124, 'ascii');
  header[156] = 48;
  header.write('campaign-council/client/claude-skill/campaign-board', 345);
  const entries = [
    { path: 'campaign-council/.gitignore', bytes: Buffer.from('/dist\n') },
    { path: 'campaign-council/client/gitignore.install.txt', bytes: Buffer.from('/AGENTS.md\n') },
  ];
  expect(() => transformClientTar(Buffer.concat([header, Buffer.alloc(1024)]), entries)).toThrow(/prefix/);
  const paxPath = 'campaign-council/client/claude-skill/campaign-board/SKILL.md';
  const record = `path=${paxPath}\n`;
  let length = Buffer.byteLength(record) + 2;
  while (length !== Buffer.byteLength(`${length} ${record}`)) length = Buffer.byteLength(`${length} ${record}`);
  const pax = Buffer.from(`${length} ${record}`);
  const extension = Buffer.alloc(512);
  extension.write('a'.repeat(40) + '.paxheader');
  extension.write(pax.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
  extension[156] = 120;
  header.fill(0, 345, 500);
  header.fill(0, 0, 100);
  header.write('a'.repeat(40) + '.data');
  const transformed = transformClientTar(Buffer.concat([extension, pax, Buffer.alloc(512 - pax.length), header, Buffer.alloc(1024)]), entries);
  expect(transformed.subarray(0, 100).toString('utf8').replace(/\0[\s\S]*$/, ''))
    .toBe('campaign-council/.claude/skills/campaign-board/SKILL.md');
  expect(transformed.includes(Buffer.from('.paxheader'))).toBe(false);
});

it('rejects a case collision introduced by archive-only skill relocation', async () => {
  const root = await createRepository();
  await write(root, '.CLAUDE/other.md', 'unrelated settings\n');
  await execFileAsync('git', ['add', '.'], { cwd: root });
  await commitFixture(root);
  await expect(packageClient({ root })).rejects.toThrow(/collision/);
});

it('ships the Windows release tools and workflow through the privacy scanner', async () => {
  const root = await createRepository();
  const files = [
    'scripts/release-windows.mjs',
    'scripts/ci-windows-install.mjs',
    'scripts/ci-windows-filter.mjs',
    'tests/scripts/ci-windows-filter.test.ts',
    '.github/workflows/windows-install-filter.yml',
    'scripts/ci-windows-a2-probe.mjs',
    'scripts/ci-windows-install-a2.mjs',
    'tests/scripts/ci-windows-install-a2.test.ts',
    '.github/workflows/windows-install-a2.yml',
    '.github/workflows/windows-install.yml',
    '.github/workflows/windows-a2-probe.yml',
    'scripts/release-git.mjs',
    'scripts/release-verify-download.sh',
    'scripts/package-client.mjs',
    'scripts/client-zip.mjs',
    '.github/workflows/windows-release-check.yml',
    'tests/scripts/release-windows.test.ts',
    'tests/scripts/release-fixture.ts',
    'tests/install/release-verify-download.test.ts',
  ];
  for (const file of files) await write(root, file, await fs.readFile(file));
  await execFileAsync('git', ['add', '.'], { cwd: root });
  await execFileAsync('git', ['-c', 'user.name=Package Test', '-c', 'user.email=package-test@localhost', 'commit', '-qm', 'release tools'], { cwd: root });
  const result = await packageClient({ root });
  const { stdout } = await execFileAsync('tar', ['-tzf', result.archive]);
  for (const file of files) expect(stdout.split('\n')).toContain('campaign-council/' + file);
}, packageTestTimeout);
