# Use a single reviewer with progressive review checklists

Core review methodology ownership, repository-local built-in checklists,
`disabled-checklists`, same-ID checklist overrides, and two-dot `base..head`
diff-summary generation were superseded by
[ADR 0013](0013-adopt-knowledge-base-pull-request-review-skill.md). Single
**reviewer** execution, progressive on-demand **review checklists**, optional
read-only helper subagents, and the `preToolUse` guardrail boundary remain
unchanged; the original decision is recorded below.

This supersedes
[ADR 0010](0010-use-main-and-specialist-reviewers.md).

Replace parallel specialist subagent dispatch with a single **reviewer**
session guided by progressive-disclosure **review checklists** inside the
existing single `gh-aw` `agent` job. The **reviewer** establishes holistic
understanding from a deterministically generated read-only diff summary and the
exact `base..head` diff, evaluates the **change rationale** and implementation
separately, semantically selects applicable **review checklists** from a staged
index, reads only the selected checklists on demand, actively verifies blocking
candidate findings against counterexamples, and publishes the single
consolidated review and **review verdict**.

Built-in checklists live in `checklists/*.md` as declarative Markdown files
rather than Copilot CLI custom agent profiles (`*.agent.md`). **Consumer
repositories** may add or override checklists strictly from the exact
pull-request event's `base` commit via `checklists-path` and disable built-in
checklists by identifier via `disabled-checklists` (replacing
`reviewers-path` and `disabled-reviewers` cleanly under
[ADR 0002](0002-consume-main-without-a-release-process.md)), while keeping at
least one enabled checklist. The **repository review prompt** remains the
repository-wide baseline applied alongside any selected **review checklists**.

## Considered options

- **Retaining full-model parallel specialist subagents (ADR 0010)** gave each
  domain an isolated window, but production runs showed broad fan-out across
  isolated KV caches repeating the same `knowledge-base` reads, Git diffs, and
  web fetches across up to nine sessions (3–7× single-reviewer AI Credit spend
  and exceeding the 1,000-credit budget on a 22-file pull request) while
  frequently returning zero adopted findings.
- **Model-tiered parallel specialists** (running finders on cheaper/smaller
  models with a flagship verifier) would lower per-agent spend, but still pays
  cold prefix writes and duplicated comprehension across sessions, introduces
  cross-account model-availability coupling beyond the single consumer `model`
  input, and retains inter-agent coordination and timeout failure modes.
- **Inlining all checklists or relying solely on `review-prompt-path`** would
  remove checklist staging, but inlining loads inapplicable domain rules into
  every review as distractors, and removing `checklists-path` /
  `disabled-checklists` would force **consumer repositories** to mix
  domain-scoped checks into repository-wide prose without per-domain
  disablement.
- **Hard-blocking all `task` subagent calls** would mechanically prevent any
  subagent usage, but removes a useful read-only escape hatch when a complex
  or large pull request benefits from isolating deep codebase tracing to keep
  the **reviewer**'s context focused and responsive.
- **Narrowing `tools.github.toolsets` or overriding Skill triggers in the
  review prompt** was rejected: in a single shared session, full GitHub MCP
  tool schemas add negligible overhead while pruning risks `report_incomplete`
  failures on unexpected consumer repository needs, and Skill trigger ownership
  belongs to the Skills themselves rather than contradictory workflow-prompt
  suppression.

## Consequences

- Checklist files use plain `*.md` with lowercase kebab-case identifiers and
  fail-closed frontmatter allowing only required `description` (applicability
  and exclusion boundary) and optional matching `name`. Staging writes resolved
  checklists and a compact index outside `.github/agents/` so Copilot CLI never
  registers them as custom subagents.
- `prepare-review.ts` pre-generates a compact, read-only diff summary
  (`base..head` revisions and `git diff --stat --summary`) strictly without PR
  prose, preserving the bias-resistant separation of code evidence from PR
  discussion while supporting focused, on-demand diff reading.
- The **reviewer** remains free to invoke built-in read-only helper subagents
  (such as `explore`) when its own judgment indicates doing so makes the review
  faster, keeps context focused, and maintains or improves review quality, but
  does not fan out per checklist dimension. Because nested subagents still
  inherit `safeoutputs` MCP tools, the workflow retains a slimmed-down
  `preToolUse` hook denying `safeoutputs` calls from any subagent alongside
  workspace `.github/agents` and `.claude/agents` cleanup, preserving the
  prompt-and-hook synchronization invariant and
  [ADR 0007](0007-retain-the-existing-agent-isolation-model.md) boundary while
  removing `max-turn-cache-misses` inflation.
- Purely non-behavioral trivial changes may still complete on a fast path
  without loading checklists, and a non-trivial zero-match case falls back
  explicitly to general review across core dimensions. Review footers replace
  the collapsible specialist `Reported`/`Adopted` table with a compact list of
  applied checklists in the quiet `<sub>` summary line.
- Keeping `tools.github.toolsets: [all, dependabot]` and Skill-owned triggers
  preserves consumer compatibility and Skill autonomy; eliminating multi-agent
  session duplication removes the primary multiplier on Skill and diff volume
  without weakening evidence gathering.
