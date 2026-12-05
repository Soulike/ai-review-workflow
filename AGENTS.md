# Repository conventions

## Agent skills

### gh-aw upgrades

Use the [gh-aw upgrade Skill](.agents/skills/upgrade-gh-aw/SKILL.md) before
assessing or implementing an upgrade of gh-aw or its selected review runtime,
including compatibility fixes during the upgrade.

### Issue tracker

Read the [issue-tracker instructions](docs/agents/issue-tracker.md) before
creating, reading, or updating engineering specs and tickets.

### Triage labels

Use the [triage-label mapping](docs/agents/triage-labels.md) when an engineering
Skill asks to classify an issue or change its triage state.

### Domain docs

Read the [domain-document instructions](docs/agents/domain.md) before exploring,
designing, or implementing a change.

## Specialist reviewers and guardrails

- **Locations and validation:** Built-in **specialist reviewer** profiles live
  in [`reviewers/`](reviewers/). Specialist loading, staging, runtime preamble
  injection, workspace agent cleanup, and hook configuration live in
  [`scripts/lib/reviewers.ts`](scripts/lib/reviewers.ts) (invoked from
  [`scripts/prepare-review.ts`](scripts/prepare-review.ts)). The `preToolUse`
  guardrail hook lives in
  [`scripts/lib/specialist-guard.ts`](scripts/lib/specialist-guard.ts) and
  [`scripts/specialist-guard-hook.ts`](scripts/specialist-guard-hook.ts).
  Validate profile, staging, and hook changes with `pnpm test` (including
  [`scripts/lib/builtin-reviewers.test.ts`](scripts/lib/builtin-reviewers.test.ts),
  [`scripts/lib/reviewers.test.ts`](scripts/lib/reviewers.test.ts), and
  [`scripts/specialist-guard-hook-cli.test.ts`](scripts/specialist-guard-hook-cli.test.ts))
  and `pnpm check`.
- **Mandatory prompt-and-hook synchronization invariant:** Whenever subagent
  tool or delegation restrictions change, update both the shared specialist
  runtime instructions (`SPECIALIST_RUNTIME_PREAMBLE` in
  [`scripts/lib/reviewers.ts`](scripts/lib/reviewers.ts)) and the `preToolUse`
  guardrail hook
  ([`scripts/lib/specialist-guard.ts`](scripts/lib/specialist-guard.ts),
  [`scripts/specialist-guard-hook.ts`](scripts/specialist-guard-hook.ts), and
  `HOOK_TOOL_MATCHER` in [`scripts/lib/reviewers.ts`](scripts/lib/reviewers.ts))
  in the same change.
- **ADR 0007 enforcement boundary:** Preserve the documented boundary in
  [ADR 0007](docs/adr/0007-retain-the-existing-agent-isolation-model.md),
  [ADR 0010](docs/adr/0010-use-main-and-specialist-reviewers.md), and
  [ADR 0011](docs/adr/0011-use-stateful-incremental-reviews-with-comment-memory.md).
  The `preToolUse` hook enforces MCP tool boundaries (blocking `safeoutputs`
  calls and recursive peer-specialist `task` dispatch for direct and nested
  subagents), while non-invocation of shell-mounted MCP wrappers, non-execution
  of candidate code, and barring **specialist reviewers** from reading or
  writing `/tmp/gh-aw/comment-memory/` remain instruction-level guardrails in
  `SPECIALIST_RUNTIME_PREAMBLE` alongside broad shell access. Pre-agent
  comment-memory origin verification and unrelated memory-file cleanup live in
  [`scripts/lib/comment-memory.ts`](scripts/lib/comment-memory.ts) (invoked
  from [`scripts/lib/prepare-review.ts`](scripts/lib/prepare-review.ts) before
  specialist staging and workspace cleanup).
