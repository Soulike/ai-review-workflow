# Adopt knowledge-base pull-request review Skill as the core review methodology

> **Incremental Git input updated by
> [ADR 0015](0015-precompute-incremental-review-baselines-in-ci.md):**
> CI supplies the incremental comparison and Git eligibility; the Skill
> continues to own review methodology and public output.

> **Updated output-contract boundary:** The minimal CI `<sub>` footer override
> described below (`<sub>` wrapper with the reviewed commit link and model) was
> retired so `workflow-review-pull-request` owns the entire review metadata
> footer layout (with additive `consumer:<id>` **review checklists** passed
> through via the staged checklist index) while `gh-aw`'s generated footer
> provides CI execution and model provenance. All other boundaries below
> remain active.

This partially supersedes
[ADR 0011](0011-use-single-reviewer-with-progressive-review-checklists.md) and
partially updates
[ADR 0012](0012-use-stateful-incremental-reviews-with-comment-memory.md)
(changing full-review code diffs from two-dot `base..head` to three-dot
`merge-base(base, head)..head` and delegating incremental verification
methodology) while retaining the single **reviewer** model, progressive
on-demand **review checklists**, optional read-only helper subagents, the
`preToolUse` guardrail boundary, and ADR 0012's `ai-review-state` storage and
`base`-change reset rules.

Delegate the core review methodology—bias-resistant two-pass inspection,
separate evaluation of **change rationale** and implementation correctness,
internal progressive checklist selection, verification and counterexample
disconfirmation, four-tier severity with a cumulative blocking bar,
storage-agnostic **incremental review** protocol, and shared output voice and
structure—to the `workflow-review-pull-request` Skill packaged in
`Soulike/knowledge-base` and installed live at runtime under
[ADR 0003](0003-follow-latest-review-skills.md). Treat that Skill's internal
checklists and review loop as an encapsulated black box while `ai-review-workflow`
retains strict ownership of its CI-specific input and output boundaries:

- **Input boundary (CI-owned):** `pull_request_target` event and actor
  validation, trusted `base` checkout and read-only `head` Git object fetch,
  pre-agent **review memory** bot-origin verification and slot cleanup
  ([ADR 0012](0012-use-stateful-incremental-reviews-with-comment-memory.md)),
  read-only GitHub MCP access (bypassing `gh` CLI and Bash GitHub API calls),
  a pre-generated three-dot PR contribution diff summary
  (`merge-base(base, head)..head`, failing closed if no common ancestor is
  reachable) paired with `base`-only governance rules (`AGENTS.md`,
  `review-prompt-path`, and `checklists-path`), and additive-only consumer
  review criteria and checklists.
- **Core review execution (delegated):** The shared review prompt explicitly
  invokes `workflow-review-pull-request` as the authoritative core review
  methodology and fails closed (`report_incomplete`, leaving `ai-review-state.md`
  untouched and publishing nothing) if that Skill is unavailable. All other
  installed Skills (including `workflow-review-code-diff`, peer review Skills,
  and domain Skills) remain additive review criteria only—never competing
  workflows or mutating/interactive procedures.
- **Output and state boundary (CI-owned):** Treat CI invocation as
  pre-authorized non-binding `COMMENT` publication routed exclusively through
  `safeoutputs` MCP (`create_pull_request_review_comment`,
  `submit_pull_request_review`, and `record_review_verdict`), followed by
  threat detection and fail-closed verdict validation
  ([ADR 0008](0008-use-stateless-structured-review-results.md)). Explicitly
  exempt `workflow-review-pull-request`'s pre-publish remote freshness re-check
  in the shared prompt (stating the rationale directly) to preserve
  [ADR 0008](0008-use-stateless-structured-review-results.md)'s event-pinned
  contract alongside pre-agent `FETCH_HEAD` verification, `commit-id` pinning,
  and caller `concurrency` cancellation. Keep `ai-review-state.md` schema,
  compaction, `prior_review_id` partial-publish recovery, and deferred `pending`
  reference backfilling in the CI prompt adapter while keeping pre-agent
  `comment-memory` verification thin
  ([ADR 0012](0012-use-stateful-incremental-reviews-with-comment-memory.md)).
  Delegate review prose, headings, and layout to `knowledge-base`'s output
  contract, adding only minimal CI footer formatting (`<sub>` wrapper with the
  reviewed commit link and model).

Retire repository-local `checklists/*.md` and remove the `disabled-checklists`
`workflow_call` input cleanly under
[ADR 0002](0002-consume-main-without-a-release-process.md) (no active consumer
uses `disabled-checklists`, and overriding or disabling encapsulated built-in
checklist identifiers is a non-goal). Retain `checklists-path` strictly as
additive-only custom **review checklists** validated fail-closed from `base`,
staged on demand with `consumer:<id>` identifiers so they never override or
collide with encapsulated built-in checklists, and indexed directly inside
`/tmp/gh-aw/repository-review-prompt.md` when configured rather than emitting a
separate index file. Decouple `preToolUse` hook configuration and workspace
`.github/agents` / `.claude/agents` cleanup from optional checklist staging so
guardrails always run even when `checklists-path` is omitted.

## Considered options

- **Retaining duplicated repository-local checklists and methodology prose:**
  Avoids runtime delegation to a Workflow Skill, but duplicates nine checklists,
  two-pass rules, incremental verification rules, and output templates across
  `ai-review-workflow` and `Soulike/knowledge-base`, causing ongoing drift.
- **Keeping `disabled-checklists` as a temporary deprecation layer:** Adds
  compatibility surface for zero active consumers despite
  [ADR 0002](0002-consume-main-without-a-release-process.md) and weakens the
  black-box boundary around internal built-in checklist identifiers.
- **Removing `checklists-path` alongside `disabled-checklists`:** Would allow
  dropping frontmatter parsing from runtime preparation, but would force
  **consumer repositories** with domain-scoped review checklists to inline
  all domain checks into repository-wide `review-prompt-path` prose.
- **Keeping `workflow-review-pull-request`'s pre-publish remote freshness
  re-check enabled in CI:** Adds an extra GitHub API call before publication
  and introduces `report_incomplete` aborts on race conditions, PR closures, or
  event-pinned reruns that contradict
  [ADR 0008](0008-use-stateless-structured-review-results.md) when pre-agent
  `FETCH_HEAD` verification, `commit-id` pinning, and caller `concurrency`
  already govern superseded pushes.
- **Preserving two-dot `base..head` diff summaries:** Leaves a latent bug
  whenever the target branch advances after a PR forks—reversing post-fork
  target commits as phantom deletions and conflicting with GitHub's three-dot
  PR diff, inline-comment hunks, and `workflow-review-pull-request`'s GitHub
  reference.
- **Writing a separate `/tmp/gh-aw/consumer-checklists-index.md` or mutating
  `gh-aw`'s compiled prompt file:** A separate index file forces an extra read
  even when `checklists-path` is unused, while mutating `/tmp/gh-aw/aw-prompts/prompt.txt`
  during `pre-agent-steps` couples to `gh-aw`'s `activation`-job prompt artifact
  layout shared with `detection`. Embedding the optional index inside
  `/tmp/gh-aw/repository-review-prompt.md` avoids both while keeping checklist
  bodies progressively loaded on demand.

## Consequences

- `Soulike/knowledge-base` becomes the single authoritative owner of core
  review methodology, built-in checklists, incremental verification semantics,
  and base output formatting; under
  [ADR 0003](0003-follow-latest-review-skills.md), upstream Skill improvements
  take effect live without workflow recompilation, while workflow execution,
  safety ([ADR 0006](0006-test-candidate-code-in-separate-ci.md),
  [ADR 0007](0007-retain-the-existing-agent-isolation-model.md)),
  `safeoutputs` publication, structured verdict gating
  ([ADR 0008](0008-use-stateless-structured-review-results.md)), and
  `comment-memory` trust and storage
  ([ADR 0012](0012-use-stateful-incremental-reviews-with-comment-memory.md))
  stay strictly owned by `ai-review-workflow`.
- Public `workflow_call` inputs drop `disabled-checklists`, and
  `checklists-path` becomes additive-only with `consumer:<id>` identifiers that
  remain visible alongside applied built-in checklist IDs in the compact review
  metadata footer.
- `prepare-review.ts` computes `merge-base(base, head)` locally (failing closed
  if unreachable) and generates `/tmp/gh-aw/diff-summary.txt` from
  `merge-base..head` while keeping trusted governance files (`AGENTS.md`,
  `review-prompt-path`, `checklists-path`) read strictly from `base`;
  **incremental review** full-review fallback still triggers whenever the event
  `base` SHA changes.
- Hook configuration (`ai-review-guardrails.json`) and workspace agent folder
  cleanup run unconditionally regardless of whether `checklists-path` is
  configured, preserving the prompt-and-hook synchronization invariant.
