export function voiceSocketUrl(
  origin: string,
  id: string,
  configuredOrigin?: string,
) {
  const base = new URL(configuredOrigin?.trim() || origin);
  if (
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    base.pathname !== "/"
  )
    throw Error(
      "Voice gateway must be an HTTP(S) origin without a path or credentials.",
    );
  const url = new URL(`/voice/${encodeURIComponent(id)}`, base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}
export class PcmEncoder {
  private phase = 0;
  private pending: number[] = [];
  constructor(private sampleRate: number) {
    if (
      !Number.isFinite(sampleRate) ||
      sampleRate < 16000 ||
      sampleRate > 192000
    )
      throw Error("Unsupported microphone rate.");
  }
  push(samples: Float32Array) {
    const frames: Uint8Array[] = [];
    for (let i = 0; i < samples.length; i++) {
      this.phase += 16000;
      if (this.phase >= this.sampleRate) {
        this.phase -= this.sampleRate;
        const value = Math.max(-1, Math.min(1, samples[i]));
        this.pending.push(
          value < 0 ? Math.trunc(value * 32768) : Math.trunc(value * 32767),
        );
      }
      if (this.pending.length === 320) {
        const bytes = new Uint8Array(640),
          view = new DataView(bytes.buffer);
        this.pending.forEach((value, j) => view.setInt16(j * 2, value, true));
        frames.push(bytes);
        this.pending = [];
      }
    }
    return frames;
  }
}
export function encodeBase64(data: Uint8Array) {
  let s = "";
  for (const value of data) s += String.fromCharCode(value);
  return btoa(s);
}
export function decodePcm(data: string, mime: string) {
  const match = /^audio\/pcm;rate=(16000|24000|48000)$/.exec(mime);
  if (!match || data.length > 350000) throw Error("Unsupported voice output.");
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  if (!bytes.length || bytes.length % 2) throw Error("Invalid voice audio.");
  const samples = new Float32Array(bytes.length / 2),
    view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++)
    samples[i] = view.getInt16(i * 2, true) / 32768;
  return { samples, rate: Number(match[1]) };
}
