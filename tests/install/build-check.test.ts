import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { buildCheckFiles, verifyCheckFiles } from "../../scripts/build-check-files.mjs";
import { subjectKeyIdentifier } from "../../scripts/build-mozilla-roots.mjs";

const root = process.cwd();
const temporary: string[] = [];
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "check-build-"));
  temporary.push(dir);
  await fs.cp(path.join(root, "install"), path.join(dir, "install"), { recursive: true });
  return dir;
}
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

describe("standalone check generator", () => {
  it("verifies checked-in outputs without writing and builds deterministically", async () => {
    const files = ["check-mac.sh", "check-windows.ps1"];
    const before = await Promise.all(files.map(file => fs.stat(path.join(root, "install/check", file))));
    await expect(verifyCheckFiles(root)).resolves.toBeUndefined();
    const after = await Promise.all(files.map(file => fs.stat(path.join(root, "install/check", file))));
    expect(after.map(s => s.mtimeMs)).toEqual(before.map(s => s.mtimeMs));
    const dir = await fixture();
    await buildCheckFiles(dir);
    const first = await Promise.all(files.map(file => fs.readFile(path.join(dir, "install/check", file))));
    await buildCheckFiles(dir);
    for (const [i, file] of files.entries()) {
      expect(await fs.readFile(path.join(dir, "install/check", file))).toEqual(first[i]);
      expect(first[i]).toEqual(await fs.readFile(path.join(root, "install/check", file)));
      expect(first[i].includes(13)).toBe(false);
    }
  });

  it.each(["check-mac.sh", "check-windows.ps1"])("names stale %s and never overwrites it", async file => {
    const dir = await fixture();
    const target = path.join(dir, "install/check", file);
    await fs.appendFile(target, "# stale\n");
    const before = await fs.readFile(target);
    await expect(verifyCheckFiles(dir)).rejects.toThrow(file);
    expect(await fs.readFile(target)).toEqual(before);
  });

  it.skipIf(process.platform === "win32")("compares version components numerically and uses changed rules", async () => {
    const dir = await fixture();
    const target = path.join(dir, "install/rules.json");
    const rules = JSON.parse(await fs.readFile(target, "utf8"));
    rules.mac.minVersion = "14.9";
    rules.memory.recommendedGB = 8;
    await fs.writeFile(target, JSON.stringify(rules));
    await buildCheckFiles(dir);
    const facts = path.join(dir, "facts.txt");
    const base = "platform=darwin\nchip=arm64\nmemory_bytes=8589934592\ndisk_free_bytes=50000000000\nclaude_found=1\nclaude_version=2.1.328\nlogged_in=1\nsubscription_type=max\nnet_blocked=\n";
    await fs.writeFile(facts, base + "mac_version=14.10\n");
    expect(execFileSync("/bin/bash", [path.join(dir, "install/check/check-mac.sh"), "--facts", facts], { encoding: "utf8" }))
      .toContain("@@board step=check status=ok code=CHECK_OK");
    await fs.writeFile(facts, base + "mac_version=14.8\n");
    try {
      execFileSync("/bin/bash", [path.join(dir, "install/check/check-mac.sh"), "--facts", facts], { encoding: "utf8" });
      expect.fail("An older numeric version must fail");
    } catch (error) { expect((error as { status: number }).status).toBe(20); }
  });

  it("does not depend on source object key order", async () => {
    const dir = await fixture();
    for (const file of ["rules.json", "messages-he.json"]) {
      const target = path.join(dir, "install", file);
      const source = JSON.parse(await fs.readFile(target, "utf8"));
      await fs.writeFile(target, JSON.stringify(Object.fromEntries(Object.entries(source).reverse())));
    }
    await expect(verifyCheckFiles(dir)).resolves.toBeUndefined();
  });

  it("Windows output is ASCII and every encoded message round trips", async () => {
    const source = await fs.readFile("install/check/check-windows.ps1", "utf8");
    expect(source).toMatch(/^[\x00-\x7f]*$/);
    const decoded = Object.fromEntries([...source.matchAll(/^\$Messages\['([^']+)'\] = \[Text.Encoding\]::UTF8.GetString\(\[Convert\]::FromBase64String\('([^']*)'\)\)$/gm)]
      .map(([, id, value]) => [id, Buffer.from(value, "base64").toString("utf8")]));
    const prefixes = ["mark.", "check.", "mac.", "win.", "memory.", "disk.", "claude.", "tier.", "net.", "verdict."];
    const checkMessages = Object.fromEntries(Object.entries(JSON.parse(await fs.readFile("install/messages-he.json", "utf8")) as Record<string, string>)
      .filter(([id]) => prefixes.some((prefix) => id.startsWith(prefix))));
    // Only the check's own families are embedded; installer lines never change the check's hash.
    expect(decoded).toEqual(checkMessages);
    expect(Object.keys(decoded).some((id) => id.startsWith("configure."))).toBe(false);
  });

  // The shared catalog is consumed by both standalone checks and configuration.
  it("every message reference exists and every message has a consumer", async () => {
    const messages = JSON.parse(await fs.readFile("install/messages-he.json", "utf8"));
    const templates = await Promise.all(["mac.template.sh", "windows.template.ps1"]
      .map(file => fs.readFile(`install/check/check-${file}`, "utf8")));
    const used = new Set([...templates.join("\n").matchAll(/(?:\bemit |\bmessage |\bEmit '|\$Messages\[')((?:mark|check|mac|win|memory|disk|claude|tier|net|verdict)\.[a-z_]+(?:\.[a-z_]+)?)/g)].map(match => match[1]));
    const configure = await fs.readFile("scripts/configure-client.mjs", "utf8");
    for (const match of configure.matchAll(/\["(configure\.[a-z_]+)"/g)) used.add(match[1]);
    const receiver = await fs.readFile("install/wsl/receive.sh", "utf8");
    for (const match of receiver.matchAll(/(?:\bfinish |\bRefused\("|\bcode = ")(HOME_INVALID|RECEIVE_[A-Z_]+)\b/g)) used.add(match[1]);
    const rootProvisioner = await fs.readFile("install/wsl/root-provision.sh", "utf8");
    for (const match of rootProvisioner.matchAll(/(?:\bfail |")((?:ROOT|APT|PACKAGES|USER|WSLCONF|CA)_[A-Z_]+)\b/g)) used.add(match[1]);
    const phases = await fs.readFile("install/windows/lib/phases.ps1", "utf8");
    const clone = await fs.readFile("install/wsl/clone.sh", "utf8");
    for (const match of phases.matchAll(/New-PhaseResult '(?:ok|skip|fail|need-user)' '([A-Z][A-Z0-9_]+)'/g)) used.add(match[1]);
    for (const match of clone.matchAll(/["']((?:CLONE_[A-Z_]+|RUN_AS_ROOT))["']/g)) used.add(match[1]);
    const updater = (await Promise.all(["install/wsl/update.py", "install/wsl/update.sh", "install/wsl/launch.sh"]
      .map(file => fs.readFile(file, "utf8")))).join("\n");
    for (const match of updater.matchAll(/(?:["']|cb_message )(UPDATE_[A-Z_]+)\b/g)) used.add(match[1]);
    // Every terminal Linux code needs a direct Windows catalog entry too.
    const linuxSources = (await Promise.all(["install/linux/run.sh", "install/lib/tools.sh", "install/mac/finish.sh",
      ...["node", "python", "claude-install", "claude-status", "deps", "browser", "configure"].map(step => `install/steps/${step}.sh`)]
      .map(file => fs.readFile(file, "utf8")))).join("\n");
    for (const match of linuxSources.matchAll(/(?:cb_code=|code=|cb_line (?:"\$cb_step"|doctor|configure) (?:fail|ok|running) )([A-Z][A-Z0-9_]+)/g)) {
      if (!match[1].startsWith("LAUNCHER_")) used.add(match[1]);
    }
    for (const match of linuxSources.matchAll(/([A-Z][A-Z0-9_]+)\) cb_key=install\./g)) used.add(match[1]);
    const native = await fs.readFile("install/windows/lib/native.ps1", "utf8");
    for (const match of native.matchAll(/\$result\.Code = '(NATIVE_UNAVAILABLE)'/g)) used.add(match[1]);
    const tools = await fs.readFile("install/lib/tools.sh", "utf8");
    for (const match of tools.matchAll(/cb_key=(install\.[a-z_]+\.[a-z_]+)/g)) used.add(match[1]);
    const macSteps = (await Promise.all(["install/steps/platform.sh", "install/steps/clt.sh", "install/mac/claude.sh", "install/mac/finish.sh", "install/mac/launcher.template.sh", "install/lib/update.sh", "install/wsl/login-window.sh", "install/wsl/launch.sh"]
      .map(file => fs.readFile(file, "utf8")))).join("\n");
    for (const match of macSteps.matchAll(/cb_mac_result\s+(?:"[^"]*"|[a-z-]+)\s+(?:ok|skip|fail|need-user)\s+([A-Z][A-Z0-9_]+)/g)) used.add(`install.mac.${match[1]}`);
    for (const match of macSteps.matchAll(/cb_mac_message\s+([A-Z][A-Z0-9_]+)|cb_claude_code=([A-Z][A-Z0-9_]+)/g)) used.add(`install.mac.${match[1] ?? match[2]}`);
    for (const match of macSteps.matchAll(/cb_(?:message|note)\s+((?:doctor|launcher|update)\.[a-z_]+(?:\.[a-z_]+)*)/g)) used.add(match[1]);
    for (const line of (await fs.readFile("install/endpoints.txt", "utf8")).split("\n")) {
      const [host, platform] = line.split(/\s+/);
      if (["both", "mac"].includes(platform)) used.add(`install.mac.site.${host}`);
    }
    const windowsEntry = (await Promise.all(["bootstrap.ps1", "board.ps1", "elevated-wsl-install.ps1", "worker.ps1", "lib/entry.ps1", "lib/worker.ps1", "lib/phases.ps1", "lib/network.ps1", "phase-test.ps1"]
      .map(file => fs.readFile(`install/windows/${file}`, "utf8")))).join("\n");
    for (const match of windowsEntry.matchAll(/'([A-Z][A-Z0-9_]+)'/g)) {
      if (Object.hasOwn(messages, match[1]) || Object.hasOwn(messages, `install.win.${match[1]}`)) used.add(match[1]);
    }
    const linuxAuth = await fs.readFile("install/lib/linux-auth.py", "utf8");
    for (const match of linuxAuth.matchAll(/"(CLAUDE_[A-Z_]+)"/g)) used.add(match[1]);
    for (const match of linuxSources.matchAll(/cb_mac_result claude-status need-user ([A-Z_]+)/g)) used.add(match[1]);
    // Windows display overrides share the protocol code and are selected by the native catalog helper.
    expect(native).toContain("Properties['install.win.' + $Key]");
    for (const key of Object.keys(messages).filter(key => key.startsWith("install.win."))) {
      expect(used.has(key.slice("install.win.".length))).toBe(true);
      used.add(key);
      // Windows-only codes have no unprefixed catalog entry.
      if (!Object.hasOwn(messages, key.slice("install.win.".length))) used.delete(key.slice("install.win.".length));
    }
    const ops = (await Promise.all(["install/mac/ops.sh", "board.sh", "install/mac/launcher.template.sh"]
      .map(file => fs.readFile(file, "utf8")))).join("\n");
    for (const match of ops.matchAll(/cb_ops_result\s+(?:ok|skip|fail|need-user)\s+[A-Z_]+\s+([a-z_]+)/g)) used.add(`ops.${match[1]}`);
    for (const match of ops.matchAll(/cb_message\s+((?:ops|support|uninstall)\.[a-z_]+)/g)) used.add(match[1]);
    const removal = await fs.readFile("install/lib/ops.pl", "utf8");
    for (const match of removal.matchAll(/\buninstall\.[a-z_]+\b/g)) used.add(match[0]);
    const protocol = await fs.readFile("install/PROTOCOL.md", "utf8");
    for (const match of protocol.matchAll(/`(worker\.[a-z_]+)`/g)) used.add(match[1]);
    const entry = await fs.readFile("INSTALL-WITH-CLAUDE.md", "utf8");
    for (const match of entry.matchAll(/<!-- message: (\S+) -->/g)) used.add(match[1]);
    for (const match of entry.matchAll(/catalog `([A-Za-z0-9_.]+)`/g)) used.add(match[1]);
    const bootstrap = await fs.readFile("install/mac/bootstrap.sh", "utf8");
    for (const match of bootstrap.matchAll(/^M_[A-Z_]+='[^']*' # (\S+)$/gm)) used.add(match[1]);
    expect([...used].sort()).toEqual(Object.keys(messages).sort());
    for (const template of templates) expect(template.match(/^# @@CHECK_DATA@@$/gm)).toHaveLength(1);
  });

  it.each(["'", "$", "`", "\\", "\n", "\u2013", "\u2014"])("rejects unsafe message %j", async bad => {
    const dir = await fixture();
    const target = path.join(dir, "install/messages-he.json");
    const messages = JSON.parse(await fs.readFile(target, "utf8"));
    messages["check.title"] += bad;
    await fs.writeFile(target, JSON.stringify(messages));
    await expect(buildCheckFiles(dir)).rejects.toThrow(/message|unsafe/i);
  });

  it("filters platform endpoints and rejects non-ASCII PowerShell templates", async () => {
    const dir = await fixture();
    await fs.appendFile(path.join(dir, "install/endpoints.txt"), "mac.example mac\nwin.example windows\n");
    await buildCheckFiles(dir);
    const mac = await fs.readFile(path.join(dir, "install/check/check-mac.sh"), "utf8");
    const win = await fs.readFile(path.join(dir, "install/check/check-windows.ps1"), "utf8");
    expect(mac).toContain("mac.example"); expect(mac).not.toContain("win.example");
    expect(win).toContain("win.example"); expect(win).not.toContain("mac.example");
    await fs.appendFile(path.join(dir, "install/check/check-windows.template.ps1"), "# \u00e9\n");
    await expect(buildCheckFiles(dir)).rejects.toThrow(/ASCII/);
  });

  it("has sorted, unique Mozilla root fingerprints and valid SKIs", async () => {
    const source = await fs.readFile("install/mozilla-roots.txt", "utf8");
    expect(source).toMatch(/^#.*Node v\d+/m);
    expect(source).not.toContain("\r");
    const lines = source.trim().split("\n").filter(line => !line.startsWith("#"));
    expect(lines.length).toBeGreaterThanOrEqual(100);
    expect(lines).toEqual([...new Set(lines)].sort());
    expect(new Set(lines.map(line => line.split(" ")[0])).size).toBe(lines.length);
    for (const line of lines) expect(line).toMatch(/^[a-f0-9]{64} (?:[a-f0-9]{40}|-)$/);
  });

  it.each([
    [0, "6890e467a4a65380c78666a4f1f74b43fb84bd6d"],
    [1, "1a8462bc484c332504d4eed0f603c41946d1946b"],
  ])("walks the known certificate %s SKI extension", async (index, ski) => {
    const pem = await fs.readFile(`tests/install/fixtures/root-${index}.txt`, "utf8");
    expect(subjectKeyIdentifier(new X509Certificate(pem).raw)).toBe(ski);
  });

  it("rejects malformed DER rather than searching raw bytes", () => {
    expect(() => subjectKeyIdentifier(Buffer.from("300630ff0603551d0e", "hex"))).toThrow();
  });

  it("obeys clean-machine static constraints and bash syntax", async () => {
    const mac = await fs.readFile("install/check/check-mac.sh", "utf8");
    const win = await fs.readFile("install/check/check-windows.ps1", "utf8");
    for (const source of [mac, win]) {
      for (const forbidden of [".credentials", "find-generic-password", "Keychain", "security ", "sudo", "\u2013", "\u2014"])
        expect(source).not.toContain(forbidden);
    }
    expect(mac).not.toMatch(/declare -A|mapfile|readarray|\$\{[^}]*(?:,,|\^\^)/);
    expect(win).toContain("Set-StrictMode -Version 2");
    expect(win).toContain("$savedInputEncoding = [Console]::InputEncoding");
    expect(win).toContain("[Console]::InputEncoding = New-Object Text.UTF8Encoding $false");
    expect(win).toMatch(/finally\s*\{\s*if \(\$null -ne \$savedInputEncoding\) \{\s*try \{ \[Console\]::InputEncoding = \$savedInputEncoding/);
    expect(win).not.toContain("2>&1");
    if (process.platform !== "win32") execFileSync("/bin/bash", ["-n", "install/check/check-mac.sh"]);
  });
});
