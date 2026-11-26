import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildAssetSandboxSettings } from "@/orchestrator/runStage5Assets";
import { installerSandboxReads } from "@/orchestrator/installerSandboxReads";

let home: string;
let venv: string;
const managed = ".campaign-board/tools/python/cpython-3.12";
function directory(relative: string) {
  const target = path.join(home, relative);
  fs.mkdirSync(target, { recursive: true });
  return target;
}
function reads(pythonRoot?: string) {
  const settings = buildAssetSandboxSettings({ assetsDir: "/safe/assets", profileLandingWorkspace: "/safe/landing", allowedDomains: [], pythonRoot });
  return (settings as { sandbox: { filesystem: { allowRead: string[] } } }).sandbox.filesystem.allowRead;
}
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "installer-sandbox-")));
  vi.spyOn(os, "homedir").mockReturnValue(home);
  vi.stubEnv("SSL_CERT_FILE", undefined);
  vi.stubEnv("NODE_EXTRA_CA_CERTS", undefined);
  venv = directory(".campaign-council-venv");
  directory(`${managed}/bin`);
  directory(".local/share/uv/python/cpython-3.12/bin");
  directory("private/bin");
  directory(".campaign-board/ca");
  fs.writeFileSync(path.join(home, ".campaign-board/ca/root.pem"), "CA");
  fs.writeFileSync(path.join(home, "private/secret.pem"), "private");
  fs.symlinkSync(path.join(home, "private/bin"), path.join(home, managed, "escape"));
  fs.symlinkSync(path.join(home, "private/secret.pem"), path.join(home, ".campaign-board/ca/escape.pem"));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

it.each([
  [managed + "/bin", managed],
  [".local/share/uv/python/cpython-3.12/bin", ".local/share/uv/python/cpython-3.12"],
  [managed + "/bin/../bin", managed],
  [managed + "/escape", undefined],
  ["private/bin", undefined], [".campaign-board/tools/python", undefined],
  [".campaign-board/tools/python/../../..", undefined],
  [".campaign-board/tools/python/../../ca", undefined],
  ["missing/bin", undefined], [".", undefined],
  ["RELATIVE/bin", undefined], ["/usr/bin", undefined],
])("allows only a managed Python install from home = %s", (candidate, expected) => {
  const configured = candidate.startsWith("RELATIVE") || path.isAbsolute(candidate) ? candidate : path.join(home, candidate);
  const baseline = reads(venv);
  fs.writeFileSync(path.join(venv, "pyvenv.cfg"), `include-system-site-packages = false\nhome = ${configured}\n`);
  expect(reads(venv).filter(entry => !baseline.includes(entry))).toEqual(expected ? [path.join(home, expected)] : []);
});

it.each(["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"])("scopes %s to one real CA file", (key) => {
  const baseline = reads();
  for (const [candidate, expected] of [
    [".campaign-board/ca/root.pem", ".campaign-board/ca/root.pem"],
    [".campaign-board/ca/../ca/root.pem", ".campaign-board/ca/root.pem"],
    [".campaign-board/ca/escape.pem", undefined],
    [".campaign-board/ca/../../private/secret.pem", undefined],
    [".campaign-board/ca/missing.pem", undefined],
    [".campaign-board/ca", undefined], ["private/secret.pem", undefined],
    ["RELATIVE/root.pem", undefined], ["/etc/hosts", undefined],
  ]) {
    vi.stubEnv(key, candidate!.startsWith("RELATIVE") || path.isAbsolute(candidate!) ? candidate : path.join(home, candidate!));
    expect(reads().filter(entry => !baseline.includes(entry))).toEqual(expected ? [path.join(home, expected)] : []);
  }
});

it("does not trust a managed directory symlink pointing elsewhere under home", () => {
  fs.rmSync(path.join(home, ".campaign-board/ca"), { recursive: true });
  fs.symlinkSync(path.join(home, "private"), path.join(home, ".campaign-board/ca"));
  vi.stubEnv("SSL_CERT_FILE", path.join(home, ".campaign-board/ca/secret.pem"));
  expect(reads()).not.toContain(path.join(home, "private/secret.pem"));
});

it("does not add installer reads with absent config and unset variables", () => {
  expect(reads().filter(entry => entry.startsWith(home))).toEqual(process.platform === "darwin" ? [path.join(home, "Library/Caches/ms-playwright")] : []);
  expect(reads(venv)).toEqual([...reads().filter(entry => !entry.endsWith("ms-playwright")), venv, ...reads().filter(entry => entry.endsWith("ms-playwright"))]);
});

it.each(["**", "?", "[", "]", "{", "}"])("rejects literal sandbox glob characters in grants: %s", name => {
  const bin = directory(`.campaign-board/tools/python/${name}/bin`);
  fs.writeFileSync(path.join(venv, "pyvenv.cfg"), `home = ${bin}\n`);
  const ca = path.join(home, ".campaign-board/ca", name);
  fs.writeFileSync(ca, "CA");
  vi.stubEnv("SSL_CERT_FILE", ca);
  expect(installerSandboxReads(venv)).toEqual([]);
});

it("rejects glob characters in ancestors of both grants", () => {
  const nestedHome = directory("home[1]");
  fs.mkdirSync(path.join(nestedHome, managed, "bin"), { recursive: true });
  fs.mkdirSync(path.join(nestedHome, ".campaign-board/ca"), { recursive: true });
  const ca = path.join(nestedHome, ".campaign-board/ca/root.pem");
  fs.writeFileSync(ca, "CA");
  fs.writeFileSync(path.join(venv, "pyvenv.cfg"), `home = ${path.join(nestedHome, managed, "bin")}\n`);
  vi.spyOn(os, "homedir").mockReturnValue(nestedHome);
  vi.stubEnv("SSL_CERT_FILE", ca);
  expect(installerSandboxReads(venv)).toEqual([]);
});

it.each([".campaign-board/ca", ".campaign-board/tools/python", ".campaign-board/tools", ".campaign-board"])("rejects an ancestor replaced after realpath: %s", ancestor => {
  const ca = path.join(home, ".campaign-board/ca/root.pem");
  const bin = path.join(home, managed, "bin");
  const target = ancestor.endsWith("ca") ? ca : bin;
  if (target === ca) vi.stubEnv("SSL_CERT_FILE", ca);
  else fs.writeFileSync(path.join(venv, "pyvenv.cfg"), `home = ${bin}\n`);
  const realpath = fs.realpathSync;
  let swapped = false;
  vi.spyOn(fs, "realpathSync").mockImplementation((...args) => {
    const result = realpath(...args);
    if (String(args[0]) === target && !swapped) {
      swapped = true;
      const source = path.join(home, ancestor);
      const replacement = path.join(home, "replacement");
      fs.renameSync(source, replacement);
      fs.symlinkSync(replacement, source);
    }
    return result;
  });
  expect(installerSandboxReads(venv)).toEqual([]);
  expect(swapped).toBe(true);
});

it("rejects a symlinked CA ancestor even when its target remains inside the CA root", () => {
  const real = directory(".campaign-board/ca/real");
  fs.writeFileSync(path.join(real, "root.pem"), "CA");
  fs.symlinkSync(real, path.join(home, ".campaign-board/ca/link"));
  vi.stubEnv("SSL_CERT_FILE", path.join(home, ".campaign-board/ca/link/root.pem"));
  expect(installerSandboxReads()).toEqual([]);
});

it.each([".campaign-board/tools/python", ".local/share/uv/python"])("grants the uv minor-version link and canonical patch install beneath %s", root => {
  const patch = directory(`${root}/cpython-3.12.16-platform`);
  fs.mkdirSync(path.join(patch, "bin"));
  const minor = path.join(home, root, "cpython-3.12-platform");
  fs.symlinkSync(patch, minor);
  fs.writeFileSync(path.join(venv, "pyvenv.cfg"), `home = ${minor}/bin\n`);
  expect(installerSandboxReads(venv)).toEqual([patch, minor]);
});

it.each(["**", "outside"])("does not grant an unsafe uv alias: %s", name => {
  const patch = path.join(home, managed);
  const alias = name === "outside" ? path.join(home, name) : path.join(home, ".campaign-board/tools/python", name);
  fs.symlinkSync(patch, alias);
  fs.writeFileSync(path.join(venv, "pyvenv.cfg"), `home = ${alias}/bin\n`);
  expect(installerSandboxReads(venv)).not.toContain(alias);
});

it.each([
  ["HoMe\t=\t$BIN\r\n", true],
  ["home =\n$BIN\n", false],
  ["home\n= $BIN\n", false],
  ["home = $BIN\nHOME = $BIN\n", false],
  ["home =\nhome = $BIN\n", false],
])("parses pyvenv metadata line by line: %j", (config, allowed) => {
  fs.writeFileSync(path.join(venv, "pyvenv.cfg"), config.replaceAll("$BIN", path.join(home, managed, "bin")));
  expect(installerSandboxReads(venv)).toEqual(allowed ? [path.join(home, managed)] : []);
});
