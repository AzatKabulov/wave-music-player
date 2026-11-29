// Shared helpers for the scripts that add recordings to the personal-test
// catalog (apps/api/data/personal-postgres + personal-media). Rows are written
// the same way apps/api/src/seed.mjs writes the fixture catalog.
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { createDatabase } from "../../apps/api/src/database.mjs";

export const OWNER = "10000000-0000-4000-8000-000000000999";
export const mediaDir = new URL(
  "../../apps/api/data/personal-media/",
  import.meta.url,
);
const PERSONAL_PORT = 4103;

// Deterministic UUIDs, so re-running a script never duplicates anything.
export const uid = (key, namespace = "wave-original") => {
  const h = createHash("sha1").update(`${namespace}:${key}`).digest("hex");
  const variant = ((parseInt(h[16], 16) & 3) | 8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

const listening = (host) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port: PERSONAL_PORT, timeout: 800 });
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => (socket.destroy(), resolve(false)));
  });

// PGlite allows one process, so refuse to open the database under a live API.
export async function assertApiStopped() {
  const hosts = new Set([
    "127.0.0.1",
    ...Object.values(networkInterfaces())
      .flat()
      .filter((x) => x?.family === "IPv4")
      .map((x) => x.address),
  ]);
  for (const host of hosts)
    if (await listening(host)) {
      console.error(
        `The personal API is running on ${host}:${PERSONAL_PORT}. Stop it first (PGlite allows one process), then re-run.`,
      );
      process.exit(1);
    }
}

// Opens the personal database and runs `fn(client)` in one transaction.
export async function withCatalog(fn) {
  await assertApiStopped();
  await mkdir(mediaDir, { recursive: true });
  const db = await createDatabase({ mode: "local", personalTest: true });
  try {
    return await db.system(fn);
  } finally {
    await db.close();
  }
}

export async function ensureOwner(c) {
  await c.query(
    "insert into auth.users(id) values($1) on conflict do nothing",
    [OWNER],
  );
  await c.query(
    "insert into music.profiles(user_id,display_name) values($1,'Wave Studio') on conflict(user_id) do nothing",
    [OWNER],
  );
}

export const ensureSource = (c, { id, name, evidence }) =>
  c.query(
    "insert into music.catalog_sources(id,name,kind,agreement_ref) values($1,$2,'direct',$3) on conflict(id) do nothing",
    [id, name, evidence],
  );

export const ensureArtist = (c, { id, name, bio }) =>
  c.query(
    "insert into music.artists(id,name,search_text,bio,status) values($1,$2,$2,$3,'published') on conflict(id) do nothing",
    [id, name, bio],
  );

export const ensureAlbum = (
  c,
  { id, title, artist, releaseType = "album", expectedTracks = null },
) =>
  c.query(
    "insert into music.albums(id,title,search_text,release_date,status,release_type,expected_track_count,completeness) values($1,$2,$3,'2026-11-01','published',$4,$5,$6) on conflict(id) do nothing",
    [
      id,
      title,
      `${title} ${artist}`,
      releaseType,
      expectedTracks,
      expectedTracks ? "complete" : "partial",
    ],
  );

// Adds one published, streamable recording. Returns false if it already exists.
export async function addTrack(c, t) {
  const known = await c.query("select 1 from music.tracks where id=$1", [t.id]);
  if (known.rows.length) return false;
  await c.query(
    "insert into music.media_assets(id,source_id,kind,storage_key,mime_type,byte_size,sha256,status,bitrate_kbps,container,codec,sample_rate,channels,measured_duration_ms,validation_state,metadata_source) values($1,$2,'audio',$3,$4,$5,$6,'ready',$7,$8,$9,$10,$11,$12,'validated',$13)",
    [
      t.assetId,
      t.sourceId,
      `personal/${t.assetId}.${t.ext}`,
      t.mime,
      t.size,
      t.sha256,
      t.bitrateKbps ?? null,
      t.container,
      t.codec,
      t.sampleRate,
      t.channels,
      t.durationMs,
      t.metadataSource,
    ],
  );
  await c.query(
    "insert into music.tracks(id,title,search_text,duration_ms,explicit,language_code,genres,audio_asset_id,status,content_kind,explicit_state,version_label) values($1,$2,$3,$4,false,'zxx',$5,$6,'published','recording','clean',$7)",
    [
      t.id,
      t.title,
      [t.title, t.artist, t.album, t.versionLabel].filter(Boolean).join(" "),
      t.durationMs,
      [t.genre],
      t.assetId,
      t.versionLabel ?? null,
    ],
  );
  await c.query(
    "insert into music.track_artists(track_id,artist_id) values($1,$2)",
    [t.id, t.artistId],
  );
  await c.query(
    "insert into music.album_tracks(album_id,track_id,track_number) values($1,$2,$3)",
    [t.albumId, t.id, t.number],
  );
  const mapping = (
    await c.query(
      "insert into music.track_sources(track_id,source_id,external_id) values($1,$2,$3) returning id",
      [t.id, t.sourceId, t.id],
    )
  ).rows[0].id;
  await c.query(
    "insert into music.content_permissions(track_source_id,territory,valid_from,evidence_ref,status) values($1,'*',now(),$2,'active')",
    [mapping, t.evidence],
  );
  return true;
}

export async function ensurePlaylist(
  c,
  { id, title, description, trackIds, itemKey },
) {
  await c.query(
    "insert into music.playlists(id,user_id,title,description,kind,is_published) values($1,$2,$3,$4,'editorial',true) on conflict(id) do nothing",
    [id, OWNER, title, description],
  );
  for (const [position, trackId] of trackIds.entries())
    await c.query(
      "insert into music.playlist_items(id,playlist_id,user_id,track_id,position) values($1,$2,$3,$4,$5) on conflict(id) do nothing",
      [itemKey(position), id, OWNER, trackId, position],
    );
}
