import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { extract } from "./lib/extract.js";

const ROOT = import.meta.dirname;
const DATA = process.env.DATA_DIR ?? path.join(ROOT, "data");
const TMP = path.join(DATA, "tmp");
const PORT = Number(process.env.PORT ?? 5181);
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);

fs.rmSync(TMP, { recursive: true, force: true }); // leftovers from an interrupted upload
fs.mkdirSync(TMP, { recursive: true });

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

const metaPath = (id) => path.join(DATA, id, "meta.json");

async function readMeta(id) {
  try { return JSON.parse(await fsp.readFile(metaPath(id), "utf8")); }
  catch (e) { if (e.code === "ENOENT") throw new HttpError(404, "Demo not found."); throw e; }
}

async function listDemos() {
  const dirs = (await fsp.readdir(DATA)).filter((d) => fs.existsSync(metaPath(d)));
  const demos = await Promise.all(dirs.map(readMeta));
  return demos
    .map(({ players, chat, ...rest }) => ({ ...rest, talkTime: players.reduce((s, p) => s + p.talkTime, 0) }))
    .sort((a, b) => (b.fileDate ?? b.uploadedAt).localeCompare(a.fileDate ?? a.uploadedAt));
}

function decompressorFor(file) {
  const magic = Buffer.alloc(4);
  const fd = fs.openSync(file, "r");
  try { fs.readSync(fd, magic, 0, 4, 0); } finally { fs.closeSync(fd); }
  if (magic[0] === 0x1f && magic[1] === 0x8b) return zlib.createGunzip();
  if (magic.readUInt32LE(0) === 0xfd2fb528) return zlib.createZstdDecompress();
  return null;
}

async function upload(req, name, fileDate) {
  const raw = path.join(TMP, randomUUID());
  const demo = `${raw}.dem`;
  try {
    await pipeline(req, fs.createWriteStream(raw));
    const unpack = decompressorFor(raw);
    const hash = createHash("sha256");
    const tap = new Transform({ transform(chunk, _, done) { hash.update(chunk); done(null, chunk); } });
    try {
      await pipeline([fs.createReadStream(raw), unpack, tap, fs.createWriteStream(demo)].filter(Boolean));
    } catch (e) {
      if (e.code?.startsWith("Z")) throw new HttpError(400, "The compressed file is damaged or incomplete.");
      throw e;
    }

    // The id comes from the demo's contents, so uploading the same match twice reuses the first result.
    const id = hash.digest("hex").slice(0, 16);
    // Entries saved before chat and file dates were supported are extracted again.
    const saved = fs.existsSync(metaPath(id)) ? await readMeta(id) : null;
    if (saved?.chat && (saved.fileDate || !fileDate)) return saved;

    let result;
    try { result = extract(demo); }
    catch (e) { throw new HttpError(400, `Could not read this demo: ${e.message}`); }

    const meta = { id, name, fileDate, uploadedAt: saved?.uploadedAt ?? new Date().toISOString(), ...result.meta };
    const dir = path.join(DATA, id);
    await fsp.mkdir(dir, { recursive: true });
    for (const [steamid, ogg] of result.tracks) await fsp.writeFile(path.join(dir, `${steamid}.ogg`), ogg);
    await fsp.writeFile(metaPath(id), JSON.stringify(meta));
    return meta;
  } finally {
    await Promise.all([raw, demo].map((f) => fsp.rm(f, { force: true })));
  }
}

async function sendAudio(req, res, id, steamid, download) {
  const file = path.join(DATA, id, `${steamid}.ogg`);
  const size = (await fsp.stat(file).catch(() => { throw new HttpError(404, "No audio for this player."); })).size;
  const headers = { "content-type": "audio/ogg", "accept-ranges": "bytes" };
  if (download) {
    const meta = await readMeta(id);
    const player = meta.players.find((p) => p.steamid === steamid)?.name ?? steamid;
    const name = `${player} - ${meta.map}.ogg`.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
    headers["content-disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16))}`;
  }
  // Seeking in <audio> needs range requests.
  let start = 0, end = size - 1, status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (range && (range[1] || range[2])) {
    if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(end, Number(range[2])); }
    else start = Math.max(0, size - Number(range[2]));
    if (start > end) { res.writeHead(416, { "content-range": `bytes */${size}` }); return res.end(); }
    status = 206;
    headers["content-range"] = `bytes ${start}-${end}/${size}`;
  }
  headers["content-length"] = end - start + 1;
  res.writeHead(status, headers);
  await pipeline(fs.createReadStream(file, { start, end }), res);
}

async function handle(req, res) {
  // Local-only tool: refuse requests that other websites could trigger.
  const origin = req.headers.origin;
  if (!HOSTS.has(req.headers.host) || (origin && !HOSTS.has(origin.replace("http://", "")))) {
    throw new HttpError(403, "Forbidden.");
  }
  const url = new URL(req.url, `http://${req.headers.host}`);
  const route = `${req.method} ${url.pathname}`;
  let m;

  if (route === "GET /") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    return res.end(await fsp.readFile(path.join(ROOT, "public", "index.html")));
  }
  if (route === "GET /api/demos") return json(res, 200, await listDemos());
  if (route === "POST /api/demos") {
    // Demos don't store when they were played, so the file's own date is the best offline guess.
    const modified = Number(url.searchParams.get("modified"));
    const fileDate = modified > 0 && modified < 8.64e15 ? new Date(modified).toISOString() : null;
    return json(res, 200, await upload(req, (url.searchParams.get("name") || "demo").slice(0, 200), fileDate));
  }
  if ((m = /^(GET|DELETE) \/api\/demos\/([0-9a-f]{16})$/.exec(route))) {
    if (m[1] === "GET") return json(res, 200, await readMeta(m[2]));
    await fsp.rm(path.join(DATA, m[2]), { recursive: true, force: true });
    return json(res, 200, {});
  }
  if ((m = /^GET \/audio\/([0-9a-f]{16})\/(\d{1,20})\.ogg$/.exec(route))) {
    return sendAudio(req, res, m[1], m[2], url.searchParams.has("download"));
  }
  throw new HttpError(404, "Not found.");
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (e.code === "ERR_STREAM_PREMATURE_CLOSE" || e.code === "ECONNRESET") return res.destroy();
    if (!e.status) console.error(e);
    if (res.headersSent) return res.destroy();
    json(res, e.status ?? 500, { error: e.status ? e.message : "Something went wrong. Check the server window." });
  });
});
server.requestTimeout = 0; // demos are big
server.listen(PORT, "127.0.0.1", () => console.log(`CS2 Demo Voice Extractor: http://localhost:${PORT}`));
