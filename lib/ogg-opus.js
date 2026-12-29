// Wraps raw Opus frames in an Ogg container so browsers can play them. No re-encoding.

export const SAMPLE_RATE = 48000;
export const SILENCE_10MS = Buffer.from([0xf0, 0xff, 0xfe]);
const PRE_SKIP = 312;
const FRAMES_PER_PAGE = 50;

const CRC = new Uint32Array(256).map((_, i) => {
  let r = i << 24;
  for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  return r >>> 0;
});

function crc32(buf) {
  let crc = 0;
  for (const byte of buf) crc = ((crc << 8) ^ CRC[((crc >>> 24) ^ byte) & 0xff]) >>> 0;
  return crc;
}

/** Number of 48 kHz samples in an Opus packet, read from its TOC byte. */
export function opusSamples(packet) {
  const config = packet[0] >>> 3, code = packet[0] & 3;
  const ms = config < 12 ? [10, 20, 40, 60][config & 3]
    : config < 16 ? [10, 20][config & 1]
    : [2.5, 5, 10, 20][config & 3];
  const count = code === 0 ? 1 : code < 3 ? 2 : (packet[1] ?? 0) & 63;
  return ms * 48 * count;
}

function page(packets, { granule, serial, seq, flags }) {
  const lacing = [];
  for (const p of packets) {
    for (let n = p.length; ; n -= 255) {
      lacing.push(Math.min(n, 255));
      if (n < 255) break;
    }
  }
  const head = Buffer.alloc(27);
  head.write("OggS", 0, "latin1");
  head[5] = flags;
  head.writeBigUInt64LE(BigInt(granule), 6);
  head.writeUInt32LE(serial, 14);
  head.writeUInt32LE(seq, 18);
  head[26] = lacing.length;
  const out = Buffer.concat([head, Buffer.from(lacing), ...packets]);
  out.writeUInt32LE(crc32(out), 22);
  return out;
}

export function oggOpus(frames) {
  const serial = 1;
  const opusHead = Buffer.alloc(19);
  opusHead.write("OpusHead", 0, "latin1");
  opusHead[8] = 1; // version
  opusHead[9] = 1; // mono
  opusHead.writeUInt16LE(PRE_SKIP, 10);
  opusHead.writeUInt32LE(SAMPLE_RATE, 12);
  const vendor = "faceit-voice";
  const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
  tags.write("OpusTags", 0, "latin1");
  tags.writeUInt32LE(vendor.length, 8);
  tags.write(vendor, 12, "latin1");

  const pages = [
    page([opusHead], { granule: 0, serial, seq: 0, flags: 2 }),
    page([tags], { granule: 0, serial, seq: 1, flags: 0 }),
  ];
  let granule = 0, seq = 2, batch = [], segments = 0;
  frames.forEach((frame, i) => {
    batch.push(frame);
    segments += Math.floor(frame.length / 255) + 1;
    granule += opusSamples(frame);
    const last = i === frames.length - 1;
    const next = last ? 0 : Math.floor(frames[i + 1].length / 255) + 1;
    if (last || batch.length === FRAMES_PER_PAGE || segments + next > 255) {
      pages.push(page(batch, { granule, serial, seq: seq++, flags: last ? 4 : 0 }));
      batch = [];
      segments = 0;
    }
  });
  return Buffer.concat(pages);
}
