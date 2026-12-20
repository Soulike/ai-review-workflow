# Webhook Worker

This isolated pnpm package implements the public **consumer repository**
webhook boundary. It uses `@octokit/webhooks-methods` for webhook HMAC-SHA256
verification, `node:crypto` + `jose` for RS256 GitHub App JWTs, and
`@octokit/rest` for GitHub REST operations; no Worker runtime dependency is
installed in the root package's production dependencies.

## Interface

- `worker/src/index.ts` exports a default Cloudflare Workers object with
  `fetch(request, env)`. Send GitHub webhooks as signed `POST` requests.
- `GITHUB_APP_ID`: GitHub App numeric ID (string).
- `GITHUB_APP_PRIVATE_KEY`: PEM-encoded RSA private key (PKCS#1 or PKCS#8;
  literal `\n` escapes are also supported).
- `GITHUB_WEBHOOK_SECRET`: GitHub webhook HMAC secret.
- `AI_REVIEW_APP_SLUG`: GitHub App slug, used to identify its Check Runs.
- `GITHUB_API_BASE_URL`: optional GitHub REST base URL override for tests;
  `GITHUB_API_URL` is also accepted. The default is `https://api.github.com`.
- Dispatch targets `Soulike/ai-review-workflow`, ref `main`, workflow file
  `app-review.yml`. The App must be installed on that repository and have
  `Actions: write` permission to dispatch it; the central installation token
  requests only `actions: write` and `repositories: [ai-review-workflow]`.
  Consumer installation tokens instead request only `checks: write`,
  `metadata: read`, and `pull_requests: read` for their own repository; they
  omit `actions` and `contents`. The Worker fixes the central target in code;
  webhook data cannot select it. GitHub's App permission is global, so an
  App credential holder could mint other tokens; this is Worker-side
  narrowing, not an installation-specific GitHub permission setting.
- Wrangler's script name is `ai-review-webhook`.
- App-owned Check Runs carry `external_id: ai-review:<repo>#<pr>` to bind
  supersession and native reruns to their pull request, including when two PRs
  share a head. Older checks without that field are used only when GitHub
  identifies exactly one owning PR.

Configure the first four values as Cloudflare Worker secrets or variables (the
private key and webhook secret are secrets). The Worker does not read process
environment variables; Cloudflare provides the bindings to `fetch`.
Set `GITHUB_APP_ID` and `AI_REVIEW_APP_SLUG` as public text variables.
[`wrangler.jsonc`](wrangler.jsonc) enables `keep_vars: true` so automated
deployments preserve these values. Secrets are never deleted by deployment.
The [human provisioning wizard](../scripts/setup-app.ts) uses `cf` for
optional account discovery and pinned Wrangler to deploy and set these
variables; it sends secrets through Wrangler stdin. The dashboard remains a
fallback.

## Validation

From the workspace root, run `pnpm worker:check` to validate Worker typecheck,
lint, formatting, and tests. The same command runs in pull-request CI and in
the deployment workflow before publishing. To run a single check, use
`pnpm --dir worker run typecheck`, `pnpm --dir worker run lint`,
`pnpm --dir worker run format:check`, or `pnpm --dir worker run test`.
`pnpm --dir worker run build` uses Wrangler's dry run. Tests exercise both the
exported `fetch` handler and the real `workerd` runtime via Wrangler's
`createTestHarness()` against ephemeral local GitHub HTTP servers without
calling Cloudflare.

## Deployment

The `Deploy Worker` GitHub Actions workflow deploys on pushes to `main` that
touch `worker/**`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, or the deployment
workflow itself. It can also be dispatched manually from `main`. It runs the
full Worker checks before deploying; failures prevent deployment. Cloudflare
credentials are available only to the deployment step and never to pull
requests.

Configure the repository Actions secrets `CLOUDFLARE_API_TOKEN` (scoped to
`Workers Scripts: Edit` for the intended account) and `CLOUDFLARE_ACCOUNT_ID`.
`pnpm --dir worker run deploy` invokes Wrangler deployment for the central
workflow; the wizard separately uses pinned Wrangler for explicitly confirmed
one-time provisioning.
