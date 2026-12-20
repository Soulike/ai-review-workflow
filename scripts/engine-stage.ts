import { appendFile } from "node:fs/promises";
import { fetchEngineStage } from "./lib/engine-stage.ts";

const repository = process.env.GITHUB_REPOSITORY;
const run = process.env.GITHUB_RUN_ID;
const token = process.env.GH_TOKEN;
if (!repository || !run || !token)
  throw new Error("Central repository, run and Actions token are required.");
const stage = await fetchEngineStage(
  process.env.GITHUB_API_URL ?? "https://api.github.com",
  repository,
  run,
  token,
);
if (process.env.GITHUB_OUTPUT)
  await appendFile(process.env.GITHUB_OUTPUT, `stage=${stage ?? ""}\n`);
console.log(stage ?? "unknown");
