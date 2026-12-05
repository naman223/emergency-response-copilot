// The browser resamples through AudioContext. Transfer microphone samples in
// small batches; application code converts them to bounded 16 kHz PCM frames.
class VoiceCapture extends AudioWorkletProcessor {
  process(inputs) {
    const samples = inputs[0]?.[0];
    if (samples) this.port.postMessage(new Float32Array(samples));
    return true;
  }
}
registerProcessor("copilot-voice-capture", VoiceCapture);
