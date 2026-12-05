import { evaluatePreToolUse } from "./lib/subagent-guard.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

try {
  const rawEvent = await readStdin();
  const decision = evaluatePreToolUse(rawEvent);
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
      : "Subagent preToolUse guardrail failed.",
  );
  process.exitCode = 1;
}
