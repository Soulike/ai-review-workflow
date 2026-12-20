---
name: App AI review (Tavily MCP)

on:
  github-token: ${{ secrets.GITHUB_TOKEN }}
  needs: [prepare]
  roles: all
  workflow_call:
    inputs:
      repo:
        type: string
        required: true
      repo_owner:
        type: string
        required: true
      repo_name:
        type: string
        required: true
      pr_number:
        type: string
        required: true
      base_sha:
        type: string
        required: true
      head_sha:
        type: string
        required: true
      force-full:
        type: boolean
        default: false
      review-prompt-path:
        type: string
        default: ""
      checklists-path:
        type: string
        default: ""
      model:
        type: string
        default: auto
      reasoning-effort:
        type: string
        required: true
    secrets:
      AI_REVIEW_APP_PRIVATE_KEY:
        required: true
      TAVILY_API_KEY:
        required: true

inlined-imports: true
checkout: false

engine:
  id: copilot
  concurrency: "gh-aw-copilot-review-${{ github.run_id }}"
  model: ${{ inputs.model || 'auto' }}
  command: >-
    exec "${RUNNER_TEMP}/gh-aw/bin/copilot" --reasoning-effort "${AI_REVIEW_REASONING_EFFORT:?reasoning effort is required}"

permissions:
  actions: read
  checks: read
  contents: read
  discussions: read
  issues: read
  pull-requests: read
  security-events: read
  statuses: read
  vulnerability-alerts: read
  copilot-requests: write

imports:
  - shared/app-review-core.md
  - shared/app-review-prompt.md

# Placed in entry workflows because gh-aw v1.2.2 only imports sandbox.agent.mounts
# from shared files and requires literal ASCII identities in trusted-bots (no
# expressions). Both REST ([bot]) and GraphQL (non-[bot]) logins are listed so
# gh-aw-mcpg treats CodeQL and the Private GitHub App's own prior reviews as
# approved during incremental reviews.
sandbox:
  mcp:
    trusted-bots:
      - github-advanced-security[bot]
      - github-advanced-security
      - soulike-s-ai-reviewer[bot]
      - soulike-s-ai-reviewer

mcp-servers:
  tavily:
    type: http
    url: https://mcp.tavily.com/mcp/
    headers:
      Authorization: Bearer ${{ secrets.TAVILY_API_KEY }}
    allowed: [tavily_search, tavily_extract]

network:
  allowed: [mcp.tavily.com]
  allowed-input: true
---

Follow the imported pull-request review instructions.
