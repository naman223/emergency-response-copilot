import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Config } from "../config";
import type { Database } from "../infra/repository";
import { assertSession, sessionKey, type Session } from "../auth/session";
import { incidentKey, own, type IncidentRecord } from "../incidents/service";
import { turnKey } from "../conversation/recovery";
import { reserveInference } from "../analysis/budget";
import { requireCondition } from "../errors";

export const captureSchema = z.strictObject({
  leaseId: z.uuid(),
  turnId: z.uuid(),
  text: z.string().trim().min(1).max(2000),
});
export class LiveVoiceService {
  constructor(
    private db: Database,
    private config: Config,
  ) {}
  private enabled() {
    requireCondition(
      this.config.liveVoiceEnabled && this.config.mode === "live",
      409,
      "VOICE_DISABLED",
      "Live voice is not enabled. Use a recorded or text report.",
    );
  }
  async context(session: Session, id: string) {
    this.enabled();
    const s = assertSession(
      await this.db.get<Session>(sessionKey(session.uid)),
    );
    const r = own(await this.db.get<IncidentRecord>(incidentKey(id)), s);
    return {
      incident: r.incident,
      report: r.reportText,
      turns: await Promise.all(
        (r.turnIds ?? []).map((t) =>
          this.db.get<any>(turnKey(id, t)).then((v) => v?.turn),
        ),
      ),
    };
  }
  async admit(session: Session, id: string, connectionId: string) {
    this.enabled();
    z.uuid().parse(connectionId);
    const key = incidentKey(id),
      sk = sessionKey(session.uid),
      qk = "quota:voice";
    return this.db.transact([key, sk, qk, "quota:global"], (docs) => {
      const s = assertSession(docs[sk]),
        r = own(docs[key], s),
        now = Date.now();
      requireCondition(
        !["approved", "closed"].includes(r.incident.reviewState),
        409,
        "INCIDENT_CLOSED",
        "This incident is read-only.",
      );
      requireCondition(
        !r.lease || r.lease.until <= now,
        409,
        "TURN_ACTIVE",
        "Wait for the assessment to finish.",
      );
      const leases = Object.fromEntries(
        Object.entries(docs[qk]?.leases ?? {}).filter(
          ([, v]: any) => v.until > now,
        ),
      ) as Record<string, { until: number; uid: string }>;
      requireCondition(
        !Object.values(leases).some((v) => v.uid === s.uid),
        409,
        "VOICE_ACTIVE",
        "End the current voice session first.",
      );
      requireCondition(
        Object.keys(leases).length < 3,
        429,
        "VOICE_CAPACITY",
        "Voice capacity reached. Use text or try again later.",
      );
      const budget = reserveInference(docs, sk, now),
        token = randomUUID(),
        until = now + 180000;
      r.liveLease = { token, until, connectionId };
      return {
        result: { leaseId: token, expiresAt: until, maxSeconds: 180 },
        put: {
          [key]: r,
          [sk]: budget.session,
          "quota:global": budget.globalQuota,
          [qk]: { leases: { ...leases, [token]: { uid: s.uid, until } } },
        },
      };
    });
  }
  async validateLease(
    session: Session,
    id: string,
    leaseId: string,
    allowClosed = false,
  ) {
    const context = await this.context(session, id);
    const r = own(await this.db.get<IncidentRecord>(incidentKey(id)), session);
    requireCondition(
      allowClosed || !["approved", "closed"].includes(r.incident.reviewState),
      409,
      "INCIDENT_CLOSED",
      "This incident is read-only.",
    );
    requireCondition(
      r.liveLease?.token === leaseId && r.liveLease.until > Date.now(),
      409,
      "VOICE_EXPIRED",
      "Voice session ended. Reconnect to continue.",
    );
    return context;
  }
  async capture(
    session: Session,
    id: string,
    input: z.infer<typeof captureSchema>,
  ) {
    this.enabled();
    const req = captureSchema.parse(input),
      key = incidentKey(id),
      sk = sessionKey(session.uid),
      tk = turnKey(id, req.turnId);
    return this.db.transact([key, sk, tk], (docs) => {
      const s = assertSession(docs[sk]),
        r = own(docs[key], s),
        now = Date.now();
      requireCondition(
        !["approved", "closed"].includes(r.incident.reviewState),
        409,
        "INCIDENT_CLOSED",
        "This incident is read-only.",
      );
      requireCondition(
        r.liveLease?.token === req.leaseId && r.liveLease.until > now,
        409,
        "VOICE_EXPIRED",
        "Voice session ended. Reconnect to continue.",
      );
      const canonical = JSON.stringify({
        channel: "live_voice",
        text: req.text,
      });
      if (docs[tk]) {
        requireCondition(
          docs[tk].canonical === canonical,
          409,
          "TURN_CONFLICT",
          "This transcript ID belongs to different text.",
        );
        return { result: r.incident };
      }
      requireCondition(
        !r.lease || r.lease.until <= now,
        409,
        "TURN_ACTIVE",
        "Wait for the assessment to finish before adding speech.",
      );
      requireCondition(
        (r.turnIds?.length ?? 0) < 19 &&
          (r.incident.clarifications?.length ?? 0) < 20,
        429,
        "VOICE_LIMIT",
        "Transcript limit reached. Continue with human review.",
      );
      const first = !r.reportText,
        at = new Date().toISOString();
      if (first) r.reportText = req.text;
      r.turnIds = [...(r.turnIds ?? []), req.turnId];
      r.incident = {
        ...r.incident,
        ...(first ? { reportText: req.text } : {}),
        revision: r.incident.revision + 1,
        contextVersion: (r.incident.contextVersion ?? 0) + 1,
        voiceTurnCount: (r.incident.voiceTurnCount ?? 0) + 1,
        analysisState: "pending",
        intakeState: "clarifying",
        clarifications: [
          ...(r.incident.clarifications ?? []),
          {
            turnId: req.turnId,
            question: null,
            answer: req.text,
            createdAt: at,
            assessmentState: "unassessed",
          },
        ],
      };
      delete r.incident.failureCode;
      if (r.liveLease) delete r.liveLease.readyContextVersion;
      const turn = {
        id: req.turnId,
        incidentId: id,
        kind: first ? "initial" : "message",
        officerText: req.text,
        state: "completed",
        attempts: 0,
        createdAt: at,
        updatedAt: at,
      };
      return {
        result: r.incident,
        put: { [key]: r, [tk]: { turn, canonical, attemptIds: [] } },
      };
    });
  }
  async markPrepared(
    session: Session,
    id: string,
    leaseId: string,
    contextVersion: number,
  ) {
    const key = incidentKey(id),
      sk = sessionKey(session.uid);
    return this.db.transact([key, sk], (docs) => {
      const r = own(docs[key], assertSession(docs[sk]));
      requireCondition(
        r.liveLease?.token === leaseId && r.liveLease.until > Date.now(),
        409,
        "VOICE_EXPIRED",
        "Voice session ended.",
      );
      requireCondition(
        r.incident.contextVersion === contextVersion &&
          r.incident.analysisState === "ready",
        409,
        "REVIEW_CHANGED",
        "New speech arrived; prepare the assessment again.",
      );
      r.liveLease!.readyContextVersion = contextVersion;
      return { result: r.incident, put: { [key]: r } };
    });
  }
  async release(session: Session, id: string, leaseId: string) {
    const key = incidentKey(id),
      sk = sessionKey(session.uid),
      qk = "quota:voice";
    return this.db.transact([key, sk, qk], (docs) => {
      const s = assertSession(docs[sk]),
        r = own(docs[key], s);
      if (r.liveLease?.token === leaseId) delete r.liveLease;
      const leases = { ...(docs[qk]?.leases ?? {}) };
      if (leases[leaseId]?.uid === s.uid) delete leases[leaseId];
      return {
        result: { released: true },
        put: { [key]: r, [qk]: { leases } },
      };
    });
  }
}
