# Use stateful incremental reviews with comment memory

This partially supersedes the cross-run independence rule in
[ADR 0008](0008-use-stateless-structured-review-results.md) while retaining
structured verdict artifacts and run-local failed-job recovery.

With multi-specialist review ([ADR 0010](0010-use-main-and-specialist-reviewers.md)),
re-auditing the full pull request on every follow-up commit wastes tokens and
latency and risks re-litigating settled threads or previously rejected false
positives. Follow-up runs therefore transition to per-pull-request **incremental
reviews** backed by `gh-aw` `tools.comment-memory` in a single overwritten
snapshot slot (`ai-review-state`, `/tmp/gh-aw/comment-memory/ai-review-state.md`).
Cross-PR repository memory remains out of scope; repository-wide review criteria
stay explicitly owned by `review-prompt-path` and `reviewers-path` on `base`.

A run performs a full `base..head` review if and only if no prior completed
review record exists, the event `base` SHA changed, or branch history was
rewritten (`prev_head` is not an ancestor of `head` or is unavailable in Git).
All other runs—including same-head reruns (`prev_head == head`) triggered after
PR discussion or check updates—run as **incremental reviews**, evaluating code
deltas (`prev_head..head`), PR-level changes since the prior review, and open
blocking findings with targeted **specialist reviewer** dispatch. Unresolved
prior `high` and `medium` findings remain cumulatively blocking until verified
fixed or legitimately reclassified in the current `head`.

Because `gh-aw` v1.2.2's comment-memory loader extracts matching blocks across
all PR issue comments without checking comment author or provenance, pre-agent
review preparation verifies via the GitHub API that every PR comment carrying a
`gh-aw-comment-memory` block is authored by `github-actions[bot]` with a `gh-aw`
provenance marker, failing closed before agent startup if any non-bot comment
contains one or if verification fails. All remaining extraction, size-limit
(16 KiB per file), threat-detection scanning, and comment-sync mechanics stay
delegated to `gh-aw`.

## Considered options

- **Retain stateless full reviews on every run (ADR 0008):** Avoids cross-run
  state and PR comment persistence, but repeats full multi-specialist work on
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
  non-bot memory blocks would already be materialized into the prompt before the
  agent runs; a thin deterministic fail-closed check in pre-agent preparation
  stops spoofed memory before inference with minimal code.

## Consequences

- Consumer caller permissions remain unchanged on `@main`: `tools.comment-memory`
  reuses the existing `issues: write` grant already required by
  [ADR 0009](0009-retain-detection-issue-reporting.md).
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
  [ADR 0010](0010-use-main-and-specialist-reviewers.md), only the **main
  reviewer** reads or writes `/tmp/gh-aw/comment-memory/`; **specialist
  reviewers** are barred from accessing it via `SPECIALIST_RUNTIME_PREAMBLE`
  without extending the `preToolUse` hook to filesystem tools.
- No separate manual force-full-review trigger or command is added; opening a
  new PR remains the supported way to obtain a clean full review outside the
  three automatic full-review conditions.
