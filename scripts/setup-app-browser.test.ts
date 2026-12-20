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
    interactive: true,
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
  assert.deepEqual(output, [
    `Opening ${url} (open it manually if the browser does not launch).`,
  ]);
  assert.ok(exit);
  exit(3);
  await Promise.resolve();
  assert.deepEqual(warnings, [
    `Browser launcher wslview exited 3; open manually: ${url}`,
  ]);
});

test("noninteractive browser adapter prints the URL without starting a launcher", async () => {
  const url = "https://github.com/settings/apps/new";
  const output: string[] = [];
  let launches = 0;
  await openUrl(url, {
    platform: "linux",
    interactive: false,
    output: (message) => output.push(message),
    launch: () => {
      launches++;
      return {
        started: Promise.resolve(),
        exited: Promise.resolve(0),
        detach: () => {},
      };
    },
  });
  assert.equal(launches, 0);
  assert.deepEqual(output, [`Open manually: ${url}`]);
});
