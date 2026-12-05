import { spawn } from "node:child_process";
import { localEnvironment } from "./local-env";
const voice = process.argv.includes("--voice");
if (
  voice &&
  (!process.env.GEMINI_LIVE_MODEL?.trim() ||
    !process.env.GEMINI_LIVE_LOCATION?.trim())
)
  throw new Error(
    "Voice mode requires GEMINI_LIVE_MODEL and GEMINI_LIVE_LOCATION in ignored .env.live.",
  );
const env = localEnvironment(
  process.env,
  voice || process.argv.includes("--live"),
);
env.LIVE_VOICE_ENABLED = voice ? "true" : "false";
const child = spawn(
  "node_modules/.bin/firebase",
  [
    "emulators:exec",
    "--project",
    "demo-emergency-copilot",
    "--only",
    "auth,firestore,storage",
    "node --import tsx scripts/serve.ts",
  ],
  {
    stdio: "inherit",
    env,
  },
);
for (const s of ["SIGINT", "SIGTERM"] as const)
  process.on(s, () => child.kill(s));
child.on("exit", (code) => process.exit(code ?? 0));
