# Set up AI reviews

Connect your repository to the reusable workflow to receive pull-request
comments and a review gate. The workflow runs Copilot CLI on GitHub-hosted Linux
runners on GitHub.com. Consumers do not install pnpm, implementation scripts,
or a gh-aw compiler. GitHub Enterprise Server and alternative provider
credentials are outside this interface.

## Prerequisites

- You need permission to configure Actions, secrets, and branch rules. Your
  repository and organization policies must allow the actions and reusable
  workflows used by `Soulike/ai-review-workflow`, including the token permissions
  listed under [calling the workflow](#call-the-reusable-workflow).
- For a public consumer repository, ensure an active Actions event policy allows
  `pull_request_target` for your caller workflow. See
  [allowing the event](#allow-the-pull_request_target-event).
- Establish Copilot CLI access through the built-in `GITHUB_TOKEN` and
  `copilot-requests: write`. This permission alone does not grant entitlement or
  billing access. Follow [GitHub's prerequisites](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli-in-actions),
  including the policy for organization-billed CLI use. A personal subscription
  alone does not establish access for this workflow's token.
- Store a web-search API key in an Actions secret available to your
  repository:
  - **`DEEPSEEK_API_KEY` (recommended):** Uses `@soulike/deepseek-web-mcp`
    (`@latest`) via DeepSeek's Web Search and Fetch APIs. This secret powers only
    the web search/fetch MCP tools; review inference still uses GitHub Copilot
    (`model` and `GITHUB_TOKEN`).
  - **`TAVILY_API_KEY` (fallback):** Uses Tavily's MCP server to search for
    current external sources and retrieve their content.

  If `DEEPSEEK_API_KEY` is non-empty, the workflow installs and uses
  `@soulike/deepseek-web-mcp` and ignores `TAVILY_API_KEY`. If only
  `TAVILY_API_KEY` is set, it uses Tavily instead. If neither secret is
  provided, the workflow fails before inference. The secret name in your
  repository is your choice; pass it to the workflow as `DEEPSEEK_API_KEY` or
  `TAVILY_API_KEY`.

The public interface accepts only `DEEPSEEK_API_KEY` and `TAVILY_API_KEY`.
GitHub supplies the built-in token; do not pass a PAT, `COPILOT_GITHUB_TOKEN`,
or `GH_AW_*` token override. Use explicit secret mapping, not
`secrets: inherit`.

Your repository's PR-admission settings remain yours. The workflow repository's
collaborator-only policy is not a consumer prerequisite; gh-aw's own actor
authorization still applies.

### Allow the `pull_request_target` event

GitHub's [default event policy](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target#default-policy-for-pull_request_target)
blocks `pull_request_target` in public repositories without an applicable Actions
event policy. GitHub's announced enforcement date is **November 2, 2026**.
Before enforcement, an evaluate-mode warning lets the run continue but identifies
a caller that needs a policy. Private and internal repositories are exempt from
this default restriction.

Each public consumer repository must be covered by an active event policy
allowing `pull_request_target` for its caller workflow. An existing organization
or enterprise policy can cover multiple consumers; configuring the shared
workflow repository does not cover repositories that call it. All applicable
policies still apply, so an administrator must update any policy that blocks the
event.

To configure a repository policy:

1. Open **Settings → Actions → Policies** and create or update a policy.
2. Target your caller workflow's path, such as
   `.github/workflows/review-pr.yml`. Use the filename you choose under
   [calling the workflow](#call-the-reusable-workflow).
3. Set enforcement to **Active** and add an event rule allowing
   `pull_request_target`. If the policy also covers other workflows or events,
   retain the events those workflows need.
4. Save the policy, then verify a fresh PR run using the
   [verification checklist](#verify-and-require-the-gate).

See [GitHub's policy configuration guide](https://docs.github.com/en/actions/how-tos/administer/control-workflow-execution)
for organization and enterprise targeting or additional actor restrictions.
This integration requires `pull_request_target`; switching the caller to
`pull_request` fails setup.

## Call the reusable workflow

Call `Soulike/ai-review-workflow/.github/workflows/ai-review.yml@main` from a
job's `uses`, not from a step. You can add that job to an existing workflow or
create a workflow under `.github/workflows/`. Choose a caller filename such as
`review-pr.yml` or `ai-review.yml`; avoid `review-deepseek-web-mcp.lock.yml` and
`review-tavily-mcp.lock.yml`, which match the shared compiled engine names.
The workflow name and job name are your choices. See
[GitHub's reusable-workflow syntax](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows)
for how the calling job fits into a workflow.

The integration must satisfy these requirements:

- Invoke it only for `pull_request_target` events. Other event types fail setup.
  If your workflow also handles other events, restrict the calling job with an
  `if` condition.
- Grant the complete permission set shown in the example's calling job. The
  [public workflow](../.github/workflows/ai-review.yml) requests these permissions;
  a reusable workflow cannot increase its caller's permissions. Read access
  supports review evidence, `copilot-requests: write` permits inference,
  `pull-requests: write` permits comment reviews, and `issues: write` permits
  framework detection reports. The shared workflow narrows permissions per job;
  the reviewer retains `issues: read` and uses read-only GitHub tools. See
  [GitHub's permissions reference](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#permissions).
- Pass a supported `reasoning-effort` input and map your web-search secret to
  `DEEPSEEK_API_KEY` (or `TAVILY_API_KEY` as a fallback). Other inputs are
  optional; see [review configuration](#configure-the-review).
- Invoke it once per caller workflow run. Repeated or matrix calls can collide
  on framework artifact names.

For the usual PR lifecycle, subscribe to `opened`, `reopened`, `synchronize`,
and `ready_for_review`. Include `converted_to_draft` with per-PR concurrency
cancellation to stop an active review when a PR becomes a draft. These are
caller-owned scheduling choices: changing event or branch filters changes which
PRs receive reviews and gate checks.

### Example

This complete example uses shared review criteria, the default model and network
access, and a literal reasoning effort. Adapt the names and settings to your
repository while preserving the integration requirements above.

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

Here, `secrets.DEEPSEEK_API_KEY` is the repository secret selected for the
example; the key on the left is the workflow secret name. To use Tavily instead,
pass `TAVILY_API_KEY: ${{ secrets.TAVILY_API_KEY }}`. If you pass both secrets,
`DEEPSEEK_API_KEY` takes precedence and `TAVILY_API_KEY` is ignored.

When threat detection reports a warning or failure, gh-aw's `conclusion` job
creates or reuses an open `[aw] Detection Runs` issue in the consumer repository
and appends the outcome and run link. This covers threat findings, detector
execution failures, and invalid detection results. Successful detection does
not post a report. Issue reporting is best effort: a reporting failure produces
a warning, while detection enforcement and the review gate still determine
whether the review completed successfully. See
[gh-aw's detection reporting documentation](https://github.github.com/gh-aw/reference/threat-detection/#issue-reporting-permissions).

The shared workflow allows agent stages from different runs to execute
concurrently. Job-level concurrency in the example cancels superseded review
calls for the same PR without cancelling unrelated jobs in the same workflow.
Choose a group that does not collide with other work in your repository; the
shared workflow does not manage per-PR cancellation for you.

## Configure the review

Pass settings through the calling job's `with` mapping. Repository variables
are optional: a value can be a literal, such as `reasoning-effort: high`, or an
expression, such as `reasoning-effort: ${{ vars.REVIEW_EFFORT }}`. If you choose
variables, create them under Settings → Secrets and variables → Actions →
Variables. Their names are yours; the input names below are fixed. An unset
variable does not supply a valid required reasoning effort.

| Input                | Contract                                                                                                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `reasoning-effort`   | Required (`string`): `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Empty, whitespace-padded, and unsupported values fail before inference; the model must support the effort.                                       |
| `model`              | Optional (`string`); defaults to `auto` (delegates model choice). Support depends on runtime and account; gh-aw may resolve aliases, and main-session substitution fails the review. Specialists inherit the run's model by default. |
| `review-prompt-path` | Optional (`string`); defaults to `""`. Base-commit relative `.md`/`.markdown` path applied to both the **main reviewer** and all **specialist reviewers**. See [criteria](#repository-review-criteria).                              |
| `reviewers-path`     | Optional (`string`); defaults to `""`. Base-commit relative directory of `<id>.agent.md` **specialist reviewer** profiles. Empty uses built-ins only. See [specialists](#specialist-reviewers).                                      |
| `disabled-reviewers` | Optional (`string`); defaults to `""`. Comma-separated built-in specialist IDs to disable. Fails closed on invalid entries or an empty active pool. See [specialists](#specialist-reviewers).                                        |
| `network_allowed`    | Optional (`string`); defaults to `""`. Comma-separated domains or gh-aw ecosystem identifiers added to the default allowlist. See [extra network access](#extra-network-access).                                                     |

### Repository review criteria

To extend shared criteria, commit a Markdown prompt such as
`docs/review-criteria.md` and pass its path as `review-prompt-path`. The path
must name a readable `.md` or `.markdown` file resolving within the repository
(absolute paths, directories, and escaping paths or symlinks fail setup). This
**repository review prompt** remains the repository-wide baseline applied to
both the **main reviewer** and every **specialist reviewer**. Describe
project-specific responsibilities, conventions, and evidence. Do not repeat the
output format or ask reviewers to run candidate tests, modify code, or merge.

Applicable repository instructions, the **repository review prompt**, and any
consumer **specialist reviewers** come from the exact PR event's **base**
commit, not the proposed head. Land a new or updated prompt or specialist
profile on the base branch before relying on it; changes introduced in a PR's
`head` cannot judge that same PR. Shared review Skills and reference material
follow their latest upstream versions.

The **main reviewer** treats the complete pull request as its review subject. It
first forms a provisional, descriptive account from the trusted base, exact
diff, complete affected responsibility, and base contracts, then reconciles that
account with the PR description, linked material, comments, earlier reviews, and
check results. Those materials can supply valid intent, decisions, and evidence,
but neither confidence nor repetition establishes correctness. The **main
reviewer** checks material claims in proportion to their impact and judges the
**change rationale** separately from its implementation. When no authoritative
specification exists, it uses the narrowest goal supported by the repository and
change unless material ambiguity prevents a complete review.

For non-trivial changes, the **main reviewer** semantically dispatches
applicable **specialist reviewers** in parallel with a curated objective brief
(including settled PR discussions), inspects any **out-of-scope leads** reported
by specialists (verifying them directly or dispatching a follow-up specialist),
and independently verifies every candidate finding against the `base..head` diff
and codebase before publication—with deep verification for blocking `high` and
`medium` findings. Finding severity follows plausible impact, reachability, and
affected contracts rather than the confidence, repetition, or tone of PR prose,
specialists, or earlier reviews. Purely non-behavioral trivial changes (such as
typo, comment, or formatting-only edits) finish on a fast path without
dispatching specialists. If a non-trivial change matches zero enabled
specialists, the **main reviewer** falls back explicitly to reviewing the change
itself under shared criteria. If any applicable dispatched specialist fails,
times out, or returns an incomplete analysis without recovery, the **main
reviewer** reports an incomplete review rather than publishing a review or
verdict, failing the **review gate**.

Installed review Skills and reference material remain a supplemental read-only
review library. Both the **main reviewer** and **specialist reviewers** apply
matching installed Skills as review criteria without starting interactive or
mutating workflows; repository criteria add project-specific standards without
owning or replacing the workflow's execution, safety, publication, or verdict
contract.

The shared
[review instructions](../.github/workflows/shared/review-prompt.md#review-body)
keep inline comments and the consolidated review body in a single, coherent
reviewer voice without per-comment specialist attribution tags. The review body
leads with the AI review's conclusion, followed by a brief explanation of the
final understood objective and whether its **change rationale** and
implementation are supported, any body-only findings, and three compact footer
metadata lines:

- `Model: <model> · Commit: [<short_sha>](<commit_url>)` — the model identifier
  and linked reviewed-head commit.
- `Findings: high N · medium N · low N · nit N` — deduplicated published finding
  counts across all severity levels, including zeros.
- `Specialists:` — compact participation summary listing each dispatched
  specialist as `<id> (reported → adopted)` joined by `·` (for example,
  `Specialists: correctness-and-design (3 → 2) · security (1 → 1)`), or
  `Specialists: none (trivial change)` on the trivial-change fast path, or
  `Specialists: none (fallback to main reviewer)` on the zero-match fallback
  path. When multiple specialists independently report the same verified defect,
  the defect counts as adopted for each discovering specialist while the overall
  `Findings:` totals stay deduplicated. Rejected false-positive details remain
  in Actions logs rather than the PR review body.

Summaries use the main language of the PR description, with English as the
fallback; wording varies with the change.

### Specialist reviewers

Out of the box, the workflow ships nine orthogonal built-in **specialist
reviewers** defined in [`reviewers/`](../reviewers/). Each specialist
dynamically checks installed review Skills in the runtime and applies whichever
ones match its assigned domain and the change strictly as read-only review
criteria:

- `correctness-and-design` — Generalist core specialist for all non-trivial
  changes: functional correctness, control-flow and state invariants, edge
  cases, semantic regressions across the full affected responsibility, module
  boundaries, architectural fit, and build-vs.-adopt choices.
- `reliability-and-operations` — Runtime reliability and operational safety:
  concurrency, ordering, shared or persisted state integrity, failure recovery,
  retries, timeouts, resource bounds, performance, scalability, observability,
  and rollout/rollback safety.
- `contracts-and-compatibility` — External and cross-boundary contracts: public
  APIs, exported interfaces, CLI flags or outputs, configuration schemas and
  defaults, error semantics, serialization and data migrations, and LLM tool or
  MCP server contracts.
- `security` — Trust boundaries, untrusted inputs, path/filesystem containment,
  authentication and authorization, secrets, cryptography, privacy-safe logging,
  injection surfaces, abuse cases, and dependency/supply-chain security.
- `testing` — Automated protection: missing failure-path coverage, assertion
  effectiveness and independent oracles, seam placement, and test determinism
  and honesty.
- `frontend-web` — Web frontend engineering: browser HTML, CSS, DOM, client-side
  JavaScript/TypeScript, UI framework components and Hooks, rendering and Core
  Web Vitals, web platform APIs, and Chrome Extensions (Manifest V3).
- `ux-and-product-experience` — Platform-agnostic product experience and
  accessibility across Web, mobile, desktop, and CLI/TUI surfaces: task flows,
  discoverability, WCAG accessibility, UI states, and user-facing error or
  recovery feedback.
- `automation-and-ci` — CI/CD and build automation: GitHub Actions workflows,
  `gh-aw` sources and compiled lockfiles, build/packaging/release pipelines,
  gate and outcome integrity, least-privilege permissions, artifact handoff, and
  rerun idempotency.
- `docs-and-agent-guidance` — Maintained documentation and Agent guidance:
  READMEs, guides, API or inline commentary, ADRs, `GLOSSARY.md`, Agent Skills,
  repository instructions (`AGENTS.md`/`CLAUDE.md`), custom agent profiles, and
  workflow prompts.

#### Add or override specialists (`reviewers-path`)

To add domain-specific specialists or replace built-in ones, commit one or more
`<id>.agent.md` profiles inside a directory on your default branch (for example,
`docs/reviewers`) and pass that repository-root-relative directory path as
`reviewers-path`.

Setup validates `reviewers-path` strictly against the PR event's exact `base`
commit and fails closed on any misconfiguration:

- The path must be relative to the repository root; absolute paths and `..`
  traversal escaping the repository fail setup.
- Both the directory itself and every `*.agent.md` file inside it must resolve
  within the repository after following symlinks. Symlinks pointing outside the
  repository fail setup.
- The target must exist as a readable directory (missing, non-directory, or
  unreadable targets fail setup) and contain at least one `*.agent.md` regular
  file. Other files (such as a `README.md`) in that directory are ignored; a
  subdirectory ending in `.agent.md` or an unreadable `*.agent.md` file fails
  setup.
- Review specialists stay isolated from ordinary repository coding agents: the
  workflow loads consumer specialists only from `reviewers-path` and clears
  unrelated `.github/agents` and `.claude/agents` directories from the root
  workspace checkout during preparation without modifying the trusted consumer
  checkout.

Each downstream `<id>.agent.md` file must satisfy this profile contract:

- **Filename and identifier:** End in `.agent.md` with a lowercase kebab-case
  alphanumeric stem (`^[a-z0-9]+(?:-[a-z0-9]+)*$`), such as
  `billing-invariants.agent.md`.
- **Minimal YAML frontmatter:** Begin with `---`-delimited YAML frontmatter
  using spaces (no tab indentation) containing only:
  - `description` (required): a non-empty string declaring when the specialist
    applies and what it excludes. The **main reviewer** relies on this field for
    semantic dispatch.
  - `name` (optional): a string that, if present, must match the filename stem
    `<id>` exactly.
- **Disallowed frontmatter fields:** `model`, `mcp-servers`, and `tools` are
  forbidden, and any other unsupported frontmatter key fails setup. Specialists
  automatically inherit all main-agent tools while shared runtime instructions
  and a fail-closed `preToolUse` hook block `safeoutputs` publication/verdict
  calls and recursive peer-specialist dispatch. Model selection remains owned by
  the workflow's `model` input.
- **Responsibility body:** Include a non-empty Markdown body describing what the
  specialist checks and what concrete evidence it expects. Do not ask
  specialists to publish comments, record verdicts, or execute candidate code.
- **Overriding a built-in specialist:** Using the same `<id>` as a built-in
  specialist (such as `security.agent.md`) completely replaces that built-in
  specialist rather than concatenating prompts.

For example, a repository could commit `docs/reviewers/billing-invariants.agent.md`
(the directory path, identifier, and domain criteria are consumer choices) and
set `reviewers-path: docs/reviewers`:

```markdown
---
name: billing-invariants
description: >-
  Reviews ledger, invoicing, and currency rounding logic whenever billing
  calculations or settlement state transitions change. Excludes UI layout and
  general HTTP routing.
---

# Billing invariants specialist

Check integer minor-unit arithmetic, idempotent charge keys, refund bounds, and
ledger balance conservation across base and head changes.
```

#### Disable built-in specialists (`disabled-reviewers`)

Pass a comma-separated list of built-in specialist identifiers in
`disabled-reviewers` to turn off domains that do not apply to your repository
(for example, `frontend-web, ux-and-product-experience` for a headless backend
service). Whitespace around entries is trimmed.

Setup resolves the active specialist set by starting from the built-in
specialists, applying same-name overrides and custom additions from
`reviewers-path`, and then removing matching built-in IDs listed in
`disabled-reviewers`. Because `disabled-reviewers` runs after overrides are
applied, you can temporarily disable an overridden built-in specialist without
deleting its override file.

Setup fails closed on invalid `disabled-reviewers` values:

- Empty entries (such as leading, trailing, or consecutive commas), duplicate
  identifiers, and unknown identifiers not present in the built-in pool fail
  setup.
- At least one specialist must remain enabled after applying `reviewers-path`
  and removing `disabled-reviewers`. Disabling all nine built-ins is valid only
  when `reviewers-path` supplies at least one custom (non-built-in) specialist.
  Note that disabling `correctness-and-design` may leave a non-trivial pull
  request matching zero enabled specialists, triggering the explicit **main
  reviewer** fallback (`Specialists: none (fallback to main reviewer)`).

### Extra network access

The default sandbox allowlist includes gh-aw's `github` domain group (including
GitHub documentation and raw file hosts) plus the active search backend host:
`api.deepseek.com` when using DeepSeek Web MCP, or `mcp.tavily.com` when using
Tavily MCP. Pass `network_allowed` to add other sources. For example,
`node,python,docs.example.com` adds the Node and Python ecosystems plus a
project-specific documentation host.

Entries are comma-separated; domains also allow their subdomains. Additions are
combined with the defaults, not substituted for them. Use trusted caller
configuration or repository variables, not PR-provided content. This input
extends sandbox network access; it does not provide credentials or change GitHub
permissions. See gh-aw's [network reference](https://github.github.com/gh-aw/reference/network/#caller-extensible-allowlist-networkallowed-input)
for supported ecosystem identifiers and domain syntax.

## Verify and require the gate

After the caller and any configured prompt or specialist profiles reach your
default branch, trigger a new supported event on a ready PR. The introducing PR
cannot verify a newly deployed `pull_request_target` workflow. For initial
setup, before making the gate required:

1. Open the run in Actions and confirm setup (including specialist staging in
   the `Prepare trusted review evidence` log), inference, and publication
   succeed in your repository. This checks your actual credentials, model
   access, specialist configuration, and organization policies; this
   repository's self-review does not verify yours. For a public repository, also
   check **Settings → Actions → Policy insights** and the new run's annotations
   to confirm the caller's event policy allows execution and the default-policy
   warning is gone.
2. Confirm a `github-actions[bot]` comment review identifies the reviewed head,
   model, deduplicated finding counts (`Findings:`), and specialist
   participation (`Specialists:` showing `<id> (reported → adopted)` counts,
   `none (trivial change)`, or `none (fallback to main reviewer)`). With
   successful execution and publication, an `approved` verdict passes the gate;
   `needs-change` fails it. High or medium findings require changes. The gate
   reads a structured result, not the review's Markdown.
3. Select the check name GitHub actually emits in your branch's required-check
   settings. With the example's job name, expect
   `Review / AI review gate`; renaming the calling job changes the
   prefix. Bind the required check to GitHub Actions where supported.

Keep human merge control and ordinary candidate CI. The workflow publishes
`COMMENT` reviews, not GitHub approvals or `REQUEST_CHANGES` reviews. A passing
review gate is not permission to merge, and the reviewer does not replace your
test workflow.

The final gate waits for the complete Engine, including gh-aw's concluding
jobs. Every mandatory review stage must succeed, publication must apply the
review, and the structured verdict must be `approved`. Failure, cancellation,
skipping, or missing required evidence fails the gate.

## Drafts, changes, and recovery

Drafts do not run inference or publish a verdict; their gate cannot pass.
With the lifecycle events and cancellation in the example, marking a PR ready
starts a review, a new head replaces older work, and conversion to draft cancels
an active review.

Each run reviews its event's fixed change independently. Publication does not
recheck the PR's current open/draft/base/head state. To review a different head,
trigger a new supported PR event rather than rerunning the old event.

- **A completed review needs changes:** address or discuss the findings.
  Re-running only the gate cannot change a `needs-change` verdict.
- **An execution-policy warning or block:** check the policies applying to your
  caller workflow and follow [the event-policy setup](#allow-the-pull_request_target-event).
  If an organization or enterprise policy blocks the event, ask its administrator
  to update it, then trigger a fresh supported PR event.
- **A configured model is unavailable or was substituted:** select a model
  available to your workflow's agentic-workflows integration, or use `auto` to
  delegate model choice. Trigger a new supported PR event after changing the
  caller's configuration. Repeating the same unavailable selection will fail.
- **Setup, inference, or publication failed:** inspect the failed job's log,
  correct the cause, and choose **Re-run failed jobs**. Invalid
  `reviewers-path`, `disabled-reviewers`, or malformed `*.agent.md` profiles
  fail setup before inference; an unrecovered specialist failure or timeout
  reports an incomplete review rather than publishing a verdict. Successful
  stages can be reused. If required evidence is inaccessible, the review cannot
  complete; do not supply a broader token to work around the public interface.
- **A required artifact expired, was deleted, or conflicts on rerun:** choose
  **Re-run all jobs**. The verdict artifact is retained for **30 days**; other
  artifacts follow gh-aw and repository retention settings.

Re-running only the final gate checks the existing Engine result and does not
publish again. Failed Engine stages must first succeed; result validation
inside the Engine reads the retained verdict artifact. Re-running publication
may leave another visible review; there is no comment deduplication or cleanup.
Failed prerequisites or a missing or invalid structured result cannot pass the
gate.

Consumers follow `main`, with no release or version-bump process. If an upstream
change breaks reviews, report the run URL and workflow implementation SHA.
Follow your administrator's recovery procedure; do not manufacture a passing
review result.
