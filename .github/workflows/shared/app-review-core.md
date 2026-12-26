---
env:
  AI_REVIEW_REASONING_EFFORT: ${{ inputs.reasoning-effort }}
  AI_REVIEW_TRUSTED_BOT_LOGIN: ${{ vars.AI_REVIEW_APP_SLUG }}[bot]
  DISABLE_TELEMETRY: "1"

tools:
  bash: [":*"]
  comment-memory:
    memory-id: ai-review-state
    max: 1
    target: ${{ inputs.pr_number }}
    target-repo: ${{ inputs.repo }}
    allowed-repos: ["${{ inputs.repo }}"]
  github:
    mode: local
    read-only: true
    github-app:
      client-id: ${{ vars.AI_REVIEW_APP_CLIENT_ID }}
      private-key: ${{ secrets.AI_REVIEW_APP_PRIVATE_KEY }}
      owner: ${{ inputs.repo_owner }}
      repositories: ["${{ inputs.repo_name }}"]
    toolsets: [all, dependabot]

network:
  allowed: [github]
  allowed-input: true

runtimes:
  node:
    version: "lts/*"

pre-agent-steps:
  - name: Check out the exact consumer base
    uses: actions/checkout@v7
    with:
      repository: ${{ inputs.repo }}
      ref: ${{ inputs.base_sha }}
      path: consumer
      fetch-depth: 0
      persist-credentials: false
      token: ${{ steps.github-mcp-app-token.outputs.token }}
  - name: Check out workflow implementation
    uses: actions/checkout@v7
    with:
      repository: ${{ job.workflow_repository }}
      ref: ${{ job.workflow_sha }}
      path: workflow
      persist-credentials: false
  - name: Set up pnpm
    uses: pnpm/action-setup@v6
    with:
      package_json_file: workflow/package.json
  - name: Install workflow runtime dependencies
    run: pnpm --dir workflow install --prod --frozen-lockfile --ignore-scripts
  - name: Install compatible Copilot CLI for the custom launcher
    env:
      GH_AW_COMPILED_VERSION: v1.2.2
      # `max` reasoning effort requires Copilot CLI 1.0.60 or newer.
      GH_AW_COPILOT_MIN_VERSION: 1.0.60
    run: |
      bash "${RUNNER_TEMP}/gh-aw/actions/install_copilot_cli.sh"
      mkdir -p "${RUNNER_TEMP}/gh-aw/bin"
      install -m 755 "$(command -v copilot)" "${RUNNER_TEMP}/gh-aw/bin/copilot"
  - name: Hydrate consumer comment memory with the scoped App token
    uses: actions/github-script@v9
    with:
      github-token: ${{ steps.github-mcp-app-token.outputs.token }}
      script: |
        const path = require('path');
        const actionsDir = path.join(process.env.RUNNER_TEMP, 'gh-aw', 'actions');
        const { setupGlobals } = require(path.join(actionsDir, 'setup_globals.cjs'));
        setupGlobals(core, github, context, exec, io, getOctokit);
        const { main } = require(path.join(actionsDir, 'setup_comment_memory_files.cjs'));
        await main();
  - name: Verify comment-memory origin
    id: comment-memory-origin
    env:
      GITHUB_TOKEN: ${{ steps.github-mcp-app-token.outputs.token }}
      AI_REVIEW_REPOSITORY: ${{ inputs.repo }}
      AI_REVIEW_PR_NUMBER: ${{ inputs.pr_number }}
      AI_REVIEW_TRUSTED_BOT_LOGIN: ${{ vars.AI_REVIEW_APP_SLUG }}[bot]
    run: node workflow/scripts/verify-comment-memory.ts
  - name: Prepare trusted review evidence
    id: review-evidence
    env:
      GITHUB_TOKEN: ${{ steps.github-mcp-app-token.outputs.token }}
      AI_REVIEW_REPOSITORY: ${{ inputs.repo }}
      AI_REVIEW_MODEL: ${{ inputs.model }}
      AI_REVIEW_REASONING_EFFORT: ${{ inputs.reasoning-effort }}
      AI_REVIEW_PROMPT_PATH: ${{ inputs.review-prompt-path }}
      AI_REVIEW_CHECKLISTS_PATH: ${{ inputs.checklists-path }}
      AI_REVIEW_BASE_SHA: ${{ inputs.base_sha }}
      AI_REVIEW_HEAD_SHA: ${{ inputs.head_sha }}
      AI_REVIEW_PR_NUMBER: ${{ inputs.pr_number }}
      AI_REVIEW_TRUSTED_BOT_LOGIN: ${{ vars.AI_REVIEW_APP_SLUG }}[bot]
      AI_REVIEW_FORCE_FULL: ${{ inputs.force-full }}
      AI_REVIEW_VERIFIED_PRIOR_BASELINE: ${{ steps.comment-memory-origin.outputs.prior-baseline }}
    run: node workflow/scripts/prepare-review.ts --repository-root consumer --workspace-root "$GITHUB_WORKSPACE" --skip-comment-memory
  - name: Install latest review plugins
    env:
      COPILOT_GITHUB_TOKEN: ${{ github.token }}
    run: |
      copilot plugin marketplace add Soulike/knowledge-base
      copilot plugin marketplace add GoogleChrome/modern-web-guidance
      copilot plugin marketplace add mattpocock/skills
      copilot plugin install knowledge-base@knowledge-base
      copilot plugin install modern-web-guidance@googlechrome
      copilot plugin install mattpocock-skills@mattpocock
      copilot plugin list
  - name: Remove and verify Git credentials
    run: |
      bash "${RUNNER_TEMP}/gh-aw/actions/clean_git_credentials.sh"
      bash workflow/scripts/verify-git-credentials-removed.sh "$GITHUB_WORKSPACE"

safe-outputs:
  github-app:
    client-id: ${{ vars.AI_REVIEW_APP_CLIENT_ID }}
    private-key: ${{ secrets.AI_REVIEW_APP_PRIVATE_KEY }}
    owner: ${{ inputs.repo_owner }}
    repositories: ["${{ inputs.repo_name }}"]
  jobs:
    record-review-verdict:
      description: Record the completed review verdict separately from review prose. Call exactly once.
      runs-on: ubuntu-latest
      permissions:
        contents: read
      inputs:
        verdict:
          description: Use needs-change if any open blocking finding exists under workflow-review-pull-request; otherwise approved.
          required: true
          type: choice
          options: [approved, needs-change]
        mode:
          description: The review mode actually selected by workflow-review-pull-request; full for an explicit full request or an ineligible prior review.
          required: true
          type: choice
          options: [full, incremental]
      steps:
        - name: Check out result implementation
          uses: actions/checkout@v7
          with:
            repository: ${{ job.workflow_repository }}
            ref: ${{ job.workflow_sha }}
            persist-credentials: false
        - uses: actions/setup-node@v7
          with:
            node-version: "lts/*"
        - name: Validate and write structured result
          run: node scripts/write-review-result.ts "$GH_AW_AGENT_OUTPUT" /tmp/review-result.json
        - name: Retain structured result
          uses: actions/upload-artifact@v7
          with:
            name: ${{ needs.agent.outputs.artifact_prefix }}review-result
            path: /tmp/review-result.json
            retention-days: 30
            overwrite: true
            if-no-files-found: error
  report-failure-as-issue: false
  report-failed-jobs: false
  add-comment:
    max: 1
    target-repo: ${{ inputs.repo }}
    target: ${{ inputs.pr_number }}
    discussions: false
    pull-requests: false
  create-pull-request-review-comment:
    max: 100
    target-repo: ${{ inputs.repo }}
    target: ${{ inputs.pr_number }}
    commit-id: ${{ inputs.head_sha }}
  submit-pull-request-review:
    max: 1
    allowed-events: [COMMENT]
    target-repo: ${{ inputs.repo }}
    target: ${{ inputs.pr_number }}
    commit-id: ${{ inputs.head_sha }}
    footer: always
  report-missing-tool:
    create-issue: false
  report-missing-data:
    create-issue: false
  noop:
    report-as-issue: false
  report-incomplete:
    create-issue: false
  threat-detection:
    # Keep detection on the dedicated lightweight alias instead of inheriting heavy review models.
    model: detection
    continue-on-error: false

jobs:
  prepare:
    name: Prepare review
    needs: []
    runs-on: ubuntu-latest
    permissions:
      contents: read
    outputs:
      reasoning-effort: ${{ steps.inputs.outputs.reasoning-effort }}
    steps:
      - uses: actions/checkout@v7
        with:
          repository: ${{ job.workflow_repository }}
          ref: ${{ job.workflow_sha }}
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: "lts/*"
      - name: Validate reasoning effort
        id: inputs
        env:
          AI_REVIEW_REASONING_EFFORT: ${{ inputs.reasoning-effort }}
        run: node scripts/resolve-inputs.ts
      - name: Validate supported event and required configuration
        env:
          AI_REVIEW_EVENT_NAME: ${{ github.event_name }}
          AI_REVIEW_REASONING_EFFORT: ${{ inputs.reasoning-effort }}
        run: |
          test "$AI_REVIEW_EVENT_NAME" = workflow_dispatch
          test -n "$AI_REVIEW_REASONING_EFFORT"
  activation:
    needs: [prepare]
  agent:
    needs: [prepare]
    if: "github.event_name == 'workflow_dispatch'"
  detection:
    needs: [prepare]

  safe_outputs:
    needs: [prepare, record_review_verdict]
    if: needs.agent.result == 'success' && needs.record_review_verdict.result == 'success'
    permissions:
      actions: read

  ai_review_validate:
    name: Validate AI review verdict
    if: always()
    needs: [prepare, agent, safe_outputs, record_review_verdict]
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - name: Check out gate implementation
        uses: actions/checkout@v7
        with:
          repository: ${{ job.workflow_repository }}
          ref: ${{ job.workflow_sha }}
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: "lts/*"
      - name: Download structured result
        if: needs.record_review_verdict.result == 'success'
        uses: actions/download-artifact@v8
        with:
          name: ${{ needs.agent.outputs.artifact_prefix }}review-result
          path: /tmp/review-result
      - name: Verify review publication
        if: needs.safe_outputs.result == 'success'
        env:
          AI_REVIEW_PUBLICATION_STATUS: ${{ needs.safe_outputs.outputs.process_safe_outputs_status }}
          AI_REVIEW_PUBLICATION_ITEMS_APPLIED: ${{ needs.safe_outputs.outputs.process_safe_outputs_items_applied }}
        run: node scripts/review-gate.ts --publication-only
      - name: Enforce structured verdict
        id: verdict
        env:
          AI_REVIEW_PREPARE_RESULT: ${{ needs.prepare.result }}
          AI_REVIEW_AGENT_RESULT: ${{ needs.agent.result }}
          AI_REVIEW_SAFE_OUTPUTS_RESULT: ${{ needs.safe_outputs.result }}
          AI_REVIEW_VERDICT_RESULT: ${{ needs.record_review_verdict.result }}
          AI_REVIEW_PUBLICATION_STATUS: ${{ needs.safe_outputs.outputs.process_safe_outputs_status }}
          AI_REVIEW_PUBLICATION_ITEMS_APPLIED: ${{ needs.safe_outputs.outputs.process_safe_outputs_items_applied }}
        run: node scripts/review-gate.ts --allow-needs-change /tmp/review-result/review-result.json

  ai_review_gate:
    name: AI review gate
    detection-gate: status-only
    if: always()
    needs:
      [
        prepare,
        agent,
        detection,
        safe_outputs,
        record_review_verdict,
        ai_review_validate,
      ]
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - name: Require completed review stages
        env:
          PREPARE_RESULT: ${{ needs.prepare.result }}
          AGENT_RESULT: ${{ needs.agent.result }}
          DETECTION_RESULT: ${{ needs.detection.result }}
          PUBLICATION_RESULT: ${{ needs.safe_outputs.result }}
          VERDICT_RESULT: ${{ needs.record_review_verdict.result }}
          VALIDATION_RESULT: ${{ needs.ai_review_validate.result }}
        run: |
          failed=0
          for stage_result in "prepare:$PREPARE_RESULT" "agent:$AGENT_RESULT" "detection:$DETECTION_RESULT" "safe_outputs:$PUBLICATION_RESULT" "record_review_verdict:$VERDICT_RESULT" "ai_review_validate:$VALIDATION_RESULT"; do
            stage="${stage_result%%:*}"
            result="${stage_result#*:}"
            if [ "$result" != success ]; then
              printf '%s did not succeed (%s).\n' "$stage" "${result:-missing}" >&2
              failed=1
            fi
          done
          exit "$failed"
---
