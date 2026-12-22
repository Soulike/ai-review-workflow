---
name: setup-private-app
description: Set up and operate this repository's Private GitHub App and Worker. Use when provisioning, resuming, diagnosing, or rotating credentials for the App delivery system.
---

# Operate the Private GitHub App

Help the human owner reach the requested state: initial provisioning, resuming
an interrupted setup, repair, credential rotation, or a public pilot. Read
[the operational contract](references/bindings-and-permissions.md), the
repository's domain instructions and relevant ADR, and the current Worker and
workflow sources before acting. Reconcile any disagreement with the owner
before changing permissions or resources. Use current official platform
documentation for volatile UI and CLI details.

## Protect credentials and user authority

- The human enters credentials in their own terminal or directly into the
  service. Never request secrets in chat, read secret files, put values in
  commands or tool arguments, output, logs, screenshots, clipboard, or
  persistent Agent state. Do not inspect a page or terminal that may expose a
  secret; hand that step to the human and resume only after the sensitive
  value is no longer visible. Browser/computer access is optional and requires
  user consent; login, authorization, key generation, and secret input remain
  human steps. If a safe channel is unavailable, stop that operation.
- Offer the human current platform-supported interactive CLI input or file
  redirection to the intended destination, with exact target and effects.
  Keep terminal input outside Agent observation. A private key path is not a
  request to read the file. Do not assume a CLI hides input or accepts a
  particular format: check its help or official documentation first.
- Check for the former default state file
  `.cache/ai-review-provisioning/state.json` without reading it, and ask about
  any custom `SETUP_STATE_FILE` or `ENV_FILE` path used for prior setup. Warn
  that such files can contain credentials; let the owner decide how to handle
  them privately. Never display or remove them automatically.
- Before creating, replacing, deploying, rotating, or granting access, show
  the target, scope, consequence, and proposed action; obtain the owner's
  confirmation. A secret's presence or timestamp does not prove its value,
  permissions, or agreement with another copy.

## Discover and reconcile

1. Establish the desired operation, owner, central repository, Cloudflare
   account, and any public pilot. Check available tools, authentication, and
   permissions without displaying credentials. A missing capability is an
   explicit limitation, not evidence that a resource is absent. Prefer
   existing Wrangler authentication for local non-secret operations; `cf`
   account discovery does not establish Wrangler authentication.
2. Inspect the requested resources read-only where authorized: App identity,
   permissions, event subscriptions, installation and selected repositories;
   Worker deployment and non-secret bindings; central Actions variables and
   secret names; and relevant workflow bot identities. Never expose secret
   values. Distinguish observed, owner-confirmed, absent, and unknown facts.
   Secret-name listings establish presence only, not correctness.
3. Present a concise plan of missing, incorrect, or unverified pieces. Reuse
   established resources; never create a second App or overwrite an existing
   secret merely because its value cannot be read. Resolve an identity or
   permission mismatch with the owner before continuing.

## Apply the selected operation

Use the contract's dependency relationships, not a fixed sequence of pages.
Use pinned local Wrangler for Worker operations; use official documentation
and CLI help to select applicable commands. Open a page only when it serves
the current human action, and always provide a manual route. Install the same
private App on the central repository and selected public consumers; preserve
the central selection while adding a pilot. Keep the legacy caller disabled
on a pilot before enabling App reviews there.

For secrets shared by multiple destinations, coordinate the owner's input and
verify each destination separately. Rotation can break webhook verification or
App authentication between writes: explain the interruption, enumerate all
destinations, and agree on a recovery plan before starting. Never revoke the
old credential until its replacement has been verified and the owner
authorizes revocation. A failed or interrupted write can have an unknown
remote effect: inspect available non-secret audit or version information
before retrying. Secret-name listings cannot settle the outcome. If the
platform cannot confirm it, keep it unknown and agree with the owner whether to
rewrite the intended value or restore a known working value. Verify each
affected path with an authorized live check when possible; a successful
end-to-end check establishes that path worked, not that secret values are
identical. If verification is unavailable, stop and report the gap.

Preserve the fixed central dispatch target, token scopes, and no
`contents: write` boundary in the operational contract. The App slug must
match both central and Worker configuration and the literal trusted bot
identities in the App engine sources. If changing those identities requires a
workflow source or generated lock change, stop and follow the repository's
workflow change and validation process; do not silently change them during
provisioning.

## Verify and report

After each action, re-observe the affected non-secret state. Report which
resources were changed, which checks passed, and which details remain
owner-confirmed or unknown. Check GitHub webhook delivery, a fresh ready public
pilot PR's `AI Review` Check Run, linked central run, and published `COMMENT`
review before claiming end-to-end success. Configure the required gate only
when requested and authorized. If a check is unavailable or a write is
unconfirmed, provide the next safe action and report setup as incomplete or
unverified; do not equate secret presence or a successful command with a
working review.
