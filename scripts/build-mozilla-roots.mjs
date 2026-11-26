#!/usr/bin/env node
import { rootCertificates } from "node:tls";
import { X509Certificate, createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);

// Walk definite-length DER TLVs with parent bounds. Never search certificate bytes
// for an OID: a public key or an unrelated extension can contain the same bytes.
function element(der, offset, limit) {
  if (offset + 2 > limit) throw new Error("Truncated DER header");
  const tag = der[offset++];
  let length = der[offset++];
  if (length & 0x80) {
    const count = length & 0x7f;
    if (!count || count > 4 || offset + count > limit || der[offset] === 0) throw new Error("Invalid DER length");
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + der[offset++];
    if (length < 128) throw new Error("Non-canonical DER length");
  }
  if (length > limit - offset) throw new Error("DER element exceeds its parent");
  return { tag, start: offset, end: offset + length };
}
function children(der, parent) {
  const result = [];
  for (let offset = parent.start; offset < parent.end;) {
    const child = element(der, offset, parent.end);
    result.push(child); offset = child.end;
  }
  return result;
}
function requireTag(node, tag) {
  if (!node || node.tag !== tag) throw new Error("Unexpected DER tag");
  return node;
}
export function subjectKeyIdentifier(der) {
  const certificate = requireTag(element(der, 0, der.length), 0x30);
  if (certificate.end !== der.length) throw new Error("Trailing DER bytes");
  const tbs = requireTag(children(der, certificate)[0], 0x30);
  const extensions = children(der, tbs).find(node => node.tag === 0xa3);
  if (!extensions) return "-";
  const sequence = requireTag(children(der, extensions)[0], 0x30);
  for (const extension of children(der, sequence)) {
    const fields = children(der, requireTag(extension, 0x30));
    const oid = requireTag(fields[0], 0x06);
    if (der.subarray(oid.start, oid.end).toString("hex") !== "551d0e") continue;
    const value = requireTag(fields[fields.length - 1], 0x04);
    const ski = requireTag(element(der, value.start, value.end), 0x04);
    if (ski.end !== value.end) throw new Error("Trailing SKI bytes");
    return der.subarray(ski.start, ski.end).toString("hex");
  }
  return "-";
}
export async function buildMozillaRoots(root = path.resolve(path.dirname(script), "..")) {
  const lines = new Set(rootCertificates.map(pem => {
    const der = new X509Certificate(pem).raw;
    return `${createHash("sha256").update(der).digest("hex")} ${subjectKeyIdentifier(der)}`;
  }));
  const output = `# Mozilla NSS roots bundled with Node ${process.version}\n# SHA-256 of DER, then subject key identifier or -\n${[...lines].sort().join("\n")}\n`;
  await fs.writeFile(path.join(root, "install/mozilla-roots.txt"), output);
}
if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  try { await buildMozillaRoots(); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
