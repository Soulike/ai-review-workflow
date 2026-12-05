# Use a main reviewer with extensible specialist reviewers

Status: Superseded by
[ADR 0011](0011-use-single-reviewer-with-progressive-review-checklists.md).
The original specialist-reviewer decision is recorded below.

Replace the single generalist reviewer session with a **main reviewer** that
coordinates on-demand **specialist reviewers** as native Copilot CLI subagents
inside the existing single gh-aw `agent` job. The **main reviewer** establishes
holistic change understanding, evaluates the **change rationale**, selects
applicable specialists semantically, passes curated objective context (including
relevant settled pull-request discussion), independently verifies every finding
before publication, and owns the consolidated review and **review verdict**.
**Specialist reviewers** focus on deep domain inspection and return structured,
evidence-backed findings plus optional **out-of-scope leads** without publishing
directly.

The specialist pool combines a shared built-in set of orthogonal specialists
with downstream extensibility. **Consumer repositories** may supply additional
or overriding specialists strictly from the exact pull-request event's `base`
commit through an explicit workflow input, and may disable built-in specialists
by name without emptying the pool. The existing **repository review prompt**
remains the repository-wide baseline applied to both the **main reviewer** and
**specialist reviewers**.

## Considered options

- **Multi-job GitHub Actions fan-out** would give each specialist hard
  credential isolation and independent budgets, but it conflicts with gh-aw's
  single-agent compilation model, adds substantial runner cold-start latency,
  and complicates cross-job artifact transport and rerun recovery.
- **File-glob routing scripts** could pre-select specialists deterministically,
  but risks such as security, concurrency, or compatibility regressions do not
  align cleanly with file paths and would add a custom rule language. Pure
  semantic dispatch from each specialist's declared applicability boundary and
  responsibility keeps definitions minimal and adaptable.
- **Tool allowlists in specialist profiles** would hide publication tools from
  the model schema, but Copilot CLI custom-agent `tools` filters are strict
  allowlists without a built-in wildcard. Maintaining an explicit allowlist
  would force the workflow to hardcode built-in tool categories and risk
  silently dropping tools later added to the **main reviewer**. Instead,
  specialists omit `tools` to inherit all main-agent tools (including GitHub
  read access, web search, and helper subagents), and a `preToolUse` hook denies
  subagent calls to publication/verdict tools (`safeoutputs`) and recursive
  dispatch of peer review specialists.
- **Auto-loading consumer `.github/agents/`** would mix general coding or
  maintenance agents into the review pool. Keeping review specialists behind an
  explicit consumer input and clearing unrelated workspace agent folders at
  runtime preserves namespace separation.

## Consequences

- Specialist definitions remain declarative and constrained: each declares its
  applicability boundary and domain responsibility, while model selection,
  custom MCP servers, and tool lists are disallowed. The **main reviewer**
  defaults to inheriting the run's configured model and retains discretion when
  dispatching specialists; gh-aw's model-substitution check inspects only the
  main session.
- Subagent tool restrictions are communicated in shared specialist runtime
  instructions and enforced as a fail-closed fallback by the `preToolUse` hook;
  both must be updated together. Consistent with
  [ADR 0007](0007-retain-the-existing-agent-isolation-model.md), broad shell
  tools remain available for inspecting local Git objects, so hook enforcement
  governs MCP tool calls rather than creating a hard execution barrier against
  shell wrappers.
- Outcome integrity remains strict: if an applicable dispatched specialist fails
  or times out without recovery, the **main reviewer** reports an incomplete
  review rather than approving with unreviewed scope. Purely non-behavioral
  trivial changes may finish on a fast path without dispatching specialists, and
  an extreme non-trivial zero-match case falls back explicitly to the **main
  reviewer**.
- Cross-repository invocation loads built-in specialists from the workflow
  checkout and consumer specialists from the trusted consumer `base` checkout
  into an isolated runtime agent directory. Consolidated reviews keep a single
  reviewer voice while reporting per-specialist reported and adopted counts
  alongside deduplicated finding totals.
- Existing `gh-aw` and Copilot CLI minimum-version pins remain unchanged because
  the required custom-agent discovery, custom-instruction inheritance, nested
  subagent MCP inheritance, and `preToolUse` hook interception work on the
  current pinned runtime.
