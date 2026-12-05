import { test, expect } from "@playwright/test";
test.use({
  permissions: ["microphone"],
  launchOptions: {
    args: [
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
    ],
  },
});
test("native microphone frames, captions, pause and end work through the voice protocol", async ({
  page,
}) => {
  await page.route("**/api/samples", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: { ...body, liveVoiceEnabled: true },
    });
  });
  // Keep this browser interaction test independent of paid assessment calls.
  await page.route("**/api/incidents/*/turns", async (route) => {
    const snapshot = await page.request.get(
      route
        .request()
        .url()
        .replace(/\/turns$/, "/conversation"),
      { headers: { authorization: route.request().headers().authorization } },
    );
    await route.fulfill({
      contentType: "application/x-ndjson",
      body: `${JSON.stringify({
        type: "completed",
        turnId: route.request().postDataJSON().turnId,
        sequence: 1,
        snapshot: await snapshot.json(),
      })}\n\n`,
    });
  });
  let frames = 0,
    ended = false;
  let send = (_message: unknown) => {};
  await page.routeWebSocket("**/voice/*", (socket) => {
    send = (message) => socket.send(JSON.stringify(message));
    socket.onMessage((raw) => {
      const m = JSON.parse(String(raw));
      if (m.type === "auth") {
        expect(m.token).toBeTruthy();
        expect(socket.url()).not.toContain("token");
        socket.send(
          JSON.stringify({ type: "ready", maxSeconds: 180, nativeAudio: true }),
        );
        socket.send(JSON.stringify({ type: "connected" }));
        socket.send(
          JSON.stringify({
            type: "transcript",
            speaker: "user",
            text: "Loading ",
            partial: true,
          }),
        );
        socket.send(
          JSON.stringify({
            type: "transcript",
            speaker: "user",
            text: "Loading bay 3.",
            partial: false,
          }),
        );
        socket.send(
          JSON.stringify({
            type: "transcript",
            speaker: "user",
            text: "Correction: bay 4.",
            partial: false,
          }),
        );
        socket.send(JSON.stringify({ type: "interrupted" }));
      }
      if (m.type === "audio") frames++;
      if (m.type === "prepare") {
        socket.send(JSON.stringify({ type: "state", state: "preparing" }));
        socket.send(
          JSON.stringify({ type: "progress", stage: "drafting_report" }),
        );
      }
      if (m.type === "end") {
        ended = true;
        socket.send(
          JSON.stringify({
            type: "ended",
            message: "Source transcript retained.",
          }),
        );
      }
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Start demo session" }).click();
  await page
    .getByRole("button", {
      name: "Start sample conversation: Followed near the north gate",
    })
    .click();
  const panel = page.getByRole("region", {
    name: "Live voice incident reporting",
  });
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Start live voice" }),
  ).toBeEnabled();
  await panel.getByRole("button", { name: "Start live voice" }).click();
  await expect(
    panel.getByText("Correction: bay 4.", { exact: false }),
  ).toBeVisible();
  await expect.poll(() => frames).toBeGreaterThan(0);
  const guidance = panel.getByRole("status", { name: "Voice guidance" });
  const beforeSuggestion = frames;
  send({ type: "review_available" });
  await expect(
    panel.getByText(
      "Keep speaking, or choose Finish voice and review when you're ready.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Mute", exact: true }),
  ).toBeVisible();
  await expect.poll(() => frames).toBeGreaterThan(beforeSuggestion);
  send({
    type: "audio",
    data: Buffer.alloc(48000).toString("base64"),
    mimeType: "audio/pcm;rate=24000",
  });
  send({
    type: "transcript",
    speaker: "agent",
    text: "Are you currently in a safe place?",
    partial: false,
  });
  send({ type: "turn_complete" });
  await expect(guidance).toContainText("Coordinator is speaking");
  await expect(guidance).not.toContainText("Speak your answer now");
  await expect(guidance).toContainText("Speak your answer now");
  await expect(guidance).toContainText("Microphone is on");
  await page.screenshot({
    path: test.info().outputPath("voice-guidance-desktop.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: test.info().outputPath("voice-guidance-mobile.png"),
    fullPage: true,
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  await panel.getByRole("button", { name: "Mute", exact: true }).click();
  await expect(guidance).toContainText("Microphone muted");
  await expect(guidance).not.toContainText("Speak your answer now");
  await panel.getByRole("button", { name: "Unmute", exact: true }).click();
  await expect(guidance).toContainText("Speak your answer now");
  send({ type: "transcript", speaker: "user", text: "I am", partial: true });
  await expect(guidance).toContainText("Listening to you");
  send({
    type: "transcript",
    speaker: "user",
    text: "I am in a safe place.",
    partial: false,
  });
  await expect(guidance).toContainText("Answer received");
  send({
    type: "audio",
    data: Buffer.alloc(96000).toString("base64"),
    mimeType: "audio/pcm;rate=24000",
  });
  await expect(guidance).toContainText("Coordinator is speaking");
  send({ type: "interrupted" });
  await expect(guidance).toContainText("Listening to you");
  await panel.getByRole("button", { name: "Finish voice and review" }).click();
  await expect(guidance).toContainText("Drafting incident report");
  await expect(
    guidance.getByRole("timer", { name: "Report preparation elapsed" }),
  ).toContainText(/Elapsed: [1-9][0-9]*s/);
  send({ type: "progress", stage: "checking_evidence" });
  await expect(guidance).toContainText("Checking evidence and consistency");
  await expect(panel.getByText("Awaiting human approval")).not.toBeVisible();
  send({ type: "progress", stage: "repairing_report" });
  await expect(guidance).toContainText("Reconciling assessment details");
  send({ type: "progress", stage: "updating_context" });
  await expect(guidance).toContainText("Saving checked report");
  send({
    type: "transcript",
    speaker: "user",
    text: "Late correction: loading bay four.",
    partial: false,
  });
  send({ type: "prepared", incident: { voiceTurnCount: 3 } });
  await expect(panel.getByText("Awaiting human approval")).not.toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Finish voice and review" }),
  ).toBeVisible();
  await panel.getByRole("button", { name: "Finish voice and review" }).click();
  send({ type: "prepared", incident: { voiceTurnCount: 4 } });
  await expect(panel.getByText("Awaiting human approval")).toBeVisible();
  await expect(guidance).toContainText("Microphone paused for review");
  await expect(guidance).not.toContainText("Speak your answer now");
  const before = frames;
  await page.waitForTimeout(200);
  expect(frames).toBe(before);
  await panel.getByRole("button", { name: "End voice" }).click();
  await expect.poll(() => ended).toBe(true);
  await expect(guidance).toContainText("Microphone off");
  await expect(
    panel.getByRole("button", { name: "Reconnect voice" }),
  ).toBeVisible();
});
