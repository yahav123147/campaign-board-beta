import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import net from "node:net";
import { EventEmitter } from "node:events";
import { X509Certificate } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import {
  claudeChecks, claudeSubscriptionCheck, loadRelevantEnvironment,
  memoryCheck, diskCheck, networkInspectionCheck, probeTlsHost,
  formatDoctorJson, formatDoctorReport,
} from "../../scripts/doctor.mjs";

const repo = path.resolve(import.meta.dirname, "../..");
const exec = promisify(execFile);
const temporary: string[] = [];
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "doctor-install-")));
  temporary.push(root);
  await fs.mkdir(path.join(root, "install"));
  await fs.mkdir(path.join(root, "orchestrator"));
  await fs.copyFile(path.join(repo, "orchestrator/claudeBin.mjs"), path.join(root, "orchestrator/claudeBin.mjs"));
  for (const name of ["rules.json", "endpoints.txt", "mozilla-roots.txt"]) {
    await fs.copyFile(path.join(repo, "install", name), path.join(root, "install", name));
  }
  return root;
}
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(temporary.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
const auth = (fields: object = {}) => ({
  ok: true,
  stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty",
    email: "private-email-canary@example.com", org: "private-org-canary", accountUuid: "private-id-canary", ...fields }),
  stderr: "", code: 0,
});

describe("doctor install subscription and CLI", () => {
  it.each([
    [{ subscriptionType: "max" }, "pass"],
    [{ subscriptionType: " Max " }, "pass"],
    [{ subscriptionType: "pro", planTier: "max_20x" }, "fail"],
    [{ subscriptionType: "max_20x" }, "fail"],
    [{ planTier: "max_20x" }, "pass"],
    [{ planTier: "pro" }, "fail"],
    [{}, "warn"],
    [{ subscriptionType: "" }, "warn"],
  ])("assesses only the documented tier fields: %j", async (fields, status) => {
    const result = await claudeSubscriptionCheck({ root: repo, authResponse: auth(fields) });
    expect(result.status).toBe(status);
    if (status !== "pass") expect(result.action).toMatch(/Max/);
    expect(JSON.stringify(result)).not.toMatch(/private-|API key/);
  });

  it("warns on command failure and invalid JSON, and fails on missing or invalid rules", async () => {
    for (const response of [{ ...auth({ subscriptionType: "max" }), ok: false }, { ...auth(), stdout: "{" }]) {
      expect((await claudeSubscriptionCheck({ root: repo, authResponse: response })).status).toBe("warn");
    }
    const root = await fixture();
    for (const value of ["{", "{}", '{"schema":1,"claude":{"requiredSubscriptionType":42}}']) {
      await fs.writeFile(path.join(root, "install/rules.json"), value);
      expect((await claudeSubscriptionCheck({ root, authResponse: auth() })).status).toBe("fail");
    }
    await fs.rm(path.join(root, "install/rules.json"));
    expect((await claudeSubscriptionCheck({ root, authResponse: auth() })).status).toBe("fail");
  });

  it("reads the required tier from the supplied checkout", async () => {
    const root = await fixture();
    const file = path.join(root, "install/rules.json");
    const rules = JSON.parse(await fs.readFile(file, "utf8"));
    rules.claude.requiredSubscriptionType = "enterprise";
    await fs.writeFile(file, JSON.stringify(rules));
    expect((await claudeSubscriptionCheck({ root, authResponse: auth({ subscriptionType: "enterprise" }) })).status).toBe("pass");
  });

  it.each([undefined, "", " \t\n "])("uses one auth call and PATH when the override is unset or blank: %j", async value => {
    const runCommand = vi.fn(async (_file, args) => args[0] === "--version"
      ? { ok: true, stdout: "2.1.328", stderr: "", code: 0 } : auth({ planTier: "max_20x" }));
    const checks = await claudeChecks(value === undefined ? {} : { CAMPAIGN_COUNCIL_CLAUDE_BIN: value }, { root: repo, runCommand });
    expect(checks.map(check => check.status)).toEqual(["pass", "pass", "pass"]);
    expect(runCommand.mock.calls.map(call => [call[0], call[1]])).toEqual([
      ["claude", ["--version"]], ["claude", ["auth", "status", "--json"]],
    ]);
    expect(formatDoctorReport(checks) + formatDoctorJson(checks)).not.toMatch(/private-/);
  });

  it("falls back to PATH for relative, missing, directory and non-executable overrides", async () => {
    const root = await fixture();
    const file = path.join(root, "not executable");
    await fs.writeFile(file, "no", { mode: 0o600 });
    for (const value of ["relative", path.join(root, "missing"), root, file]) {
      const runCommand = vi.fn(async () => ({ ok: false, stdout: "", stderr: "", code: 1 }));
      const checks = await claudeChecks({ CAMPAIGN_COUNCIL_CLAUDE_BIN: value }, { root, runCommand });
      expect(checks.find(check => check.id === "claude-cli")).toMatchObject({ status: "fail", summary: expect.stringMatching(/PATH/) });
      expect(checks.find(check => check.id === "claude-max-subscription")?.status).toBe("warn");
      expect(runCommand).toHaveBeenCalledExactlyOnceWith("claude", ["--version"], expect.any(Object));
    }
  });

  it("loads the override from .env.local with environment precedence", async () => {
    const root = await fixture();
    vi.stubEnv("CAMPAIGN_COUNCIL_CLAUDE_BIN", undefined);
    await fs.writeFile(path.join(root, ".env.local"), 'CAMPAIGN_COUNCIL_CLAUDE_BIN="/path with spaces/claude"\n');
    expect((await loadRelevantEnvironment(root)).CAMPAIGN_COUNCIL_CLAUDE_BIN).toBe("/path with spaces/claude");
    vi.stubEnv("CAMPAIGN_COUNCIL_CLAUDE_BIN", "/shell/claude");
    expect((await loadRelevantEnvironment(root)).CAMPAIGN_COUNCIL_CLAUDE_BIN).toBe("/shell/claude");
  });

  it("reports an ignored saved path even when PATH Claude is healthy and logging was deduplicated", async () => {
    const root = await fixture();
    const env = { CAMPAIGN_COUNCIL_CLAUDE_BIN: path.join(root, "missing-claude") };
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runCommand = vi.fn(async (_file, args) => args[0] === "--version"
      ? { ok: true, stdout: "2.1.328", stderr: "", code: 0 } : auth({ subscriptionType: "max" }));
    for (let attempt = 0; attempt < 2; attempt++) {
      const checks = await claudeChecks(env, { root, runCommand });
      expect(checks.find(check => check.id === "claude-cli-override")).toMatchObject({
        status: "warn", summary: expect.stringContaining("cannot resolve an existing regular file"), action: expect.any(String),
      });
      expect(checks.filter(check => check.id !== "claude-cli-override").map(check => check.status)).toEqual(["pass", "pass", "pass"]);
      expect(formatDoctorReport(checks)).toContain("WARN");
      expect(JSON.parse(formatDoctorJson(checks)).checks).toContainEqual(expect.objectContaining({ id: "claude-cli-override", status: "warn" }));
    }
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it("has no Claude credential-store reader", async () => {
    const source = await fs.readFile(path.join(repo, "scripts/doctor.mjs"), "utf8");
    expect(source).not.toMatch(/\.credentials\.json|find-generic-password|readClaudeSubscriptionTier|Claude Code-credentials/);
  });
});

describe("doctor resources", () => {
  it.each([{ softens: ["memory"] }, { softens: [] }])("softens only the ids listed in the rules: %j", async ({ softens }) => {
    const root = await fixture();
    const file = path.join(root, "install/rules.json");
    const rules = JSON.parse(await fs.readFile(file, "utf8"));
    rules.ciRunner.softens = softens;
    await fs.writeFile(file, JSON.stringify(rules));
    const env = { CAMPAIGN_BOARD_CI_RUNNER: "1", RUNNER_ENVIRONMENT: "github-hosted" };
    const memory = await memoryCheck({ root, totalmem: () => 4 * 2 ** 30, env });
    const disk = await diskCheck({ root, statfs: async () => ({ bavail: 1, bsize: 1024 }), env });
    expect(memory.status).toBe(softens.includes("memory") ? "warn" : "fail");
    expect(disk.status).toBe("fail");
    expect(disk.summary).not.toContain("(CI runner)");
  });

  it.each([undefined, null, "memory", ["memory", 42], {}].map(softens => ({ softens })))("rejects invalid CI softens rules: %j", async ({ softens }) => {
    const root = await fixture();
    const file = path.join(root, "install/rules.json");
    const rules = JSON.parse(await fs.readFile(file, "utf8"));
    rules.ciRunner.softens = softens;
    await fs.writeFile(file, JSON.stringify(rules));
    for (const check of [await memoryCheck({ root }), await diskCheck({ root })]) {
      expect(check).toMatchObject({ status: "fail", summary: "install/rules.json is missing, unreadable, or invalid." });
    }
  });
  it.each([[7.49, "fail"], [7.5, "warn"], [8, "warn"], [15.49, "warn"], [15.5, "pass"], [16, "pass"]])(
    "applies memory tolerance at %s GiB", async (gb, status) => {
      const result = await memoryCheck({ root: repo, totalmem: () => Number(gb) * 2 ** 30, env: {} });
      expect(result.status).toBe(status);
      if (status === "warn") expect(result.action).toContain("close other programs during a run");
    });

  it.each([["darwin", 14.99, "fail"], ["darwin", 15, "pass"], ["linux", 24.99, "fail"], ["linux", 25, "pass"]])(
    "checks available space on the home volume for %s at %s GiB", async (platform, gb, status) => {
      const statfs = vi.fn(async () => ({ bavail: Number(gb) * 2 ** 20, bsize: 1024, bfree: 999999999999 }));
      const result = await diskCheck({ root: repo, platform, home: "/home/with spaces", statfs, env: {} });
      expect(result.status).toBe(status);
      expect(statfs).toHaveBeenCalledWith("/home/with spaces");
    });

  it.each([
    [{}, "fail"], [{ CAMPAIGN_BOARD_CI_RUNNER: "1" }, "fail"],
    [{ RUNNER_ENVIRONMENT: "github-hosted" }, "fail"],
    [{ CAMPAIGN_BOARD_CI_RUNNER: "1", RUNNER_ENVIRONMENT: "self-hosted" }, "fail"],
    [{ CAMPAIGN_BOARD_CI_RUNNER: "0", RUNNER_ENVIRONMENT: "github-hosted" }, "fail"],
    [{ CAMPAIGN_BOARD_CI_RUNNER: "1", RUNNER_ENVIRONMENT: "github-hosted" }, "warn"],
  ])("softens only resource failures on the configured runner: %j", async (env, status) => {
    const checks = await Promise.all([
      memoryCheck({ root: repo, totalmem: () => 4 * 2 ** 30, env }),
      diskCheck({ root: repo, statfs: async () => ({ bavail: 1, bsize: 1024 }), env }),
    ]);
    for (const check of checks) {
      expect(check.status).toBe(status);
      expect(check.summary.includes("(CI runner)")).toBe(status === "warn");
    }
    expect((await claudeSubscriptionCheck({ root: repo, authResponse: auth({ subscriptionType: "pro" }) })).status).toBe("fail");
  });

  it("honors edited thresholds and CI variable names in the selected root", async () => {
    const root = await fixture();
    const file = path.join(root, "install/rules.json");
    const rules = JSON.parse(await fs.readFile(file, "utf8"));
    rules.memory = { minGB: 32, recommendedGB: 64, toleranceGB: 1 };
    rules.mac.minFreeDiskGB = 100;
    rules.ciRunner.variable = "CUSTOM_CI";
    await fs.writeFile(file, JSON.stringify(rules));
    expect((await memoryCheck({ root, totalmem: () => 16 * 2 ** 30, env: {} })).status).toBe("fail");
    expect((await diskCheck({ root, platform: "darwin", statfs: async () => ({ bavail: 50, bsize: 2 ** 30 }), env: {} })).status).toBe("fail");
    expect((await memoryCheck({ root, totalmem: () => 16 * 2 ** 30, env: { CUSTOM_CI: "1", RUNNER_ENVIRONMENT: "github-hosted" } })).status).toBe("warn");
  });

  it("fails cleanly for missing/invalid rules and failed filesystem inspection", async () => {
    const root = await fixture();
    for (const value of ["{", "{}", '{"schema":1,"memory":{"minGB":8,"recommendedGB":4,"toleranceGB":0}}']) {
      await fs.writeFile(path.join(root, "install/rules.json"), value);
      expect((await memoryCheck({ root })).status).toBe("fail");
      expect((await diskCheck({ root })).status).toBe("fail");
    }
    await fs.rm(path.join(root, "install/rules.json"));
    expect((await memoryCheck({ root })).status).toBe("fail");
    expect((await diskCheck({ root })).status).toBe("fail");
    expect((await diskCheck({ root: repo, statfs: async () => { throw new Error("private diagnostic"); } })).status).toBe("fail");
  });
});

describe("doctor JSON CLI", () => {
  it.each([
    { args: ["--json", "--unknown=/private/account@example.com"], code: 2, internal: false },
    { args: ["--unknown=/private/account@example.com", "--json"], code: 2, internal: false },
    { args: ["--json", "--help"], code: 0, internal: false },
    { args: ["-h", "--json"], code: 0, internal: false },
    { args: ["--json"], code: 2, internal: true },
  ])("emits one schema-1 object for early exit: %j", async ({ args, code, internal }) => {
    const root = await fixture();
    await fs.mkdir(path.join(root, "scripts"));
    for (const file of ["doctor.mjs", "browser-executable.mjs"]) {
      await fs.copyFile(path.join(repo, "scripts", file), path.join(root, "scripts", file));
    }
    await fs.writeFile(path.join(root, "install/endpoints.txt"), "invalid\n");
    const preload = path.join(root, "failure.mjs");
    await fs.writeFile(preload, 'import os from "node:os"; os.homedir = () => { throw new Error("/private/account@example.com private-org-canary \\u001b[31m"); };');
    const result = await exec(process.execPath, [
      ...(internal ? ["--import", preload] : []), path.join(root, "scripts/doctor.mjs"), ...args,
    ], { env: { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: root, NODE_ENV: "test" }, timeout: 30000 })
      .then(value => ({ ...value, code: 0 }), error => error as { stdout: string; stderr: string; code: number });
    expect(result.code).toBe(code);
    const summary = code === 0 ? "Usage: node scripts/doctor.mjs [--json]"
      : internal ? "The doctor stopped because of an unexpected internal error. No changes were made."
        : "doctor does not accept positional arguments. Use --help for usage.";
    expect(JSON.parse(result.stdout)).toEqual({ schema: 1, ok: code === 0,
      checks: [{ id: "doctor", status: code === 0 ? "pass" : "fail", summary, action: "" }] });
    expect(result.stderr).toBe(code === 0 ? "" : `${summary}\n`);
    expect(result.stdout + result.stderr).not.toMatch(/private|account@example|\u001b/);
  });
  it("removes terminal control sequences from the JSON fields", () => {
    const report = JSON.parse(formatDoctorJson([{ id: "probe", status: "warn", title: "Probe",
      summary: "\u001b[31mWarning\u001b[0m", action: "\u001b[32mRetry\u001b[0m" }]));
    expect(report.checks[0]).toEqual({ id: "probe", status: "warn", summary: "Warning", action: "Retry" });
  });
  it("emits exactly one object with every check, keeps text mode, and never exposes auth identity", async () => {
    const root = await fixture();
    await fs.mkdir(path.join(root, "scripts"));
    for (const file of ["doctor.mjs", "browser-executable.mjs"]) {
      await fs.copyFile(path.join(repo, "scripts", file), path.join(root, "scripts", file));
    }
    // Invalid endpoints fail locally so this CLI test never uses the internet.
    await fs.writeFile(path.join(root, "install/endpoints.txt"), "invalid\n");
    const bin = path.join(root, "fake claude");
    const log = path.join(root, "calls.jsonl");
    await fs.writeFile(bin, `#!${process.execPath}\nimport fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))+'\\n');\nconsole.log(process.argv[2]==='--version'?'2.1.328':${JSON.stringify(auth({ subscriptionType: "max" }).stdout)});\n`, { mode: 0o700 });
    await fs.writeFile(path.join(root, ".env.local"), `CAMPAIGN_COUNCIL_CLAUDE_BIN='${bin}'\n`);
    const env = { PATH: "/usr/bin:/bin", HOME: root, TMPDIR: root, NODE_ENV: "test" as const };
    const run = async (args: string[]) => {
      try { return { ...await exec(process.execPath, [path.join(root, "scripts/doctor.mjs"), ...args], { env, timeout: 30000 }), code: 0 }; }
      catch (error) { return error as { stdout: string; stderr: string; code: number }; }
    };
    const json = await run(["--json"]);
    expect(json.stdout, json.stderr).not.toBe("");
    const report = JSON.parse(json.stdout);
    expect(json.code).toBe(1);
    expect(report.schema).toBe(1);
    expect(report.ok).toBe(false);
    expect(Object.keys(report).sort()).toEqual(["checks", "ok", "schema"]);
    expect(report.checks.map((check: { id: string }) => check.id)).toEqual([
      "node", "process-tree-reaper", "npm", "claude-api-environment", "meta-graph-version",
      "claude-cli", "claude-oauth", "claude-max-subscription", "memory", "disk", "network-inspection",
      "playwright", "mockup-browser", "python", "python-modules", "python-sandbox", "data-directory", "app-port", "preview-port",
      "client-profile", "page-types", "stage5-native-sandbox", "landing-workspace", "meta-keychain",
    ]);
    for (const check of report.checks) expect(Object.keys(check).sort()).toEqual(["action", "id", "status", "summary"]);
    expect(report.checks.find((check: { id: string }) => check.id === "claude-max-subscription").status).toBe("pass");
    const text = await run([]);
    expect(text.stdout).toContain("Campaign Council readiness doctor");
    expect(text.code).toBe(json.code);
    expect(json.stdout + text.stdout + json.stderr + text.stderr).not.toMatch(/private-|\u001b/);
    expect((await fs.readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line))).toEqual([
      ["--version"], ["auth", "status", "--json"], ["--version"], ["auth", "status", "--json"],
    ]);
    expect((await run(["--help"])).stdout).toContain("--json");
    expect((await run(["--unknown"])).code).toBe(2);
    expect(JSON.parse(formatDoctorJson([{ id: "warn", status: "warn", summary: "Fine", title: "Warning" }])).ok).toBe(true);
  }, 60000);
});

describe("doctor network inspection", () => {
  it("handles a second socket error after a failed handshake without throwing", async () => {
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    vi.spyOn(tls, "connect").mockReturnValue(socket as unknown as tls.TLSSocket);
    const pending = probeTlsHost("localhost");
    socket.emit("error", Object.assign(new Error("handshake failed"), { code: "SELF_SIGNED_CERT_IN_CHAIN" }));
    await expect(pending).resolves.toEqual({ ok: false, code: "SELF_SIGNED_CERT_IN_CHAIN" });
    expect(() => socket.emit("error", Object.assign(new Error("reset"), { code: "ECONNRESET" }))).not.toThrow();
    expect(socket.destroy).toHaveBeenCalledTimes(1);
  });
  let certDir: string;
  let ca: string;
  let key: string;
  let cert: string;
  beforeAll(async () => {
    if (!existsSync("/usr/bin/openssl")) return;
    certDir = await fs.mkdtemp(path.join(os.tmpdir(), "doctor-tls-"));
    const config = path.join(certDir, "openssl.cnf");
    await fs.writeFile(config, `[req]\ndistinguished_name=dn\nx509_extensions=ca\nprompt=no\n[dn]\nCN=Doctor test CA\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n[server]\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost\nauthorityKeyIdentifier=keyid\n`);
    await exec("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-config", config, "-keyout", path.join(certDir, "ca.key"), "-out", path.join(certDir, "ca.pem")]);
    await exec("/usr/bin/openssl", ["req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", path.join(certDir, "server.key"), "-out", path.join(certDir, "server.csr")]);
    await exec("/usr/bin/openssl", ["x509", "-req", "-in", path.join(certDir, "server.csr"), "-CA", path.join(certDir, "ca.pem"), "-CAkey", path.join(certDir, "ca.key"), "-CAcreateserial", "-days", "2", "-extfile", config, "-extensions", "server", "-out", path.join(certDir, "server.pem")]);
    [ca, key, cert] = await Promise.all(["ca.pem", "server.key", "server.pem"].map(file => fs.readFile(path.join(certDir, file), "utf8")));
  });
  afterAll(async () => { if (certDir) await fs.rm(certDir, { recursive: true, force: true }); });

  // it.for (not it.each) hands the test context over, so the skip below works.
  it.for([
    ["default-only", "pass"],
    ["also-bundled", "warn"],
    ["bundled-fails", "pass"],
    ["default-fails", "warn"],
  ] as const)("classifies configured roots without reading the system store: %s", async ([scenario, status], context) => {
    if (!certDir) return context.skip("/usr/bin/openssl is unavailable; cannot create a local test CA");
    const getCACertificates = vi.fn((type: string) => {
      expect(type).not.toBe("system");
      if (type === "default") {
        if (scenario === "default-fails") throw new Error("default unavailable");
        return [ca];
      }
      if (type === "bundled") {
        if (scenario === "bundled-fails") throw new Error("bundled unavailable");
        // Different PEM whitespace must still match the same DER fingerprint.
        return scenario === "also-bundled" ? [ca.trim()] : [];
      }
      return [];
    });
    const result = await networkInspectionCheck({ root: repo, getCACertificates,
      probe: async () => ({ ok: true, certificate: { raw: new X509Certificate(cert).raw } }),
    });
    expect(getCACertificates.mock.calls.map(([type]) => type).sort()).toEqual(["bundled", "default"]);
    expect(result.status).toBe(status);
    if (status === "pass") {
      expect(result.summary).toBe("The trusted root is a configured certificate outside the Mozilla list (likely HTTPS inspection, for example a filter like NetFree)");
    }
  });

  it("reads NODE_EXTRA_CA_CERTS when the certificate API is unavailable", async context => {
    if (!certDir) return context.skip("/usr/bin/openssl is unavailable; cannot create a local test CA");
    vi.stubEnv("NODE_EXTRA_CA_CERTS", path.join(certDir, "ca.pem"));
    const result = await networkInspectionCheck({ root: repo, getCACertificates: null,
      probe: async () => ({ ok: true, certificate: { raw: new X509Certificate(cert).raw } }),
    });
    expect(result).toMatchObject({ status: "pass",
      summary: "The trusted root is a configured certificate outside the Mozilla list (likely HTTPS inspection, for example a filter like NetFree)" });
  });

  it("fails locally when endpoint or Mozilla files are absent or invalid", async () => {
    const root = await fixture();
    for (const file of ["endpoints.txt", "mozilla-roots.txt"]) {
      const target = path.join(root, "install", file);
      const original = await fs.readFile(target);
      for (const value of ["", "invalid"]) {
        await fs.writeFile(target, value);
        expect((await networkInspectionCheck({ root })).status).toBe("fail");
      }
      await fs.rm(target);
      expect((await networkInspectionCheck({ root })).status).toBe("fail");
      await fs.writeFile(target, original);
    }
  });

  it("checks both hosts in parallel with an eight-second bound", async () => {
    const pending: Array<(value: object) => void> = [];
    const probe = vi.fn((_host, options) => {
      expect(options.timeoutMs).toBe(8000);
      return new Promise(resolve => pending.push(resolve));
    });
    const check = networkInspectionCheck({ root: repo, probe });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    expect(probe.mock.calls.map(call => call[0]).sort()).toEqual(["github.com", "registry.npmjs.org"]);
    pending.forEach(resolve => resolve({ ok: false, code: "ETIMEDOUT" }));
    const result = await check;
    expect(result.status).toBe("warn");
    expect(result.summary).toContain("github.com");
    expect(result.summary).toContain("registry.npmjs.org");
  });

  it.each(["SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"])(
    "fails certificate errors without weakening verification: %s", async code => {
      const result = await networkInspectionCheck({ root: repo, probe: async () => ({ ok: false, code }) });
      expect(result.status).toBe("fail");
      expect(result.summary).toBe("HTTPS inspection (for example a filter like NetFree) without its certificate configured for Node");
      expect(result.action).toContain("NODE_EXTRA_CA_CERTS");
      expect(result.action).toContain("SSL_CERT_FILE");
      expect(result.action).not.toMatch(/disable|rejectUnauthorized/i);
    });

  it("classifies certificate chains and issuer keys without a socket", async context => {
    if (!certDir) return context.skip("/usr/bin/openssl is unavailable; cannot create a local test CA");
    const root = await fixture();
    const top = { raw: new X509Certificate(ca).raw };
    const certificate = { raw: new X509Certificate(cert).raw, issuerCertificate: top };
    const probe = async () => ({ ok: true, certificate });
    const configured = await networkInspectionCheck({ root, probe, connection: { ca } });
    expect(configured).toMatchObject({ status: "pass", summary: "The trusted root is a configured certificate outside the Mozilla list (likely HTTPS inspection, for example a filter like NetFree)" });
    const unknown = await networkInspectionCheck({ root, probe, connection: { ca: "" } });
    expect(unknown.status).toBe("warn");
    const rootsFile = path.join(root, "install/mozilla-roots.txt");
    await fs.writeFile(rootsFile, `${new X509Certificate(ca).fingerprint256.replaceAll(":", "").toLowerCase()} -\n`);
    expect((await networkInspectionCheck({ root, probe })).summary).toBe("Both HTTPS hosts validate against Mozilla roots.");
    const details = await exec("/usr/bin/openssl", ["x509", "-in", path.join(certDir, "ca.pem"), "-noout", "-text"]);
    const ski = details.stdout.match(/Subject Key Identifier:\s*\n\s*([A-F0-9:]+)/)?.[1].replaceAll(":", "").toLowerCase();
    expect(ski).toBeTruthy();
    await fs.writeFile(rootsFile, `${"0".repeat(64)} ${ski}\n`);
    const issuer = await networkInspectionCheck({ root, probe: async () => ({ ok: true, certificate: { raw: certificate.raw } }) });
    expect(issuer.summary).toBe("Both HTTPS hosts validate against Mozilla roots.");
    const malformed = await networkInspectionCheck({ root, getCACertificates: () => [],
      probe: async () => ({ ok: true, certificate: { raw: Buffer.from([0x30, 0xff]) } }) });
    expect(malformed.status).toBe("warn");
  });

  it("verifies a local chain, recognizes a Mozilla fingerprint or issuer key, and detects configured inspection", async context => {
    if (!certDir) return context.skip("/usr/bin/openssl is unavailable; cannot create a local test CA");
    const root = await fixture();
    const server = tls.createServer({ key, cert: cert + ca }, socket => socket.end());
    server.on("tlsClientError", () => {});
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const port = (server.address() as net.AddressInfo).port;
    const target = { host: "127.0.0.1", servername: "localhost", port };
    try {
      const failed = await networkInspectionCheck({ root, connection: target });
      expect(failed.status).toBe("fail");
      const configured = await networkInspectionCheck({ root, connection: { ...target, ca } });
      expect(configured).toMatchObject({ status: "pass", summary: "The trusted root is a configured certificate outside the Mozilla list (likely HTTPS inspection, for example a filter like NetFree)" });
      // Extra trust must work through Node's real startup environment as well.
      const child = await exec(process.execPath, ["--input-type=module", "-e",
        `import { networkInspectionCheck } from ${JSON.stringify(path.join(repo, "scripts/doctor.mjs"))};
         console.log(JSON.stringify(await networkInspectionCheck(${JSON.stringify({ root, connection: target })})));`,
      ], { env: { PATH: "/usr/bin:/bin", NODE_EXTRA_CA_CERTS: path.join(certDir, "ca.pem"), NODE_ENV: "test" }, timeout: 20000 });
      expect(JSON.parse(child.stdout)).toMatchObject({ status: "pass", summary: "The trusted root is a configured certificate outside the Mozilla list (likely HTTPS inspection, for example a filter like NetFree)" });
      const rootsFile = path.join(root, "install/mozilla-roots.txt");
      await fs.writeFile(rootsFile, `${new X509Certificate(ca).fingerprint256.replaceAll(":", "").toLowerCase()} -\n`);
      const ordinary = await networkInspectionCheck({ root, connection: { ...target, ca } });
      expect(ordinary.status).toBe("pass");
      expect(ordinary.summary).not.toContain("inspection detected");
      // A chain ending at the leaf still identifies its absent issuer by AKI.
      const details = await exec("/usr/bin/openssl", ["x509", "-in", path.join(certDir, "ca.pem"), "-noout", "-text"]);
      const ski = details.stdout.match(/Subject Key Identifier:\s*\n\s*([A-F0-9:]+)/)?.[1].replaceAll(":", "").toLowerCase();
      expect(ski).toBeTruthy();
      await fs.writeFile(rootsFile, `${"0".repeat(64)} ${ski}\n`);
      const issuer = await networkInspectionCheck({ root, probe: async () => ({ ok: true, certificate: { raw: new X509Certificate(cert).raw } }) });
      expect(issuer.status).toBe("pass");
      expect(issuer.summary).not.toContain("inspection detected");
      const mismatch = await networkInspectionCheck({ root, connection: { ...target, servername: "wrong.example", ca } });
      expect(mismatch.status).toBe("fail");
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
    const refused = await networkInspectionCheck({ root, connection: target });
    expect(refused.status).toBe("warn");
    expect(refused.summary).toContain("github.com");
  }, 20000);

  it("bounds and destroys a stalled TLS connection", async () => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer(socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    try {
      const start = Date.now();
      const result = await probeTlsHost("localhost", { host: "127.0.0.1", port: (server.address() as net.AddressInfo).port, timeoutMs: 100 });
      expect(result).toMatchObject({ ok: false, code: "ETIMEDOUT" });
      expect(Date.now() - start).toBeLessThan(2000);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe("network inspection chain matching", () => {
  it("accepts a chain that ends at a cross-signed copy of a Mozilla root and refuses a foreign root", async (context) => {
    if (!existsSync("/usr/bin/openssl")) return context.skip("/usr/bin/openssl is unavailable");
    const { matchesRoots } = await import("../../scripts/doctor.mjs");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "doctor-cross-"));
    const run = (args: string[]) => promisify(execFile)("/usr/bin/openssl", args, { cwd: dir });
    const cnf = path.join(dir, "x.cnf");
    await fs.writeFile(cnf, "[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=Root\n[ca]\nbasicConstraints=critical,CA:true\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n");
    try {
      await run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-config", cnf, "-extensions", "ca", "-keyout", "root.key", "-out", "root.pem"]);
      await run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-config", cnf, "-extensions", "ca", "-subj", "/CN=Old", "-keyout", "old.key", "-out", "old.pem"]);
      await run(["req", "-new", "-key", "root.key", "-config", cnf, "-out", "cross.csr"]);
      await run(["x509", "-req", "-in", "cross.csr", "-CA", "old.pem", "-CAkey", "old.key", "-CAcreateserial", "-days", "2", "-extfile", cnf, "-extensions", "ca", "-out", "cross.pem"]);
      const der = async (file: string) => new X509Certificate(await fs.readFile(path.join(dir, file))).raw;
      const rootCert = new X509Certificate(await fs.readFile(path.join(dir, "root.pem")));
      const ski = /Subject Key Identifier:\s*\n\s*([0-9A-F:]+)/.exec((await run(["x509", "-in", "root.pem", "-noout", "-text"])).stdout)![1].replace(/:/g, "").toLowerCase();
      const roots = [{ fingerprint: rootCert.fingerprint256.replace(/:/g, "").toLowerCase(), keyId: ski }];
      expect(matchesRoots({ raw: await der("cross.pem") }, roots)).toBe(true);
      expect(matchesRoots({ raw: await der("old.pem") }, roots)).toBe(false);
      expect(matchesRoots({ raw: await der("root.pem") }, roots)).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
