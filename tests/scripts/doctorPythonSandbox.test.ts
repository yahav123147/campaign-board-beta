import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPythonSandboxProfile, buildPythonSandboxArgv } from "../../orchestrator/pythonSandboxProbe";
import { buildAssetFilesystemPolicy } from "../../orchestrator/assetFilesystemPolicy";
import { pythonSandboxCheck, probePythonSandbox, runPythonSandboxCommand, PYTHON_SANDBOX_CODE } from "../../scripts/doctor.mjs";

const root = process.cwd();
const readiness = (enabled: boolean) => ({ stage5: { enabled } });
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(folder => fs.rm(folder, { recursive: true, force: true })));
});

describe("Python sandbox doctor policy", () => {
  it.each([
    ["darwin", true, true, "pass"], ["linux", true, true, "pass"],
    ["darwin", true, false, "fail"], ["linux", true, false, "fail"],
    ["darwin", false, false, "warn"], ["linux", false, false, "warn"],
    ["darwin", false, true, "pass"],
  ] as const)("%s enabled=%s success=%s is %s", async (platform, enabled, ok, status) => {
    const result = await pythonSandboxCheck(readiness(enabled), platform, {
      accepted: () => true, probe: async () => ({ ok, detail: "/private/private-canary secret output" }),
    });
    expect(result).toMatchObject({ id: "python-sandbox", status });
    expect(JSON.stringify(result)).not.toMatch(/private-canary|secret output/);
  });

  it.each([true, false])("handles missing Python or modules with enabled=%s", async enabled => {
    for (const id of ["python", "python-modules"]) {
      const probe = vi.fn();
      const result = await pythonSandboxCheck(readiness(enabled), "darwin", {
        pythonChecks: [{ id, status: "fail" }], probe,
      });
      expect(result.status).toBe(enabled ? "fail" : "warn");
      expect(result.summary).toMatch(/Python/);
      expect(probe).not.toHaveBeenCalled();
    }
  });

  it.each([true, false])("honors Linux acceptance and unsupported platforms with enabled=%s", async enabled => {
    const probe = vi.fn();
    for (const platform of ["linux", "win32"]) {
      const result = await pythonSandboxCheck(readiness(enabled), platform, { accepted: () => false, probe });
      expect(result.status).toBe(enabled ? "fail" : "warn");
      if (platform === "linux") expect(result.summary).toContain("awaiting acceptance");
    }
    expect(probe).not.toHaveBeenCalled();
  });

  it("contains loader and runner exceptions without leaking diagnostics", async () => {
    const broken = async () => { throw new Error("/private/private-canary"); };
    for (const deps of [{ probe: broken, accepted: () => true }, { loadSwitch: broken }]) {
      const result = await pythonSandboxCheck(readiness(true), "linux", deps);
      expect(result.status).toBe("fail");
      expect(JSON.stringify(result)).not.toContain("private-canary");
    }
  });
});

describe("shared Python sandbox probe", () => {
  async function fixture() {
    const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "doctor-python-test-")));
    roots.push(folder);
    vi.spyOn(os, "homedir").mockReturnValue(folder);
    const python = path.join(folder, "venv/bin/python3");
    await fs.mkdir(path.dirname(python), { recursive: true });
    await fs.writeFile(path.join(folder, "venv/base-python"), "fixture", { mode: 0o700 });
    await fs.symlink("../base-python", python);
    return { folder, python };
  }

  it.each([true, false])("uses isolated venv spelling and cleans up after success=%s", async ok => {
    const { folder, python } = await fixture();
    let working = "";
    const run = vi.fn(async (command, args, options) => {
      expect(command).toBe("/usr/bin/sandbox-exec");
      expect(args.slice(2, 5)).toEqual([python, "-I", "-B"]);
      expect(args[1]).toContain("(allow default)");
      expect(args[1]).not.toContain("process-exec");
      expect(args[1]).toContain(`(deny file-read* (subpath "${folder}"))`);
      expect(path.dirname(path.dirname(args[7]))).toBe(folder);
      expect(await fs.readFile(args[7], "utf8")).toBe("private fixture");
      expect(args[1]).not.toContain(path.dirname(args[7]));
      expect(args[1]).toContain(path.dirname(path.dirname(python)));
      expect(args[1]).not.toContain("allow network");
      expect(options.timeout).toBe(30000);
      working = options.cwd;
      expect(options.env.HOME).toBe(working);
      expect(await fs.readFile(args[5], "utf8")).toBe(PYTHON_SANDBOX_CODE);
      return { ok, stdout: "CI_PYTHON_SANDBOX_OK\n", stderr: "private-canary" };
    });
    expect(await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => python, tempRoot: folder, run })).toEqual({ ok });
    expect(run).toHaveBeenCalledOnce();
    await expect(fs.stat(working)).rejects.toThrow();
    expect(await fs.readdir(folder)).toEqual(["venv"]);
  });

  it("fails on timeout, missing Python, or missing success evidence", async () => {
    const { folder, python } = await fixture();
    for (const run of [async () => { throw new Error("timeout private-canary"); }, async () => ({ ok: true, stdout: "" })]) {
      expect(await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => python, tempRoot: folder, run })).toEqual({ ok: false });
    }
    const run = vi.fn();
    expect(await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => path.join(folder, "missing"), tempRoot: folder, run })).toEqual({ ok: false });
    expect(run).not.toHaveBeenCalled();
    expect(await fs.readdir(folder)).toEqual(["venv"]);
  });

  it.each([true, false])("uses the Linux filesystem policy and cleans up after success=%s", async ok => {
    const { folder, python } = await fixture();
    const run = vi.fn(async (command, args, options) => {
      expect(command).toBe("/usr/bin/bwrap");
      expect(args).toContain("--unshare-all");
      expect(args).toContain("--tmpfs");
      expect(args).toContain(path.dirname(path.dirname(python)));
      expect(args.slice(args.indexOf("--") + 1, args.indexOf("--") + 4)).toEqual([python, "-I", "-B"]);
      expect(options.cwd).toBe(options.env.HOME);
      if (!ok) throw new Error("timeout private-canary");
      return { ok: true, stdout: "CI_PYTHON_SANDBOX_OK\n" };
    });
    expect(await probePythonSandbox(root, { platform: "linux", resolveInterpreter: async () => python, tempRoot: folder, run })).toEqual({ ok });
    expect(run).toHaveBeenCalledOnce();
    expect(await fs.readdir(folder)).toEqual(["venv"]);
  });

  it("orders Seatbelt rules to hide home, reopen approved reads, and limit writes", async () => {
    const { folder, python } = await fixture();
    const allowed = path.join(folder, "probe/allowed");
    const policy = buildAssetFilesystemPolicy({ assetsDir: allowed, profileLandingWorkspace: root,
      pythonRoot: path.dirname(path.dirname(python)) }, { platform: "darwin" });
    const profile = buildPythonSandboxProfile(policy, path.dirname(allowed), allowed);
    const denied = profile.indexOf(`(deny file-read* (subpath "${folder}"))`);
    for (const value of policy.allowRead) {
      const canonical = await fs.realpath(value).catch(() => value);
      expect(profile.indexOf(`(allow file-read* (subpath "${canonical}"))`)).toBeGreaterThan(denied);
    }
    expect(profile.indexOf("(allow file-write*")).toBeGreaterThan(profile.indexOf("(deny file-write*)"));
    expect(profile).toContain(`(allow file-write* (subpath "${allowed}"))`);
    expect(profile).toContain("(deny network*)");
    expect(profile).not.toContain("(deny default)");
    // Ancestors of an allowed path: metadata only (realpath), never contents.
    const home = await fs.realpath(folder);
    expect(profile.indexOf(`(allow file-read-metadata (literal "${home}"))`)).toBeGreaterThan(denied);
    expect(profile).not.toContain(`(allow file-read* (literal "${home}"))`);
    expect(profile).not.toMatch(/\(allow file-read-metadata \(subpath/);
  });

  it("masks Linux directories and files before mounting readonly exceptions and the writable probe", async () => {
    const { folder, python } = await fixture();
    const allowed = path.join(folder, "probe with space/allowed");
    await fs.mkdir(allowed, { recursive: true });
    const init = path.join(folder, "init");
    await fs.writeFile(init, "WSL executable");
    const venv = path.dirname(path.dirname(python));
    const alias = path.join(folder, "venv-alias");
    await fs.symlink(venv, alias);
    const argv = buildPythonSandboxArgv({ denyRead: [folder, init], allowRead: [alias] },
      path.dirname(allowed), allowed, python, ["-I", "-B", "probe.py"]);
    const serialized = JSON.stringify(argv);
    expect(argv.slice(0, 6)).toEqual(["--die-with-parent", "--new-session", "--unshare-all", "--ro-bind", "/", "/"]);
    expect(serialized).toContain(JSON.stringify(["--tmpfs", folder]).slice(1, -1));
    expect(serialized).toContain(JSON.stringify(["--ro-bind", "/dev/null", init]).slice(1, -1));
    for (const target of [venv, alias]) {
      expect(serialized).toContain(JSON.stringify(["--ro-bind", venv, target]).slice(1, -1));
      expect(argv.lastIndexOf(target)).toBeGreaterThan(argv.indexOf("--tmpfs"));
    }
    expect(argv.indexOf("--remount-ro")).toBeGreaterThan(argv.lastIndexOf("--ro-bind"));
    expect(argv.slice(-10)).toEqual(["--bind", allowed, allowed, "--chdir", allowed, "--", python, "-I", "-B", "probe.py"]);
  });

  it("retains Job M's requirement for installer read grants", async () => {
    const { folder, python } = await fixture();
    const run = vi.fn();
    expect(await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => python,
      tempRoot: folder, requireInstallerReads: true, run })).toEqual({ ok: false });
    expect(run).not.toHaveBeenCalled();
  });

  it("includes the managed Python base in the shared policy required by Job M", async () => {
    const { folder, python } = await fixture();
    const base = path.join(folder, ".campaign-board/tools/python/cpython-3.12");
    await fs.mkdir(path.join(base, "bin"), { recursive: true });
    await fs.writeFile(path.join(folder, "venv/pyvenv.cfg"), `home = ${base}/bin\n`);
    const run = vi.fn(async (_command, args) => {
      expect(args[1]).toContain(`(allow file-read* (subpath "${base}"))`);
      return { ok: true, stdout: "CI_PYTHON_SANDBOX_OK\n" };
    });
    expect(await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => python,
      tempRoot: folder, requireInstallerReads: true, run })).toEqual({ ok: true });
    expect(run).toHaveBeenCalledOnce();
  });

  it("does not mistake a CA file grant for the installer's managed Python base", async () => {
    const { folder, python } = await fixture();
    const ca = path.join(folder, ".campaign-board/ca/root.pem");
    await fs.mkdir(path.dirname(ca), { recursive: true });
    await fs.writeFile(ca, "CA");
    vi.stubEnv("SSL_CERT_FILE", ca);
    try {
      const run = vi.fn();
      expect(await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => python,
        tempRoot: folder, requireInstallerReads: true, run })).toEqual({ ok: false });
      expect(run).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("rejects modified outside fixtures even with a success marker", async () => {
    const { folder, python } = await fixture();
    const run = async (_command: string, args: readonly string[]) => {
      await fs.writeFile(args[7], "escaped");
      return { ok: true, stdout: "CI_PYTHON_SANDBOX_OK\n" };
    };
    expect(await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => python,
      tempRoot: folder, run })).toEqual({ ok: false });
    expect(await fs.readdir(folder)).toEqual(["venv"]);
  });

  it("kills a stalled child at the deadline and waits for its exit", async () => {
    const { folder } = await fixture();
    const result = await runPythonSandboxCommand(process.execPath,
      ["-e", "console.log(process.pid); setInterval(()=>{},1000)"],
      { cwd: folder, env: { NODE_ENV: "test" }, timeout: 500 });
    expect(result.ok).toBe(false);
    const pid = Number(result.stdout.trim());
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  for (const includePython of [true, false]) {
    it.skipIf(process.platform !== "darwin")(
      `native framework venv probe with Python reads=${includePython}`, async context => {
      const available = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1) (allow default)", "/usr/bin/true"]);
      if (available.status !== 0) return context.skip();
      const python = path.join(os.homedir(), "campaign-council-wt", ".venv", "bin", "python3");
      if (!await fs.access(python).then(() => true, () => false)) return context.skip();
      const venv = path.dirname(path.dirname(python));
      let launched = false;
      const result = await probePythonSandbox(root, {
        resolveInterpreter: async () => python,
        filesystemPolicy: policy => ({ ...policy, allowRead: includePython ? policy.allowRead : policy.allowRead.filter(value => value !== venv) }),
        run: async (command, args, options) => {
          launched = true;
          return runPythonSandboxCommand(command, args, options);
        },
      });
      expect(launched).toBe(true);
      expect(result).toEqual({ ok: includePython });
    }, 35000);
  }
});
