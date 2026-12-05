# AI Review Workflow

Repository-aware AI reviews, delivered through reusable GitHub workflows.

The shared workflow owns trusted setup, sandboxed Copilot execution, comment
publication, per-PR **review memory** for stateful **incremental reviews**, and
a structured-result **review gate**. Inside the review job, a **main reviewer**
evaluates the **change rationale**, semantically dispatches built-in and
optional consumer **specialist reviewers**, independently verifies candidate
and carried-over findings against current code, updates **review memory**, and
publishes a single consolidated review and **review verdict**. Consumers supply
configuration, an optional **repository review prompt**, and optional custom or
disabled specialists without installing or maintaining the implementation.

- [Set up and configure a consumer repository, including its Actions policy, specialists, and recovery](docs/consumer-setup.md)
- [Contribute to the workflow](CONTRIBUTING.md)
- [Domain language](GLOSSARY.md) and [architectural decisions](docs/adr/)

Consumers follow `main`; review Skills and reference material follow latest
upstream. There is no separate release process. Open `high`/`medium` findings
(new or carried over) fail the gate; a completed review with an approved
structured verdict passes. This is a comment review, not a human approval or
permission to merge.

Candidate scripts run in separate CI. Pre-agent preparation verifies PR
comment-memory origin via the GitHub API and fails closed before agent startup
if any untrusted comment carries a memory block. A `preToolUse` hook enforces
subagent MCP tool boundaries (blocking publication tools and recursive
peer-specialist dispatch), while non-execution of PR-provided code,
non-invocation of shell-mounted MCP wrappers, and barring specialists from
reading or writing `/tmp/gh-aw/comment-memory/` remain instruction-level
guardrails alongside broad sandbox tools.

Licensed under [MIT](LICENSE).
