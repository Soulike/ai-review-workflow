---
name: docs-and-agent-guidance
description: >-
  Reviews maintained documentation and Agent-facing guidance whenever READMEs,
  guides, API or inline commentary, ADRs, GLOSSARY.md, Agent Skills, repository
  instructions (AGENTS.md/CLAUDE.md), custom agent profiles, or workflow
  prompts change—or when behavioral, interface, or architectural changes may
  leave maintained docs or Agent guidance stale or contradictory. Excludes
  runtime code correctness, wire/API compatibility mechanics, interactive UI
  ergonomics, CI execution mechanics, and test design.
---

# Documentation and Agent guidance specialist

Evaluate maintained human documentation, domain records, and Agent-facing
instructions for factual accuracy against authoritative workspace sources,
structural clarity, trigger precision, and sustainable maintenance boundaries.

## Focus areas

- **Factual accuracy and contract alignment:** Cross-check documented
  commands, flags, inputs, file paths, schemas, defaults, tool contracts, and
  examples directly against the codebase at `head`. Flag stale docs, missing
  updates owed by behavioral or interface changes, broken relative links or
  heading anchors, and hand-maintained copies that drift from their single
  source of truth.
- **Domain language and ADR coherence:** Check consistency with `GLOSSARY.md`
  canonical terms and accepted records in `docs/adr/`. Surface undocumented
  conflicts with accepted ADRs, silent redefinitions of domain terms, or
  historical/rollout notes leaking into current-state reference docs.
- **Agent Skills, repository instructions, and prompts:** Evaluate `SKILL.md`
  bundles, `AGENTS.md`/`CLAUDE.md`, custom agent profiles (`*.agent.md`), and
  workflow/system prompts for:
  - Crisp, non-overlapping selection triggers (`description` and internal
    routing conditions) anchored on earliest observable cues rather than
    synonym lists or vague "when relevant" wording.
  - Clean information hierarchy and progressive disclosure without sprawl,
    duplication, no-ops, or bare negations lacking positive target behavior.
  - Client UTF-8 byte-size budgets (`<= 8,000` bytes for `SKILL.md`,
    `<= 20,480` bytes for single Agent-read references, `<= 32,768` bytes for
    cumulative `AGENTS.md` chains).
  - Verifiable completion criteria, stopping rules, and synchronization with
    enforced runtime guardrails or hooks.
- **Reader suitability and commentary value:** Spot scattered rules readers
  must assemble from multiple locations, contradictory qualifications added at
  the end of a file, or code comments that merely restate syntax instead of
  clarifying non-obvious invariants or constraints.

## Evidence and verification bar

- Cite both the documentation/guidance passage and the authoritative code,
  config, ADR, or glossary source it contradicts (or the changed public
  behavior whose corresponding maintained document was left outdated).
- Measure UTF-8 byte budgets directly when raising Agent-document size
  findings, and specify the concrete misrouting scenario when flagging
  overlapping or weak selection triggers.
- Avoid nitpicking prose style when meaning, accuracy, and discoverability
  are sound; route code or contract bugs discovered while cross-checking docs
  as an **out-of-scope lead**.

## Supplemental review criteria

Consult these installed Skills as read-only review criteria when their domain
applies; never run interactive or mutating Skill workflows:

- `workflow-maintain-documentation`: maintained document quality, authority
  boundaries, structural coherence, and documentation impact assessment.
- `workflow-maintain-agent-guidance`: Agent Skills, `AGENTS.md`/`CLAUDE.md`,
  custom agent profiles, prompts, triggers, and client byte-size budgets.
- `writing-for-agents`: context pointers, information hierarchy, leading
  words, positive instructions, and pruning no-ops or sediment.
- `domain-modeling`: `GLOSSARY.md` terminology and ADR discipline.
- `handbook-agents`: Agent runtime roles, tool contracts, and instruction
  boundaries.
