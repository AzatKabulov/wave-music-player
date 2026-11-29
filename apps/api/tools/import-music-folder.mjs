// Imports a folder of songs (mp3 / m4a / wav) and album pictures (jpg / png) into the
// hosted Supabase project. Run it ON YOUR PC, inside apps/api:
//
//   npm install music-metadata --no-save --ignore-scripts      (once)
//   node tools/import-music-folder.mjs "C:\path\to\music catalog"            -> dry run, changes nothing
//   node tools/import-music-folder.mjs "C:\path\to\music catalog" --apply    -> upload + add to the app
//
// Secrets come from environment variables in your own terminal and are never saved or printed.
import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import sharp from "sharp";
import { parseFile } from "music-metadata";
import { createClient } from "@supabase/supabase-js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const root = args.find((a) => !a.startsWith("--"));
if (!root || !existsSync(root))
  throw Error("Give the path of your music folder, in quotes.");
const audioBucket = process.env.AUDIO_BUCKET || "musify-private-audio";
const artworkBucket = process.env.ARTWORK_BUCKET || "musify-private-artwork";
const say = (...a) => console.log(...a);
const need = (n) => {
  if (!process.env[n]) throw Error(`Set ${n} first (see the instructions).`);
  return process.env[n];
};
const uid = (s) => {
  const h = createHash("sha256").update(s).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
};
const sha = (b) => createHash("sha256").update(b).digest("hex");
const clean = (s) => (s || "").replace(/\s+/g, " ").trim();

// ---------- 1. scan ----------
const audioExt = {
  ".mp3": ["audio/mpeg", "mp3", "mp3"],
  ".m4a": ["audio/mp4", "m4a", "aac"],
  ".wav": ["audio/wav", "wav", "pcm_s16le"],
};
const imageExt = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
};
const audioFiles = [],
  imageFiles = [],
  skipped = [];
const walk = async (dir) => {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full);
    else {
      const ext = path.extname(e.name).toLowerCase();
      if (audioExt[ext]) audioFiles.push(full);
      else if (imageExt[ext]) imageFiles.push(full);
      else skipped.push(e.name);
    }
  }
};
await walk(root);
audioFiles.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
if (!audioFiles.length)
  throw Error("No mp3 / m4a / wav files found in that folder.");

const warnings = [];
const songs = [];
const seen = new Set();
for (const file of audioFiles) {
  const ext = path.extname(file).toLowerCase();
  const [mime, container, codec] = audioExt[ext];
  let meta;
  try {
    meta = await parseFile(file, { duration: true });
  } catch (e) {
    warnings.push(
      `cannot read ${path.basename(file)}: ${String(e.message).slice(0, 80)}`,
    );
    continue;
  }
  const buf = await readFile(file);
  const hash = sha(buf);
  if (seen.has(hash)) {
    warnings.push(`duplicate skipped: ${path.basename(file)}`);
    continue;
  }
  seen.add(hash);
  const c = meta.common,
    f = meta.format;
  const durationMs = Math.round((f.duration || 0) * 1000);
  if (!(durationMs >= 1 && durationMs <= 7200000)) {
    warnings.push(`bad length, skipped: ${path.basename(file)}`);
    continue;
  }
  if (f.codec && /alac|lossless/i.test(f.codec) && ext === ".m4a") {
    warnings.push(`ALAC not supported, skipped: ${path.basename(file)}`);
    continue;
  }
  const dir = path.dirname(file);
  const folderName = dir === path.resolve(root) ? "" : path.basename(dir);
  const fileTitle = path
    .basename(file, ext)
    .replace(/^\s*\d{1,3}\s*[-._)]*\s*/, "");
  // No tags? For Artist/Album/song layouts, the top folder name is the artist.
  const rel = path.relative(path.resolve(root), file).split(path.sep);
  const folderArtist = rel.length >= 3 ? clean(rel[0]) : "";
  const artist =
    clean(c.artist || c.albumartist) || folderArtist || "Unknown artist";
  songs.push({
    file,
    ext,
    mime,
    container,
    codec,
    buf,
    hash,
    dir,
    durationMs,
    title: clean(c.title) || clean(fileTitle) || path.basename(file, ext),
    artist,
    albumArtist: clean(c.albumartist) || artist,
    album: clean(c.album) || clean(folderName) || "Singles",
    trackNo: c.track?.no ?? null,
    discNo: c.disc?.no || 1,
    year: c.year || null,
    genres: (c.genre || []).map(clean).filter(Boolean).slice(0, 5),
    sampleRate: f.sampleRate,
    channels: f.numberOfChannels,
    picture:
      (c.picture || []).find((p) =>
        ["image/jpeg", "image/png"].includes(p.format),
      ) || null,
  });
}

// ---------- 2. group into artists / albums ----------
const albums = new Map();
for (const s of songs) {
  const key = `${s.albumArtist.toLowerCase()}||${s.album.toLowerCase()}`;
  if (!albums.has(key))
    albums.set(key, {
      key,
      title: s.album,
      artist: s.albumArtist,
      songs: [],
      year: s.year,
    });
  albums.get(key).songs.push(s);
}
const folderImages = imageFiles.map((p) => ({
  p,
  name: path.basename(p, path.extname(p)).toLowerCase(),
  dir: path.dirname(p),
}));
const preferred = ["cover", "folder", "front", "album", "albumart", "artwork"];
for (const a of albums.values()) {
  a.songs.sort(
    (x, y) =>
      x.discNo - y.discNo ||
      (x.trackNo ?? 9999) - (y.trackNo ?? 9999) ||
      x.file.localeCompare(y.file, undefined, { numeric: true }),
  );
  const used = new Set();
  a.songs.forEach((s, i) => {
    let n = s.trackNo || i + 1;
    while (used.has(`${s.discNo}:${n}`)) n++;
    used.add(`${s.discNo}:${n}`);
    s.number = n;
  });
  let cover = null,
    source = "";
  const withPic = a.songs.find((s) => s.picture);
  if (withPic) {
    cover = withPic.picture.data;
    source = "embedded in song";
    a.coverMime = withPic.picture.format;
  }
  if (!cover) {
    const dirs = new Set(a.songs.map((s) => s.dir));
    const here = folderImages.filter((i) => dirs.has(i.dir));
    const pick =
      here.find((i) => preferred.includes(i.name)) ||
      here.find((i) => i.name === a.title.toLowerCase()) ||
      here[0];
    const byName = folderImages.find((i) => i.name === a.title.toLowerCase());
    const chosen = pick || byName;
    if (chosen) {
      cover = await readFile(chosen.p);
      a.coverMime = imageExt[path.extname(chosen.p).toLowerCase()];
      source = `file ${path.basename(chosen.p)}`;
    }
  }
  a.cover = cover ? Buffer.from(cover) : null;
  a.coverSource = source || "none";
  if (a.cover && a.cover.length > 10485760) {
    warnings.push(`cover too big (>10 MiB): ${a.title}`);
    a.cover = null;
    a.coverSource = "none";
  }
  if (!a.cover) warnings.push(`no cover found: ${a.artist} - ${a.title}`);
}
const albumList = [...albums.values()];
const artistNames = new Map();
for (const s of songs)
  for (const n of [s.artist, s.albumArtist])
    artistNames.set(n.toLowerCase(), n);
const totalBytes =
  songs.reduce((n, s) => n + s.buf.length, 0) +
  albumList.reduce((n, a) => n + (a.cover?.length || 0), 0);

say("\n=== Plan ===");
say(
  `songs: ${songs.length}   albums: ${albumList.length}   artists: ${artistNames.size}`,
);
say(
  `size to upload: ${(totalBytes / 1048576).toFixed(1)} MiB (Supabase free storage limit: 1024 MiB)`,
);
for (const a of albumList.slice(0, 20))
  say(
    ` - ${a.artist} - ${a.title}: ${a.songs.length} song(s), cover: ${a.coverSource}`,
  );
if (albumList.length > 20) say(` ...and ${albumList.length - 20} more albums`);
if (skipped.length)
  say(
    `ignored ${skipped.length} other file(s), e.g. ${skipped.slice(0, 3).join(", ")}`,
  );
if (warnings.length) {
  say("\nWarnings:");
  warnings.slice(0, 20).forEach((w) => say(" -", w));
  if (warnings.length > 20) say(` ...and ${warnings.length - 20} more`);
}
if (!apply) {
  say("\nDry run finished. Nothing was changed. Add --apply to upload.");
  process.exit(0);
}

// ---------- 3. cover metadata (same colour logic as the server) ----------
const inspect = async (bytes) => {
  const input = sharp(bytes, { failOn: "warning", limitInputPixels: 16000000 });
  const m = await input.metadata();
  const decoded = await input
    .rotate()
    .flatten({ background: "#151518" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const sample = await sharp(decoded.data, { raw: decoded.info })
    .resize({ width: 64, height: 64, fit: "inside" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const bins = new Map();
  for (let at = 0; at < sample.data.length; at += sample.info.channels) {
    const [r, g, b] = sample.data.subarray(at, at + 3);
    const high = Math.max(r, g, b),
      chroma = high - Math.min(r, g, b);
    if (high < 64 || chroma < 20) continue;
    const k = `${r >> 5}:${g >> 5}:${b >> 5}`;
    const bin = bins.get(k) || { r: 0, g: 0, b: 0, count: 0, weight: 0 };
    bin.r += r;
    bin.g += g;
    bin.b += b;
    bin.count++;
    bin.weight += 1 + chroma / 255;
    bins.set(k, bin);
  }
  const best = [...bins.values()].sort((a, b) => b.weight - a.weight)[0];
  const fb = best
    ? null
    : (await sharp(sample.data, { raw: sample.info }).stats()).dominant;
  const col = best
    ? [best.r, best.g, best.b].map((n) => Math.round(n / best.count))
    : [fb.r, fb.g, fb.b];
  return {
    width: m.width,
    height: m.height,
    dominantColor:
      "#" + col.map((n) => n.toString(16).padStart(2, "0")).join(""),
  };
};
for (const a of albumList) {
  if (!a.cover) continue;
  try {
    a.meta = await inspect(a.cover);
  } catch (e) {
    warnings.push(`cover unreadable, skipped: ${a.title}`);
    a.cover = null;
  }
}

// ---------- 4. upload files ----------
const storage = createClient(
  need("SUPABASE_URL"),
  need("SUPABASE_SECRET_KEY"),
  { auth: { persistSession: false, autoRefreshToken: false } },
).storage;
const put = async (bucket, key, body, contentType) => {
  const { error } = await storage
    .from(bucket)
    .upload(key, body, { contentType, upsert: true });
  if (error) throw Error(`upload failed for ${key}: ${error.message}`);
};
const sourceId = uid("source:owner-personal-collection");
let step = 0;
const totalSteps = songs.length + albumList.filter((a) => a.cover).length;
for (const s of songs) {
  s.assetId = uid(`asset:${s.hash}`);
  s.key = `personal/${s.assetId}${s.ext}`;
  await put(audioBucket, s.key, s.buf, s.mime);
  say(`uploaded ${++step}/${totalSteps}  ${s.title}`);
}
for (const a of albumList) {
  if (!a.cover) continue;
  a.hash = sha(a.cover);
  a.assetId = uid(`asset:${a.hash}`);
  a.ext = a.coverMime === "image/png" ? ".png" : ".jpg";
  a.key = `personal/${a.assetId}${a.ext}`;
  await put(artworkBucket, a.key, a.cover, a.coverMime);
  for (const w of [128, 320, 768]) {
    const small = await sharp(a.cover, { limitInputPixels: 16777216 })
      .rotate()
      .resize(w, w, { fit: "cover", withoutEnlargement: true })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();
    await put(
      artworkBucket,
      `artwork/${a.assetId}-${a.hash}-${w}.jpg`,
      small,
      "image/jpeg",
    );
  }
  say(`uploaded ${++step}/${totalSteps}  cover: ${a.title}`);
}

// ---------- 5. catalog rows ----------
const db = new pg.Client({
  connectionString: need("DATABASE_ADMIN_URL"),
  ssl: {
    rejectUnauthorized: true,
    ca:
      process.env.DATABASE_SSL_CA ||
      (process.env.DATABASE_SSL_CA_FILE
        ? await readFile(process.env.DATABASE_SSL_CA_FILE, "utf8")
        : undefined),
  },
});
await db.connect();
const ins = async (table, row) => {
  const cols = Object.keys(row);
  const res = await db.query(
    `insert into music.${table} (${cols.map((c) => `"${c}"`).join(",")}) values (${cols.map((_, i) => `$${i + 1}`).join(",")}) on conflict do nothing`,
    cols.map((c) => row[c]),
  );
  return res.rowCount;
};
let added = { tracks: 0, albums: 0, artists: 0 };
try {
  await db.query("begin");
  await db.query("set local role music_admin");
  await ins("catalog_sources", {
    id: sourceId,
    name: "Owner personal collection",
    kind: "direct",
    status: "active",
    agreement_ref: "Owner-held personal files, private use",
  });
  const artistId = new Map();
  for (const [k, name] of artistNames) {
    const id = uid(`artist:${k}`);
    artistId.set(k, id);
    added.artists += await ins("artists", {
      id,
      name: name.slice(0, 240),
      search_text: name.slice(0, 4000),
      status: "published",
    });
  }
  for (const a of albumList) {
    if (a.cover) {
      await ins("media_assets", {
        id: a.assetId,
        source_id: sourceId,
        kind: "image",
        storage_key: a.key,
        mime_type: a.coverMime,
        byte_size: a.cover.length,
        sha256: a.hash,
        status: "ready",
        width: a.meta.width,
        height: a.meta.height,
        dominant_color: a.meta.dominantColor,
        palette_version: 2,
        validation_state: "validated",
        metadata_source: "owner-folder",
      });
    }
    a.id = uid(`album:${a.key}`);
    added.albums += await ins("albums", {
      id: a.id,
      title: a.title.slice(0, 300),
      search_text: `${a.title} ${a.artist}`.slice(0, 4000),
      release_date: a.year ? `${a.year}-01-01` : null,
      cover_asset_id: a.cover ? a.assetId : null,
      status: "published",
    });
    for (const s of a.songs) {
      await ins("media_assets", {
        id: s.assetId,
        source_id: sourceId,
        kind: "audio",
        storage_key: s.key,
        mime_type: s.mime,
        byte_size: s.buf.length,
        sha256: s.hash,
        status: "ready",
        container: s.container,
        codec: s.codec,
        sample_rate:
          s.sampleRate >= 8000 && s.sampleRate <= 384000 ? s.sampleRate : null,
        channels: s.channels >= 1 && s.channels <= 32 ? s.channels : null,
        measured_duration_ms: s.durationMs,
        validation_state: "validated",
        metadata_source: "owner-tags",
      });
      const trackId = uid(`track:${s.hash}`);
      added.tracks += await ins("tracks", {
        id: trackId,
        title: s.title.slice(0, 300),
        search_text: `${s.title} ${s.artist} ${s.album}`.slice(0, 4000),
        duration_ms: s.durationMs,
        explicit: false,
        genres: s.genres,
        audio_asset_id: s.assetId,
        status: "published",
        explicit_state: "unknown",
        content_kind: "recording",
      });
      await ins("track_artists", {
        id: uid(`ta:${trackId}`),
        track_id: trackId,
        artist_id: artistId.get(s.artist.toLowerCase()),
        credit_role: "primary",
        position: 0,
      });
      await ins("album_tracks", {
        id: uid(`at:${trackId}`),
        album_id: a.id,
        track_id: trackId,
        disc_number: s.discNo,
        track_number: s.number,
      });
      const tsId = uid(`ts:${trackId}`);
      await ins("track_sources", {
        id: tsId,
        track_id: trackId,
        source_id: sourceId,
        external_id: `owner:${s.hash}`,
      });
      await ins("content_permissions", {
        id: uid(`cp:${tsId}`),
        track_source_id: tsId,
        territory: "*",
        allow_stream: true,
        allow_download: false,
        valid_from: new Date().toISOString(),
        evidence_ref: "Owner-held personal files, private use",
        status: "active",
      });
    }
  }
  await db.query("commit");
} catch (error) {
  await db.query("rollback").catch(() => {});
  throw error;
}
say("\nAdded to the app:", added, "(0 means it was already there)");
const verify = await db.query(
  `select (select count(*) from music.tracks where status='published') tracks, (select count(*) from music.albums where status='published') albums`,
);
say("Hosted catalog now:", verify.rows[0]);
let bad = 0;
for (const s of songs) {
  const { data, error } = await storage
    .from(audioBucket)
    .createSignedUrl(s.key, 60);
  if (error) {
    bad++;
    continue;
  }
  const head = await fetch(data.signedUrl, { method: "HEAD" });
  if (!head.ok || Number(head.headers.get("content-length")) !== s.buf.length)
    bad++;
}
say(
  bad
    ? `WARNING: ${bad} song file(s) did not verify.`
    : "All song files verified in storage.",
);
await db.end();
say("\nDone. Open the app and pull down to refresh.");
