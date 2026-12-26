import { appendFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  encodeVerifiedPriorBaseline,
  verifyAndCleanCommentMemory,
} from "./lib/comment-memory.ts";

const { values } = parseArgs({
  options: {
    "comment-memory-dir": { type: "string" },
  },
});
const commentMemoryDir = values["comment-memory-dir"];
const repository =
  process.env.AI_REVIEW_REPOSITORY ?? process.env.GITHUB_REPOSITORY ?? "";
const number = Number(process.env.AI_REVIEW_PR_NUMBER);
const token = process.env.GITHUB_TOKEN ?? "";
const result = await verifyAndCleanCommentMemory({
  repository,
  prNumber: number,
  token,
  ...(process.env.GITHUB_API_URL === undefined
    ? {}
    : { apiBaseUrl: process.env.GITHUB_API_URL }),
  ...(commentMemoryDir === undefined ? {} : { commentMemoryDir }),
  ...(process.env.AI_REVIEW_TRUSTED_BOT_LOGIN === undefined
    ? {}
    : { trustedBotLogin: process.env.AI_REVIEW_TRUSTED_BOT_LOGIN }),
});
if (process.env.GITHUB_OUTPUT) {
  await appendFile(
    process.env.GITHUB_OUTPUT,
    `prior-baseline=${encodeVerifiedPriorBaseline(result.priorBaseline)}\n`,
    "utf8",
  );
}
console.log(`Verified ${result.scannedComments} comment-memory origin(s).`);
