import { randomUUID } from "node:crypto";
import {
  buildSmsPreviews,
  selectedServices,
  primaryRouting,
} from "@copilot/contracts";
import type {
  Incident,
  ReviewDraft,
  DecisionRequest,
} from "@copilot/contracts";
import { assertSession, sessionKey, type Session } from "../auth/session";
import { own, incidentKey } from "../incidents/service";
import type { Database } from "../infra/repository";
import { requireCondition } from "../errors";
export class ReviewService {
  constructor(
    private db: Database,
    private origin = "http://127.0.0.1:5173",
  ) {}
  async save(
    session: Session,
    id: string,
    expectedRevision: number,
    draft: ReviewDraft,
  ) {
    const key = incidentKey(id),
      sk = sessionKey(session.uid);
    return this.db.transact([key, sk], (docs) => {
      const s = assertSession(docs[sk]),
        r = own(docs[key], s);
      this.editable(r.incident, expectedRevision);
      draft = this.prepareDraft(draft);
      requireCondition(
        r.history.length < 100,
        429,
        "HISTORY_LIMIT",
        "Review history limit reached.",
      );
      const incident = {
        ...r.incident,
        revision: r.incident.revision + 1,
        reviewDraft: draft,
        ...(r.incident.contextVersion !== undefined
          ? { reviewContextVersion: r.incident.contextVersion }
          : {}),
      };
      return {
        result: incident,
        put: {
          [key]: {
            ...r,
            incident,
            history: [
              ...r.history,
              {
                id: randomUUID(),
                action: "edit",
                at: new Date().toISOString(),
                reviewerUid: s.uid,
                revision: incident.revision,
                draft,
              },
            ],
          },
        },
      };
    });
  }
  async decide(session: Session, id: string, request: DecisionRequest) {
    const key = incidentKey(id),
      sk = sessionKey(session.uid),
      encoded = JSON.stringify(request);
    return this.db.transact([key, sk], (docs) => {
      const s = assertSession(docs[sk]),
        r = own(docs[key], s),
        prior = r.decisions[request.idempotencyKey];
      if (prior) {
        requireCondition(
          prior.request === encoded,
          409,
          "IDEMPOTENCY_CONFLICT",
          "This decision key was already used with different content.",
        );
        return { result: prior.incident };
      }
      this.editable(r.incident, request.expectedRevision);
      requireCondition(
        !request.draft || request.action === "approve",
        400,
        "REVIEW_ACTION",
        "A review draft can only accompany an approval.",
      );
      if (
        request.action === "approve" &&
        r.liveLease &&
        r.liveLease.until > Date.now()
      )
        requireCondition(
          r.liveLease.readyContextVersion === r.incident.contextVersion &&
            r.incident.analysisState === "ready",
          409,
          "VOICE_NOT_REVIEWED",
          "Finish voice intake and review the latest saved report before approving.",
        );
      const draft = request.draft
        ? this.prepareDraft(request.draft)
        : r.incident.reviewDraft;
      const reviewedRevision = r.incident.revision + (request.draft ? 1 : 0);
      const reviewedIncident: Incident = request.draft
        ? {
            ...r.incident,
            revision: reviewedRevision,
            reviewDraft: draft,
            ...(r.incident.contextVersion !== undefined
              ? { reviewContextVersion: r.incident.contextVersion }
              : {}),
          }
        : r.incident;
      requireCondition(
        r.history.length + (request.draft ? 2 : 1) <= 100,
        429,
        "HISTORY_LIMIT",
        "Review history limit reached.",
      );
      if (request.action === "approve")
        requireCondition(
          draft,
          409,
          "REVIEW_REQUIRED",
          "Save your review before approving.",
        );
      if (request.action === "approve")
        requireCondition(
          reviewedIncident.contextVersion === undefined ||
            reviewedIncident.reviewContextVersion ===
              reviewedIncident.contextVersion,
          409,
          "REVIEW_STALE",
          "New information arrived. Recheck and save your review before approving.",
        );
      if (request.action === "approve")
        requireCondition(
          selectedServices(draft!).length > 0,
          400,
          "SERVICES_REQUIRED",
          "Select at least one service before approving the simulation.",
        );
      const at = new Date().toISOString();
      const incident: Incident = {
        ...reviewedIncident,
        revision: reviewedRevision + 1,
        reviewState:
          request.action === "approve"
            ? "approved"
            : request.action === "close"
              ? "closed"
              : "needs_clarification",
        ...(request.action === "approve"
          ? {
              simulationState: "completed" as const,
              dispatchReceipt: {
                id: randomUUID(),
                incidentId: id,
                approvedRevision: reviewedRevision,
                createdAt: at,
                simulated: true as const,
                smsMessages: buildSmsPreviews(id, draft!, this.origin).map(
                  (message) => ({
                    ...message,
                    id: randomUUID(),
                    status: "simulated_sent" as const,
                  }),
                ),
              },
            }
          : {}),
      };
      return {
        result: incident,
        put: {
          [key]: {
            ...r,
            incident,
            decisions: {
              ...r.decisions,
              [request.idempotencyKey]: { request: encoded, incident },
            },
            history: [
              ...r.history,
              ...(request.draft
                ? [
                    {
                      id: randomUUID(),
                      action: "edit",
                      at,
                      reviewerUid: s.uid,
                      revision: reviewedRevision,
                      draft,
                    },
                  ]
                : []),
              {
                id: randomUUID(),
                action: request.action,
                at,
                reviewerUid: s.uid,
                revision: reviewedRevision,
                reason: request.reason,
              },
            ],
          },
        },
      };
    });
  }
  private prepareDraft(draft: ReviewDraft): ReviewDraft {
    requireCondition(
      !draft.destinationName?.trim() ||
        (draft.locationDescription.trim() &&
          draft.confirmedFields.includes("locationDescription")),
      400,
      "LOCATION_UNCONFIRMED",
      "Confirm the incident location before selecting a handoff destination.",
    );
    return draft.services
      ? { ...draft, routing: primaryRouting(draft.services) }
      : draft;
  }
  private editable(i: Incident, revision: number) {
    requireCondition(
      i.revision === revision,
      409,
      "REVISION_CONFLICT",
      "This report changed. Reload it before deciding.",
    );
    requireCondition(
      i.analysisState !== "processing",
      409,
      "ANALYSIS_ACTIVE",
      "Wait for analysis to finish.",
    );
    requireCondition(
      !["approved", "closed"].includes(i.reviewState),
      409,
      "REVIEW_FINISHED",
      "This review is already finished.",
    );
  }
}
