import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPythonSandboxProfile, buildPythonSandboxArgv } from "../../orchestrator/pythonSandboxProbe";
import { buildAssetFilesystemPolicy } from "../../orchestrator/assetFilesystemPolicy";
import { pythonSandboxCheck, probePythonSandbox, runPythonSandboxCommand, cleanupStalePythonProbes, PYTHON_SANDBOX_CODE } from "../../scripts/doctor.mjs";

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
      accepted: () => true, probe: async () => ({ ok, reason: ok ? undefined : "python", detail: "/private/private-canary secret output" }),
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
      expect(result.status).toBe("warn");
      expect(result.summary).toMatch(/Python/);
      expect(probe).not.toHaveBeenCalled();
    }
  });

  it.each([true, false])("honors Linux acceptance and unsupported platforms with enabled=%s", async enabled => {
    const probe = vi.fn();
    for (const platform of ["linux", "win32"]) {
      const result = await pythonSandboxCheck(readiness(enabled), platform, { accepted: () => false, probe });
      expect(result.status).toBe("warn");
      if (platform === "linux") expect(result.summary).toContain("awaiting acceptance");
    }
    expect(probe).not.toHaveBeenCalled();
  });

  it("contains loader and runner exceptions without leaking diagnostics", async () => {
    const broken = async () => { throw new Error("/private/private-canary"); };
    for (const deps of [{ probe: broken, accepted: () => true }, { loadSwitch: broken }]) {
      const result = await pythonSandboxCheck(readiness(true), "linux", deps);
      expect(result.status).toBe("warn");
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
      if (args[2] === "/usr/bin/true") return { ok: true, code: 0 };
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
      return { ok, code: ok ? 0 : 1, stdout: ok ? "CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_OK\n" : "CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_PYTHON_FAILED\n", stderr: "private-canary" };
    });
    expect(await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => python, tempRoot: folder, run, now: () => 1000 })).toEqual(ok ? { ok: true } : { ok: false, reason: "python" });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][0]).toBe(run.mock.calls[1][0]);
    expect(run.mock.calls[0][1].slice(0, -1)).toEqual(run.mock.calls[1][1].slice(0, -7));
    await expect(fs.stat(working)).rejects.toThrow();
    expect(await fs.readdir(folder)).toEqual(["venv"]);
  });

  it.each([1200, 30000, 31000])("shares the deadline after the control uses %s ms", async elapsed => {
    const { folder, python } = await fixture();
    let now = 1000;
    const run = vi.fn(async (_command, args, options) => {
      if (args[2] === "/usr/bin/true") {
        expect(options.timeout).toBe(30000);
        now += elapsed;
        return { ok: true, code: 0 };
      }
      expect(options.timeout).toBe(30000 - elapsed);
      return { ok: true, stdout: "CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_OK\n" };
    });
    const result = await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => python,
      tempRoot: folder, run, now: () => now });
    expect(result).toEqual(elapsed < 30000 ? { ok: true } : { ok: false, reason: "timeout" });
    expect(run).toHaveBeenCalledTimes(elapsed < 30000 ? 2 : 1);
  });

  it("preserves control cancellation as a cancelled warning", async () => {
    const { folder, python } = await fixture();
    const run = vi.fn(async () => ({ ok: false, reason: "cancelled" }));
    const result = await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => python,
      tempRoot: folder, run });
    expect(result).toEqual({ ok: false, reason: "cancelled" });
    expect(run).toHaveBeenCalledOnce();
    const check = await pythonSandboxCheck(readiness(true), "darwin", { probe: async () => result });
    expect(check.status).toBe("warn");
    expect(check.summary).toContain("cancelled");
  });

  it("reports runner exceptions, missing Python, or missing start evidence as inconclusive", async () => {
    const { folder, python } = await fixture();
    for (const [run, reason] of [
      [async () => { throw new Error("timeout private-canary"); }, "startup"],
      [async () => ({ ok: true, stdout: "" }), "incomplete"],
    ] as const) {
      expect(await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => python, tempRoot: folder, run })).toEqual({ ok: false, reason });
    }
    const run = vi.fn();
    expect(await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => path.join(folder, "missing"), tempRoot: folder, run })).toEqual({ ok: false, reason: "startup" });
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
      if (args.at(-1) === "/bin/true") return { ok: true, code: 0 };
      expect(args.slice(args.indexOf("--") + 1, args.indexOf("--") + 4)).toEqual([python, "-I", "-B"]);
      expect(options.cwd).toBe(options.env.HOME);
      if (!ok) throw new Error("timeout private-canary");
      return { ok: true, stdout: "CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_OK\n" };
    });
    expect(await probePythonSandbox(root, { platform: "linux", resolveInterpreter: async () => python, tempRoot: folder, run })).toEqual(ok ? { ok: true } : { ok: false, reason: "startup" });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][0]).toBe(run.mock.calls[1][0]);
    expect(run.mock.calls[0][1].slice(0, -1)).toEqual(run.mock.calls[1][1].slice(0, -7));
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
    expect(argv.slice(-16)).toEqual(["--bind", allowed, allowed, "--dev", "/dev", "--proc", "/proc", "--remount-ro", "/proc", "--chdir", allowed, "--", python, "-I", "-B", "probe.py"]);
    expect(argv.indexOf("--proc")).toBeGreaterThan(argv.lastIndexOf("--ro-bind"));
    expect(argv.indexOf("--dev")).toBeGreaterThan(argv.indexOf("--bind"));
  });

  it("retains Job M's requirement for installer read grants", async () => {
    const { folder, python } = await fixture();
    const run = vi.fn();
    expect(await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => python,
      tempRoot: folder, requireInstallerReads: true, run })).toEqual({ ok: false, reason: "startup" });
    expect(run).not.toHaveBeenCalled();
  });

  it("includes the managed Python base in the shared policy required by Job M", async () => {
    const { folder, python } = await fixture();
    const base = path.join(folder, ".campaign-board/tools/python/cpython-3.12");
    await fs.mkdir(path.join(base, "bin"), { recursive: true });
    await fs.writeFile(path.join(folder, "venv/pyvenv.cfg"), `home = ${base}/bin\n`);
    const run = vi.fn(async (_command, args) => {
      expect(args[1]).toContain(`(allow file-read* (subpath "${base}"))`);
      return { ok: true, stdout: "CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_OK\n" };
    });
    expect(await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => python,
      tempRoot: folder, requireInstallerReads: true, run })).toEqual({ ok: true });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][0]).toBe(run.mock.calls[1][0]);
    expect(run.mock.calls[0][1].slice(0, -1)).toEqual(run.mock.calls[1][1].slice(0, -7));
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
        tempRoot: folder, requireInstallerReads: true, run })).toEqual({ ok: false, reason: "startup" });
      expect(run).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("rejects modified outside fixtures even with a success marker", async () => {
    const { folder, python } = await fixture();
    const run = async (_command: string, args: readonly string[]) => {
      if (args[2] === "/usr/bin/true") return { ok: true, code: 0 };
      await fs.writeFile(args[7], "escaped");
      return { ok: true, stdout: "CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_OK\n" };
    };
    expect(await probePythonSandbox(root, { platform: "darwin", resolveInterpreter: async () => python,
      tempRoot: folder, run })).toEqual({ ok: false, reason: "boundary" });
    expect(await fs.readdir(folder)).toEqual(["venv"]);
  });

  it("kills a stalled child at the deadline and waits for its exit", async () => {
    const { folder } = await fixture();
    const result = await runPythonSandboxCommand(process.execPath,
      ["-e", "console.log(process.pid); setInterval(()=>{},1000)"],
      { cwd: folder, env: { NODE_ENV: "test" }, timeout: 500 });
    expect(result).toMatchObject({ ok: false, reason: "timeout" });
    const pid = Number(result.stdout.trim());
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  for (const includePython of [true, false]) {
    it.skipIf(process.platform !== "darwin" || process.env.CAMPAIGN_BOARD_NATIVE_HOME_TESTS !== "1")(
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
      expect(result).toEqual(includePython ? { ok: true } : { ok: false, reason: "interpreter" });
      expect((await pythonSandboxCheck(readiness(true), "darwin", { probe: async () => result })).status)
        .toBe(includePython ? "pass" : "fail");
    }, 35000);
  }
});

// These fixtures stay under the test temp root, including their synthetic home.
describe("Python sandbox evidence and lifecycle", () => {
  async function fixture() {
    const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "doctor-python-controls-")));
    roots.push(folder);
    const home = path.join(folder, "home");
    const temp = path.join(folder, "temp");
    await fs.mkdir(home);
    await fs.mkdir(temp);
    vi.spyOn(os, "homedir").mockReturnValue(home);
    return { folder, home, temp };
  }

  it.each(["startup", "timeout", "cancelled", "crashed", "storage", "boundary", "incomplete", undefined])(
    "never blocks launch or recommends reinstall for %s", async reason => {
      const result = await pythonSandboxCheck(readiness(true), "darwin", {
        probe: async () => ({ ok: false, reason }),
      });
      expect(result.status).toBe("warn");
      expect(result.action).not.toContain("start python");
      expect(result.action).not.toMatch(/[\u0590-\u05ff]/);
    });

  it("uses distinct fixed warning summaries and actions", async () => {
    const summaries = new Set<string>();
    for (const reason of ["startup", "timeout", "cancelled", "crashed", "storage", "boundary", "incomplete"]) {
      const result = await pythonSandboxCheck(readiness(true), "darwin", {
        probe: async () => ({ ok: false, reason }),
      });
      summaries.add(result.summary);
      expect(result.action).toBeTruthy();
    }
    expect(summaries.size).toBe(7);
  });

  it.each([
    [{ ok: false, code: 1, stdout: "" }, "interpreter"],
    [{ ok: false, code: 1, stdout: "CI_PYTHON_SANDBOX_PYTHON_FAILED\n" }, "interpreter"],
    [{ ok: true, code: 0, stdout: "" }, "incomplete"],
    [{ ok: false, code: null, stdout: "" }, "incomplete"],
    [{ ok: false, code: null, reason: "crashed", stdout: "" }, "crashed"],
    [{ ok: false, code: 1, stdout: "CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_PYTHON_FAILED\n" }, "python"],
    [{ ok: false, code: 1, stdout: "CI_PYTHON_SANDBOX_STARTED\n" }, "boundary"],
    [{ ok: false, code: null, stdout: "CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_PYTHON_FAILED\n" }, "boundary"],
    [{ ok: true, code: 0, stdout: "CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_PYTHON_FAILED\n" }, "boundary"],
    [{ ok: false, code: 1, reason: "timeout", stdout: "CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_PYTHON_FAILED\n" }, "timeout"],
    [{ ok: false, code: null, reason: "cancelled", stdout: "CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_PYTHON_FAILED\n" }, "cancelled"],
  ] as const)("classifies Python evidence after a successful control: %j", async (commandResult, reason) => {
    const { home, temp } = await fixture();
    const result = await probePythonSandbox(root, { platform: "darwin", tempRoot: temp,
      resolveInterpreter: async () => process.execPath, run: async (_command, args) => args[2] === "/usr/bin/true" ? { ok: true, code: 0 } : commandResult });
    expect(result).toEqual({ ok: false, reason });
    for (const enabled of [true, false]) {
      expect((await pythonSandboxCheck(readiness(enabled), "darwin", { probe: async () => result })).status)
        .toBe(enabled && ["python", "interpreter"].includes(reason) ? "fail" : "warn");
    }
    expect(await fs.readdir(temp)).toEqual([]);
    expect(await fs.readdir(home)).toEqual([]);
  });

  it.each(["baseline", "import", "tls", "allowed-io", "allowed-read", "enospc", "edquot", "home-visible", "write-allowed"])(
    "runs the Python marker and assertion contract: %s", async mode => {
      const { temp } = await fixture();
      const allowed = path.join(temp, "allowed");
      const denied = path.join(temp, "denied.txt");
      const readonly = path.join(temp, "readonly.txt");
      if (mode !== "allowed-io") await fs.mkdir(allowed);
      await fs.writeFile(denied, "private fixture");
      await fs.writeFile(readonly, "private fixture");
      // Unit harness: stub image packages and file permission outcomes, while
      // executing the unchanged probe, real ssl, and real allowed-file I/O.
      // This does not substitute for native Seatbelt/bwrap validation.
      const harness = `
import sys, types, pathlib, errno
mode = ${JSON.stringify(mode)}
for name in ("PIL", "numpy", "scipy", "certifi"):
    sys.modules[name] = types.ModuleType(name)
for name in ("Image", "ImageOps", "ImageDraw"):
    setattr(sys.modules["PIL"], name, object())
sys.modules["scipy"].ndimage = object()
sys.modules["certifi"].where = lambda: ${JSON.stringify(path.join(temp, "missing-ca.pem"))} if mode == "tls" else None
if mode == "import": sys.modules["numpy"] = None
read, write = pathlib.Path.read_text, pathlib.Path.write_text
def guarded_read(self, *args, **kwargs):
    if str(self) == sys.argv[3] and mode == "allowed-read": raise PermissionError(13, "denied")
    if str(self) == sys.argv[2] and mode != "home-visible": raise PermissionError(13, "denied")
    return read(self, *args, **kwargs)
def guarded_write(self, *args, **kwargs):
    if self.name == "output.txt" and mode in ("enospc", "edquot"): raise OSError(errno.ENOSPC if mode == "enospc" else errno.EDQUOT, "storage exhausted")
    if str(self) == sys.argv[2] or (str(self) == sys.argv[3] and mode != "write-allowed"): raise PermissionError(13, "denied")
    return write(self, *args, **kwargs)
pathlib.Path.read_text, pathlib.Path.write_text = guarded_read, guarded_write
exec(${JSON.stringify(PYTHON_SANDBOX_CODE)})
`;
      const result = spawnSync("python3", ["-I", "-B", "-c", harness, allowed, denied, readonly], { encoding: "utf8" });
      expect(result.error).toBeUndefined();
      expect(result.stdout).toContain("CI_PYTHON_SANDBOX_STARTED");
      if (mode === "baseline") {
        expect(result).toMatchObject({ status: 0, stdout: "CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_OK\n" });
      } else if (["import", "tls", "allowed-io", "allowed-read"].includes(mode)) {
        expect(result.status).not.toBe(0);
        expect(result.stdout).toBe("CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_PYTHON_FAILED\n");
        if (mode === "tls") expect(result.stderr).toContain("FileNotFoundError");
      } else if (["enospc", "edquot"].includes(mode)) {
        expect(result.status).toBe(1);
        expect(result.stdout).toBe("CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_STORAGE_UNAVAILABLE\n");
      } else {
        expect(result.status).not.toBe(0);
        expect(result.stdout).not.toContain("CI_PYTHON_SANDBOX_PYTHON_FAILED");
        expect(result.stderr).toContain(mode === "home-visible" ? "sandbox boundary failed" : "sandbox write boundary failed");
      }
      const probeResult = await probePythonSandbox(root, { platform: "darwin", tempRoot: temp,
        resolveInterpreter: async () => process.execPath,
        run: async (_command, args) => args[2] === "/usr/bin/true" ? { ok: true, code: 0 }
          : { ok: result.status === 0, code: result.status, stdout: result.stdout },
      });
      const status = (await pythonSandboxCheck(readiness(true), "darwin", { probe: async () => probeResult })).status;
      expect(status).toBe(mode === "baseline" ? "pass" : ["import", "tls", "allowed-io", "allowed-read"].includes(mode) ? "fail" : "warn");
      if (["enospc", "edquot"].includes(mode)) expect(probeResult.reason).toBe("storage");
    });

  it.each(["rejected", "nonzero", "timeout", "crashed"])("warns and skips Python when the sandbox control is %s", async mode => {
    const { home, temp } = await fixture();
    const run = vi.fn(async (_command, args) => {
      expect(args.at(-1)).toBe("/usr/bin/true");
      if (mode === "rejected") throw new Error("private-canary");
      return { ok: false, code: mode === "nonzero" ? 71 : null, reason: mode === "nonzero" ? undefined : mode };
    });
    const result = await probePythonSandbox(root, { platform: "darwin", tempRoot: temp,
      resolveInterpreter: async () => process.execPath, run });
    expect(result).toEqual({ ok: false, reason: "startup" });
    expect((await pythonSandboxCheck(readiness(true), "darwin", { probe: async () => result })).status).toBe("warn");
    expect(run).toHaveBeenCalledOnce();
    expect(await fs.readdir(home)).toEqual([]);
    expect(await fs.readdir(temp)).toEqual([]);
  });

  it.each(["python", "interpreter", "boundary", "pass"])("records cleanup EACCES without changing %s evidence or status", async reason => {
    const { temp } = await fixture();
    const rm = fs.rm.bind(fs);
    vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      if (path.basename(String(target)).startsWith("council-python-sandbox-")) {
        throw Object.assign(new Error("private-canary"), { code: "EACCES" });
      }
      return rm(target, options);
    });
    const result = await probePythonSandbox(root, { platform: "darwin", tempRoot: temp,
      resolveInterpreter: async () => process.execPath,
      run: async (_command, args) => args[2] === "/usr/bin/true" ? { ok: true, code: 0 } : {
        ok: reason === "pass", code: reason === "pass" ? 0 : 1,
        stdout: reason === "interpreter" ? "" : "CI_PYTHON_SANDBOX_STARTED\n"
          + (reason === "python" ? "CI_PYTHON_SANDBOX_PYTHON_FAILED\n" : reason === "pass" ? "CI_PYTHON_SANDBOX_OK\n" : ""),
      },
    });
    expect(result).toEqual(reason === "pass" ? { ok: true, cleanupFailed: true } : { ok: false, reason, cleanupFailed: true });
    const check = await pythonSandboxCheck(readiness(true), "darwin", { probe: async () => result });
    expect(check.status).toBe(reason === "pass" ? "pass" : reason === "boundary" ? "warn" : "fail");
    expect(check.summary).toContain("cleanup failed");
    expect(JSON.stringify(check)).not.toContain("private-canary");
  });

  it("distinguishes a child signal crash from requested cancellation", async () => {
    const { temp } = await fixture();
    const result = await runPythonSandboxCommand(process.execPath,
      ["-e", 'process.kill(process.pid, "SIGKILL")'], { cwd: temp, env: { NODE_ENV: "test" }, timeout: 5000 });
    expect(result).toMatchObject({ ok: false, code: null, reason: "crashed" });
    expect((await pythonSandboxCheck(readiness(true), "darwin", { probe: async () => result })).status).toBe("warn");
  });

  it("reports a rejected spawn as startup failure without diagnostic output", async () => {
    const { temp } = await fixture();
    const result = await runPythonSandboxCommand(path.join(temp, "missing"), [], { cwd: temp, env: { NODE_ENV: "test" }, timeout: 500 });
    expect(result).toMatchObject({ ok: false, reason: "startup", stdout: "" });
  });

  it("sweeps only old owned directories with exact names in the expected parents", async () => {
    const { home, temp } = await fixture();
    const old = new Date(Date.now() - 11 * 60_000);
    const outside = path.join(home, "unrelated");
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "keep"), "keep");
    for (const [parent, prefix] of [[home, ".council-python-private-"], [temp, "council-python-sandbox-"]]) {
      for (const suffix of ["old123", "new123", "other1", "bad-name"]) {
        const directory = path.join(parent, prefix + suffix);
        await fs.mkdir(directory);
        if (suffix !== "new123") await fs.utimes(directory, old, old);
      }
      await fs.symlink(outside, path.join(parent, prefix + "link12"));
      await fs.writeFile(path.join(parent, prefix + "file12"), "keep");
      await fs.utimes(path.join(parent, prefix + "file12"), old, old);
    }
    const original = fs.lstat.bind(fs);
    const statSpy = vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
      const stat = await original(...args);
      // A foreign owner is simulated: tests must not chown real files.
      if (String(args[0]).endsWith("other1")) Object.defineProperty(stat, "uid", { value: (process.getuid?.() ?? 0) + 1 });
      return stat;
    }) as typeof fs.lstat);
    await cleanupStalePythonProbes(temp, home);
    statSpy.mockRestore();
    for (const [parent, prefix] of [[home, ".council-python-private-"], [temp, "council-python-sandbox-"]]) {
      await expect(fs.stat(path.join(parent, prefix + "old123"))).rejects.toThrow();
      for (const suffix of ["new123", "other1", "bad-name", "link12", "file12"]) {
        expect(await fs.lstat(path.join(parent, prefix + suffix))).toBeTruthy();
      }
    }
    expect(await fs.readFile(path.join(outside, "keep"), "utf8")).toBe("keep");
  });

  it.each(["SIGTERM", "SIGINT"] as const)("%s to the doctor reaps its probe and removes both folders", async signal => {
    const { home, temp } = await fixture();
    const script = `
      import os from 'node:os';
      import { probePythonSandbox, runPythonSandboxCommand } from ${JSON.stringify(pathToFileURL(path.join(root, "scripts/doctor.mjs")).href)};
      os.homedir = () => ${JSON.stringify(home)};
      await probePythonSandbox(${JSON.stringify(root)}, {
        platform: 'darwin', tempRoot: ${JSON.stringify(temp)},
        resolveInterpreter: async () => process.execPath,
        run: async (_command, args, options) => args[2] === '/usr/bin/true' ? { ok: true, code: 0 } : runPythonSandboxCommand(process.execPath,
          ['-e', 'require("node:fs").writeFileSync("child.pid", String(process.pid)); setInterval(()=>{},1000)'], options)
      });`;
    const doctor = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe"] });
    let diagnostics = "";
    doctor.stderr.on("data", chunk => { diagnostics += chunk; });
    const closed = once(doctor, "close");
    let childPid = 0;
    try {
      await vi.waitFor(async () => {
        expect(doctor.exitCode, diagnostics).toBeNull();
        const directories = await fs.readdir(temp);
        const probe = directories.find(name => name.startsWith("council-python-sandbox-"));
        expect(probe).toBeTruthy();
        childPid = Number(await fs.readFile(path.join(temp, probe!, "allowed/child.pid"), "utf8"));
        expect(childPid).toBeGreaterThan(0);
      }, { timeout: 20000 });
      expect((await fs.readdir(home)).some(name => name.startsWith(".council-python-private-"))).toBe(true);
      doctor.kill(signal);
      expect(await closed).toEqual([null, signal]);
      expect(() => process.kill(childPid, 0)).toThrow();
      expect(await fs.readdir(temp)).toEqual([]);
      expect(await fs.readdir(home)).toEqual([]);
    } finally {
      doctor.kill("SIGKILL");
      if (childPid) { try { process.kill(childPid, "SIGKILL"); } catch { /* already reaped */ } }
    }
  }, 25000);
});

describe("macOS filesystem controls with a temporary home", () => {
  async function uvFixture() {
    const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "doctor-uv-home-")));
    roots.push(home);
    const install = path.join(home, ".local/share/uv/python/cpython-3.12.16-platform");
    const alias = path.join(path.dirname(install), "cpython-3.12-platform");
    await fs.mkdir(path.join(install, "bin"), { recursive: true });
    await fs.writeFile(path.join(install, "bin/marker"), "uv marker");
    await fs.symlink(install, alias);
    const probe = path.join(home, "probe");
    const allowed = path.join(probe, "allowed");
    await fs.mkdir(allowed, { recursive: true });
    return { home, install, alias, probe, allowed };
  }

  it("retains lexical uv aliases and literal ancestors from both path forms", async () => {
    const { home, install, alias, probe, allowed } = await uvFixture();
    const profile = buildPythonSandboxProfile({ denyRead: [home], allowRead: [install, alias] }, probe, allowed);
    for (const value of [install, alias]) {
      expect(profile.split(`(allow file-read* (subpath "${value}"))`)).toHaveLength(2);
      expect(profile).toContain(`(allow file-read-metadata (literal "${path.dirname(value)}"))`);
    }
    // Distinct ancestor chains, not just sibling alias/install names.
    const nestedAlias = path.join(home, "aliases/minor");
    await fs.mkdir(path.dirname(nestedAlias));
    await fs.symlink(install, nestedAlias);
    const nested = buildPythonSandboxProfile({ denyRead: [home], allowRead: [nestedAlias] }, probe, allowed);
    for (const value of [nestedAlias, install]) {
      expect(nested).toContain(`(allow file-read-metadata (literal "${path.dirname(value)}"))`);
    }
  });

  it.skipIf(process.platform !== "darwin")("reads through the uv minor alias natively, with an alias-omission control", async context => {
    const available = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1) (allow default)", "/usr/bin/true"]);
    if (available.status !== 0) return context.skip();
    const { home, install, alias, probe, allowed } = await uvFixture();
    const profile = buildPythonSandboxProfile({ denyRead: [home], allowRead: [install, alias] }, probe, allowed);
    const run = (policy: string) => spawnSync("/usr/bin/sandbox-exec", ["-p", policy, "/bin/cat", path.join(alias, "bin/marker")], { encoding: "utf8" });
    expect(run(profile)).toMatchObject({ status: 0, stdout: "uv marker" });
    expect(run(profile.replace(`(allow file-read* (subpath "${alias}"))`, "")).status).not.toBe(0);
  });

  it.skipIf(process.platform !== "darwin")("detects removed home-read and outside-write denies natively", async context => {
    const available = spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1) (allow default)", "/usr/bin/true"]);
    if (available.status !== 0) return context.skip();
    const { home, probe, allowed } = await uvFixture();
    const denied = path.join(home, "denied.txt");
    const readonly = path.join(probe, "readonly.txt");
    // Exercise the actual boundary assertions with stdlib Python only. Image
    // imports/TLS are covered by the full probe and opt-in installed-venv test.
    const code = PYTHON_SANDBOX_CODE
      .replace("    import PIL, numpy, scipy, certifi, ssl\n", "")
      .replace("    from PIL import Image, ImageOps, ImageDraw\n", "")
      .replace("    from scipy import ndimage\n", "")
      .replace("    ssl.create_default_context(cafile=certifi.where())\n", "");
    const script = path.join(allowed, "probe.py");
    await fs.writeFile(script, code);
    for (const control of ["baseline", "home-visible", "write-allowed"]) {
      await fs.writeFile(denied, "private fixture");
      await fs.writeFile(readonly, "private fixture");
      let profile = buildPythonSandboxProfile({ denyRead: control === "home-visible" ? [] : [home], allowRead: [] }, probe, allowed);
      if (control === "write-allowed") profile = profile.replace("(deny file-write*)", "");
      const result = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/usr/bin/python3", "-I", "-B", script, allowed, denied, readonly], { encoding: "utf8" });
      expect(result.stdout).toContain("CI_PYTHON_SANDBOX_STARTED");
      expect(result.stdout).not.toContain("CI_PYTHON_SANDBOX_PYTHON_FAILED");
      if (control === "baseline") expect(result).toMatchObject({ status: 0, stdout: "CI_PYTHON_SANDBOX_STARTED\nCI_PYTHON_SANDBOX_OK\n" });
      else {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/sandbox (write )?boundary failed/);
      }
    }
  });
});
