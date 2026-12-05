# Multi-agent specialists vs. structured single-agent AI code review, 2026-12-05

## Question

In LLM and agentic pull-request code review workflows, what do authoritative
first-party engineering systems and primary empirical studies establish about
the tradeoff among three architectures?

1. **Multi-agent parallel specialist reviewers:** a coordinating **main
   reviewer** dispatches N domain-specific **specialist reviewers** in parallel
   against the same PR diff, then independently verifies and synthesizes their
   findings.
2. **Single-agent structured checklist / multi-pass review:** one reviewer
   session shares a single KV cache and applies progressive-disclosure
   checklists, scoped rules, or structured review passes to prevent omissions.
3. **Hybrid production patterns:** deterministic static/data-gathering steps
   plus a single diff-anchored agent; cheap-model parallel passes plus a strong
   verifier; or a single primary reviewer that invokes strictly scoped,
   on-demand subagents only for isolated deep dives.

Specifically, this note examines when parallelization improves recall or
precision versus when shared-context overlap, isolated KV caches,
over-dispatching, and coordination overhead inflate cost or degrade quality;
how production first-party AI code reviewers bound false positives and token
spend; how long-context degradation interacts with prompt caching and
progressive disclosure; and what empirical inspection research establishes about
checklists versus multi-perspective review.

**Evidence boundary.** This note relies exclusively on primary sources:
first-party engineering documentation and posts, official open-source plugin
and workflow source code, official API pricing and caching specifications, and
peer-reviewed or primary arXiv empirical studies. Each theme separates what the
cited sources directly establish (`**Source conclusion.**`) from the
engineering inference for this repository (`**Workflow inference.**`). None of
the external studies evaluated `Soulike/ai-review-workflow` running inside
`gh-aw` on `gpt-6.1-sol` with `knowledge-base` plugins and consumer
customization; architectural changes therefore still require paired
repository-level evaluation before adoption.

## Repository baseline and observed failure mode

[ADR 0010](../adr/0010-use-main-and-specialist-reviewers.md) replaced the
workflow's original single generalist reviewer with a coordinating reviewer
that semantically dispatched up to nine built-in specialist profiles
(historical `reviewers/` directory, plus optional **consumer repository**
overrides) in parallel as native Copilot CLI subagents inside the single
`gh-aw` `agent` job. Both the coordinator and every dispatched specialist
inherited the run's configured model by default, read the same **repository
review prompt**, and dynamically loaded installed review Skills from
`knowledge-base`, `modern-web-guidance`, and `mattpocock-skills`
([`review-core.md`](../../.github/workflows/shared/review-core.md),
[`review-prompt.md`](../../.github/workflows/shared/review-prompt.md),
historical `scripts/lib/reviewers.ts`). To accommodate concurrent cold cache
starts from parallel specialists, `review-core.md` also raised
`max-turn-cache-misses` to `15`.

Verified production telemetry from `Soulike/ai-review-workflow`—all measured on
`gpt-6.1-sol`, Copilot CLI `1.0.103`, AWF `v0.29.11`, and
`--reasoning-effort xhigh`—shows a step-function rise in AI Credits (AIC) after
ADR 0010:

| Architecture                     | PR (Actions run)       | PR size                           | Total AIC | Uncached input | Output | Notable behavior                                                                             |
| -------------------------------- | ---------------------- | --------------------------------- | --------: | -------------: | -----: | -------------------------------------------------------------------------------------------- |
| Pre-ADR-0010 single reviewer     | PR #38 (`45013555753`) | Small                             |      69.4 |           153K |   9.3K | Single session                                                                               |
| Pre-ADR-0010 single reviewer     | PR #37 (`45000157843`) | Medium                            |     112.5 |           205K |  14.6K | Single session                                                                               |
| Pre-ADR-0010 single reviewer     | PR #45 (`46236506417`) | `+4169/-301`, 36 files            |     150.2 |           232K |  15.8K | Larger diff than PR #52                                                                      |
| Post-ADR-0010 main + specialists | PR #50 (`47473506549`) | `+14/-10`, 3 files                |     222.4 |           590K |  48.6K | 3.2× small single-reviewer cost                                                              |
| Post-ADR-0010 main + specialists | PR #48 (`46240107336`) | `+640/-510`, 7 files (docs split) |     351.9 |           831K |  84.4K | 6 specialists dispatched; 5 of 6 had 0 adopted findings (1 rejected FP); 1 low finding total |
| Post-ADR-0010 main + specialists | PR #49 (`46247893286`) | 9 files (review layout/docs)      |     363.7 |           883K |  80.5K | 6 specialists dispatched on each of 3 pushes                                                 |
| Post-ADR-0010 main + specialists | PR #52 (`47489479270`) | `+3323/-1038`, 22 files           |  1,020.34 |          2.06M | 171.2K | Hit AWF default `max_ai_credits: 1000` (HTTP 403) across 278 requests                        |

PR #52 exposed four interacting cost amplifiers in the current design:

1. **Broad parallel fan-out at full model tier:** The **main reviewer**
   dispatched 8 of 9 built-in specialists in parallel (`MAIN` = 265.3 AIC; 8
   specialists = 66.2–120.7 AIC each), totaling 38.98M input tokens (2.06M
   uncached, 36.91M cache reads) and 171.2K output tokens across 278 requests.
2. **Duplicated comprehension and reference loading across isolated sessions:**
   Across the 9 isolated contexts, the run performed 97 Skill invocations and
   ~3.08 MB (44.2% of all tool-result bytes) of repeated reads of the same
   `knowledge-base` handbooks, ~2.41 MB (34.6%) of repeated `git diff` /
   `git show` reads, and 501 KB (48 fetches) of repeated `deepseek_fetch` calls
   for identical `gh-aw` v1.2.2 files.
3. **Low yield per dispatched specialist on moderate changes:** On PR #48, 5 of
   6 dispatched specialists produced zero adopted findings while consuming
   roughly 3× the budget of a pre-ADR-0010 medium PR review. On PR #49, 6
   specialists ran again on every push.
4. **Main-session long-context tier crossover:** `MAIN` itself crossed 272K
   input tokens at turn 35—before even reading most specialist outputs—driven
   by its own 481 KB of `knowledge-base` reads plus ongoing diff and web
   fetches, and then spent 17 turns in the 2× long-context pricing tier
   (139.2 AIC), showing that unpruned context accumulation inside one session
   creates a second cost cliff.

## What the sources establish

### Multi-agent coordination helps decomposable parallel search, but degrades efficiency on shared-context, tool-heavy, and already-capable tasks

**Source conclusion.** Anthropic's architectural guidance recommends starting
with the simplest design—often a single augmented LLM—and adding multi-step or
multi-agent complexity only when evaluation demonstrates a concrete shortfall
([Building Effective AI Agents](https://www.anthropic.com/research/building-effective-agents),
Dec 19, 2024). In Anthropic's production postmortem of its Research system
([How we built our multi-agent research system](https://www.anthropic.com/research/multi-agent-research-system),
Jun 13, 2025), an Opus 4 orchestrator with Sonnet 4 subagents outperformed
single-agent Opus 4 by 90.2% on breadth-first internal research evaluations,
and token usage alone explained 80% of variance on BrowseComp (95% jointly with
tool calls and model choice). Crucially, Anthropic reported that single agents
consume ~4× more tokens than chat while multi-agent systems consume ~15× more
tokens than chat, observed early over-dispatching (spawning 50 subagents and
duplicating searches), and warned explicitly that domains requiring all agents
to share the same context or coordinate tightly across dependencies—including
most coding tasks—are a poor fit for multi-agent systems.

**Source conclusion.** OpenAI's official agent design guide similarly advises
maximizing a single agent's capabilities first using tools and reusable prompt
templates, splitting into multiple agents only when prompts accumulate complex
branching logic or overlapping tools degrade single-agent reliability
([A practical guide to building agents](https://openai.com/business/guides-and-resources/a-practical-guide-to-building-ai-agents/),
Jan 15, 2026).

**Source conclusion.** Kim et al. (Google Research, DeepMind, and MIT)
evaluated 260 controlled configurations across 6 agentic benchmarks
(BrowseComp-Plus, Finance-Agent, PlanCraft, WorkBench, SWE-bench Verified,
Terminal-Bench), 5 architectures (Single-Agent and Independent, Centralized,
Decentralized, and Hybrid multi-agent), and 3 model families (OpenAI, Google,
Anthropic), standardizing tools, prompts, and compute ([Towards a Science of
Scaling Agent Systems](https://arxiv.org/abs/2512.08296), `arXiv:2512.08296v3`,
Dec 9, 2025; rev. Apr 8, 2026). Their regression model (cross-validated R² =
0.373; 0.413 with a task-grounded capability index; 87% best-architecture
prediction on held-out configs) established three structural laws:

- **Capability ceiling (β = -0.236, p = 0.004):** Once single-agent
  baseline performance exceeds ~45% accuracy, adding agents yields diminishing
  or negative returns because coordination costs outweigh headroom. On
  SWE-bench Verified (Table 16, n = 20 per cell), weaker models gained from
  multi-agent setups (`gpt-5-nano`: 5% Single vs. 35% Centralized;
  `gemini-2.0-flash`: 15% Single vs. 40% Independent), whereas strong frontier
  models generally performed best or tied as a single agent (`claude-sonnet-4`:
  70% Single vs. 50% Centralized / 30% Independent; `claude-sonnet-4-5`: 75%
  Single vs. 70% Centralized; `gemini-2.5-pro`: 70% Single vs. 55% Centralized;
  `gemini-3-flash`: 80% Single vs. 75% Centralized; `gpt-5`: 65% Single vs. 60%
  Centralized / 70% Decentralized).
- **Tool-coordination trade-off (β = -0.096, p = 0.002) and overhead:**
  Tool-heavy environments incur severe multi-agent efficiency penalties
  (efficiency E_c = 0.466 for single-agent vs. 0.074–0.234 for multi-agent, a
  2–6× penalty). Relative to single-agent baselines, multi-agent architectures
  incurred communication overhead of +58% (Independent), +263% (Decentralized),
  +285% (Centralized), and +515% (Hybrid). While decomposable financial
  reasoning gained up to +80.8% under Centralized coordination, sequential
  planning degraded by -39% to -70% across all multi-agent variants.
- **Error amplification:** Independent parallel agents without a central
  verifier amplified trace-level errors 17.2×, while centralized verification
  bottlenecks contained amplification to 4.4×.

**Source conclusion.** Cemri et al. (UC Berkeley) analyzed 1,642 execution
traces across 7 open-source multi-agent frameworks (ChatDev, MetaGPT,
HyperAgent, AppWorld, AG2, Magentic-One, OpenManus) and built the Multi-Agent
System Failure Taxonomy (MAST, human inter-annotator agreement κ = 0.88)
([Why Do Multi-Agent LLM Systems Fail?](https://arxiv.org/abs/2503.13657),
`arXiv:2503.13657v3`, Mar 17, 2025; rev. Oct 26, 2025). Multi-agent frameworks
exhibited 41%–86.7% task failure rates across 14 modes in 3 categories: system
design issues (including step repetition 15.7%, unrecognized termination 12.4%,
disobeyed task specification 11.8%, context loss 2.8%), inter-agent
misalignment (task derailment 7.4%, proceeding on wrong assumptions 6.8%,
ignoring peer input 1.9%, withholding crucial information 0.85%), and task
verification failures (incorrect verification 9.1%, incomplete verification
8.2%, premature termination 6.2%). The authors concluded that many failures
arise from inter-agent interaction dynamics rather than individual model limits
and cannot be solved by prompt tweaks alone.

**Workflow inference.** Reviewing one pull request is not an embarrassingly
parallel breadth-first web search across disjoint sources: every specialist
must inspect the same diff, surrounding codebase contracts, repository
instructions, and shared handbooks. Dispatching 6–8 independent subagents on a
high-capability reasoning model (`gpt-6.1-sol` at `xhigh`) sits squarely in the
shared-context, tool-heavy, high-baseline regime where Kim et al. predict high
overhead and diminishing or negative marginal return, and where MAST predicts
step repetition and coordination failure surface.

### Empirical code-review benchmarks show both sides: specialist fan-out inflates tokens without clear gains, yet large PRs suffer single-pass recall collapse

**Source conclusion.** Ren et al. introduced **Hydra-Reviewer**, an 18-agent
system where each specialist focuses on one of 18 code-quality dimensions and
an aggregator summarizes findings, reporting higher topical breadth (averaging
7.8 review dimensions per patch) and higher BLEU (8.20 vs. 7.85 for
DeepSeek-V3) than unguided baselines ([Hydra-Reviewer, FSE 2026 Journal-First
abstract](https://conf.researchr.org/details/fse-2026/fse-2026-journal-first/40/Hydra-Reviewer-A-holistic-multi-agent-system-for-automatic-code-review-comment-gener)).
However, Li, Dam, and Ahmed subsequently ran a controlled head-to-head
comparison of multi-agent versus single-agent code review using the same
backbone (`GPT-4o-mini`, temperature 0) across Review Comment Generation (RCG)
and Code Refinement (CR) ([When Single Agent Is Enough: Rethinking Multi-Agent
Systems for Automated Code Review](https://arxiv.org/abs/2611.23283),
`arXiv:2611.23283v1`, Oct 24, 2026):

- Merging Hydra-Reviewer's 18 dimension prompts into a single structured prompt
  (`C-ChatGPT`) **outperformed** the 18-agent `Hydra Reviewer` on Conciseness
  (7.42 vs. 6.28), Clarity (8.68 vs. 7.97), Relevance (8.72 vs. 8.27), Accurate
  comments (55.8% vs. 48.6%), and Valid comments (94.7% vs. 89.3%), and
  produced significantly fewer defects in 14 of 18 dimensions during CR—while
  consuming **29.3× fewer tokens** on RCG (mean 1,610 vs. 47,222 tokens) and
  **29.0× fewer tokens** on CR (1,645 vs. 47,627).
- Comparing tool-using ReAct agents (`SA-ReAct` vs. `MA-ReAct`), `SA-ReAct`
  achieved higher Validity (97.8% vs. 79.6%), Clarity (8.61 vs. 8.22), and
  Relevance (8.56 vs. 8.23) with **9.6× fewer tokens** on RCG (3,667 vs. 35,031
  tokens) and fewer tool calls (2.35 vs. 3.95), though `MA-ReAct` achieved a
  higher strict Accuracy rate (74.9% vs. 63.6%, with `SA-ReAct` higher on
  combined accurate + partially accurate: 89.3% vs. 85.9%).
- **Scope limits stated by the authors:** Java patches only, one small backbone
  (`GPT-4o-mini`), and reference-free LLM-as-a-judge evaluation rather than
  execution-verified PR defects.

**Source conclusion (counter-pressure on single-pass recall).** Two large-scale
PR benchmarks document real single-pass blind spots that motivate multi-pass or
decomposed designs on large changes:

- **CodeReviewBench** (Zhang et al., [CodeReviewBench: An Automated Benchmark
  for Evaluating the Software Factory](https://arxiv.org/abs/2611.26942),
  `arXiv:2611.26942v1`, Nov 20, 2026) mined revealed developer preferences
  across 500K+ judged GitHub PRs (160K+ quality-filtered scorable pairs) and 18
  production AI review tools, validated against an offline gold-set benchmark
  (precision rank correlation ρ = 0.69, p = 0.019). PR size was the
  strongest predictor of review quality: **F1 fell 27.7 percentage points**
  from small PRs (≤50 lines, F1 = 62.5%) to extra-large PRs (≥1,000 lines, F1 =
  34.8%), driven almost entirely by **recall collapse (59.9% → 26.0%)**, while
  precision declined only modestly (66.9% → 56.7%). The degradation was uniform
  across all evaluated tools, and longer review latency did not predict higher
  quality (ρ = 0.38, p = 0.06).
- **SWR-Bench** (Zeng et al., [SWR-Bench: Assessing LLM Performance in
  Real-World Code Review Comment Generation](https://arxiv.org/abs/2509.01494),
  `arXiv:2509.01494v2`, Sep 1, 2025; rev. Jun 5, 2026) evaluated LLMs and ACR
  tools across 1,000 full-repository GitHub PRs using objective fact-matching
  against verified ground-truth change-points (~90% human agreement). Single
  passes showed substantial stochasticity, missing different defects across
  runs. Aggregating n independent passes (`Multi-Review` / `Self-Agg`) raised
  `Gemini-2.5-Flash` recall by +118.83% (to 30.44%) and F1 by +43.67% (to
  21.91%) at n = 10, while **5 cheap passes of `Gemini-2.5-Flash`** (F1 =
  20.48%, `$0.00368`/PR) beat a **single pass of `Gemini-2.5-Pro`** (F1 =
  19.38%, `$0.00586`/PR), with diminishing returns past n = 5 and false
  positives remaining the binding constraint on precision.

**Workflow inference.** Both halves of the empirical evidence must be held
together. Splitting one PR across N full-priced domain-specialist agents
running identical heavy tool loops is empirically wasteful—merging structured
dimensions into one reviewer often matches or beats specialist fan-out at
10–29× lower token cost. At the same time, single-pass recall genuinely
collapses on extra-large (≥1,000-line) PRs, and single passes are stochastic.
When extra recall budget is justified on large or high-risk PRs, primary
evidence points toward structured multi-pass coverage, diff-chunking, or
cheaper parallel candidate passes paired with verification—not 8 full-model
general-purpose specialist sessions re-reading the same repository and
handbooks.

### Production first-party AI code reviewers converge on diff-anchored loops, tiered depth, deterministic pre-filters, and explicit verification

**Source conclusion.** First-party production systems diverge sharply from
uniform N-specialist full-model fan-out, and those that do use multi-agent
pipelines constrain model tiers, depth levels, and trigger frequency
aggressively:

- **Anthropic Claude Code — open-source plugin vs. managed Code Review.**
  - The official open-source plugin
    [`code-review.md`](https://github.com/anthropics/claude-plugins-official/blob/0222014ee4c005916dd3662a736fa3d0409b89ab/plugins/code-review/commands/code-review.md)
    (in `anthropics/claude-plugins-official`) uses strict **model tiering and
    narrow scope**: a `Haiku` eligibility gate (skipping closed, draft,
    trivial, or already-reviewed PRs), a `Haiku` `CLAUDE.md` path finder, a
    `Sonnet` summarizer, **4** parallel finders (2 `Sonnet` `CLAUDE.md`
    compliance auditors + 2 `Opus` bug finders, one restricted strictly to the
    diff), and per-issue parallel verification subagents (`Opus` for bugs,
    `Sonnet` for `CLAUDE.md`) that filter out unvalidated candidates. It
    explicitly bans style, linter, and general code-quality comments unless
    codified in `CLAUDE.md`. Its interactive sibling
    [`pr-review-toolkit`](https://github.com/anthropics/claude-plugins-official/blob/0222014ee4c005916dd3662a736fa3d0409b89ab/plugins/pr-review-toolkit/commands/review-pr.md)
    routes 6 aspect subagents conditionally by changed file category and
    defaults to sequential interactive execution.
  - Anthropic's managed **Code Review** runs a 4-stage multi-agent pipeline on
    Anthropic infrastructure (parallel Find → adversarial Verify → deduplicate
    & Rank → Post), without executing code and reading `REVIEW.md` strictly
    from the base/default branch
    ([Code Review docs](https://code.claude.com/docs/en/code-review)). In its
    March 9, 2026 research preview announcement
    ([Bringing Code Review to Claude Code](https://claude.com/resources/articles/code-review)),
    Anthropic reported raising substantive PR comments internally from 16% to
    54% (84% of PRs >1,000 lines, averaging 7.5 issues; 31% of PRs <50 lines,
    averaging 0.5 issues; <1% marked incorrect)—but explicitly disclosed that
    this depth averaged **$15–$25 per PR and ~20 minutes**. By general
    availability on October 15, 2026
    ([Code Review is now generally available](https://claude.com/resources/articles/code-review-is-now-generally-available),
    [Code Review costs and usage](https://code.claude.com/docs/en/code-review-costs.md)),
    customer feedback for quieter, right-sized, faster reviews drove a ~3×
    speedup (6–10 minutes), explicit **Quick / Standard / Deep** per-repo
    review levels, push-frequency controls (once at PR creation vs. every
    push), and organization spend caps.
- **Cursor Bugbot.** Launched in July 2025 with **8 parallel passes using
  randomized diff ordering**, majority voting (discarding single-pass
  findings), category filtering, a validator model, and cross-run deduplication
  ([Building a better Bugbot](https://cursor.com/blog/building-bugbot), Jan 15,
  2026). Cursor reported its **largest quality gains** in Fall 2025 when it
  switched Bugbot from fixed parallel passes to a **fully agentic design** that
  reasons over the diff, invokes tools, and pulls context dynamically via
  [dynamic context discovery](https://cursor.com/blog/dynamic-context-discovery)
  (Jan 6, 2026)—lifting resolution rate from 52% to >70% and bugs flagged per
  run from 0.4 to 0.7 across 11 versions (40 experiments). In June 2026,
  harness and model improvements made Bugbot >3× faster (90% under 3 minutes),
  22% cheaper, and 10% higher in bugs found, while adding incremental
  since-last-review diff mode for push updates
  ([Bugbot updates](https://cursor.com/blog/bugbot-updates-june-2026), Jun 10,
  2026).
- **GitHub Copilot Code Review and `gh-aw`.** Copilot Code Review runs an
  agentic tool-calling loop on GitHub Actions
  ([GitHub Changelog](https://github.blog/changelog/2026-03-05-copilot-code-review-now-runs-on-an-agentic-architecture/),
  Mar 5, 2026), paired separately with deterministic **GitHub Code Quality**
  (CodeQL rules and test-coverage metrics)
  ([GitHub Docs](https://docs.github.com/copilot/code-review)), path-scoped
  `.github/instructions/**/*.instructions.md` files, `.github/skills`, and
  configurable **Low / Medium** effort levels
  ([GitHub Changelog](https://github.blog/changelog/2026-06-02-shape-copilot-code-review-around-your-team/),
  Jun 2, 2026;
  [Jun 25, 2026](https://github.blog/changelog/2026-06-25-copilot-code-review-analysis-depth-and-efficiency-updates/)).
  Two first-party GitHub engineering studies directly quantify cost levers:
  - Migrating Copilot Code Review to shared Unix tools (`grep`, `glob`, `view`)
    initially raised cost and lowered quality because coding-assistant tool
    instructions induced a broad repository-browsing loop. Rewriting tool
    guidance around a diff-anchored reviewer workflow (_ask, narrow with
    `grep`/`glob`, read exact lines with `view`, decide_) yielded **~20% lower
    average review cost** at maintained quality; GitHub noted that _"a tool
    result is not a disposable printout; for an agent, it's extra tokens that
    stay in the context window"_
    ([Better tools made Copilot code review worse](https://github.blog/ai-and-ml/github-copilot/better-tools-made-copilot-code-review-worse-heres-how-we-actually-improved-it/),
    Jul 10, 2026).
  - Instrumenting production `gh-aw` workflows, Cox and Kiefer showed that
    unused GitHub MCP tool schemas add **10–15 KB per turn** (40 tools when
    only 2 are called), moving deterministic data-gathering to pre-agentic CLI
    steps cut Effective Tokens by **62%** (`Auto-Triage Issues`, 109 runs),
    adding a deterministic relevance gate cut Effective Tokens by **43%**
    (`Security Guard` on `gh-aw-firewall`), and pruning MCP tools plus model
    tiering cut Effective Tokens by **59%** (`Smoke Claude`)
    ([Improving token efficiency in GitHub Agentic Workflows](https://github.blog/ai-and-ml/github-copilot/improving-token-efficiency-in-github-agentic-workflows/),
    May 7, 2026; see also `gh-aw`'s
    [Cost Management](https://github.com/github/gh-aw/blob/530b1040443d2f78e59941bc3c01d951f53f8ac4/docs/src/content/docs/reference/cost-management.md)
    and
    [DeterministicOps](https://github.com/github/gh-aw/blob/530b1040443d2f78e59941bc3c01d951f53f8ac4/docs/src/content/docs/patterns/deterministic-ops.md)
    docs). GitHub also released
    [ReviewBench](https://github.blog/ai-and-ml/github-copilot/reviewbench-an-open-benchmark-for-ai-code-review/)
    (Oct 5, 2026; 219 PRs modeled on 103.9M GitHub PRs) to track offline
    precision, recall, and cost against online A/B shifts.
- **OpenAI Codex Code Review.** Runs a single headless/cloud review agent
  producing structured findings
  ([Codex SDK review cookbook](https://developers.openai.com/cookbook/examples/codex/build_code_review_with_codex_sdk),
  Oct 21, 2025) steered by concise, directory-scoped rules in `AGENTS.md`
  alongside deterministic tests and linters
  ([Custom Code Review rules for Codex](https://developers.openai.com/blog/custom-code-review-rules-for-codex),
  Jul 20, 2026). In OpenAI's evaluation suite, directory-scoped repository
  rules raised recovery of required custom findings from **58.3% to 98%** while
  testing four axes (Coverage, Restraint, Retention, Actionability); broad
  rules created noise, whereas small scoped rule sets with explicit safe paths
  kept restraint high.
- **Google AutoCommenter and Meta RADAR.** Google's **AutoCommenter**
  (Vijayvergiya et al., [arXiv:2405.13565](https://arxiv.org/abs/2405.13565),
  May 22, 2024) leaves mechanically checkable rules to static analyzers,
  filters out comments on unchanged lines (which accounted for **80%** of raw
  predictions, dropping file comment rate from 6% to 1.3%), and applies
  per-rule suppression thresholds to reach **>80% developer acceptance**.
  Meta's **RADAR** (Adams et al.,
  [arXiv:2605.30208v2](https://arxiv.org/abs/2605.30208), May 28 / rev. Jun 12,
  2026; 535K+ reviewed diffs, 331K+ landed) places deterministic eligibility
  gates, static heuristics, and an ML Diff Risk Score _ahead_ of LLM review and
  deterministic validation, routing low-risk diffs through automation (1/3 the
  revert rate and 1/50 the production-incident rate of non-RADAR diffs) so
  heavyweight review capacity is preserved for high-risk changes.

**Workflow inference.** Production first-party systems treat multi-agent depth
as an expensive, explicitly budgeted tier—never an unconditional default at
flagship reasoning cost on every push. Even Anthropic's own multi-agent reviews
either aggressively tier models (`Haiku`/`Sonnet`/`Opus` in the open-source
plugin) or explicitly charge $15–$25/PR with Quick/Standard/Deep repository
knobs. Meanwhile, `ai-review-workflow` already leaves deterministic tests to CI
([ADR 0006](../adr/0006-test-candidate-code-in-separate-ci.md)), yet under ADR
0010 still dispatched 6–8 full-tier specialists on both medium docs PRs (PR #48,
PR #49) and large PRs (PR #52). (As measured in Section 2 below, the GitHub MCP
`toolsets: [all, dependabot]` schema overhead is negligible in a single session
compared to multi-agent fan-out.)

### Prefix-based KV caching and long-context pricing cliffs penalize both isolated parallel sessions and unbounded single sessions

**Source conclusion.** Both OpenAI and Anthropic prompt caches store KV states
for an **exact, byte-identical rendered prefix** (system/developer instructions,
tool definitions, and prior conversation history); any change before a cache
breakpoint breaks reuse for everything after it
([OpenAI Prompt Caching guide](https://developers.openai.com/api/docs/guides/prompt-caching);
[Claude Prompt Caching docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)).
Official API pricing on `gpt-6.1-sol`—the exact model used in this
repository's telemetry—creates a dramatic cost asymmetry
([GPT-6.1 Sol model specification](https://developers.openai.com/api/docs/models/gpt-6.1-sol)):

| Token type on `gpt-6.1-sol` (standard ≤272K input) | Rate per 1M tokens |     Relative to cached input |
| -------------------------------------------------- | -----------------: | ---------------------------: |
| Cached input read                                  |            `$0.10` |  `1×` (5% of uncached input) |
| Uncached input                                     |            `$2.00` |                        `20×` |
| Cache write (30-min default retention)             |            `$2.50` | `25×` (1.25× uncached input) |
| Output (including reasoning tokens)                |           `$10.00` |   `100×` (5× uncached input) |

Crucially, OpenAI also applies a sharp **long-context pricing cliff**: _"API
prompts with more than 272K input tokens are priced at 2× input and cache rates
and 1.5× output for the full request"_
([GPT-6.1 Sol specification](https://developers.openai.com/api/docs/models/gpt-6.1-sol)).
Anthropic's prompt caching similarly prices 5-minute cache writes at 1.25× base
input and cache reads at 0.025×–0.10× depending on model family. `gh-aw`'s own
[Cost Management](https://github.com/github/gh-aw/blob/530b1040443d2f78e59941bc3c01d951f53f8ac4/docs/src/content/docs/reference/cost-management.md)
documentation highlights that consolidating related work into a single
invocation lets providers reuse the cached system prompt and shared context.

**Workflow inference.** The `gpt-6.1-sol` rate schedule directly explains both
failure modes measured on PR #52:

1. **Isolated parallel specialists multiply uncached input and output tokens.**
   Each specialist subagent begins with a distinct agent system prompt and
   independent trajectory, so none can reuse the **main reviewer**'s KV cache
   or one another's reads. When 9 isolated sessions each read the same
   `knowledge-base` handbooks (3.08 MB), `git diff`/`git show` outputs
   (2.41 MB), and external docs (501 KB), the workflow pays 9 cold prefixes
   (`20×` cached-read rate in observed AWF Copilot billing—`200` vs. `10`
   AIC/M with `cache_write_tokens: 0`—and up to `25×` under OpenAI's `$2.50`/M
   30-min cache-write rate) plus 9 independent `xhigh` reasoning output streams
   (`100×` cached read rate) instead of reading once and amortizing subsequent
   turns at `$0.10`/M.
2. **Unbounded single-session accumulation hits the 272K cliff.** Because
   crossing 272K doubles input/cache rates and raises output by 1.5× for the
   _entire_ request, a single reviewer that eagerly loads dozens of full
   handbook files or verbose raw diffs can still blow up cost—exactly as
   `MAIN` did across 17 turns >272K (139.2 AIC) after loading 481 KB of
   `knowledge-base` docs alongside parallel diff and web fetches. Staying
   reliably below 272K requires active context hygiene, not merely collapsing
   subagents into one bloated session.

### Long-context degradation ("context rot") is real, making progressive disclosure and scoped context hygiene essential in single-agent review

**Source conclusion.** Long context windows do not guarantee uniform attention
or recall:

- **Lost in the Middle:** Liu et al. evaluated multi-document QA and key-value
  retrieval across long-context LLMs and found a U-shaped performance curve:
  models reliably use information near the start (primacy) or end (recency) of
  the input, while accuracy degrades substantially when relevant evidence sits
  in the middle, even for explicitly long-context models
  ([Lost in the Middle: How Language Models Use Long Contexts](https://arxiv.org/abs/2307.03172),
  `arXiv:2307.03172v3`, Jul 2023 / rev. Nov 2023).
- **Context Rot:** Hong, Troynikov, and Huber (Chroma) evaluated 18 frontier
  models (including Claude 4, GPT-4.1, Gemini 2.5, and Qwen3) while holding
  task difficulty fixed and varying only input length ([Context Rot: How
  Increasing Input Tokens Impacts LLM
  Performance](https://www.trychroma.com/research/context-rot), Jul 14, 2025).
  Performance degraded non-uniformly as input tokens increased—accelerating
  markedly when semantic similarity between query and evidence was lower and
  when topically related **distractors** were present in the context window.
- **Progressive disclosure and context engineering:** Anthropic frames context
  as a finite "attention budget" constrained by n² pairwise attention and
  recommends finding the smallest set of high-signal tokens
  ([Effective context engineering for AI agents](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents),
  Sep 29, 2025). For domain expertise, Anthropic's **Agent Skills**
  architecture uses three-level progressive disclosure—startup metadata (`name`
  - `description`), on-demand `SKILL.md` body, and linked reference files read
    only when applicable—explicitly noting that _"instead of building fragmented,
    custom-designed agents for each use case, anyone can now specialize their
    agents with composable capabilities"_
    ([Equipping agents for the real world with Agent Skills](https://www.anthropic.com/research/equipping-agents-for-the-real-world-with-agent-skills),
    Oct 16, 2025). For long-horizon tasks, Anthropic contrasts three tools:
    compaction (including clearing stale tool results), structured external
    note-taking, and subagent isolation _specifically_ when deep exploration
    would pollute the parent window and can return a distilled 1,000–2,000 token
    summary. Cursor independently validated this principle: shifting MCP tool
    descriptions and long tool outputs to on-demand filesystem reads (**dynamic
    context discovery**) reduced total agent tokens by **46.9%** in A/B tests on
    MCP-calling runs while removing distracting context
    ([Dynamic context discovery](https://cursor.com/blog/dynamic-context-discovery),
    Jan 6, 2026).

**Workflow inference.** Chroma's distractor finding directly explains the
hazard of indiscriminately loading broad `knowledge-base` handbooks into a PR
review: topically related but inapplicable guidance acts as context rot and
inflates token volume toward the 272K pricing cliff. In a single-agent review,
progressive disclosure must be disciplined in _both_ directions—loading only
the narrowest Skills/reference sections triggered by the diff, using targeted
`grep`/`view` ranges rather than full-file dumps, and reserving isolated
subagents solely for genuinely heavy exploratory branches (e.g., tracing an
unfamiliar call graph across dozens of files or verifying a complex external
specification) that would otherwise pollute the main review window.

### Empirical inspection research favors concrete, operational checklists over generic checklists—and highlights comprehension as the main bottleneck

**Source conclusion.** Classic empirical software-inspection studies establish
three nuances relevant to checklist-guided versus multi-perspective review:

- **Change understanding is the primary review bottleneck:** Bacchelli and
  Bird's empirical study of modern code review at Microsoft found that
  understanding the code and change intent—not merely scanning for defects—is
  the core cognitive challenge reviewers face
  ([Expectations, Outcomes, and Challenges of Modern Code Review](https://ieeexplore.ieee.org/document/6606617),
  ICSE 2013).
- **Generic checklists fail; operational procedures succeed:** In a replicated
  experiment on software requirements inspections, Porter, Votta, and Basili
  found that **Scenario-based reading** (active, focused procedures targeting
  specific fault classes) achieved significantly higher defect detection than
  both Ad-Hoc and Checklist-Based Reading (CBR), whereas **generic checklists
  were no more effective than Ad-Hoc reading** (and group collection meetings
  added no net gain)
  ([Comparing Detection Methods for Software Requirements Inspections](https://ieeexplore.ieee.org/document/391380),
  [author copy](https://www.cs.umd.edu/~basili/publications/journals/J56.pdf),
  IEEE TSE 1995). Basili et al. showed that **Perspective-Based Reading (PBR)**
  (operational scenarios per stakeholder role) improved coverage over usual
  methods ([The Empirical Investigation of Perspective-Based Reading](https://link.springer.com/article/10.1007/BF00368702),
  [NASA NTRS record](https://ntrs.nasa.gov/citations/19990027800), Empirical
  Software Engineering 1996), while a controlled UML inspection comparison
  found individual CBR and PBR achieved nearly identical effectiveness (70% vs.
  69%) with lower cost per defect for CBR
  ([ISESE 2002](https://www.computer.org/csdl/proceedings-article/isese/2002/17960148/12OmNyQphby)).
- **Code-tailored checklists work well, but omissions stay hard:** In
  object-oriented code inspection, Dunsmore, Roper, and Wood found a
  structured, class-and-method-ordered code checklist outperformed both
  systematic abstraction and use-case reading (mean 7.30 vs. 6.17 vs. 5.74 of
  14 seeded defects) and detected defects faster, while noting that **defects
  of omission** remained the hardest defect class across all three techniques
  ([Practical Code Inspection for Object-Oriented Systems](https://www.cas.mcmaster.ca/~lawford/papers/wise01/DunsmoreRoperWood.pdf)).
- **Operationalized checklists transfer to LLMs:** In **Sphinx** (Zhang et
  al., Microsoft and University of Rochester,
  [arXiv:2601.04252](https://arxiv.org/abs/2601.04252), Jan 6, 2026),
  formulating PR review around discrete, diff-derived verification checklists
  both improved evaluation alignment over BLEU/ROUGE and lifted checklist
  coverage by up to 40% via checklist-aligned RL (`CRPO`). Together with OpenAI
  Codex's scoped `AGENTS.md` rule gains (58.3% → 98% recovery) and Li et al.'s
  finding that merging 18 quality dimensions into one single-agent prompt
  outperformed 18 separate agents, primary evidence indicates that _concrete,
  falsifiable verification criteria_—not the physical separation into N
  parallel agents—drive systematic coverage on typical PRs.

**Workflow inference.** Because change understanding is the core bottleneck
(Bacchelli & Bird), forcing 8 isolated specialist sessions to each reconstruct
understanding of the same PR multiplies the "comprehension tax" without
solving defects of omission better than a single reviewer applying concise,
concrete, diff-triggered verification lenses. Conversely, replacing specialists
with a vague, generic "check security, testing, docs, and performance" prompt
would repeat the failure mode of generic CBR in Porter et al. (1995): any
single-agent design needs operational, falsifiable lens checks (what failure
mechanism to look for, what evidence disproves it) disclosed only for domains
actually touched by the diff.

## Architectural patterns compared

The table below compares four credible architectures under this repository's
operating constraints: single `gh-aw` `agent` job, `gpt-6.1-sol` at high
reasoning effort (`$0.10`/M cached read vs. `$2.00`/M uncached input and
`$2.50`/M 30-min cache write; 2× cliff above 272K input), dynamic
`knowledge-base` plugin Skills, read-only Git inspection without candidate code
execution
([ADR 0007](../adr/0007-retain-the-existing-agent-isolation-model.md)), and
optional **consumer repository** customization.

| Dimension                              | 1. Single-agent progressive-disclosure checklist                                                                                                                                                                                                                   | 2. Hybrid: single reviewer + deterministic pre-steps + rare scoped subagents                                                                                                                                                                                                                | 3. Multi-agent: cheap-model fan-out + strong verifier                                                                                                                                                                                                                                                                                                                 | 4. Current full-model multi-specialist (ADR 0010)                                                                                                                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Recall & anti-omission**             | Strong on small–medium PRs when lenses are concrete, operational, and diff-triggered (Li et al. 2026; Codex rules). Vulnerable to recall collapse on ≥1,000-line PRs (CodeReviewBench) and middle-context drop if unpruned.                                        | Strong on small–medium PRs; mitigates large-PR recall collapse by isolating targeted deep dives (e.g., cross-module callers, external spec lookup, or chunked pass on ≥1,000-line diffs) into clean subagent windows returning distilled summaries (Anthropic context engineering).         | High candidate recall on large PRs via diverse cheap passes or narrow domain scanners (SWR-Bench `Self-Agg`; Claude `code-review` plugin); recall limited by weaker finder models on subtle cross-file logic unless strong model also scans.                                                                                                                          | High theoretical breadth across 9 domains, but empirically produced zero adopted findings in 5 of 6 specialists on PR #48 and failed outright by hitting the 1,000-AIC cap on PR #52.                                                            |
| **False-positive control**             | High when paired with the existing independent-judgment & disconfirmation pass ([2026-11-12 research](2026-11-12-independent-bias-resistant-ai-review.md)), though single session risks self-anchoring on its own initial hypothesis without an adversarial check. | High: primary reviewer verifies all leads against local Git evidence; optional independent adversarial verification pass can check blocking (`high`/`medium`) findings before publication.                                                                                                  | Requires explicit strong-model verification stage to filter cheap-finder false positives (Kim et al.: 17.2× independent error amplification vs. 4.4× centralized; Claude plugin Step 5; Bugbot validator).                                                                                                                                                            | High when main verifies every finding (e.g., rejected FP on PR #48), but verification repeats reads and pushes `MAIN` past 272K context on large PRs.                                                                                            |
| **KV-cache efficiency & cost scaling** | **Best:** One prefix, one diff read, one read per triggered handbook; subsequent turns pay `$0.10`/M (`0.05×`). Must enforce tool-result and Skill discipline to stay under the 272K 2× cliff (baseline pre-ADR-0010: 69–150 AIC).                                 | **Near-optimal:** Shared KV cache for 90%+ of runs; deterministic `pre-agent-steps` remove zero-inference Git/PR fetches (`gh-aw` -43% to -62% ET); subagent cold writes incurred _only_ when a narrow deep-dive trigger fires.                                                             | **Moderate:** Parallel finders still pay N cold KV prefixes, but lower model multiplier (0.05×–0.25× on smaller tiers such as `gpt-6.1-terra` or `Haiku`) offsets fan-out; strong verifier pays only for candidate-level checks.                                                                                                                                      | **Worst:** 1 + N full-tier cold prefixes at `$2.00`/M uncached (`$2.50`/M API cache write) + `$10`/M output, repeated handbook/diff/web reads across 9 sessions, plus `MAIN` 2× long-context surcharge (222–1,020+ AIC; 3–7× single-agent cost). |
| **Failure surface**                    | Minimal: no inter-agent coordination, no `max-turn-cache-misses` inflation, no specialist timeout/incomplete cascade, no `preToolUse` subagent guard complexity. Main risk is context rot or hitting 272K on giant diffs.                                          | Low: retains simple single-agent core and optional `preToolUse` guard if helper subagents remain allowed; deterministic pre-steps are unit-testable in CI.                                                                                                                                  | High: adds model-availability/routing coupling (note `gh-aw` model-substitution check inspects only the main session per ADR 0010, and cross-provider subagent availability varies), plus MAST inter-agent/verification failure modes.                                                                                                                                | Highest: combines specialist timeout/incomplete failure cascade, AWF cache-miss streak workarounds, `preToolUse` hook maintenance, and hard 1,000-AIC budget termination on large PRs.                                                           |
| **Fit for `ai-review-workflow`**       | High fit for `gh-aw` single `agent` job, `gpt-6.1-sol`, and Skill plugins. Requires rethinking **consumer repository** customization from `.agent.md` subagents to declarative **review checklists** or keeping `.agent.md` as opt-in.                             | **Strongest architectural fit:** aligns with `gh-aw` `DeterministicOps`, single-session `gpt-6.1-sol` caching, existing CI separation (ADR 0006), bias-resistant staged prompt, and scoped `knowledge-base` Skills—while preserving an escape hatch for huge PRs or deep-dive verification. | Partial fit: `gh-aw` supports per-subagent `model:` overrides ([`inline-sub-agents.md`](https://github.com/github/gh-aw/blob/530b1040443d2f78e59941bc3c01d951f53f8ac4/docs/src/content/docs/reference/inline-sub-agents.md)), but ADR 0010 deliberately forbade `model:` in specialist profiles and `ai-review-workflow` exposes a single `model` input to consumers. | Poor fit under default `max_ai_credits: 1000` and `gpt-6.1-sol` pricing: demonstrably breaks on 22-file PRs (PR #52) and over-spends 3× on 3–7-file PRs (PR #48, PR #50).                                                                        |

## Decision implications for this repository

The primary evidence and local telemetry do not dictate a single mandatory
implementation, but they narrow the viable design space and surface concrete
decisions that maintainers must own before modifying code or superseding
[ADR 0010](../adr/0010-use-main-and-specialist-reviewers.md).

### 1. Re-evaluating ADR 0010: concrete architectural options

- **Option A — Structured single-agent reviewer with progressive-disclosure
  checklists (supersedes ADR 0010).** Retire mandatory parallel specialist
  subagents in favor of one **reviewer** session that shares a single KV cache
  and applies explicit, diff-triggered **review checklists** (change rationale
  → applicable domain checklists → disconfirmation pass → publication). Built-in
  domain files (formerly in `reviewers/`) become lightweight, declarative
  **review checklists** loaded on demand only for domains touched by the diff
  rather than isolated subagent sessions.
  - _Tradeoff:_ Eliminates the 3–7× multi-session tax and MAST coordination
    surface immediately, but gives up independent fresh-context adversarial
    checks unless an explicit second pass or targeted subagent is retained for
    high-severity findings or ≥1,000-line PRs.
- **Option B — Hybrid single primary reviewer with deterministic pre-fetching
  and strictly bounded on-demand subagents (revises or supersedes ADR 0010).**
  Keep one primary reviewer for holistic comprehension, rationale judgment, and
  structured multi-lens inspection in a shared KV cache, while combining three
  evidence-backed mechanisms: (1) deterministic `pre-agent-steps` (preparing a
  compact diff manifest, changed-file summary, and pruned GitHub MCP toolset
  per Cox & Kiefer 2026); (2) a small, bounded budget for on-demand helper or
  deep-dive subagents _only_ when an explicit trigger holds (for example,
  ≥1,000-line PRs risking recall collapse, deep cross-module caller tracing
  that would pollute the main window, or an independent verification check on
  candidate blocking findings); and (3) hard guardrails preventing parallel
  re-reading of identical handbooks or diffs across sessions.
  - _Tradeoff:_ Directly addresses both the PR #52 cost cliff and the
    CodeReviewBench large-PR recall cliff, at the cost of retaining some
    subagent guard/hook machinery and defining clear, testable escalation
    triggers.
- **Option C — Model-tiered multi-agent fan-out (modifies ADR 0010).** Keep
  parallel specialists but lift ADR 0010's prohibition on per-specialist
  `model` selection so finders run on a cheaper/faster model tier (e.g.,
  `gpt-6.1-terra` or `small` alias) and cap dispatched specialists per PR size
  (mirroring Claude Code's `code-review` plugin and Quick/Standard/Deep tiers),
  while the **main reviewer** remains on the flagship model for rationale
  judgment and verification.
  - _Tradeoff:_ Preserves domain-specialist isolation and ADR 0010's mental
    model, but still pays cold prefix writes and repeated handbook reads across
    agents, introduces multi-model availability/routing complexity across
    consumer accounts, and cannot match a single cached session on small–medium
    PRs.

### 2. Cross-cutting cost levers and local trade-offs

Independent of the agent-topology choice, primary evidence and PR #52 telemetry
highlight four levers—two adopted and two deliberately bounded by local
repository constraints:

1. **Single-session Skill amortization (preserving Skill trigger ownership):**
   On PR #52, 97 Skill calls and 3.08 MB (44.2% of tool-result bytes) resulted
   from 9 isolated sessions repeatedly loading overlapping handbooks. Returning
   to one shared session naturally eliminates the multi-session multiplier
   (`MAIN`'s own Skill+KB reads cost 39.7 AIC; pre-ADR-0010 36-file PR #45 cost
   150.2 AIC total) without overriding or suppressing Skill trigger rules from
   `review-prompt.md`—leaving Skill invocation ownership with the Skills
   themselves ([ADR 0003](../adr/0003-follow-latest-review-skills.md)).
2. **Pre-materialized diff metadata vs. GitHub MCP toolset pruning:** Pre-agent
   deterministic collection (`gh-aw` May 2026 study) directly supports
   pre-generating a compact read-only `base..head` diff summary during
   `prepare-review.ts` (preserving the bias-resistant boundary from
   [the 2026-11-12 research note](2026-11-12-independent-bias-resistant-ai-review.md)
   by keeping PR prose out of the diff summary). By contrast, inspecting run
   `47489479270`'s `mcp-logs/tools.json` showed all MCP tool schemas combined
   totaled only 17.2 KB (~4.3K tokens)—meaning pruning `tools.github.toolsets`
   from `[all, dependabot]` in
   [`review-core.md`](../../.github/workflows/shared/review-core.md) would save
   only ~1–2 AIC in a single-agent run while risking `report_incomplete` reruns
   across varied **consumer repositories**. Keeping `[all, dependabot]` intact
   is therefore the better reliability tradeoff.
3. **Focused, on-demand diff reading:** Bounding raw diff reads (starting from
   the pre-generated stat summary, reading targeted files/hunks instead of
   dumping lockfiles or large unrelated diffs into context) improves signal
   density and naturally helps keep single-session context compact without
   hardcoding model-specific token cliffs into the review prompt.
4. **Push-frequency and effort-sizing controls:** Both Anthropic's managed Code
   Review (Quick/Standard/Deep; once-at-creation vs. every-push) and Cursor
   Bugbot (incremental since-last-review diff mode) treat full-depth re-review
   on every push (as seen on PR #49's three pushes) as a primary budget
   multiplier.

### 3. Adopted direction and remaining follow-up

Maintainer resolution of the architectural trade-offs above is recorded in
[ADR 0011](../adr/0011-use-single-reviewer-with-progressive-review-checklists.md):
supersede ADR 0010 with a single **reviewer** guided by progressive-disclosure
**review checklists** (`checklists-path` / `disabled-checklists`), a
deterministically pre-generated read-only diff summary, reviewer-judged
optional read-only helper subagents guarded by a slim `safeoutputs`-only
`preToolUse` hook, unchanged `tools.github.toolsets`, and Skill-owned trigger
autonomy.

- **Evaluation protocol after rollout:** Consistent with
  [the 2026-11-12 research note](2026-11-12-independent-bias-resistant-ai-review.md),
  GitHub's ReviewBench methodology, and Cursor's Bugbot hill-climbing practice,
  benchmark the refactored workflow on representative small, docs/medium, and
  large PRs—tracking **adopted defect recall, false-positive rate, total AIC,
  uncached input tokens, peak turn context, and cache-hit rate** rather than
  inferring quality preservation from cost reduction alone.
