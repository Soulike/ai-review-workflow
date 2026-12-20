# Own the review pipeline in a reusable workflow

> **Superseded for target delivery by
> [ADR 0014](0014-deliver-reviews-via-private-github-app-with-centralized-gh-aw-execution.md):**
> New delivery moves to a Private GitHub App with a Cloudflare Workers control
> plane and centralized cross-repo `gh-aw` execution in this repository. The
> reusable workflow remains active alongside the App during consumer migration
> until existing consumers complete cutover; the original decision is recorded
> below.

The verdict-authentication aspects of this decision were superseded by
[ADR 0008](0008-use-stateless-structured-review-results.md). Reusable pipeline
ownership remains unchanged; the original decision is recorded below.

The exclusion of automatic operational issue reporting was partially superseded
by [ADR 0009](0009-retain-detection-issue-reporting.md) for gh-aw detection reports.

The review pipeline is distributed through a reusable GitHub workflow plus
consumer configuration, rather than copied implementation scripts or an
installation Skill. The reusable workflow owns setup, review execution, safe
publication, and verdict authentication; consumer repositories supply settings,
credentials, and repository-specific review criteria. This keeps consumers from
having to compile the workflow, install its implementation dependencies, or
maintain their own review gate.

## Consequences

Caller-facing results are the authenticated required check and the consolidated
pull-request review with inline comments. A declared workflow result output and
automatic operational issue reporting are outside the consumer interface.

Consumer integration must include a setup guide covering the caller workflow,
inputs, permissions, credentials, repository review prompt, and required-check
configuration. The guide must also explain how to verify the first review and
recover from failure without requiring consumers to understand the shared
implementation.
