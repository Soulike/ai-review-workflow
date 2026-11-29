import { readFile } from "node:fs/promises";
import {
  evaluatePreToolUse,
  parseActiveReviewersManifest,
} from "./lib/specialist-guard.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

try {
  const manifestPath = process.argv[2];
  if (!manifestPath) {
    throw new Error("Active reviewers manifest path argument is required.");
  }
  const rawManifest = await readFile(manifestPath, "utf8");
  const activeReviewers = parseActiveReviewersManifest(rawManifest);
  const rawEvent = await readStdin();
  const decision = evaluatePreToolUse(rawEvent, activeReviewers);
  if (decision.decision === "deny") {
    process.stdout.write(
      `${JSON.stringify({
        permissionDecision: "deny",
        permissionDecisionReason: decision.reason,
      })}\n`,
    );
  }
} catch (error) {
  console.error(
    error instanceof Error
      ? error.message
      : "Specialist preToolUse guardrail failed.",
  );
  process.exitCode = 1;
}
