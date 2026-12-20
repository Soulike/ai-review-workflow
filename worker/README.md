# Webhook Worker

This isolated pnpm package implements the public **consumer repository**
webhook boundary. It uses WebCrypto and the GitHub REST API; no Worker runtime
dependency is installed in the root package's production dependencies.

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

Configure the first four values as Cloudflare Worker secrets or variables (the
private key and webhook secret are secrets). The Worker does not read process
environment variables; Cloudflare provides the bindings to `fetch`.

## Validation

From the workspace root: `pnpm --filter worker test`,
`pnpm --filter worker typecheck`, `pnpm --filter worker lint`, and
`pnpm --filter worker build`. The build uses Wrangler's dry run; `deploy` runs
Wrangler deployment and is reserved for the central deployment workflow.
Tests start ephemeral local GitHub HTTP servers and do not call Cloudflare.
