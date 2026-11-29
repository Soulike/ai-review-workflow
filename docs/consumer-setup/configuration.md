# Configure the review

Customize how `Soulike/ai-review-workflow` evaluates pull requests in your
**consumer repository** using workflow `with` inputs, a **repository review
prompt**, **specialist reviewers**, and sandbox network allowlist additions.

See the [consumer setup index](../consumer-setup.md) for initial setup,
detailed specialist configuration, verification, and recovery guides.

## Workflow inputs

Pass settings through the calling job's `with` mapping. Repository variables
are optional: a value can be a literal, such as `reasoning-effort: high`, or an
expression, such as `reasoning-effort: ${{ vars.REVIEW_EFFORT }}`. If you choose
variables, create them under **Settings → Secrets and variables → Actions →
Variables**. Their names are yours; the input names below are fixed. An unset
variable does not supply a valid required reasoning effort.

| Input                | Contract                                                                                                                                                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reasoning-effort`   | Required (`string`): `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Empty, whitespace-padded, and unsupported values fail before inference; the model must support the effort.                                                |
| `model`              | Optional (`string`); defaults to `auto` (delegates model choice). Support depends on runtime and account; gh-aw may resolve aliases, and main-session substitution fails the review. Specialists inherit the run's model by default.          |
| `review-prompt-path` | Optional (`string`); defaults to `""`. Base-commit relative `.md`/`.markdown` path applied to both the **main reviewer** and all **specialist reviewers**. See [criteria](#repository-review-criteria).                                       |
| `reviewers-path`     | Optional (`string`); defaults to `""`. Base-commit relative directory of `<id>.agent.md` **specialist reviewer** profiles. Empty uses built-ins only. See [add or override specialists](specialist-reviewers.md#add-or-override-specialists). |
| `disabled-reviewers` | Optional (`string`); defaults to `""`. Comma-separated built-in specialist IDs to disable. Fails closed on invalid entries or an empty active pool. See [disable built-in specialists](specialist-reviewers.md#disable-built-in-specialists). |
| `network_allowed`    | Optional (`string`); defaults to `""`. Comma-separated domains or gh-aw ecosystem identifiers added to the default allowlist. See [extra network access](#extra-network-access).                                                              |

## Repository review criteria

To extend shared criteria, commit a Markdown prompt such as
`docs/review-criteria.md` and pass its path as `review-prompt-path`. The path
must name a readable `.md` or `.markdown` file resolving within the repository
(absolute paths, directories, and escaping paths or symlinks fail setup). This
**repository review prompt** remains the repository-wide baseline applied to
both the **main reviewer** and every **specialist reviewer**. Describe
project-specific responsibilities, conventions, and evidence. Do not repeat the
output format or ask reviewers to run candidate tests, modify code, or merge.

Applicable repository instructions, the **repository review prompt**, and any
consumer **specialist reviewers** come from the exact PR event's **base**
commit, not the proposed head. Land a new or updated prompt or specialist
profile on the base branch before relying on it; changes introduced in a PR's
`head` cannot judge that same PR. Shared review Skills and reference material
follow their latest upstream versions.

The **main reviewer** treats the complete pull request as its review subject. It
first forms a provisional, descriptive account from the trusted base, exact
diff, complete affected responsibility, and base contracts, then reconciles that
account with the PR description, linked material, comments, earlier reviews, and
check results. Those materials can supply valid intent, decisions, and evidence,
but neither confidence nor repetition establishes correctness. The **main
reviewer** checks material claims in proportion to their impact and judges the
**change rationale** separately from its implementation. When no authoritative
specification exists, it uses the narrowest goal supported by the repository and
change unless material ambiguity prevents a complete review. Finding severity
follows plausible impact, reachability, and affected contracts rather than the
confidence, repetition, or tone of PR prose, specialists, or earlier reviews.

Installed review Skills and reference material remain a supplemental read-only
review library. Both the **main reviewer** and **specialist reviewers** apply
matching installed Skills as review criteria without starting interactive or
mutating workflows; repository criteria add project-specific standards without
owning or replacing the workflow's execution, safety, publication, or verdict
contract.

The shared
[review instructions](../../.github/workflows/shared/review-prompt.md#review-style-and-layout)
keep inline comments and the consolidated review body in a single, coherent
reviewer voice without per-comment specialist attribution tags. Each review
body starts with a verdict-specific heading, followed by a concise colleague-style
summary of the **change rationale** and implementation (plus clear pointers or
callouts for blockers or suggestions), any structured body-only findings, a
compact footer summary line (reviewed commit, model, non-zero deduplicated
finding summary or `none`, and human-approval reminder), and a collapsible
`<details>` coverage table when specialists ran. See
[review output and specialist accounting](specialist-reviewers.md#review-output-and-specialist-accounting)
for the footer format and specialist counting rules. Summaries and inline
comments use the main language of the PR description, with English as the
fallback; wording varies with the change.

For how the **main reviewer** dispatches and verifies specialists, the nine
built-in specialists, and `reviewers-path` / `disabled-reviewers` rules, see the
[specialist reviewers guide](specialist-reviewers.md).

## Extra network access

The default sandbox allowlist includes gh-aw's `github` domain group (including
GitHub documentation and raw file hosts) plus the active search backend host:
`api.deepseek.com` when using DeepSeek Web MCP, or `mcp.tavily.com` when using
Tavily MCP. Pass `network_allowed` to add other sources. For example,
`node,python,docs.example.com` adds the Node and Python ecosystems plus a
project-specific documentation host.

Entries are comma-separated; domains also allow their subdomains. Additions are
combined with the defaults, not substituted for them. Use trusted caller
configuration or repository variables, not PR-provided content. This input
extends sandbox network access; it does not provide credentials or change GitHub
permissions. See gh-aw's [network reference](https://github.github.com/gh-aw/reference/network/#caller-extensible-allowlist-networkallowed-input)
for supported ecosystem identifiers and domain syntax.
