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
  loadConsumerChecklists,
  parseChecklist,
  stageConsumerChecklists,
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

  const consumerRepo = path.join(root, "consumer");
  const outsideDir = path.join(root, "outside-checklists");
  const stagingChecklistsDir = path.join(
    root,
    "staging",
    "consumer-checklists",
  );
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
  const loaded = await loadConsumerChecklists(
    consumerRepo,
    "custom-checklists",
  );
  assert.deepEqual(
    loaded.map((checklist) => checklist.id),
    ["domain-a", "in-repo-link"],
  );

  const runWithChecklistsPath = (checklistsPath: string) =>
    stageConsumerChecklists(consumerRepo, {
      checklistsPath,
      stagingChecklistsDir,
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

  // Failed validations must not create the staging directory
  await assert.rejects(readdir(stagingChecklistsDir), { code: "ENOENT" });
});

test("stages additive consumer checklists with consumer:<id> identifiers and cleans stale files when omitted", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "checklists-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const consumerRepo = path.join(root, "consumer");
  const stagingChecklistsDir = path.join(root, "gh-aw", "consumer-checklists");

  await mkdir(path.join(consumerRepo, "review-checklists"), {
    recursive: true,
  });
  await mkdir(stagingChecklistsDir, { recursive: true });
  await writeFile(
    path.join(stagingChecklistsDir, "stale-old.md"),
    "stale content",
  );

  // Includes a filename ("security.md") matching an internal built-in checklist name:
  // treated strictly additively under consumer:security with no override semantics.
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
      "Consumer additive security instructions.",
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(consumerRepo, "review-checklists", "billing.md"),
    "---\ndescription: Review ledger invariants.\n---\nVerify billing math.\n",
  );

  const staged = await stageConsumerChecklists(consumerRepo, {
    checklistsPath: "review-checklists",
    stagingChecklistsDir,
  });

  assert.deepEqual(
    staged.checklists.map((item) => ({
      id: item.id,
      displayId: item.displayId,
      stagedPath: item.stagedPath,
    })),
    [
      {
        id: "billing",
        displayId: "consumer:billing",
        stagedPath: path.join(stagingChecklistsDir, "billing.md"),
      },
      {
        id: "security",
        displayId: "consumer:security",
        stagedPath: path.join(stagingChecklistsDir, "security.md"),
      },
    ],
  );

  assert.deepEqual((await readdir(stagingChecklistsDir)).sort(), [
    "billing.md",
    "security.md",
  ]);
  assert.equal(
    await readFile(path.join(stagingChecklistsDir, "security.md"), "utf8"),
    "# Custom security checklist\n\nConsumer additive security instructions.\n",
  );

  assert.ok(staged.indexSection !== null);
  assert.match(staged.indexSection, /`consumer:billing`/u);
  assert.match(staged.indexSection, /`consumer:security`/u);
  assert.match(
    staged.indexSection,
    new RegExp(
      path
        .join(stagingChecklistsDir, "security.md")
        .replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
      "u",
    ),
  );
  assert.match(
    staged.indexSection,
    /Custom security: check "tenant" isolation & #secrets\./u,
  );
  assert.match(staged.indexSection, /Skip cosmetic layout edits\./u);

  // When checklists-path is omitted or blank, clear stale staged files and emit no index section
  const cleared = await stageConsumerChecklists(consumerRepo, {
    checklistsPath: "   ",
    stagingChecklistsDir,
  });
  assert.deepEqual(cleared, { checklists: [], indexSection: null });
  await assert.rejects(readdir(stagingChecklistsDir), { code: "ENOENT" });
});
