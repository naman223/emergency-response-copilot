import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { memory } from "./helpers";
import { createConfig } from "../src/config";
import { startSession, sessionKey } from "../src/auth/session";
import { IncidentService, incidentKey } from "../src/incidents/service";
import { LiveVoiceService } from "../src/live/service";
import { ConversationService } from "../src/conversation/service";
const config = () =>
  createConfig({
    ANALYSIS_MODE: "live",
    GOOGLE_CLOUD_PROJECT: "demo-test",
    GEMINI_MODEL: "test",
    LIVE_VOICE_ENABLED: "true",
  });
async function setup() {
  const m = memory(),
    c = config(),
    session = await startSession(m.db, "reporter");
  const intake = new IncidentService({ ...m, config: c });
  const incident = await intake.create(session, { liveVoice: true });
  const service = new LiveVoiceService(m.db, c);
  const admission = await service.admit(session, incident.id, randomUUID());
  return { ...m, session, incident, service, admission, intake };
}
describe("live voice incident boundary", () => {
  it("requires live mode and explicit opt-in for an empty voice report", async () => {
    const m = memory(),
      session = await startSession(m.db, "user");
    await expect(
      new IncidentService({ ...m, config: createConfig({}) }).create(session, {
        liveVoice: true,
      }),
    ).rejects.toThrow();
    const s = await setup();
    expect(s.incident.reportText).toBeUndefined();
    expect(s.incident.intakeChannel).toBe("live_voice");
  });
  it("persists exact source utterances once, retains corrections and invalidates review", async () => {
    const s = await setup(),
      firstId = randomUUID();
    const first = {
      leaseId: s.admission.leaseId,
      turnId: firstId,
      text: "Forklift collision at loading bay 3.",
    };
    const a = await s.service.capture(s.session, s.incident.id, first);
    const repeat = await s.service.capture(s.session, s.incident.id, first);
    expect(repeat.revision).toBe(a.revision);
    expect(a.reportText).toBe(first.text);
    const r = s.docs[incidentKey(s.incident.id)];
    r.incident.reviewContextVersion = r.incident.contextVersion;
    const b = await s.service.capture(s.session, s.incident.id, {
      ...first,
      turnId: randomUUID(),
      text: "Correction: loading bay 4. One person is injured.",
    });
    expect(b.clarifications?.at(-1)?.answer).toContain("loading bay 4");
    expect(b.reportText).toBe(first.text);
    expect(b.contextVersion).not.toBe(b.reviewContextVersion);
    expect(b.analysisState).toBe("pending");
    expect(b.clarifications?.at(-1)?.assessmentState).toBe("unassessed");
    expect(s.docs[incidentKey(s.incident.id)].turnIds).toHaveLength(2);
    await expect(
      s.service.capture(s.session, s.incident.id, {
        ...first,
        text: "Different",
      }),
    ).rejects.toThrow();
  });
  it("rejects wrong owner, expired/released lease and closed reports", async () => {
    const s = await setup(),
      other = await startSession(s.db, "other");
    const req = {
      leaseId: s.admission.leaseId,
      turnId: randomUUID(),
      text: "A fictional report",
    };
    await expect(
      s.service.capture(other, s.incident.id, req),
    ).rejects.toThrow();
    await s.service.release(s.session, s.incident.id, s.admission.leaseId);
    await expect(
      s.service.capture(s.session, s.incident.id, req),
    ).rejects.toThrow();
    const next = await s.service.admit(s.session, s.incident.id, randomUUID());
    s.docs[incidentKey(s.incident.id)].incident.reviewState = "approved";
    await expect(
      s.service.capture(s.session, s.incident.id, {
        ...req,
        leaseId: next.leaseId,
      }),
    ).rejects.toThrow();
  });
  it("prevents parallel sessions and bounds connection admission globally", async () => {
    const s = await setup();
    await expect(
      s.service.admit(s.session, s.incident.id, randomUUID()),
    ).rejects.toThrow();
    const sk = sessionKey(s.session.uid);
    s.docs[sk].revoked = true;
    await expect(s.service.context(s.session, s.incident.id)).rejects.toThrow();
  });
  it("does not replay an admission into a second paid voice connection", async () => {
    const s = await setup();
    const connection =
      s.docs[incidentKey(s.incident.id)].liveLease.connectionId;
    await expect(
      s.service.admit(s.session, s.incident.id, connection),
    ).rejects.toThrow();
  });
  it("reserves a finish turn and rejects capture when the conversation budget is exhausted", async () => {
    const s = await setup();
    s.docs[incidentKey(s.incident.id)].turnIds = Array.from(
      { length: 19 },
      () => randomUUID(),
    );
    await expect(
      s.service.capture(s.session, s.incident.id, {
        leaseId: s.admission.leaseId,
        turnId: randomUUID(),
        text: "More speech",
      }),
    ).rejects.toThrow();
  });
  it("does not capture over active assessment or accept oversized/blank speech", async () => {
    const s = await setup(),
      req = {
        leaseId: s.admission.leaseId,
        turnId: randomUUID(),
        text: "One person injured",
      };
    s.docs[incidentKey(s.incident.id)].lease = {
      token: "assessment",
      until: Date.now() + 5000,
    };
    await expect(
      s.service.capture(s.session, s.incident.id, req),
    ).rejects.toThrow();
    delete s.docs[incidentKey(s.incident.id)].lease;
    await expect(
      s.service.capture(s.session, s.incident.id, { ...req, text: " " }),
    ).rejects.toThrow();
    await expect(
      s.service.capture(s.session, s.incident.id, {
        ...req,
        text: "x".repeat(2001),
      }),
    ).rejects.toThrow();
  });
});

it("accepts and preserves the first typed report when an empty voice incident falls back to text", async () => {
  const m = memory(),
    c = config();
  const session = await startSession(m.db, "fallback-user");
  const incident = await new IncidentService({ ...m, config: c }).create(
    session,
    { liveVoice: true },
  );
  const text = "Forklift collision at loading bay 4. Injury details unknown.";
  let seen = "";
  const service = new ConversationService({
    ...m,
    config: c,
    provider: {
      async *generate(input) {
        seen = input.report.text ?? "";
        expect(input.turns[0].officerText).toBe(text);
        yield {
          type: "result",
          response: {
            reply: "The report is ready for review.",
            question: null,
            suggestedReplies: [],
            assessment: {
              summary: text,
              facts: [],
              unknowns: ["Injury details"],
              urgency: "unclear",
              routing: "unclear",
              locationDescription: "loading bay 4",
            },
          },
        };
      },
    },
  });
  const result = await service.run(
    session,
    incident.id,
    {
      turnId: randomUUID(),
      kind: "message",
      text,
      expectedRevision: incident.revision,
    },
    async () => {},
  );
  expect(seen).toBe(text);
  expect(result.incident.reportText).toBe(text);
  expect(result.turns[0].officerText).toBe(text);
  expect(result.incident.analysisState).toBe("ready");
});
