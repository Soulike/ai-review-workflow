# App dispatch preparation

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
| `error_field`        | Invalid field when known (e.g. `network_allowed`); empty otherwise                                                     |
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
