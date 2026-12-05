import { randomUUID } from "node:crypto";
import { turnKey } from "../conversation/recovery";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { AppDependencies } from "../app";
import { authenticate, verifySession } from "../auth/session";
import { LiveVoiceService, captureSchema } from "./service";
import { ConversationService } from "../conversation/service";
import { GeminiConversationProvider } from "../conversation/gemini";
import { AppError } from "../errors";
import { eventWriter } from "../conversation/stream";
import type { ConversationEvent } from "@copilot/contracts";
export function registerLiveRoutes(
  app: FastifyInstance,
  d: AppDependencies,
  shutdown: AbortSignal,
) {
  const service = new LiveVoiceService(d.db, d.config);
  const session = async (r: any) =>
    verifySession(
      d.db,
      await authenticate(r.headers.authorization, d.verifyToken),
    );
  const id = (r: any) => z.uuid().parse(r.params.id);
  app.get("/api/incidents/:id/live", async (r) =>
    service.context(await session(r), id(r)),
  );
  app.post("/api/incidents/:id/live/admit", async (r) => {
    const body = z.strictObject({ connectionId: z.uuid() }).parse(r.body);
    return service.admit(await session(r), id(r), body.connectionId);
  });
  app.post("/api/incidents/:id/live/transcript", async (r) =>
    service.capture(await session(r), id(r), captureSchema.parse(r.body)),
  );
  app.post("/api/incidents/:id/live/validate", async (r) => {
    const b = z.strictObject({ leaseId: z.uuid() }).parse(r.body);
    return service.validateLease(await session(r), id(r), b.leaseId, true);
  });
  app.post("/api/incidents/:id/live/release", async (r) => {
    const body = z.strictObject({ leaseId: z.uuid() }).parse(r.body);
    return service.release(await session(r), id(r), body.leaseId);
  });
  app.post("/api/incidents/:id/live/prepare", async (r, reply) => {
    const disconnected = new AbortController();
    const cancel = () => {
      if (!reply.raw.writableEnded) disconnected.abort();
    };
    reply.raw.once("close", cancel);
    if (reply.raw.destroyed) cancel();
    const signal = AbortSignal.any([shutdown, disconnected.signal]);
    const writer =
      r.headers.accept === "application/x-ndjson"
        ? eventWriter(reply)
        : undefined;
    let requestId = "",
      sequence = 0;
    const onEvent = async (event: ConversationEvent) => {
      sequence = event.sequence;
      if (writer && event.type === "status") await writer.emit(event);
    };
    try {
      const body = z
          .strictObject({ leaseId: z.uuid(), requestId: z.uuid() })
          .parse(r.body),
        s = await session(r),
        incidentId = id(r);
      requestId = body.requestId;
      const context = await service.validateLease(s, incidentId, body.leaseId);
      if (!context.report)
        throw new AppError(
          400,
          "REPORT_REQUIRED",
          "Describe the incident first.",
        );
      const conversation = new ConversationService({
        ...d,
        provider:
          d.conversationProvider ?? new GeminiConversationProvider(d.config),
      });
      const prior = await d.db.get<any>(turnKey(incidentId, body.requestId));
      if (prior && prior.turn.kind !== "finish")
        throw new AppError(
          409,
          "TURN_CONFLICT",
          "This request belongs to another message.",
        );
      const result =
        prior?.turn.state === "completed"
          ? await conversation.get(s, incidentId)
          : prior && ["failed", "interrupted"].includes(prior.turn.state)
            ? await conversation.retry(
                s,
                incidentId,
                body.requestId,
                {
                  attemptId: randomUUID(),
                  expectedRevision: context.incident.revision,
                },
                onEvent,
                signal,
              )
            : await conversation.run(
                s,
                incidentId,
                {
                  turnId: body.requestId,
                  kind: "finish",
                  expectedRevision: context.incident.revision,
                },
                onEvent,
                signal,
              );
      if (result.incident.analysisState !== "ready")
        throw new AppError(
          503,
          "ASSESSMENT_FAILED",
          "Assessment not completed. Your speech is saved; use text review or retry.",
          true,
        );
      await service.markPrepared(
        s,
        incidentId,
        body.leaseId,
        result.incident.contextVersion ?? 0,
      );
      if (writer) {
        await writer.emit({
          type: "completed",
          turnId: requestId,
          sequence: ++sequence,
          snapshot: result,
        });
        return reply;
      }
      return result;
    } catch (error) {
      if (!writer?.started) throw error;
      if (!signal.aborted) {
        try {
          await writer.emit({
            type: "failure",
            turnId: requestId,
            sequence: ++sequence,
            code: error instanceof AppError ? error.code : "ASSESSMENT_FAILED",
            message:
              "Assessment not completed. Your saved speech remains available for retry or manual review.",
          });
        } catch {}
      }
      return reply;
    } finally {
      writer?.end();
      reply.raw.off("close", cancel);
    }
  });
}
