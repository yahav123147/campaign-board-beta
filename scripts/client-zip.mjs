import fs from "node:fs/promises";
import { createHash } from "node:crypto";

const prefix = "campaign-council/";
const limit = 0xffffffff;
const hash = (data) => createHash("sha256").update(data).digest("hex");
const byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});
export function crc32(data) {
  let crc = 0xffffffff;
  for (const value of data) crc = (crc >>> 8) ^ crcTable[(crc ^ value) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}
function classicSize(size) {
  if (size >= limit) throw new Error("Client ZIP requires ZIP64; size limit exceeded.");
}

// readBlob returns a size and a deferred read, so ZIP64 is refused before
// allocating or consuming the object body. Names and modes come only from Git.
export async function writeClientZip(destination, readBlob, entries, rawTree, commit) {
  const modes = new Map(rawTree.split("\0").filter(Boolean).map((record) => {
    const tab = record.indexOf("\t");
    return [record.slice(tab + 1), parseInt(record.slice(0, 6), 8)];
  }));
  const names = entries.filter((entry) => !entry.endsWith("/")).map((entry) => entry.slice(prefix.length));
  if (names.some((name) => name.split("/")[0].toLowerCase() === "manifest.sha256")) throw new Error("MANIFEST.sha256 is reserved for the generated ZIP manifest.");
  names.sort(byteOrder);
  if (names.length + 1 >= 65535) throw new Error("Client ZIP cannot contain 65535 entries or more.");
  const read = async (name) => {
    if (!modes.has(name)) throw new Error(`Invalid ZIP source: ${name}`);
    const blob = await readBlob(name);
    classicSize(blob.size);
    return blob.read();
  };
  let manifest = `# commit ${commit}\n`;
  names.push("MANIFEST.sha256");
  const output = await fs.open(destination, "wx", 0o600);
  const central = [];
  let offset = 0;
  try {
    for (const name of names) {
      const data = name === "MANIFEST.sha256" ? Buffer.from(manifest) : await read(name);
      if (name !== "MANIFEST.sha256") manifest += `${hash(data)}  ${name}\n`;
      const filename = Buffer.from(prefix + name);
      if (filename.length > 65535) throw new Error("ZIP filename is too long.");
      const method = 0;
      const payload = data;
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(/[^\x00-\x7f]/.test(name) ? 0x800 : 0, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(33, 12); // 1980-01-01, midnight
      local.writeUInt32LE(crc32(data), 14);
      local.writeUInt32LE(payload.length, 18);
      local.writeUInt32LE(data.length, 22);
      local.writeUInt16LE(filename.length, 26);
      const directory = Buffer.alloc(46);
      directory.writeUInt32LE(0x02014b50, 0);
      directory.writeUInt16LE((3 << 8) | 20, 4);
      local.copy(directory, 6, 4, 30);
      directory.writeUInt32LE(((modes.get(name) ?? 0o100644) << 16) >>> 0, 38);
      directory.writeUInt32LE(offset, 42);
      central.push(directory, filename);
      offset += local.length + filename.length + payload.length;
      classicSize(offset);
      await output.writeFile(Buffer.concat([local, filename, payload]));
    }
    const directory = Buffer.concat(central);
    classicSize(offset + directory.length);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(names.length, 8);
    end.writeUInt16LE(names.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    await output.writeFile(Buffer.concat([directory, end]));
  } finally {
    await output.close();
  }
}
