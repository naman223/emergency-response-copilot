import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app";
import { memory } from "./helpers";
import { createConfig } from "../src/config";
import { startSession } from "../src/auth/session";
import { IncidentService, incidentKey } from "../src/incidents/service";
import { LiveVoiceService } from "../src/live/service";
import { FixtureProvider } from "../src/analysis/fixture";
import type { ProviderInput } from "../src/conversation/provider";

async function setup(fail = false) {
  const m = memory();
  const config = createConfig({
    ANALYSIS_MODE: "live",
    GOOGLE_CLOUD_PROJECT: "demo-test",
    GEMINI_MODEL: "test",
    LIVE_VOICE_ENABLED: "true",
  });
  const s = await startSession(m.db, "reporter");
  const i = await new IncidentService({ ...m, config }).create(s, {
    liveVoice: true,
  });
  const live = new LiveVoiceService(m.db, config);
  const lease = await live.admit(s, i.id, randomUUID());
  await live.capture(s, i.id, {
    leaseId: lease.leaseId,
    turnId: randomUUID(),
    text: "Door damage at bay 4. Injury details unknown.",
  });
  let calls = 0;
  const app = await buildApp({
    ...m,
    config,
    provider: new FixtureProvider(),
    verifyToken: async (t) => t,
    conversationProvider: {
      async *generate(input: ProviderInput) {
        calls++;
        await input.onStage?.("drafting_report");
        if (fail) {
          yield { type: "delta" as const, text: "UNVERIFIED DRAFT" };
          throw Error("Private provider detail");
        }
        await input.onStage?.("checking_evidence");
        yield {
          type: "result" as const,
          response: {
            reply: "The report is ready for human review.",
            question: null,
            suggestedReplies: [],
            assessment: {
              summary: "Reported door damage at bay 4.",
              urgency: "unclear",
              routing: "unclear",
              facts: [],
              unknowns: ["Injury details"],
              locationDescription: "bay 4",
            },
          },
        };
      },
    },
  });
  const req = {
    method: "POST" as const,
    url: `/api/incidents/${i.id}/live/prepare`,
    headers: {
      authorization: "Bearer reporter",
      accept: "application/x-ndjson",
    },
    payload: { leaseId: lease.leaseId, requestId: randomUUID() },
  };
  return { app, req, m, i, calls: () => calls };
}

it("streams actual preparation phases and completes only after marking the reviewed context", async () => {
  const t = await setup();
  try {
    const response = await t.app.inject(t.req);
    expect(response.headers["content-type"]).toContain("application/x-ndjson");
    const events = response.body
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      events.filter((e) => e.type === "status").map((e) => e.stage),
    ).toEqual(expect.arrayContaining(["drafting_report", "checking_evidence"]));
    expect(events.at(-1).type).toBe("completed");
    expect(t.m.docs[incidentKey(t.i.id)].liveLease.readyContextVersion).toBe(
      events.at(-1).snapshot.incident.contextVersion,
    );
    const replay = await t.app.inject(t.req);
    expect(JSON.parse(replay.body.trim()).type).toBe("completed");
    expect(t.calls()).toBe(1);
  } finally {
    await t.app.close();
  }
});

it("ends failed preparation streams without publishing a draft or ready incident", async () => {
  const t = await setup(true);
  try {
    const response = await t.app.inject(t.req);
    const events = response.body
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.at(-1).type).toBe("failure");
    expect(events.some((e) => e.type === "completed")).toBe(false);
    expect(response.body).not.toMatch(
      /UNVERIFIED DRAFT|Private provider detail/,
    );
    expect(t.m.docs[incidentKey(t.i.id)].incident.analysisState).toBe("failed");
  } finally {
    await t.app.close();
  }
});
