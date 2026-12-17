# Synexis Workspace Hub — Deployment Status

## Frontend

- Production site: `https://workspace.synexistech.co.zw/` (GitHub Pages).
- `.github/workflows/deploy-pages.yml` deploys changes pushed to `main`.
- Commit `a535efd` is published; the Pages deployment workflow succeeded.
- A fresh existing-user sign-in was verified in the live browser. My Profile displays the identity-provider name and email, labels the email “Not asserted by ZITADEL,” and shows zero active organization memberships.

## Oracle API and database

- API release: `workspace-hub-api:codex-profile-unverified-email-a535efd`.
- The API container is healthy and publishes port 4000 only at `127.0.0.1`.
- Local and public `https://api.workspace.synexistech.co.zw/health/ready` requests returned HTTP 200 after deployment.
- ZITADEL discovery returned HTTP 200 from inside the API container.
- API network: the existing internal `synexis-workspace-private` network for PostgreSQL, plus API-only `workspace-hub-api-egress` for outbound HTTPS.
- PostgreSQL remains healthy and attached only to `synexis-workspace-private`; its container, named volume, data, and migrations were not changed during this API rollout.
- Existing Nginx routing was not modified during this API rollout.
- No migration or database record was changed for this profile update.

## Authentication and access status

- A fresh verified ZITADEL session reached the Workspace Hub and loaded `/v1/me` with zero memberships. The live profile displayed the actual name and email without linking by email or creating a local user or membership.
- The authorization request includes `openid profile email`. Value-free callback diagnostics showed the ID token lacked the standard name/email claims, while the subject-matched UserInfo response included name, given name, family name, and email but did not assert `email_verified`. The UI therefore displays the email as unverified. Invitation acceptance still requires a positively asserted verified-email claim.
- An organization read using the authenticated session returned HTTP 403. An administrative invitation-list request returned HTTP 500 with no data; this is a fail-closed but not a clean authorization response. Keep administrative UI/actions unavailable and resolve that endpoint before enabling administration.
- Exact ZITADEL issuer and subject remain the identity key; there is no email-based auto-linking or membership provisioning during login.

## Validation and remaining work

- GitHub validation and Pages deployment succeeded for `a535efd`. CI built the frontend, passed API authentication/tenant-isolation tests, and applied and verified all three migrations in disposable PostgreSQL. Local frontend tests (15/15), API tests (58/58), and `npm run build` passed.
- The API deployment, public readiness, ZITADEL discovery, loopback-only port binding, and network isolation are verified. Production profile behavior was verified with an existing Synexis account; its email is shown but is not claimed to be verified by ZITADEL.
- Do not enable organization data or administrative operations until their authorization and production database support are fully configured and verified.
- The existing database backup remains on the VPS; an encrypted off-host copy is still needed for disaster recovery.

See [Oracle API deployment and operations](ORACLE_API_DEPLOYMENT.md) for deployment checks and rollback instructions.
