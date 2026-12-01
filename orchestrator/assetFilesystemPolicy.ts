import path from "node:path";
import os from "node:os";
import { installerSandboxReads } from "./installerSandboxReads";

export interface AssetFilesystemPolicyArgs {
  assetsDir: string;
  profileLandingWorkspace: string;
  referenceDir?: string;
  extraReadDirs?: readonly string[];
  /** The selected venv root, before resolving interpreter symlinks. */
  pythonRoot?: string;
}

export interface AssetFilesystemPolicy {
  denyRead: string[];
  allowRead: string[];
}

/** Shared by stage 5.2's Bash sandbox and the installer/doctor Python probe. */
export function buildAssetFilesystemPolicy(
  args: AssetFilesystemPolicyArgs,
  environment: { platform?: string; repoRoot?: string } = {},
): AssetFilesystemPolicy {
  const platform = environment.platform ?? process.platform;
  const repoRoot = environment.repoRoot ?? process.cwd();
  return {
    // Keep WSL host integration outside the Bash tool's reach.
    denyRead: [os.homedir(), ...(platform === "linux" ? ["/mnt", "/media", "/init", "/run/WSL"] : [])],
    allowRead: [
      path.resolve(args.assetsDir),
      path.resolve(repoRoot, "scripts"),
      path.resolve(repoRoot, "vendor", "landing-skill", "scripts"),
      path.resolve(args.profileLandingWorkspace, ".agents", "skills"),
      path.resolve(args.profileLandingWorkspace, "node_modules"),
      ...(args.referenceDir ? [path.resolve(args.referenceDir)] : []),
      ...(args.extraReadDirs ?? []).map(dir => path.resolve(dir)),
      ...(args.pythonRoot ? [path.resolve(args.pythonRoot)] : []),
      ...installerSandboxReads(args.pythonRoot),
      ...(platform === "darwin" ? [path.join(os.homedir(), "Library", "Caches", "ms-playwright")] : []),
    ],
  };
}
