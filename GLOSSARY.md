# AI Review Workflow

The reusable workflow provides repository-aware AI reviews for consumer
repositories.

## Language

**Consumer repository**: A repository that uses the shared workflow to review
its pull requests, including the workflow repository when it reviews itself.

**Repository review prompt**: The **consumer repository**'s repository-wide
review criteria, distinct from the shared review criteria, **specialist
reviewers**, and execution, safety, publication, and verdict rules.

**Main reviewer**: The coordinating reviewer that establishes overall
understanding and judges the **change rationale**, decides which **specialist
reviewers** to dispatch, independently verifies findings against the change, and
publishes the consolidated review and **review verdict**.

**Specialist reviewer**: A focused reviewer with a declared applicability
boundary and domain responsibility that inspects a pull request on demand and
returns evidence-backed findings to the **main reviewer** without publishing
directly. A specialist reviewer may be built into the shared workflow or
supplied by a **consumer repository**.

**Out-of-scope lead**: A suspected issue outside a **specialist reviewer**'s
assigned responsibility noticed during its review and passed to the **main
reviewer** for independent verification or follow-up dispatch, distinct from the
specialist's verified domain findings.

**Change rationale**: The accepted objective, scope, and evidence supporting why
a proposed change should be made, distinct from whether its implementation is
correct.

**Review verdict**: The assessment of a change after a completed review,
distinct from execution status and a human's approval or merge decision. A
review that was not completed has no review verdict.

**Review memory**: The **main reviewer**'s per-pull-request working snapshot
carried across review rounds, holding the incremental review baseline,
open-blocker pointers, non-public reviewer decisions, verified invariants, and
bounded reviewer notes without duplicating published comment prose.

**Incremental review**: A follow-up pull-request review that builds on a prior
completed review whose base revision is unchanged and whose reviewed head is an
ancestor of the current head, focusing on the new delta, pull-request updates
since that review, and open blocking findings rather than re-auditing the
entire pull request.

**Review gate**: The required check that reads a completed workflow run's review result and
reports whether it satisfies the review requirement.
