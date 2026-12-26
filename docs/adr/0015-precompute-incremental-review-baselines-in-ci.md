# Precompute incremental review baselines in CI

Supersedes the event `base_sha` and reviewed-head ancestry resets in
[ADR 0012](0012-use-stateful-incremental-reviews-with-comment-memory.md) and
[ADR 0013](0013-adopt-knowledge-base-pull-request-review-skill.md). A target
tip can advance without changing the PR's contribution. A merge, rebase, or
amend can also change the history without invalidating prior review work.
Comparing the old and new heads directly would include unrelated upstream
changes even when the old head is still an ancestor.

Record the prior three-dot merge base (`M1`, stored as `merge_base_sha`) with
the prior reviewed head (`H1`). Before removing Git credentials, preparation
may fetch an unavailable `H1` from `origin`. If `M1` is an ancestor of or
equal to the current three-dot merge base (`M2`), use `git merge-tree` with
explicit base `M1` to transplant `H1` onto `M2`. The result is a local tree
`T`; `T..head` isolates the new edits from the upstream changes. Legacy
snapshots without `M1`, unavailable objects, incompatible merge bases, and
conflicts fall back to a full three-dot review instead of failing preparation.
A completed review records the current merge base for the next round.

A clean transplant validates the comparison, not the prior review or its
assumptions. The **reviewer** still verifies the published bot review and
evaluates cross-round obligations. Preparation reports the paths changed
both upstream (`M1..M2`) and in the current PR contribution (`M2..head`) so
the reviewer can prioritize relevant upstream interactions. An empty overlap
list does not rule out upstream changes to contracts or dependencies used by the
PR. Inspect their effect on the PR without treating unrelated upstream changes
as new PR edits. `T` stays local; public reviews name real commits.

Governance, the **repository review prompt**, and **review checklists** are
still read from the exact event `base`. Changes there no longer force a full
re-audit of untouched code. Use `/review full` in App-dispatched runs
([ADR 0014](0014-deliver-reviews-via-private-github-app-with-centralized-gh-aw-execution.md))
when changed policy or other circumstances warrant one.
