import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  loadChecklistsFromDirectory,
  parseChecklist,
  prepareChecklists,
} from "./checklists.ts";

test("parses valid review checklists across supported YAML scalar forms", () => {
  const plain = parseChecklist(
    "security.md",
    [
      "---",
      "# leading comment",
      "name: security # inline comment",
      "description: Review auth, trust boundaries, and https://owasp.org risks.",
      "---",
      "",
      "Inspect authentication and authorization changes.",
      "",
    ].join("\n"),
  );
  assert.deepEqual(plain, {
    id: "security",
    description: "Review auth, trust boundaries, and https://owasp.org risks.",
    body: "Inspect authentication and authorization changes.",
  });

  const folded = parseChecklist(
    "contracts-and-compatibility.md",
    [
      "---",
      "description: >-",
      "  Use when public APIs, CLI flags,",
      "  or schemas change.",
      "",
      "  Skip purely internal refactors.",
      "---",
      "Check backward compatibility.",
    ].join("\n"),
  );
  assert.deepEqual(folded, {
    id: "contracts-and-compatibility",
    description:
      "Use when public APIs, CLI flags, or schemas change.\nSkip purely internal refactors.",
    body: "Check backward compatibility.",
  });

  const literal = parseChecklist(
    "testing.md",
    [
      "---",
      "description: |-",
      "  Line one.",
      "  Line two.",
      "---",
      "Check test effectiveness.",
    ].join("\n"),
  );
  assert.equal(literal.description, "Line one.\nLine two.");

  const quoted = parseChecklist(
    "docs-and-agent-guidance.md",
    [
      "---",
      'name: "docs-and-agent-guidance"',
      'description: "Use when: docs, \\"ADRs\\", or #tags change."',
      "---",
      "Verify documentation accuracy.",
    ].join("\n"),
  );
  assert.equal(quoted.description, 'Use when: docs, "ADRs", or #tags change.');

  const singleQuoted = parseChecklist(
    "ux-review.md",
    [
      "---",
      "description: 'Use when: user''s flows & #a11y change.'",
      "---",
      "Check accessibility.",
    ].join("\n"),
  );
  assert.equal(
    singleQuoted.description,
    "Use when: user's flows & #a11y change.",
  );
});

test("rejects unsupported frontmatter keys, malformed YAML, invalid filenames, and incomplete checklists", () => {
  const invalidCases: ReadonlyArray<readonly [string, string, string]> = [
    [
      "unsupported model key",
      "security.md",
      "---\nmodel: gpt-5\ndescription: Review code.\n---\nBody.",
    ],
    [
      "unsupported tools key",
      "security.md",
      "---\ndescription: Review code.\ntools: [read, edit]\n---\nBody.",
    ],
    [
      "unsupported mcp-servers key",
      "security.md",
      '---\ndescription: Review code.\nmcp-servers: { custom: { command: "npx" } }\n---\nBody.',
    ],
    [
      "unsupported arbitrary key",
      "security.md",
      "---\ndescription: Valid.\napplies_to: src/**\n---\nBody.",
    ],
    ["missing frontmatter", "security.md", "No frontmatter at all."],
    ["unclosed frontmatter", "security.md", "---\ndescription: Valid.\nBody."],
    ["empty frontmatter", "security.md", "---\n---\nBody."],
    ["non-mapping sequence", "security.md", "---\n- one\n- two\n---\nBody."],
    ["non-mapping scalar", "security.md", "---\njust a string\n---\nBody."],
    [
      "duplicate key",
      "security.md",
      "---\ndescription: First.\ndescription: Second.\n---\nBody.",
    ],
    [
      "alias key",
      "security.md",
      "---\n&k description: Valid.\n*k : Override.\n---\nBody.",
    ],
    [
      "non-string description",
      "security.md",
      "---\ndescription: true\n---\nBody.",
    ],
    [
      "non-string key",
      "security.md",
      "---\n123: foo\ndescription: Valid.\n---\nBody.",
    ],
    ["empty description", "security.md", '---\ndescription: "   "\n---\nBody.'],
    ["missing description", "security.md", "---\nname: security\n---\nBody."],
    ["empty body", "security.md", "---\ndescription: Valid.\n---\n   \n"],
    [
      "mismatched name",
      "security.md",
      "---\nname: other\ndescription: Valid.\n---\nBody.",
    ],
    [
      "uppercase filename id",
      "README.md",
      "---\ndescription: Valid.\n---\nBody.",
    ],
    [
      "legacy agent suffix filename",
      "security.agent.md",
      "---\ndescription: Valid.\n---\nBody.",
    ],
    [
      "non-markdown filename",
      "security.txt",
      "---\ndescription: Valid.\n---\nBody.",
    ],
  ];

  for (const [label, filename, content] of invalidCases) {
    assert.throws(
      () => parseChecklist(filename, content),
      /Invalid review checklist/u,
      label,
    );
  }
});

test("enforces checklists-path containment, fail-closed markdown validation, symlink safety, and readability", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "checklists-path-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const builtinDir = path.join(root, "builtin");
  const consumerRepo = path.join(root, "consumer");
  const outsideDir = path.join(root, "outside-checklists");
  const stagingRoot = path.join(root, "staging");
  await mkdir(builtinDir, { recursive: true });
  await mkdir(path.join(consumerRepo, "custom-checklists"), {
    recursive: true,
  });
  await mkdir(path.join(consumerRepo, "shared-checklists"), {
    recursive: true,
  });
  await mkdir(path.join(consumerRepo, "empty-checklists"), { recursive: true });
  await mkdir(path.join(consumerRepo, "has-readme"), { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const validChecklist = (id: string, desc: string) =>
    `---\nname: ${id}\ndescription: ${desc}\n---\nInspect ${id}.\n`;

  await writeFile(
    path.join(builtinDir, "correctness.md"),
    validChecklist("correctness", "Check correctness."),
  );
  await writeFile(
    path.join(outsideDir, "escaped.md"),
    validChecklist("escaped", "Should never be loaded."),
  );
  await writeFile(
    path.join(consumerRepo, "shared-checklists", "in-repo-link.md"),
    "---\ndescription: In-repo symlink target.\n---\nInspect linked domain.\n",
  );
  await writeFile(
    path.join(consumerRepo, "custom-checklists", "domain-a.md"),
    validChecklist("domain-a", "Check domain A."),
  );
  await writeFile(path.join(consumerRepo, "custom-checklists", ".gitkeep"), "");
  await symlink(
    path.join(consumerRepo, "shared-checklists", "in-repo-link.md"),
    path.join(consumerRepo, "custom-checklists", "in-repo-link.md"),
  );

  // Positive control: valid relative directory ignores non-.md files and accepts in-repo symlink
  const loaded = await loadChecklistsFromDirectory(
    path.join(consumerRepo, "custom-checklists"),
    consumerRepo,
  );
  assert.deepEqual(
    loaded.map((checklist) => checklist.id),
    ["domain-a", "in-repo-link"],
  );

  const runWithChecklistsPath = (checklistsPath: string) =>
    prepareChecklists(consumerRepo, {
      builtinChecklistsDir: builtinDir,
      checklistsPath,
      disabledChecklists: undefined,
      stagingChecklistsDir: path.join(stagingRoot, "checklists"),
      checklistsIndexPath: path.join(stagingRoot, "checklists-index.md"),
      hookConfigPath: path.join(stagingRoot, "hooks.json"),
    });

  // Fail closed when a directory contains an invalid *.md file such as README.md
  await writeFile(
    path.join(consumerRepo, "has-readme", "domain-a.md"),
    validChecklist("domain-a", "Valid checklist."),
  );
  await writeFile(
    path.join(consumerRepo, "has-readme", "README.md"),
    "# Notes\n",
  );
  await assert.rejects(
    runWithChecklistsPath("has-readme"),
    /Invalid review checklist "README\.md"/u,
  );

  // Reject absolute path, traversal, escaping dir symlink, missing dir, file target, empty-of-.md dir
  await symlink(outsideDir, path.join(consumerRepo, "linked-outside"));
  await writeFile(path.join(consumerRepo, "not-a-dir.md"), "file");
  await writeFile(
    path.join(consumerRepo, "empty-checklists", "notes.txt"),
    "No markdown here.\n",
  );

  for (const invalidPath of [
    outsideDir,
    "../outside-checklists",
    "linked-outside",
    "missing-checklists",
    "not-a-dir.md",
    "empty-checklists",
  ]) {
    await assert.rejects(
      runWithChecklistsPath(invalidPath),
      /checklists-path/u,
      `expected rejection for ${invalidPath}`,
    );
  }

  // Reject escaping *.md symlink inside an otherwise valid checklists-path directory
  const escapingFileDir = path.join(consumerRepo, "has-escaping-checklist");
  await mkdir(escapingFileDir);
  await symlink(
    path.join(outsideDir, "escaped.md"),
    path.join(escapingFileDir, "escaped.md"),
  );
  await assert.rejects(
    runWithChecklistsPath("has-escaping-checklist"),
    /checklists-path/u,
  );

  // Reject subdirectory ending with .md
  const dirEntryDir = path.join(consumerRepo, "has-dir-md");
  await mkdir(path.join(dirEntryDir, "nested.md"), { recursive: true });
  await assert.rejects(runWithChecklistsPath("has-dir-md"), /checklists-path/u);

  // Reject unreadable *.md file (when not running as root)
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    const unreadableDir = path.join(consumerRepo, "has-unreadable-checklist");
    await mkdir(unreadableDir);
    const unreadableFile = path.join(unreadableDir, "secret.md");
    await writeFile(unreadableFile, validChecklist("secret", "Unreadable."));
    await chmod(unreadableFile, 0o000);
    t.after(() => chmod(unreadableFile, 0o600).catch(() => {}));
    await assert.rejects(
      runWithChecklistsPath("has-unreadable-checklist"),
      /checklists-path/u,
    );
  }
});

test("validates disabled-checklists and enforces a non-empty checklist pool", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "checklists-disabled-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const builtinDir = path.join(root, "builtin");
  const consumerRepo = path.join(root, "consumer");
  const stagingRoot = path.join(root, "staging");
  await mkdir(builtinDir, { recursive: true });
  await mkdir(path.join(consumerRepo, "custom"), { recursive: true });

  await writeFile(
    path.join(builtinDir, "correctness.md"),
    "---\ndescription: Check correctness.\n---\nCorrectness body.\n",
  );
  await writeFile(
    path.join(builtinDir, "frontend-web.md"),
    "---\ndescription: Check frontend.\n---\nFrontend body.\n",
  );
  await writeFile(
    path.join(consumerRepo, "custom", "frontend-web.md"),
    "---\ndescription: Override frontend.\n---\nCustom frontend body.\n",
  );
  await writeFile(
    path.join(consumerRepo, "custom", "only-custom.md"),
    "---\ndescription: Custom domain.\n---\nCustom domain body.\n",
  );

  const run = (
    disabledChecklists: string | undefined,
    checklistsPath: string | undefined = undefined,
  ) =>
    prepareChecklists(consumerRepo, {
      builtinChecklistsDir: builtinDir,
      checklistsPath,
      disabledChecklists,
      stagingChecklistsDir: path.join(stagingRoot, "checklists"),
      checklistsIndexPath: path.join(stagingRoot, "checklists-index.md"),
      hookConfigPath: path.join(stagingRoot, "hooks.json"),
    });

  await assert.rejects(run("frontend-web,"), /empty checklist entries/u);
  await assert.rejects(run(",frontend-web"), /empty checklist entries/u);
  await assert.rejects(
    run("frontend-web, frontend-web"),
    /duplicate checklist identifier "frontend-web"/u,
  );
  await assert.rejects(
    run("unknown-checklist"),
    /unknown built-in checklist "unknown-checklist"/u,
  );
  await assert.rejects(
    run("correctness, frontend-web"),
    /At least one review checklist must remain enabled/u,
  );

  const reduced = await run(" frontend-web ");
  assert.deepEqual(
    reduced.activeChecklists.map((item) => ({
      id: item.id,
      source: item.source,
    })),
    [{ id: "correctness", source: "builtin" }],
  );

  const disabledOverridden = await run("frontend-web", "custom");
  assert.deepEqual(
    disabledOverridden.activeChecklists.map((item) => ({
      id: item.id,
      source: item.source,
    })),
    [
      { id: "correctness", source: "builtin" },
      { id: "only-custom", source: "consumer" },
    ],
  );

  const customOnly = await run("correctness, frontend-web", "custom");
  assert.deepEqual(
    customOnly.activeChecklists.map((item) => ({
      id: item.id,
      source: item.source,
    })),
    [{ id: "only-custom", source: "consumer" }],
  );

  await rm(path.join(consumerRepo, "custom", "only-custom.md"));
  await assert.rejects(
    run("correctness, frontend-web", "custom"),
    /At least one review checklist must remain enabled/u,
  );
});

test("merges overrides, stages checklist bodies and compact index, writes safeoutputs-only hook config, and cleans workspace agents", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "checklists-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const builtinDir = path.join(root, "builtin");
  const workspaceRoot = path.join(root, "workspace");
  const consumerRepo = path.join(workspaceRoot, "consumer");
  const stagingChecklistsDir = path.join(root, "gh-aw", "checklists");
  const checklistsIndexPath = path.join(root, "gh-aw", "checklists-index.md");
  const hookConfigPath = path.join(
    root,
    "home",
    ".copilot",
    "hooks",
    "ai-review-guardrails.json",
  );
  const hookScriptPath = path.join(
    root,
    "workflow's scripts",
    "subagent-guard-hook.ts",
  );

  await mkdir(builtinDir, { recursive: true });
  await mkdir(path.join(consumerRepo, "review-checklists"), {
    recursive: true,
  });
  await mkdir(path.join(consumerRepo, ".github", "agents"), {
    recursive: true,
  });
  await mkdir(path.join(consumerRepo, ".claude", "agents"), {
    recursive: true,
  });
  await mkdir(path.join(workspaceRoot, ".github", "agents"), {
    recursive: true,
  });
  await mkdir(path.join(workspaceRoot, ".github", "workflows"), {
    recursive: true,
  });
  await mkdir(path.join(workspaceRoot, ".claude", "agents"), {
    recursive: true,
  });
  await mkdir(stagingChecklistsDir, { recursive: true });

  await writeFile(
    path.join(stagingChecklistsDir, "stale-old.md"),
    "stale content",
  );
  await writeFile(
    path.join(workspaceRoot, ".github", "agents", "coder.agent.md"),
    "unrelated workspace github agent",
  );
  await writeFile(
    path.join(workspaceRoot, ".github", "workflows", "ci.yml"),
    "keep me",
  );
  await writeFile(
    path.join(workspaceRoot, ".claude", "agents", "helper.md"),
    "unrelated workspace claude agent",
  );
  await writeFile(
    path.join(consumerRepo, ".github", "agents", "coder.agent.md"),
    "consumer checkout must stay untouched",
  );
  await writeFile(
    path.join(consumerRepo, ".claude", "agents", "helper.md"),
    "consumer claude dir must stay untouched",
  );

  await writeFile(
    path.join(builtinDir, "correctness.md"),
    "---\nname: correctness\ndescription: Built-in correctness review.\n---\n# Correctness checklist\n\nBuilt-in correctness body.\n",
  );
  await writeFile(
    path.join(builtinDir, "security.md"),
    "---\nname: security\ndescription: Built-in security review.\n---\nBuilt-in security body.\n",
  );
  await writeFile(
    path.join(builtinDir, "frontend-web.md"),
    "---\nname: frontend-web\ndescription: Built-in frontend review.\n---\nBuilt-in frontend body.\n",
  );

  await writeFile(
    path.join(consumerRepo, "review-checklists", "security.md"),
    [
      "---",
      "name: security",
      "description: |-",
      '  Custom security: check "tenant" isolation & #secrets.',
      "  Skip cosmetic layout edits.",
      "---",
      "# Custom security checklist",
      "",
      "Consumer replacement security instructions.",
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(consumerRepo, "review-checklists", "billing.md"),
    "---\ndescription: Review ledger invariants.\n---\nVerify billing math.\n",
  );

  const result = await prepareChecklists(consumerRepo, {
    builtinChecklistsDir: builtinDir,
    checklistsPath: "review-checklists",
    disabledChecklists: "frontend-web",
    stagingChecklistsDir,
    checklistsIndexPath,
    hookConfigPath,
    hookScriptPath,
    workspaceRoot,
  });

  assert.deepEqual(
    result.activeChecklists.map((item) => ({
      id: item.id,
      source: item.source,
    })),
    [
      { id: "billing", source: "consumer" },
      { id: "correctness", source: "builtin" },
      { id: "security", source: "consumer-override" },
    ],
  );

  // Only clean Markdown checklist bodies staged (no .agent.md, no specialist preamble)
  assert.deepEqual((await readdir(stagingChecklistsDir)).sort(), [
    "billing.md",
    "correctness.md",
    "security.md",
  ]);
  const stagedSecurity = await readFile(
    path.join(stagingChecklistsDir, "security.md"),
    "utf8",
  );
  assert.equal(
    stagedSecurity,
    "# Custom security checklist\n\nConsumer replacement security instructions.\n",
  );

  // Compact Markdown index includes IDs, exact staged paths, and descriptions (preserving multiline descriptions)
  const indexContent = await readFile(checklistsIndexPath, "utf8");
  assert.match(indexContent, /`billing`/u);
  assert.match(
    indexContent,
    new RegExp(
      path
        .join(stagingChecklistsDir, "security.md")
        .replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
      "u",
    ),
  );
  assert.match(
    indexContent,
    /Custom security: check "tenant" isolation & #secrets\./u,
  );
  assert.match(indexContent, /Skip cosmetic layout edits\./u);
  assert.doesNotMatch(indexContent, /frontend-web/u);
  assert.doesNotMatch(indexContent, /Built-in security body/u);

  // Slimmed preToolUse hook config matches safeoutputs only and takes no manifest arg
  const hookConfig: unknown = JSON.parse(
    await readFile(hookConfigPath, "utf8"),
  );
  const expectedHookScriptArg = path.join(
    root,
    "workflow'\\''s scripts",
    "subagent-guard-hook.ts",
  );
  assert.deepEqual(hookConfig, {
    version: 1,
    hooks: {
      preToolUse: [
        {
          type: "command",
          bash: `"\${GH_AW_NODE_BIN:-node}" '${expectedHookScriptArg}'`,
          matcher: "safeoutputs[-/_].*",
        },
      ],
    },
  });

  // Root workspace agent directories cleaned while workflows and consumer checkout remain untouched
  await assert.rejects(readdir(path.join(workspaceRoot, ".github", "agents")), {
    code: "ENOENT",
  });
  await assert.rejects(readdir(path.join(workspaceRoot, ".claude", "agents")), {
    code: "ENOENT",
  });
  assert.equal(
    await readFile(
      path.join(workspaceRoot, ".github", "workflows", "ci.yml"),
      "utf8",
    ),
    "keep me",
  );
  assert.equal(
    await readFile(
      path.join(consumerRepo, ".github", "agents", "coder.agent.md"),
      "utf8",
    ),
    "consumer checkout must stay untouched",
  );
  assert.equal(
    await readFile(
      path.join(consumerRepo, ".claude", "agents", "helper.md"),
      "utf8",
    ),
    "consumer claude dir must stay untouched",
  );
});

test("refuses workspace cleanup when workspace-root resolves to or inside the consumer checkout", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "checklists-workspace-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const builtinDir = path.join(root, "builtin");
  const consumerRepo = path.join(root, "consumer");
  const consumerSymlink = path.join(root, "consumer-link");
  const stagingRoot = path.join(root, "staging");

  await mkdir(builtinDir, { recursive: true });
  await mkdir(path.join(consumerRepo, ".github", "agents"), {
    recursive: true,
  });
  await writeFile(
    path.join(builtinDir, "correctness.md"),
    "---\ndescription: Check correctness.\n---\nBody.\n",
  );
  await writeFile(
    path.join(consumerRepo, ".github", "agents", "keep.agent.md"),
    "must not be deleted",
  );
  await symlink(consumerRepo, consumerSymlink);

  const consumerNested = path.join(consumerRepo, "nested-workspace");
  await mkdir(consumerNested, { recursive: true });

  for (const dangerousWorkspace of [
    consumerRepo,
    consumerSymlink,
    consumerNested,
  ]) {
    await assert.rejects(
      prepareChecklists(consumerRepo, {
        builtinChecklistsDir: builtinDir,
        checklistsPath: undefined,
        disabledChecklists: undefined,
        stagingChecklistsDir: path.join(stagingRoot, "checklists"),
        checklistsIndexPath: path.join(stagingRoot, "checklists-index.md"),
        hookConfigPath: path.join(stagingRoot, "hooks.json"),
        workspaceRoot: dangerousWorkspace,
      }),
      /workspace-root must not resolve to or inside the consumer repository checkout/u,
    );
  }

  assert.equal(
    await readFile(
      path.join(consumerRepo, ".github", "agents", "keep.agent.md"),
      "utf8",
    ),
    "must not be deleted",
  );
  await assert.rejects(readdir(path.join(stagingRoot, "checklists")), {
    code: "ENOENT",
  });
});
