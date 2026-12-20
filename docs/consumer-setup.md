# Consumer setup

Connect a **consumer repository** to `Soulike/ai-review-workflow` for
pull-request `COMMENT` reviews and a required **review gate**. The workflow
runs Copilot CLI on GitHub-hosted Linux runners on GitHub.com (no local `pnpm`
or `gh-aw` installation; GitHub Enterprise Server and alternative provider
credentials are outside this interface). Consumers follow `@main` directly.

For canonical terms, see [the domain language](../GLOSSARY.md).

## Source map

Read the authoritative source files directly when you need exact defaults,
error behavior, or schemas:

- Public inputs, defaults, and caller permission contract:
  [`.github/workflows/ai-review.yml`](../.github/workflows/ai-review.yml)
- Input validation (`reasoning-effort`, `review-prompt-path`) and containment:
  [`scripts/lib/review-settings.ts`](../scripts/lib/review-settings.ts)
- Additive consumer `checklists-path` validation and staging:
  [`scripts/lib/checklists.ts`](../scripts/lib/checklists.ts)
- Unconditional hook configuration and workspace agent cleanup:
  [`scripts/lib/agent-guardrails.ts`](../scripts/lib/agent-guardrails.ts)
- Pre-agent comment-memory origin verification and slot cleanup:
  [`scripts/lib/comment-memory.ts`](../scripts/lib/comment-memory.ts)
- Search secret routing and gate checks:
  [`scripts/lib/search-mcp.ts`](../scripts/lib/search-mcp.ts),
  [`scripts/engine-gate.ts`](../scripts/engine-gate.ts),
  [`scripts/review-gate.ts`](../scripts/review-gate.ts)

## Prerequisites

- **Copilot CLI entitlement:** The caller passes `GITHUB_TOKEN` with
  `copilot-requests: write`, which requires repository/organization Copilot CLI
  Actions access per [GitHub's prerequisites](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli-in-actions)
  (a personal subscription alone is insufficient).
- **Actor permission gate:** Reviews run only when the triggering actor has
  `admin`, `maintain`, or `write` access to the consumer repository.
- **Public-repo `pull_request_target` event policy:** GitHub's [default event policy](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target#default-policy-for-pull_request_target)
  blocks `pull_request_target` in public repositories lacking an **Active**
  Actions event policy (under **Settings → Actions → Policies**, or org/enterprise
  policy) allowing `pull_request_target` for the caller workflow path; GitHub's
  announced enforcement date is **December 2, 2026** (private/internal repos are
  exempt). Configuring the shared workflow repo does not cover callers.
- **Search secret (`DEEPSEEK_API_KEY` or `TAVILY_API_KEY`):** Map explicitly in
  `secrets:` (never `secrets: inherit`, PATs, `COPILOT_GITHUB_TOKEN`, or
  `GH_AW_*` overrides). Non-empty `DEEPSEEK_API_KEY` selects
  `@soulike/deepseek-web-mcp` (`@latest`) and ignores `TAVILY_API_KEY`;
  otherwise `TAVILY_API_KEY` is used; missing both fails setup.

## Call the workflow

Invoke `Soulike/ai-review-workflow/.github/workflows/ai-review.yml@main` from a
job's `uses:` under `.github/workflows/` (such as `review-pr.yml`; avoid
`review-deepseek-web-mcp.lock.yml` and `review-tavily-mcp.lock.yml`, which
collide with compiled engine lockfile checks) once per workflow run (repeated or
matrix calls collide on artifact names):

- Trigger only on `pull_request_target` (other events fail setup).
- Grant every permission in the example below (mirroring
  [`.github/workflows/ai-review.yml`](../.github/workflows/ai-review.yml));
  reusable workflows cannot elevate caller permissions. Stateful **incremental
  reviews** require no new caller permissions (`contents: read` and
  `actions: read` stay unchanged, and no memory branch is created): the
  existing `issues: write` and `pull-requests: write` grants cover PR review
  publication, the collapsed `Comment Memory` bot comment, and best-effort
  `[aw] Detection Runs` reporting when threat detection warns or fails (never
  masking a failed **review gate**).
- Include `opened`, `reopened`, `ready_for_review`, `synchronize`, and
  `converted_to_draft` with per-PR `concurrency` (`cancel-in-progress: true`) so
  draft conversions and new heads cancel superseded runs.

```yaml
name: Review pull request

on:
  pull_request_target:
    types: [opened, reopened, ready_for_review, synchronize, converted_to_draft]

permissions: {}

jobs:
  review:
    name: Review
    concurrency:
      group: ${{ github.workflow }}-ai-review-pr-${{ github.event.pull_request.number }}
      cancel-in-progress: true
    permissions:
      actions: read
      checks: read
      contents: read
      discussions: read
      issues: write
      pull-requests: write
      security-events: read
      statuses: read
      vulnerability-alerts: read
      copilot-requests: write
    uses: Soulike/ai-review-workflow/.github/workflows/ai-review.yml@main
    with:
      reasoning-effort: high
    secrets:
      DEEPSEEK_API_KEY: ${{ secrets.DEEPSEEK_API_KEY }}
```

## Configure inputs, criteria, and checklists

Pass optional `with` inputs defined in [`.github/workflows/ai-review.yml`](../.github/workflows/ai-review.yml)
(such as `model`, `review-prompt-path`, `checklists-path`, and
`network_allowed`, using literals or `vars.*`):

- **`base`-only governance with three-dot PR diffs:** Consumer instructions,
  `review-prompt-path`, and `checklists-path` are always read from the PR
  event's `base` commit, never the proposed `head` or an older `merge-base`, so
  landed rules on your default branch govern stale pull requests immediately.
  Both paths must be relative and resolve inside the repo after symlinks. Full
  review code diffs compare `merge-base(base, head)..head` (matching GitHub's
  PR Files Changed view) so post-fork commits on the target branch are not
  reported as phantom deletions.
- **`review-prompt-path`:** `.md`/`.markdown` repository-wide baseline criteria
  only. Do not prescribe output formatting or ask the **reviewer** to run
  candidate tests, edit code, or merge; it cannot override execution, safety, or
  gate rules.
- **Output, incremental memory, and verdict contract:** Core review methodology
  and built-in **review checklists** come from the live `knowledge-base`
  `workflow-review-pull-request` Skill. Completed reviews publish inline
  comments and one consolidated `COMMENT` review following
  `workflow-review-pull-request`'s output contract (recording applied built-in
  and `consumer:<id>` **review checklists** in its metadata footer, alongside
  `gh-aw`'s generated CI execution and model provenance footer), and maintain
  one collapsed `Comment Memory` (`ai-review-state`) bot comment on the PR.
  Review prose does not replace human approval; the **review gate** reads a
  separate structured **review verdict** (`approved`, or `needs-change` when any
  open blocking finding exists under `workflow-review-pull-request`—new or
  carried over from earlier rounds until verified resolved, reclassified, or
  withdrawn on current `head`).
  - **Automatic Full vs. Incremental reviews:** A run falls back to a **Full**
    `merge-base..head` review whenever no valid prior `ai-review-state`
    baseline exists, the event `base` SHA changed, branch history was
    rewritten (`reviewed_head_sha` is not an ancestor of `head` or is
    unavailable in Git), or `workflow-review-pull-request` requires a
    full-review reset. Otherwise, follow-up pushes and same-head reruns run as
    **incremental reviews** under `workflow-review-pull-request`, evaluating new
    deltas, PR-level updates since the prior review, open blockers, and any
    active cross-round obligations with active-scope **review checklist**
    selection (or an incremental fast path when eligible). Failed, cancelled,
    or incomplete runs never overwrite **review memory**, and if a partial
    publication failure persists memory before PR review submission fails, the
    next run detects the missing published review and recovers via a full
    review.
- **`checklists-path` (additive custom checklists):** Built-in **review
  checklists** are encapsulated inside `knowledge-base`'s
  `workflow-review-pull-request` Skill and cannot be overridden or disabled by
  identifier. Configure `checklists-path` only when you want additive
  repository-specific **review checklists** loaded on demand alongside those
  built-ins. Every `*.md` file under `checklists-path` is validated fail-closed
  with a lowercase kebab-case stem staged under a distinct `consumer:<id>`
  identifier (even if the filename matches an internal built-in checklist name;
  `.github/agents` and `.claude/agents` are not loaded). Each checklist allows
  only required `description` (applicability and exclusion boundary used for
  on-demand semantic selection) and optional matching `name`; unknown keys fail
  setup.

  ```markdown
  ---
  name: billing-invariants
  description: >-
    Reviews ledger, invoicing, and currency rounding logic whenever billing
    calculations change. Excludes UI layout and general HTTP routing.
  ---

  # Billing invariants checklist

  Check integer minor-unit arithmetic, idempotent charge keys, and refund bounds.
  ```

- **`network_allowed`:** Comma-separated domains (including subdomains) or gh-aw
  ecosystems added to the defaults (`github` + active search backend host); see
  [gh-aw's network reference](https://github.github.com/gh-aw/reference/network/#caller-extensible-allowlist-networkallowed-input).

## Verify and require the gate

An introducing PR cannot verify a new `pull_request_target` workflow. After the
caller and any configured prompt/checklist files reach the default branch:

1. Trigger a supported event on a fresh ready PR and confirm the Actions run
   succeeds end-to-end (plus **Settings → Actions → Policy insights** for
   public repos).
2. Confirm `github-actions[bot]` published a `COMMENT` review for the reviewed
   head and created or updated the collapsed `Comment Memory` bot comment
   (`needs-change` from open blocking findings fails the gate; `approved`
   passes it).
3. Require `<Caller Job Name> / AI review gate` (`Review / AI review gate` in
   the example) in branch protection/rulesets while keeping human merge approval
   and candidate CI.

## Drafts, changes, and recovery

Draft PRs skip inference and fail the gate. Each run evaluates its event's fixed
`base` and `head` revisions: push new commits (triggering a fresh PR event) to
review a new head, or rerun the latest run to re-evaluate the same head after
PR discussion or check updates. There is no manual force-full-review trigger;
opening a new PR gives a fresh full review outside the automatic full-review
conditions.

- **`needs-change` verdict:** Fix open blocking findings and push (triggering
  an **incremental review**), or—when counter-evidence in PR comments, an
  updated PR description, or a newly passing external check resolves the
  concern on the same commit—use **Re-run all jobs** for a same-head
  **incremental review** without pushing an empty commit. Re-running only
  `AI review gate` cannot clear `needs-change`.
- **Comment-memory origin guard failure:** Pre-agent preparation verifies PR
  issue comments via the GitHub API and fails closed before agent startup if
  any non-`github-actions[bot]` comment (or bot comment missing a `gh-aw`
  provenance marker) contains a `gh-aw-comment-memory` block, or if
  materialized `ai-review-state.md` does not match a trusted bot comment.
  Inspect the comment ID and URL reported in the `Prepare trusted review
evidence` step log, remove the untrusted comment, and rerun.
- **Model unavailable or substituted:** Choose a model available to Copilot CLI
  in Actions (or `auto`) on the default branch and trigger a fresh PR event.
- **Failed stages or incomplete review:** Inspect logs, fix the cause, and use
  **Re-run failed jobs**. Re-running only `AI review gate` rechecks the
  existing outcome without re-running upstream stages or republishing.
- **Expired or conflicting artifacts:** Verdict artifacts expire after **30
  days**; use **Re-run all jobs**.
- **Broken upstream `@main`:** Report the run URL and workflow SHA; follow admin
  recovery rather than manufacturing a passing check.
