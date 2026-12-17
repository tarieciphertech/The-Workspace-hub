# Synexis Workspace Hub — Deployment Status

## Frontend

- Production site: `https://workspace.synexistech.co.zw/` (GitHub Pages).
- `.github/workflows/deploy-pages.yml` deploys changes pushed to `main`.
- The profile-only frontend changes are published from `main`; the Pages deployment workflow succeeded, and the live bundle includes the profile UI while excluding the obsolete identity-provisioning blocker.

## Oracle API and database

- API release: `workspace-hub-api:codex-profile-access-e0b90da`.
- The API container is healthy and publishes port 4000 only at `127.0.0.1`.
- Local and public `/health/ready` requests returned HTTP 200 after deployment.
- ZITADEL discovery returned HTTP 200 from inside the API container.
- API network: the existing internal `synexis-workspace-private` network for PostgreSQL, plus API-only `workspace-hub-api-egress` for outbound HTTPS.
- PostgreSQL remains healthy and attached only to `synexis-workspace-private`; its container, named volume, data, and migrations were not changed during this API rollout.
- Existing Nginx routing was not modified during this API rollout.

## Authentication and access status

- The API now returns profile information for a verified ZITADEL session even without organization membership. The frontend change exposes the basic Hub and the user's own profile without loading organization data in that state.
- Organization data and administrative routes still require the existing backend identity, membership, and permission checks.
- API/OIDC tests cover the profile-only response and denied organization/finance/admin operations.
- The production `workspace_auth` users, external identities, memberships, and organizations tables were previously found empty by aggregate counts. No record-level data was read. Supabase production records were not inspected, and they have not been linked or migrated.
- Exact ZITADEL issuer and subject remain the identity key; there is no email-based auto-linking or membership provisioning during login.
- A real production session was inspected without exposing claim values: the verified ID token contained none of `name`, `given_name`, `family_name`, `email`, or `email_verified`, and its stored profile was empty. The access token is intentionally discarded, so the prior UserInfo response cannot be replayed. A new callback with safe claim-presence diagnostics is needed to inspect the live UserInfo field shape.
- The production authorization request and discovery metadata both include/support `openid profile email`. The live profile still shows missing name/email; the claim-mapping fix is in progress and must be reverified after deployment.

## Validation and remaining work

- Previously run locally: frontend tests 14/14, API/OIDC tests 50/50, and `npm run build` passed. GitHub validation and Pages deployment succeeded for the latest frontend commit; CI applied and verified all three migrations in disposable PostgreSQL and passed API authentication/tenant-isolation tests.
- Docker-backed migration SQL tests were unavailable locally. The additive identity/session migration had previously been tested against a restored disposable PostgreSQL copy and applied to production; no migration ran during this API deployment.
- The API deployment, egress isolation, and frontend bundle are verified. The current browser is waiting at ZITADEL's login-name prompt; do not report the profile fix as successful until a new existing-user login displays the actual name and verified email.
- The existing database backup remains on the VPS; an encrypted off-host copy is still needed for disaster recovery.

See [Oracle API deployment and operations](ORACLE_API_DEPLOYMENT.md) for deployment checks and rollback instructions.
