# AI Review Workflow

Repository-aware AI reviews, delivered through reusable GitHub workflows.

The shared workflow owns trusted setup, sandboxed Copilot execution, comment
publication, and a structured-result **review gate**. Inside the review job, a
single **reviewer** evaluates the **change rationale** and implementation,
selects and reads applicable built-in and optional consumer **review
checklists** on demand, independently verifies candidate findings against the
change, and publishes a single consolidated review and **review verdict**.
Consumers supply configuration, an optional **repository review prompt**, and
optional custom or disabled checklists without installing or maintaining the
implementation.

- [Set up and configure a consumer repository, including its Actions policy, checklists, and recovery](docs/consumer-setup.md)
- [Contribute to the workflow](CONTRIBUTING.md)
- [Domain language](GLOSSARY.md) and [architectural decisions](docs/adr/)

Consumers follow `main`; review Skills and reference material follow latest
upstream. There is no separate release process. High/medium findings fail the
gate; a completed review with an approved structured verdict passes. This is a
comment review, not a human approval or permission to merge.

Candidate scripts run in separate CI. A `preToolUse` hook enforces subagent MCP
tool boundaries (blocking publication and verdict tools for any helper
subagents), while non-execution of PR-provided code and non-invocation of
shell-mounted MCP wrappers remain instruction-level guardrails alongside broad
sandbox tools.

Licensed under [MIT](LICENSE).
