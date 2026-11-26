import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createGzip, gzipSync, gunzipSync } from "node:zlib";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readClientTarGz, readClientTarGzFile } from "@/scripts/package-client.mjs";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

function checksum(header: Buffer) {
  header.fill(32, 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(sum.toString(8).padStart(7, "0") + "\0", 148, "ascii");
}

const paxHeaderName = "a".repeat(40) + ".paxheader";
const paxDataName = "a".repeat(40) + ".data";
const privacyMarker = ["marker", "Users", "someone"].join("/");

function member(name: string, type = "0", bytes = Buffer.from("hello\n"), prefix = "") {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write(type === "g" || type === "x" ? "0000666\0" : "0000644\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(bytes.length.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.write(type, 156, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  header.write("root", 265, "ascii");
  header.write("root", 297, "ascii");
  header.write("0000000\0", 329, "ascii");
  header.write("0000000\0", 337, "ascii");
  header.write(prefix, 345, 155, "utf8");
  checksum(header);
  return Buffer.concat([header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512)]);
}

function pax(key: string, value: string) {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length) {
    length = String(length).length + Buffer.byteLength(body);
  }
  return Buffer.from(`${length}${body}`);
}

function gzip(bytes: Buffer) {
  const compressed = gzipSync(bytes, { level: 9 });
  // Match the packager's platform-independent gzip header.
  Buffer.from("1f8b08000000000002ff", "hex").copy(compressed);
  return compressed;
}
const archive = (...members: Buffer[]) => gzip(Buffer.concat([...members, Buffer.alloc(1024)]));

describe("in-process Git tar.gz reader", () => {
  it("reads git archive ASCII, UTF-8, long paths, directories, and executable modes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "client-tar-"));
    roots.push(root);
    const files = new Map([
      ["ascii.txt", Buffer.from("plain\n")],
      ["שלום.txt", Buffer.from("שלום\n")],
      ["x".repeat(120) + ".txt", Buffer.from([0, 255, 1, 128])],
      ["nested/run.sh", Buffer.from("#!/bin/sh\nexit 0\n")],
      ["empty.txt", Buffer.alloc(0)],
    ]);
    for (const [name, bytes] of files) {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), bytes);
    }
    const git = (args: string[]) => execFileAsync("git", args, { cwd: root, encoding: "buffer" });
    await git(["init", "-q"]);
    await git(["-c", "core.autocrlf=false", "add", "."]);
    await git(["update-index", "--chmod=+x", "nested/run.sh"]);
    await git(["-c", "user.name=Tar Test", "-c", "user.email=tar@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"]);
    const { stdout } = await git(["-c", "tar.umask=0022", "archive", "--format=tar", "--prefix=campaign-council/", "HEAD"]);
    const { stdout: commitTime } = await git(["show", "-s", "--format=%ct", "HEAD"]);
    let expectedDataName: string | undefined;
    for (let offset = 0; stdout[offset];) {
      const header = stdout.subarray(offset, offset + 512);
      expect(header.subarray(265, 297).toString().replace(/\0+$/, "")).toBe("root");
      expect(header.subarray(297, 329).toString().replace(/\0+$/, "")).toBe("root");
      const headerName = header.subarray(0, 100).toString().replace(/\0+$/, "");
      for (const [start, length] of [[100, 8], [108, 8], [116, 8], [124, 12], [136, 12], [148, 8], [329, 8], [337, 8]]) {
        const field = header.subarray(start, start + length).toString();
        expect(field).toBe(parseInt(field, 8).toString(8).padStart(length - 1, "0") + "\0");
      }
      if (expectedDataName !== undefined) {
        expect(headerName).toBe(expectedDataName);
        expect(header.subarray(345, 500)).toEqual(Buffer.alloc(155));
        expectedDataName = undefined;
      }
      if (header[156] === 103 || header[156] === 120) {
        expect(header.subarray(100, 108).toString()).toBe("0000666\0");
        expect(header.subarray(345, 500)).toEqual(Buffer.alloc(155));
      }
      if (header[156] === 103) expect(headerName).toBe("pax_global_header");
      if (header[156] === 120) {
        expect(headerName).toMatch(/^[0-9a-f]{40}\.paxheader$/);
        expectedDataName = headerName.replace(/\.paxheader$/, ".data");
      }
      expect(parseInt(header.subarray(136, 148).toString(), 8)).toBe(Number(commitTime.toString().trim()));
      offset += 512 + Math.ceil(parseInt(header.subarray(124, 136).toString(), 8) / 512) * 512;
    }
    const entries = readClientTarGz(gzip(stdout), undefined, Number(commitTime.toString().trim()));
    expect(entries).toHaveLength(files.size + 2);
    for (const [name, bytes] of files) {
      expect(entries).toContainEqual({ path: `campaign-council/${name}`, mode: name.endsWith(".sh") ? 0o755 : 0o644, bytes });
    }
    for (const name of ["campaign-council/", "campaign-council/nested/"]) {
      expect(entries).toContainEqual({ path: name, mode: 0o755, bytes: Buffer.alloc(0) });
    }
  });

  it("joins ustar prefixes and applies a UTF-8 PAX path only to the next member", () => {
    const name = "campaign-council/" + "שלום".repeat(30) + ".txt";
    expect(readClientTarGz(archive(
      member("pax_global_header", "g", pax("comment", "a".repeat(40))),
      member(paxHeaderName, "x", pax("path", name)),
      member(paxDataName),
      member("next.txt", "0", Buffer.alloc(0), "campaign-council"),
    ))).toEqual([
      { path: name, mode: 0o644, bytes: Buffer.from("hello\n") },
      { path: "campaign-council/next.txt", mode: 0o644, bytes: Buffer.alloc(0) },
    ]);
  });

  it.each(["1", "2", "3", "4", "6", "7", "L", "K", "S", "Z", "\0"])("refuses unsupported typeflag %j", type => {
    expect(() => readClientTarGz(archive(member("file", type)))).toThrow(/typeflag/);
  });

  it.each(["../escape", "safe/../escape", "/absolute", "C:/absolute", "C:relative", "\\\\server\\share", "safe\\..\\escape", "a//b", "./file", "a\0b", "a\nb"])("refuses unsafe header and PAX path %j", name => {
    // Embedded NUL is a string terminator in ustar, but not in a PAX value.
    if (!name.includes("\0")) expect(() => readClientTarGz(archive(member(name)))).toThrow(/path/);
    expect(() => readClientTarGz(archive(member(paxHeaderName, "x", pax("path", name)), member("safe")))).toThrow(/path/);
  });

  it("refuses unsafe ustar prefixes even when the name is safe", () => {
    expect(() => readClientTarGz(archive(member("file", "0", Buffer.alloc(0), "../outside")))).toThrow(/path/);
  });

  it("refuses a bad header checksum", () => {
    const entry = member("file");
    entry[0] ^= 1;
    expect(() => readClientTarGz(archive(entry))).toThrow(/checksum/);
  });

  const headerFields = [
    ["name", 0, 100], ["mode", 100, 108], ["uid", 108, 116],
    ["gid", 116, 124], ["size", 124, 136], ["mtime", 136, 148],
    ["checksum", 148, 156], ["typeflag", 156, 157], ["linkname", 157, 257],
    ["magic", 257, 263], ["version", 263, 265], ["uname", 265, 297],
    ["gname", 297, 329], ["devmajor", 329, 337], ["devminor", 337, 345],
    ["prefix", 345, 500], ["reserved", 500, 512],
  ] as const;

  it.each(headerFields)("refuses hidden or invalid bytes in header field %s with a valid checksum", (label, start, end) => {
    for (const type of ["0", "5", "g", "x"]) {
      const body = type === "g" ? pax("comment", "a".repeat(40))
        : type === "x" ? pax("path", "file") : Buffer.alloc(0);
      const entry = member(type === "g" ? "pax_global_header" : type === "x" ? paxHeaderName : type === "5" ? "dir/" : "file", type, body);
      if (label !== "checksum") {
        entry[end - 1] = 0x58;
        checksum(entry.subarray(0, 512));
      } else {
        // The checksum value before its NUL remains correct.
        entry[end - 1] = 0x58;
      }
      expect(() => readClientTarGz(archive(entry, member("next"))), `${type}: ${label} at ${start}`)
        .toThrow(/tar.*(header|mode|uid|gid|size|mtime|checksum|typeflag|link|format|uname|gname|devmajor|devminor)/i);
    }
  });

  it.each([
    ["uname", 265, "0", "file"],
    ["gname", 297, "0", "file"],
    ["global header name", 0, "g", "pax_global_header"],
    ["PAX header name", 0, "x", paxHeaderName],
  ] as const)("refuses a privacy marker in %s with a valid checksum", (_label, start, type, name) => {
    const body = type === "g" ? pax("comment", "a".repeat(40))
      : type === "x" ? pax("path", "file") : Buffer.from("hello\n");
    const entry = member(name, type, body);
    expect(readClientTarGz(archive(entry, member(paxDataName)))).toHaveLength(type === "0" ? 2 : 1);
    entry.fill(0, start, start + (start === 0 ? 100 : 32));
    entry.write(privacyMarker, start, "ascii");
    checksum(entry.subarray(0, 512));
    expect(() => readClientTarGz(archive(entry, member(paxDataName)))).toThrow(/uname|gname|header/);
  });

  it.each([["uid", 108], ["gid", 116], ["devmajor", 329], ["devminor", 337]] as const)(
    "refuses a nonzero octal %s even with a valid checksum", (label, start) => {
      const entry = member("file");
      entry.write("0000001\0", start, "ascii");
      checksum(entry.subarray(0, 512));
      expect(() => readClientTarGz(archive(entry))).toThrow(new RegExp(label));
    },
  );

  it.each([40, 64])("requires matching %i-hex PAX header and data names with empty prefixes", length => {
    const hex = "a".repeat(length);
    const extended = member(`${hex}.paxheader`, "x", pax("path", "file"));
    const data = member(`${hex}.data`);
    expect(readClientTarGz(archive(extended, data))).toHaveLength(1);
    for (const [name, prefix] of [[privacyMarker, ""], [`${hex}.data`, privacyMarker], [`${"b".repeat(length)}.data`, ""]]) {
      const changed = member(name, "0", Buffer.from(privacyMarker), prefix);
      expect(() => readClientTarGz(archive(extended, changed))).toThrow(/PAX.*(name|prefix)/i);
    }
  });

  it.each(["g", "x"])("refuses a privacy marker in the %s header prefix with a valid checksum", type => {
    const entry = member(type === "g" ? "pax_global_header" : paxHeaderName, type,
      pax(type === "g" ? "comment" : "path", type === "g" ? "a".repeat(40) : "file"), privacyMarker);
    expect(() => readClientTarGz(archive(entry, member(paxDataName)))).toThrow(/PAX.*(name|prefix)/i);
  });

  it.each(["g", "x"])("refuses a non-Git mode in the %s header with a valid checksum and privacy marker", type => {
    const entry = member(type === "g" ? "pax_global_header" : paxHeaderName, type,
      pax(type === "g" ? "comment" : "path", type === "g" ? "a".repeat(40) : "file"));
    const data = member(paxDataName, "0", Buffer.from(privacyMarker));
    expect(readClientTarGz(archive(entry, data))).toHaveLength(1);
    entry.write("0000644\0", 100, "ascii");
    checksum(entry.subarray(0, 512));
    expect(() => readClientTarGz(archive(entry, data))).toThrow(/PAX.*mode/i);
  });

  it("requires the global mtime to equal the independently supplied Git commit time", () => {
    const commit = "a".repeat(40);
    const global = member("pax_global_header", "g", pax("comment", commit));
    const data = member("file", "0", Buffer.from(privacyMarker));
    expect(readClientTarGz(archive(global, data), commit, 0)).toHaveLength(1);
    // Change every mtime together so agreement with the global header cannot hide it.
    for (const entry of [global, data]) {
      entry.write("00000000001\0", 136, "ascii");
      checksum(entry.subarray(0, 512));
    }
    expect(() => readClientTarGz(archive(global, data), commit, 0)).toThrow(/mtime.*Git commit/i);
  });

  it.each([["mode", 100, 8], ["size", 124, 12], ["mtime", 136, 12], ["checksum", 148, 8]] as const)(
    "refuses alternate octal encodings of %s with valid checksums and a privacy marker", (_label, start, length) => {
      for (const layout of ["leading space", "trailing space", "short NUL", "traditional checksum"]) {
        const entry = member("file", "0", Buffer.from(privacyMarker));
        expect(readClientTarGz(archive(entry))).toHaveLength(1);
        const field = entry.subarray(start, start + length);
        const value = parseInt(field.toString(), 8);
        if (layout === "leading space") field[0] = 32;
        if (layout === "trailing space") field[length - 1] = 32;
        if (layout === "short NUL") {
          field.fill(0);
          field.write(value.toString(8), "ascii");
        }
        if (layout === "traditional checksum") field.write(value.toString(8).padStart(length - 2, "0") + "\0 ", "ascii");
        if (start !== 148) checksum(entry.subarray(0, 512));
        const sum = entry.subarray(0, 512).reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
        expect(parseInt(entry.subarray(148, 156).toString(), 8)).toBe(sum);
        expect(() => readClientTarGz(archive(entry)), layout).toThrow(/Noncanonical tar header/);
      }
    },
  );

  it("refuses alternate DEFLATE encoding with valid checksums and a privacy marker", () => {
    const tar = Buffer.concat([member("file", "0", Buffer.from(privacyMarker)), Buffer.alloc(1024)]);
    const compressed = gzipSync(tar, { level: 0 });
    Buffer.from("1f8b08000000000002ff", "hex").copy(compressed);
    expect(gunzipSync(compressed)).toEqual(tar);
    expect(compressed).not.toEqual(gzip(tar));
    expect(() => readClientTarGz(compressed)).toThrow(/Noncanonical client gzip/);
  });

  it("refuses a privacy marker encoded in ignored DEFLATE bits with valid checksums", () => {
    const compressed = archive(member("file"));
    // Each empty stored block hides one nibble in its ignored alignment bits.
    const blocks = [...Buffer.from(privacyMarker)].flatMap(byte => [byte >> 4, byte & 15])
      .map(nibble => Buffer.from([nibble << 3, 0, 0, 255, 255]));
    const changed = Buffer.concat([compressed.subarray(0, 10), ...blocks, compressed.subarray(10)]);
    expect(gunzipSync(changed)).toEqual(gunzipSync(compressed));
    expect(() => readClientTarGz(changed)).toThrow(/Noncanonical client gzip/);
  });

  it.each([["uname", 265], ["gname", 297]] as const)("requires root for %s and zero padding", (label, start) => {
    expect(readClientTarGz(archive(member("file")))).toHaveLength(1);
    for (const type of ["0", "5", "g", "x"]) {
      for (const value of ["", "archive user", "a".repeat(31), privacyMarker, "root\0hidden", "bad\nname", "bad\tname", "\x7f", "\xff", "a".repeat(32)]) {
        const entry = member(type === "g" ? "pax_global_header" : type === "x" ? paxHeaderName : type === "5" ? "dir/" : "file", type,
          type === "g" ? pax("comment", "a".repeat(40)) : type === "x" ? pax("path", "file") : Buffer.alloc(0));
        entry.fill(0, start, start + 32);
        entry.write(value, start, "latin1");
        checksum(entry.subarray(0, 512));
        expect(() => readClientTarGz(archive(entry, member(paxDataName, "0", Buffer.from(privacyMarker))))).toThrow(new RegExp(`header|${label}`));
      }
    }
  });

  it.each(["0", "5", "x"])("refuses an mtime different from the global header for type %s", type => {
    const global = member("pax_global_header", "g", pax("comment", "a".repeat(40)));
    const entry = member(type === "x" ? paxHeaderName : type === "5" ? "dir/" : "file", type,
      type === "x" ? pax("path", "file") : Buffer.alloc(0));
    entry.write("00000000001\0", 136, "ascii");
    checksum(entry.subarray(0, 512));
    expect(() => readClientTarGz(archive(global, entry, member("next")))).toThrow(/mtime/);
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])("requires exact packager gzip header byte %i", index => {
    const compressed = archive(member("file"));
    compressed[index] ^= 1;
    expect(() => readClientTarGz(compressed)).toThrow(/gzip header/i);
  });

  it.each([
    ["comment", 0x10, Buffer.from("private comment\0")],
    ["extra field", 0x04, Buffer.from([6, 0, 65, 66, 2, 0, 88, 89])],
    ["filename", 0x08, Buffer.from("private.txt\0")],
  ] as const)("refuses a gzip %s", (_label, flag, metadata) => {
    const compressed = archive(member("file"));
    compressed[3] = flag;
    const changed = Buffer.concat([compressed.subarray(0, 10), metadata, compressed.subarray(10)]);
    expect(() => readClientTarGz(changed)).toThrow(/gzip header/i);
  });

  it.each([0, 1024])("refuses a second gzip member even with only %i zero bytes", size => {
    expect(() => readClientTarGz(Buffer.concat([archive(member("file")), gzip(Buffer.alloc(size))]))).toThrow(/single.*member|trailing/i);
  });

  it.each([Buffer.from([0]), Buffer.alloc(512), Buffer.from("\0private trailing data"), Buffer.from("private")])(
    "refuses trailing compressed bytes %j", bytes => {
      expect(() => readClientTarGz(Buffer.concat([archive(member("file")), bytes]))).toThrow(/single.*member|trailing/i);
    },
  );

  it.each([8, 4])("refuses a corrupt gzip trailer field %i bytes from the end", distance => {
    const compressed = archive(member("file"));
    compressed[compressed.length - distance] ^= 1;
    expect(() => readClientTarGz(compressed)).toThrow(/gzip.*(checksum|size)|incorrect.*check/i);
  });

  it("refuses compressed input above 64 MiB before decompressing", () => {
    expect(() => readClientTarGz(Buffer.alloc(64 * 1024 * 1024 + 1))).toThrow(/Compressed.*67108864-byte limit/);
  });

  it("reads a file into one stat-sized buffer with one read", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "client-targz-"));
    roots.push(root);
    const filename = path.join(root, "client.tar.gz");
    const compressed = archive(member("file"));
    await fs.writeFile(filename, compressed);
    const handle = await fs.open(filename, "r");
    vi.spyOn(fs, "open").mockResolvedValueOnce(handle);
    const read = vi.spyOn(handle, "read");
    expect(await readClientTarGzFile(filename)).toEqual(readClientTarGz(compressed));
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][0]).toHaveLength(compressed.length);
  });

  it("refuses an oversized compressed file before reading it", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "client-targz-"));
    roots.push(root);
    const filename = path.join(root, "client.tar.gz");
    await fs.writeFile(filename, "");
    await fs.truncate(filename, 64 * 1024 * 1024 + 1);
    const handle = await fs.open(filename, "r");
    vi.spyOn(fs, "open").mockResolvedValueOnce(handle);
    const read = vi.spyOn(handle, "read");
    const close = vi.spyOn(handle, "close");
    await expect(readClientTarGzFile(filename)).rejects.toThrow(/Compressed.*67108864-byte limit/);
    expect(read).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([-1, 1])("refuses a file changing size by %i after stat", async change => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "client-targz-"));
    roots.push(root);
    const filename = path.join(root, "client.tar.gz");
    const compressed = archive(member("file"));
    await fs.writeFile(filename, compressed);
    const handle = await fs.open(filename, "r");
    const stat = handle.stat.bind(handle);
    vi.spyOn(handle, "stat").mockImplementationOnce(async () => {
      const original = await stat();
      await fs.truncate(filename, compressed.length + change);
      return original;
    });
    vi.spyOn(fs, "open").mockResolvedValueOnce(handle);
    const close = vi.spyOn(handle, "close");
    await expect(readClientTarGzFile(filename)).rejects.toThrow(/changed|short read/i);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("refuses a small single-member gzip expanding beyond the 512 MiB tar limit", async () => {
    // Stream a single member without allocating a 513 MiB input buffer.
    const chunks: Buffer[] = [];
    const stream = Readable.from(Array(513).fill(Buffer.alloc(1024 * 1024))).pipe(createGzip({ level: 9 }));
    for await (const chunk of stream) chunks.push(chunk);
    const compressed = Buffer.concat(chunks);
    compressed[9] = 0xff;
    expect(compressed.length).toBeLessThan(1024 * 1024);
    expect(() => readClientTarGz(compressed)).toThrow(/tar.*exceeds.*limit/i);
  }, 30_000);

  it.each(["0", "x", "g"])("refuses nonzero padding in member type %s", type => {
    const body = type === "x" ? pax("path", "file")
      : type === "g" ? pax("comment", "a".repeat(40)) : Buffer.from("hello\n");
    for (const position of [512 + body.length, 1023]) {
      const entry = member(type === "g" ? "pax_global_header" : type === "x" ? paxHeaderName : "padded", type, body);
      entry[position] = 1;
      expect(() => readClientTarGz(archive(entry, member("file")))).toThrow(/padding/i);
    }
  });

  it("allows zero trailing blocks but refuses hidden bytes after both terminator blocks", () => {
    const tar = Buffer.concat([member("file"), Buffer.alloc(2048)]);
    expect(readClientTarGz(gzip(tar))).toHaveLength(1);
    tar[tar.length - 1] = 1;
    expect(() => readClientTarGz(gzip(tar))).toThrow(/terminator/);
  });

  it("requires the global PAX comment to match the packaged commit", () => {
    const commit = "a".repeat(40);
    const compressed = archive(member("pax_global_header", "g", pax("comment", commit)), member("file"));
    expect(readClientTarGz(compressed, commit)).toHaveLength(1);
    expect(() => readClientTarGz(compressed, "b".repeat(40))).toThrow(/commit/i);
    expect(() => readClientTarGz(archive(member("file")), commit)).toThrow(/commit/i);
  });

  it.each(["mode", "size", "checksum"])("refuses whitespace in octal %s", field => {
    const start = field === "mode" ? 100 : field === "size" ? 124 : 148;
    for (const whitespace of [" ", "\t", "\n"]) {
      const entry = member("file");
      entry[start] = whitespace.charCodeAt(0);
      if (field !== "checksum") checksum(entry.subarray(0, 512));
      // Checksum's first digit is zero, so replacing it preserves its value.
      const read = () => readClientTarGz(archive(entry));
      expect(read).toThrow(new RegExp(`header|Invalid tar ${field}`));
    }
  });

  it("refuses mode above 0o777 with a valid checksum", () => {
    const entry = member("file");
    entry.write("0001000\0", 100, "ascii");
    checksum(entry.subarray(0, 512));
    expect(() => readClientTarGz(archive(entry))).toThrow(/mode/);
  });

  it("refuses a huge octal size with a valid checksum", () => {
    const entry = member("file");
    entry.write("77777777777\0", 124, "ascii");
    checksum(entry.subarray(0, 512));
    expect(() => readClientTarGz(archive(entry))).toThrow(/Truncated tar body/);
  });

  it("refuses a global header that is not first or appears twice", () => {
    const global = member("pax_global_header", "g", pax("comment", "a".repeat(40)));
    expect(() => readClientTarGz(archive(member("file"), global))).toThrow(/global header/);
    expect(() => readClientTarGz(archive(global, global, member("file")))).toThrow(/global header/);
  });

  it("refuses a directory with data and a regular file ending in a slash", () => {
    expect(() => readClientTarGz(archive(member("dir/", "5")))).toThrow(/file or directory/);
    expect(() => readClientTarGz(archive(member("file/")))).toThrow(/file or directory/);
  });

  it.each([0, 100, 512, 515, 1023, 1024, 1536, 2047])("refuses an archive truncated to %i bytes", length => {
    const tar = Buffer.concat([member("file"), Buffer.alloc(1024)]);
    expect(() => readClientTarGz(gzip(tar.subarray(0, length)))).toThrow(/truncated/i);
  });

  it("refuses truncated gzip data and data after the tar terminator", () => {
    const compressed = archive(member("file"));
    expect(() => readClientTarGz(compressed.subarray(0, compressed.length - 8))).toThrow();
    expect(() => readClientTarGz(archive(Buffer.alloc(1024), member("file")))).toThrow(/terminator/);
  });

  it.each([
    ["x", pax("linkpath", "target")],
    ["x", Buffer.from("999 path=file\n")],
    ["x", Buffer.from("13 path=file!")],
    ["x", Buffer.concat([pax("path", "a"), pax("path", "b")])],
    ["g", pax("path", "file")],
    ["g", pax("comment", "not-a-commit")],
  ] as const)("refuses malformed or unsupported PAX %s %j", (type, bytes) => {
    expect(() => readClientTarGz(archive(member(type === "g" ? "pax_global_header" : paxHeaderName, type, bytes), member("file")))).toThrow(/PAX/);
  });

  it("refuses dangling and stacked PAX paths", () => {
    const extended = member(paxHeaderName, "x", pax("path", "file"));
    expect(() => readClientTarGz(archive(extended))).toThrow(/PAX/);
    expect(() => readClientTarGz(archive(extended, extended, member("file")))).toThrow(/PAX/);
  });

  it("refuses invalid UTF-8 names", () => {
    const entry = member("file");
    entry[0] = 0xff;
    checksum(entry.subarray(0, 512));
    expect(() => readClientTarGz(archive(entry))).toThrow();
    expect(() => readClientTarGz(archive(member(paxHeaderName, "x", Buffer.from([49, 49, 32, 112, 97, 116, 104, 61, 255, 120, 10])), member("file")))).toThrow();
  });

  it.each(["format", "size", "link", "directory"])("refuses invalid %s fields", field => {
    const entry = member(field === "directory" ? "dir/" : "file", field === "directory" ? "5" : "0");
    if (field === "format") entry.write("other", 257, "ascii");
    if (field === "size") entry[124] = 0x80;
    if (field === "link") entry.write("target", 157, "ascii");
    checksum(entry.subarray(0, 512));
    expect(() => readClientTarGz(archive(entry))).toThrow(/format|size|link|directory/);
  });
});
