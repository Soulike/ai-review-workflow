# Private App operational contract

Use with the parent Skill. Cross-check current code and platform documentation
before modifying a live installation. The deployment architecture and security
boundaries are owned by `docs/adr/0014-deliver-reviews-via-private-github-app-with-centralized-gh-aw-execution.md`;
`docs/app-dispatch.md` and `worker/README.md` describe the runtime.

## Target and permissions

The private App is owned by Soulike and installed on
`Soulike/ai-review-workflow` and selected public consumer repositories owned
by the same account. Private consumers are unsupported. The Worker dispatches
only `Soulike/ai-review-workflow`, ref `main`, `app-review.yml`.

The App registration's repository permissions apply globally:

| Permission                                 | Access                |
| ------------------------------------------ | --------------------- |
| Actions                                    | Read & write          |
| Checks                                     | Read & write          |
| Code scanning alerts (`security_events`)   | Read-only             |
| Commit statuses (`statuses`)               | Read-only             |
| Contents                                   | Read-only             |
| Dependabot alerts (`vulnerability_alerts`) | Read-only             |
| Discussions                                | Read-only             |
| Issues                                     | Read & write          |
| Metadata                                   | Read-only (automatic) |
| Pull requests                              | Read & write          |

Subscribe to Check run, Issue comment, and Pull request events. GitHub may
change its labels; use current official documentation rather than assuming
the table is a screen-by-screen guide. After a permission change, an existing
installation may require its owner to accept the new permissions.

Global Actions write is required for dispatch; the central token requests it
only for the central repository. Consumer tokens never request Actions write
or Contents write; the App never has Contents write. Token narrowing is not a
per-installation permission restriction on an App private-key holder.

## Bindings and dependencies

| Destination     | Kind     | Name                        | Purpose                          |
| --------------- | -------- | --------------------------- | -------------------------------- |
| Central Actions | Secret   | `CLOUDFLARE_API_TOKEN`      | Worker deployment token          |
| Central Actions | Secret   | `CLOUDFLARE_ACCOUNT_ID`     | Cloudflare account               |
| Central Actions | Secret   | `AI_REVIEW_APP_PRIVATE_KEY` | App PEM, same key as Worker      |
| Central Actions | Secret   | `DEEPSEEK_API_KEY`          | Preferred search backend         |
| Central Actions | Secret   | `TAVILY_API_KEY`            | Alternative search backend       |
| Central Actions | Variable | `AI_REVIEW_APP_CLIENT_ID`   | App client ID                    |
| Central Actions | Variable | `AI_REVIEW_APP_SLUG`        | App URL slug                     |
| Worker          | Variable | `GITHUB_APP_ID`             | Numeric App ID                   |
| Worker          | Variable | `AI_REVIEW_APP_SLUG`        | Same App URL slug                |
| Worker          | Secret   | `GITHUB_APP_PRIVATE_KEY`    | Same PEM as central Actions      |
| Worker          | Secret   | `GITHUB_WEBHOOK_SECRET`     | Same value as App webhook secret |

At least one search secret is required; DeepSeek takes precedence when both
are configured. This is selection, not runtime failover. `GITHUB_API_BASE_URL`
and `GITHUB_API_URL` are test overrides, not production configuration.

For initial setup, activate Cloudflare Workers, deploy the Worker and obtain
its public URL, then register the App with that webhook URL and shared secret.
Set the App key and bindings at their destinations before installing and
testing the App. The CI deployment token is account-scoped to Workers Scripts
Edit; its value is separate from local interactive authentication. Worker
deployments must preserve configured variables and secrets. Verify deployed
code and intended source revision before acting on an existing Worker.

The central App engine sources contain literal trusted bot logins; these must
match the configured slug. Consult their source and repository workflow
validation instructions when the App identity changes.
