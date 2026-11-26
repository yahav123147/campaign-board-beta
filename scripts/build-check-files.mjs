#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const defaultRoot = path.resolve(path.dirname(script), "..");
const marker = "# @@CHECK_DATA@@";
const header = "# Standalone compatibility check. Generated file: do not edit.\n# Only reads system information and installs nothing.\n";
function flatten(value, prefix = "", result = {}) {
  for (const key of Object.keys(value).sort()) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (!/^[A-Za-z][A-Za-z0-9.]*$/.test(name)) throw new Error(`Invalid rule key: ${name}`);
    if (value[key] && typeof value[key] === "object" && !Array.isArray(value[key])) flatten(value[key], name, result);
    else result[name] = Array.isArray(value[key]) ? value[key].join(" ") : String(value[key]);
  }
  return result;
}
async function generate(root) {
  const [rulesText, messagesText, endpointsText, rootsText, macTemplate, windowsTemplate] = await Promise.all([
    "install/rules.json", "install/messages-he.json", "install/endpoints.txt", "install/mozilla-roots.txt",
    "install/check/check-mac.template.sh", "install/check/check-windows.template.ps1",
  ].map(file => fs.readFile(path.join(root, file), "utf8")));
  const rules = flatten(JSON.parse(rulesText));
  // Only the check's own message families are embedded, so adding installer or
  // configure lines to messages-he.json does not change the check files' hashes
  // (each hash is pinned in a sales-page sentence).
  const CHECK_MESSAGE_PREFIXES = ["mark.", "check.", "mac.", "win.", "memory.", "disk.", "claude.", "tier.", "net.", "verdict."];
  const allMessages = JSON.parse(messagesText);
  const messages = Object.fromEntries(Object.entries(allMessages)
    .filter(([id]) => CHECK_MESSAGE_PREFIXES.some((prefix) => id.startsWith(prefix))));
  for (const [id, value] of Object.entries(messages)) {
    if (!/^[a-z][a-z_.]*$/.test(id) || typeof value !== "string" || /['\\`$\r\n\u2013\u2014]/u.test(value)) {
      throw new Error(`Unsafe message: ${id}`);
    }
  }
  for (const [key, value] of Object.entries(rules)) {
    if (!/^[A-Za-z0-9 ._-]+$/.test(value)) throw new Error(`Unsafe rule: ${key}`);
  }
  const endpoints = endpointsText.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#")).map(line => {
    const match = /^([a-z0-9]+(?:[.-][a-z0-9]+)*)\s+(both|mac|windows)$/.exec(line);
    if (!match) throw new Error(`Invalid endpoint: ${line}`);
    return { host: match[1], platform: match[2] };
  });
  const roots = rootsText.split(/\r?\n/).filter(line => line && !line.startsWith("#")).sort();
  if (roots.length < 100 || roots.some(line => !/^[a-f0-9]{64} (?:[a-f0-9]+|-)$/.test(line))) throw new Error("Invalid Mozilla roots");
  const outputs = {};
  for (const [platform, template, file] of [["mac", macTemplate, "check-mac.sh"], ["windows", windowsTemplate, "check-windows.ps1"]]) {
    let normalized = template.replace(/\r\n/g, "\n");
    if (normalized.split("\n").filter(line => line === marker).length !== 1) throw new Error(`Expected one data marker: ${file}`);
    const hosts = [...new Set(endpoints.filter(item => item.platform === "both" || item.platform === platform).map(item => item.host))].sort();
    const data = [];
    if (platform === "mac") {
      for (const key of Object.keys(rules).sort()) data.push(`R_${key.replaceAll(".", "_")}='${rules[key]}'`);
      for (const id of Object.keys(messages).sort()) data.push(`M_${id.replaceAll(".", "_")}='${messages[id]}'`);
      data.push(`ENDPOINTS='${hosts.join(" ")}'`, `MOZILLA_ROOTS='${roots.join("\n")}'`);
    } else {
      data.push("$Rules = @{}", "$Messages = @{}");
      for (const key of Object.keys(rules).sort()) data.push(`$Rules['${key}'] = '${rules[key]}'`);
      for (const id of Object.keys(messages).sort()) data.push(`$Messages['${id}'] = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(messages[id], "utf8").toString("base64")}'))`);
      data.push(`$Endpoints = @(${hosts.map(host => `'${host}'`).join(", ")})`, "$MozillaRoots = @{}");
      data.push("$MozillaKeyIds = @{}");
      for (const line of roots) {
        const [fingerprint, keyId] = line.split(" ");
        data.push(`$MozillaRoots['${fingerprint}'] = $true`);
        if (keyId !== "-") data.push(`$MozillaKeyIds['${keyId}'] = $true`);
      }
    }
    if (platform === "windows") {
      // Character casts are allowed in constrained language, unlike .NET methods.
      // Keep the original messages centralized and the generated script ASCII.
      const literal = value => '"' + value.split("").map(char => `$([char]${char.charCodeAt(0)})`).join("") + '"';
      const locked = [messages["mark.red"] + " " + messages["win.managed.locked"], messages["verdict.fail"]];
      normalized = normalized.replace("# @@CHECK_LOCKED@@", () => locked.map(line => `    Write-Output ${literal(line)}`).join("\n"));
    }
    const output = header + normalized.replace(marker, () => data.join("\n")).replace(/\n*$/, "\n");
    if (platform === "windows" && /[^\x00-\x7f]/.test(output)) throw new Error(`PowerShell must be pure ASCII: ${file}`);
    if (/[\u2013\u2014]/.test(output)) throw new Error(`Unsupported dash: ${file}`);
    outputs[`install/check/${file}`] = output;
  }
  return outputs;
}
export async function verifyCheckFiles(root = defaultRoot) {
  const outputs = await generate(root);
  const stale = [];
  for (const [file, output] of Object.entries(outputs)) {
    const actual = await fs.readFile(path.join(root, file)).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!actual || !actual.equals(Buffer.from(output))) stale.push(file);
  }
  if (stale.length) throw new Error(`Stale generated check file: ${stale.join(", ")}`);
}
export async function buildCheckFiles(root = defaultRoot) {
  const outputs = await generate(root);
  const hashes = [];
  for (const [file, output] of Object.entries(outputs)) {
    await fs.writeFile(path.join(root, file), output, "utf8");
    hashes.push(`${createHash("sha256").update(output).digest("hex")}  ${file}`);
  }
  return hashes;
}
if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  try {
    if (process.argv.slice(2).some(arg => arg !== "--verify")) throw new Error("Usage: build-check-files.mjs [--verify]");
    if (process.argv.includes("--verify")) await verifyCheckFiles();
    else process.stdout.write(`${(await buildCheckFiles()).join("\n")}\n`);
  } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
