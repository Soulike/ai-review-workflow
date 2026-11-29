# Specialist reviewers

The reusable workflow coordinates a **main reviewer** with on-demand
**specialist reviewers** inside the review job. Use this guide to understand how
specialist dispatch and reporting work, inspect the nine built-in specialists,
add or override custom profiles with `reviewers-path`, or turn off built-ins
with `disabled-reviewers`.

See the [consumer setup index](../consumer-setup.md) for caller setup, other
workflow inputs, verification, and recovery guides. For canonical terms, see the
[domain language](../../GLOSSARY.md).

## How specialist review works

Applicable repository instructions, the **repository review prompt**, and any
consumer **specialist reviewers** come from the exact PR event's **base**
commit, not the proposed head. Land a new or updated specialist profile on your
base branch before relying on it; changes in a PR's `head` cannot judge that
same PR.

For non-trivial pull requests, the **main reviewer** coordinates specialists in
three phases:

1. **Curated parallel dispatch:** After establishing an independent
   understanding of the change and **change rationale**, the **main reviewer**
   semantically selects applicable active specialists from each specialist's
   declared applicability boundary (`description`)—never from file paths alone—
   and dispatches them in parallel with a curated objective brief. That brief
   carries exact revision coordinates, factual scope, accepted constraints, and
   relevant already-settled PR discussions (such as minor items explicitly
   deferred to a follow-up PR), while withholding persuasive PR prose and
   earlier reviewer severity opinions.
2. **Out-of-scope leads and independent verification:** Specialists return
   structured, code-backed domain findings plus optional **out-of-scope leads**
   noticed outside their assigned domain. The **main reviewer** inspects every
   lead (verifying straightforward leads directly or dispatching a matching
   active specialist in a second wave) and independently verifies every
   candidate finding against the `base..head` diff and codebase before
   publication, with deep verification for blocking `high` and `medium`
   findings. Finding severity follows plausible impact, reachability, and
   affected contracts rather than the confidence, repetition, or tone of PR
   prose, specialists, or earlier reviews.
3. **Strict completion and fallback paths:**
   - **Trivial-change fast path:** Purely non-behavioral changes (such as typo,
     comment, or formatting-only edits) finish directly without dispatching
     specialists.
   - **Zero-match fallback:** If a non-trivial change matches zero enabled
     specialists, the **main reviewer** falls back explicitly to reviewing the
     complete affected responsibility itself under shared criteria and the
     **repository review prompt**.
   - **Incomplete-review integrity:** If any applicable dispatched specialist
     fails, times out, or returns an incomplete analysis without recovery, the
     **main reviewer** reports an incomplete review rather than publishing a
     review or **review verdict**, failing the **review gate**.

### Review output and specialist accounting

The shared
[review instructions](../../.github/workflows/shared/review-prompt.md#review-style-and-layout)
keep inline comments and the consolidated review body in a single, coherent
reviewer voice without per-comment specialist attribution tags. Each review
body finishes with a horizontal rule, a compact visible metadata line, and (when
specialists ran) a collapsible coverage block:

- **Footer summary line (`<sub>`):** Always visible, showing the linked
  reviewed-head commit (`<short_sha>`), model identifier, deduplicated
  **Findings** summary (listing only non-zero severity counts, or `none`), a
  human-approval reminder, and—when specialists did not run—the dispatch path:
  - `⚡ Specialists: none (trivial change)` on the trivial-change fast path.
  - `🧭 Specialists: none (fallback to main reviewer)` on the zero-match
    fallback path.
- **Collapsible coverage table (`<details>`):** Included when one or more
  specialists ran across any wave, with a summary such as
  `🔎 Coverage: N specialists ran (M adopted)` containing:
  - The full deduplicated breakdown
    (`Deduplicated findings: high N · medium N · low N · nit N`).
  - A Markdown table (`Specialist | Reported | Adopted`) sorted with non-zero
    counts first and then alphabetically by specialist ID.

When multiple specialists independently report the same verified defect and the
**main reviewer** deduplicates it into one published finding, the defect counts
as `Adopted` for each discovering specialist while the overall deduplicated
totals count it once. Rejected false-positive details stay in Actions logs
rather than the PR review body.

## Built-in specialists

Out of the box, the workflow ships nine orthogonal built-in **specialist
reviewers** defined in [`reviewers/`](../../reviewers/). Every specialist
receives the **repository review prompt** alongside its domain responsibilities
and dynamically checks installed review Skills in the runtime, applying
whichever ones match its assigned domain and the change strictly as read-only
review criteria without starting interactive or mutating workflows:

- `correctness-and-design` — Generalist core specialist for all non-trivial
  changes: functional correctness, control-flow and state invariants, edge
  cases, semantic regressions across the full affected responsibility, module
  boundaries, architectural fit, and library-vs.-custom-code choices.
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

## Add or override specialists

To add domain-specific specialists or replace built-in ones, commit one or more
`<id>.agent.md` profiles inside a directory on your default branch (for example,
`docs/reviewers`) and pass that repository-root-relative directory path as the
[`reviewers-path`](configuration.md#workflow-inputs) workflow input.

### Directory and containment rules

Setup validates `reviewers-path` strictly against the PR event's exact `base`
commit and fails closed before inference on any misconfiguration:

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

### Profile contract

Each downstream `<id>.agent.md` file must satisfy this contract:

- **Filename and identifier:** End in `.agent.md` with a lowercase kebab-case
  alphanumeric stem (`^[a-z0-9]+(?:-[a-z0-9]+)*$`), such as
  `billing-invariants.agent.md`.
- **Minimal YAML frontmatter:** Begin with `---`-delimited valid YAML mapping
  frontmatter (spaces only—no tab indentation, duplicate keys, or YAML aliases)
  containing only:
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
  the workflow's `model` input and the **main reviewer**'s dispatch rules
  (inheriting the run's model by default).
- **Responsibility body:** Include a non-empty Markdown body describing what the
  specialist checks and what concrete evidence it expects. Do not ask
  specialists to publish comments, record verdicts, or execute candidate code.
- **Overriding a built-in specialist:** Using the same `<id>` as a built-in
  specialist (such as `security.agent.md`) completely replaces that built-in
  specialist rather than concatenating prompts.

### Example

A repository can commit `docs/reviewers/billing-invariants.agent.md` (the
directory path, identifier, and domain criteria are consumer choices) and set
`reviewers-path: docs/reviewers`:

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

## Disable built-in specialists

Pass a comma-separated list of built-in specialist identifiers in the
[`disabled-reviewers`](configuration.md#workflow-inputs) workflow input to turn
off domains that do not apply to your repository (for example,
`frontend-web, ux-and-product-experience` for a headless backend service).
Whitespace around entries is trimmed.

Setup resolves the active specialist set in a fixed order:

1. Load the nine built-in specialists.
2. Apply same-name overrides and custom additions from `reviewers-path`.
3. Remove matching built-in IDs listed in `disabled-reviewers`.

Because step 3 runs after overrides are applied, you can temporarily disable an
overridden built-in specialist without deleting its override file.

Setup fails closed on invalid `disabled-reviewers` values:

- Empty entries (such as leading, trailing, or consecutive commas), duplicate
  identifiers, and unknown identifiers not present in the built-in pool fail
  setup.
- At least one specialist must remain enabled after applying `reviewers-path`
  and removing `disabled-reviewers`. Disabling all nine built-ins is valid only
  when `reviewers-path` supplies at least one custom (non-built-in) specialist.
  Disabling `correctness-and-design` may leave a non-trivial pull request
  matching zero enabled specialists, triggering the explicit **main reviewer**
  fallback (`🧭 Specialists: none (fallback to main reviewer)`).
