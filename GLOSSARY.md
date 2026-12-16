# AI Review Workflow

The reusable workflow provides repository-aware AI reviews for consumer
repositories.

## Language

**Consumer repository**: A repository that uses the shared workflow to review
its pull requests, including the workflow repository when it reviews itself.

**Repository review prompt**: The **consumer repository**'s repository-wide
review criteria, distinct from the shared review criteria, **review
checklists**, and execution, safety, publication, and verdict rules.

**Reviewer**: The primary reviewing agent that evaluates the **change
rationale**, macro design, and implementation, selects applicable **review
checklists**, verifies findings against the change, and publishes the review
and **review verdict**.
_Avoid_: Main reviewer, coordinator

**Review checklist**: A declarative domain inspection guide with a declared
applicability boundary and verification criteria loaded on demand by the
**reviewer** during a pull-request review. Built-in checklists are encapsulated
inside the core pull-request review Skill, while a **consumer repository** may
supply additive custom checklists.
_Avoid_: Specialist reviewer, specialist profile, review lens

**Change rationale**: The accepted objective, scope, and evidence supporting why
a proposed change should be made, distinct from whether its implementation is
correct.

**Review verdict**: The assessment of a change after a completed review,
distinct from execution status and a human's approval or merge decision. A
review that was not completed has no review verdict.

**Review memory**: The **reviewer**'s per-pull-request working snapshot
carried across review rounds, holding the incremental review baseline,
open-blocker pointers, non-public reviewer decisions, verified scope and active
cross-round review obligations, verified invariants, and bounded reviewer notes
without duplicating published comment prose.

**Incremental review**: A follow-up pull-request review that builds on a prior
completed review whose base revision is unchanged and whose reviewed head is an
ancestor of the current head, focusing on the new delta, pull-request updates
since that review, open blocking findings, and any active cross-round review
obligations rather than re-auditing the entire pull request.

**Review gate**: The required check that reads a completed workflow run's review result and
reports whether it satisfies the review requirement.
