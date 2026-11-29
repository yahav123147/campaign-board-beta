import { execFileSync, spawnSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { pathToFileURL } from "node:url";
import { EventEmitter, once } from "node:events";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { configureClient, defaultClientDirectory, clientIdFromName, landingQuestionOffered, runConfigure, withConfigurationLock } from "../../scripts/configure-client.mjs";
import { getClientFeatureReadiness, validateClientProfile } from "../../config/clientProfile";
import messages from "../../install/messages-he.json";

let fixture: string;
let projectRoot: string;
let directory: string;
const options = { name: "Private Business", id: "private-business", fact: "Provides consulting for independent professionals.", previewPort: "4399" };

beforeEach(async () => {
  fixture = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "configure-client-")));
  projectRoot = path.join(fixture, "application");
  directory = path.join(fixture, "private client");
  await fs.mkdir(projectRoot);
  for (const item of [".env.example", "config", "types", "templates", "vendor/landing-skill", "assets/fonts/Heebo.ttf"]) {
    await fs.cp(path.resolve(item), path.join(projectRoot, item), { recursive: true });
  }
});
const servers: net.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  vi.useRealTimers();
  vi.restoreAllMocks();
  await fs.rm(fixture, { recursive: true, force: true });
});

const executeLocal = vi.fn((command: string, args: string[], cwd: string) => {
  if (command === "npm") return;
  execFileSync(command, args, { cwd, stdio: "pipe" });
});

describe("client onboarding", () => {
  it("creates a valid isolated profile and a committed neutral landing repo with local fonts and QA", async () => {
    const result = await configureClient({ ...options, directory }, { projectRoot, platform: "linux", run: executeLocal });
    const profile = validateClientProfile(JSON.parse(await fs.readFile(result.profilePath, "utf8")));
    expect(profile.tenant.displayName).toBe(options.name);
    expect(profile.brand.facts).toEqual([options.fact]);
    expect(profile.gates?.policy).toBe("express");
    expect(profile.gates?.strategyByHuman).toBe(true);
    expect(validateClientProfile({ ...profile, gates: { policy: "express" } }).gates?.strategyByHuman).toBe(false);
    expect(() => validateClientProfile({ ...profile, gates: { policy: "express", strategyByHuman: "true" } })).toThrow();
    expect(profile.pipeline).toEqual({ default: "direct", criticMaxRounds: 3 });
    expect(profile.landing?.publicBaseUrl).toBeUndefined();
    expect(profile.copy?.voice?.firstPerson).toBe("presenter");
    expect(getClientFeatureReadiness(profile).stage5.enabled).toBe(false);
    expect(profile.policies.capabilities.metaCampaignCreatePaused).toBe(false);
    expect(profile.policies.capabilities.creativeImageGen).toBe(false);
    expect(profile.policies.capabilities.liveProof).toBe(false);
    expect((await fs.stat(result.profilePath)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(result.envPath)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(result.directory)).mode & 0o777).toBe(0o700);
    const env = await fs.readFile(result.envPath, "utf8");
    expect(env).toContain(`CAMPAIGN_COUNCIL_DATA_DIR=${JSON.stringify(result.dataDirectory)}`);
    expect(env).toContain(`LANDING_PAGES_DIR=${JSON.stringify(result.workspacePath)}`);
    const tracked = execFileSync("git", ["ls-files"], { cwd: result.workspacePath, encoding: "utf8" });
    expect(tracked).toContain("src/fonts/Heebo.ttf");
    expect(tracked).toContain(".agents/skills/landing-design-agent/scripts/landing-qa.mjs");
    expect(tracked).toContain(".agents/skills/landing-design-agent/scripts/orphanLines.mjs");
    expect(tracked).toContain("package-lock.json");
    expect(tracked).not.toMatch(/profile\.json|\.env/);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: result.workspacePath, encoding: "utf8" })).toBe("");
    expect(spawnSync("git", ["grep", "-l", "Private Business"], { cwd: result.workspacePath, encoding: "utf8" }).status).toBe(1);
    expect(executeLocal).toHaveBeenCalledWith("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], result.workspacePath);
  });

  it("enables landing only by explicit choice on macOS and needs no invented public URL", async () => {
    const result = await configureClient({ ...options, directory, enableLanding: true }, { projectRoot, platform: "darwin", run: executeLocal });
    const profile = validateClientProfile(JSON.parse(await fs.readFile(result.profilePath, "utf8")));
    expect(getClientFeatureReadiness(profile).stage5.enabled).toBe(true);
    expect(profile.landing?.workspacePath).toBe(result.workspacePath);
  });

  it("rejects unsupported platform activation before writing while the switch is closed", async () => {
    // The shipped switch is open since 24.09.2026; the closed path stays covered explicitly.
    await expect(configureClient({ ...options, directory, enableLanding: true }, { projectRoot, platform: "linux", linuxAccepted: false })).rejects.toThrow("awaiting acceptance");
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("enables landing on Linux once the acceptance switch is explicitly on", async () => {
    const result = await configureClient(
      { ...options, directory, enableLanding: true },
      { projectRoot, platform: "linux", run: executeLocal, linuxAccepted: true },
    );
    const profile = validateClientProfile(JSON.parse(await fs.readFile(result.profilePath, "utf8")));
    expect(getClientFeatureReadiness(profile).stage5.enabled).toBe(true);
  });

  it("preserves an existing env or destination and rejects symlink paths", async () => {
    await fs.writeFile(path.join(projectRoot, ".env.local"), "KEEP=1\n");
    await expect(configureClient({ ...options, directory }, { projectRoot })).rejects.toThrow("already exists");
    expect(await fs.readFile(path.join(projectRoot, ".env.local"), "utf8")).toBe("KEEP=1\n");
    await fs.unlink(path.join(projectRoot, ".env.local"));
    await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, "keep"), "saved");
    await expect(configureClient({ ...options, directory }, { projectRoot })).rejects.toThrow("already exists");
    expect(await fs.readFile(path.join(directory, "keep"), "utf8")).toBe("saved");
    await fs.symlink(directory, path.join(fixture, "alias"));
    await expect(configureClient({ ...options, directory: path.join(fixture, "alias", "new") }, { projectRoot })).rejects.toThrow("symlink");
    await expect(configureClient({ ...options, directory: path.join(projectRoot, "private") }, { projectRoot })).rejects.toThrow("outside");
  });

  it("cleans only the newly created directory if dependency installation fails", async () => {
    const execute = (command: string, args: string[], cwd: string) => {
      if (command === "npm") throw new Error("registry unavailable");
      executeLocal(command, args, cwd);
    };
    await expect(configureClient({ ...options, directory }, { projectRoot, run: execute })).rejects.toThrow("registry unavailable");
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(projectRoot, ".env.local"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("derives private OS defaults from a bounded client ID", () => {
    expect(clientIdFromName("Example Business!")).toBe("example-business");
    expect(clientIdFromName("\u05e2\u05e1\u05e7 \u05dc\u05d3\u05d5\u05d2\u05de\u05d4")).toBe("client");
    expect(defaultClientDirectory("example", { platform: "linux", home: "/fixture/user", xdgDataHome: "" })).toBe("/fixture/user/.local/share/campaign-council-clients/example");
    expect(defaultClientDirectory("example", { platform: "darwin", home: "/fixture/user" })).toBe("/fixture/user/Library/Application Support/Campaign Council Clients/example");
  });
});

describe("landingQuestionOffered", () => {
  it("offers the wizard's landing question wherever configureClient would accept the answer", () => {
    // The wizard used to ask on macOS only, so a WSL2 client following the
    // guide's first command block installed with the branch's own feature off
    // and no question asked.
    expect(landingQuestionOffered("darwin", false)).toBe(true);
    expect(landingQuestionOffered("linux", true)).toBe(true);
    expect(landingQuestionOffered("linux", false)).toBe(false);
    expect(landingQuestionOffered("win32", true)).toBe(false);
  });
});

const buyer = { name: "Confidential Buyer", fact: "Confidential verified business fact." };
async function answersFile(value: unknown = buyer) {
  const file = path.join(fixture, "answers.json");
  await fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });
  return file;
}
function dependencies(extra = {}) {
  return { projectRoot, home: path.join(fixture, "home"), platform: "darwin" as NodeJS.Platform, run: executeLocal, ...extra };
}
async function occupyPorts(last: number) {
  for (let port = 4322; port <= last; port++) {
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    servers.push(server);
  }
}
async function requireFreePortRange(context: TestContext) {
  for (let port = 4322; port <= 4331; port++) {
    const server = net.createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
    } catch (error) {
      const reason = `Real-port test skipped: 4322-4331 is not free or bindable at the start (${port}: ${(error as NodeJS.ErrnoException).code}).`;
      console.warn(reason);
      context.skip(reason);
    } finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
}
function simulatePorts(lastBusy: number) {
  const attempts: number[] = [];
  const closed: number[] = [];
  vi.spyOn(net, "createServer").mockImplementation(() => {
    let port: number;
    const events = new EventEmitter();
    return Object.assign(events, {
      listen(address: net.ListenOptions, callback: () => void) {
        expect(address.host).toBe("127.0.0.1");
        port = address.port!;
        attempts.push(port);
        queueMicrotask(() => port <= lastBusy ? events.emit("error", Object.assign(new Error(), { code: "EADDRINUSE" })) : callback());
      },
      close(callback: () => void) { closed.push(port); callback(); },
    }) as unknown as net.Server;
  });
  vi.spyOn(net, "createConnection").mockImplementation(() => {
    const socket = new EventEmitter();
    Object.assign(socket, { setTimeout: () => socket, destroy: () => socket });
    queueMicrotask(() => socket.emit("error", Object.assign(new Error(), { code: "ECONNREFUSED" })));
    return socket as net.Socket;
  });
  return { attempts, closed };
}
async function machine(args: string[], code: string, extra = {}, automaticPort = false) {
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const status = await runConfigure(automaticPort || args.includes("--preview-port") || args.includes("--repair-port") ? args : [...args, "--preview-port", "4399"], dependencies(extra));
  const output = stdout.mock.calls.map(call => call.join(" ")).join("\n");
  const errors = stderr.mock.calls.map(call => call.join(" ")).join("\n");
  stdout.mockRestore();
  stderr.mockRestore();
  const success = code === "CONFIGURE_OK";
  const needUser = ["CONFIGURE_BUSY", "CONFIGURE_PORTS_BUSY", "CONFIGURE_MANY"].includes(code);
  expect(status).toBe(success ? 0 : needUser ? 10 : 20);
  const message = messages[`configure.${code.replace("CONFIGURE_", "").toLowerCase()}` as keyof typeof messages];
  expect(message).toMatch(/[\u0590-\u05ff]/);
  expect(message).not.toMatch(/[a-zA-Z\r\n\u2013\u2014]/);
  expect(output.split("\n")).toEqual([message, `@@board step=configure status=${success ? "ok" : needUser ? "need-user" : "fail"} code=${code}`]);
  expect(errors).toBe("");
  const logPath = path.join(fixture, "home/.campaign-board/logs/configure.log");
  const log = await fs.readFile(logPath, "utf8");
  expect(log).toContain(code);
  expect(log).not.toMatch(/[\u0590-\u05ff]/);
  for (const secret of [buyer.name, buyer.fact, fixture]) {
    expect(output + errors + log).not.toContain(secret);
  }
  expect((await fs.stat(logPath)).mode & 0o777).toBe(0o600);
  expect((await fs.stat(path.dirname(logPath))).mode & 0o777).toBe(0o700);
}

async function existingProfile(id: string) {
  const clientDirectory = defaultClientDirectory(id, dependencies());
  await fs.mkdir(clientDirectory, { recursive: true, mode: 0o700 });
  const profile = JSON.parse(await fs.readFile("config/client-profile.example.json", "utf8"));
  profile.tenant.id = id;
  profile.landing.workspacePath = path.join(clientDirectory, "custom landing");
  await fs.writeFile(path.join(clientDirectory, "profile.json"), JSON.stringify(profile), { mode: 0o600 });
  return { clientDirectory, profile };
}

describe("guided configuration", () => {
  it.each([
    ["darwin", false, true], ["linux", true, true], ["linux", false, false],
  ])("uses buyer defaults on %s with acceptance %s", async (platform, linuxAccepted, landing) => {
    const result = await configureClient({ answers: await answersFile(), directory, previewPort: "4399" }, dependencies({ platform, linuxAccepted }));
    const profile = validateClientProfile(JSON.parse(await fs.readFile(result.profilePath, "utf8")));
    expect(profile.tenant).toMatchObject({ displayName: buyer.name, locale: "he-IL", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    expect(profile.brand.facts).toEqual([buyer.fact]);
    expect(profile.pipeline?.default).toBe("council");
    expect(profile.policies.capabilities.landingPageBuild).toBe(landing);
    expect(profile.policies.capabilities.metaCampaignCreatePaused).toBe(false);
  });

  it("honors explicit options and gives Hebrew names a dated random id", async () => {
    const answers = await answersFile({ ...buyer, name: "\u05e2\u05e1\u05e7" });
    const result = await configureClient({ answers, directory, locale: "en-US", timezone: "UTC", pipeline: "direct", previewPort: "4399" }, dependencies());
    const profile = JSON.parse(await fs.readFile(result.profilePath, "utf8"));
    expect(profile.tenant.id).toMatch(/^client-\d{8}-[a-f0-9]{4}$/);
    expect(profile.tenant).toMatchObject({ locale: "en-US", timezone: "UTC" });
    expect(profile.pipeline.default).toBe("direct");
    expect(await fs.readFile(result.envPath, "utf8")).toContain('PREVIEW_PORT="4399"');
    await fs.unlink(result.envPath);
    const second = await configureClient({ answers, directory: `${directory}-second`, id: "chosen-id", previewPort: "4399" }, dependencies());
    expect(JSON.parse(await fs.readFile(second.profilePath, "utf8")).tenant.id).toBe("chosen-id");
  });

  it("falls back to Jerusalem when the system has no timezone", async () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ timeZone: undefined } as unknown as Intl.ResolvedDateTimeFormatOptions);
    const result = await configureClient({ answers: await answersFile(), directory, previewPort: "4399" }, dependencies());
    expect(JSON.parse(await fs.readFile(result.profilePath, "utf8")).tenant.timezone).toBe("Asia/Jerusalem");
  });

  it.each([
    ["extra field", { ...buyer, extra: true }], ["missing field", { name: buyer.name }],
    ["wrong type", { ...buyer, name: 2 }], ["null", null], ["array", [buyer]],
    ["empty name", { ...buyer, name: "" }], ["blank name", { ...buyer, name: " " }],
    ["long name", { ...buyer, name: "x".repeat(81) }], ["long fact", { ...buyer, fact: "x".repeat(401) }],
    ["empty fact", { ...buyer, fact: "" }], ["control character", { ...buyer, fact: "line\nline" }],
    ["C1 control", { ...buyer, name: "name\u0085" }], ["null byte", { ...buyer, fact: "fact\0" }],
  ])("rejects answers with %s without exposing them", async (_label, value) => {
    await machine(["--answers", await answersFile(value), "--directory", directory], "CONFIGURE_ANSWERS_INVALID");
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["symlink", "world writable", "group writable", "oversized", "invalid UTF-8", "invalid JSON", "directory", "relative", "missing", "wrong owner"])("rejects an answers file that is %s", async kind => {
    let file = await answersFile();
    if (kind === "symlink") { const link = path.join(fixture, "link"); await fs.symlink(file, link); file = link; }
    if (kind === "world writable") await fs.chmod(file, 0o602);
    if (kind === "group writable") await fs.chmod(file, 0o620);
    if (kind === "oversized") await fs.appendFile(file, " ".repeat(65536));
    if (kind === "invalid UTF-8") await fs.writeFile(file, Buffer.from([0xff]));
    if (kind === "invalid JSON") await fs.writeFile(file, `{"name":"${buyer.name}",`);
    if (kind === "directory") file = fixture;
    if (kind === "relative") file = "answers.json";
    if (kind === "missing") file += ".missing";
    if (kind === "wrong owner") {
      vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
      await expect(configureClient({ answers: file }, dependencies())).rejects.toMatchObject({ code: "CONFIGURE_ANSWERS_INVALID" });
      return;
    }
    await machine(["--answers", file], "CONFIGURE_ANSWERS_INVALID");
  });

  it("accepts exactly 64 KB and maximum answer lengths", async () => {
    const file = await answersFile({ name: "x".repeat(80), fact: "y".repeat(400) });
    await fs.appendFile(file, " ".repeat(65536 - (await fs.stat(file)).size));
    await machine(["--answers", file, "--directory", directory], "CONFIGURE_OK");
  });

  it("rejects duplicate JSON fields and accepts escaped punctuation", async () => {
    const file = await answersFile();
    await fs.writeFile(file, '{"name":"first","name":"second","fact":"fact"}');
    await machine(["--answers", file], "CONFIGURE_ANSWERS_INVALID");
    await fs.writeFile(file, JSON.stringify({ name: 'A "quoted" name', fact: 'A backslash \\ and punctuation : , { }.' }));
    await machine(["--answers", file, "--directory", directory], "CONFIGURE_OK");
  });

  it("selects and closes the first available port with simulated socket results", async () => {
    const { attempts, closed } = simulatePorts(4324);
    await machine(["--answers", await answersFile(), "--directory", directory], "CONFIGURE_OK", {}, true);
    expect(attempts).toEqual([4322, 4323, 4324, 4325]);
    expect(closed).toEqual([4325]);
    expect(await fs.readFile(path.join(projectRoot, ".env.local"), "utf8")).toContain('PREVIEW_PORT="4325"');
  });

  it("reports simulated port exhaustion and keeps an existing env unchanged", async () => {
    const { attempts, closed } = simulatePorts(4331);
    const envPath = path.join(projectRoot, ".env.local");
    await fs.writeFile(envPath, "KEEP=1\nPREVIEW_PORT=4322\n");
    await machine(["--repair-port"], "CONFIGURE_PORTS_BUSY", {}, true);
    expect(attempts).toEqual(Array.from({ length: 10 }, (_, index) => 4322 + index));
    expect(closed).toEqual([]);
    expect(await fs.readFile(envPath, "utf8")).toBe("KEEP=1\nPREVIEW_PORT=4322\n");
  });

  it("repairs the port atomically with simulated sockets and keeps all unrelated bytes", async () => {
    simulatePorts(4324);
    const envPath = path.join(projectRoot, ".env.local");
    const prefix = Buffer.from([0xff, 0x00, 0x0d, 0x0a]);
    const before = Buffer.concat([prefix, Buffer.from('PREVIEW_PORT="4322"\r\nKEEP=value')]);
    await fs.writeFile(envPath, before, { mode: 0o640 });
    const original = await fs.open(envPath);
    try {
      await machine(["--repair-port"], "CONFIGURE_OK");
      expect(await original.readFile()).toEqual(before);
      expect(await fs.readFile(envPath)).toEqual(Buffer.concat([prefix, Buffer.from("PREVIEW_PORT=4325\r\nKEEP=value")]));
      expect((await fs.stat(envPath)).mode & 0o777).toBe(0o640);
      expect((await fs.readdir(projectRoot)).filter(file => file.endsWith(".tmp"))).toEqual([]);
    } finally { await original.close(); }
  });

  it("picks 4325 when the first three ports are bound", async context => {
    await requireFreePortRange(context);
    await occupyPorts(4324);
    const result = await configureClient({ ...options, directory, previewPort: undefined }, dependencies());
    expect(await fs.readFile(result.envPath, "utf8")).toContain('PREVIEW_PORT="4325"');
    const probe = net.createServer();
    await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(4325, "127.0.0.1", resolve); });
    await new Promise<void>(resolve => probe.close(() => resolve()));
  });

  it("reports all ports busy and allows an explicit port", async context => {
    await requireFreePortRange(context);
    await occupyPorts(4331);
    const file = await answersFile();
    await machine(["--answers", file, "--directory", directory], "CONFIGURE_PORTS_BUSY", {}, true);
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    await machine(["--answers", file, "--directory", directory, "--preview-port", "4399"], "CONFIGURE_OK");
  });

  it("repairs only the port line atomically, preserving every other byte and permissions", async context => {
    await requireFreePortRange(context);
    await occupyPorts(4324);
    const envPath = path.join(projectRoot, ".env.local");
    const before = Buffer.concat([Buffer.from('# note\r\nKEEP="a$b"\r\nPREVIEW_PORT="4322"\r\nTAIL='), Buffer.from([0xff, 0x00])]);
    await fs.writeFile(envPath, before, { mode: 0o640 });
    const originalHandle = await fs.open(envPath);
    try {
      await machine(["--repair-port"], "CONFIGURE_OK");
      expect(await fs.readFile(envPath)).toEqual(Buffer.concat([Buffer.from('# note\r\nKEEP="a$b"\r\nPREVIEW_PORT=4325\r\nTAIL='), Buffer.from([0xff, 0x00])]));
      expect(await originalHandle.readFile()).toEqual(before);
      expect((await fs.stat(envPath)).mode & 0o777).toBe(0o640);
    } finally { await originalHandle.close(); }
  });

  it.each(["missing file", "missing line", "duplicate line", "symlink"])("refuses repair with %s", async kind => {
    const envPath = path.join(projectRoot, ".env.local");
    if (kind === "missing line") await fs.writeFile(envPath, "KEEP=1\n");
    if (kind === "duplicate line") await fs.writeFile(envPath, "PREVIEW_PORT=4322\nPREVIEW_PORT=4323\n");
    if (kind === "symlink") { await fs.writeFile(path.join(fixture, "env"), "PREVIEW_PORT=4322\n"); await fs.symlink(path.join(fixture, "env"), envPath); }
    await machine(["--repair-port"], "CONFIGURE_FAILED");
  });

  it("reports an existing env, unsupported platform, and redacted subprocess failures", async () => {
    const file = await answersFile();
    await machine(["--answers", file], "CONFIGURE_PLATFORM", { platform: "win32" });
    await machine(["--answers", file, "--directory", directory], "CONFIGURE_FAILED", {
      run: () => { throw new Error(`${buyer.name} ${buyer.fact} ${fixture}/some-other-folder`); },
    });
    await fs.writeFile(path.join(projectRoot, ".env.local"), "KEEP=1\n");
    await machine(["--answers", file], "CONFIGURE_EXISTS");
    expect(await fs.readFile(path.join(projectRoot, ".env.local"), "utf8")).toBe("KEEP=1\n");
  });

  it("reports the unsupported platform even without a Unix user id", async () => {
    vi.spyOn(process, "getuid").mockReturnValue(undefined as unknown as number);
    await machine(["--reuse"], "CONFIGURE_PLATFORM", { platform: "win32" });
  });

  it.each([["--answers"], ["--reuse", "--unknown"], ["--reuse", "--repair-port"]])("reports machine argument errors for %j", async (...args) => {
    await machine(args as string[], "CONFIGURE_FAILED");
  });
});

describe("reuse", () => {
  it("reports no profiles, including JSON that the canonical loader rejects", async () => {
    await machine(["--reuse"], "CONFIGURE_NONE");
    const { clientDirectory } = await existingProfile("invalid");
    await fs.writeFile(path.join(clientDirectory, "profile.json"), '{"tenant":{"id":"invalid"}}');
    await machine(["--reuse"], "CONFIGURE_NONE");
  });

  it("reconnects one accepted profile without modifying it", async () => {
    const { clientDirectory, profile } = await existingProfile("one");
    const before = await fs.readFile(path.join(clientDirectory, "profile.json"));
    await machine(["--reuse"], "CONFIGURE_OK");
    const env = await fs.readFile(path.join(projectRoot, ".env.local"), "utf8");
    expect(env).toContain(`CAMPAIGN_COUNCIL_CLIENT_PROFILE=${JSON.stringify(path.join(clientDirectory, "profile.json"))}`);
    expect(env).toContain(`CAMPAIGN_COUNCIL_DATA_DIR=${JSON.stringify(path.join(clientDirectory, "data"))}`);
    expect(env).toContain(`LANDING_PAGES_DIR=${JSON.stringify(profile.landing.workspacePath)}`);
    expect(await fs.readFile(path.join(clientDirectory, "profile.json"))).toEqual(before);
    expect(await fs.readdir(clientDirectory)).toEqual(["profile.json"]);
    await machine(["--reuse"], "CONFIGURE_EXISTS");
    expect(await fs.readFile(path.join(projectRoot, ".env.local"), "utf8")).toBe(env);
  });

  it("reports two valid profiles without listing their paths", async () => {
    await existingProfile("one");
    await existingProfile("two");
    await machine(["--reuse"], "CONFIGURE_MANY");
    await expect(fs.stat(path.join(projectRoot, ".env.local"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses the Linux XDG base and ignores symlink profiles", async () => {
    const base = path.join(fixture, "xdg/campaign-council-clients");
    const { clientDirectory } = await existingProfile("source");
    await fs.mkdir(path.join(base, "alias"), { recursive: true });
    await fs.symlink(path.join(clientDirectory, "profile.json"), path.join(base, "alias/profile.json"));
    await machine(["--reuse"], "CONFIGURE_NONE", { platform: "linux", xdgDataHome: path.join(fixture, "xdg") });
    await fs.cp(clientDirectory, path.join(base, "valid"), { recursive: true });
    await machine(["--reuse"], "CONFIGURE_OK", { platform: "linux", xdgDataHome: path.join(fixture, "xdg") });
  });
});

describe("configure command line", () => {
  async function commandFixture() {
    for (const file of ["scripts/configure-client.mjs", "scripts/doctor.mjs", "scripts/browser-executable.mjs", "lib/platformAcceptance.mjs", "install/messages-he.json"]) {
      await fs.mkdir(path.dirname(path.join(projectRoot, file)), { recursive: true });
      await fs.copyFile(file, path.join(projectRoot, file));
    }
    const bin = path.join(fixture, "bin");
    const home = path.join(fixture, "home");
    await fs.mkdir(bin);
    await fs.mkdir(home);
    // Even a noisy child must not reach either output stream or the private log.
    await fs.writeFile(path.join(bin, "npm"), `#!/bin/sh\nprintf '%s\\n' '${buyer.name}'\nprintf '%s\\n' '${buyer.fact}' >&2\nexit 0\n`, { mode: 0o700 });
    return { ...process.env, HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  }

  it("emits exactly the machine result and suppresses real child stdout and stderr", async () => {
    const env = await commandFixture();
    const file = await answersFile();
    const args = [path.join(projectRoot, "scripts/configure-client.mjs"), "--answers", file, "--directory", directory, "--preview-port", "4399"];
    const result = spawnSync(process.execPath, args, { env, encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${messages["configure.ok"]}\n@@board step=configure status=ok code=CONFIGURE_OK\n`);
    expect(result.stderr).toBe("");
    const log = await fs.readFile(path.join(env.HOME!, ".campaign-board/logs/configure.log"), "utf8");
    for (const secret of [buyer.name, buyer.fact, file, directory]) expect(result.stdout + result.stderr + log).not.toContain(secret);
    await fs.chmod(file, 0o666);
    const invalid = spawnSync(process.execPath, args, { env, encoding: "utf8" });
    expect(invalid.status).toBe(20);
    expect(invalid.stdout).toBe(`${messages["configure.answers_invalid"]}\n@@board step=configure status=fail code=CONFIGURE_ANSWERS_INVALID\n`);
    expect(invalid.stderr).toBe("");
  });

  it("runs through a symlink entry and discards child output larger than the pipe buffer", async () => {
    const env = await commandFixture();
    await fs.writeFile(path.join(fixture, "bin/npm"), "#!/bin/sh\ndd if=/dev/zero bs=1048576 count=2 2>/dev/null\n", { mode: 0o700 });
    const alias = path.join(fixture, "configure-alias.mjs");
    await fs.symlink(path.join(projectRoot, "scripts/configure-client.mjs"), alias);
    const result = spawnSync(process.execPath, [alias, "--answers", await answersFile(), "--directory", directory, "--preview-port", "4399"], { env, encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${messages["configure.ok"]}\n@@board step=configure status=ok code=CONFIGURE_OK\n`);
    expect(result.stderr).toBe("");
  });

  it("keeps legacy flags, success output, and error exit code", async () => {
    const env = await commandFixture();
    const script = path.join(projectRoot, "scripts/configure-client.mjs");
    const result = spawnSync(process.execPath, [script, "--name", options.name, "--fact", options.fact, "--id", options.id, "--directory", directory, "--preview-port", "4399"], { env, encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Client profile: ${path.join(directory, "profile.json")}`);
    expect(result.stdout).toContain("Next: npm run doctor");
    expect(result.stdout).not.toContain("@@board");
    const profile = JSON.parse(await fs.readFile(path.join(directory, "profile.json"), "utf8"));
    expect(profile.pipeline.default).toBe("direct");
    expect(profile.policies.capabilities.landingPageBuild).toBe(false);
    const invalid = spawnSync(process.execPath, [script, "--unknown"], { env, encoding: "utf8" });
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("Setup stopped: Unknown or incomplete option");
    expect(invalid.stdout).toBe("");
  });
});

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

describe("configure review regressions", () => {
  it("a partial environment write leaves no published file and allows a retry", async () => {
    const open = fs.open.bind(fs);
    const writeFile = fs.writeFile.bind(fs);
    const failWrite = async (file: Parameters<typeof fs.writeFile>[0]) => {
      await writeFile(file, "PARTIAL=1");
      throw new Error("injected write failure");
    };
    const direct = vi.spyOn(fs, "writeFile").mockImplementation(async (file, ...args) => {
      if (String(file) === path.join(projectRoot, ".env.local")) return failWrite(file);
      return writeFile(file, ...args);
    });
    const opened = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith(".tmp")) {
        const write = handle.writeFile.bind(handle);
        vi.spyOn(handle, "writeFile").mockImplementation(async () => {
          await write("PARTIAL=1");
          throw new Error("injected write failure");
        });
      }
      return handle;
    });
    await expect(configureClient({ ...options, directory }, dependencies())).rejects.toThrow("injected write failure");
    await expect(fs.lstat(path.join(projectRoot, ".env.local"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.readdir(projectRoot)).filter(file => file.endsWith(".tmp"))).toEqual([]);
    direct.mockRestore();
    opened.mockRestore();
    await configureClient({ ...options, directory }, dependencies());
  });

  it("publishes a complete synced private inode and exactly one concurrent configure wins", async () => {
    const execute = async () => {};
    const open = fs.open.bind(fs);
    const synced = new Set<string>();
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith(".tmp")) {
        expect(args.slice(1)).toEqual(["wx", 0o600]);
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, "sync").mockImplementation(async () => { await sync(); synced.add(String(args[0])); });
      }
      return handle;
    });
    const link = fs.link.bind(fs);
    const publish = vi.spyOn(fs, "link").mockImplementation(async (from, to) => {
      expect(synced.has(String(from))).toBe(true);
      expect(path.dirname(String(from))).toBe(projectRoot);
      expect((await fs.stat(from)).mode & 0o777).toBe(0o600);
      expect(await fs.readFile(from, "utf8")).toContain('PREVIEW_PORT="4399"');
      return link(from, to);
    });
    const results = await Promise.allSettled([directory, `${directory}-other`].map(destination =>
      configureClient({ ...options, directory: destination }, dependencies({ run: execute }))));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "CONFIGURE_EXISTS" } });
    expect(publish).toHaveBeenCalled();
    const winner = results.find(result => result.status === "fulfilled") as PromiseFulfilledResult<{ profilePath: string }>;
    expect(await fs.readFile(path.join(projectRoot, ".env.local"), "utf8")).toContain(JSON.stringify(winner.value.profilePath));
    await expect(fs.stat(winner.value.profilePath)).resolves.toBeDefined();
  });

  it.each([false, true])("temporary unlink failure preserves successful publication and any replacement inode: %s", async replace => {
    const unlink = fs.unlink.bind(fs);
    const envPath = path.join(projectRoot, ".env.local");
    let injected = false;
    vi.spyOn(fs, "unlink").mockImplementation(async file => {
      if (!injected && String(file).endsWith(".tmp")) {
        injected = true;
        if (replace) {
          await unlink(envPath);
          await fs.writeFile(envPath, "OTHER=1\n");
        }
        await unlink(file);
        throw new Error("injected cleanup failure");
      }
      return unlink(file);
    });
    await configureClient({ ...options, directory }, dependencies());
    expect(injected).toBe(true);
    if (replace) expect(await fs.readFile(envPath, "utf8")).toBe("OTHER=1\n");
    else expect(await fs.readFile(envPath, "utf8")).toContain('PREVIEW_PORT="4399"');
    await expect(fs.lstat(path.join(directory, "profile.json"))).resolves.toBeDefined();
  });

  it.each(["base", "ancestor"])("refuses reuse through a symlinked %s", async kind => {
    const { clientDirectory } = await existingProfile("one");
    const target = kind === "base" ? path.dirname(clientDirectory) : path.join(fixture, "home/Library");
    const moved = path.join(fixture, "moved");
    await fs.rename(target, moved);
    await fs.symlink(moved, target);
    await machine(["--reuse"], "CONFIGURE_NONE");
  });

  it.each(["symlink", "directory", "foreign owner"])("refuses a candidate changed after enumeration: %s", async kind => {
    const { clientDirectory } = await existingProfile("one");
    let candidateStats = 0;
    const lstat = async (file: string) => {
      const stat = await fs.lstat(file);
      if (file === clientDirectory && ++candidateStats === 1) {
        if (kind === "foreign owner") return Object.assign(stat, { uid: process.getuid!() + 1 });
        const moved = `${clientDirectory}-moved`;
        await fs.rename(clientDirectory, moved);
        if (kind === "symlink") await fs.symlink(moved, clientDirectory);
        else await fs.cp(moved, clientDirectory, { recursive: true });
      }
      return stat;
    };
    await machine(["--reuse"], "CONFIGURE_NONE", { lstat });
    await expect(fs.lstat(path.join(projectRoot, ".env.local"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("serializes repairs through read and rename without losing another writer's settings", async () => {
    simulatePorts(4324);
    const envPath = path.join(projectRoot, ".env.local");
    await fs.writeFile(envPath, "PREVIEW_PORT=4322\nKEEP=original\n");
    const reading = barrier();
    const proceed = barrier();
    const contended = barrier();
    const open = fs.open.bind(fs);
    let reads = 0;
    const startLock = (...args: Parameters<typeof spawn>) => {
      const child = spawn(...args);
      contended.release();
      return child;
    };
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]) === envPath) {
        if (++reads === 1) { reading.release(); await proceed.promise; }
        else contended.release(); // Make the pre-fix failure deterministic too.
      }
      return handle;
    });
    const rename = fs.rename.bind(fs);
    let replacements = 0;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to) === envPath && ++replacements === 1) {
        const text = await fs.readFile(from, "utf8");
        await fs.writeFile(from, text.replace("KEEP=original", "KEEP=updated"));
      }
      return rename(from, to);
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const first = runConfigure(["--repair-port", "--preview-port", "4325"], dependencies());
    await reading.promise;
    const second = runConfigure(["--repair-port", "--preview-port", "4326"], dependencies({ spawn: startLock }));
    await contended.promise;
    const readsWhileLocked = reads;
    proceed.release();
    expect(await Promise.all([first, second])).toEqual([0, 0]);
    expect(readsWhileLocked).toBe(1);
    expect(await fs.readFile(envPath, "utf8")).toBe("PREVIEW_PORT=4326\nKEEP=updated\n");
    expect((await fs.stat(path.join(projectRoot, ".campaign-board-configure.lock"))).mode & 0o777).toBe(0o600);
  });

  it("keeps a bindable current port byte for byte", async () => {
    const { attempts } = simulatePorts(4321);
    const envPath = path.join(projectRoot, ".env.local");
    const before = 'PREVIEW_PORT="4328"\r\nKEEP=1\r\n';
    await fs.writeFile(envPath, before);
    const stat = await fs.stat(envPath);
    await machine(["--repair-port"], "CONFIGURE_OK");
    expect(attempts).toEqual([4328]);
    expect(await fs.readFile(envPath, "utf8")).toBe(before);
    expect((await fs.stat(envPath)).ino).toBe(stat.ino);
    expect((await fs.stat(path.join(projectRoot, ".campaign-board-configure.lock"))).mode & 0o777).toBe(0o600);
  });

  it.each([0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0xd800, 0xdc00])("rejects unsafe Unicode U+%s in either answer", async code => {
    for (const key of ["name", "fact"]) {
      await machine(["--answers", await answersFile({ ...buyer, [key]: `text${String.fromCharCode(code)}` })], "CONFIGURE_ANSWERS_INVALID");
    }
  });

  it("keeps direction marks and valid surrogate pairs", async () => {
    await machine(["--answers", await answersFile({ name: "name\u200e\u200f", fact: "fact\u{1f600}" }), "--directory", directory], "CONFIGURE_OK");
  });

  it.each([
    ["--answers", "--name", "private"], ["--answers", "--fact", "private"],
    ...["--reuse", "--repair-port"].flatMap(mode => ["--name", "--fact", "--id", "--directory", "--locale", "--timezone", "--pipeline", "--enable-landing"].map(flag => [mode, flag, ...(flag === "--enable-landing" ? [] : ["private"])])),
  ])("rejects inapplicable machine flags %j", async (mode, ...flags) => {
    await machine([mode, ...(mode === "--answers" ? [await answersFile()] : []), ...flags], "CONFIGURE_FAILED");
  });

  it.each(["CONFIGURE_OK", "CONFIGURE_NONE"])("preserves %s when the final log write or close fails", async code => {
    if (code === "CONFIGURE_OK") await existingProfile("one");
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith("configure.log")) {
        const write = handle.write.bind(handle);
        vi.spyOn(handle, "write").mockImplementation((...writeArgs: Parameters<typeof handle.write>) => {
          if (String(writeArgs[0]).startsWith("CONFIGURE_")) return Promise.reject(new Error("log unavailable"));
          return write(...writeArgs);
        });
        const close = handle.close.bind(handle);
        vi.spyOn(handle, "close").mockImplementation(async () => { await close(); throw new Error("close failed"); });
      }
      return handle;
    });
    const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await runConfigure(["--reuse", "--preview-port", "4399"], dependencies())).toBe(code === "CONFIGURE_OK" ? 0 : 20);
    expect(stdout.mock.calls.at(-1)?.[0]).toContain(`code=${code}`);
  });

  it("uses the local calendar date for fallback ids", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 0, 2, 0, 30));
    // Force UTC's date to differ, independent of the test runner's timezone.
    vi.spyOn(Date.prototype, "toISOString").mockReturnValue("2026-01-01T22:30:00.000Z");
    const result = await configureClient({ answers: await answersFile({ ...buyer, name: "\u05e2\u05e1\u05e7" }), directory, previewPort: "4399" }, dependencies());
    expect(JSON.parse(await fs.readFile(result.profilePath, "utf8")).tenant.id).toMatch(/^client-20260102-[a-f0-9]{4}$/);
  });
});

describe("configure round two regressions", () => {
  it.each([false, true])("locks fresh profile publication and rollback before reuse discovery (failure: %s)", async fail => {
    const published = barrier();
    const proceed = barrier();
    const started = barrier();
    const clientDirectory = defaultClientDirectory(options.id, dependencies());
    const write = fs.writeFile.bind(fs);
    vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
      await write(...args);
      if (String(args[0]) === path.join(clientDirectory, "profile.json")) {
        published.release();
        await proceed.promise;
        if (fail) throw new Error("profile publication failure");
      }
    });
    const fresh = configureClient(options, dependencies({ run: async () => {} })).then(
      () => "ok", error => error.message,
    );
    await published.promise;
    let discovered = false;
    vi.spyOn(console, "log").mockImplementation(() => {});
    const reuse = runConfigure(["--reuse", "--preview-port", "4399"], dependencies({
      spawn: (...args: Parameters<typeof spawn>) => { const child = spawn(...args); started.release(); return child; },
      lstat: async (file: string) => { discovered = true; started.release(); return fs.lstat(file); },
    }));
    await started.promise;
    const discoveredWhileLocked = discovered;
    proceed.release();
    expect(await fresh).toBe(fail ? "profile publication failure" : "ok");
    expect(await reuse).toBe(20);
    expect(discoveredWhileLocked).toBe(false);
    if (fail) {
      await expect(fs.stat(clientDirectory)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.stat(path.join(projectRoot, ".env.local"))).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      const profile = path.join(clientDirectory, "profile.json");
      expect(await fs.readFile(path.join(projectRoot, ".env.local"), "utf8")).toContain(JSON.stringify(profile));
      await expect(fs.stat(profile)).resolves.toBeDefined();
    }
  });

  async function lockHolder() {
    const child = spawn("/usr/bin/perl", ["-MFcntl=:flock", "-e",
      'umask 077; open(my $f, ">>", $ARGV[0]) or die; flock($f, LOCK_EX) or die; $|=1; print "ready\\n"; while (<STDIN>) {}',
      path.join(projectRoot, ".campaign-board-configure.lock")], { stdio: ["pipe", "pipe", "pipe"] });
    await once(child.stdout, "data");
    return child;
  }

  it("a SIGKILLed advisory holder releases immediately without deleting the lock file", async () => {
    const holder = await lockHolder();
    const started = barrier();
    const envPath = path.join(projectRoot, ".env.local");
    await fs.writeFile(envPath, "PREVIEW_PORT=4322\n");
    const identity = await fs.stat(path.join(projectRoot, ".campaign-board-configure.lock"));
    const result = machine(["--repair-port", "--preview-port", "4327"], "CONFIGURE_OK", {
      spawn: (...args: Parameters<typeof spawn>) => { const child = spawn(...args); started.release(); return child; },
    });
    try {
      await started.promise;
      const ended = once(holder, "close");
      holder.kill("SIGKILL");
      await ended;
      await result;
      expect(await fs.readFile(envPath, "utf8")).toBe("PREVIEW_PORT=4327\n");
      expect((await fs.stat(path.join(projectRoot, ".campaign-board-configure.lock"))).ino).toBe(identity.ino);
    } finally { holder.kill("SIGKILL"); }
  });

  it("bounds lock contention at 30 seconds and reports the Hebrew busy line with exit 10", async () => {
    const holder = await lockHolder();
    const started = Date.now();
    try {
      await machine(["--reuse"], "CONFIGURE_BUSY");
      expect(Date.now() - started).toBeGreaterThanOrEqual(29_000);
      expect(Date.now() - started).toBeLessThan(35_000);
    } finally {
      const ended = once(holder, "close");
      holder.stdin.end();
      await ended;
    }
  }, 40_000);

  it("killing configure closes the child stdin and releases its kernel lock", async () => {
    const script = pathToFileURL(path.resolve("scripts/configure-client.mjs")).href;
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { configureClient } from ${JSON.stringify(script)};
      await configureClient(${JSON.stringify({ ...options, directory })}, {
        projectRoot: ${JSON.stringify(projectRoot)}, platform: "darwin",
        run: async () => { console.log("holding"); await new Promise(() => {}); }
      });
    `], { stdio: ["ignore", "pipe", "pipe"] });
    try {
      await once(child.stdout, "data");
      const ended = once(child, "close");
      child.kill("SIGKILL");
      await ended;
      await fs.writeFile(path.join(projectRoot, ".env.local"), "PREVIEW_PORT=4322\n");
      await machine(["--repair-port", "--preview-port", "4328"], "CONFIGURE_OK");
    } finally { child.kill("SIGKILL"); }
  });

  for (const mode of ["pick", "repair"]) it(`${mode} skips a port held on 0.0.0.0`, async context => {
    await requireFreePortRange(context);
    const listener = net.createServer(socket => socket.end());
    try {
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(4322, "0.0.0.0", resolve);
      });
    } catch (error) {
      const reason = `Wildcard listener cannot bind: ${(error as NodeJS.ErrnoException).code}`;
      console.warn(reason);
      context.skip(reason);
    }
    servers.push(listener);
    const envPath = path.join(projectRoot, ".env.local");
    if (mode === "pick") {
      await machine(["--answers", await answersFile(), "--directory", directory], "CONFIGURE_OK", {}, true);
      expect(await fs.readFile(envPath, "utf8")).toContain('PREVIEW_PORT="4323"');
    } else {
      await fs.writeFile(envPath, "KEEP=1\nPREVIEW_PORT=4322\n");
      await machine(["--repair-port"], "CONFIGURE_OK");
      expect(await fs.readFile(envPath, "utf8")).toBe("KEEP=1\nPREVIEW_PORT=4323\n");
    }
  });

  it("probes connections only after closing a successful bind and bounds the probe to 500 ms", async () => {
    const { closed } = simulatePorts(4321);
    const attempted: number[] = [];
    // createConnection is overloaded; the mock receives the options object.
    vi.mocked(net.createConnection).mockImplementation((...args: unknown[]) => {
      const address = args[0] as net.TcpNetConnectOpts;
      const port = address.port;
      expect(closed).toContain(port);
      expect(address).toMatchObject({ host: "127.0.0.1" });
      attempted.push(port);
      const socket = new EventEmitter();
      Object.assign(socket, {
        setTimeout: (ms: number) => { expect(ms).toBe(500); return socket; },
        destroy: vi.fn(() => socket),
      });
      queueMicrotask(() => socket.emit(port === 4322 ? "connect" : "timeout"));
      return socket as net.Socket;
    });
    await machine(["--answers", await answersFile(), "--directory", directory], "CONFIGURE_OK", {}, true);
    expect(attempted).toEqual([4322, 4323]);
    expect(await fs.readFile(path.join(projectRoot, ".env.local"), "utf8")).toContain('PREVIEW_PORT="4323"');
  });

  it("repair opens exclusively and syncs the complete temporary file before rename", async () => {
    const envPath = path.join(projectRoot, ".env.local");
    await fs.writeFile(envPath, "PREVIEW_PORT=4322\nKEEP=1\n", { mode: 0o640 });
    const open = fs.open.bind(fs);
    let synced = false;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith(".tmp")) {
        expect(args.slice(1)).toEqual(["wx", 0o640]);
        const sync = handle.sync.bind(handle);
        vi.spyOn(handle, "sync").mockImplementation(async () => { await sync(); synced = true; });
      }
      return handle;
    });
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      expect(synced).toBe(true);
      expect(await fs.readFile(from, "utf8")).toBe("PREVIEW_PORT=4327\nKEEP=1\n");
      return rename(from, to);
    });
    await machine(["--repair-port", "--preview-port", "4327"], "CONFIGURE_OK");
  });

  it("cleans an opened temporary file even when its stat fails", async () => {
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).endsWith(".tmp")) vi.spyOn(handle, "stat").mockRejectedValue(new Error("stat failed"));
      return handle;
    });
    await machine(["--answers", await answersFile(), "--directory", directory], "CONFIGURE_FAILED");
    expect((await fs.readdir(projectRoot)).filter(file => file.endsWith(".tmp"))).toEqual([]);
  });

  it.each(["exists", "repair success", "repair failure"])("cleanup unlink errors preserve the main outcome: %s", async mode => {
    const envPath = path.join(projectRoot, ".env.local");
    const before = "PREVIEW_PORT=4322\nKEEP=1\n";
    const unlink = fs.unlink.bind(fs);
    vi.spyOn(fs, "unlink").mockImplementation(async file => {
      if (String(file).endsWith(".tmp")) throw Object.assign(new Error("cleanup failure"), { code: "EACCES" });
      return unlink(file);
    });
    if (mode === "exists") {
      vi.spyOn(fs, "link").mockImplementation(async () => {
        await fs.writeFile(envPath, before);
        throw Object.assign(new Error("already exists"), { code: "EEXIST" });
      });
      await machine(["--answers", await answersFile(), "--directory", directory], "CONFIGURE_EXISTS");
    } else {
      await fs.writeFile(envPath, before);
      if (mode === "repair failure") vi.spyOn(fs, "rename").mockRejectedValue(new Error("rename failure"));
      await machine(["--repair-port", "--preview-port", "4327"], mode === "repair success" ? "CONFIGURE_OK" : "CONFIGURE_FAILED");
    }
    expect(await fs.readFile(envPath, "utf8")).toBe(mode === "repair success" ? before.replace("4322", "4327") : before);
  });

  it("logs a fixed production rebuild reminder after successful repair only", async () => {
    const envPath = path.join(projectRoot, ".env.local");
    await fs.writeFile(envPath, "PREVIEW_PORT=4322\n");
    await machine(["--repair-port", "--preview-port", "4327"], "CONFIGURE_OK");
    const logPath = path.join(fixture, "home/.campaign-board/logs/configure.log");
    const reminder = "Production build must be rebuilt after preview port repair.";
    expect(await fs.readFile(logPath, "utf8")).toContain(reminder);
    await fs.writeFile(logPath, "");
    await fs.writeFile(envPath, "NO_PORT=1\n");
    await machine(["--repair-port"], "CONFIGURE_FAILED");
    expect(await fs.readFile(logPath, "utf8")).not.toContain(reminder);
  });
});

describe("claimed incomplete directory recovery (round 3)", () => {
  async function interruptedClient() {
    const target = defaultClientDirectory("confidential-buyer", dependencies());
    const marker = createHash("sha256").update(JSON.stringify([projectRoot, buyer.name, buyer.fact])).digest("hex") + "\n";
    await fs.mkdir(target, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(target, ".incomplete"), marker, { mode: 0o600 });
    await fs.mkdir(path.join(target, "data"));
    await fs.writeFile(path.join(target, "sentinel"), "original");
    return { target, base: path.dirname(target), marker, answers: await answersFile() };
  }

  it("preserves a replacement swapped in after marker validation and before claim", async () => {
    const { target, base, marker, answers } = await interruptedClient();
    const moved = path.join(base, "saved-original");
    const open = fs.open.bind(fs);
    let swapped = false;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]) === path.join(target, ".incomplete") && !swapped) {
        const read = handle.readFile.bind(handle);
        vi.spyOn(handle, "readFile").mockImplementation(async (...readArgs) => {
          const content = await read(...readArgs);
          swapped = true;
          await fs.rename(target, moved);
          await fs.mkdir(target, { mode: 0o700 });
          // Even a copied valid marker cannot authorize deleting a new inode.
          await fs.writeFile(path.join(target, ".incomplete"), marker, { mode: 0o600 });
          await fs.writeFile(path.join(target, "sentinel"), "replacement");
          return content;
        });
      }
      return handle;
    });
    await machine(["--answers", answers], "CONFIGURE_EXISTS");
    expect(swapped).toBe(true);
    expect(await fs.readFile(path.join(target, "sentinel"), "utf8")).toBe("replacement");
    expect(await fs.readFile(path.join(moved, "sentinel"), "utf8")).toBe("original");
    expect((await fs.readdir(base)).filter(name => name.includes(".removing-"))).toEqual([]);
  });

  it.each(["marker", "data", "occupied original"])("revalidates the claimed directory and preserves it on %s mismatch", async kind => {
    const { target, answers } = await interruptedClient();
    const rename = fs.rename.bind(fs);
    let claimed = "";
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      await rename(from, to);
      if (String(from) !== target) return;
      claimed = String(to);
      if (kind === "data") await fs.writeFile(path.join(claimed, "data", "buyer.json"), "private");
      else await fs.writeFile(path.join(claimed, ".incomplete"), "changed");
      if (kind === "occupied original") {
        await fs.mkdir(target);
        await fs.writeFile(path.join(target, "sentinel"), "unrelated");
      }
    });
    await machine(["--answers", answers], "CONFIGURE_EXISTS");
    expect(claimed).toMatch(/\.confidential-buyer\.claiming-[0-9a-f]{16}$/);
    const preserved = kind === "occupied original" ? claimed : target;
    expect(await fs.readFile(path.join(preserved, "sentinel"), "utf8")).toBe("original");
    if (kind === "data") expect(await fs.readFile(path.join(preserved, "data", "buyer.json"), "utf8")).toBe("private");
    if (kind === "occupied original") {
      expect(await fs.readFile(path.join(target, "sentinel"), "utf8")).toBe("unrelated");
      // An unverified claim is never swept by a later run.
      vi.restoreAllMocks();
      await fs.rm(target, { recursive: true });
      await machine(["--answers", answers], "CONFIGURE_OK");
      expect(await fs.readFile(path.join(claimed, "sentinel"), "utf8")).toBe("original");
    }
  });

  it.each(["entries", "symlink", "file"])("preserves buyer data when data contains %s", async kind => {
    const { target, answers } = await interruptedClient();
    const data = path.join(target, "data");
    if (kind === "entries") await fs.writeFile(path.join(data, "buyer.json"), "private");
    else {
      await fs.rmdir(data);
      if (kind === "file") await fs.writeFile(data, "private");
      else await fs.symlink(fixture, data);
    }
    const remove = vi.spyOn(fs, "rm");
    await machine(["--answers", answers], "CONFIGURE_EXISTS");
    expect(remove).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(target, "sentinel"), "utf8")).toBe("original");
    expect(await fs.readFile(answers, "utf8")).toBe(JSON.stringify(buyer));
  });

  it("retries after claimed deletion lost its marker and then failed", async () => {
    const { target, base, answers } = await interruptedClient();
    const rm = fs.rm.bind(fs);
    let claimed = "";
    const remove = vi.spyOn(fs, "rm").mockImplementation(async (file, opts) => {
      if (String(file) === target || String(file).includes(".removing-")) {
        claimed = String(file);
        await fs.unlink(path.join(claimed, ".incomplete"));
        throw Object.assign(new Error("interrupted removal"), { code: "EACCES" });
      }
      return rm(file, opts);
    });
    await machine(["--answers", answers], "CONFIGURE_FAILED");
    expect(claimed).toMatch(/\.confidential-buyer\.removing-[0-9a-f]{16}$/);
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(claimed, "sentinel"), "utf8")).toBe("original");
    remove.mockRestore();
    await machine(["--answers", answers], "CONFIGURE_OK");
    expect(await fs.readdir(base)).toEqual(["confidential-buyer"]);
  });

  it("never sweeps claim-shaped siblings in the parent of an explicit destination", async () => {
    const answers = await answersFile();
    const sibling = path.join(path.dirname(directory), ".backup.removing-0123456789abcdef");
    await fs.mkdir(sibling, { mode: 0o700 });
    await fs.writeFile(path.join(sibling, "sentinel"), "unrelated");
    await machine(["--answers", answers, "--directory", directory], "CONFIGURE_OK");
    expect(await fs.readFile(path.join(sibling, "sentinel"), "utf8")).toBe("unrelated");
  });

  it("keeps a recorded claim that is replaced while its record is read", async () => {
    const { base, answers } = await interruptedClient();
    const claim = path.join(base, ".a.removing-0123456789abcdef");
    await fs.mkdir(claim);
    await fs.writeFile(path.join(claim, "sentinel"), "verified");
    const stat = await fs.lstat(claim);
    await fs.writeFile(`${claim}.verified`, `${stat.dev}:${stat.ino}\n`, { mode: 0o600 });
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (file, ...rest) => {
      const handle = await open(file, ...rest);
      if (String(file) === `${claim}.verified`) {
        await fs.rename(claim, path.join(base, "saved-verified"));
        await fs.mkdir(claim);
        await fs.writeFile(path.join(claim, "sentinel"), "replacement");
      }
      return handle;
    });
    await machine(["--answers", answers], "CONFIGURE_OK");
    vi.restoreAllMocks();
    const purging = (await fs.readdir(base)).filter(name => name.startsWith(".a.purging-"));
    expect(purging).toHaveLength(1);
    expect(await fs.readFile(path.join(base, purging[0], "sentinel"), "utf8")).toBe("replacement");
  });

  it("sweeps only owned real directories with the exact bounded claim name", async () => {
    const { base, answers } = await interruptedClient();
    const suffix = ".removing-0123456789abcdef";
    const valid = [`.a${suffix}`, `.${"a".repeat(63)}${suffix}`];
    const ignored = [`.bad_id${suffix}`, `.a${suffix}0`, ".uppercase.removing-0123456789abcdeF", `.a-${suffix}`, `.${"a".repeat(64)}${suffix}`, `.link${suffix}`, `.file${suffix}`, `.foreign${suffix}`];
    for (const name of [...valid, ...ignored.filter(name => !name.startsWith(".link") && !name.startsWith(".file"))]) {
      await fs.mkdir(path.join(base, name));
      await fs.writeFile(path.join(base, name, "sentinel"), name);
    }
    // Valid claims carry the verification record configure writes beside them.
    for (const name of valid) {
      const stat = await fs.lstat(path.join(base, name));
      await fs.writeFile(path.join(base, `${name}.verified`), `${stat.dev}:${stat.ino}\n`, { mode: 0o600 });
    }
    // Same exact name pattern but no record, or a record naming another directory: preserved.
    const unrecorded = `.norecord${suffix}`;
    const mismatched = `.mismatch${suffix}`;
    for (const name of [unrecorded, mismatched]) {
      await fs.mkdir(path.join(base, name));
      await fs.writeFile(path.join(base, name, "sentinel"), name);
    }
    await fs.writeFile(path.join(base, `${mismatched}.verified`), "1:2\n", { mode: 0o600 });
    ignored.push(unrecorded, mismatched, `${mismatched}.verified`);
    await fs.symlink(fixture, path.join(base, `.link${suffix}`));
    await fs.writeFile(path.join(base, `.file${suffix}`), "keep");
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
      const stat = await lstat(...args);
      if (String(args[0]) === path.join(base, `.foreign${suffix}`)) Object.assign(stat, { uid: process.getuid!() + 1 });
      return stat;
    });
    await machine(["--answers", answers], "CONFIGURE_OK");
    expect((await fs.readdir(base)).sort()).toEqual([...ignored, "confidential-buyer"].sort());
    expect((await fs.lstat(path.join(base, `.link${suffix}`))).isSymbolicLink()).toBe(true);
    for (const name of ignored.filter(name => !name.startsWith(".link") && !name.startsWith(".file") && !name.endsWith(".verified"))) {
      expect(await fs.readFile(path.join(base, name, "sentinel"), "utf8")).toBe(name);
    }
  });
});

describe("configure lock file safety (round 3)", () => {
  it.each(["symlink", "hardlink"] as const)("refuses a %s at the lock path and leaves its target untouched", async (kind) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "configure-lock-"));
    try {
      const outside = path.join(root, "outside.txt");
      await fs.writeFile(outside, "keep\n", { mode: 0o755 });
      await fs.chmod(outside, 0o755);
      const board = path.join(root, "board");
      await fs.mkdir(board);
      const lock = path.join(board, ".campaign-board-configure.lock");
      if (kind === "symlink") await fs.symlink(outside, lock);
      else await fs.link(outside, lock);
      const operation = vi.fn(async () => "ran");
      await expect(withConfigurationLock(board, operation)).rejects.toMatchObject({ code: "CONFIGURE_FAILED" });
      expect(operation).not.toHaveBeenCalled();
      expect((await fs.stat(outside)).mode & 0o777).toBe(0o755);
      expect(await fs.readFile(outside, "utf8")).toBe("keep\n");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("creates a private regular lock file and runs the operation", async () => {
    const board = await fs.mkdtemp(path.join(os.tmpdir(), "configure-lock-"));
    try {
      await expect(withConfigurationLock(board, async () => "ran")).resolves.toBe("ran");
      const info = await fs.lstat(path.join(board, ".campaign-board-configure.lock"));
      expect(info.isFile()).toBe(true);
      expect(info.mode & 0o777).toBe(0o600);
    } finally {
      await fs.rm(board, { recursive: true, force: true });
    }
  });
});
