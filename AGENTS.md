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

## Private GitHub App and Worker

- [ADR 0014](docs/adr/0014-deliver-reviews-via-private-github-app-with-centralized-gh-aw-execution.md)
  owns the App delivery model; [consumer setup](docs/consumer-setup.md#private-github-app)
  and [App dispatch](docs/app-dispatch.md) own onboarding, base-pinned
  **repository review configuration**, and the fixed `AI Review` **review gate**.
  Preserve the coexisting legacy workflow sources, locks, and shared core/prompt.
- [Worker operations](worker/README.md) and
  [contributor guidance](CONTRIBUTING.md#private-app-and-worker-boundaries) own
  deployment and testing seams. The Worker dispatches only
  `Soulike/ai-review-workflow`, ref `main`, file `app-review.yml`; global App
  `Actions: write` is required, but only the central token requests it.
  Consumer tokens never request Actions write or Contents write; the App never
  holds `contents: write`.
- Use the `setup-private-app` Skill for Private App and Worker provisioning,
  repair, and credential rotation. When changing App permissions, event
  subscriptions, trusted bot identities, central Actions credentials or
  variables, Worker bindings or deployment contracts, or the Skill's
  corresponding requirements, reconcile the other affected contracts and
  Skill guidance in the same change. `pnpm worker:check` covers the isolated
  Worker; `pnpm check` covers the full repository.

## Review checklists and subagent guardrails

- **Locations and validation:** Core review methodology and built-in **review
  checklists** are owned by `Soulike/knowledge-base`'s
  `workflow-review-pull-request` Skill ([ADR 0013](docs/adr/0013-adopt-knowledge-base-pull-request-review-skill.md)).
  Additive consumer checklist loading, staging, and prompt-index rendering live
  in [`scripts/lib/checklists.ts`](scripts/lib/checklists.ts); unconditional
  workspace agent cleanup and hook configuration live in
  [`scripts/lib/agent-guardrails.ts`](scripts/lib/agent-guardrails.ts);
  pre-agent comment-memory bot-origin verification and unrelated `*.md` slot
  cleanup live in [`scripts/lib/comment-memory.ts`](scripts/lib/comment-memory.ts)
  (all invoked from [`scripts/prepare-review.ts`](scripts/prepare-review.ts),
  which also pre-generates the read-only three-dot `merge-base..head` diff
  summary and assembles `/tmp/gh-aw/repository-review-prompt.md`). The
  `preToolUse` guardrail hook lives in
  [`scripts/lib/subagent-guard.ts`](scripts/lib/subagent-guard.ts) and
  [`scripts/subagent-guard-hook.ts`](scripts/subagent-guard-hook.ts). Validate
  checklist, guardrail, comment-memory, staging, and hook changes with
  `pnpm test` (including
  [`scripts/lib/agent-guardrails.test.ts`](scripts/lib/agent-guardrails.test.ts),
  [`scripts/lib/checklists.test.ts`](scripts/lib/checklists.test.ts),
  [`scripts/lib/prepare-review.test.ts`](scripts/lib/prepare-review.test.ts),
  [`scripts/prepare-review-cli.test.ts`](scripts/prepare-review-cli.test.ts),
  and
  [`scripts/subagent-guard-hook-cli.test.ts`](scripts/subagent-guard-hook-cli.test.ts))
  and `pnpm check`.
- **Mandatory prompt-and-hook synchronization invariant:** Whenever subagent
  tool restrictions change, update both the shared review prompt
  ([`.github/workflows/shared/review-prompt.md`](.github/workflows/shared/review-prompt.md))
  and the `preToolUse` guardrail hook
  ([`scripts/lib/subagent-guard.ts`](scripts/lib/subagent-guard.ts), including
  `HOOK_TOOL_MATCHER`, and
  [`scripts/subagent-guard-hook.ts`](scripts/subagent-guard-hook.ts)) in the
  same change.
- **Thin CI adapter boundary (`review-prompt.md`):** Keep
  [`.github/workflows/shared/review-prompt.md`](.github/workflows/shared/review-prompt.md)
  strictly scoped to CI-owned input, safety, **review memory** storage, and
  publication overrides under
  [ADR 0013](docs/adr/0013-adopt-knowledge-base-pull-request-review-skill.md).
  Do not duplicate `workflow-review-pull-request`'s pass structure, internal
  step numbers, internal reference filenames, or closed enumerations of
  upstream footer fields or protocol-state tokens; bind overrides by semantic
  behavior and preserve open pass-through slots for upstream metadata footer
  fields and non-prunable cross-round obligations.
- **ADR 0007 enforcement boundary:** Preserve the documented boundary in
  [ADR 0007](docs/adr/0007-retain-the-existing-agent-isolation-model.md),
  [ADR 0011](docs/adr/0011-use-single-reviewer-with-progressive-review-checklists.md),
  [ADR 0012](docs/adr/0012-use-stateful-incremental-reviews-with-comment-memory.md),
  and
  [ADR 0013](docs/adr/0013-adopt-knowledge-base-pull-request-review-skill.md).
  The `preToolUse` hook enforces MCP tool boundaries (blocking `safeoutputs`
  calls for direct and nested subagents), while non-invocation of shell-mounted
  MCP wrappers, non-execution of candidate code, and subagent non-access to
  `/tmp/gh-aw/comment-memory/` remain instruction-level guardrails alongside
  broad shell access.
