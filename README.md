# AI Review Workflow

Repository-aware AI reviews, delivered through a Private GitHub App and
centralized GitHub Actions, with the legacy reusable workflow available during
migration.

The review implementation owns trusted setup, fail-closed **review memory** origin
verification, sandboxed Copilot execution, comment publication, and a
structured-result **review gate**. Inside the review job, a single **reviewer**
invokes `Soulike/knowledge-base`'s `workflow-review-pull-request` Skill as the
authoritative core review methodology, running a full `merge-base..head` review
on the initial pass (or upon reset) and stateful per-PR **incremental reviews** on
follow-up commits and same-head reruns backed by `gh-aw` comment memory
(`ai-review-state`). It evaluates the **change rationale**, macro design, and
implementation, selects and reads applicable built-in and optional additive
consumer **review checklists** on demand, independently verifies candidate and
carried-over findings against the change, and publishes a single consolidated
review and **review verdict**. Consumers supply configuration, an optional
**repository review prompt**, and optional additive custom checklists without
installing or maintaining the implementation.

- [Install the Private App on a public consumer, configure optional base-pinned settings, and require the `AI Review` gate](docs/consumer-setup.md#private-github-app)
- [Run the interactive one-time provisioning wizard](scripts/setup-app.sh)
  (`bash scripts/setup-app.sh`; for the human owner; see the
  [provisioning guide](docs/consumer-setup.md#operator-provisioning))
- [Legacy reusable-workflow setup, Actions policy, checklists, incremental reviews, and recovery](docs/consumer-setup.md#legacy-reusable-workflow)
- [App dispatch preparation and the central orchestration interface](docs/app-dispatch.md)
- [Worker operation and automated deployment](worker/README.md)
- [Contribute to the App, Worker, and legacy workflow](CONTRIBUTING.md)
- [Domain language](GLOSSARY.md) and [architectural decisions](docs/adr/)

The App requires no consumer workflow, Actions secrets, repository variables, or
`pull_request_target` policy. It is private to the owning account and currently
reviews public repositories only; private repositories are rejected fail-closed.
The fixed `AI Review` Check Run is the required gate, not the legacy caller job.
The legacy reusable workflow remains supported; disable it on a pilot before
enabling the App there to avoid duplicate reviews. Consumers follow `main`;
review Skills and reference material follow latest upstream. There is no
separate release process. Any open blocking finding
defined by `workflow-review-pull-request` (new or carried over from earlier
rounds) fails the gate; a completed review with an approved structured verdict
passes. This is a comment review, not a human approval or permission to merge.

Candidate scripts run in separate CI. Pre-agent preparation verifies PR
comment-memory origin fail-closed before agent startup; a `preToolUse` hook
enforces subagent MCP tool boundaries (blocking publication and verdict tools
for any helper subagents), while non-execution of PR-provided code,
non-invocation of shell-mounted MCP wrappers, and helper non-access to
`/tmp/gh-aw/comment-memory/` remain instruction-level guardrails alongside
broad sandbox tools.

Licensed under [MIT](LICENSE).
