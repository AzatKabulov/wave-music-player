// Copies the private personal catalog (songs, covers, metadata) from this PC to the
// hosted Supabase project. Run it ON THE PC that holds apps/api/data/personal-*.
//
//   node tools/upload-personal-library.mjs            -> dry run (changes nothing, prints the plan)
//   node tools/upload-personal-library.mjs --apply    -> upload files and copy catalog rows
//
// Secrets are read from environment variables you set in your own terminal; nothing is
// written to disk or printed. Stop the personal API first (it locks the local database).
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import sharp from "sharp";
import { createClient } from "@supabase/supabase-js";

const apply = process.argv.includes("--apply");
const includeFixtures = process.argv.includes("--include-fixtures"); // test only
const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.LOCAL_DATA_DIR || path.resolve(here, "../data");
const dbDir = path.join(dataDir, "personal-postgres");
const mediaDir = path.join(dataDir, "personal-media");
const audioBucket = process.env.AUDIO_BUCKET || "musify-private-audio";
const artworkBucket = process.env.ARTWORK_BUCKET || "musify-private-artwork";
const ownerId = process.env.OWNER_USER_ID;
const maxImage = 10485760;
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const need = (name) => {
  if (!process.env[name])
    throw Error(`Set ${name} first (see the instructions).`);
  return process.env[name];
};
const say = (...a) => console.log(...a);

// ---------- 1. read the local catalog ----------
if (!existsSync(dbDir)) throw Error(`Local database not found: ${dbDir}`);
if (!existsSync(mediaDir))
  throw Error(`Local media folder not found: ${mediaDir}`);
const local = new PGlite(dbDir);
const q = async (sql, params = []) => (await local.query(sql, params)).rows;

const tracks = await q(
  `select * from music.tracks where status='published' ${includeFixtures ? "" : "and content_kind='recording'"} order by created_at`,
);
if (!tracks.length)
  throw Error("No published songs found in the local database.");
const ids = (rows, col = "id") => [
  ...new Set(rows.map((r) => r[col]).filter(Boolean)),
];
const byIds = (table, col, list) =>
  list.length
    ? q(`select * from music.${table} where ${col} = any($1::uuid[])`, [list])
    : [];

const trackIds = ids(tracks);
const trackArtists = await byIds("track_artists", "track_id", trackIds);
const albumTracks = await byIds("album_tracks", "track_id", trackIds);
const trackSources = await byIds("track_sources", "track_id", trackIds);
const artists = await byIds("artists", "id", ids(trackArtists, "artist_id"));
const albums = await byIds("albums", "id", ids(albumTracks, "album_id"));
const permissions = await byIds(
  "content_permissions",
  "track_source_id",
  ids(trackSources),
);
const playlists = await q(
  `select * from music.playlists where kind='editorial' and is_published order by created_at`,
);
const playlistItems = (
  await byIds("playlist_items", "playlist_id", ids(playlists))
).filter((i) => trackIds.includes(i.track_id));
const homeCollections = await q(
  `select * from music.home_collections where is_published order by locale, position`,
);
const homeItemsAll = await byIds(
  "home_collection_items",
  "collection_id",
  ids(homeCollections),
);
const albumIds = new Set(ids(albums)),
  artistIds = new Set(ids(artists)),
  playlistIds = new Set(ids(playlists));
const trackIdSet = new Set(trackIds);
const homeItems = homeItemsAll.filter(
  (i) =>
    (i.track_id && trackIdSet.has(i.track_id)) ||
    (i.album_id && albumIds.has(i.album_id)) ||
    (i.artist_id && artistIds.has(i.artist_id)) ||
    (i.playlist_id && playlistIds.has(i.playlist_id)),
);
const keepCollections = homeCollections.filter((c) =>
  homeItems.some((i) => i.collection_id === c.id),
);

const assetIds = [
  ...ids(tracks, "audio_asset_id"),
  ...ids(albums, "cover_asset_id"),
  ...ids(artists, "image_asset_id"),
  ...ids(artists, "hero_asset_id"),
  ...ids(playlists, "cover_asset_id"),
];
const assets = await byIds("media_assets", "id", [...new Set(assetIds)]);
const sourceIds = [
  ...new Set([...ids(assets, "source_id"), ...ids(trackSources, "source_id")]),
];
const sources = await byIds("catalog_sources", "id", sourceIds);

// ---------- 2. check the files ----------
const problems = [];
const files = new Map(); // asset id -> { file, bytes, sha, size }
let totalBytes = 0;
for (const a of assets) {
  const m = /^personal\/([0-9a-f-]{36}\.(?:jpg|png|mp3|m4a|wav))$/.exec(
    a.storage_key,
  );
  if (!m) {
    problems.push(`asset ${a.id}: unexpected storage key ${a.storage_key}`);
    continue;
  }
  const file = path.join(mediaDir, m[1]);
  if (!existsSync(file)) {
    problems.push(`asset ${a.id}: file missing: ${m[1]}`);
    continue;
  }
  const buf = await readFile(file);
  const sha = createHash("sha256").update(buf).digest("hex");
  if (Number(a.byte_size) !== buf.length)
    problems.push(
      `asset ${a.id}: size differs (db ${a.byte_size}, file ${buf.length})`,
    );
  if (a.sha256 && a.sha256 !== sha)
    problems.push(`asset ${a.id}: checksum differs from the database`);
  if (a.kind === "image" && buf.length > maxImage)
    problems.push(`asset ${a.id}: cover larger than 10 MiB`);
  files.set(a.id, { file, buf, sha });
  totalBytes += buf.length;
}
const wildcard = permissions.filter((p) => p.territory !== "*").length;
const audioAssets = assets.filter((a) => a.kind === "audio");
const imageAssets = assets.filter((a) => a.kind === "image");

say("\n=== Plan ===");
say(
  `songs: ${tracks.length}   artists: ${artists.length}   albums: ${albums.length}`,
);
say(`playlists: ${playlists.length}   home shelves: ${keepCollections.length}`);
say(
  `audio files: ${audioAssets.length}   cover files: ${imageAssets.length} (+${imageAssets.length * 3} resized copies)`,
);
say(
  `total size to upload: ${(totalBytes / 1048576).toFixed(1)} MiB (Supabase free storage limit is 1024 MiB)`,
);
say(
  `permissions: ${permissions.length} (${wildcard} limited to a country; they will be set to '*' = everywhere)`,
);
if (problems.length) {
  say("\nPROBLEMS (fix these first):");
  problems.slice(0, 25).forEach((p) => say(" -", p));
  if (problems.length > 25) say(` ...and ${problems.length - 25} more`);
}
if (!apply) {
  say(
    problems.length
      ? "\nDry run finished WITH PROBLEMS. Nothing was changed."
      : "\nDry run finished. Nothing was changed. Add --apply to upload.",
  );
  process.exit(problems.length ? 1 : 0);
}
if (problems.length)
  throw Error("Refusing to upload while there are problems.");
if (!ownerId || !uuidRe.test(ownerId))
  throw Error("Set OWNER_USER_ID to your app user id.");

// ---------- 3. upload files ----------
const storage = createClient(
  need("SUPABASE_URL"),
  need("SUPABASE_SECRET_KEY"),
  {
    auth: { persistSession: false, autoRefreshToken: false },
  },
).storage;
const put = async (bucket, key, body, contentType) => {
  const { error } = await storage
    .from(bucket)
    .upload(key, body, { contentType, upsert: true });
  if (error) throw Error(`upload failed for ${key}: ${error.message}`);
};
let done = 0;
for (const a of assets) {
  const f = files.get(a.id);
  if (a.kind === "audio") {
    await put(audioBucket, a.storage_key, f.buf, a.mime_type);
  } else {
    await put(artworkBucket, a.storage_key, f.buf, a.mime_type);
    for (const w of [128, 320, 768]) {
      const small = await sharp(f.buf, { limitInputPixels: 16777216 })
        .rotate()
        .resize(w, w, { fit: "cover", withoutEnlargement: true })
        .jpeg({ quality: 82, mozjpeg: true })
        .toBuffer();
      await put(
        artworkBucket,
        `artwork/${a.id}-${f.sha}-${w}.jpg`,
        small,
        "image/jpeg",
      );
    }
  }
  a.sha256 = f.sha; // the server needs this on image rows
  say(`uploaded ${++done}/${assets.length}  ${a.kind}`);
}

// ---------- 4. copy catalog rows ----------
const hosted = new pg.Client({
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
await hosted.connect();
const colInfo = new Map();
const columnsOf = async (table) => {
  if (!colInfo.has(table)) {
    const { rows } = await hosted.query(
      `select column_name, data_type from information_schema.columns
       where table_schema='music' and table_name=$1 and is_generated='NEVER'`,
      [table],
    );
    colInfo.set(table, rows);
  }
  return colInfo.get(table);
};
const insertRows = async (table, rows) => {
  if (!rows.length) return 0;
  const cols = (await columnsOf(table)).filter((c) => c.column_name in rows[0]);
  let n = 0;
  for (const row of rows) {
    const vals = cols.map((c) => {
      let v = row[c.column_name];
      if (typeof v === "bigint") v = v.toString();
      if (
        v !== null &&
        v !== undefined &&
        (c.data_type === "jsonb" || c.data_type === "json")
      )
        v = JSON.stringify(v);
      return v ?? null;
    });
    const res = await hosted.query(
      `insert into music.${table} (${cols.map((c) => `"${c.column_name}"`).join(",")})
       values (${cols.map((_, i) => `$${i + 1}`).join(",")}) on conflict do nothing`,
      vals,
    );
    n += res.rowCount;
  }
  say(`${table}: ${n} new of ${rows.length}`);
  return n;
};
try {
  await hosted.query("begin");
  await hosted.query("set local role music_admin");
  await insertRows("catalog_sources", sources);
  await insertRows("media_assets", assets);
  await insertRows("artists", artists);
  await insertRows("albums", albums);
  await insertRows("tracks", tracks);
  await insertRows("track_artists", trackArtists);
  await insertRows("album_tracks", albumTracks);
  await insertRows("track_sources", trackSources);
  await insertRows(
    "content_permissions",
    permissions.map((p) => ({ ...p, territory: "*" })),
  );
  await hosted.query(
    `insert into music.profiles (user_id, display_name) values ($1, 'Owner') on conflict (user_id) do nothing`,
    [ownerId],
  );
  await insertRows(
    "playlists",
    playlists.map((p) => ({ ...p, user_id: ownerId })),
  );
  await insertRows(
    "playlist_items",
    playlistItems.map((i) => ({ ...i, user_id: ownerId })),
  );
  await insertRows("home_collections", keepCollections);
  await insertRows("home_collection_items", homeItems);
  await hosted.query("commit");
} catch (error) {
  await hosted.query("rollback").catch(() => {});
  throw error;
}

// ---------- 5. verify ----------
const counts = await hosted.query(
  `select (select count(*) from music.tracks where status='published') tracks,
          (select count(*) from music.media_assets where status='ready') assets`,
);
say("\nHosted catalog now:", counts.rows[0]);
let bad = 0;
for (const a of audioAssets) {
  const bucket = audioBucket;
  const { data, error } = await storage
    .from(bucket)
    .createSignedUrl(a.storage_key, 60);
  if (error) {
    bad++;
    continue;
  }
  const head = await fetch(data.signedUrl, { method: "HEAD" });
  if (
    !head.ok ||
    Number(head.headers.get("content-length")) !== Number(a.byte_size)
  )
    bad++;
}
say(
  bad
    ? `WARNING: ${bad} audio files did not verify.`
    : "All audio files verified in storage.",
);
await hosted.end();
await local.close();
say("\nDone. Open the app and pull to refresh.");
