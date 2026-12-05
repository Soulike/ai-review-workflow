import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadChecklistsFromDirectory } from "./checklists.ts";

const builtinChecklistsDir = fileURLToPath(
  new URL("../../checklists", import.meta.url),
);

test("built-in review checklists satisfy the production checklist contract", async () => {
  const checklists = await loadChecklistsFromDirectory(
    builtinChecklistsDir,
    builtinChecklistsDir,
    "built-in checklists directory",
  );

  assert.equal(checklists.length, 9);
  assert.ok(
    checklists.some((item) => item.id === "correctness-and-design"),
    "expected built-in checklists to include the baseline correctness-and-design checklist",
  );
});
