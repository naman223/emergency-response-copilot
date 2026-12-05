import { it, expect } from "vitest";
import {
  PcmEncoder,
  decodePcm,
  voiceSocketUrl,
} from "../src/features/voice/audio";
it("encodes bounded PCM16 at 16kHz across microphone chunk boundaries", () => {
  const encoder = new PcmEncoder(48000);
  const all = [
    ...encoder.push(new Float32Array(1000).fill(0.5)),
    ...encoder.push(new Float32Array(920).fill(0.5)),
  ];
  expect(all).toHaveLength(2);
  expect(all[0].byteLength).toBe(640);
  expect(new DataView(all[0].buffer).getInt16(0, true)).toBeCloseTo(16383, 0);
});
it("decodes signed PCM without accepting arbitrary audio formats or odd bytes", () => {
  const encoded = Buffer.from([0, 128, 255, 127]).toString("base64");
  expect(decodePcm(encoded, "audio/pcm;rate=24000").samples[0]).toBe(-1);
  expect(() => decodePcm(encoded, "audio/mpeg")).toThrow();
  expect(() => decodePcm("AA==", "audio/pcm;rate=24000")).toThrow();
});
it("uses same-origin voice proxy and never places a token in the URL", () => {
  expect(voiceSocketUrl("https://demo.example", "case")).toBe(
    "wss://demo.example/voice/case",
  );
  expect(voiceSocketUrl("http://127.0.0.1:5173", "case")).toBe(
    "ws://127.0.0.1:5173/voice/case",
  );
});

it("routes cloud voice directly to its configured HTTPS origin without credentials in the URL", () => {
  expect(
    voiceSocketUrl("https://hosting.example", "case", "https://voice.example"),
  ).toBe("wss://voice.example/voice/case");
  for (const bad of [
    "https://user:password@voice.example",
    "https://voice.example?token=secret",
    "https://voice.example/path",
    "javascript:alert(1)",
  ])
    expect(() =>
      voiceSocketUrl("https://hosting.example", "case", bad),
    ).toThrow();
});
