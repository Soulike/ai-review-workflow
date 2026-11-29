# Set up the caller workflow

Connect your **consumer repository** to `Soulike/ai-review-workflow` to receive
pull-request comments and a **review gate**. The workflow runs Copilot CLI on
GitHub-hosted Linux runners on GitHub.com (GitHub Enterprise Server and
alternative provider credentials are outside this interface). This guide covers
prerequisites, the public-repository Actions event policy, calling the reusable
workflow, and a complete caller example.

See the [consumer setup index](../consumer-setup.md) for configuration,
**specialist reviewers**, verification, and recovery guides.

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
   [verification checklist](verification-and-recovery.md#verify-and-require-the-gate).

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
  [public workflow](../../.github/workflows/ai-review.yml) requests these
  permissions; a reusable workflow cannot increase its caller's permissions.
  Read access supports review evidence, `copilot-requests: write` permits
  inference, `pull-requests: write` permits comment reviews, and `issues: write`
  permits framework detection reports. The shared workflow narrows permissions
  per job; the reviewer retains `issues: read` and uses read-only GitHub tools.
  See [GitHub's permissions reference](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#permissions).
- Pass a supported `reasoning-effort` input and map your web-search secret to
  `DEEPSEEK_API_KEY` (or `TAVILY_API_KEY` as a fallback). Other inputs are
  optional; see [workflow inputs](configuration.md#workflow-inputs).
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
a warning, while detection enforcement and the **review gate** still determine
whether the review completed successfully. See
[gh-aw's detection reporting documentation](https://github.github.com/gh-aw/reference/threat-detection/#issue-reporting-permissions).

The shared workflow allows agent stages from different runs to execute
concurrently. Job-level concurrency in the example cancels superseded review
calls for the same PR without cancelling unrelated jobs in the same workflow.
Choose a group that does not collide with other work in your repository; the
shared workflow does not manage per-PR cancellation for you.

Next: [configure inputs and review criteria](configuration.md) or
[verify and require the gate](verification-and-recovery.md#verify-and-require-the-gate).
