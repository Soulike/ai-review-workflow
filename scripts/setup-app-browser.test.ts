import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { openUrl } from "./setup-app.ts";

test("browser adapter prints destination and warns on opener failure", async () => {
  const url = "https://github.com/settings/apps/new";
  const output: string[] = [];
  const warnings: string[] = [];
  const child = new EventEmitter();
  await openUrl(url, {
    interactive: true,
    output: (message) => output.push(message),
    warn: (message) => warnings.push(message),
    opener: async () => child,
  });
  child.emit("exit", 3);
  await openUrl(url, {
    interactive: true,
    output: () => {},
    warn: (message) => warnings.push(message),
    opener: async () => Object.assign(new EventEmitter(), { exitCode: 2 }),
  });
  await openUrl(url, {
    interactive: true,
    output: () => {},
    warn: (message) => warnings.push(message),
    opener: async () => {
      throw new Error("no display");
    },
  });
  assert.deepEqual(output, [
    `Opening ${url} (open it manually if the browser does not launch).`,
  ]);
  assert.deepEqual(warnings, [
    `Browser launcher exited 3; open manually: ${url}`,
    `Browser launcher exited 2; open manually: ${url}`,
    `Could not open ${url}: no display`,
  ]);
});

test("noninteractive browser adapter prints the URL without starting a launcher", async () => {
  const url = "https://github.com/settings/apps/new";
  const output: string[] = [];
  let launches = 0;
  await openUrl(url, {
    interactive: false,
    output: (message) => output.push(message),
    opener: async () => {
      launches++;
      return new EventEmitter();
    },
  });
  assert.equal(launches, 0);
  assert.deepEqual(output, [`Open manually: ${url}`]);
});
