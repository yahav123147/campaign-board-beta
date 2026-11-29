import fs from "node:fs";
import { describe, expect, it } from "vitest";

describe("installer supply chain locks", () => {
  it("locks exactly the image requirements and hashes every entry", () => {
    const pins = fs.readFileSync("requirements-image-core.txt", "utf8").split(/\n/)
      .filter(line => line && !line.startsWith("#")).sort();
    const entries = fs.readFileSync("requirements-image-core.lock.txt", "utf8")
      .replace(/\\\r?\n\s*/g, " ").split(/\n/).filter(line => line && !line.startsWith("#"));
    expect(entries.map(line => line.split(/\s/)[0]).sort()).toEqual(pins);
    for (const entry of entries) expect(entry).toMatch(/ --hash=sha256:[a-f0-9]{64}(?:\s|$)/);
  });

  it("requires re-proving ignore-scripts when the install-script set changes", () => {
    const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
    const actual = Object.entries(lock.packages).filter(([, pkg]) => (pkg as {hasInstallScript?: boolean}).hasInstallScript)
      .map(([name]) => name).sort();
    expect(actual, "npm ci --ignore-scripts must be re-proven when install scripts change").toEqual([
      "node_modules/fsevents", "node_modules/playwright/node_modules/fsevents", "node_modules/unrs-resolver",
    ]);
  });

  it("keeps the coordinator's versions and all eight digests", () => {
    const lock = JSON.parse(fs.readFileSync("install/tools.lock.json", "utf8"));
    expect(lock.schema).toBe(1);
    expect(lock.node.version).toBe("24.22.3");
    expect(lock.uv.version).toBe("0.13.10");
    expect(lock.python.version).toBe("3.12.16");
    expect(lock.python.installMirror).toBe("https://github.com/astral-sh/python-build-standalone/releases/download");
    for (const asset of Object.values(lock.node.assets) as { maxBytes: number }[]) expect(asset.maxBytes).toBe(120_000_000);
    for (const asset of Object.values(lock.uv.assets) as { maxBytes: number }[]) expect(asset.maxBytes).toBe(60_000_000);
    expect(lock.claude).toEqual({ installerUrl: "https://claude.ai/install.sh", manifestBaseUrl: "https://downloads.claude.ai/claude-code-releases", maxBytes: 1_000_000 });
    expect(Object.values(lock.node.assets as Record<string, { sha256: string }>).map(v => v.sha256).sort()).toEqual([
      "ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd",
      "977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7",
      "061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2",
      "261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8",
    ].sort());
    expect(Object.values(lock.uv.assets as Record<string, { sha256: string }>).map(v => v.sha256).sort()).toEqual([
      "e419bf07533bdbf48795fc793601c834dd79db57a8c49ce8e25cfe3a8639958d",
      "153e03197588204c04fc4c81cc4bafbfa4280222a385e4ee36a87aeec0ae63b4",
      "bf65ac1a0af10f92c522d91ac096c7c0a39657647b155577e7836c2cbbb4526c",
      "14590f644805a6234ffe071154340669e38137f38e60aa9629690119704107d2",
    ].sort());
  });
});
