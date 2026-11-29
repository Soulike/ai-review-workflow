# Verify, require the gate, and recover

Verify a newly deployed caller workflow on a fresh pull request, bind the
required **review gate** check, and recover from drafts, superseded heads,
failed stages, or expired artifacts.

See the [consumer setup index](../consumer-setup.md) for initial caller setup,
inputs, and **specialist reviewers** configuration.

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
   model, deduplicated finding summary (`Findings:`), and specialist coverage
   (in the collapsible `<details>` table or fast-path/fallback indicator; see
   [review output and specialist accounting](specialist-reviewers.md#review-output-and-specialist-accounting)).
   With successful execution and publication, an `approved` verdict passes the
   gate; `needs-change` fails it. High or medium findings require changes. The
   gate reads a structured result, not the review's Markdown.
3. Select the check name GitHub actually emits in your branch's required-check
   settings. With the example's job name, expect `Review / AI review gate`;
   renaming the calling job changes the prefix. Bind the required check to
   GitHub Actions where supported.

Keep human merge control and ordinary candidate CI. The workflow publishes
`COMMENT` reviews, not GitHub approvals or `REQUEST_CHANGES` reviews. A passing
**review gate** is not permission to merge, and the reviewer does not replace
your test workflow.

The final gate waits for the complete Engine, including gh-aw's concluding
jobs. Every mandatory review stage must succeed, publication must apply the
review, and the structured **review verdict** must be `approved`. Failure,
cancellation, skipping, or missing required evidence fails the gate.

## Drafts, changes, and recovery

Drafts do not run inference or publish a verdict; their gate cannot pass.
With the lifecycle events and cancellation in the
[caller example](workflow-setup.md#example), marking a PR ready starts a
review, a new head replaces older work, and conversion to draft cancels an
active review.

Each run reviews its event's fixed change independently. Publication does not
recheck the PR's current open/draft/base/head state. To review a different head,
trigger a new supported PR event rather than rerunning the old event.

- **A completed review needs changes:** address or discuss the findings.
  Re-running only the gate cannot change a `needs-change` verdict.
- **An execution-policy warning or block:** check the policies applying to your
  caller workflow and follow
  [the event-policy setup](workflow-setup.md#allow-the-pull_request_target-event).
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
