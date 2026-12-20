import { readFile } from "node:fs/promises";
import { readReviewResult, requireApproved } from "./lib/review-result.ts";

try {
  const args = process.argv.slice(2);
  if (args.includes("--publication-only")) {
    const publicationStatus = process.env.AI_REVIEW_PUBLICATION_STATUS;
    const appliedItems = Number(
      process.env.AI_REVIEW_PUBLICATION_ITEMS_APPLIED,
    );
    if (
      publicationStatus !== "success" ||
      !Number.isSafeInteger(appliedItems) ||
      appliedItems < 1
    ) {
      throw new Error(
        `Required review was not published successfully (status: ${publicationStatus ?? "missing"}, applied items: ${process.env.AI_REVIEW_PUBLICATION_ITEMS_APPLIED ?? "missing"}).`,
      );
    }
  } else {
    for (const name of [
      "AI_REVIEW_PREPARE_RESULT",
      "AI_REVIEW_AGENT_RESULT",
      "AI_REVIEW_SAFE_OUTPUTS_RESULT",
      "AI_REVIEW_VERDICT_RESULT",
    ]) {
      if (process.env[name] !== "success") {
        throw new Error(
          `${name} did not succeed (${process.env[name] ?? "missing"}).`,
        );
      }
    }
    const publicationStatus = process.env.AI_REVIEW_PUBLICATION_STATUS;
    const appliedItems = Number(
      process.env.AI_REVIEW_PUBLICATION_ITEMS_APPLIED,
    );
    // The validated stream requires a review. No skipped outputs and at least
    // one applied item establish its publication; job success alone does not.
    if (
      publicationStatus !== "success" ||
      !Number.isSafeInteger(appliedItems) ||
      appliedItems < 1
    ) {
      throw new Error(
        `Required review was not published successfully (status: ${publicationStatus ?? "missing"}, applied items: ${process.env.AI_REVIEW_PUBLICATION_ITEMS_APPLIED ?? "missing"}).`,
      );
    }
    const allowNeedsChange = args.includes("--allow-needs-change");
    const file = args.find((arg) => arg !== "--allow-needs-change");
    if (!file) throw new Error("The review-result artifact path is required.");
    const result = readReviewResult(JSON.parse(await readFile(file, "utf8")));
    if (allowNeedsChange) {
      console.log(`AI review verdict: ${result.verdict}.`);
    } else {
      requireApproved(result);
      console.log("AI review approved.");
    }
  }
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "AI review gate failed.",
  );
  process.exitCode = 1;
}
