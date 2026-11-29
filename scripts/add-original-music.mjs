// Adds 24 original, synthesized instrumental recordings (8 fictional artists,
// 3 tracks each) to the personal-test catalog. No third-party audio, melodies
// or samples are used, so the tracks carry no licensing question.
//
//   1. Stop the personal API (npm run test:phones), PGlite allows one process.
//   2. node scripts/add-original-music.mjs
//   3. Restart the API and pull-to-refresh Wave on the phones.
//
// Safe to repeat: ids are deterministic and existing rows are left alone.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import { createDatabase } from "../apps/api/src/database.mjs";

const SR = 22050;
const PERSONAL_PORT = 4103;
const OWNER = "10000000-0000-4000-8000-000000000999";
const mediaDir = new URL("../apps/api/data/personal-media/", import.meta.url);
const EVIDENCE =
  "scripts/add-original-music.mjs original synthesized composition";

const uid = (key) => {
  const h = createHash("sha1").update(`wave-original:${key}`).digest("hex");
  const variant = ((parseInt(h[16], 16) & 3) | 8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const prng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// ---------------------------------------------------------------- catalog
const ARTISTS = [
  [
    "Lumen Harbor",
    "ambient",
    "Ambient",
    ["Slow Tide", "Harbor Lamps", "Fog Signal"],
    "Folded Maps",
  ],
  [
    "Quiet Orchard",
    "pluck",
    "Acoustic",
    ["Windfall", "Orchard Gate", "Late Apples"],
    "Second Harvest",
  ],
  [
    "Saffron Static",
    "synthwave",
    "Synthwave",
    ["Chrome Sunset", "Overpass", "Last Exit Neon"],
    "Afterglow Drive",
  ],
  [
    "Glass Meadow",
    "lofi",
    "Lo-fi",
    ["Rain on Glass", "Paper Window", "Bus Stop Dreams"],
    "Soft Focus",
  ],
  [
    "Tidewater Social",
    "house",
    "House",
    ["Low Water", "Salt Floor", "Harbor Sundown"],
    "Slack Tide",
  ],
  [
    "Marlow Station",
    "lofi",
    "Jazz",
    ["Platform Nine", "Night Timetable", "Coffee Car"],
    "Last Train Home",
  ],
  [
    "Velvet Compass",
    "ambient",
    "Ambient",
    ["True North", "Quiet Bearings", "Slow Map"],
    "Dead Reckoning",
  ],
  [
    "Ember Atlas",
    "synthwave",
    "Electronic",
    ["Cinder Road", "Ash Light", "Long Burn"],
    "Warm Static",
  ],
];
const PROGRESSIONS = {
  minor: [
    [
      [0, "min7"],
      [8, "maj7"],
      [3, "maj"],
      [10, "dom7"],
    ],
    [
      [0, "min"],
      [5, "min"],
      [10, "maj"],
      [3, "maj"],
    ],
    [
      [0, "min7"],
      [3, "maj7"],
      [8, "maj7"],
      [7, "dom7"],
    ],
  ],
  major: [
    [
      [0, "maj7"],
      [7, "maj"],
      [9, "min7"],
      [5, "maj7"],
    ],
    [
      [2, "min7"],
      [7, "dom7"],
      [0, "maj7"],
      [9, "min7"],
    ],
    [
      [0, "maj"],
      [5, "maj"],
      [9, "min"],
      [7, "maj"],
    ],
  ],
};
const TEMPO = {
  ambient: [58, 66],
  pluck: [88, 100],
  synthwave: [100, 112],
  lofi: [70, 82],
  house: [118, 124],
};
const TRACKS = ARTISTS.flatMap(([artist, style, genre, titles, album], a) =>
  titles.map((title, i) => {
    const seed = a * 10 + i + 1;
    const r = prng(seed * 7919);
    const mode = r() < 0.6 ? "minor" : "major";
    const [lo, hi] = TEMPO[style];
    return {
      title,
      artist,
      album,
      genre,
      style,
      seed,
      mode,
      number: i + 1,
      root: 45 + Math.floor(r() * 7),
      bpm: Math.round(lo + r() * (hi - lo)),
      prog: PROGRESSIONS[mode][Math.floor(r() * 3)],
    };
  }),
);

// ----------------------------------------------------------------- synth
const CHORD = {
  maj: [0, 4, 7],
  min: [0, 3, 7],
  maj7: [0, 4, 7, 11],
  min7: [0, 3, 7, 10],
  dom7: [0, 4, 7, 10],
};
const SCALE = {
  minor: [0, 3, 5, 7, 10],
  major: [0, 2, 4, 7, 9],
};
const hz = (m) => 440 * 2 ** ((m - 69) / 12);
const TAU = Math.PI * 2;

function voices(len, rand) {
  const dry = new Float32Array(len);
  const wet = new Float32Array(len);
  const span = (t, dur) => [
    Math.max(0, Math.floor(t * SR)),
    Math.min(len, Math.floor((t + dur) * SR)),
  ];
  // Additive partial voice with a custom envelope.
  const partials = (bus, t, dur, f, v, parts, env) => {
    const [a, b] = span(t, dur);
    for (let i = a; i < b; i++) {
      const x = (i - a) / SR;
      let s = 0;
      for (const [mult, amp, decay] of parts)
        if (f * mult < SR / 2)
          s += amp * Math.sin(TAU * f * mult * x) * Math.exp(-x * decay);
      bus[i] += s * v * env(x, dur);
    }
  };
  const adsr = (att, rel) => (x, dur) =>
    Math.min(1, x / att) * (x > dur ? Math.max(0, 1 - (x - dur) / rel) : 1);
  const slow = adsr(0.5, 0.8);
  const quick = adsr(0.006, 0.1);
  return {
    dry,
    wet,
    pad: (t, dur, m, v) => {
      const f = hz(m);
      for (const detune of [0.997, 1.003])
        partials(
          wet,
          t,
          dur + 0.8,
          f * detune,
          v * 0.5,
          [
            [1, 1, 0],
            [2, 0.5, 0],
            [3, 0.25, 0],
          ],
          slow,
        );
    },
    keys: (t, dur, m, v) =>
      partials(
        wet,
        t,
        dur,
        hz(m),
        v,
        [
          [1, 1, 2.2],
          [2, 0.45, 3.5],
          [3, 0.2, 5],
          [14, 0.08, 40],
        ],
        quick,
      ),
    bell: (t, dur, m, v) =>
      partials(
        wet,
        t,
        dur,
        hz(m),
        v,
        [
          [1, 1, 1.4],
          [2.76, 0.45, 3],
          [5.4, 0.2, 6],
        ],
        quick,
      ),
    lead: (t, dur, m, v) => {
      const f = hz(m);
      const [a, b] = span(t, dur + 0.15);
      for (let i = a; i < b; i++) {
        const x = (i - a) / SR;
        const vib = 1 + 0.004 * Math.min(1, x / 0.2) * Math.sin(TAU * 5.4 * x);
        const ph = TAU * f * vib * x;
        wet[i] += (Math.sin(ph) + 0.3 * Math.sin(3 * ph)) * v * quick(x, dur);
      }
    },
    bass: (t, dur, m, v) =>
      partials(
        dry,
        t,
        dur,
        hz(m),
        v,
        [
          [1, 1, 0.8],
          [2, 0.4, 1.6],
          [3, 0.15, 3],
        ],
        adsr(0.008, 0.08),
      ),
    pluck: (t, dur, m, v) => {
      // Karplus-Strong string.
      const n = Math.max(2, Math.round(SR / hz(m)));
      const line = Float32Array.from({ length: n }, () => rand() * 2 - 1);
      const [a, b] = span(t, dur * 1.4 + 0.4);
      for (let i = a, k = 0; i < b; i++, k = (k + 1) % n) {
        const nxt = line[(k + 1) % n];
        const out = line[k];
        line[k] = 0.4985 * (out + nxt);
        dry[i] += out * v;
      }
    },
    kick: (t, v) => {
      const [a, b] = span(t, 0.35);
      for (let i = a; i < b; i++) {
        const x = (i - a) / SR;
        const ph = TAU * (45 * x + (75 / 22) * (1 - Math.exp(-22 * x)));
        dry[i] += Math.sin(ph) * Math.exp(-x * 11) * v;
      }
    },
    snare: (t, v) => {
      const [a, b] = span(t, 0.2);
      for (let i = a; i < b; i++) {
        const x = (i - a) / SR;
        dry[i] +=
          ((rand() * 2 - 1) * 0.8 + Math.sin(TAU * 190 * x) * 0.5) *
          Math.exp(-x * 24) *
          v;
      }
    },
    hat: (t, v) => {
      const [a, b] = span(t, 0.06);
      let prev = 0;
      for (let i = a; i < b; i++) {
        const noise = rand() * 2 - 1;
        dry[i] += (noise - prev) * Math.exp(-((i - a) / SR) * 70) * v;
        prev = noise;
      }
    },
  };
}

function reverb(x, amount) {
  const out = new Float32Array(x.length);
  for (const sec of [0.0297, 0.0371, 0.0411, 0.0437, 0.0613, 0.0829]) {
    const d = Math.round(sec * SR);
    const buf = new Float32Array(d);
    let idx = 0;
    let lp = 0;
    for (let i = 0; i < x.length; i++) {
      const y = buf[idx];
      lp = lp * 0.45 + y * 0.55;
      buf[idx] = x[i] + lp * 0.8;
      out[i] += y * amount;
      idx = (idx + 1) % d;
    }
  }
  return out;
}

function compose(spec) {
  const rand = prng(spec.seed * 104729);
  const beat = 60 / spec.bpm;
  const bar = beat * 4;
  const slowStyle = spec.style === "ambient";
  const bars =
    Math.round((slowStyle ? 80 : 90) / bar / (slowStyle ? 2 : 4)) *
    (slowStyle ? 2 : 4);
  const len = Math.ceil((bars * bar + 3) * SR);
  const v = voices(len, rand);
  const scale = SCALE[spec.mode];
  const lane = [];
  for (let o = 0; o < 4; o++)
    for (const s of scale) lane.push(spec.root + 12 + o * 12 + s);
  let cursor = 5;
  const chordAt = (b) => spec.prog[Math.floor(b / (slowStyle ? 2 : 1)) % 4];
  const swing = spec.style === "lofi" ? 0.14 : 0;

  for (let b = 0; b < bars; b++) {
    const t0 = b * bar;
    const [off, quality] = chordAt(b);
    const notes = CHORD[quality].map((n) => spec.root + 12 + off + n);
    const chordClasses = new Set(notes.map((n) => n % 12));
    const intro = b < 4;
    const outro = b >= bars - 4;
    const breakdown = b >= bars / 2 - 2 && b < bars / 2;
    const groove = !intro && !outro && !breakdown;
    const sparse = rand() < 0.3;

    // Pad / chord bed.
    if (slowStyle ? b % 2 === 0 : spec.style !== "pluck" || intro)
      for (const n of notes)
        v.pad(t0, bar * (slowStyle ? 2 : 1), n - (slowStyle ? 0 : 12), 0.05);

    switch (spec.style) {
      case "ambient":
        if (b % 2 === 0) v.bass(t0, bar * 2, spec.root - 12 + off, 0.2);
        if (!intro && !outro)
          for (let i = 0; i < 8; i++)
            if (rand() < 0.45)
              v.bell(
                t0 + i * beat * 0.5,
                1.6,
                lane[Math.floor(rand() * lane.length)],
                0.09,
              );
        break;
      case "pluck":
        for (let i = 0; i < 8; i++) {
          const n = notes[[0, 1, 2, 1, 0, 2, 1, 2][i] % notes.length];
          v.pluck(t0 + i * beat * 0.5, beat, n, outro ? 0.12 : 0.2);
        }
        if (groove) {
          for (let i = 0; i < 8; i++)
            v.hat(t0 + i * beat * 0.5 + (i % 2 ? beat * 0.25 : 0), 0.025);
          v.kick(t0, 0.35);
          v.kick(t0 + beat * 2, 0.3);
        }
        break;
      case "synthwave":
        for (let i = 0; i < 8; i++)
          v.bass(t0 + i * beat * 0.5, beat * 0.45, spec.root - 12 + off, 0.2);
        for (let i = 0; i < 16; i++)
          if (!intro)
            v.keys(
              t0 + i * beat * 0.25,
              beat * 0.25,
              notes[i % notes.length] + 12,
              0.045,
            );
        if (groove) {
          for (let i = 0; i < 4; i++) v.kick(t0 + i * beat, 0.5);
          v.snare(t0 + beat, 0.28);
          v.snare(t0 + beat * 3, 0.28);
          for (let i = 0; i < 8; i++)
            v.hat(t0 + i * beat * 0.5 + beat * 0.25, 0.06);
        }
        break;
      case "house":
        if (groove) for (let i = 0; i < 4; i++) v.kick(t0 + i * beat, 0.55);
        if (groove)
          for (let i = 0; i < 4; i++) v.hat(t0 + i * beat + beat * 0.5, 0.1);
        if (groove) {
          v.snare(t0 + beat, 0.2);
          v.snare(t0 + beat * 3, 0.2);
        }
        for (const hit of [0.5, 1.5, 2.5, 3.5])
          if (!intro) {
            for (const n of notes) v.keys(t0 + hit * beat, beat * 0.3, n, 0.06);
            v.bass(t0 + hit * beat, beat * 0.4, spec.root - 12 + off, 0.22);
          }
        break;
      default: // lofi
        notes.forEach((n, k) => {
          v.keys(t0 + k * 0.014, beat * 1.6, n, 0.11);
          if (!sparse) v.keys(t0 + beat * 2.5 + k * 0.014, beat * 1.2, n, 0.08);
        });
        v.bass(t0, beat * 1.5, spec.root - 12 + off, 0.24);
        v.bass(
          t0 + beat * 2,
          beat * 1.5,
          spec.root - 12 + off + (rand() < 0.5 ? 7 : 0),
          0.2,
        );
        if (groove) {
          v.kick(t0, 0.4);
          v.kick(t0 + beat * 2.75, 0.3);
          v.snare(t0 + beat, 0.16);
          v.snare(t0 + beat * 3, 0.16);
          for (let i = 0; i < 8; i++)
            v.hat(t0 + i * beat * 0.5 + (i % 2 ? swing * beat : 0), 0.05);
        }
    }

    // Melody: a gentle random walk on the scale that lands on chord tones.
    if (
      !intro &&
      !outro &&
      !sparse &&
      (spec.style !== "pluck" || b % 2 === 0)
    ) {
      const rhythm = [
        [0, 1.5, 2, 3],
        [0, 0.5, 1, 2.5],
        [0, 2, 3.5],
        [0.5, 1.5, 3],
        [0, 1, 2, 3],
      ][Math.floor(rand() * 5)];
      rhythm.forEach((pos, k) => {
        cursor = Math.max(
          2,
          Math.min(
            lane.length - 3,
            cursor + [-2, -1, 0, 1, 1, 2][Math.floor(rand() * 6)],
          ),
        );
        if (pos % 2 === 0)
          for (
            let tries = 0;
            tries < 4 && !chordClasses.has(lane[cursor] % 12);
            tries++
          )
            cursor += tries % 2 ? -1 : 1;
        const dur = ((rhythm[k + 1] ?? 4) - pos) * beat;
        if (spec.style === "ambient")
          v.bell(t0 + pos * beat, 2, lane[cursor] + 12, 0.1);
        else if (spec.style === "lofi")
          v.keys(t0 + pos * beat, dur, lane[cursor] + 12, 0.07);
        else
          v.lead(t0 + pos * beat, Math.min(dur, beat * 1.5), lane[cursor], 0.1);
      });
    }
  }

  const room = reverb(v.wet, slowStyle ? 0.3 : 0.18);
  const mix = new Float32Array(len);
  let peak = 0;
  for (let i = 0; i < len; i++) {
    mix[i] = Math.tanh((v.dry[i] + v.wet[i] * 0.9 + room[i]) * 1.1);
    peak = Math.max(peak, Math.abs(mix[i]));
  }
  const gain = 0.89 / (peak || 1);
  const fadeIn = Math.floor(0.05 * SR);
  const fadeOut = Math.floor(3 * SR);
  for (let i = 0; i < len; i++)
    mix[i] *= gain * Math.min(1, i / fadeIn, (len - i) / fadeOut);
  return mix;
}

function wavBuffer(samples) {
  const bytes = samples.length * 2;
  const buf = Buffer.alloc(44 + bytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + bytes, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(bytes, 40);
  for (let i = 0; i < samples.length; i++)
    buf.writeInt16LE(Math.round(samples[i] * 32767), 44 + i * 2);
  return buf;
}

// -------------------------------------------------------------- database
const inUse = (host) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port: PERSONAL_PORT, timeout: 800 });
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => (socket.destroy(), resolve(false)));
  });
const hosts = [
  "127.0.0.1",
  ...Object.values(networkInterfaces())
    .flat()
    .filter((x) => x?.family === "IPv4")
    .map((x) => x.address),
];
for (const host of new Set(hosts))
  if (await inUse(host)) {
    console.error(
      `The personal API is running on ${host}:${PERSONAL_PORT}. Stop it first (PGlite allows one process), then re-run.`,
    );
    process.exit(1);
  }

await mkdir(mediaDir, { recursive: true });
const db = await createDatabase({ mode: "local", personalTest: true });
const sourceId = uid("source");
const artistId = (name) => uid(`artist:${name}`);
const albumId = (name) => uid(`album:${name}`);
let added = 0;
try {
  await db.system(async (c) => {
    await c.query(
      "insert into auth.users(id) values($1) on conflict do nothing",
      [OWNER],
    );
    await c.query(
      "insert into music.profiles(user_id,display_name) values($1,'Wave Studio') on conflict(user_id) do nothing",
      [OWNER],
    );
    await c.query(
      "insert into music.catalog_sources(id,name,kind,agreement_ref) values($1,'Original synthesized recordings','direct',$2) on conflict(id) do nothing",
      [sourceId, EVIDENCE],
    );
    for (const [name, , genre] of ARTISTS)
      await c.query(
        "insert into music.artists(id,name,search_text,bio,status) values($1,$2,$2,$3,'published') on conflict(id) do nothing",
        [
          artistId(name),
          name,
          `A fictional ${genre.toLowerCase()} project. Original synthesized recordings made for Wave.`,
        ],
      );
    for (const [name, , , titles, album] of ARTISTS)
      await c.query(
        "insert into music.albums(id,title,search_text,release_date,status,release_type,expected_track_count,completeness) values($1,$2,$3,'2026-11-01','published','ep',$4,'complete') on conflict(id) do nothing",
        [albumId(album), album, `${album} ${name}`, titles.length],
      );

    for (const spec of TRACKS) {
      const trackId = uid(`track:${spec.artist}:${spec.title}`);
      const assetId = uid(`asset:${spec.artist}:${spec.title}`);
      const file = new URL(`${assetId}.wav`, mediaDir);
      let audio = await readFile(file).catch(() => null);
      if (!audio) {
        audio = wavBuffer(compose(spec));
        await writeFile(file, audio);
      }
      const known = await c.query("select 1 from music.tracks where id=$1", [
        trackId,
      ]);
      if (known.rows.length) continue;
      const size = audio.length;
      const digest = createHash("sha256").update(audio).digest("hex");
      const durationMs = Math.round(((size - 44) / (SR * 2)) * 1000);
      await c.query(
        "insert into music.media_assets(id,source_id,kind,storage_key,mime_type,byte_size,sha256,status,container,codec,sample_rate,channels,measured_duration_ms,validation_state,metadata_source) values($1,$2,'audio',$3,'audio/wav',$4,$5,'ready','wav','pcm_s16le',$6,1,$7,'validated','scripts/add-original-music.mjs')",
        [
          assetId,
          sourceId,
          `personal/${assetId}.wav`,
          size,
          digest,
          SR,
          durationMs,
        ],
      );
      await c.query(
        "insert into music.tracks(id,title,search_text,duration_ms,explicit,language_code,genres,audio_asset_id,status,content_kind,explicit_state) values($1,$2,$3,$4,false,'zxx',$5,$6,'published','recording','clean')",
        [
          trackId,
          spec.title,
          `${spec.title} ${spec.artist} ${spec.album}`,
          durationMs,
          [spec.genre],
          assetId,
        ],
      );
      await c.query(
        "insert into music.track_artists(track_id,artist_id) values($1,$2)",
        [trackId, artistId(spec.artist)],
      );
      await c.query(
        "insert into music.album_tracks(album_id,track_id,track_number) values($1,$2,$3)",
        [albumId(spec.album), trackId, spec.number],
      );
      const mapping = (
        await c.query(
          "insert into music.track_sources(track_id,source_id,external_id) values($1,$2,$3) returning id",
          [trackId, sourceId, trackId],
        )
      ).rows[0].id;
      await c.query(
        "insert into music.content_permissions(track_source_id,territory,valid_from,evidence_ref,status) values($1,'*',now(),$2,'active')",
        [mapping, EVIDENCE],
      );
      added++;
    }

    const byStyle = (...styles) =>
      TRACKS.filter((t) => styles.includes(t.style));
    const playlists = [
      [
        "Original: Everything",
        "All 24 original recordings, front to back.",
        TRACKS,
      ],
      [
        "Original: Focus",
        "Ambient beds and soft lo-fi for deep work.",
        byStyle("ambient", "lofi"),
      ],
      [
        "Original: Night drive",
        "Synthwave and house for after dark.",
        byStyle("synthwave", "house"),
      ],
    ];
    for (const [title, description, list] of playlists) {
      const playlistId = uid(`playlist:${title}`);
      await c.query(
        "insert into music.playlists(id,user_id,title,description,kind,is_published) values($1,$2,$3,$4,'editorial',true) on conflict(id) do nothing",
        [playlistId, OWNER, title, description],
      );
      for (const [position, spec] of list.entries())
        await c.query(
          "insert into music.playlist_items(id,playlist_id,user_id,track_id,position) values($1,$2,$3,$4,$5) on conflict(id) do nothing",
          [
            uid(`item:${title}:${position}`),
            playlistId,
            OWNER,
            uid(`track:${spec.artist}:${spec.title}`),
            position,
          ],
        );
    }
  });
} finally {
  await db.close();
}
console.log(
  `Done. ${added} new tracks added (${TRACKS.length - added} already present). Audio: ${fileURLToPath(mediaDir)}`,
);
