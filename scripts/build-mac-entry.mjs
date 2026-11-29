#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const defaultRoot = path.resolve(path.dirname(script), "..");
const start = "<!-- BEGIN MAC ENTRY SHA256 -->";
const end = "<!-- END MAC ENTRY SHA256 -->";
async function generated(root) {
  const filename = path.join(root, "INSTALL-WITH-CLAUDE.md");
  const source = await fs.readFile(filename, "utf8");
  if (source.split(start).length !== 2 || source.split(end).length !== 2 || source.indexOf(start) > source.indexOf(end)) {
    throw new Error("Expected one ordered Mac entry hash block");
  }
  const bootstrapFile = path.join(root, "install/mac/bootstrap.sh");
  const bootstrapSource = await fs.readFile(bootstrapFile, "utf8");
  const checkHash = createHash("sha256").update(await fs.readFile(path.join(root, "install/check/check-mac.sh"))).digest("hex");
  const messages = JSON.parse(await fs.readFile(path.join(root, "install/messages-he.json"), "utf8"));
  const normalized = source.slice(0, source.indexOf(start)) + "<!-- MAC ENTRY SHA256 PLACEHOLDER -->" + source.slice(source.indexOf(end) + end.length);
  const installHash = createHash("sha256").update(normalized).digest("hex");
  if ((bootstrapSource.match(/^CB_INSTALL_SHA256=.*$/gm) ?? []).length !== 1) throw new Error("Expected one instruction hash constant");
  if ((bootstrapSource.match(/^CB_CHECK_SHA256=.*$/gm) ?? []).length !== 1) throw new Error("Expected one check hash constant");
  const bootstrap = bootstrapSource.replace(/^CB_CHECK_SHA256=.*$/m, `CB_CHECK_SHA256='${checkHash}'`)
    .replace(/^CB_INSTALL_SHA256=.*$/m, `CB_INSTALL_SHA256='${installHash}'`)
    .replace(/^M_([A-Z_]+)='[^']*' # (\S+)$/gm, (_, name, key) => {
      const message = messages[key];
      if (typeof message !== "string" || /['\\\r\n\u2013\u2014]/u.test(message)) throw new Error(`Unsafe bootstrap message: ${key}`);
      return `M_${name}='${message}' # ${key}`;
    });
  const hash = createHash("sha256").update(bootstrap).digest("hex");
  const block = `${start}\n\x60\x60\x60text\n${hash}  install/mac/bootstrap.sh\n\x60\x60\x60\n${end}`;
  return { filename, source, bootstrapFile, bootstrapSource, bootstrap,
    output: source.slice(0, source.indexOf(start)) + block + source.slice(source.indexOf(end) + end.length) };

}
export async function verifyMacEntry(root = defaultRoot) {
  const { source, output, bootstrapSource, bootstrap } = await generated(root);
  if (source !== output || bootstrapSource !== bootstrap) throw new Error("Stale Mac entry hashes: INSTALL-WITH-CLAUDE.md");
}
export async function buildMacEntry(root = defaultRoot) {
  const { filename, output, bootstrapFile, bootstrap } = await generated(root);
  await fs.writeFile(bootstrapFile, bootstrap, "utf8");
  await fs.writeFile(filename, output, "utf8");
}
if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  try {
    if (process.argv.slice(2).some(arg => arg !== "--verify")) throw new Error("Usage: build-mac-entry.mjs [--verify]");
    if (process.argv.includes("--verify")) await verifyMacEntry();
    else await buildMacEntry();
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
