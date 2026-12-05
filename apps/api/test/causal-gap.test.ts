import { expect, it } from "vitest";
import { sourceGroundingErrors } from "../src/conversation/source-grounding";
import type { CoordinatorResponse } from "@copilot/contracts";
import type { ProviderInput } from "../src/conversation/provider";

const source =
  "A man threatened the employee with a knife. The employee has a minor arm injury.";
const input: ProviderInput = {
  report: { text: source },
  turns: [],
  signal: new AbortController().signal,
};
const response = {
  assessment: { facts: [] },
} as unknown as CoordinatorResponse;

it("allows an unresolved injury-cause heading without treating the noun cause as a causal assertion", () => {
  expect(
    sourceGroundingErrors(response, input, [
      ["assessment.unknowns[5]", "Cause of the employee's minor arm injury"],
    ]),
  ).toEqual([]);
});

it("still rejects unsupported causal assertions within the unknown-details list", () => {
  for (const claim of [
    "The suspect caused the employee's injury.",
    "The cause of the employee's injury was the suspect's knife.",
    "Injury caused by the suspect.",
  ]) {
    expect(
      sourceGroundingErrors(response, input, [
        ["assessment.unknowns[0]", claim],
      ]),
    ).toEqual([expect.stringContaining("Unsupported injury cause")]);
  }
});
