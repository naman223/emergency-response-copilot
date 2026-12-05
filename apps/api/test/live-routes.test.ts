import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app";
import { memory } from "./helpers";
import { createConfig } from "../src/config";
import { startSession } from "../src/auth/session";
import { IncidentService, incidentKey } from "../src/incidents/service";
import { FixtureProvider } from "../src/analysis/fixture";
import { LiveVoiceService } from "../src/live/service";
import { ReviewService } from "../src/review/service";
it("prepares voice sources once, marks them included and replays without a new inference", async () => {
  const m = memory(),
    config = createConfig({
      ANALYSIS_MODE: "live",
      GOOGLE_CLOUD_PROJECT: "demo-test",
      GEMINI_MODEL: "test",
      LIVE_VOICE_ENABLED: "true",
    });
  const session = await startSession(m.db, "reporter"),
    intake = new IncidentService({ ...m, config }),
    i = await intake.create(session, { liveVoice: true }),
    live = new LiveVoiceService(m.db, config);
  const lease = await live.admit(session, i.id, randomUUID());
  await live.capture(session, i.id, {
    leaseId: lease.leaseId,
    turnId: randomUUID(),
    text: "Forklift collision at bay 3.",
  });
  await live.capture(session, i.id, {
    leaseId: lease.leaseId,
    turnId: randomUUID(),
    text: "Correction: bay 4. Injury unknown.",
  });
  let calls = 0;
  const provider = {
    async *generate() {
      calls++;
      yield {
        type: "result" as const,
        response: {
          reply: "The reported incident is ready for human review.",
          question: null,
          suggestedReplies: [],
          assessment: {
            summary: "The officer reports a forklift collision at bay 4.",
            facts: [],
            unknowns: ["Injury details"],
            urgency: "unclear",
            routing: "unclear",
            locationDescription: "bay 4",
          },
        },
      };
    },
  };
  const app = await buildApp({
    ...m,
    config,
    provider: new FixtureProvider(),
    conversationProvider: provider,
    verifyToken: async (t) => t,
  });
  try {
    const req = {
      method: "POST" as const,
      url: `/api/incidents/${i.id}/live/prepare`,
      headers: { authorization: "Bearer reporter" },
      payload: { leaseId: lease.leaseId, requestId: randomUUID() },
    };
    const a = await app.inject(req);
    expect(a.statusCode).toBe(200);
    expect(
      a
        .json()
        .incident.clarifications.every(
          (e: any) => e.assessmentState === "included",
        ),
    ).toBe(true);
    const b = await app.inject(req);
    expect(b.statusCode).toBe(200);
    expect(calls).toBe(1);
    expect(m.docs[incidentKey(i.id)].liveLease.readyContextVersion).toBe(
      a.json().incident.contextVersion,
    );
    const c = await live.capture(session, i.id, {
      leaseId: lease.leaseId,
      turnId: randomUUID(),
      text: "Correction: bay 5.",
    });
    expect(
      m.docs[incidentKey(i.id)].liveLease.readyContextVersion,
    ).toBeUndefined();
    await expect(
      new ReviewService(m.db).decide(session, i.id, {
        expectedRevision: c.revision,
        action: "approve",
        reason: "Reviewed",
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toThrow("Finish voice intake");
    const foreign = await app.inject({
      ...req,
      headers: { authorization: "Bearer somebody-else" },
    });
    expect(foreign.statusCode).toBe(401);
  } finally {
    await app.close();
  }
});

it("aborts assessment when the voice gateway disconnects and retains captured sources", async () => {
  const m = memory(),
    config = {
      ...createConfig({
        ANALYSIS_MODE: "live",
        GOOGLE_CLOUD_PROJECT: "demo-test",
        GEMINI_MODEL: "test",
        LIVE_VOICE_ENABLED: "true",
      }),
      analysisTimeout: 5000,
    };
  const session = await startSession(m.db, "disconnect"),
    i = await new IncidentService({ ...m, config }).create(session, {
      liveVoice: true,
    }),
    live = new LiveVoiceService(m.db, config),
    lease = await live.admit(session, i.id, randomUUID());
  await live.capture(session, i.id, {
    leaseId: lease.leaseId,
    turnId: randomUUID(),
    text: "An incident is reported at a fictional warehouse.",
  });
  let started = false,
    aborted = false;
  const provider = {
    async *generate(input: any) {
      started = true;
      await new Promise<void>((resolve) => {
        input.signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            resolve();
          },
          { once: true },
        );
      });
    },
  };
  const app = await buildApp({
    ...m,
    config,
    provider: new FixtureProvider(),
    conversationProvider: provider,
    verifyToken: async (t) => t,
  });
  const controller = new AbortController();
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const pending = fetch(`${origin}/api/incidents/${i.id}/live/prepare`, {
      method: "POST",
      headers: {
        authorization: "Bearer disconnect",
        "content-type": "application/json",
      },
      body: JSON.stringify({ leaseId: lease.leaseId, requestId: randomUUID() }),
      signal: controller.signal,
    }).catch(() => undefined);
    await expect.poll(() => started).toBe(true);
    controller.abort();
    await pending;
    await expect.poll(() => aborted, { timeout: 1200 }).toBe(true);
    await expect
      .poll(() => m.docs[incidentKey(i.id)].incident.analysisState)
      .toBe("failed");
    expect(m.docs[incidentKey(i.id)].incident.reportText).toContain(
      "fictional warehouse",
    );
  } finally {
    controller.abort();
    await app.close();
  }
});
