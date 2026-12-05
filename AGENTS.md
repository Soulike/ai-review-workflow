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

## Review checklists and subagent guardrails

- **Locations and validation:** Built-in **review checklists** live in
  [`checklists/`](checklists/). Checklist loading, staging, index generation,
  workspace agent cleanup, and hook configuration live in
  [`scripts/lib/checklists.ts`](scripts/lib/checklists.ts) (invoked from
  [`scripts/prepare-review.ts`](scripts/prepare-review.ts), which also
  pre-generates the read-only diff summary). The `preToolUse` guardrail hook
  lives in [`scripts/lib/subagent-guard.ts`](scripts/lib/subagent-guard.ts) and
  [`scripts/subagent-guard-hook.ts`](scripts/subagent-guard-hook.ts). Validate
  checklist, staging, and hook changes with `pnpm test` (including
  [`scripts/lib/builtin-checklists.test.ts`](scripts/lib/builtin-checklists.test.ts),
  [`scripts/lib/checklists.test.ts`](scripts/lib/checklists.test.ts), and
  [`scripts/subagent-guard-hook-cli.test.ts`](scripts/subagent-guard-hook-cli.test.ts))
  and `pnpm check`.
- **Mandatory prompt-and-hook synchronization invariant:** Whenever subagent
  tool restrictions change, update both the shared review prompt
  ([`.github/workflows/shared/review-prompt.md`](.github/workflows/shared/review-prompt.md))
  and the `preToolUse` guardrail hook
  ([`scripts/lib/subagent-guard.ts`](scripts/lib/subagent-guard.ts),
  [`scripts/subagent-guard-hook.ts`](scripts/subagent-guard-hook.ts), and
  `HOOK_TOOL_MATCHER` in [`scripts/lib/checklists.ts`](scripts/lib/checklists.ts))
  in the same change.
- **ADR 0007 enforcement boundary:** Preserve the documented boundary in
  [ADR 0007](docs/adr/0007-retain-the-existing-agent-isolation-model.md) and
  [ADR 0011](docs/adr/0011-use-single-reviewer-with-progressive-review-checklists.md).
  The `preToolUse` hook enforces MCP tool boundaries (blocking `safeoutputs`
  calls for direct and nested subagents), while non-invocation of shell-mounted
  MCP wrappers and non-execution of candidate code remain instruction-level
  guardrails alongside broad shell access.
