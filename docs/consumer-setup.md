# Set up AI reviews

Connect your **consumer repository** to `Soulike/ai-review-workflow` to receive
pull-request comments and a **review gate**. The workflow runs Copilot CLI on
GitHub-hosted Linux runners on GitHub.com. Consumers do not install pnpm,
implementation scripts, or a gh-aw compiler. GitHub Enterprise Server and
alternative provider credentials are outside this interface.

## Guides

Follow these guides in order for initial setup, or jump directly to the topic
you need:

1. **[Set up the caller workflow](consumer-setup/workflow-setup.md)** —
   Prerequisites (Copilot CLI access, `DEEPSEEK_API_KEY` or `TAVILY_API_KEY`
   secrets), configuring the public-repository `pull_request_target` Actions
   event policy, calling `ai-review.yml@main`, required permissions,
   threat-detection issue reporting, and a complete caller workflow example.
2. **[Configure the review](consumer-setup/configuration.md)** — Workflow
   `with` inputs (`reasoning-effort`, `model`, `review-prompt-path`,
   `reviewers-path`, `disabled-reviewers`, `network_allowed`), adding a
   **repository review prompt**, how the **main reviewer** evaluates pull
   requests and formats the review body, and extending the sandbox network
   allowlist.
3. **[Specialist reviewers](consumer-setup/specialist-reviewers.md)** — How the
   **main reviewer** dispatches, verifies, falls back, and reports **specialist
   reviewers** (coverage table and footer accounting), the nine built-in
   specialists, adding or overriding `<id>.agent.md` profiles with
   `reviewers-path`, and disabling built-ins with `disabled-reviewers`.
4. **[Verify, require the gate, and recover](consumer-setup/verification-and-recovery.md)** —
   Live verification checklist on a fresh PR, requiring the **review gate**
   check on protected branches, draft and head-change lifecycle behavior, and
   troubleshooting, reruns, and artifact recovery.

See the [domain language](../GLOSSARY.md) for canonical terms used across these
guides.
