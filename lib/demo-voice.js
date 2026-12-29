// Minimal CS2 (Source 2) demo reader: walks the file and yields only the voice packets.
// Layout: "PBDEMS2\0" + 8 bytes, then frames of [varint cmd][varint tick][varint size][body].
import fs from "node:fs";

const DEM_STOP = 0;
const DEM_PACKET = 7;
const DEM_SIGNON_PACKET = 8;
const DEM_COMPRESSED = 64;
const SVC_VOICE_DATA = 47;

// ---------- small binary helpers ----------

function varint(buf, pos) {
  let value = 0, mul = 1, byte;
  do {
    if (pos >= buf.length) throw new RangeError("varint past end of buffer");
    byte = buf[pos++];
    value += (byte & 0x7f) * mul;
    mul *= 128;
  } while (byte & 0x80);
  return [value, pos];
}

// Iterates protobuf fields. Length-delimited fields come out as subarrays, fixed64 as BigInt.
function* fields(buf) {
  let pos = 0, key, value;
  while (pos < buf.length) {
    [key, pos] = varint(buf, pos);
    const wire = key & 7;
    if (wire === 0) [value, pos] = varint(buf, pos);
    else if (wire === 1) { value = buf.readBigUInt64LE(pos); pos += 8; }
    else if (wire === 2) {
      let len;
      [len, pos] = varint(buf, pos);
      value = buf.subarray(pos, pos + len);
      pos += len;
    } else if (wire === 5) { value = buf.readUInt32LE(pos); pos += 4; }
    else throw new Error(`Unexpected protobuf wire type ${wire}`);
    yield [key >>> 3, value];
  }
}

export function snappyDecompress(src) {
  let [size, pos] = varint(src, 0);
  const out = Buffer.allocUnsafe(size);
  let o = 0;
  while (pos < src.length) {
    const tag = src[pos++];
    const type = tag & 3;
    if (type === 0) {
      let len = tag >>> 2;
      if (len >= 60) {
        const n = len - 59;
        len = src.readUIntLE(pos, n);
        pos += n;
      }
      len++;
      src.copy(out, o, pos, pos + len);
      pos += len;
      o += len;
      continue;
    }
    let len, offset;
    if (type === 1) {
      len = ((tag >>> 2) & 7) + 4;
      offset = ((tag >>> 5) << 8) | src[pos++];
    } else if (type === 2) {
      len = (tag >>> 2) + 1;
      offset = src.readUInt16LE(pos);
      pos += 2;
    } else {
      len = (tag >>> 2) + 1;
      offset = src.readUInt32LE(pos);
      pos += 4;
    }
    if (offset === 0 || offset > o || o + len > size) throw new Error("Corrupt snappy block");
    // Copies may overlap their own output, so go byte by byte.
    for (let i = 0; i < len; i++, o++) out[o] = out[o - offset];
  }
  return out;
}

class BitReader {
  constructor(buf) { this.buf = buf; this.bit = 0; this.end = buf.length * 8; }
  get left() { return this.end - this.bit; }
  bits(n) {
    let v = 0;
    for (let got = 0; got < n;) {
      const shift = this.bit & 7;
      const take = Math.min(8 - shift, n - got);
      v |= ((this.buf[this.bit >>> 3] >>> shift) & ((1 << take) - 1)) << got;
      got += take;
      this.bit += take;
    }
    return v >>> 0;
  }
  ubitvar() {
    const v = this.bits(6);
    switch (v & 48) {
      case 16: return (v & 15) | (this.bits(4) << 4);
      case 32: return (v & 15) | (this.bits(8) << 4);
      case 48: return ((v & 15) | (this.bits(28) << 4)) >>> 0;
      default: return v;
    }
  }
  varint() {
    let v = 0, mul = 1, b;
    do { b = this.bits(8); v += (b & 0x7f) * mul; mul *= 128; } while (b & 0x80);
    return v;
  }
  bytes(n) {
    const shift = this.bit & 7, start = this.bit >>> 3;
    this.bit += n * 8;
    if (shift === 0) return Buffer.from(this.buf.subarray(start, start + n));
    const out = Buffer.allocUnsafe(n);
    for (let i = 0; i < n; i++) {
      out[i] = (this.buf[start + i] >>> shift) | (this.buf[start + i + 1] << (8 - shift));
    }
    return out;
  }
}

// ---------- voice messages ----------

// Steam's own voice wrapper (used when format is 0): steamid, then typed chunks, then a crc32.
function steamFrames(data) {
  const frames = [];
  let pos = 8;
  const end = data.length - 4;
  while (pos < end) {
    const type = data[pos++];
    if (type === 11 || type === 0) { pos += 2; continue; } // sample rate / silence marker
    if (type !== 5 && type !== 6) break;
    const stop = Math.min(pos + 2 + data.readUInt16LE(pos), end);
    pos += 2;
    while (pos + 2 <= stop) {
      const len = data.readUInt16LE(pos);
      pos += 2;
      if (len === 0xffff) break;
      if (type === 6) pos += 2; // sequence number
      if (len > 0 && pos + len <= stop) frames.push(data.subarray(pos, pos + len));
      pos += len;
    }
    pos = stop;
  }
  return frames;
}

function readVoice(buf, tick) {
  const msg = { tick, steamid: "0", format: 0, frames: [] };
  let data = null, count = Infinity;
  const offsets = [];
  for (const [id, value] of fields(buf)) {
    if (id === 4) msg.steamid = value.toString();
    if (id !== 1) continue;
    for (const [aid, av] of fields(value)) {
      if (aid === 1) msg.format = av;
      else if (aid === 2) data = av;
      else if (aid === 7) count = av;
      else if (aid === 8) {
        if (typeof av === "number") offsets.push(av);
        else for (let p = 0, v; p < av.length;) { [v, p] = varint(av, p); offsets.push(v); }
      }
    }
  }
  if (!data || data.length === 0) return null;
  if (msg.format === 0) msg.frames = steamFrames(data);
  else if (msg.format === 2) {
    // packet_offsets holds the end offset of each Opus frame inside voice_data.
    // Entries past num_packets are uninitialised memory, so ignore them.
    let start = 0;
    for (const end of offsets.slice(0, count)) {
      if (end > start && end <= data.length) { msg.frames.push(data.subarray(start, end)); start = end; }
    }
    if (start < data.length) msg.frames.push(data.subarray(start));
  }
  return msg;
}

/** Calls onVoice for every voice message. Returns { lastTick, truncated }. */
export function readDemoVoice(file, onVoice) {
  const fd = fs.openSync(file, "r");
  try {
    const fileSize = fs.fstatSync(fd).size;
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    if (head.toString("latin1", 0, 7) !== "PBDEMS2") {
      throw new Error(head.toString("latin1", 0, 7) === "HL2DEMO"
        ? "This is a CS:GO demo, only CS2 demos are supported."
        : "This is not a CS2 demo file.");
    }
    let pos = 16, lastTick = 0;
    const hdr = Buffer.alloc(20);
    while (pos < fileSize) {
      const got = fs.readSync(fd, hdr, 0, hdr.length, pos);
      let p = 0, cmd, tick, size;
      try {
        [cmd, p] = varint(hdr.subarray(0, got), p);
        [tick, p] = varint(hdr.subarray(0, got), p);
        [size, p] = varint(hdr.subarray(0, got), p);
      } catch { return { lastTick, truncated: true }; }
      pos += p;
      if (pos + size > fileSize) return { lastTick, truncated: true };
      const type = cmd & ~DEM_COMPRESSED;
      if (type === DEM_STOP) return { lastTick, truncated: false };
      if (tick < 0xffffffff) lastTick = Math.max(lastTick, tick);
      if (type === DEM_PACKET || type === DEM_SIGNON_PACKET) {
        let body = Buffer.allocUnsafe(size);
        fs.readSync(fd, body, 0, size, pos);
        if (cmd & DEM_COMPRESSED) body = snappyDecompress(body);
        for (const [id, value] of fields(body)) {
          if (id !== 3) continue;
          const r = new BitReader(value);
          while (r.left >= 16) {
            const kind = r.ubitvar();
            const len = r.varint();
            if (len * 8 > r.left) break;
            if (kind === SVC_VOICE_DATA) {
              const v = readVoice(r.bytes(len), tick);
              if (v) onVoice(v);
            } else r.bit += len * 8;
          }
        }
      }
      pos += size;
    }
    return { lastTick, truncated: true };
  } finally {
    fs.closeSync(fd);
  }
}
