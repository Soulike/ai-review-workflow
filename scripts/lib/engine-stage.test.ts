import assert from "node:assert/strict";
import test from "node:test";
import { engineStage } from "./engine-stage.ts";

test("classifies distinct failed native jobs and pre-agent steps without guessing at other failures", () => {
  assert.equal(
    engineStage([{ name: "detection", conclusion: "failure" }]),
    "threat-detection",
  );
  assert.equal(
    engineStage([
      { name: "Engine (Tavily MCP) / detection", conclusion: "failure" },
    ]),
    "threat-detection",
  );
  assert.equal(
    engineStage([
      {
        name: "Engine (DeepSeek Web MCP) / agent",
        conclusion: "failure",
        steps: [
          { name: "Verify comment-memory origin", conclusion: "failure" },
        ],
      },
    ]),
    "comment-memory",
  );
  assert.equal(
    engineStage([{ name: "safe_outputs", conclusion: "failure" }]),
    "publication",
  );
  assert.equal(
    engineStage([
      {
        name: "agent",
        conclusion: "failure",
        steps: [
          { name: "Verify comment-memory origin", conclusion: "failure" },
        ],
      },
    ]),
    "comment-memory",
  );
  assert.equal(
    engineStage([
      {
        name: "agent",
        conclusion: "failure",
        steps: [
          {
            name: "Hydrate consumer comment memory with the scoped App token",
            conclusion: "failure",
          },
        ],
      },
    ]),
    "comment-memory",
  );
  assert.equal(
    engineStage([
      {
        name: "Validate AI review verdict",
        conclusion: "failure",
        steps: [{ name: "Verify review publication", conclusion: "failure" }],
      },
    ]),
    "publication",
  );
  assert.equal(
    engineStage([
      {
        name: "agent",
        conclusion: "failure",
        steps: [{ name: "Run Copilot", conclusion: "failure" }],
      },
    ]),
    "engine",
  );
  assert.equal(
    engineStage([{ name: "activation", conclusion: "failure" }]),
    undefined,
  );
  assert.equal(engineStage([]), undefined);
});
