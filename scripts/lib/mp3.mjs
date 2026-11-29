// Minimal MPEG audio Layer III reader: validates an MP3 and measures its real
// duration by walking every frame, so no ffprobe/ffmpeg is needed on the PC.
const BITRATE_V1 = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
];
const BITRATE_V2 = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160,
];
const RATES = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};

export function inspectMp3(buf) {
  let pos = 0;
  if (buf.toString("latin1", 0, 3) === "ID3" && buf.length > 10) {
    const size =
      ((buf[6] & 0x7f) << 21) |
      ((buf[7] & 0x7f) << 14) |
      ((buf[8] & 0x7f) << 7) |
      (buf[9] & 0x7f);
    pos = 10 + size + (buf[5] & 0x10 ? 10 : 0);
  }
  let frames = 0;
  let samples = 0;
  let kbpsTotal = 0;
  let sampleRate = 0;
  let channels = 0;
  let audioBytes = 0;
  while (pos + 4 <= buf.length) {
    const h = buf.readUInt32BE(pos);
    const version = (h >>> 19) & 3;
    const layer = (h >>> 17) & 3;
    const bitrateIndex = (h >>> 12) & 15;
    const rateIndex = (h >>> 10) & 3;
    if (
      h >>> 21 !== 0x7ff ||
      version === 1 ||
      layer !== 1 || // Layer III only
      bitrateIndex === 0 ||
      bitrateIndex === 15 ||
      rateIndex === 3
    ) {
      pos++;
      continue;
    }
    const kbps = (version === 3 ? BITRATE_V1 : BITRATE_V2)[bitrateIndex];
    const rate = RATES[version][rateIndex];
    const padding = (h >>> 9) & 1;
    const length =
      version === 3
        ? Math.floor((144000 * kbps) / rate) + padding
        : Math.floor((72000 * kbps) / rate) + padding;
    if (pos + length > buf.length + 1) break;
    if (!frames) {
      sampleRate = rate;
      channels = ((h >>> 6) & 3) === 3 ? 1 : 2;
    }
    frames++;
    samples += version === 3 ? 1152 : 576;
    kbpsTotal += kbps;
    audioBytes += length;
    pos += length;
  }
  if (frames < 10 || !sampleRate) throw Error("Not a valid MP3 file.");
  return {
    durationMs: Math.round((samples / sampleRate) * 1000),
    sampleRate,
    channels,
    bitrateKbps: Math.round(kbpsTotal / frames),
    frames,
    audioBytes,
  };
}
