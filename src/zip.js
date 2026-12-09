// A ZIP of several files, streamed as it's written. Files are stored as they are (no
// compression): videos are already compressed, so squeezing them again only costs time.
// Classic ZIP (not ZIP64), so the whole archive must stay under 4 GB; zipSize() says how big
// it will be before anything is sent.
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import zlib from "node:zlib";

export const ZIP_LIMIT = 0xffffffff - 1024 * 1024;

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
// zlib.crc32 where Node has it (20.15+), else the same sum in JS.
const crc32 = zlib.crc32
  ? (buf, prev) => zlib.crc32(buf, prev)
  : (buf, prev = 0) => {
      let c = ~prev >>> 0;
      for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
      return ~c >>> 0;
    };

function dosTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

// Total bytes of the archive for these entries ({ name, size }), headers included.
export function zipSize(entries) {
  let n = 22;
  for (const e of entries) {
    const name = Buffer.byteLength(e.name);
    n += 30 + name + e.size + 16 + 46 + name;
  }
  return n;
}

// Writes the archive to `out` (a writable stream, e.g. an HTTP response).
// entries: [{ name, file, size, mtime }]
export async function writeZip(out, entries) {
  let offset = 0;
  const central = [];
  const write = (buf) =>
    new Promise((resolve, reject) => {
      if (out.destroyed) return reject(new Error("closed"));
      offset += buf.length;
      if (out.write(buf)) resolve();
      else out.once("drain", resolve);
    });
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const { time, date } = dosTime(e.mtime || new Date());
    const start = offset;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0808, 6); // sizes in a descriptor after the data; UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt16LE(name.length, 26);
    await write(local);
    await write(name);
    let crc = 0, size = 0;
    for await (const chunk of createReadStream(e.file)) {
      crc = crc32(chunk, crc);
      size += chunk.length;
      await write(chunk);
    }
    if (size !== e.size) throw new Error(`${e.name} changed while it was being sent`);
    const desc = Buffer.alloc(16);
    desc.writeUInt32LE(0x08074b50, 0);
    desc.writeUInt32LE(crc, 4);
    desc.writeUInt32LE(size, 8);
    desc.writeUInt32LE(size, 12);
    await write(desc);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); // made by
    cd.writeUInt16LE(20, 6); // needed
    cd.writeUInt16LE(0x0808, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(size, 20);
    cd.writeUInt32LE(size, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(start, 42);
    central.push(Buffer.concat([cd, name]));
  }
  const cdStart = offset;
  for (const c of central) await write(c);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(offset - cdStart, 12);
  end.writeUInt32LE(cdStart, 16);
  await write(end);
}

// Names that don't clash inside one archive: "Acme-16x9.mp4", "Acme-16x9-2.mp4", ...
export function uniqueNames(names) {
  const seen = new Map();
  return names.map((n) => {
    const k = n.toLowerCase();
    const c = (seen.get(k) || 0) + 1;
    seen.set(k, c);
    return c === 1 ? n : n.replace(/(\.[^.]+)?$/, (ext) => `-${c}${ext || ""}`);
  });
}

export const fileSize = async (f) => (await fs.stat(f)).size;
