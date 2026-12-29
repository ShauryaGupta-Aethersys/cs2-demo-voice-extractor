// Turns a .dem file into one Ogg track per player plus a JSON summary (players, clips, chat).
import demoparser from "@laihoe/demoparser2";
import { readDemoVoice } from "./demo-voice.js";
import { oggOpus, opusSamples, SAMPLE_RATE, SILENCE_10MS } from "./ogg-opus.js";

const TICK_RATE = 64;
const NEW_CLIP_GAP = 0.5;   // seconds of silence that end a clip
const FILL_GAP = 0.1;       // shorter pauses than this are ignored, longer ones are kept as silence
const CLIP_SPACING = 0.3;   // silence between clips in the finished track
const SILENCE_SAMPLES = opusSamples(SILENCE_10MS);

const round2 = (n) => Math.round(n * 100) / 100;

class Track {
  constructor() { this.frames = []; this.samples = 0; this.clips = []; this.clip = null; }

  silence(seconds) {
    for (let left = seconds * SAMPLE_RATE; left >= SILENCE_SAMPLES; left -= SILENCE_SAMPLES) {
      this.frames.push(SILENCE_10MS);
      this.samples += SILENCE_SAMPLES;
    }
  }

  add(tick, frames) {
    if (frames.length === 0) return;
    if (this.clip) {
      const heard = (this.samples - this.clip.from) / SAMPLE_RATE;
      const gap = (tick - this.clip.tick) / TICK_RATE - heard;
      const quiet = (tick - this.clip.lastTick) / TICK_RATE;
      if (quiet > NEW_CLIP_GAP) this.endClip();
      else if (gap > FILL_GAP) this.silence(gap);
    }
    if (!this.clip) {
      if (this.clips.length) this.silence(CLIP_SPACING);
      this.clip = { tick, from: this.samples };
    }
    for (const f of frames) { this.frames.push(f); this.samples += opusSamples(f); }
    this.clip.lastTick = tick;
  }

  endClip() {
    if (!this.clip) return;
    const { tick, from } = this.clip;
    this.clips.push({
      tick,
      start: round2(from / SAMPLE_RATE),
      length: round2((this.samples - from) / SAMPLE_RATE),
    });
    this.clip = null;
  }
}

// Rounds count from the last begin_new_match, which skips warmup and the knife round.
function matchInfo(file) {
  const events = demoparser.parseEvents(
    file, ["begin_new_match", "round_start", "round_end", "chat_message"], [], ["total_rounds_played"]);
  events.sort((a, b) => a.tick - b.tick);
  const start = events.findLast((e) => e.event_name === "begin_new_match")?.tick ?? 0;
  const rounds = [{ number: 1, tick: start }];
  for (const e of events) {
    if (e.event_name === "round_start" && e.tick > start && e.total_rounds_played > 0) {
      rounds.push({ number: e.total_rounds_played + 1, tick: e.tick });
    }
  }
  const end = events.findLast((e) => e.event_name === "round_end")?.tick;
  const teams = new Map();
  const people = new Map();
  if (end !== undefined) {
    for (const row of demoparser.parseTicks(file, ["team_clan_name", "team_num", "team_rounds_total"], [end])) {
      if (row.team_num === 2 || row.team_num === 3) {
        teams.set(row.team_num, {
          name: row.team_clan_name || (row.team_num === 2 ? "T" : "CT"),
          score: row.team_rounds_total,
        });
        people.set(row.steamid, { steamid: row.steamid, name: row.name, team: row.team_num });
      }
    }
  }
  const roundAt = (tick) => rounds.findLast((r) => tick >= r.tick)?.number ?? 0; // 0 = before the match
  // CS2 only records all-chat in server demos, team chat never makes it into the file.
  const chat = events.filter((e) => e.event_name === "chat_message" && e.chat_message?.trim()).map((e) => ({
    tick: e.tick,
    round: roundAt(e.tick),
    steamid: e.user_steamid ?? "0",
    name: e.user_name ?? "Unknown",
    text: e.chat_message.trim(),
  }));
  return { teams, people, roundAt, chat };
}

/** Returns { meta, tracks } where tracks maps steamid to an Ogg Opus buffer. */
export function extract(file) {
  const voices = new Map();
  const { lastTick, truncated } = readDemoVoice(file, (v) => {
    if (!voices.has(v.steamid)) voices.set(v.steamid, new Track());
    voices.get(v.steamid).add(v.tick, v.frames);
  });

  // The player list sits at the end of the demo, so a cut-off file only has the names seen in game.
  const { teams, people, roundAt, chat } = matchInfo(file);
  for (const p of demoparser.parsePlayerInfo(file)) {
    people.set(p.steamid, { steamid: p.steamid, name: p.name, team: p.team_number });
  }
  for (const id of voices.keys()) {
    if (!people.has(id)) people.set(id, { steamid: id, name: id, team: 0 });
  }
  for (const { steamid, name } of chat) {
    if (!people.has(steamid)) people.set(steamid, { steamid, name, team: 0 });
  }

  const tracks = new Map();
  const players = [...people.values()].map((p) => {
    const track = voices.get(p.steamid);
    track?.endClip();
    const clips = (track?.clips ?? []).map((c) => ({ ...c, round: roundAt(c.tick) }));
    if (clips.length) tracks.set(p.steamid, oggOpus(track.frames));
    return { ...p, talkTime: round2(clips.reduce((sum, c) => sum + c.length, 0)), clips };
  }).sort((a, b) => b.talkTime - a.talkTime);

  return {
    meta: {
      map: demoparser.parseHeader(file).map_name,
      duration: Math.round(lastTick / TICK_RATE),
      tickRate: TICK_RATE,
      truncated,
      teams: Object.fromEntries(teams),
      players,
      chat,
    },
    tracks,
  };
}
