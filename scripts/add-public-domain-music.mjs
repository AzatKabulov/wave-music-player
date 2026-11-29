// Adds real, copyright-free recordings from Wikimedia Commons to the personal
// test catalog. Only files whose Commons license is "Public domain" or "CC0"
// are accepted (checked live for every file), and each download is verified as
// a real MP3 before it is stored. Sources and licenses are written to
// apps/api/data/personal-media/provenance-public-domain.json.
//
//   1. Stop the personal API (npm run test:phones), PGlite allows one process.
//   2. node scripts/add-public-domain-music.mjs      (needs internet; downloads about 150 MB)
//   3. Restart the API and refresh Wave on the phones.
//
// Safe to repeat: files are cached and existing rows are left alone.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  addTrack,
  assertApiStopped,
  ensureAlbum,
  ensureArtist,
  ensureOwner,
  ensurePlaylist,
  ensureSource,
  mediaDir,
  uid as stableUid,
  withCatalog,
} from "./lib/personal-catalog.mjs";
import { inspectMp3 } from "./lib/mp3.mjs";

const NS = "wave-public-domain";
const uid = (key) => stableUid(key, NS);
const API = "https://commons.wikimedia.org/w/api.php";
const UA =
  "WaveMusicPlayerPrototype/0.1 (educational prototype; public-domain audio import)";
const LICENSES = new Set(["public domain", "cc0", "cc0 1.0"]);
const METADATA_SOURCE = "scripts/add-public-domain-music.mjs";
const PIANO = new Set(["Kimiko Ishizaka", "Frédéric Chopin", "Erik Satie"]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function fetchRetry(url, parse) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, {
      headers: { "user-agent": UA },
      signal: AbortSignal.timeout(180000),
    });
    if (res.status === 429 || res.status >= 500) {
      await sleep(
        (Number(res.headers.get("retry-after")) || 4 * 2 ** attempt) * 1000,
      );
      continue;
    }
    if (!res.ok) throw Error(`HTTP ${res.status} for ${url}`);
    return parse(res);
  }
  throw Error(`Gave up after repeated rate limiting: ${url}`);
}

const plan = JSON.parse(
  await readFile(
    process.argv[2] ??
      new URL("./data/public-domain-music.json", import.meta.url),
    "utf8",
  ),
);
await assertApiStopped();

// 1. Ask Commons for each file's current license and MP3 location.
const found = new Map();
for (let i = 0; i < plan.length; i += 20) {
  const query = new URLSearchParams({
    action: "query",
    format: "json",
    formatversion: "2",
    titles: plan
      .slice(i, i + 20)
      .map((t) => `File:${t.file}`)
      .join("|"),
    prop: "imageinfo|videoinfo",
    iiprop: "url|mime|extmetadata",
    iiextmetadatafilter: "LicenseShortName",
    viprop: "derivatives",
  });
  const data = await fetchRetry(`${API}?${query}`, (r) => r.json());
  for (const page of data.query?.pages ?? []) {
    const info = page.imageinfo?.[0];
    if (!info) continue;
    const derivative = page.videoinfo?.[0]?.derivatives?.find(
      (d) => d.type === "audio/mpeg",
    );
    found.set(page.title.slice(5), {
      license: info.extmetadata?.LicenseShortName?.value ?? "",
      mp3Url: info.mime === "audio/mpeg" ? info.url : derivative?.src,
    });
  }
  await sleep(1500);
}

// 2. Download and verify every accepted file.
const tracks = [];
const provenance = [];
for (const [index, entry] of plan.entries()) {
  const meta = found.get(entry.file);
  const label = `${index + 1}/${plan.length} ${entry.title}`;
  if (!meta || !LICENSES.has(meta.license.trim().toLowerCase())) {
    console.warn(
      `SKIP ${label}: license is "${meta?.license ?? "unknown"}", not public domain/CC0.`,
    );
    continue;
  }
  if (
    !meta.mp3Url ||
    new URL(meta.mp3Url).hostname !== "upload.wikimedia.org"
  ) {
    console.warn(`SKIP ${label}: no MP3 available from upload.wikimedia.org.`);
    continue;
  }
  const assetId = uid(`asset:${entry.file}`);
  const path = new URL(`${assetId}.mp3`, mediaDir);
  let audio = await readFile(path).catch(() => null);
  if (!audio) {
    try {
      audio = await fetchRetry(meta.mp3Url, async (r) =>
        Buffer.from(await r.arrayBuffer()),
      );
      inspectMp3(audio);
    } catch (error) {
      console.warn(`SKIP ${label}: ${error.message}`);
      continue;
    }
    await writeFile(path, audio);
    console.log(
      `downloaded ${label} (${(audio.length / 1048576).toFixed(1)} MB)`,
    );
    await sleep(1000);
  }
  const mp3 = inspectMp3(audio);
  if (mp3.durationMs < 20000 || mp3.durationMs > 1200000) {
    console.warn(
      `SKIP ${label}: unexpected length ${Math.round(mp3.durationMs / 1000)} s.`,
    );
    continue;
  }
  const page = `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(entry.file.replaceAll(" ", "_"))}`;
  const sha256 = createHash("sha256").update(audio).digest("hex");
  tracks.push({
    entry,
    assetId,
    audio,
    mp3,
    sha256,
    license: meta.license.trim(),
    page,
  });
  provenance.push({
    title: entry.title,
    artist: entry.artist,
    performer: entry.performer ?? null,
    commonsFile: entry.file,
    commonsPage: page,
    license: meta.license.trim(),
    downloadUrl: meta.mp3Url,
    sha256,
    bytes: audio.length,
    checkedAt: new Date().toISOString(),
  });
}
if (!tracks.length)
  throw Error("No tracks could be prepared; nothing was added.");
await writeFile(
  new URL("provenance-public-domain.json", mediaDir),
  JSON.stringify(provenance, null, 2),
);

// 3. Write the catalog rows.
const sourceId = uid("source");
const artistId = (name) => uid(`artist:${name}`);
const albumId = (name) => uid(`album:${name}`);
const groupBy = (list, key) =>
  list.reduce(
    (map, item) => map.set(key(item), [...(map.get(key(item)) ?? []), item]),
    new Map(),
  );
let added = 0;
await withCatalog(async (c) => {
  await ensureOwner(c);
  await ensureSource(c, {
    id: sourceId,
    name: "Wikimedia Commons public-domain recordings",
    evidence:
      "https://commons.wikimedia.org/ (license checked per file; see provenance-public-domain.json)",
  });
  for (const [artist, list] of groupBy(tracks, (t) => t.entry.artist)) {
    const performers = [
      ...new Set(list.map((t) => t.entry.performer).filter(Boolean)),
    ];
    await ensureArtist(c, {
      id: artistId(artist),
      name: artist,
      bio: `Public-domain recordings from Wikimedia Commons${performers.length ? `, performed by ${performers.join(", ")}` : ""}.`,
    });
  }
  const albums = groupBy(tracks, (t) => t.entry.album);
  for (const [album, list] of albums)
    await ensureAlbum(c, {
      id: albumId(album),
      title: album,
      artist: list[0].entry.artist,
      releaseType: list.length === 1 ? "single" : "compilation",
    });
  const numbers = new Map();
  for (const t of tracks) {
    const { entry } = t;
    const number = (numbers.get(entry.album) ?? 0) + 1;
    numbers.set(entry.album, number);
    t.id = uid(`track:${entry.file}`);
    const created = await addTrack(c, {
      id: t.id,
      assetId: t.assetId,
      sourceId,
      title: entry.title,
      artist: entry.artist,
      album: entry.album,
      artistId: artistId(entry.artist),
      albumId: albumId(entry.album),
      number,
      genre: entry.genre,
      versionLabel: entry.performer,
      durationMs: t.mp3.durationMs,
      size: t.audio.length,
      sha256: t.sha256,
      bitrateKbps: Math.min(512, Math.max(16, t.mp3.bitrateKbps)),
      ext: "mp3",
      mime: "audio/mpeg",
      container: "mp3",
      codec: "mp3",
      sampleRate: t.mp3.sampleRate,
      channels: t.mp3.channels,
      metadataSource: METADATA_SOURCE,
      evidence: `Wikimedia Commons, ${t.license}: ${t.page}`.slice(0, 1000),
    });
    if (created) added++;
  }
  const playlists = [
    [
      "Public domain: Piano",
      "Bach, Chopin and Satie at the piano. All CC0 or public domain.",
      (t) => PIANO.has(t.entry.artist),
    ],
    [
      "Public domain: Orchestra & marches",
      "Mozart overtures and symphony plus brass-band marches.",
      (t) => !PIANO.has(t.entry.artist),
    ],
  ];
  for (const [title, description, keep] of playlists)
    await ensurePlaylist(c, {
      id: uid(`playlist:${title}`),
      title,
      description,
      trackIds: tracks.filter(keep).map((t) => t.id),
      itemKey: (position) => uid(`item:${title}:${position}`),
    });
});
console.log(
  `Done. ${added} new tracks added (${tracks.length - added} already present, ${plan.length - tracks.length} skipped). Audio: ${fileURLToPath(mediaDir)}`,
);
