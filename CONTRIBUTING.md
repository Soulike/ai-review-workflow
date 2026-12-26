# Contributing

This guide covers changing and validating the Private GitHub App, its Worker,
and the coexisting legacy reusable workflow. To use it in another repository,
follow the [consumer setup guide](docs/consumer-setup.md).

## Before you start

Use [GitHub Issues](https://github.com/Soulike/ai-review-workflow/issues) for bug
reports, requests, and engineering specifications. Pull requests are for
implementation changes and can only be opened by this repository's
collaborators. This restriction does not apply to issues, comments, or consumer
repositories.

Read the [domain language](GLOSSARY.md) and relevant
[architectural decisions](docs/adr/) before changing behavior. Work on a branch
from current `main`; changes to `main` go through pull requests. Preserve
applicable copyright and permission notices when reusing code or documentation.

For gh-aw or compiler-selected review runtime upgrades, follow the
[gh-aw upgrade Skill](.agents/skills/upgrade-gh-aw/SKILL.md) before proposing or
implementing changes. It owns upgrade assessment and decision points; this guide
owns the editing and validation mechanics.

## Set up the development environment

Use current Node LTS (`nvm use` reads `.nvmrc`) and the pnpm version declared in
[`package.json`](package.json). The Node engine minimum describes supported
language features, not a fixed CI selection.

```sh
pnpm install --frozen-lockfile --ignore-scripts
```

Workflow validation also needs Git, GitHub CLI, gh-aw **v1.2.2**, and
**actionlint v1.7.12**. If the gh-aw extension is not already installed:

```sh
gh extension install github/gh-aw --pin v1.2.2
```

If another gh-aw version is installed, select an isolated official release
binary using the absolute `GH_AW_COMPILER` path. The compiler check rejects
version mismatches. Install actionlint from its
[official release](https://github.com/rhysd/actionlint/releases/tag/v1.7.12) and
verify the archive against published checksums. `ACTIONLINT` may select an
isolated binary. `pnpm tools:setup` provisions the Linux GitHub Actions runner,
not a developer machine.

## Find the code to change

This repository ships GitHub Actions workflows and an isolated Worker package,
not a published JavaScript library.

```text
.github/workflows/
  ai-review.yml                    Public reusable interface, MCP routing, and final Engine gate
  app-review.yml                   Central workflow_dispatch orchestration and Check Run reporting
  app-review-deepseek-web.md       App DeepSeek source; .lock.yml is compiler-owned
  app-review-tavily.md             App Tavily source; .lock.yml is compiler-owned
  deploy-worker.yml                main-only automated Worker deployment after successful checks
  review-deepseek-web-mcp.md       DeepSeek Web MCP engine source
  review-deepseek-web-mcp.lock.yml Compiled DeepSeek Web MCP workflow; do not edit by hand
  review-tavily-mcp.md             Tavily MCP engine source
  review-tavily-mcp.lock.yml       Compiled Tavily MCP workflow; do not edit by hand
  shared/                          Legacy and App core config/review prompts; legacy files are preserved
  review-pr.yml                    This repository's caller of the public interface
  ci.yml                           Candidate-code validation
  review.test.ts                   Executable workflow gate, consistency, and installer/launcher tests
scripts/                           Commands launched by workflows or package.json
  prepare-dispatch.ts              Checks live PR state and resolves base-only App configuration and search backend
  prepare-review.ts                Verifies base/head/merge-base and comment-memory origin, stages prompt, diff summary, optional consumer checklists, and hook
  subagent-guard-hook.ts           Executable Copilot CLI preToolUse guardrail hook for subagents
  lib/                             Internal modules imported by those commands (including agent-guardrails.ts,
                                   checklists.ts, comment-memory.ts, and subagent-guard.ts)
worker/                            Isolated Cloudflare webhook package; no root production dependencies
config/review-defaults.json        Central App model and reasoning effort defaults
docs/                              Consumer setup guides, repository conventions, and decisions
package.json                       Shared local/CI command entrypoints
pnpm-workspace.yaml                Workspace boundary isolating workflow runtime installs from consumers
```

### Private App and Worker boundaries

- The [App dispatch interface](docs/app-dispatch.md) owns base-pinned
  **repository review configuration** validation and search selection; the
  [upstream defaults](config/review-defaults.json) own `model` and
  `reasoning_effort` (`gpt-6.1-sol` / `xhigh` initially). Updating them does
  not require recompiling gh-aw. Unknown configuration keys or invalid values
  fail closed before inference.
- The outer App workflow invokes compiled App engines alongside the legacy
  reusable workflow; the App and legacy shared prompts/cores have distinct
  owners. Preserve the legacy workflow sources, locks, and shared core/prompt
  when changing the App. The App's final `AI Review` Check Run is distinct
  from the legacy caller job.
- The [Worker](worker/README.md) owns signature verification, public-only
  visibility, collaborator permission, supersession cancellation, and dispatch
  to fixed `Soulike/ai-review-workflow`, ref `main`, file `app-review.yml`.
  Global App `Actions: write` is required for dispatch; only the fixed central
  token requests `actions: write`. Consumer tokens never request Actions write
  or Contents write; the App never has `contents: write`.
- Use the `setup-private-app` Skill for owner provisioning and operation.
- Worker build/deploy dependencies belong only in `worker/`. Root
  `pnpm worker:check` runs Worker typecheck, lint, formatting, and tests;
  `pnpm --dir worker run build` is a Wrangler dry run. The deployment workflow
  runs those checks before deploying on `main` (or manual dispatch on `main`);
  it does not expose Cloudflare credentials to pull requests. `keep_vars: true`
  in [Wrangler configuration](worker/wrangler.jsonc) preserves the two public
  dashboard variables across automated deployments.

Keep executable entrypoints at the top of `scripts/` and the modules they import
in `scripts/lib/`. Entrypoints connect a task to command-line arguments,
environment variables, workflow outputs, diagnostics, and exit status. Internal
modules own behavior such as input validation, Git preparation, checklist
staging, hook policy evaluation, and structured results.
Both support the review runtime and development tooling; internal modules may
also perform I/O.

### App Check Run reporter

The App workflow updates an existing consumer `AI Review` Check Run with
[`scripts/report-check-run.ts`](scripts/report-check-run.ts). It does not create
checks or change their names. The command runs directly with Node and needs no
dependency install. To see its public interface:

```sh
node scripts/report-check-run.ts --help
node scripts/report-check-run.ts \
  --repo octo/repo --check-run-id 456 \
  --state ready --verdict approved --mode incremental --model gpt-6.1-sol \
  --details-url https://github.com/Soulike/ai-review-workflow/actions/runs/123
```

Provide a consumer-repository-scoped installation token through `AI_REVIEW_TOKEN`
(preferred), `AI_REVIEW_INSTALLATION_TOKEN`, or `GITHUB_TOKEN` when explicitly
set to that installation token. `--token` is also accepted; prefer the
environment to avoid exposing credentials in command arguments. The reporter
uses `checks: write` and never retries automatically. `GITHUB_API_URL` can point
to a local fake GitHub API; plain HTTP is allowed only on loopback.

Flags are documented in `--help`; every value also has an environment
equivalent. The required inputs are `--repo` (`AI_REVIEW_REPOSITORY` or
`AI_REVIEW_REPO`), `--check-run-id` (`AI_REVIEW_CHECK_RUN_ID`), `--state`
(`AI_REVIEW_STATE`), and `--details-url` (`AI_REVIEW_DETAILS_URL` or
`GITHUB_RUN_URL`). Without an explicit details URL, the public Actions URL can
be derived from `GITHUB_SERVER_URL`, `GITHUB_REPOSITORY`, and `GITHUB_RUN_ID`.
Use `--verdict` (`AI_REVIEW_VERDICT`) for `ready`: `approved` is `success` and
`needs-change` is `failure`. `disabled` is `skipped`; `cancelled` is
`cancelled`; `stale` is `skipped` unless `--stale-reason draft` identifies a
draft, which is `cancelled`. `--stale-reason` (`AI_REVIEW_STALE_REASON`)
accepts `draft`, `closed`, `merged`, and `head-mismatch`.

For `error`, forward `--error-code` (`AI_REVIEW_ERROR_CODE`) and `--error`
(`AI_REVIEW_ERROR`, the `prepare-dispatch` `error` output). The supported codes
are `invalid-config`, `engine`, `dispatch`, `missing-search-secret`,
`github-api-error`, and `invalid-input`. `invalid-config` also requires
`--error-field` (`AI_REVIEW_ERROR_FIELD`) or a safe diagnostic; forward the
field when known. The reporter preserves safe configuration diagnostics,
surfaces raw failed job and step names from the final job observation on engine
failures, and emits fixed uncertainty and recovery prose instead of echoing
unverified causes. `--mode` (`AI_REVIEW_MODE`) is `incremental` or `full`; the App
forwards the completed review's selected mode. `--force-full`
(`AI_REVIEW_FORCE_FULL`) implies `full` only when true; false leaves an
unavailable mode unknown. `--model`
(`AI_REVIEW_MODEL`) is optional when unavailable. Missing context is explicitly
marked `not available` in the Check Run summary.

The exported module seam is
[`scripts/lib/check-run-outcome.ts`](scripts/lib/check-run-outcome.ts):
`parseCheckRunCli(args, env)` parses the CLI/environment contract,
`checkRunOutcome(outcome, context, detailsUrl)` returns a GitHub Check Run
update without writing, and `reportCheckRun(options)` validates the request and
PATCHes the existing ID. The exported `CheckRunOutcome`,
`CheckRunReporterOptions`, and `CheckRunUpdate` types are the corresponding
interfaces. `reportCheckRun` rejects on invalid input or unsuccessful GitHub
responses; a transport failure reports that the remote result may be uncertain.

Workflow runtime scripts fall into two dependency tiers based on where they run
in GitHub Actions:

- [`scripts/prepare-review.ts`](scripts/prepare-review.ts) and the `scripts/lib/`
  modules it imports (such as
  [`lib/checklists.ts`](scripts/lib/checklists.ts) and
  [`lib/comment-memory.ts`](scripts/lib/comment-memory.ts)) run in the `agent`
  job after `pre-agent-steps` installs production `dependencies`
  (`@octokit/rest`, `vfile`, `vfile-matter`, and `yaml`) into `workflow/` via
  `pnpm --dir workflow install --prod --frozen-lockfile --ignore-scripts`.
  They may import declared production `dependencies` alongside Node built-ins
  and local `scripts/` modules. Keep `dependencies` minimal and audited; never
  import packages from `devDependencies` (which remain local/CI-only).
- [`scripts/prepare-dispatch.ts`](scripts/prepare-dispatch.ts) and its
  [configuration module](scripts/lib/repository-review-config.ts) use the same
  production dependencies for the central App workflow; see the
  [dispatch interface](docs/app-dispatch.md).
- Scripts that run in jobs or hook contexts without that install step —
  `scripts/select-search-mcp.ts`, `scripts/resolve-inputs.ts`,
  `scripts/write-review-result.ts`, `scripts/review-gate.ts`,
  `scripts/engine-gate.ts`, and `scripts/subagent-guard-hook.ts` — and every
  module they import under `scripts/lib/` (including
  [`lib/subagent-guard.ts`](scripts/lib/subagent-guard.ts)) execute directly
  via Node type stripping without `pnpm install`. Keep them Node built-in and
  local `scripts/` module only (no third-party packages from `dependencies` or
  `devDependencies`). Keeping `subagent-guard-hook.ts` and
  `lib/subagent-guard.ts` free of third-party imports also keeps the
  `preToolUse` hook fast and self-contained inside the AWF container.

Local/CI tooling (such as [`lint-workflows.ts`](scripts/lint-workflows.ts)) and
`*.test.ts` files may import `devDependencies`.

For example, [`write-review-result.ts`](scripts/write-review-result.ts) and
[`review-gate.ts`](scripts/review-gate.ts) are commands that both import
[`lib/review-result.ts`](scripts/lib/review-result.ts). Change verdict rules in
the module; change argument handling or failure reporting in the entrypoint.
Internal modules do not import executable entrypoints. Standalone commands such
as [`setup-ci-tools.sh`](scripts/setup-ci-tools.sh) need no matching module.

Keep `*.test.ts` files beside the code they exercise: module tests in
`scripts/lib/`, command tests at the top of `scripts/`, and workflow tests in
`.github/workflows/`. There is no separate tests directory.

Put triggers, permissions, job dependencies, and reviewer instructions in the
workflow sources. The public interface routes between compiled engines via
`scripts/select-search-mcp.ts` and forwards only `DEEPSEEK_API_KEY` and
`TAVILY_API_KEY`, keeping compiler-added `aw_context` and optional token
overrides out of the consumer interface. Update the
[consumer guides](docs/consumer-setup.md) when changing that interface or its
observable behavior.

## Change and compile workflows

Edit the applicable `shared/` files or entry workflows (`review-deepseek-web-mcp.md`
and `review-tavily-mcp.md` for legacy; `app-review-deepseek-web.md` and
`app-review-tavily.md` for the App), then regenerate the executable workflows:

```sh
pnpm workflows:compile
```

Review and commit the source and generated changes together. The compiled
`*.lock.yml` workflows, `.github/aw/`, and generated entries in `.gitattributes`
are compiler-owned. Authored Actions use version tags; gh-aw resolves those
tags to hashes. Do not hand-edit or reformat generated artifacts.

When changing workflow setup, preserve these implementation constraints:

- `gh-aw` compiles `mcp-servers:` statically into each lock file, so
  `ai-review.yml` routes between `review-deepseek-web-mcp.lock.yml` and
  `review-tavily-mcp.lock.yml` instead of enabling both servers in one run.
  Keep shared configuration in `.github/workflows/shared/`, and keep the two
  thin entry files' shared frontmatter fields identical (`review.test.ts`
  enforces parity).
- Explicit pre-Agent checkouts select consumer-base instructions separately
  from implementation assets. Automatic checkout (`checkout: false` in each
  entry workflow) is disabled because gh-aw cannot infer the caller's
  target-event checkout protection from `workflow_call`.
  Do not install consumer dependencies or ask the reviewer to run candidate
  code. Candidate tests belong to separate CI; broad sandbox tools remain, so
  the non-execution rule is an instruction, not a technical barrier.
- The custom Copilot launcher passes validated reasoning effort because placing
  a dynamic `engine.args` expression in the generated execution command exceeds
  GitHub's expression size limit. A custom command disables automatic CLI
  installation, so the pre-Agent step invokes gh-aw's compatibility resolver
  with the compiled gh-aw version and a workflow-owned minimum of 1.0.60,
  which is required by the public `max` reasoning-effort option. It stages the
  selected binary on the read-only runtime mount. Keep compiler/runtime
  versions coordinated in [`compiler-contract.ts`](scripts/lib/compiler-contract.ts)
  and the pre-Agent install environment.
- `network.allowed` in `shared/review-core.md` owns the `github` default group,
  and each entry workflow adds its search backend host (`api.deepseek.com` or
  `mcp.tavily.com`). Native `network.allowed-input` adds the `network_allowed`
  input; the public interface forwards it unchanged and gh-aw merges additions
  before starting the firewall.
- Workflow runtime dependency installation, comment-memory origin verification,
  and checklist staging run during `pre-agent-steps`: right after checking out
  `workflow`, the job sets up pnpm from `workflow/package.json`
  (`pnpm/action-setup@v6` with `package_json_file: workflow/package.json`) and
  installs production `dependencies` (`@octokit/rest`, `vfile`, and
  `vfile-matter`) into `workflow/` via
  `pnpm --dir workflow install --prod --frozen-lockfile --ignore-scripts`
  (bounded to `workflow/` by [`pnpm-workspace.yaml`](pnpm-workspace.yaml) so a
  consumer repository's workspace file cannot redirect the install; never
  installing consumer dependencies). `Prepare trusted review evidence` then
  runs [`scripts/prepare-review.ts`](scripts/prepare-review.ts),
  [`scripts/lib/comment-memory.ts`](scripts/lib/comment-memory.ts),
  [`scripts/lib/checklists.ts`](scripts/lib/checklists.ts) (parsing additive
  consumer checklist frontmatter with `vfile-matter`), and
  [`scripts/lib/agent-guardrails.ts`](scripts/lib/agent-guardrails.ts).
  Preparation verifies exact `base` and `head` revisions, resolves
  `merge-base(base, head)` locally (failing closed if no common ancestor is
  reachable), fails closed via `@octokit/rest` if any non-trusted-bot PR
  comment carries a `gh-aw-comment-memory` marker or if materialized
  `ai-review-state.md` lacks a matching trusted bot comment, removes unrelated
  `*.md` memory files so single-slot (`max: 1`) sync never yields
  `completed_with_skips`, extracts the prior Git baseline from `ai-review-state.md`
  YAML frontmatter (`vfile-matter`), writes the structured review baseline
  (including precomputed incremental eligibility and same-file upstream
  overlaps) to `/tmp/gh-aw/review-baseline.json` alongside readable diff stats
  in `/tmp/gh-aw/diff-summary.txt`
  ([ADR 0015](docs/adr/0015-precompute-incremental-review-baselines-in-ci.md)),
  optionally stages additive consumer
  checklists from `checklists-path` in the exact `consumer` `base` checkout
  into `/tmp/gh-aw/consumer-checklists/` with a compact `consumer:<id>` index
  embedded directly in `/tmp/gh-aw/repository-review-prompt.md` (clearing stale
  staged files when `checklists-path` is omitted), and unconditionally writes
  the Copilot CLI hook config at
  `$HOME/.copilot/hooks/ai-review-guardrails.json` and clears unrelated
  `.github/agents` and `.claude/agents` directories from `$GITHUB_WORKSPACE`
  without modifying the `consumer` checkout.

  The App verifies comment memory in a separate step so origin failures surface
  directly as a distinct failed step name in the Check Run. It passes only the
  validated prior Git baseline JSON (or its absence) to preparation, not the
  raw snapshot.

  The preparation CLI accepts `--trusted-bot-login` (or
  `AI_REVIEW_TRUSTED_BOT_LOGIN`), defaulting to `github-actions[bot]`.
  Set it to the Private GitHub App's `<app-slug>[bot]` login for App-dispatched
  reviews. It accepts `--force-full` (or `AI_REVIEW_FORCE_FULL=true`), defaulting
  to `false`; when enabled it emits `force-full: true` on stdout and records
  `forceFull: true` with `incremental.status: "fallback-full"` in
  `/tmp/gh-aw/review-baseline.json` without injecting control prose into
  `/tmp/gh-aw/repository-review-prompt.md`. The
  reviewer must perform a full three-dot `merge-base..head` review and rebuild
  **review memory** fresh only after completion; preparation does not clear prior
  memory on incomplete runs. The module exposes `forceFull` in its result and
  accepts it in preparation options; `trustedBotLogin` can be supplied with
  comment-memory options or preparation options.

- **Prompt-and-hook synchronization invariant:** Whenever subagent tool
  restrictions change, update
  [`.github/workflows/shared/review-prompt.md`](.github/workflows/shared/review-prompt.md)
  together with [`scripts/lib/subagent-guard.ts`](scripts/lib/subagent-guard.ts)
  (including `HOOK_TOOL_MATCHER`) and
  [`scripts/subagent-guard-hook.ts`](scripts/subagent-guard-hook.ts). Copilot
  CLI evaluates `HOOK_TOOL_MATCHER` (`safeoutputs[-/_].*`) as a full-string
  regex against the complete tool name, and the hook exits non-zero
  (fail-closed) on malformed input.
- Preserve the honest isolation boundary in
  [ADR 0007](docs/adr/0007-retain-the-existing-agent-isolation-model.md),
  [ADR 0011](docs/adr/0011-use-single-reviewer-with-progressive-review-checklists.md),
  [ADR 0012](docs/adr/0012-use-stateful-incremental-reviews-with-comment-memory.md),
  and
  [ADR 0013](docs/adr/0013-adopt-knowledge-base-pull-request-review-skill.md):
  the `preToolUse` hook enforces MCP tool boundaries (blocking `safeoutputs`
  calls for direct and nested subagents), while non-invocation of shell-mounted
  MCP wrappers, non-execution of candidate code, and subagent non-access to
  `/tmp/gh-aw/comment-memory/` remain instruction-level guardrails alongside
  broad shell access for inspecting Git objects.

For verdict and publication changes, preserve the
[structured-result contract](docs/adr/0008-use-stateless-structured-review-results.md)
and the
[stateful incremental-review memory contract](docs/adr/0012-use-stateful-incremental-reviews-with-comment-memory.md).
Result validation consumes the result artifact, prerequisite job outcomes, and
applied publication status. A successful publication job that skipped the
required review cannot satisfy validation. Review prose and current PR state
are not gate inputs.

Keep result validation behind gh-aw's detection guard. Inside each compiled
workflow, a separate leaf job uses `detection-gate: status-only` and
`if: always()` to reject any mandatory stage whose result is not `success`,
including skipped or missing validation. The public wrapper's final
`AI review gate` waits for the selector and selected Engine (including gh-aw's
later `conclusion` job) via `scripts/engine-gate.ts`. Putting that final gate
inside the compiled workflow would leave framework finalization outside its
result. The public required-check name is documented in the
[verification guide](docs/consumer-setup.md#verify-and-require-the-gate).

## Test and validate your change

Before committing, run the individual checks after regenerating any affected
workflow artifacts:

```sh
pnpm typecheck
pnpm lint
pnpm format:check
pnpm worker:check
pnpm test
pnpm workflows:lint
```

Node executes TypeScript through type stripping; `tsc` checks types separately.
ESLint owns code quality and TypeScript rules; Prettier owns formatting.
`pnpm lint:fix` and `pnpm format` explicitly edit local files.

Compilation validates the gh-aw schema and template expressions, but does not
run actionlint. `workflows:lint` checks that the caller, wrapper, and compiled
reviewer retain `checks: read` and `statuses: read` for GitHub evidence tools,
then invokes actionlint with shellcheck disabled and narrow compatibility
exclusions in [`lint-workflows.ts`](scripts/lint-workflows.ts). Recheck those
exclusions when upgrading actionlint; remove obsolete ones without suppressing
unrelated errors. These static checks do not establish private-token API access.

After committing source and generated changes, run the full CI check:

```sh
pnpm check
```

This repeats the checks above and runs `workflows:check`, which recompiles and
rejects any modified, deleted, or untracked generated artifacts relative to
`HEAD`. Correct but uncommitted generated changes also fail this check; staging
them is not sufficient. If compilation produces further changes, inspect and
commit them with the corresponding source before rerunning `pnpm check`.

### Choose useful tests

`pnpm test` discovers colocated tests in `scripts/` (including `lib/`) and
`.github/workflows/`; `pnpm worker:check` discovers Worker tests in
`worker/src/`. Use module tests for owned decisions and `*-cli.test.ts`
tests for process contracts and cross-module wiring—for example,
[`scripts/lib/agent-guardrails.test.ts`](scripts/lib/agent-guardrails.test.ts),
[`scripts/lib/checklists.test.ts`](scripts/lib/checklists.test.ts),
[`scripts/lib/prepare-review.test.ts`](scripts/lib/prepare-review.test.ts), and
[`scripts/prepare-review-cli.test.ts`](scripts/prepare-review-cli.test.ts)
cover additive consumer checklist parsing, containment, staging, unconditional
guardrail hook configuration and workspace cleanup, comment-memory origin
verification and slot cleanup, full and incremental diff summaries across
real Git histories, and `base`-only governance isolation, and
[`scripts/subagent-guard-hook-cli.test.ts`](scripts/subagent-guard-hook-cli.test.ts)
exercises the executable `preToolUse` hook over stdin/stdout. Each test should
detect a distinct realistic fault. Keep independent expected results and a valid
control alongside rejection cases; identify what protection remains before
removing or consolidating a test.

The App adds tests for base-pinned config/dispatch, Check Run reporting,
central engine wiring, and Worker HTTP behavior. Worker tests use signed
requests and a local fake GitHub HTTP server; they do not call Cloudflare.
Local tests cannot prove live GitHub webhook delivery, App permissions,
Cloudflare deployment, or Copilot inference; use the `setup-private-app` Skill
to verify that human-operated boundary.

Do not duplicate workflow literals in Node assertions as a substitute for
testing GitHub behavior. [`review.test.ts`](.github/workflows/review.test.ts) executes
gate and installer/launcher fragments; it does not emulate Actions. Local tests cannot
establish live inference, authorization, checkout context, scheduling, or
publication. Exact model prose is not a golden
test oracle.

## Submit and verify a pull request

Explain the change and its validation in the PR, and link its issue when
applicable. Candidate CI runs the package checks against proposed code with
read-only permissions and no review credentials. The PR merge box and
[repository rules](https://github.com/Soulike/ai-review-workflow/rules) define
the required checks and human approvals. A passing AI review gate is not a
human approval or permission to merge.

Consumers, including this repository, use `@main`; there is no release or
version-bump process. Self-review exercises the deployed workflow, not the
workflow changes proposed in that PR. After merging execution changes, verify
a fresh PR run using the
[live verification checklist](docs/consumer-setup.md#verify-and-require-the-gate).
Record its run URL, event revisions, implementation SHA, and structured verdict
in the issue or PR, distinguishing review content from workflow health.

For App failures use [App recovery](docs/consumer-setup.md#app-recovery-and-reruns);
for legacy runs use the
[legacy rerun and artifact guidance](docs/consumer-setup.md#drafts-changes-and-recovery).
If broken `main` prevents a repair PR from passing review, an authorized
maintainer may temporarily relax only the review's required-check rule. Keep
PR-required changes and candidate CI, record the reason, and obtain human
review/merge of a focused fix or revert. Verify a fresh deployed run before
restoring and rechecking the required review check. Do not add automatic
bypasses or push repairs directly to `main`.
