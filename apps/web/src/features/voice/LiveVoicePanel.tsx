import { useEffect, useRef, useState } from "react";
import { Mic, MicOff, PhoneOff, Radio } from "lucide-react";
import type { Incident } from "@copilot/contracts";
import { ensureUser } from "../../firebase";
import { decodePcm, encodeBase64, PcmEncoder, voiceSocketUrl } from "./audio";
type Resource = {
  closed: boolean;
  socket?: WebSocket;
  context?: AudioContext;
  stream?: MediaStream;
  processor?: AudioWorkletNode;
  source?: MediaStreamAudioSourceNode;
  timer?: ReturnType<typeof setTimeout>;
  deadline?: ReturnType<typeof setTimeout>;
  sources: Set<AudioBufferSourceNode>;
  next: number;
  acceptAudio: boolean;
  muted: boolean;
  sourceTurns: number;
  partialSpeech: boolean;
  reviewReady: boolean;
};
type Caption = { speaker: string; text: string };
const preparationLabels: Record<string, string> = {
  drafting_report: "Drafting incident report",
  checking_evidence: "Checking evidence and consistency",
  repairing_report: "Reconciling assessment details",
  updating_context: "Saving checked report",
};
export function LiveVoicePanel({
  incident,
  enabled,
  disabled,
  onRefresh,
  onBusyChange,
}: {
  incident: Incident;
  enabled: boolean;
  disabled: boolean;
  onRefresh: () => Promise<unknown>;
  onBusyChange: (busy: boolean) => void;
}) {
  const resource = useRef<Resource | undefined>(undefined);
  const callbacks = useRef({ onRefresh, onBusyChange });
  callbacks.current = { onRefresh, onBusyChange };
  const [state, setState] = useState("idle"),
    [error, setError] = useState(""),
    [muted, setMuted] = useState(false),
    [captions, setCaptions] = useState<Caption[]>([]),
    [partial, setPartial] = useState<Caption>(),
    [action, setAction] = useState(""),
    [elapsed, setElapsed] = useState(0),
    [latency, setLatency] = useState<number>(),
    [tokens, setTokens] = useState(0),
    [assistantSpeaking, setAssistantSpeaking] = useState(false),
    [replyPending, setReplyPending] = useState(false),
    [hasAgentReply, setHasAgentReply] = useState(false),
    [userSpeaking, setUserSpeaking] = useState(false),
    [preparationStage, setPreparationStage] = useState("Saving final speech"),
    [preparationSeconds, setPreparationSeconds] = useState(0);
  const live = !["idle", "ended", "error"].includes(state),
    closed = ["approved", "closed"].includes(incident.reviewState);
  const micListening = state === "listening" && !muted && !closed;
  const guidance = (() => {
    if (closed) return ["Microphone off", "This incident is read-only."];
    if (!live)
      return [
        "Microphone off",
        "Choose Start live voice or Reconnect voice to speak. You can also use text.",
      ];
    if (state === "connecting")
      return [
        "Connecting voice…",
        "Wait for the microphone listening cue before speaking.",
      ];
    if (state === "ending")
      return [
        "Microphone off",
        "Saving your final speech. Check the transcript before leaving.",
      ];
    if (state === "preparing")
      return [
        preparationStage,
        "Microphone paused. Your saved speech is retained; review becomes available after the checks pass.",
      ];
    if (state === "review")
      return [
        "Microphone paused for review",
        "Choose Add a spoken correction to speak again, or review the incident below.",
      ];
    if (state === "needs_review")
      return [
        "Microphone paused",
        "New speech was saved. Choose Finish voice and review to update the assessment.",
      ];
    if (muted)
      return ["Microphone muted", "Choose Unmute before speaking your answer."];
    if (assistantSpeaking)
      return [
        "Coordinator is speaking",
        "Microphone is on. Listen, or interrupt to correct details.",
      ];
    if (userSpeaking)
      return [
        "Listening to you",
        "Keep speaking. Your words will appear in the captions below.",
      ];
    if (replyPending)
      return [
        "Answer received",
        "The coordinator is responding. Your microphone is still on.",
      ];
    if (hasAgentReply)
      return [
        "Speak your answer now",
        "Microphone is on — answer aloud. No need to type or press Record.",
      ];
    return [
      "Microphone listening — speak now",
      "Describe the incident aloud. Your words will appear in the captions below.",
    ];
  })();
  const playbackStop = (r: Resource) => {
    for (const source of r.sources) {
      try {
        source.stop();
      } catch {}
    }
    r.sources.clear();
    r.next = 0;
  };
  function end(message?: string, force = false) {
    const pending = resource.current;
    if (
      !message &&
      !force &&
      pending?.socket?.readyState === WebSocket.OPEN &&
      !pending.closed
    ) {
      pending.acceptAudio = false;
      pending.stream?.getAudioTracks().forEach((t) => (t.enabled = false));
      pending.socket.send(JSON.stringify({ type: "end" }));
      setState("ending");
      pending.deadline = setTimeout(
        () =>
          end(
            "Voice ended before final speech was acknowledged. Check the saved transcript.",
            true,
          ),
        7000,
      );
      return;
    }
    const r = resource.current;
    if (r) {
      r.closed = true;
      r.acceptAudio = false;
      clearTimeout(r.timer);
      clearTimeout(r.deadline);
      r.processor?.disconnect();
      r.source?.disconnect();
      r.stream?.getTracks().forEach((t) => t.stop());
      playbackStop(r);
      r.socket?.close();
      void r.context?.close();
    }
    resource.current = undefined;
    callbacks.current.onBusyChange(false);
    setAssistantSpeaking(false);
    setUserSpeaking(false);
    setReplyPending(false);
    setState(message ? "error" : "ended");
    if (message) setError(message);
    void callbacks.current.onRefresh().catch(() => {});
  }
  useEffect(
    () => () => {
      const r = resource.current;
      if (r) {
        r.closed = true;
        clearTimeout(r.timer);
        clearTimeout(r.deadline);
        r.stream?.getTracks().forEach((t) => t.stop());
        r.socket?.close();
        playbackStop(r);
        void r.context?.close();
      }
      callbacks.current.onBusyChange(false);
    },
    [],
  );
  useEffect(() => {
    if (!live) return;
    const at = Date.now();
    const timer = setInterval(
      () => setElapsed(Math.floor((Date.now() - at) / 1000)),
      1000,
    );
    return () => clearInterval(timer);
  }, [live]);
  useEffect(() => {
    if (state !== "preparing") return;
    const started = Date.now();
    setPreparationSeconds(0);
    const timer = setInterval(
      () => setPreparationSeconds(Math.floor((Date.now() - started) / 1000)),
      1000,
    );
    return () => clearInterval(timer);
  }, [state]);
  useEffect(() => {
    const r = resource.current;
    if (closed && r?.socket?.readyState === WebSocket.OPEN) {
      r.acceptAudio = false;
      r.reviewReady = false;
      r.muted = true;
      r.stream?.getAudioTracks().forEach((t) => (t.enabled = false));
      r.socket.send(JSON.stringify({ type: "status" }));
    }
  }, [closed]);
  async function start() {
    if (resource.current || closed || disabled) return;
    const r: Resource = {
      closed: false,
      sources: new Set(),
      next: 0,
      acceptAudio: false,
      muted: false,
      sourceTurns: incident.voiceTurnCount ?? 0,
      partialSpeech: false,
      reviewReady: false,
    };
    resource.current = r;
    setError("");
    setState("connecting");
    setMuted(false);
    setElapsed(0);
    setAction("");
    setTokens(0);
    setAssistantSpeaking(false);
    setReplyPending(false);
    setHasAgentReply(false);
    setUserSpeaking(false);
    callbacks.current.onBusyChange(true);
    r.deadline = setTimeout(() => {
      if (resource.current === r)
        end("Voice connection timed out. Use text or reconnect.");
    }, 15000);
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode)
        throw Error(
          "Live voice needs microphone access in a supported browser. Use text instead.",
        );
      r.context = new AudioContext();
      await r.context.resume();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (r.closed) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      r.stream = stream;
      await r.context.audioWorklet.addModule("/voice-capture.js");
      const user = await ensureUser(),
        token = await user.getIdToken();
      if (r.closed) return;
      const socket = new WebSocket(
        voiceSocketUrl(
          window.location.origin,
          incident.id,
          import.meta.env.VITE_VOICE_ORIGIN,
        ),
      );
      r.socket = socket;
      const encoder = new PcmEncoder(r.context.sampleRate);
      r.processor = new AudioWorkletNode(r.context, "copilot-voice-capture");
      r.source = r.context.createMediaStreamSource(stream);
      r.source.connect(r.processor);
      const silence = r.context.createGain();
      silence.gain.value = 0;
      r.processor.connect(silence);
      silence.connect(r.context.destination);
      r.processor.port.onmessage = (e) => {
        if (
          !r.acceptAudio ||
          r.muted ||
          r.closed ||
          socket.readyState !== WebSocket.OPEN
        )
          return;
        if (socket.bufferedAmount > 64000) {
          end("Voice upload is too slow. Your saved report remains available.");
          return;
        }
        for (const pcm of encoder.push(e.data))
          socket.send(
            JSON.stringify({ type: "audio", data: encodeBase64(pcm) }),
          );
      };
      socket.onopen = () => {
        if (!r.closed)
          socket.send(
            JSON.stringify({
              type: "auth",
              token,
              connectionId: crypto.randomUUID(),
            }),
          );
      };
      socket.onerror = () => {
        if (!r.closed)
          end(
            "Voice gateway unavailable. Start the local voice gateway or use text.",
          );
      };
      socket.onclose = () => {
        if (!r.closed)
          end(
            "Voice connection ended. Saved speech is available; reconnect or use text.",
          );
      };
      socket.onmessage = (event) => {
        if (r.closed) return;
        try {
          const m = JSON.parse(event.data);
          if (m.type === "ready") {
            clearTimeout(r.deadline);
            r.deadline = setTimeout(
              () =>
                end("Gemini did not respond in time. Reconnect or use text."),
              25000,
            );
            r.acceptAudio = true;
            setState("connecting");
            r.timer = setTimeout(
              () =>
                end(
                  "The three-minute voice session ended. Reconnect or review your saved report.",
                ),
              180000,
            );
          }
          if (m.type === "connected") {
            clearTimeout(r.deadline);
            setState("listening");
          }
          if (m.type === "transcript") {
            if (
              !["user", "agent"].includes(m.speaker) ||
              typeof m.text !== "string" ||
              m.text.length > 2000
            )
              throw Error("Invalid voice caption.");
            if (m.speaker === "user") {
              r.partialSpeech = !!m.partial;
              if (!m.partial) r.sourceTurns++;
              if (r.reviewReady) {
                r.reviewReady = false;
                setState("needs_review");
                callbacks.current.onBusyChange(true);
              }
              setUserSpeaking(m.partial);
              setReplyPending(!m.partial);
            } else {
              setUserSpeaking(false);
              setReplyPending(true);
            }
            if (m.partial)
              setPartial((p) => ({
                speaker: m.speaker,
                text: (p && p.speaker === m.speaker ? p.text : "") + m.text,
              }));
            else {
              setCaptions((c) => [
                ...c.slice(-59),
                { speaker: m.speaker, text: m.text },
              ]);
              setPartial(undefined);
            }
          }
          if (m.type === "audio" && r.context) {
            const { samples, rate } = decodePcm(m.data, m.mimeType),
              ctx = r.context;
            if (r.next - ctx.currentTime > 8)
              throw Error("Voice playback fell behind. Reconnect to continue.");
            const buffer = ctx.createBuffer(1, samples.length, rate);
            buffer.copyToChannel(new Float32Array(samples), 0);
            const source = ctx.createBufferSource();
            source.buffer = buffer;
            source.connect(ctx.destination);
            r.sources.add(source);
            setAssistantSpeaking(true);
            source.onended = () => {
              r.sources.delete(source);
              if (!r.closed && resource.current === r && r.sources.size === 0)
                setAssistantSpeaking(false);
            };
            r.next = Math.max(r.next, ctx.currentTime + 0.025);
            source.start(r.next);
            r.next += buffer.duration;
          }
          if (m.type === "interrupted") {
            playbackStop(r);
            setAssistantSpeaking(false);
            setReplyPending(false);
            setUserSpeaking(true);
            setPartial(undefined);
          }
          if (m.type === "turn_complete") {
            setHasAgentReply(true);
            setReplyPending(false);
            setUserSpeaking(false);
          }
          if (m.type === "saved") {
            setAction(
              "Speech saved; review must include the latest transcript",
            );
            if (!r.acceptAudio) {
              r.reviewReady = false;
              setState("needs_review");
              callbacks.current.onBusyChange(true);
            }
            void callbacks.current.onRefresh().catch(() => {});
          }
          if (
            m.type === "progress" &&
            typeof m.stage === "string" &&
            preparationLabels[m.stage]
          )
            setPreparationStage(preparationLabels[m.stage]);
          if (m.type === "review_available")
            setAction(
              "Keep speaking, or choose Finish voice and review when you're ready.",
            );
          if (m.type === "tool")
            setAction(
              `${m.name === "prepare_review" ? "Evidence-checked assessment" : m.name === "save_report" ? "Save incident" : "Read case status"}: ${m.state}`,
            );
          if (
            m.type === "state" &&
            ["finishing", "preparing"].includes(m.state)
          ) {
            r.acceptAudio = false;
            r.stream?.getAudioTracks().forEach((t) => (t.enabled = false));
            setPreparationStage(
              m.state === "finishing"
                ? "Saving final speech"
                : "Preparing incident report",
            );
            setState("preparing");
            if (m.state === "finishing") {
              socket.send(JSON.stringify({ type: "paused" }));
            }
          }
          if (m.type === "state" && m.state === "needs_review") {
            r.reviewReady = false;
            setState("needs_review");
            setAction(
              "New speech was saved. Choose Finish voice and review to include it.",
            );
            callbacks.current.onBusyChange(true);
          }
          if (m.type === "prepared") {
            r.acceptAudio = false;
            const stale =
              r.partialSpeech ||
              (m.incident?.voiceTurnCount ?? 0) < r.sourceTurns;
            r.reviewReady = !stale;
            setState(stale ? "needs_review" : "review");
            callbacks.current.onBusyChange(stale);
            if (stale)
              setAction(
                "New speech arrived. Choose Finish voice and review to include it.",
              );
            void callbacks.current.onRefresh().catch(() => {});
          }
          if (m.type === "latency" && Number.isFinite(m.firstAudioMs))
            setLatency(m.firstAudioMs);
          if (m.type === "usage" && Number.isFinite(m.totalTokens))
            setTokens((t) => t + m.totalTokens);
          if (m.type === "ended") {
            setAction(m.message);
            end(undefined, true);
          }
          if (m.type === "error") end(m.message, true);
        } catch (e) {
          end(
            (e as Error).message ||
              "Voice response could not be read. Use text.",
          );
        }
      };
    } catch (e) {
      if (!r.closed) end((e as Error).message);
    }
  }
  function mute() {
    const r = resource.current;
    if (!r) return;
    const value = !r.muted;
    r.muted = value;
    setMuted(value);
    r.stream?.getAudioTracks().forEach((t) => (t.enabled = !value));
    if (value) r.socket?.send(JSON.stringify({ type: "mute" }));
  }
  function prepare() {
    const r = resource.current;
    if (!r) return;
    r.acceptAudio = false;
    r.reviewReady = false;
    r.stream?.getAudioTracks().forEach((t) => (t.enabled = false));
    setPreparationStage("Saving final speech");
    setState("preparing");
    r.socket?.send(JSON.stringify({ type: "prepare" }));
  }
  function resume() {
    const r = resource.current;
    if (!r) return;
    r.acceptAudio = true;
    r.reviewReady = false;
    r.muted = false;
    r.stream?.getAudioTracks().forEach((t) => (t.enabled = true));
    setMuted(false);
    setReplyPending(false);
    setUserSpeaking(false);
    setState("listening");
    callbacks.current.onBusyChange(true);
  }
  return (
    <section
      className="live-voice-panel"
      aria-label="Live voice incident reporting"
    >
      <div className="voice-heading">
        <Radio size={18} />
        <strong>Live voice coordinator</strong>
        <span>
          {state === "review"
            ? "Awaiting human approval"
            : state === "preparing"
              ? `${preparationStage} · ${preparationSeconds}s`
              : state === "needs_review"
                ? "New speech saved — prepare review again"
                : state === "ending"
                  ? "Saving final speech…"
                  : live
                    ? `${state === "connecting" ? "Connecting…" : muted ? "Microphone muted" : assistantSpeaking ? "Coordinator speaking" : "Listening"} · ${elapsed}s / 180s`
                    : "English · Hindi · Hinglish"}
        </span>
      </div>
      <p className="hint">
        Speak naturally and interrupt to correct details. Voice replies are
        provisional; the reviewed incident controls the simulated handoff.
      </p>
      {!enabled ? (
        <p>
          Live voice is not configured. Recorded audio and text remain
          available.
        </p>
      ) : (
        <div className="voice-controls">
          {!live ? (
            <button
              className="secondary"
              disabled={disabled || closed}
              onClick={() => void start()}
            >
              <Mic size={16} />
              {state === "error" || state === "ended"
                ? "Reconnect voice"
                : "Start live voice"}
            </button>
          ) : (
            <>
              {state === "listening" && (
                <button className="secondary" onClick={mute}>
                  {muted ? <Mic size={16} /> : <MicOff size={16} />}{" "}
                  {muted ? "Unmute" : "Mute"}
                </button>
              )}
              {["listening", "needs_review"].includes(state) && (
                <button className="primary" onClick={prepare}>
                  Finish voice and review
                </button>
              )}
              {state === "review" && !closed && (
                <button className="secondary" onClick={resume}>
                  Add a spoken correction
                </button>
              )}
              <button className="secondary" onClick={() => end()}>
                <PhoneOff size={16} />
                End voice
              </button>
            </>
          )}
        </div>
      )}
      {enabled && (
        <div
          className={`voice-guidance ${micListening ? "microphone-on" : "microphone-off"}`}
          role="status"
          aria-label="Voice guidance"
          aria-live="polite"
          aria-atomic="true"
        >
          {micListening ? (
            <Mic size={20} aria-hidden="true" />
          ) : (
            <MicOff size={20} aria-hidden="true" />
          )}
          <div>
            <strong>{guidance[0]}</strong>
            <p>{guidance[1]}</p>
            {state === "preparing" && (
              <small
                role="timer"
                aria-label="Report preparation elapsed"
                aria-live="off"
              >
                Elapsed: {preparationSeconds}s
              </small>
            )}
          </div>
        </div>
      )}
      {error && (
        <p className="voice-error" role="alert">
          {error} Unfinished speech may not have been saved; check the
          transcript below.
        </p>
      )}
      {action && (
        <p role="status" className="voice-action">
          {action}
        </p>
      )}
      {(captions.length > 0 || partial) && (
        <div className="voice-captions" aria-live="polite">
          {captions.map((c, n) => (
            <p key={n}>
              <strong>{c.speaker === "user" ? "You" : "Coordinator"}:</strong>{" "}
              {c.text}
            </p>
          ))}
          {partial && (
            <p className="hint">
              {partial.speaker === "user" ? "You" : "Coordinator"}:{" "}
              {partial.text}…
            </p>
          )}
        </div>
      )}
      {latency !== undefined && (
        <small>
          First audio after transcript: {latency} ms
          {tokens ? ` · Reported tokens: ${tokens}` : ""}. Measurements from
          this session.
        </small>
      )}
    </section>
  );
}
