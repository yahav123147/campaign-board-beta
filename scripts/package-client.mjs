#!/usr/bin/env node

import crypto from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createGzip, gzipSync, gunzipSync, inflateRawSync, constants as zlibConstants } from "node:zlib";
import { verifyCheckFiles } from "./build-check-files.mjs";
import { verifyMacEntry } from "./build-mac-entry.mjs";

import { resolveGitExecutable } from "./release-git.mjs";

import { crc32, writeClientZip } from "./client-zip.mjs";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);
const scriptDir = path.dirname(scriptPath);
const defaultRoot = path.resolve(scriptDir, "..");

const ARCHIVE_PREFIX = "campaign-council/";
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_CLIENT_TAR_BYTES = 512 * 1024 * 1024;
const MAX_CLIENT_TARGZ_BYTES = 64 * 1024 * 1024;
const CLIENT_GZIP_HEADER = Buffer.from("1f8b08000000000002ff", "hex");
const SKILL_SOURCE = "client/claude-skill/campaign-board/";
const SKILL_DESTINATION = ".claude/skills/campaign-board/";
const REQUIRED_ARCHIVE_FILES = Object.freeze([
  "install/windows/predecessors.txt",
  "install/wsl/update.py",
  "install/wsl/update.sh",
  ...["SKILL.md", "fixes.md", "messages-he.md"].map(name => SKILL_DESTINATION + name),
  "install/windows/bootstrap.ps1",
  "install/windows/board.ps1",
  "install/windows/worker.ps1",
  "install/windows/lib/worker.ps1",
  "install/windows/elevated-wsl-install.ps1",
  "install/windows/lib/native.ps1",
  "install/windows/lib/entry.ps1",
  "install/windows/lib/phases.ps1",
  "install/windows/lib/network.ps1",
  "install/wsl/net-probe.sh",
  "install/windows/phase-test.ps1",
  "install/wsl/clone.sh",
  "install/wsl/launch.sh",
  "install/wsl/open-browser.mjs",
  "install/wsl/login-window.sh",
  "install/steps/claude-status.sh",
  "install/lib/linux-auth.py",
  "INSTALL-WITH-CLAUDE.md",
  "INSTALL-WITH-CLAUDE-WINDOWS.md",
  "install/mac/bootstrap.sh",
  "board.sh",
  "install/mac/launch.sh",
  "install/mac/worker.sh",
  "install/mac/claude.sh",
  "install/mac/finish.sh",
  "install/mac/ops.sh",
  "install/lib/ops.pl",
  "install/lib/server.sh",
  "install/lib/update.sh",
  "install/lib/update-pin.pl",
  "install/lib/support.mjs",
  "install/mac/launcher.template.sh",
  "install/lib/worker-signals.sh",
  "install/lib/tools.sh",
  "install/lib/mac-steps.sh",
  "install/lib/inspection.sh",
  "install/lib/finish.mjs",
  "install/lib/install-state.sh",
  "install/steps/selftest.sh",
  "install/steps/platform.sh",
  "install/steps/clt.sh",
  "install/steps/node.sh",
  "install/steps/python.sh",
  "install/steps/claude-install.sh",
  "install/steps/deps.sh",
  "install/steps/browser.sh",
  "install/steps/configure.sh",
  "install/steps/update.sh",
  "install/tools.lock.json",
  "requirements-image-core.lock.txt",
  "orchestrator/claudeBin.mjs",
  "install/rules.json",
  "install/messages-he.json",
  "install/endpoints.txt",
  "install/linux-apt-packages.txt",
  "install/wsl/root-provision.sh",
  "install/mozilla-roots.txt",
  "install/check/check-mac.sh",
  "install/check/check-windows.ps1",
  "README.md",
  "package.json",
  "package-lock.json",
  ".env.example",
  "config/client-profile.example.json",
  "config/standards/copy-standard.default.md",
  "config/standards/ads-standard.default.md",
  "config/standards/creative-standard.default.md",
  "config/standards/critics/copy-critic.default.md",
  "config/standards/critics/design-brief-critic.default.md",
  "config/standards/critics/design-strategy-standard.default.md",
  "config/standards/page-types/premium-lead-page.default.md",
  "config/standards/page-types/webinar-page.default.md",
  "config/standards/page-types/squeeze-page.default.md",
  "config/standards/page-types/upsell-page.default.md",
  "setup.sh",
  "install/PROTOCOL.md",
  "install/lib/protocol.sh",
  "scripts/configure-client.mjs",
  "scripts/linux-process-sandbox.py",
  "templates/landing/.gitignore",
  "templates/landing/next.config.ts",
  "templates/landing/package-lock.json",
  "templates/landing/package.json",
  "templates/landing/postcss.config.mjs",
  "templates/landing/public/robots.txt",
  "templates/landing/src/app/globals.css",
  "templates/landing/src/app/layout.tsx",
  "templates/landing/src/app/page.tsx",
  "templates/landing/tsconfig.json",
  "scripts/compose-ad.py",
  "scripts/openai-image.mjs",
  "scripts/sanitize-photo.py",
  "assets/fonts/Heebo.ttf",
  "vendor/landing-skill/SKILL.md",
  "vendor/landing-skill/INSTALL.md",
  "vendor/landing-skill/scripts/landing-qa.mjs",
  "vendor/landing-skill/scripts/orphanLines.mjs",
  "vendor/landing-skill/scripts/visibleBox.mjs",
  "vendor/landing-skill/scripts/harvest_brand.py",
  "vendor/landing-skill/scripts/ig_shot.mjs",
  "vendor/landing-skill/scripts/igOverlay.mjs",
  "vendor/course-mockups/render_screens.mjs",
  "vendor/course-mockups/renderPolicy.mjs",
  "vendor/course-mockups/detect_screens.py",
  "vendor/course-mockups/composite.py",
  "config/standards/mockups/base-devices.default.png",
  "config/standards/mockups/base-chapter.default.png",
  "config/clientProfile.ts",
  "app/page.tsx",
  "orchestrator/stageRegistry.ts",
  "orchestrator/landingBuild.ts",
  "scripts/doctor.mjs",
  "scripts/cutout.py",
  "scripts/check-visible-images.mjs",
  "scripts/measure-text-deserts.mjs",
  // Stage 5.3 spawns both of these by absolute path at run time: shoot.mjs
  // captures the page for the design critics, slice-shot.py cuts each capture
  // into strips they can actually read.
  "scripts/shoot.mjs",
  "scripts/slice-shot.py",
  "requirements-image-core.txt",
  "next.config.ts",
  "tsconfig.json",
]);
const SAFE_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
const SECRET_FILE_EXTENSIONS = new Set([".key", ".p12", ".pem", ".pfx"]);
const SECRET_FILE_NAMES = new Set([
  ".netrc",
  ".npmrc",
  ".pnpmrc",
  ".pypirc",
  ".yarnrc",
  ".yarnrc.yml",
  "credentials.json",
  "id_ed25519",
  "id_rsa",
]);
const CLIENT_TEXT_EXTENSIONS = new Set([
  ".cjs",
  ".css",
  ".example",
  ".html",
  ".js",
  ".json",
  ".md",
  ".mjs",
  ".mts",
  ".cts",
  ".py",
  ".pl",
  ".ps1",
  ".sh",
  ".svg",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".yaml",
  ".yml",
]);
const MAX_CLIENT_TEXT_BYTES = 8 * 1024 * 1024;
// קבצים שאינם טקסט חייבים להיות סוג בינארי מוכר; כל סיומת אחרת מפילה את
// האריזה במקום לדלג על סריקת הפרטיות בשקט (F101).
const CLIENT_BINARY_EXTENSIONS = new Set([".ttf", ".ico", ".png", ".woff", ".woff2"]);

function privatePattern(label, pieces, flags = "iu") {
  return Object.freeze({ label, expression: new RegExp(pieces.join(""), flags) });
}

export const CLIENT_PRIVATE_CONTENT_PATTERNS = Object.freeze([
  privatePattern("legacy brand name in Hebrew", ["נקסט", "\\s+", "לבל"], "u"),
  privatePattern("legacy brand name in English", ["(?:the", "\\s+)?", "next", "[ -]", "level"]),
  privatePattern("developer home path", ["/", "Users", "/"], "u"),
  privatePattern("developer landing workspace shorthand", ["~", "/landing", "-pages"], "u"),
  privatePattern("legacy currency-specific rule", ["\\u20aa"], "u"),
  privatePattern("legacy payment claim", ["18", "\\s+", "תשלומים"], "u"),
  privatePattern("legacy revenue claim", ["150", "\\s*", "M"]),
  privatePattern("legacy personalized product phrase", ["Claude", "\\s+Code\\s+", "שלך"]),
  privatePattern("legacy exposure phrase", ["חשוף", "\\s+", "לכל"], "u"),
  privatePattern("legacy tool-context phrase", ["memory", "\\s*,\\s*", "MCPs"]),
  privatePattern("developer desktop shorthand", ["~", "/Desktop", "/projects"], "u"),
  privatePattern("legacy competitor references", [
    "Hor", "mozi|Brun", "son|myadvisor", "lab|Toby", "\\s+Mathis|זוהר", "\\s+אדלר",
  ]),
]);

// Names of people, reference clients and private products, and account
// identifiers, are matched by the SHA-256 of normalized words. This file ships
// to clients, so it never spells them out, not even in pieces. To add a term:
//   node -e 'console.log(require("crypto").createHash("sha256").update(process.argv[1].normalize("NFC").toLowerCase()).digest("hex"))' "<term>"
// A two-word term is hashed with one space between the words.
const PRIVATE_TERM_HASHES = new Map([
  // private owner name
  ["86787fbe38a3e1b582a6ddd3992ca2039f5fbff129c8b3d189e0c042801497e0", "private owner name"],
  ["ba978cf0887bf2be4ae46ee0e95fd48071983d9739732656b6ae68aae2e357a0", "private owner name"],
  ["0e524140aa5d36bfe0f6da8f80f004a2ff643e6fb5921746f82b118ff8a617bf", "private owner name"],
  ["afb7b743bac663a4eba76cee6b0d1f47960cf2a29fa8f489ae196edfa314eb0b", "private owner name"],
  ["22017ce6abd53271acd9af4f660a9f144aa9d771806e2ef4d49343b5fefb772d", "private owner name"],
  ["311e7dda35439777c0e88f2e9e9553c362ff22887ad707ede0bf2e95771b5791", "private owner name"],
  // private team member name
  ["4ea7ea4917057a1fcbb3bffdb673602d9b961ff14b239cc7a8d96933b8a18b51", "private team member name"],
  ["db79be7e808fc9dc3752620673bdbfb02fd60145924447dcb5c4781e9b808fef", "private team member name"],
  ["37b17fd6194c8b24e3b3d50723c19752dcbb7b12e227f19be825d09484b40c85", "private team member name"],
  ["cd879f74c6ffe6e4ae973145798ca26489fa2a61f7b29ac5fd816c0ad959511f", "private team member name"],
  ["5c073e066704cdeafb74dcfdafe5884401ded75ee50a19d8c6868584e00be856", "private team member name"],
  ["2cb5ec820cbc3127a38f7d7bf930ca3183833977098c45fe4aae5113046926db", "private team member name"],
  ["66ca2a82dab2bac92a02285de245a8b3442bc9acdd18768fce866656521a385d", "private team member name"],
  ["7775b9ae29f457629be5468558eb9dd29dc204be6da973fb82e9c5687bb711a9", "private team member name"],
  ["f85ada9aac48190f78c86cffac3b6be22bda126dee4bd0feac0ab80f9bdbab43", "private team member name"],
  ["34ba4804bb86c2fe6946151f8f3e02f24fe6dc08fdde7f0924e89628a79f709b", "private team member name"],
  ["9e61db19e1b8733589ba36f9902a6b2f6c9f804c0c2ad97a73b1858d350a68ad", "private team member name"],
  // private client name
  ["cc967443070ab409a57a455dc8c2405a10b6ba96ca75f87bcf18ca368bb090a8", "private client name"],
  ["4eb7ee85015b4723713c63edacb8601eac1ab82ce935a4cc19d4a9b9349d1f46", "private client name"],
  ["04e3dadc8c55119c4bf0486032c6e28614acf00e3b2117ccadf9ef1b540a49dc", "private client name"],
  ["179c745f85c7799d6d7522d38d15bd4b42afea05beb172fcca1b1ada11158cce", "private client name"],
  ["7a7d480bab34d1dbe959f6c8d3639af5a2368bc47a4873fc518dbbfca62067af", "private client name"],
  // private product name
  ["5ff2ee9a8ad1d95dac24c39a63962285affc9c9c28666c092bcd7752b9874272", "private product name"],
  ["20b45f6a7a08b6f2c4b1dcfe4d74d4f77725c9492f47b6cd5d861f6c2d456c0d", "private product name"],
  // private account identifier
  ["ba64f346bbed4c51deb4ba97f8de5c91b04a26cb4947222defedd227be3b1699", "private account identifier"],
  ["3478ff69dd3beb39519476b1e3ffed45df20fe8097a901d55d4cd790d3365c92", "private account identifier"],
  ["8b678276032fd8d431634038a821b6e21b49441aea800a72e6d66fc9c24993e1", "private account identifier"],
  ["a5c0b1632ea836a20482d46e330b1539a43c73f8bceb56530110985742f2258d", "private account identifier"],
  ["0ff9f1398b175ea505dde2b14b7c5e8b67f6a02db6839e021b719941bfd672fc", "private account identifier"],
  ["857c50bceab0e6a7b2ebadc89acb42ea8581475992394afa156cf8d13f728373", "private account identifier"],
  ["f9569eecb2fd30d06f507ed7672edf053a6e28b971f88fe8f56783ff50537764", "private account identifier"],
  ["88ead9b9af0fdd896b3438836f3d8cdf2f590a1d54cef1f93085ae39515b7d3d", "private account identifier"],
  ["69e1a1b4bca07c2904d83cc81932a4ca54c09c888b02cd7e3c89ee22fdfb799d", "private account identifier"],
  ["47d5695ef0902f24b9c37a494d60102f7905653fe54d552d9a49a8505c31ef20", "private account identifier"],
  ["f9f29b2beffd1fca73948575ff97536c7443de427ca5e05f2bb7de8708407646", "private account identifier"],
]);

const HEBREW_PREFIX_LETTERS = new Set(["ו", "ה", "ב", "כ", "ל", "מ", "ש"]);
const HEBREW_WORD_RE = /^\p{Script=Hebrew}+$/u;

export function privateTermViolation(source, termHashes = PRIVATE_TERM_HASHES) {
  const words = source.normalize("NFC").toLowerCase().match(/\p{L}+|\p{N}+/gu) ?? [];
  const hashes = new Map();
  const labelFor = (term) => {
    let hash = hashes.get(term);
    if (hash === undefined) {
      hash = crypto.createHash("sha256").update(term).digest("hex");
      hashes.set(term, hash);
    }
    return termHashes.get(hash);
  };
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    const candidates = [word];
    if (word.length > 3 && HEBREW_PREFIX_LETTERS.has(word[0]) && HEBREW_WORD_RE.test(word)) {
      candidates.push(word.slice(1));
    }
    if (index + 1 < words.length) candidates.push(`${word} ${words[index + 1]}`);
    for (const candidate of candidates) {
      const label = labelFor(candidate);
      if (label) return label;
    }
  }
  return undefined;
}

export function clientContentViolation(source) {
  for (const pattern of CLIENT_PRIVATE_CONTENT_PATTERNS) {
    if (pattern.expression.test(source)) return pattern.label;
  }
  return privateTermViolation(source);
}

function safePackageVersion(value) {
  if (typeof value !== "string" || !SAFE_VERSION_RE.test(value) || value === "." || value === "..") {
    throw new Error("package.json version is not safe for a client archive filename.");
  }
  return value;
}

function relativeArchivePath(entry) {
  if (entry === ARCHIVE_PREFIX) return "";
  if (!entry.startsWith(ARCHIVE_PREFIX)) return null;
  return entry.slice(ARCHIVE_PREFIX.length).replace(/\/$/, "");
}

function tarPaxValue(bytes, key) {
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let value;
  for (let offset = 0; offset < bytes.length;) {
    const space = bytes.indexOf(32, offset);
    const digits = bytes.subarray(offset, space < 0 ? offset : space).toString("latin1");
    const length = /^[1-9][0-9]*$/.test(digits) ? Number(digits) : NaN;
    const end = offset + length;
    if (!Number.isSafeInteger(length) || end > bytes.length || end <= space + 1 || bytes[end - 1] !== 10) {
      throw new Error("Malformed tar PAX record.");
    }
    const record = utf8.decode(bytes.subarray(space + 1, end - 1));
    if (!record.startsWith(`${key}=`) || value !== undefined) {
      throw new Error("Unsupported or duplicate tar PAX key.");
    }
    value = record.slice(key.length + 1);
    offset = end;
  }
  if (!value) throw new Error("Missing tar PAX value.");
  return value;
}

// Deliberately accept only the ustar/PAX subset produced by git archive.
// Directories retain their trailing slash; metadata headers are not entries.
export function readClientTarGz(compressed, commit, commitTime) {
  if (compressed.length > MAX_CLIENT_TARGZ_BYTES) {
    throw new Error(`Compressed client tar exceeds the ${MAX_CLIENT_TARGZ_BYTES}-byte limit.`);
  }
  if (!compressed.subarray(0, 10).equals(CLIENT_GZIP_HEADER)) {
    throw new Error("Unsupported client gzip header.");
  }
  if (compressed.length < 18) throw new Error("Truncated client gzip.");
  let tar;
  try {
    // gunzip accepts concatenated members and ignores some trailing bytes.
    // Inflate exactly one DEFLATE stream, then check its complete gzip envelope.
    const result = inflateRawSync(compressed.subarray(10), { maxOutputLength: MAX_CLIENT_TAR_BYTES, info: true });
    if (10 + result.engine.bytesWritten + 8 !== compressed.length) {
      throw new Error("Client gzip must contain a single member with no trailing bytes.");
    }
    tar = result.buffer;
    if (compressed.readUInt32LE(compressed.length - 4) !== tar.length) {
      throw new Error("Invalid client gzip size.");
    }
    if (compressed.readUInt32LE(compressed.length - 8) !== crc32(tar)) {
      throw new Error("Invalid client gzip checksum.");
    }
  } catch (error) {
    if (error?.code === "ERR_BUFFER_TOO_LARGE") {
      throw new Error(`Client tar exceeds the ${MAX_CLIENT_TAR_BYTES}-byte decompression limit.`, { cause: error });
    }
    throw error;
  }
  const canonicalGzip = gzipSync(tar, { level: zlibConstants.Z_BEST_COMPRESSION, maxOutputLength: MAX_CLIENT_TARGZ_BYTES });
  CLIENT_GZIP_HEADER.copy(canonicalGzip);
  if (!canonicalGzip.equals(compressed)) throw new Error("Noncanonical client gzip bytes.");
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const entries = [];
  let paxPath;
  let paxDataName;
  let globalSeen = false;
  let globalMtime;
  const text = (field) => utf8.decode(field.subarray(0, field.includes(0) ? field.indexOf(0) : field.length));
  const octal = (field, label) => {
    const value = field.toString("latin1").replace(/[\0 ]+$/, "").replace(/^ +/, "");
    const number = /^[0-7]+$/.test(value) ? Number.parseInt(value, 8) : NaN;
    if (!Number.isSafeInteger(number)) throw new Error(`Invalid tar ${label}.`);
    return number;
  };
  const safePath = (name) => {
    if (!name || path.posix.isAbsolute(name) || path.win32.isAbsolute(name)
        || /[:\\\0-\x1f\x7f]/.test(name)
        || name.replace(/\/$/, "").split("/").some(part => !part || part === "." || part === "..")) {
      throw new Error(`Unsafe tar path: ${name}`);
    }
    return name;
  };
  if (tar.length % 512 !== 0) throw new Error("Truncated tar archive.");
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) {
      if (tar.length - offset < 1024) throw new Error("Truncated tar terminator.");
      if (tar.subarray(offset).some(byte => byte !== 0)) throw new Error("Data after tar terminator.");
      if (paxPath !== undefined) throw new Error("Dangling tar PAX path.");
      if ((commit !== undefined || commitTime !== undefined) && !globalSeen) throw new Error("Missing tar PAX commit comment.");
      return entries;
    }
    const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (sum !== octal(header.subarray(148, 156), "checksum")) throw new Error("Bad tar header checksum.");
    if (!header.subarray(257, 265).equals(Buffer.from("ustar\0" + "00"))) {
      throw new Error("Unsupported tar format.");
    }
    const type = String.fromCharCode(header[156]);
    if (!["0", "5", "g", "x"].includes(type)) throw new Error(`Unsupported tar typeflag: ${JSON.stringify(type)}`);
    if (header.subarray(157, 257).some(byte => byte !== 0)) throw new Error("Unexpected tar link target.");
    const rebuilt = Buffer.alloc(512);
    const stringField = (start, length, label, owner = false) => {
      const field = header.subarray(start, start + length);
      if (owner && field.some(byte => byte !== 0 && (byte < 0x20 || byte > 0x7e))) {
        throw new Error(`Invalid tar ${label}.`);
      }
      const value = text(field);
      if (owner && value !== "root") throw new Error(`Invalid tar ${label}.`);
      rebuilt.write(value, start, length, "utf8");
      return value;
    };
    const numericField = (start, length, label, zero = false) => {
      const field = header.subarray(start, start + length);
      const value = octal(field, label);
      if (zero && value !== 0) throw new Error(`Unsupported tar ${label}.`);
      if (value.toString(8).length >= length) throw new Error("Noncanonical tar header bytes.");
      rebuilt.write(value.toString(8).padStart(length - 1, "0") + "\0", start, "ascii");
      return value;
    };
    const headerName = stringField(0, 100, "name");
    const mode = numericField(100, 8, "mode");
    if (mode > 0o777) throw new Error("Unsupported tar mode.");
    numericField(108, 8, "uid", true);
    numericField(116, 8, "gid", true);
    const size = numericField(124, 12, "size");
    const mtime = numericField(136, 12, "mtime");
    rebuilt.write(type, 156, "ascii");
    rebuilt.write("ustar\0" + "00", 257, "ascii");
    stringField(265, 32, "uname", true);
    stringField(297, 32, "gname", true);
    numericField(329, 8, "devmajor", true);
    numericField(337, 8, "devminor", true);
    const prefix = stringField(345, 155, "prefix");
    rebuilt.fill(32, 148, 156);
    const rebuiltSum = rebuilt.reduce((total, byte) => total + byte, 0);
    rebuilt.write(rebuiltSum.toString(8).padStart(7, "0") + "\0", 148, "ascii");
    // Rebuilding also checks all string padding, the empty linkname, and
    // reserved bytes 500-511, including headers whose PAX path replaces the name.
    if (!rebuilt.equals(header)) throw new Error("Noncanonical tar header bytes.");
    if (globalMtime !== undefined && mtime !== globalMtime) {
      throw new Error("Tar mtime differs from the global header commit time.");
    }
    const start = offset + 512;
    const end = start + Math.ceil(size / 512) * 512;
    if (!Number.isSafeInteger(end) || end > tar.length) throw new Error("Truncated tar body.");
    if (tar.subarray(start + size, end).some(byte => byte !== 0)) throw new Error("Nonzero tar member padding.");
    const bytes = tar.subarray(start, start + size);
    const name = safePath((prefix ? prefix + "/" : "") + headerName);
    if (type === "g") {
      if (headerName !== "pax_global_header" || prefix !== "") throw new Error("Invalid tar PAX global header name or prefix.");
      if (mode !== 0o666) throw new Error("Invalid tar PAX global header mode.");
      if (globalSeen || offset !== 0) throw new Error("Unsupported tar PAX global header.");
      const comment = tarPaxValue(bytes, "comment");
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(comment)) {
        throw new Error("Unsupported tar PAX global header.");
      }
      if (commit !== undefined && comment !== commit) throw new Error("Tar PAX comment differs from Git commit.");
      if (commitTime !== undefined && mtime !== commitTime) throw new Error("Tar global mtime differs from Git commit time.");
      globalSeen = true;
      globalMtime = mtime;
    } else if (type === "x") {
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})\.paxheader$/.test(headerName) || prefix !== "") {
        throw new Error("Invalid tar PAX extended header name or prefix.");
      }
      if (mode !== 0o666) throw new Error("Invalid tar PAX extended header mode.");
      if (paxPath !== undefined) throw new Error("Stacked tar PAX paths.");
      paxPath = safePath(tarPaxValue(bytes, "path"));
      paxDataName = headerName.replace(/\.paxheader$/, ".data");
    } else {
      if (paxPath !== undefined && (headerName !== paxDataName || prefix !== "")) {
        throw new Error("Invalid tar PAX member name or prefix.");
      }
      const filename = paxPath ?? name;
      if (type === "5" ? size !== 0 || !filename.endsWith("/") : filename.endsWith("/")) {
        throw new Error("Invalid tar file or directory entry.");
      }
      entries.push({ path: filename, mode, bytes });
      paxPath = undefined;
      paxDataName = undefined;
    }
    offset = end;
  }
  throw new Error("Truncated tar archive: missing terminator.");
}

export async function readClientTarGzFile(filename, commit, commitTime) {
  const file = await fs.open(filename, "r");
  try {
    const { size } = await file.stat();
    if (size > MAX_CLIENT_TARGZ_BYTES) {
      throw new Error(`Compressed client tar exceeds the ${MAX_CLIENT_TARGZ_BYTES}-byte limit.`);
    }
    const compressed = Buffer.alloc(size);
    const { bytesRead } = await file.read(compressed, 0, size, 0);
    if (bytesRead !== size || (await file.stat()).size !== size) {
      throw new Error("Compressed client tar changed size while reading.");
    }
    return readClientTarGz(compressed, commit, commitTime);
  } finally {
    await file.close();
  }
}

/**
 * Return a fail-closed reason for an unsafe archive entry. Root-only checks are
 * deliberate: app/api/runs is application source, while root runs/ is private
 * execution data.
 */
export function archiveEntryViolation(entry) {
  const relative = relativeArchivePath(entry);
  if (relative === null) return "entry is outside the archive root";
  if (relative === "") return undefined;
  if (relative.includes("\\") || /[\0-\x1f\x7f]/.test(relative)) {
    return "entry contains a non-portable path character";
  }

  const segments = relative.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    return "entry contains an unsafe path segment";
  }
  if (segments.includes(".git")) return "Git metadata is private";
  if (segments[0] === "runs") return "run data is private";
  if (segments[0] === "docs") return "internal planning documents are private";
  if (relative === "AGENTS.md" || relative === "CLAUDE.md") {
    return "local agent instructions are private";
  }
  const contentReason = clientContentViolation(relative);
  if (contentReason) return `entry name contains ${contentReason}`;

  const basename = segments.at(-1);
  const lowerBasename = basename.toLowerCase();
  if (lowerBasename.startsWith(".env") && relative !== ".env.example") {
    return "dotenv files other than the inert root example are private";
  }
  if (relative !== "config/client-profile.example.json"
      && /^config\/client-profile(?:\.[^/]+)?\.json$/i.test(relative)) {
    return "a real client profile must never be archived";
  }
  if (SECRET_FILE_NAMES.has(lowerBasename)
      || SECRET_FILE_EXTENSIONS.has(path.posix.extname(lowerBasename))) {
    return "entry has a credential or private-key filename";
  }
  return undefined;
}

export function validateArchiveEntries(entries, sourceTree = false) {
  const unique = new Set();
  const violations = [];
  for (const entry of entries) {
    if (unique.has(entry)) violations.push(`${entry}: duplicate archive entry`);
    unique.add(entry);
    const reason = archiveEntryViolation(entry);
    if (reason) violations.push(`${entry}: ${reason}`);
  }
  if (violations.length) {
    throw new Error(`Client archive contains unsafe paths:\n${violations.join("\n")}`);
  }
  for (const required of REQUIRED_ARCHIVE_FILES) {
    if (!unique.has(`${ARCHIVE_PREFIX}${sourceTree ? required.replace(SKILL_DESTINATION, SKILL_SOURCE) : required}`)) {
      throw new Error(`Client archive is missing required file: ${required}`);
    }
  }
}

export function validateGitTree(rawTree) {
  const prefixes = new Map();
  for (const record of rawTree.split("\0")) {
    if (!record) continue;
    const match = record.match(/^([0-9]{6}) ([a-z]+) ([0-9a-f]+)\t([\s\S]+)$/);
    if (!match) throw new Error("Could not safely parse the Git tree used for packaging.");
    const [, mode, type, , filename] = match;
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) {
      throw new Error(`Client packaging does not allow symlinks or submodules: ${filename}`);
    }
    const segments = filename.split("/");
    if (segments[0].toLowerCase() === "manifest.sha256") {
      throw new Error("MANIFEST.sha256 namespace is reserved for the generated ZIP manifest.");
    }
    if (segments.some((segment) => /[:*?"<>|]/.test(segment) || /[. ]$/.test(segment)
        || /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(segment))) {
      throw new Error(`Client packaging does not allow non-portable filenames: ${filename}`);
    }
    for (let length = 1; length <= segments.length; length++) {
      const prefix = segments.slice(0, length).join("/");
      const key = prefix.normalize("NFC").toLowerCase();
      if (prefixes.has(key) && prefixes.get(key) !== prefix) {
        throw new Error(`Client packaging filename collision: ${prefix}`);
      }
      prefixes.set(key, prefix);
    }
    if (filename.includes("\\") || /[\0-\x1f\x7f]/.test(filename)) {
      throw new Error(`Client packaging does not allow non-portable filenames: ${filename}`);
    }
  }
}

function clientTextFile(filename) {
  const basename = path.basename(filename);
  return basename === ".env.example"
    || basename === ".nvmrc"
    || basename === ".gitattributes"
    || basename === ".gitignore"
    || CLIENT_TEXT_EXTENSIONS.has(path.extname(basename).toLowerCase());
}

export async function validateClientArchiveContents(root) {
  async function inspect(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Client archive contains a symbolic link: ${path.relative(root, target)}`);
      }
      if (entry.isDirectory()) {
        await inspect(target);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!clientTextFile(entry.name)) {
        if (CLIENT_BINARY_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
        throw new Error(
          `Client archive contains a file type the privacy scanner does not inspect: ${path.relative(root, target)}`,
        );
      }
      const stat = await fs.stat(target);
      if (stat.size > MAX_CLIENT_TEXT_BYTES) {
        throw new Error(`Client archive text file is too large to inspect: ${path.relative(root, target)}`);
      }
      const bytes = await fs.readFile(target);
      if (path.extname(entry.name).toLowerCase() === ".ps1" && bytes.some(byte => byte > 127)) {
        throw new Error(`Client archive PowerShell file must be pure ASCII: ${path.relative(root, target)}`);
      }
      const source = bytes.toString("utf8");
      const reason = clientContentViolation(source);
      if (reason) {
        throw new Error(`Client archive contains ${reason}: ${path.relative(root, target)}`);
      }
    }
  }
  await inspect(root);
}

function validatePackageMetadata(packageJson, packageLock) {
  const version = safePackageVersion(packageJson.version);
  if (packageJson.private !== true) {
    throw new Error("package.json must keep private=true before client packaging.");
  }
  if (packageLock?.version !== version || packageLock?.packages?.[""]?.version !== version) {
    throw new Error("package.json and package-lock.json versions must match before packaging.");
  }
  if (packageLock?.name !== packageJson.name || packageLock?.packages?.[""]?.name !== packageJson.name) {
    throw new Error("package.json and package-lock.json names must match before packaging.");
  }
  for (const script of ["build", "dev", "doctor", "start", "test"]) {
    if (typeof packageJson.scripts?.[script] !== "string" || !packageJson.scripts[script].trim()) {
      throw new Error(`package.json is missing the required ${script} script.`);
    }
  }
  return version;
}

function validateInertExamples(exampleEnv, exampleProfile) {
  const assignments = new Map();
  for (const originalLine of exampleEnv.split(/\r?\n/)) {
    const line = originalLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) throw new Error(".env.example contains an unsupported assignment.");
    assignments.set(match[1], match[2]);
  }
  for (const key of [
    "CAMPAIGN_COUNCIL_CLIENT_PROFILE",
    "CAMPAIGN_COUNCIL_DATA_DIR",
    "LANDING_PAGES_DIR",
  ]) {
    if (assignments.get(key) !== "") {
      throw new Error(`.env.example must leave ${key} empty.`);
    }
  }
  if (assignments.get("CAMPAIGN_COUNCIL_USE_DEVELOPMENT_PROFILE") !== "0") {
    throw new Error(".env.example must keep the development profile disabled.");
  }
  if ([...assignments.keys()].some((key) => /(?:API_KEY|ACCESS_TOKEN|PASSWORD|SECRET)/i.test(key))) {
    throw new Error(".env.example must not define credential variables.");
  }

  const capabilities = exampleProfile?.policies?.capabilities;
  if (!capabilities || Object.values(capabilities).some((value) => value !== false)) {
    throw new Error("The example client profile must leave every optional capability disabled.");
  }
  const meta = exampleProfile?.meta;
  if (!meta || Object.values(meta).some((value) => value !== null)) {
    throw new Error("The example client profile must not contain Meta identifiers or credentials.");
  }
}

async function sha256(file) {
  const hash = crypto.createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

async function ensureRealDirectory(directory) {
  try {
    const stat = await fs.lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("dist must be a real directory, not a file or symbolic link.");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    await fs.mkdir(directory, { recursive: false, mode: 0o700 });
  }
}

async function assertSafeReplaceTarget(target) {
  try {
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing to replace a non-regular package output: ${target}`);
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function git(gitExecutable, root, args, options = {}) {
  // Worktree status must use the checkout's own clean/line-ending settings.
  return execFileAsync(gitExecutable, ["--no-replace-objects", ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
    env: GIT_ENV,
    ...options,
  });
}

// Git reads many process variables that can redirect the repository, the
// index or the object store, add configuration (GIT_CONFIG_PARAMETERS,
// GIT_CONFIG_COUNT/KEY_n/VALUE_n, which can name a command such as
// core.fsmonitor) or change attribute sources. The packager reads only the
// checkout at its root, so no GIT_* variable from the caller is passed on.
// Names compare in upper case because Windows environment names do.
export function packagerGitEnvironment(environment = process.env) {
  return Object.freeze(Object.fromEntries(
    Object.entries(environment).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
  ));
}
const GIT_ENV = packagerGitEnvironment();
function isolatedGit(emptyFile, gitExecutable, execute = execFileAsync, spawnGit = spawn) {
  const env = Object.freeze({
    ...GIT_ENV,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: emptyFile,
    GIT_ATTR_NOSYSTEM: "1",
  });
  const args = Object.freeze([
    "--no-replace-objects",
    "-c", "tar.umask=0022",
    "-c", "attr.tree=HEAD",
    "-c", `core.attributesFile=${emptyFile}`,
    "-c", "core.autocrlf=false", "-c", "core.eol=lf",
  ]);
  return { env, args, gitExecutable, execute, spawnGit };
}

/**
 * Paths the committed .gitattributes removes with export-ignore. Machine
 * attribute sources are switched off (and a non-empty info/attributes is
 * refused earlier). attr.tree pins check-attr to HEAD, including directories.
 */
async function exportIgnoredPaths(root, names, isolated) {
  if (!names.length) return new Set();
  const prefixes = (name) => name.split("/").map((_, index, segments) => segments.slice(0, index + 1).join("/"));
  const paths = [...new Set(names.flatMap(prefixes))];
  const run = isolated.execute(
    isolated.gitExecutable,
    [...isolated.args, "check-attr", "-z", "--stdin", "export-ignore"],
    { cwd: root, encoding: "utf8", maxBuffer: MAX_GIT_OUTPUT_BYTES, env: isolated.env },
  );
  run.child.stdin.end(paths.join("\0") + "\0");
  const fields = (await run).stdout.split("\0");
  const ignored = new Set();
  for (let index = 0; index + 2 < fields.length; index += 3) {
    if (fields[index + 1] === "export-ignore" && fields[index + 2] === "set") ignored.add(fields[index]);
  }
  return new Set(names.filter((name) => prefixes(name).some((prefix) => ignored.has(prefix))));
}

async function exportedGitRecords(root, rawTree, isolated) {
  const allRecords = rawTree.split("\0").filter(Boolean).map((record) => {
    const tab = record.indexOf("\t");
    const [mode, , oid] = record.slice(0, tab).split(" ");
    return { name: record.slice(tab + 1), mode, oid };
  });
  const ignored = await exportIgnoredPaths(root, allRecords.map(({ name }) => name), isolated);
  return allRecords.filter(({ name }) => !ignored.has(name));
}

// Reject Unicode aliases, including directory prefixes, before accepting bytes.
// Archive names must still match Git exactly, without a normalization fallback.
function normalizedPaths(names) {
  const paths = new Map();
  const prefixes = new Map();
  for (const name of names) {
    const key = name.normalize("NFC");
    if (paths.has(key)) throw new Error(`Archive filename collision: ${name}`);
    paths.set(key, name);
    const segments = name.replace(/\/$/, "").split("/");
    for (let length = 1; length <= segments.length; length++) {
      const prefix = segments.slice(0, length).join("/");
      const normalized = prefix.normalize("NFC");
      if (prefixes.has(normalized) && prefixes.get(normalized) !== prefix) {
        throw new Error(`Archive filename collision: ${prefix}`);
      }
      prefixes.set(normalized, prefix);
    }
  }
  return paths;
}

function compareGitEntries(entries, records) {
  normalizedPaths(entries.map(entry => entry.path));
  normalizedPaths(records.map(({ name }) => name));
  const files = new Map(entries.filter(entry => !entry.path.endsWith("/"))
    .map(entry => [relativeArchivePath(entry.path), entry]));
  if (files.size !== records.length || records.some(({ name }) => !files.has(name))) {
    throw new Error("Archive file set differs from Git tree.");
  }
  const directories = new Set();
  for (const { name, mode } of records) {
    if (((files.get(name).mode & 0o111) !== 0) !== (mode === "100755")) {
      throw new Error(`Archive executable bit differs from Git mode: ${name}`);
    }
    const segments = (ARCHIVE_PREFIX + name).split("/");
    for (let length = 1; length < segments.length; length++) {
      directories.add(segments.slice(0, length).join("/") + "/");
    }
  }
  for (const entry of entries) {
    if (entry.path.endsWith("/") && !directories.has(entry.path)) {
      throw new Error(`Archive directory is not a prefix in Git tree: ${entry.path}`);
    }
  }
}

// Preserve Git tar headers/PAX records unchanged except the allowlisted paths
// and ignore-file bytes, omitting installer-only sources. Inputs have already
// passed the strict tar reader and Git blob comparison.
export function transformClientTar(tar, entries) {
  const files = new Map(entries.filter(entry => !entry.path.endsWith("/"))
    .map(entry => [relativeArchivePath(entry.path), entry.bytes]));
  const ignore = files.get(".gitignore"), sourceAppendix = files.get("client/gitignore.install.txt");
  if (!ignore || !sourceAppendix) throw new Error("Missing installer gitignore input.");
  if ([...files.keys()].some(name => name.startsWith(SKILL_DESTINATION))) {
    throw new Error("Packaged skill destination must not exist in the source tree.");
  }
  const keepsClientDirectory = [...files.keys()].some(name => name.startsWith("client/")
    && !name.startsWith("client/claude-skill/") && name !== "client/gitignore.install.txt");
  const appendix = Buffer.from(sourceAppendix.toString("utf8").split("\n").filter(line => !line.startsWith("#")).join("\n"));
  const chunks = [];
  let paxPath, paxHeader;
  for (let offset = 0; tar[offset];) {
    const header = Buffer.from(tar.subarray(offset, offset + 512));
    const size = parseInt(header.subarray(124, 136).toString("ascii"), 8);
    const end = offset + 512 + Math.ceil(size / 512) * 512;
    const headerName = header.subarray(0, 100).toString("utf8").replace(/\0[\s\S]*$/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0[\s\S]*$/, "");
    let bytes = tar.subarray(offset + 512, offset + 512 + size);
    if (header[156] === 120) {
      paxPath = tarPaxValue(bytes, "path");
      paxHeader = tar.subarray(offset, end);
      offset = end; continue;
    }
    const name = paxPath ?? ((prefix ? prefix + "/" : "") + headerName);
    const relative = name.slice(ARCHIVE_PREFIX.length);
    const transforms = relative.startsWith("client/claude-skill/") || relative === ".gitignore"
      || relative === "client/gitignore.install.txt";
    if (transforms && prefix) throw new Error("Transformed tar entry has a non-empty prefix.");
    const pendingHeader = paxHeader;
    paxPath = undefined; paxHeader = undefined;
    if (relative === "client/gitignore.install.txt") { offset = end; continue; }
    if (relative === "client/" && header[156] === 53 && !keepsClientDirectory) { offset = end; continue; }
    if (relative.startsWith("client/claude-skill/")) {
      // Destination folders are implicit, as in ZIP; extraction creates them.
      if (header[156] === 53) { offset = end; continue; }
      if (!relative.startsWith(SKILL_SOURCE)) throw new Error("Unexpected client skill source.");
      const destination = ARCHIVE_PREFIX + relative.replace(SKILL_SOURCE, SKILL_DESTINATION);
      if (Buffer.byteLength(destination) >= 100) throw new Error("Skill path exceeds tar header limit.");
      header.fill(0, 0, 100); header.write(destination, 0, "utf8");
    } else if (relative === ".gitignore") {
      header.fill(0, 0, 100); header.write(ARCHIVE_PREFIX + ".gitignore", 0, "utf8");
      bytes = Buffer.concat([ignore, ignore.at(-1) === 10 ? Buffer.alloc(0) : Buffer.from("\n"), appendix]);
      header.write(bytes.length.toString(8).padStart(11, "0") + "\0", 124, "ascii");
    } else {
      if (pendingHeader) chunks.push(pendingHeader);
      chunks.push(tar.subarray(offset, end)); offset = end; continue;
    }
    header.fill(32, 148, 156);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(sum.toString(8).padStart(7, "0") + "\0", 148, "ascii");
    chunks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
    offset = end;
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

async function writeVerifiedZip(root, entries, records, rawTree, destination, commit, isolated, visitBlob) {
  const files = entries && new Map(entries.filter(entry => !entry.path.endsWith("/"))
    .map(entry => [relativeArchivePath(entry.path), entry.bytes]));
  const objects = new Map(records.map(({ name, oid }) => [name, oid]));
  // Request and consume one object at a time. There is no aggregate stdout
  // buffer and only one blob body is held while writing each ZIP entry.
  const child = isolated.spawnGit(isolated.gitExecutable, [...isolated.args, "cat-file", "--batch"], {
    cwd: root, env: isolated.env, stdio: ["pipe", "pipe", "pipe"],
  });
  const completed = new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("close", (code) => resolve({ code }));
  });
  // Handle pipe errors even if the child exits between object requests.
  child.stdin.on("error", () => {});
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-65536); });
  const chunks = child.stdout[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  async function refill() {
    if (pending.length) return;
    const next = await chunks.next();
    if (next.done) throw new Error("Truncated Git blob batch.");
    pending = next.value;
  }
  async function readExactly(size) {
    const data = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      await refill();
      const length = Math.min(size - offset, pending.length);
      pending.copy(data, offset, 0, length);
      pending = pending.subarray(length);
      offset += length;
    }
    return data;
  }
  let releaseBytes = 0;
  async function readBlob(name) {
    const oid = objects.get(name);
    await new Promise((resolve, reject) => {
      child.stdin.write(oid + "\n", (error) => error ? reject(error) : resolve());
    });
    const header = [];
    while (header.length < 128) {
      const byte = (await readExactly(1))[0];
      if (byte === 10) break;
      header.push(byte);
    }
    const match = Buffer.from(header).toString("ascii").match(/^([0-9a-f]+) blob ([0-9]+)$/);
    const size = Number(match?.[2]);
    if (header.length === 128 || match?.[1] !== oid || !Number.isSafeInteger(size)) {
      throw new Error("Could not read Git blob batch.");
    }
    if (!files) {
      releaseBytes += size;
      if (releaseBytes > MAX_CLIENT_TAR_BYTES) throw new Error("Release archive too large.");
    }
    return { size, async read() {
      const data = await readExactly(size);
      if ((await readExactly(1))[0] !== 10) throw new Error("Invalid Git blob batch terminator.");
      if (files && !files.get(name).equals(data)) {
        throw new Error(`Archive bytes differ from Git blob: ${name}`);
      }
      if (visitBlob) await visitBlob(name, data);
      return data;
    } };
  }
  let finished = false;
  try {
    await writeClientZip(destination, readBlob, records.map(({ name }) => ARCHIVE_PREFIX + name), rawTree, commit);
    child.stdin.end();
    if (pending.length || !(await chunks.next()).done) throw new Error("Unexpected Git blob batch output.");
    const result = await completed;
    if (result.error) throw result.error;
    if (result.code !== 0) throw new Error(`Git blob batch failed: ${stderr}`);
    finished = true;
  } finally {
    if (!finished) child.kill();
    child.stdin.destroy();
    child.stdout.destroy();
    await completed;
  }
}

// Public snapshots already contain the mapped client layout. Export their own
// objects without the private-source transforms used by packageClient.
export async function buildReleaseZip({ root, commit, destination }, {
  platform = process.platform, env = process.env, execFileAsync: execute = execFileAsync, spawn: spawnGit = spawn,
  resolveGit = resolveGitExecutable,
} = {}) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("Invalid release commit.");
  const gitExecutable = resolveGit({ root, platform, env });
  const { assertReleaseGitRepository } = await import("./release-git.mjs");
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "board-release-zip-"));
  try {
    const base = isolatedGit("/dev/null", gitExecutable, execute, spawnGit);
    const isolated = { ...base, env: { ...base.env, GIT_NO_LAZY_FETCH: "1", GIT_GRAFT_FILE: "/dev/null" }, args: [...base.args,
      "-c", `attr.tree=${commit}`, "-c", "core.fsmonitor=false",
      "-c", `core.hooksPath=${temporary}`, "-c", "core.untrackedCache=false",
      "-c", "hook.reference-transaction.enabled=false", "-c", "log.showSignature=false", "-c", "commit.gpgsign=false",
    ] };
    delete isolated.env.DEVELOPER_DIR;
    delete isolated.env.TOOLCHAINS;
    // Exclude only our injected hook setting while inspecting repository config.
    const configArgs = isolated.args.filter((arg, index, args) => arg !== "hook.reference-transaction.enabled=false"
      && !(arg === "-c" && args[index + 1] === "hook.reference-transaction.enabled=false"));
    const run = (args, options = {}) => isolated.execute(gitExecutable, [...(args[0] === "config" ? configArgs : isolated.args), ...args], {
      cwd: root, env: isolated.env, encoding: "utf8", maxBuffer: MAX_GIT_OUTPUT_BYTES, ...options,
    });
    await assertReleaseGitRepository(root, run);
    // check-attr interprets stdin paths relative to cwd, even with attr.tree.
    root = (await run(["rev-parse", "--show-toplevel"])).stdout.replace(/\n$/, "");
    if (!path.isAbsolute(root)) throw new Error("Invalid Git repository root.");
    const attributes = (await run(["rev-parse", "--git-path", "info/attributes"])).stdout.trim();
    try {
      if ((await fs.lstat(path.resolve(root, attributes))).size !== 0) throw new Error("Non-empty Git info/attributes.");
    } catch (error) { if (error?.code !== "ENOENT") throw error; }
    const rawTree = new TextDecoder("utf-8", { fatal: true }).decode(
      (await run(["ls-tree", "--full-tree", "-r", "-z", commit], { encoding: "buffer" })).stdout);
    validateGitTree(rawTree);
    const records = await exportedGitRecords(root, rawTree, isolated);
    validateArchiveEntries(records.map(({ name }) => ARCHIVE_PREFIX + name));
    normalizedPaths(records.map(({ name }) => name));
    const contents = path.join(temporary, "contents");
    await fs.mkdir(contents, { mode: 0o700 });
    const zip = path.join(temporary, "board.zip");
    // Consume raw blobs only. No archive, index, worktree or filter driver is used.
    await writeVerifiedZip(root, null, records, rawTree, zip, commit, isolated, async (name, bytes) => {
      const target = path.join(contents, name);
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.writeFile(target, bytes, { flag: "wx", mode: 0o600 });
    });
    try { await validateClientArchiveContents(contents); }
    catch { throw new Error("Release ZIP privacy validation failed."); }
    // Exclusive publication: the caller decides whether an existing output is identical.
    await fs.copyFile(zip, destination, fs.constants.COPYFILE_EXCL);
    return { zip: destination, sha256: await sha256(zip) };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

export async function packageClient(options = {}) {
  const root = path.resolve(options.root ?? defaultRoot);
  const gitExecutable = resolveGitExecutable({ root });
  const { stdout: topLevelOutput } = await git(gitExecutable, root, ["rev-parse", "--show-toplevel"]);
  const [topLevel, realRoot] = await Promise.all([
    fs.realpath(topLevelOutput.trim()),
    fs.realpath(root),
  ]);
  if (topLevel !== realRoot) {
    throw new Error("Client packaging must run from the Campaign Council Git repository root.");
  }

  const { stdout: status } = await git(gitExecutable, root, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
  ]);
  if (status.trim()) {
    throw new Error("Client packaging requires a clean Git worktree so no approved change is omitted.");
  }
  await verifyCheckFiles(root);
  await verifyMacEntry(root);

  const [packageJson, packageLock, exampleEnv, exampleProfile, headResult, treeResult] = await Promise.all([
    fs.readFile(path.join(root, "package.json"), "utf8").then(JSON.parse),
    fs.readFile(path.join(root, "package-lock.json"), "utf8").then(JSON.parse),
    fs.readFile(path.join(root, ".env.example"), "utf8"),
    fs.readFile(path.join(root, "config", "client-profile.example.json"), "utf8").then(JSON.parse),
    git(gitExecutable, root, ["rev-parse", "--verify", "HEAD"]),
    git(gitExecutable, root, ["ls-tree", "-r", "-z", "HEAD"], { encoding: "buffer" }),
  ]);
  const version = validatePackageMetadata(packageJson, packageLock);
  validateInertExamples(exampleEnv, exampleProfile);
  // Refuse invalid UTF-8 instead of silently replacing Git filename bytes.
  const rawTree = new TextDecoder("utf-8", { fatal: true }).decode(treeResult.stdout);
  validateGitTree(rawTree);

  const { stdout: attributesPath } = await git(gitExecutable, root, ["rev-parse", "--git-path", "info/attributes"]);
  try {
    if ((await fs.stat(path.resolve(root, attributesPath.trim()))).size !== 0) {
      throw new Error("Refusing non-empty Git info/attributes.");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const commit = headResult.stdout.trim();
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
    throw new Error("Could not resolve a valid Git commit for client packaging.");
  }
  const { stdout: commitTimeOutput } = await git(gitExecutable, root, ["show", "-s", "--format=%ct", commit]);
  const commitTime = Number(commitTimeOutput.trim());
  if (!/^[0-9]+$/.test(commitTimeOutput.trim()) || !Number.isSafeInteger(commitTime)) {
    throw new Error("Could not resolve a valid Git commit time for client packaging.");
  }

  const dist = path.join(root, "dist");
  const outputDir = path.resolve(root, options.outputDir ?? "dist");
  const relativeOutput = path.relative(dist, outputDir);
  if ((relativeOutput === ".." || relativeOutput.startsWith(".." + path.sep)) || path.isAbsolute(relativeOutput)) {
    throw new Error("Client package output must be inside dist.");
  }
  await ensureRealDirectory(dist);
  let directory = dist;
  for (const segment of relativeOutput.split(path.sep).filter(Boolean)) {
    directory = path.join(directory, segment);
    await ensureRealDirectory(directory);
  }
  const temporaryDir = await fs.mkdtemp(path.join(outputDir, ".package-"));
  await fs.chmod(temporaryDir, 0o700);

  const basename = `campaign-council-client-${version}-${commit.slice(0, 12)}`;
  const finalArchive = path.join(outputDir, `${basename}.tar.gz`);
  const finalChecksum = path.join(outputDir, `${basename}.sha256`);
  const finalZip = path.join(outputDir, `${basename}.zip`);
  const finalZipChecksum = `${finalZip}.sha256`;
  const finalInfo = path.join(outputDir, `${basename}.info`);
  const temporaryInfo = path.join(temporaryDir, `${basename}.info`);
  const temporaryZip = path.join(temporaryDir, `${basename}.zip`);
  const temporaryZipChecksum = `${temporaryZip}.sha256`;
  const temporaryArchive = path.join(temporaryDir, `${basename}.tar.gz`);
  const temporaryTar = path.join(temporaryDir, `${basename}.tar`);
  const temporaryChecksum = path.join(temporaryDir, `${basename}.sha256`);

  try {
    const emptyFile = path.join(temporaryDir, "empty-git-config");
    await fs.writeFile(emptyFile, "", { mode: 0o600, flag: "wx" });
    const isolated = isolatedGit(emptyFile, gitExecutable);
    await execFileAsync(
      gitExecutable,
      [
        ...isolated.args,
        "archive",
        "--format=tar",
        `--prefix=${ARCHIVE_PREFIX}`,
        `--output=${temporaryTar}`,
        "HEAD",
      ],
      { cwd: root, encoding: "utf8", maxBuffer: MAX_GIT_OUTPUT_BYTES, env: isolated.env },
    );
    await fs.chmod(temporaryTar, 0o600);
    // tar.gz bytes are reproducible only with the same Node build.
    // The release ceremony compares the stored ZIP, independent of zlib.
    await pipeline(
      createReadStream(temporaryTar),
      createGzip({ level: zlibConstants.Z_BEST_COMPRESSION }),
      createWriteStream(temporaryArchive, { flags: "wx", mode: 0o600 }),
    );
    const gzipFile = await fs.open(temporaryArchive, "r+");
    try {
      await gzipFile.write(CLIENT_GZIP_HEADER, 0, 10, 0);
    } finally {
      await gzipFile.close();
    }
    await fs.unlink(temporaryTar);

    let entries = await readClientTarGzFile(temporaryArchive, commit, commitTime);
    const names = entries.map(entry => entry.path);
    validateArchiveEntries(names, true);
    const records = await exportedGitRecords(root, rawTree, isolated);
    validateArchiveEntries(records.map(({ name }) => ARCHIVE_PREFIX + name), true);
    compareGitEntries(entries, records);
    // Verify every original byte against Git before applying the allowed archive transforms.
    await writeVerifiedZip(root, entries, records, rawTree, temporaryZip, commit, isolated);
    await fs.unlink(temporaryZip);
    const transformedTar = transformClientTar(gunzipSync(await fs.readFile(temporaryArchive)), entries);
    const tarDigest = crypto.createHash("sha256").update(transformedTar).digest("hex");
    const compressed = gzipSync(transformedTar, { level: zlibConstants.Z_BEST_COMPRESSION });
    CLIENT_GZIP_HEADER.copy(compressed);
    await fs.writeFile(temporaryArchive, compressed);
    entries = readClientTarGz(compressed, commit, commitTime);
    validateArchiveEntries(entries.map(entry => entry.path));
    const packagedFiles = entries.filter(entry => !entry.path.endsWith("/"));
    const packagedTree = packagedFiles.map(entry => `${entry.mode & 0o111 ? "100755" : "100644"} blob 0\t${relativeArchivePath(entry.path)}\0`).join("");
    validateGitTree(packagedTree);
    if (packagedFiles.some(entry => relativeArchivePath(entry.path).startsWith("client/claude-skill/"))) {
      throw new Error("Unmapped client skill source in archive.");
    }

    const extractedDirectory = path.join(temporaryDir, "contents");
    await fs.mkdir(extractedDirectory, { mode: 0o700 });
    // Every path and type is checked before any entry reaches the filesystem.
    // Keep scanner permissions private even for executable Git blobs.
    for (const entry of entries) {
      const target = path.join(extractedDirectory, entry.path);
      if (entry.path.endsWith("/")) await fs.mkdir(target, { recursive: true, mode: 0o700 });
      else {
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await fs.writeFile(target, entry.bytes, { flag: "wx", mode: 0o600 });
      }
    }
    await validateClientArchiveContents(path.join(extractedDirectory, "campaign-council"));

    const packagedBytes = new Map(packagedFiles.map(entry => [relativeArchivePath(entry.path), entry.bytes]));
    await writeClientZip(temporaryZip, async name => {
      const data = packagedBytes.get(name);
      return { size: data.length, read: async () => data };
    }, packagedFiles.map(entry => entry.path), packagedTree, commit);
    await fs.writeFile(temporaryZipChecksum,
      `${await sha256(temporaryZip)}  ${path.basename(finalZip)}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" });
    const digest = await sha256(temporaryArchive);
    await fs.writeFile(
      temporaryChecksum,
      `${digest}  ${path.basename(finalArchive)}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    await fs.writeFile(temporaryInfo, `# tar ${tarDigest}\n# zlib ${process.versions.zlib}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" });
    await Promise.all([
      assertSafeReplaceTarget(finalArchive),
      assertSafeReplaceTarget(finalChecksum),
      assertSafeReplaceTarget(finalZip),
      assertSafeReplaceTarget(finalZipChecksum),
      assertSafeReplaceTarget(finalInfo),
    ]);
    await fs.rename(temporaryArchive, finalArchive);
    await fs.rename(temporaryChecksum, finalChecksum);
    await fs.rename(temporaryZip, finalZip);
    await fs.rename(temporaryZipChecksum, finalZipChecksum);
    await fs.rename(temporaryInfo, finalInfo);
    return Object.freeze({ archive: finalArchive, checksum: finalChecksum, zip: finalZip, zipChecksum: finalZipChecksum, commit });
  } finally {
    await fs.rm(temporaryDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  try {
    const result = await packageClient();
    process.stdout.write(`${result.archive}\n${result.checksum}\n${result.zip}\n${result.zipChecksum}\n`);
  } catch (error) {
    process.stderr.write(`Client packaging failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
