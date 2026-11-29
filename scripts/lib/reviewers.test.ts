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
import { parse as parseYaml } from "yaml";

import {
  loadSpecialistsFromDirectory,
  parseSpecialistProfile,
  prepareSpecialists,
} from "./reviewers.ts";
import { parseYamlFrontmatterDocument } from "./yaml-frontmatter.ts";

test("parses valid specialist profiles across supported YAML scalar forms", () => {
  const plain = parseSpecialistProfile(
    "security.agent.md",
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

  const folded = parseSpecialistProfile(
    "contracts-and-compatibility.agent.md",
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

  const literal = parseSpecialistProfile(
    "testing.agent.md",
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

  const quotedAndMultilinePlain = parseSpecialistProfile(
    "docs-and-agent-guidance.agent.md",
    [
      "---",
      'name: "docs-and-agent-guidance"',
      'description: "Use when: docs, \\"ADRs\\", or #tags change."',
      "---",
      "Verify documentation accuracy.",
    ].join("\n"),
  );
  assert.equal(
    quotedAndMultilinePlain.description,
    'Use when: docs, "ADRs", or #tags change.',
  );

  const singleQuoted = parseSpecialistProfile(
    "ux-review.agent.md",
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

  const multilinePlain = parseSpecialistProfile(
    "reliability.agent.md",
    [
      "---",
      "description: Use when retries,",
      "  timeouts, or concurrency change.",
      "---",
      "Inspect failure recovery.",
    ].join("\n"),
  );
  assert.equal(
    multilinePlain.description,
    "Use when retries, timeouts, or concurrency change.",
  );

  const nextLineQuoted = parseSpecialistProfile(
    "next-line-quoted.agent.md",
    [
      "---",
      "description:",
      '  "Use when reviewing',
      '  multi-line quoted descriptions."',
      "---",
      "Inspect carefully.",
    ].join("\n"),
  );
  assert.equal(
    nextLineQuoted.description,
    "Use when reviewing multi-line quoted descriptions.",
  );
});

test("rejects forbidden frontmatter keys, unsupported keys, malformed YAML, and incomplete profiles", () => {
  const forbiddenCases: ReadonlyArray<readonly [string, string, RegExp]> = [
    [
      "model scalar",
      "---\nmodel: gpt-5\ndescription: Review code.\n---\nBody.",
      /forbidden frontmatter field "model"/u,
    ],
    [
      "quoted model key",
      '---\n"model": gpt-5\ndescription: Review code.\n---\nBody.',
      /forbidden frontmatter field "model"/u,
    ],
    [
      "tools block sequence",
      "---\ndescription: Review code.\ntools:\n  - read\n  - edit\n---\nBody.",
      /forbidden frontmatter field "tools"/u,
    ],
    [
      "tools zero-indented block sequence",
      "---\ndescription: Review code.\ntools:\n- read\n- edit\n---\nBody.",
      /forbidden frontmatter field "tools"/u,
    ],
    [
      "tools flow sequence",
      "---\ndescription: Review code.\ntools: [read, edit]\n---\nBody.",
      /forbidden frontmatter field "tools"/u,
    ],
    [
      "tools multiline flow sequence closing at column 0",
      "---\ndescription: Review code.\ntools: [\n  read,\n  edit\n]\n---\nBody.",
      /forbidden frontmatter field "tools"/u,
    ],
    [
      "mcp-servers nested block mapping",
      [
        "---",
        "description: Review code.",
        "mcp-servers:",
        "  custom:",
        "    command: npx",
        "    args:",
        "      - custom-mcp",
        "---",
        "Body.",
      ].join("\n"),
      /forbidden frontmatter field "mcp-servers"/u,
    ],
    [
      "mcp-servers flow mapping",
      '---\ndescription: Review code.\nmcp-servers: { custom: { command: "npx" } }\n---\nBody.',
      /forbidden frontmatter field "mcp-servers"/u,
    ],
  ];

  for (const [label, content, expected] of forbiddenCases) {
    assert.throws(
      () => parseSpecialistProfile("security.agent.md", content),
      expected,
      label,
    );
  }

  const invalidCases: ReadonlyArray<readonly [string, string, string]> = [
    [
      "unsupported key",
      "security.agent.md",
      "---\ndescription: Valid.\ninclude-custom-instructions: false\n---\nBody.",
    ],
    ["missing frontmatter", "security.agent.md", "No frontmatter at all."],
    [
      "unclosed frontmatter",
      "security.agent.md",
      "---\ndescription: Valid.\nBody.",
    ],
    ["empty frontmatter", "security.agent.md", "---\n---\nBody."],
    [
      "non-mapping sequence",
      "security.agent.md",
      "---\n- one\n- two\n---\nBody.",
    ],
    [
      "non-mapping scalar",
      "security.agent.md",
      "---\njust a string\n---\nBody.",
    ],
    [
      "tab indentation",
      "security.agent.md",
      "---\ndescription:\n\tindented with tab\n---\nBody.",
    ],
    [
      "duplicate key",
      "security.agent.md",
      "---\ndescription: First.\ndescription: Second.\n---\nBody.",
    ],
    [
      "duplicate quoted key",
      "security.agent.md",
      '---\ndescription: First.\n"description": Second.\n---\nBody.',
    ],
    [
      "unclosed double quote",
      "security.agent.md",
      '---\ndescription: "unclosed\n---\nBody.',
    ],
    [
      "unclosed single quote",
      "security.agent.md",
      "---\ndescription: 'unclosed\n---\nBody.",
    ],
    [
      "unclosed flow sequence",
      "security.agent.md",
      "---\ndescription: Valid.\ntools: [read\n---\nBody.",
    ],
    [
      "unclosed flow mapping",
      "security.agent.md",
      "---\ndescription: Valid.\nmcp-servers: { a: 1\n---\nBody.",
    ],
    [
      "unquoted colon in plain scalar",
      "security.agent.md",
      "---\ndescription: Use when: auth changes\n---\nBody.",
    ],
    [
      "trailing garbage after quote",
      "security.agent.md",
      '---\ndescription: "Valid." trailing\n---\nBody.',
    ],
    [
      "non-string description boolean",
      "security.agent.md",
      "---\ndescription: true\n---\nBody.",
    ],
    [
      "non-string description number",
      "security.agent.md",
      "---\ndescription: 42\n---\nBody.",
    ],
    [
      "non-string description null",
      "security.agent.md",
      "---\ndescription: null\n---\nBody.",
    ],
    [
      "comment-only frontmatter",
      "security.agent.md",
      "---\n# only comment\n---\nBody.",
    ],
    [
      "non-string numeric key",
      "security.agent.md",
      "---\n123: foo\ndescription: Valid.\n---\nBody.",
    ],
    [
      "non-string boolean key",
      "security.agent.md",
      "---\ntrue: foo\ndescription: Valid.\n---\nBody.",
    ],
    [
      "non-string sequence key",
      "security.agent.md",
      "---\n[a]: foo\ndescription: Valid.\n---\nBody.",
    ],
    [
      "alias key",
      "security.agent.md",
      "---\n&k description: Valid.\n*k : Override.\n---\nBody.",
    ],
    [
      "non-mapping YAML set tag",
      "security.agent.md",
      "---\n!!set\n? description\n---\nBody.",
    ],
    [
      "bare CR line endings",
      "security.agent.md",
      "---\rdescription: Valid.\r---\rBody.",
    ],
    [
      "empty description",
      "security.agent.md",
      '---\ndescription: "   "\n---\nBody.',
    ],
    [
      "missing description",
      "security.agent.md",
      "---\nname: security\n---\nBody.",
    ],
    ["empty body", "security.agent.md", "---\ndescription: Valid.\n---\n   \n"],
    [
      "mismatched name",
      "security.agent.md",
      "---\nname: other\ndescription: Valid.\n---\nBody.",
    ],
    [
      "uppercase filename id",
      "Security.agent.md",
      "---\ndescription: Valid.\n---\nBody.",
    ],
    [
      "non-agent filename",
      "security.md",
      "---\ndescription: Valid.\n---\nBody.",
    ],
  ];

  for (const [label, filename, content] of invalidCases) {
    assert.throws(
      () => parseSpecialistProfile(filename, content),
      /Invalid specialist profile/u,
      label,
    );
  }
});

test("parseYamlFrontmatterDocument supports UTF-8 BOM, CRLF, and '...' closing delimiter", () => {
  const parsed = parseYamlFrontmatterDocument(
    "\uFEFF---\r\nname: security\r\ndescription: Review auth.\r\n...\r\nBody line 1.\r\nBody line 2.\r\n",
  );
  assert.deepEqual(
    parsed.fields,
    new Map<string, unknown>([
      ["name", "security"],
      ["description", "Review auth."],
    ]),
  );
  assert.equal(parsed.body, "Body line 1.\nBody line 2.\n");
});

test("parseYamlFrontmatterDocument rejects non-string keys and non-mapping documents directly", () => {
  for (const [label, content] of [
    ["numeric key", "---\n123: foo\n---\nBody."],
    ["boolean key", "---\ntrue: foo\n---\nBody."],
    ["sequence key", "---\n[a]: foo\n---\nBody."],
    ["alias key", "---\n&k description: Valid.\n*k : Override.\n---\nBody."],
    ["YAML set tag", "---\n!!set\n? description\n---\nBody."],
    ["comment-only frontmatter", "---\n# comment\n---\nBody."],
  ] as const) {
    assert.throws(
      () => parseYamlFrontmatterDocument(content),
      /Invalid YAML frontmatter:/u,
      label,
    );
  }
});

test("parseYamlFrontmatterDocument reports YAML frontmatter errors without specialist-profile wording", () => {
  assert.throws(
    () =>
      parseYamlFrontmatterDocument('---\ndescription: "unclosed\n---\nBody.'),
    (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /YAML frontmatter/u);
      assert.doesNotMatch(error.message, /specialist profile/iu);
      return true;
    },
  );
});

test("enforces reviewers-path containment, symlink safety, directory shape, and readability", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reviewers-path-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const builtinDir = path.join(root, "builtin");
  const consumerRepo = path.join(root, "consumer");
  const outsideDir = path.join(root, "outside-reviewers");
  const stagingRoot = path.join(root, "staging");
  await mkdir(builtinDir, { recursive: true });
  await mkdir(path.join(consumerRepo, "custom-reviewers"), { recursive: true });
  await mkdir(path.join(consumerRepo, "shared-profiles"), { recursive: true });
  await mkdir(path.join(consumerRepo, "empty-reviewers"), { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const validProfile = (id: string, desc: string) =>
    `---\nname: ${id}\ndescription: ${desc}\n---\nInspect ${id}.\n`;

  await writeFile(
    path.join(builtinDir, "correctness.agent.md"),
    validProfile("correctness", "Check correctness."),
  );
  await writeFile(
    path.join(outsideDir, "escaped.agent.md"),
    validProfile("escaped", "Should never be loaded."),
  );
  await writeFile(
    path.join(consumerRepo, "shared-profiles", "internal.agent.md"),
    validProfile("internal", "In-repo symlink target."),
  );
  await writeFile(
    path.join(consumerRepo, "custom-reviewers", "domain-a.agent.md"),
    validProfile("domain-a", "Check domain A."),
  );
  await writeFile(
    path.join(consumerRepo, "custom-reviewers", "README.md"),
    "Documentation file ignored by loader.\n",
  );
  await symlink(
    path.join(consumerRepo, "shared-profiles", "internal.agent.md"),
    path.join(consumerRepo, "custom-reviewers", "in-repo-link.agent.md"),
  );
  // Rename symlink target filename check: in-repo-link has name mismatch if name: internal, so point to nameless profile:
  await writeFile(
    path.join(consumerRepo, "shared-profiles", "in-repo-link.agent.md"),
    "---\ndescription: In-repo symlink target.\n---\nInspect linked domain.\n",
  );
  await rm(
    path.join(consumerRepo, "custom-reviewers", "in-repo-link.agent.md"),
  );
  await symlink(
    path.join(consumerRepo, "shared-profiles", "in-repo-link.agent.md"),
    path.join(consumerRepo, "custom-reviewers", "in-repo-link.agent.md"),
  );

  // Positive control: valid relative directory with non-.agent.md ignored and in-repo symlink accepted
  const loaded = await loadSpecialistsFromDirectory(
    path.join(consumerRepo, "custom-reviewers"),
    consumerRepo,
  );
  assert.deepEqual(
    loaded.map((profile) => profile.id),
    ["domain-a", "in-repo-link"],
  );

  const runWithReviewersPath = (reviewersPath: string) =>
    prepareSpecialists(consumerRepo, {
      builtinReviewersDir: builtinDir,
      reviewersPath,
      disabledReviewers: undefined,
      stagingAgentsDir: path.join(stagingRoot, "agents"),
      activeReviewersManifestPath: path.join(
        stagingRoot,
        "active-reviewers.json",
      ),
      hookConfigPath: path.join(stagingRoot, "hooks.json"),
    });

  // Reject absolute path, traversal, escaping dir symlink, missing dir, file target, empty-of-.agent.md dir
  await symlink(outsideDir, path.join(consumerRepo, "linked-outside"));
  await writeFile(path.join(consumerRepo, "not-a-dir.md"), "file");
  await writeFile(
    path.join(consumerRepo, "empty-reviewers", "README.md"),
    "No agents here.\n",
  );

  for (const invalidPath of [
    outsideDir,
    "../outside-reviewers",
    "linked-outside",
    "missing-reviewers",
    "not-a-dir.md",
    "empty-reviewers",
  ]) {
    await assert.rejects(
      runWithReviewersPath(invalidPath),
      /reviewers-path/u,
      `expected rejection for ${invalidPath}`,
    );
  }

  // Reject escaping *.agent.md symlink inside an otherwise valid reviewers-path directory
  const escapingFileDir = path.join(consumerRepo, "has-escaping-agent");
  await mkdir(escapingFileDir);
  await symlink(
    path.join(outsideDir, "escaped.agent.md"),
    path.join(escapingFileDir, "escaped.agent.md"),
  );
  await assert.rejects(
    runWithReviewersPath("has-escaping-agent"),
    /reviewers-path/u,
  );

  // Reject subdirectory ending with .agent.md
  const dirEntryDir = path.join(consumerRepo, "has-dir-agent");
  await mkdir(path.join(dirEntryDir, "nested.agent.md"), { recursive: true });
  await assert.rejects(
    runWithReviewersPath("has-dir-agent"),
    /reviewers-path/u,
  );

  // Reject unreadable *.agent.md file (when not running as root)
  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    const unreadableDir = path.join(consumerRepo, "has-unreadable-agent");
    await mkdir(unreadableDir);
    const unreadableFile = path.join(unreadableDir, "secret.agent.md");
    await writeFile(unreadableFile, validProfile("secret", "Unreadable."));
    await chmod(unreadableFile, 0o000);
    t.after(() => chmod(unreadableFile, 0o600).catch(() => {}));
    await assert.rejects(
      runWithReviewersPath("has-unreadable-agent"),
      /reviewers-path/u,
    );
  }
});

test("validates disabled-reviewers and enforces a non-empty specialist pool", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reviewers-disabled-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const builtinDir = path.join(root, "builtin");
  const consumerRepo = path.join(root, "consumer");
  const stagingRoot = path.join(root, "staging");
  await mkdir(builtinDir, { recursive: true });
  await mkdir(path.join(consumerRepo, "custom"), { recursive: true });

  await writeFile(
    path.join(builtinDir, "correctness.agent.md"),
    "---\ndescription: Check correctness.\n---\nCorrectness body.\n",
  );
  await writeFile(
    path.join(builtinDir, "frontend-web.agent.md"),
    "---\ndescription: Check frontend.\n---\nFrontend body.\n",
  );
  await writeFile(
    path.join(consumerRepo, "custom", "frontend-web.agent.md"),
    "---\ndescription: Override frontend.\n---\nCustom frontend body.\n",
  );
  await writeFile(
    path.join(consumerRepo, "custom", "only-custom.agent.md"),
    "---\ndescription: Custom domain.\n---\nCustom domain body.\n",
  );

  const run = (
    disabledReviewers: string | undefined,
    reviewersPath: string | undefined = undefined,
  ) =>
    prepareSpecialists(consumerRepo, {
      builtinReviewersDir: builtinDir,
      reviewersPath,
      disabledReviewers,
      stagingAgentsDir: path.join(stagingRoot, "agents"),
      activeReviewersManifestPath: path.join(
        stagingRoot,
        "active-reviewers.json",
      ),
      hookConfigPath: path.join(stagingRoot, "hooks.json"),
    });

  // Reject empty entries, duplicates, unknown built-ins, and emptying pool
  await assert.rejects(run("frontend-web,"), /empty specialist entries/u);
  await assert.rejects(run(",frontend-web"), /empty specialist entries/u);
  await assert.rejects(
    run("frontend-web, frontend-web"),
    /duplicate specialist identifier "frontend-web"/u,
  );
  await assert.rejects(
    run("unknown-specialist"),
    /unknown built-in specialist "unknown-specialist"/u,
  );
  await assert.rejects(
    run("correctness, frontend-web"),
    /At least one specialist reviewer must remain enabled/u,
  );

  // Positive control: disabling one built-in leaves remaining built-in active
  const reduced = await run(" frontend-web ");
  assert.deepEqual(
    reduced.activeReviewers.map((r) => ({ id: r.id, source: r.source })),
    [{ id: "correctness", source: "builtin" }],
  );

  // Disabling an overridden built-in removes it after applying overrides and additions
  const disabledOverridden = await run("frontend-web", "custom");
  assert.deepEqual(
    disabledOverridden.activeReviewers.map((r) => ({
      id: r.id,
      source: r.source,
    })),
    [
      { id: "correctness", source: "builtin" },
      { id: "only-custom", source: "consumer" },
    ],
  );

  // Disabling all built-ins succeeds when consumer also supplies a custom (non-built-in) specialist
  const customOnly = await run("correctness, frontend-web", "custom");
  assert.deepEqual(
    customOnly.activeReviewers.map((r) => ({ id: r.id, source: r.source })),
    [{ id: "only-custom", source: "consumer" }],
  );

  // Disabling all built-ins still fails closed when consumer directory only overrides disabled built-ins
  await rm(path.join(consumerRepo, "custom", "only-custom.agent.md"));
  await assert.rejects(
    run("correctness, frontend-web", "custom"),
    /At least one specialist reviewer must remain enabled/u,
  );
});

test("merges overrides, stages isolated profiles with runtime preamble, writes hook config, and cleans root workspace agents", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reviewers-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const builtinDir = path.join(root, "builtin");
  const workspaceRoot = path.join(root, "workspace");
  const consumerRepo = path.join(workspaceRoot, "consumer");
  const stagingAgentsDir = path.join(root, "gh-aw", ".github", "agents");
  const manifestDir = path.join(root, "dir with space and 'quote'");
  const activeReviewersManifestPath = path.join(
    manifestDir,
    "active-reviewers.json",
  );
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
    "specialist-guard-hook.ts",
  );

  await mkdir(builtinDir, { recursive: true });
  await mkdir(path.join(consumerRepo, "review-specialists"), {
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
  await mkdir(stagingAgentsDir, { recursive: true });

  // Stale agent left over in staging directory must be cleared
  await writeFile(
    path.join(stagingAgentsDir, "stale-old.agent.md"),
    "stale content",
  );

  // Unrelated agents in root workspace vs consumer checkout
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

  // Built-ins: correctness (kept), security (overridden), frontend-web (disabled)
  await writeFile(
    path.join(builtinDir, "correctness.agent.md"),
    "---\nname: correctness\ndescription: Built-in correctness review.\n---\nBuilt-in correctness body.\n",
  );
  await writeFile(
    path.join(builtinDir, "security.agent.md"),
    "---\nname: security\ndescription: Built-in security review.\n---\nBuilt-in security body.\n",
  );
  await writeFile(
    path.join(builtinDir, "frontend-web.agent.md"),
    "---\nname: frontend-web\ndescription: Built-in frontend review.\n---\nBuilt-in frontend body.\n",
  );

  // Consumer override for security (with special YAML chars in description) + custom addition
  await writeFile(
    path.join(consumerRepo, "review-specialists", "security.agent.md"),
    [
      "---",
      "name: security",
      'description: "Custom security: check \\"tenant\\" isolation & #secrets."',
      "---",
      "Consumer replacement security instructions.",
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(consumerRepo, "review-specialists", "billing.agent.md"),
    "---\ndescription: Review ledger invariants.\n---\nVerify billing math.\n",
  );

  const result = await prepareSpecialists(consumerRepo, {
    builtinReviewersDir: builtinDir,
    reviewersPath: "review-specialists",
    disabledReviewers: "frontend-web",
    stagingAgentsDir,
    activeReviewersManifestPath,
    hookConfigPath,
    hookScriptPath,
    workspaceRoot,
  });

  assert.deepEqual(
    result.activeReviewers.map((r) => ({ id: r.id, source: r.source })),
    [
      { id: "billing", source: "consumer" },
      { id: "correctness", source: "builtin" },
      { id: "security", source: "consumer-override" },
    ],
  );

  // Verify stale file was removed and only active profiles exist in staging dir
  const stagedEntries = (await readdir(stagingAgentsDir)).sort();
  assert.deepEqual(stagedEntries, [
    "billing.agent.md",
    "correctness.agent.md",
    "security.agent.md",
  ]);

  // Verify staged security profile via independent YAML parser
  const stagedSecurity = await readFile(
    path.join(stagingAgentsDir, "security.agent.md"),
    "utf8",
  );
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(stagedSecurity);
  assert(match !== null);
  const frontmatterRaw = match[1];
  const stagedBody = match[2];
  assert(frontmatterRaw !== undefined && stagedBody !== undefined);
  const parsedFrontmatter: unknown = parseYaml(frontmatterRaw);
  assert.deepEqual(parsedFrontmatter, {
    name: "security",
    description: 'Custom security: check "tenant" isolation & #secrets.',
    "include-custom-instructions": true,
  });

  // Verify shared runtime preamble + consumer override body (and absence of built-in body)
  assert.match(stagedBody, /safeoutputs/u);
  assert.match(stagedBody, /task/u);
  assert.match(stagedBody, /explore/u);
  assert.match(stagedBody, /general-purpose/u);
  assert.match(stagedBody, /ADR 0007/u);
  assert.match(stagedBody, /\/tmp\/gh-aw\/repository-review-prompt\.md/u);
  assert.match(stagedBody, /Out-of-scope leads/u);
  assert.match(stagedBody, /Consumer replacement security instructions\./u);
  assert.doesNotMatch(stagedBody, /Built-in security body/u);

  // Verify active-reviewers manifest
  const manifest: unknown = JSON.parse(
    await readFile(activeReviewersManifestPath, "utf8"),
  );
  assert.deepEqual(manifest, {
    version: 1,
    reviewers: ["billing", "correctness", "security"],
  });

  // Verify hook config schema, matcher, and safe single-quote escaping
  const hookConfig: unknown = JSON.parse(
    await readFile(hookConfigPath, "utf8"),
  );
  const expectedHookScriptArg = path.join(
    root,
    "workflow'\\''s scripts",
    "specialist-guard-hook.ts",
  );
  const expectedManifestArg = path.join(
    root,
    "dir with space and '\\''quote'\\''",
    "active-reviewers.json",
  );
  const expectedBash = `"\${GH_AW_NODE_BIN:-node}" '${expectedHookScriptArg}' '${expectedManifestArg}'`;
  assert.deepEqual(hookConfig, {
    version: 1,
    hooks: {
      preToolUse: [
        {
          type: "command",
          bash: expectedBash,
          matcher: "safeoutputs[-/_].*|task",
        },
      ],
    },
  });

  // Verify root workspace agent directories were cleaned while workflows and consumer checkout remain untouched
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

test("refuses workspace cleanup when workspace-root resolves to the consumer checkout", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "reviewers-workspace-"));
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
    path.join(builtinDir, "correctness.agent.md"),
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
      prepareSpecialists(consumerRepo, {
        builtinReviewersDir: builtinDir,
        reviewersPath: undefined,
        disabledReviewers: undefined,
        stagingAgentsDir: path.join(stagingRoot, "agents"),
        activeReviewersManifestPath: path.join(
          stagingRoot,
          "active-reviewers.json",
        ),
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
  // Transactionality: staging directory must not have been written when validation failed
  await assert.rejects(readdir(path.join(stagingRoot, "agents")), {
    code: "ENOENT",
  });
});
