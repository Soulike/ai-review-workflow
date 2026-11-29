import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadSpecialistsFromDirectory } from "./reviewers.ts";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const builtinReviewersDir = fileURLToPath(
  new URL("../../reviewers", import.meta.url),
);

test("built-in specialist reviewers satisfy the production specialist profile contract", async () => {
  const profiles = await loadSpecialistsFromDirectory(
    builtinReviewersDir,
    repositoryRoot,
    "built-in reviewers directory",
  );

  assert.ok(
    profiles.length > 0,
    "expected built-in reviewers directory to resolve at least one valid specialist",
  );
});
