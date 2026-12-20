import assert from "node:assert/strict";
import test from "node:test";
import { openUrl } from "./setup-app.ts";

test("browser adapter prints the destination and warns when the launcher exits unsuccessfully", async () => {
  const url = "https://github.com/settings/apps/new";
  const output: string[] = [];
  const warnings: string[] = [];
  let exit: ((code: number | null) => void) | undefined;
  await openUrl(url, {
    platform: "linux",
    output: (message) => output.push(message),
    warn: (message) => warnings.push(message),
    launch: () => ({
      started: Promise.resolve(),
      exited: new Promise((resolve) => {
        exit = resolve;
      }),
      detach: () => {},
    }),
  });
  assert.ok(output.some((message) => message.includes(url)));
  assert.ok(exit);
  exit(3);
  await Promise.resolve();
  assert.ok(
    warnings.some(
      (message) => message.includes(url) && /3|failed|manually/u.test(message),
    ),
  );
});
