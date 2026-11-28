// Streaming ZIP writer and reader (store only, no compression, no dependencies).
// The writer never builds the whole archive in memory: it hands pieces (small byte
// arrays or Blob slices) to a sink in order. The reader only looks at the central
// directory and returns byte ranges, so big backups are not loaded into memory.

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

// Created on use (not at load time), so this module also loads where these globals are missing.
const enc = s => new TextEncoder().encode(s);
const dec = b => new TextDecoder().decode(b);
const CHUNK = 4 * 1024 * 1024;
const MAX32 = 0xFFFFFFFF;

function crcUpdate(c, u) {
  for (let i = 0; i < u.length; i++) c = CRC[(c ^ u[i]) & 255] ^ (c >>> 8);
  return c;
}

export function crc32(u) {
  return (crcUpdate(0xFFFFFFFF, u) ^ 0xFFFFFFFF) >>> 0;
}

// CRC of a Blob, read in slices so the whole file is never in memory at once.
async function crcOfBlob(blob) {
  let c = 0xFFFFFFFF;
  for (let p = 0; p < blob.size; p += CHUNK) {
    c = crcUpdate(c, new Uint8Array(await blob.slice(p, Math.min(blob.size, p + CHUNK)).arrayBuffer()));
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function dosTime(d) {
  return {
    dt: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    tm: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
  };
}

export class ZipWriter {
  // sink(piece) is awaited in order; piece is a Uint8Array or a Blob.
  constructor(sink) {
    this.sink = sink;
    this.offset = 0;
    this.central = [];
    const { dt, tm } = dosTime(new Date());
    this.dt = dt;
    this.tm = tm;
  }

  async addFile(name, data) {
    const nb = enc(name);
    // Byte arrays are detected with ArrayBuffer.isView, which also works for arrays from another realm (e.g. jsdom).
    // Anything else is treated as a Blob.
    const bytes = ArrayBuffer.isView(data);
    const size = bytes ? data.length : data.size;
    if (!Number.isFinite(size) || size < 0) throw new Error('zip: unknown size for ' + name);
    if (size > MAX32 || this.offset > MAX32) throw new Error('zip: backup is too large for this format');
    const crc = bytes ? crc32(data) : await crcOfBlob(data);

    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
    lh.setUint16(8, 0, true); lh.setUint16(10, this.tm, true); lh.setUint16(12, this.dt, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, size, true); lh.setUint32(22, size, true);
    lh.setUint16(26, nb.length, true); lh.setUint16(28, 0, true);

    await this.sink(new Uint8Array(lh.buffer));
    await this.sink(nb);
    await this.sink(data);

    this.central.push({ nb, crc, size, offset: this.offset });
    this.offset += 30 + nb.length + size;
  }

  async finish() {
    let cdSize = 0;
    for (const f of this.central) {
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
      ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true); ch.setUint16(12, this.tm, true);
      ch.setUint16(14, this.dt, true); ch.setUint32(16, f.crc, true); ch.setUint32(20, f.size, true);
      ch.setUint32(24, f.size, true); ch.setUint16(28, f.nb.length, true); ch.setUint16(30, 0, true);
      ch.setUint16(32, 0, true); ch.setUint16(34, 0, true); ch.setUint16(36, 0, true);
      ch.setUint32(38, 0, true); ch.setUint32(42, f.offset, true);
      await this.sink(new Uint8Array(ch.buffer));
      await this.sink(f.nb);
      cdSize += 46 + f.nb.length;
    }
    const eo = new DataView(new ArrayBuffer(22));
    eo.setUint32(0, 0x06054b50, true); eo.setUint16(8, this.central.length, true);
    eo.setUint16(10, this.central.length, true); eo.setUint32(12, cdSize, true);
    eo.setUint32(16, this.offset, true); eo.setUint16(20, 0, true);
    await this.sink(new Uint8Array(eo.buffer));
  }
}

// Reads the table of contents of a ZIP given as a Blob or File.
// Returns { name: { start, size } } where start/size are byte positions of the file data.
export async function readZipIndex(src) {
  const size = src.size;
  if (size < 22) throw new Error('zip');
  const tailLen = Math.min(size, 65557);
  const tail = new DataView(await src.slice(size - tailLen).arrayBuffer());
  let e = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === 0x06054b50) { e = i; break; }
  }
  if (e < 0) throw new Error('zip');
  const count = tail.getUint16(e + 10, true);
  const cdSize = tail.getUint32(e + 12, true);
  const cdOffset = tail.getUint32(e + 16, true);
  if (cdOffset + cdSize > size) throw new Error('zip: truncated');

  const cd = new DataView(await src.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
  const entries = Object.create(null);
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cd.byteLength || cd.getUint32(p, true) !== 0x02014b50) throw new Error('zip');
    const method = cd.getUint16(p + 10, true);
    const cs = cd.getUint32(p + 20, true);
    const nl = cd.getUint16(p + 28, true);
    const el = cd.getUint16(p + 30, true);
    const cl = cd.getUint16(p + 32, true);
    const lo = cd.getUint32(p + 42, true);
    if (p + 46 + nl > cd.byteLength) throw new Error('zip: truncated');
    const name = dec(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nl));
    if (method !== 0) throw new Error('zip: compressed files are not supported');
    if (lo + 30 > size) throw new Error('zip: truncated');
    const lh = new DataView(await src.slice(lo, lo + 30).arrayBuffer());
    if (lh.getUint32(0, true) !== 0x04034b50) throw new Error('zip');
    const start = lo + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
    if (start + cs > size) throw new Error('zip: truncated');
    entries[name] = { start, size: cs };
    p += 46 + nl + el + cl;
  }
  return entries;
}

// A lazy view of one file inside the archive. No bytes are copied until it is read.
export function entryBlob(src, entry, type = '') {
  return src.slice(entry.start, entry.start + entry.size, type);
}
