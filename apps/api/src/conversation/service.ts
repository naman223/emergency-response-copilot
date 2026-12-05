import { randomUUID } from "node:crypto";
import {
  conversationTurnSchema,
  conversationDeadlines,
  conversationFailureMessage,
  validateCoordinatorResponse,
  type ConversationEvent,
  type ConversationSnapshot,
  type ConversationTurn,
  type TurnRequest,
  type RetryTurnRequest,
} from "@copilot/contracts";
import { assertSession, sessionKey, type Session } from "../auth/session";
import { own, incidentKey, type IncidentRecord } from "../incidents/service";
import { AppError, requireCondition } from "../errors";
import type { Database } from "../infra/repository";
import type { AudioStore } from "../infra/audio-store";
import type { Config } from "../config";
import { reserveInference } from "../analysis/budget";
import { recoverConversation, turnKey } from "./recovery";
import type { ConversationProvider, ProviderInput } from "./provider";
import { applyIntakePolicy } from "./intake-policy";
import { conversationFailureCode } from "./failure";
type StoredTurn = {
  turn: ConversationTurn;
  canonical: string;
  attemptIds: string[];
};
type Emit = (event: ConversationEvent) => Promise<void>;
export class ConversationService {
  constructor(
    private d: {
      db: Database;
      audio: AudioStore;
      config: Config;
      provider: ConversationProvider;
    },
  ) {}
  async get(session: Session, id: string): Promise<ConversationSnapshot> {
    await recoverConversation(this.d.db, session, id);
    const s = assertSession(
      await this.d.db.get<Session>(sessionKey(session.uid)),
    );
    const r = own(await this.d.db.get<IncidentRecord>(incidentKey(id)), s);
    const rows = await Promise.all(
      (r.turnIds ?? []).map((t) => this.d.db.get<StoredTurn>(turnKey(id, t))),
    );
    return {
      incident: r.incident,
      turns: rows
        .filter((v): v is StoredTurn => !!v)
        .map((v) => conversationTurnSchema.parse(v.turn)),
    };
  }
  async run(
    session: Session,
    id: string,
    req: TurnRequest,
    emit: Emit,
    signal?: AbortSignal,
  ) {
    return this.execute(session, id, req.turnId, req, undefined, emit, signal);
  }
  async retry(
    session: Session,
    id: string,
    turnId: string,
    req: RetryTurnRequest,
    emit: Emit,
    signal?: AbortSignal,
  ) {
    return this.execute(session, id, turnId, undefined, req, emit, signal);
  }
  private async execute(
    session: Session,
    id: string,
    tid: string,
    request: TurnRequest | undefined,
    retry: RetryTurnRequest | undefined,
    emit: Emit,
    signal?: AbortSignal,
  ): Promise<ConversationSnapshot> {
    await recoverConversation(this.d.db, session, id);
    const key = incidentKey(id),
      sk = sessionKey(session.uid),
      tk = turnKey(id, tid),
      token = randomUUID(),
      generationTimeout = conversationDeadlines(
        this.d.config.mode,
        this.d.config.analysisTimeout,
      ).generation;
    const reserved = await this.d.db.transact(
      [key, sk, tk, "quota:global"],
      (docs) => {
        const s = assertSession(docs[sk]),
          r = own(docs[key], s),
          prior = docs[tk] as StoredTurn | undefined;
        if (request && prior) {
          requireCondition(
            prior.canonical === JSON.stringify(request),
            409,
            "TURN_CONFLICT",
            "This message ID already belongs to different content.",
          );
          requireCondition(
            prior.turn.state !== "processing",
            409,
            "TURN_ACTIVE",
            "This response is already in progress.",
          );
          return { result: { replay: true, record: r, stored: prior } };
        }
        if (retry) {
          requireCondition(
            prior,
            404,
            "NOT_FOUND",
            "Conversation turn not found.",
          );
          if (
            prior.turn.state === "completed" ||
            prior.attemptIds.includes(retry.attemptId)
          )
            return { result: { replay: true, record: r, stored: prior } };
          requireCondition(
            r.turnIds?.at(-1) === tid,
            409,
            "TURN_SUPERSEDED",
            "A later message superseded this reply. Continue from the latest message instead.",
          );
          requireCondition(
            ["failed", "interrupted"].includes(prior.turn.state),
            409,
            "TURN_ACTIVE",
            "This turn is already processing.",
          );
        }
        requireCondition(
          !["approved", "closed"].includes(r.incident.reviewState),
          409,
          "INCIDENT_CLOSED",
          "Start a new incident to report more information.",
        );
        requireCondition(
          r.incident.revision === (request ?? retry)!.expectedRevision,
          409,
          "STALE_REVISION",
          "The incident changed. Reload the conversation.",
        );
        const now = Date.now();
        requireCondition(
          !s.activeLease || s.activeLease.until <= now,
          409,
          "ANALYSIS_ACTIVE",
          "Another response is in progress.",
        );
        requireCondition(
          !r.lease || r.lease.until <= now,
          409,
          "ANALYSIS_ACTIVE",
          "This incident is processing.",
        );
        requireCondition(
          !prior || prior.turn.attempts < 3,
          429,
          "ATTEMPT_LIMIT",
          "Three attempts used. Continue with manual review.",
        );
        if (!prior) {
          requireCondition(
            (r.turnIds?.length ?? 0) < 20,
            429,
            "TURN_LIMIT",
            "This incident reached its 20-message limit.",
          );
          requireCondition(
            request!.kind === "initial"
              ? !r.turnIds?.length
              : !!r.turnIds?.length ||
                  (request!.kind === "message" &&
                    r.incident.intakeChannel === "live_voice" &&
                    !r.reportText &&
                    !r.audioKey),
            409,
            "TURN_ORDER",
            "Start with the original report.",
          );
        }
        const at = new Date().toISOString();
        const stored: StoredTurn = prior ?? {
          canonical: JSON.stringify(request),
          attemptIds: [],
          turn: {
            id: tid,
            incidentId: id,
            kind: request!.kind,
            officerText:
              request!.kind === "initial"
                ? (r.reportText ?? "")
                : request!.kind === "finish"
                  ? "Finish assessment now with the available information."
                  : request!.text!,
            state: "pending",
            attempts: 0,
            createdAt: at,
            updatedAt: at,
          },
        };
        // Existing failures predate attempt history. Retain their known terminal
        // result without inventing a start time or duration for a past retry.
        if (
          retry &&
          !stored.turn.attemptHistory?.some(
            (h) => h.attempt === stored.turn.attempts,
          )
        ) {
          stored.turn.attemptHistory = [
            ...(stored.turn.attemptHistory ?? []),
            {
              attempt: stored.turn.attempts,
              state: stored.turn.state as "failed" | "interrupted",
              finishedAt: stored.turn.updatedAt,
              ...(stored.turn.failureCode
                ? { failureCode: stored.turn.failureCode }
                : {}),
            },
          ];
        }
        stored.turn = {
          ...stored.turn,
          state: "processing",
          attempts: stored.turn.attempts + 1,
          updatedAt: at,
        };
        delete stored.turn.failureCode;
        if (retry) stored.attemptIds.push(retry.attemptId);
        const budget = reserveInference(docs, sk, now),
          lease = { token, until: now + generationTimeout + 5000 };
        budget.session.activeLease = lease;
        r.turnIds = prior ? r.turnIds : [...(r.turnIds ?? []), tid];
        r.activeTurnId = tid;
        r.lease = lease;
        r.incident = {
          ...r.incident,
          analysisState: "processing",
          revision: r.incident.revision + 1,
        };
        if (!prior && stored.turn.kind === "message" && !r.reportText) {
          r.reportText = stored.turn.officerText;
          r.incident.reportText = stored.turn.officerText;
        }
        if (!prior && stored.turn.kind === "message") {
          r.incident.clarifications = [
            ...(r.incident.clarifications ?? []),
            {
              turnId: stored.turn.id,
              question: null,
              answer: stored.turn.officerText,
              createdAt: stored.turn.createdAt,
              assessmentState: "unassessed",
            },
          ];
          r.incident.contextVersion = (r.incident.contextVersion ?? 0) + 1;
        }
        delete r.incident.failureCode;
        return {
          result: { replay: false, record: r, stored },
          put: {
            [key]: r,
            [tk]: stored,
            [sk]: budget.session,
            "quota:global": budget.globalQuota,
          },
        };
      },
    );
    let seq = 0;
    const send = async (
      event: Omit<ConversationEvent, "turnId" | "sequence"> | any,
    ) => {
      assertSession(await this.d.db.get<Session>(sk));
      await emit({ ...event, turnId: tid, sequence: ++seq });
    };
    if (reserved.replay) {
      const snapshot = await this.get(session, id);
      await send({ type: "completed", snapshot });
      return snapshot;
    }
    const startedAt = reserved.stored.turn.updatedAt;
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    signal?.addEventListener("abort", disconnect, { once: true });
    if (signal?.aborted) controller.abort();
    let abortListener: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let response: ReturnType<typeof validateCoordinatorResponse> | undefined;
    let failure: string | undefined;
    let intakeReady = false;
    let answeredQuestion: string | null = null;
    let questionsAsked = reserved.record.incident.clarificationCount ?? 0;
    try {
      await send({ type: "status", stage: "receiving_report" });
      const snapshot = await this.get(session, id),
        r = reserved.record;
      answeredQuestion =
        snapshot.turns
          .filter(
            (t) => t.id !== reserved.stored.turn.id && t.state === "completed",
          )
          .at(-1)?.question ?? null;
      questionsAsked = snapshot.turns.filter(
        (t) => t.state === "completed" && !!t.question,
      ).length;
      const intake = {
        questionsAsked,
        forceFinish:
          r.incident.intakeState === "ready" ||
          reserved.stored.turn.kind === "finish" ||
          questionsAsked >= 10,
      };
      const input: ProviderInput = {
        intake,
        onStage: (stage) => send({ type: "status", stage }),
        report: {
          locationDescription: r.incident.locationDescription,
          sourceLocation: r.incident.sourceLocation,
          ...(r.reportText ? { text: r.reportText } : {}),
          transcript:
            r.incident.sourceTranscript ?? r.incident.brief?.transcript,
          ...(r.audioKey && reserved.stored.turn.kind === "initial"
            ? { wav: await this.d.audio.get(r.audioKey) }
            : {}),
        },
        turns: snapshot.turns,
        assessment: r.incident.assessment,
        sampleId: r.sampleId,
        signal: controller.signal,
      };
      requireCondition(
        Buffer.byteLength(
          JSON.stringify({
            ...input,
            report: { ...input.report, wav: undefined },
            signal: undefined,
          }),
        ) <= 65536,
        413,
        "CONTEXT_LIMIT",
        "Conversation context is full. Continue with manual review.",
      );
      await send({ type: "status", stage: "analyzing_report" });
      const operation = async () => {
        let output: unknown,
          hasResult = false,
          received = "";
        for await (const chunk of this.d.provider.generate(input)) {
          if (controller.signal.aborted) throw Error("Interrupted");
          if (chunk.type === "delta") {
            received += chunk.text;
            requireCondition(
              received.length <= 4000,
              502,
              "INVALID_RESPONSE",
              "Coordinator reply exceeded its limit.",
            );
          } else {
            requireCondition(
              !hasResult,
              502,
              "INVALID_RESPONSE",
              "Multiple final responses.",
            );
            output = chunk.response;
            hasResult = true;
          }
        }
        requireCondition(
          hasResult,
          502,
          "INCOMPLETE_RESPONSE",
          "The coordinator response was interrupted.",
        );
        const parsed = validateCoordinatorResponse(
          output,
          {
            transcript: input.report.transcript,
            messages: Object.fromEntries(
              snapshot.turns.map((t) => [t.id, t.officerText]),
            ),
          },
          reserved.stored.turn.kind === "initial" && !!r.audioKey,
        );
        requireCondition(
          !received || received === parsed.reply,
          502,
          "INVALID_RESPONSE",
          "The coordinator response changed unexpectedly.",
        );
        const bounded = applyIntakePolicy(
          parsed,
          intake,
          r.incident.assessment,
        );
        intakeReady = bounded.ready;
        return bounded.response;
      };
      await send({ type: "status", stage: "receiving_response" });
      const aborted = new Promise<never>((_, reject) => {
        abortListener = () =>
          reject(
            new AppError(
              499,
              "CONVERSATION_INTERRUPTED",
              "The connection closed.",
            ),
          );
        controller.signal.addEventListener("abort", abortListener, {
          once: true,
        });
        if (controller.signal.aborted) abortListener();
      });
      response = await Promise.race([
        aborted,
        operation(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new AppError(
                504,
                "CONVERSATION_TIMEOUT",
                "Coordinator response timed out.",
              ),
            );
            controller.abort();
            // Live turns include a draft and consistency review, with any repair
            // sharing this deadline. Each model request retains its own timeout.
          }, generationTimeout);
        }),
      ]);
      // Only publish text after the stopping rule has accepted it. A discarded
      // follow-up must not flash on screen during completed intake.
      await send({ type: "delta", text: response.reply });
      await send({ type: "status", stage: "updating_context" });
    } catch (e) {
      if (!response)
        failure = signal?.aborted
          ? "CONVERSATION_INTERRUPTED"
          : conversationFailureCode(e);
      controller.abort();
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", disconnect);
      if (abortListener)
        controller.signal.removeEventListener("abort", abortListener);
    }
    await this.d.db.transact([key, sk, tk], (docs) => {
      const s = assertSession(docs[sk]),
        r = own(docs[key], s),
        stored = docs[tk] as StoredTurn;
      requireCondition(
        r.lease?.token === token && s.activeLease?.token === token && !!stored,
        409,
        "STALE_TURN",
        "A newer operation replaced this response.",
      );
      delete r.lease;
      delete r.activeTurnId;
      delete s.activeLease;
      const incident = {
        ...r.incident,
        revision: r.incident.revision + 1,
        analysisState: response ? ("ready" as const) : ("failed" as const),
      };
      if (failure) incident.failureCode = failure;
      else delete incident.failureCode;
      if (response) {
        incident.intakeState = intakeReady ? "ready" : "clarifying";
        incident.clarificationCount = Math.min(
          10,
          questionsAsked + (response.question ? 1 : 0),
        );
      }
      if (response?.assessment) {
        incident.assessment = response.assessment;
        if (incident.intakeChannel === "live_voice")
          incident.clarifications = incident.clarifications?.map((entry) => ({
            ...entry,
            assessmentState: "included" as const,
          }));
      }
      if (response?.assessment || stored.turn.kind === "message") {
        incident.contextVersion = (incident.contextVersion ?? 0) + 1;
      }
      if (stored.turn.kind === "message") {
        const entry = {
          turnId: stored.turn.id,
          question: answeredQuestion,
          answer: stored.turn.officerText,
          createdAt: stored.turn.createdAt,
          assessmentState: response?.assessment
            ? ("included" as const)
            : ("unassessed" as const),
        };
        const entries = incident.clarifications ?? [];
        incident.clarifications = entries.some((e) => e.turnId === entry.turnId)
          ? entries.map((e) => (e.turnId === entry.turnId ? entry : e))
          : [...entries, entry];
      }
      if (response?.transcript !== undefined)
        incident.sourceTranscript = response.transcript;
      const finishedAt = new Date().toISOString();
      const state = response
        ? "completed"
        : failure === "CONVERSATION_INTERRUPTED"
          ? "interrupted"
          : "failed";
      stored.turn = {
        ...stored.turn,
        state,
        updatedAt: finishedAt,
        attemptHistory: [
          ...(stored.turn.attemptHistory ?? []),
          {
            attempt: stored.turn.attempts,
            state,
            startedAt,
            finishedAt,
            durationMs: Math.max(
              0,
              Date.parse(finishedAt) - Date.parse(startedAt),
            ),
            ...(failure ? { failureCode: failure } : {}),
          },
        ],
        ...(response
          ? {
              reply: response.reply,
              question: response.question,
              suggestedReplies: response.suggestedReplies,
              assessment: response.assessment,
              completedRevision: incident.revision,
            }
          : { failureCode: failure }),
      };
      requireCondition(
        Buffer.byteLength(JSON.stringify(stored)) <= 65536,
        413,
        "TURN_SIZE",
        "Response exceeded storage limits.",
      );
      return {
        result: null,
        put: { [key]: { ...r, incident }, [tk]: stored, [sk]: s },
      };
    });
    const snapshot = await this.get(session, id);
    await send(
      failure
        ? {
            type: "failure",
            code: failure,
            message: conversationFailureMessage(failure),
          }
        : { type: "completed", snapshot },
    );
    return snapshot;
  }
}
