# AI Review Workflow

Repository-aware AI pull-request reviews for consumer repositories.

## Language

**Consumer repository**: A repository whose pull requests are reviewed by this
system, including this repository when it reviews itself.
_Avoid_: Downstream repository, target repository

**Repository review configuration**: An optional declarative settings record on
a **consumer repository**'s pull-request base revision that controls whether
reviews run and overrides default review settings—such as model preferences,
**repository review prompt** location, custom **review checklists**, and
network egress allowances—without exposing execution or credential details.
_Avoid_: Consumer config, workflow inputs, repo vars

**Repository review prompt**: The **consumer repository**'s repository-wide
review criteria, distinct from the shared review criteria, **repository review
configuration**, **review checklists**, and execution, safety, publication, and
verdict rules.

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
obligations rather than re-auditing the entire pull request, unless a full
review is explicitly requested.

**Review gate**: The required status check on a pull request's reviewed commit
that reports whether a completed review's **review verdict** satisfies the
review requirement, distinct from a human pull-request approval.
