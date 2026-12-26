# App dispatch and Check Run reporting

The central App workflow calls `node scripts/prepare-dispatch.ts` before
dispatching inference. This command is read-only: it checks the live consumer
pull request, loads optional **repository review configuration** from exactly
its supplied base commit, and selects an upstream search backend. The public
module is [`scripts/lib/repository-review-config.ts`](../scripts/lib/repository-review-config.ts);
its `prepareDispatch(input)` function returns the same structured result as
the command. The input uses `repo`, `prNumber`, `baseSha`, `headSha`, `token`,
optional `apiBaseUrl`, `forceFull`, `deepseekApiKey`, and `tavilyApiKey`.
`loadRepositoryReviewConfig({ repo, baseSha, token, apiBaseUrl? })` resolves
the base-pinned config and upstream defaults without checking PR state; it
rejects with `DispatchError` on validation or API failures.

[`app-review.yml`](../.github/workflows/app-review.yml) accepts `repo`,
`pr_number`, `base_sha`, `head_sha`, `check_run_id`, and `force_full`. The
outer workflow isolates dispatches by Check Run ID so a delayed older dispatch
cannot cancel a newer preparation or reporter. The selected engine jobs share
per-PR cancellation, but only `state=ready` can enter that group after live
head freshness is verified. It mints a read-only, single-consumer token for
preparation; only `state=ready` starts the selected compiled App engine. The engine receives
the resolved model, effort, prompt, checklists, network additions, and forced
full-review flag. Its separate safe-output job mints a single-consumer token
for issues and pull-request writes. The central GitHub token reads this
Actions run's artifacts and jobs. The progress synchronizer and terminal
reporter each mint a separate, single-consumer `checks: write` token; neither
uses the central token to write the consumer Check Run.

The central Actions repository uses variable `AI_REVIEW_APP_CLIENT_ID` (the
App's client ID), variable `AI_REVIEW_APP_SLUG` (the slug before `[bot]`), and
secret `AI_REVIEW_APP_PRIVATE_KEY` (the PEM). The Worker uses the numeric App
ID separately to sign its JWT; the Actions token action accepts the client ID.
Install the App on the central repository for Worker dispatch and on each
consumer repository for preparation, review publication, and Check Run reporting.
GitHub App `Actions: write` is global and required for `workflow_dispatch`;
the fixed central dispatch token is narrowed to `actions: write` on only
`Soulike/ai-review-workflow`. Consumer tokens never request Actions write or
Contents write; the App never holds `contents: write`. Use the
`setup-private-app` Skill for operator provisioning.

## Check Run progress and final reporting

The Worker creates a non-draft `AI Review` Check Run with a queued summary and
a link to the central workflow's runs before dispatching. After preparation
returns `state=ready`, an optional job runs alongside the selected engine.
[`scripts/sync-review-progress.ts`](../scripts/sync-review-progress.ts) uses
[`CheckRunProgress`](../scripts/lib/check-run-progress.ts) to refresh the check
every 15 seconds while requests are succeeding. Its central GitHub token has
`actions: read` for Jobs API observations; its separate consumer token requests
only `checks: write` and is revoked by the token action when the job ends.
Preparation remains read-only, and the agent receives no Checks write token.

The live summary contains the resolved model, reasoning effort, search backend,
UTC refresh time, and exact central run link. It forwards jobs in API order,
using their original names, log links, status or available conclusion, elapsed
time, and active or failed step. Skipped jobs, the synchronizer itself, and the
terminal reporter are excluded. There is no engine-stage translation table to
maintain; new upstream jobs appear automatically. Oversized tables stop at a
complete row and visibly link to the full central run.

The synchronizer reads the existing consumer check before each update and
stops if it is completed. Its PATCH contains only `details_url` and `output`,
never gate status or conclusion. One polling attempt shares a 10-second HTTP
budget across pagination, the check lookup, and the update. Transient failures
warn and retry on the next poll; HTTP 401/403/404 or three consecutive failures
stop optional refreshes. The workflow bounds this tolerated-failure job to
50 minutes. A fresh timestamp confirms an API observation, not that inference
itself is making progress; follow the log links to investigate a stalled step.

The outer terminal reporter remains `if: always()` and depends on preparation
and both engine jobs, **not** the synchronizer. Reusable-workflow jobs appear
lazily: every currently visible job can be finished while later jobs have not
appeared yet. The synchronizer therefore yields as soon as the outer reporter
appears in the current attempt's Jobs API response, in any status. Depending on
the synchronizer would deadlock that handoff. Both scripts resolve their own
and peer display names from job keys in the owning
[`app-review.yml`](../.github/workflows/app-review.yml), using the key when
`name` is omitted. Missing keys fail explicitly; the workflow contract tests
detect peer-reference drift.

Before its terminal PATCH, the reporter waits at most 35 seconds for an active
synchronizer to complete; an absent or completed synchronizer needs no wait.
The same observation supplies a best-effort final timing table in `output.text`
and, on engine failures, a concise escaped `Failed:` line of raw failed jobs
and steps in `output.summary`. A lookup failure warns and omits those optional
details; a handoff timeout warns and continues with the available snapshot.
Neither can replace the real verdict or suppress a terminal PATCH failure. Job
observations use the current run attempt so an earlier rerun's reporter cannot
end current progress.

The reporter downloads the latest matching verdict artifact in the current
run only when the selected engine completed; it rejects absent or malformed
verdicts and never promotes a failed engine's artifact to a verdict.
`AI Review` reports approved, needs-change, stale, disabled, or failure. Every
terminal summary starts with a central Actions run link and retains the
outcome's recovery guidance. Non-ready preparation skips live progress and
the handoff wait.

This is best-effort coordination, not an atomic conditional Check Run update.
A cancellation between the synchronizer's GET and PATCH can still race with
its prose update, although progress never supplies gate fields. Worker
cancellation remains responsible for superseded checks because GitHub Actions
can skip `if: always()` jobs when the entire run is cancelled.

## Invocation

```sh
node scripts/prepare-dispatch.ts \
  --repo owner/repository --pr-number 17 \
  --base-sha <40-character-base-sha> --head-sha <40-character-head-sha> \
  --force-full
```

The environment equivalents are `AI_REVIEW_REPO` (or `REPO`),
`AI_REVIEW_PR_NUMBER`, `AI_REVIEW_BASE_SHA`, `AI_REVIEW_HEAD_SHA`, and
`AI_REVIEW_FORCE_FULL`. `GITHUB_REPOSITORY`, `INPUT_REPO`,
`INPUT_PR_NUMBER`, `INPUT_BASE_SHA`, and `INPUT_HEAD_SHA` are also accepted;
an explicit `--repo` (or `--repository`) is preferable in the central workflow
so it cannot accidentally target the central repository. Supply the read-only
consumer installation token through `GITHUB_TOKEN` (`GH_TOKEN` and
`AI_REVIEW_TOKEN` also work). `GITHUB_API_URL` or `--api-base-url` can override
the GitHub API base URL; `--token` is available but the environment avoids
placing a credential in process arguments. The search credentials are
`DEEPSEEK_API_KEY` and `TAVILY_API_KEY`; they must never be forwarded to
consumer repositories.

When `GITHUB_OUTPUT` (or `--github-output`) names a file, the CLI appends
all outputs in GitHub Actions format, including multiline-safe diagnostics.
It always writes one JSON object to stdout. Exit status is `0` for `ready`,
`stale`, and `disabled`, and `1` for `error`. The module does not throw
for these outcomes; callers should use `state`.

## Outputs for orchestration and reporting

| Output               | Meaning                                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `state`              | `ready`, `stale`, `disabled`, or `error`                                                                               |
| `repo`               | Consumer `owner/repository`                                                                                            |
| `pr_number`          | Positive PR number; `null` in JSON and empty in `GITHUB_OUTPUT` when invalid                                           |
| `base_sha`           | Supplied immutable base SHA, used as the config API `ref`                                                              |
| `head_sha`           | Supplied head SHA; compared to the live PR head                                                                        |
| `model`              | Resolved model; empty when not reached                                                                                 |
| `reasoning_effort`   | Resolved supported effort; empty when not reached                                                                      |
| `review_prompt_path` | Resolved base-relative prompt path; empty means none                                                                   |
| `checklists_path`    | Resolved base-relative checklist directory; empty means none                                                           |
| `network_allowed`    | Comma-separated additional domains/ecosystems; empty means none                                                        |
| `search_backend`     | `deepseek-web` when DeepSeek is configured, otherwise `tavily`; empty when selection was skipped or failed             |
| `force_full`         | Boolean; defaults to `false`, forwarded unchanged for later review preparation                                         |
| `error`              | Exact actionable failure for `error`; empty otherwise                                                                  |
| `error_code`         | `invalid-input`, `invalid-defaults`, `invalid-config`, `github-api-error`, or `missing-search-secret`; empty otherwise |
| `error_field`        | Invalid field when known (including whitespace); unsafe or oversized text is reported generically; empty otherwise     |
| `stale_reason`       | `closed`, `draft`, or `head-mismatch`; empty outside `stale`                                                           |
| `reason`             | Human-readable stale/disabled explanation; empty otherwise                                                             |

Live PR checks precede config and secret selection. A closed PR, draft PR, or
changed head is a clean `stale` skip, with no config request. A GitHub API
error is `error`, never a fallback to defaults. A config `404` means absence;
other config API errors fail closed. An explicit `enabled: false` resolves
the declared fields but returns `disabled`, even when search secrets are unset.
When reviews are enabled, missing both search secrets is an `error`. The
engine job must run only for `state=ready`.

## Repository review configuration (v1)

The optional consumer file is `.github/ai-review.yml`, loaded strictly from
the supplied `base_sha`. The file is a YAML mapping; an empty file or a
non-mapping root is invalid. A missing file uses these defaults:

| Field                | Default or accepted value                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------- |
| `enabled`            | Boolean; defaults to `true`                                                                                     |
| `model`              | Non-empty string; defaults to `config/review-defaults.json`                                                     |
| `reasoning_effort`   | `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; defaults to `config/review-defaults.json`        |
| `review_prompt_path` | Base-relative `.md` or `.markdown` path; defaults to empty                                                      |
| `checklists_path`    | Base-relative directory path; defaults to empty                                                                 |
| `network_allowed`    | Comma-separated string or array of strings; defaults to empty; trimmed non-empty entries are joined with commas |

Only declared fields override defaults. Unknown keys, duplicate keys, malformed
YAML, invalid field types, unsupported effort, absolute paths, and paths
escaping the repository root fail closed. Paths use forward slashes; `.` can
select the root for checklists. Prompt and checklist file existence/type and
symlink containment are verified by pre-agent preparation against the trusted
checkout before inference. The upstream file
[`config/review-defaults.json`](../config/review-defaults.json) owns the
default model (`gpt-6.1-sol`) and effort (`xhigh`); changing it requires no
`gh-aw` compilation.
