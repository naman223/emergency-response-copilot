import { spawn } from "node:child_process";
const env = { ...process.env, VITE_USE_EMULATORS: "true" };
const children = [
  spawn(process.execPath, ["--import", "tsx", "apps/api/src/server.ts"], {
    stdio: "inherit",
    env,
  }),
  spawn("node_modules/.bin/vite", ["apps/web", "--host", "127.0.0.1"], {
    stdio: "inherit",
    env,
  }),
];
if (process.env.LIVE_VOICE_ENABLED === "true") {
  const gateway = spawn(
    process.env.VOICE_PYTHON || "python3",
    [
      "-m",
      "uvicorn",
      "copilot_voice.server:app",
      "--app-dir",
      "apps/voice",
      "--host",
      "127.0.0.1",
      "--port",
      "8183",
      "--ws-max-size",
      "16384",
      "--ws-max-queue",
      "8",
      "--no-access-log",
    ],
    { stdio: "inherit", env },
  );
  gateway.on("error", () => {
    console.error(
      "Voice gateway could not start. Check VOICE_PYTHON and install apps/voice/requirements.txt.",
    );
    stop();
  });
  children.push(gateway);
}
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  for (const c of children) c.kill("SIGTERM");
}
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, stop);
for (const c of children) c.on("exit", () => stop());
