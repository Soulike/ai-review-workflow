# Use stateful incremental reviews with comment memory

> **Incremental eligibility updated by
> [ADR 0015](0015-precompute-incremental-review-baselines-in-ci.md):**
> CI now precomputes a conflict-free baseline rather than resetting on a
> changed base SHA or requiring direct head ancestry. Comment-memory storage
> and both bot-origin and published-review provenance checks remain active.

> **Partially updated by
> [ADR 0014](0014-deliver-reviews-via-private-github-app-with-centralized-gh-aw-execution.md):**
> App-dispatched runs reuse cross-repo `comment-memory` (`ai-review-state`)
> while authenticating the App's `<app-slug>[bot]` comment origin instead of
> `github-actions[bot]` and adding explicit `/review full` manual full-review
> triggers alongside `/review` and native Check Run `Re-run`.

> **Partially updated by
> [ADR 0013](0013-adopt-knowledge-base-pull-request-review-skill.md):** Full
> review code diffs now compare three-dot `merge-base(base, head)..head` rather
> than two-dot `base..head`, and incremental verification methodology is
> delegated to `knowledge-base`'s `workflow-review-pull-request` Skill. Event
> `base` SHA changes still trigger a full-review reset, and the
> `ai-review-state` CI storage adapter and thin pre-agent bot-origin
> verification below remain active.

This partially supersedes the cross-run independence rule in
[ADR 0008](0008-use-stateless-structured-review-results.md) while retaining
structured verdict artifacts and run-local failed-job recovery.

Even with a single **reviewer** loading progressive **review checklists** on
demand ([ADR 0011](0011-use-single-reviewer-with-progressive-review-checklists.md)),
re-auditing the entire `base..head` diff from scratch on every follow-up commit
wastes tokens and latency, re-reads unchanged areas and inapplicable checklists,
forgets previously rejected false positives and verified invariants, and risks
re-litigating settled threads. Follow-up runs therefore transition to
per-pull-request **incremental reviews** backed by `gh-aw`
`tools.comment-memory` in a single overwritten snapshot slot (`ai-review-state`,
`/tmp/gh-aw/comment-memory/ai-review-state.md`). Cross-PR repository memory
remains out of scope; repository-wide review criteria stay explicitly owned by
`review-prompt-path` and `checklists-path` on `base`.

A run performs a full `base..head` review if and only if no prior completed
review record exists (including when no published `github-actions[bot]`
`COMMENTED` AI review matches `reviewed_head_sha` with a numeric ID newer than
`prior_review_id`), the event `base` SHA changed, or branch history was
rewritten (`reviewed_head_sha` is not an ancestor of `head` or is unavailable in
Git). All other runs—including same-head reruns (`reviewed_head_sha == head`)
triggered after PR discussion or check updates—run as **incremental reviews**,
evaluating code deltas (`reviewed_head_sha..head`), PR-level changes since the
prior review, and open blocking findings with targeted **review checklist**
selection (or an incremental fast path when localized fixes or PR-discussion
updates can be verified directly). Unresolved prior `high` and `medium` findings
remain cumulatively blocking until verified fixed or legitimately reclassified
in the current `head`.

Because `gh-aw` v1.2.2's comment-memory loader extracts matching blocks across
all PR issue comments without checking comment author or provenance, pre-agent
review preparation verifies via the GitHub API (`@octokit/rest`) that no
non-`github-actions[bot]` comment (or bot comment missing the `gh-aw` provenance
marker) contains a `gh-aw-comment-memory` marker and that any materialized
`ai-review-state.md` regular file matches a trusted `github-actions[bot]`
`gh-aw` comment, failing closed before checklist staging or workspace agent
cleanup if verification fails. All remaining extraction, size-limit (16 KiB per
file), threat-detection scanning, and comment-sync mechanics stay delegated to
`gh-aw`; unrelated `*.md` files besides `ai-review-state.md` are removed locally
after verification succeeds so single-slot (`max: 1`) sync never collides with
other `gh-aw` workflows sharing the pull request.

## Considered options

- **Retain stateless full reviews on every run (ADR 0008):** Avoids cross-run
  state and PR comment persistence, but repeats full `base..head` audits on
  small follow-up pushes and forgets non-public rejected false positives and
  verified invariants.
- **Use `gh-aw` `cache-memory`:** Rejected because `gh-aw` v1.2.2 and GitHub
  Actions treat `pull_request_target` as read-only for cache persistence
  (`update_cache_memory` is skipped on `pull_request_target`), requires
  `actions: write`, is subject to 7-day eviction, and is not scanned by
  `threat-detection`.
- **Use `gh-aw` `repo-memory`:** Rejected because pushing to an orphan branch
  requires consumer callers to add `contents: write` (breaking `@main` caller
  compatibility under [ADR 0002](0002-consume-main-without-a-release-process.md)),
  creates a persistent memory branch in every **consumer repository**, and is
  not scanned by `threat-detection`.
- **Pure GitHub-native state without `gh-aw` memory:** Avoids adding a managed
  `Comment Memory` PR comment, but GitHub review history does not record the
  reviewed `base` SHA, non-public rejected false positives (intentionally
  excluded from review prose), or verified invariants in clean areas.
- **Prompt-only trust checks for `comment-memory`:** Rejected because untrusted
  non-bot memory blocks would already be materialized into the workspace before
  the agent runs; a thin deterministic fail-closed check in pre-agent
  preparation stops spoofed memory before inference without duplicating
  `gh-aw`'s internal block-parsing grammar.

## Consequences

- Consumer caller permissions remain unchanged on `@main`: `tools.comment-memory`
  reuses the existing `issues: write` and `pull-requests: write` grants already
  required by [ADR 0009](0009-retain-detection-issue-reporting.md).
- Each reviewed pull request carries one collapsed `Comment Memory` bot comment.
  **Review memory** stores watermarks, minimal open-blocker pointers, non-public
  decisions (such as rejected false positives), verified scope/invariants, and a
  bounded open-ended notes section rather than duplicating published review
  comment prose, staying well below `gh-aw`'s 16 KiB limit (12 KiB soft ceiling).
- `threat-detection` scans `/tmp/gh-aw/comment-memory/*.md` automatically, and
  failed, cancelled, or `report_incomplete` runs never overwrite **review
  memory** because `safe_outputs` already gates on
  `needs.record_review_verdict.result == 'success'`. Because `gh-aw` v1.2.2
  executes file-backed `comment_memory` writes inside `safe_outputs` before
  finalizing the buffered PR review (`submit_pull_request_review`), **review
  memory** also records `prior_review_id` in `Baseline` and the next run
  verifies that a published `github-actions[bot]` AI review exists at
  `reviewed_head_sha` with a newer ID—falling back to a full review if a
  partial `safe_outputs` failure persisted memory without publishing the review.
- Preserving the boundary in
  [ADR 0007](0007-retain-the-existing-agent-isolation-model.md) and
  [ADR 0011](0011-use-single-reviewer-with-progressive-review-checklists.md),
  only the **reviewer** reads or writes `/tmp/gh-aw/comment-memory/`; optional
  read-only helper subagents are barred from accessing it via the shared review
  prompt without extending the `preToolUse` hook to filesystem tools.
- No separate manual force-full-review trigger or command is added; opening a
  new PR remains the supported way to obtain a clean full review outside the
  automatic full-review conditions.
