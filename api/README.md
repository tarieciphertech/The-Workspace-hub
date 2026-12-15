# Synexis Workspace API

This API contains the Workspace Hub OIDC backend foundation. Production currently runs an earlier API revision; the administration migration and endpoints in this worktree are not deployed or applied to the production database. The frontend's business data is not yet migrated from Supabase.

## Endpoints

- `GET /health` — process health check; no database details are exposed.
- `GET /health/ready` — checks PostgreSQL connectivity and returns only readiness status.
- `GET /v1/me` — requires a verified bearer token or a valid server-side OIDC session and returns memberships resolved from the local identity database. Identities without a provisioned active membership receive `403`.
- `GET /v1/organizations/:organizationId` — treats the path ID only as a requested organization, then rechecks membership inside a transaction before setting transaction-local tenant context and selecting the RLS-protected organization row.
- `GET /v1/organizations/:organizationId/members` — lists issuer/subject membership records only after a database permission check.
- `PATCH /v1/organizations/:organizationId/members/:subject` — assigns a defined role or suspends/reactivates a member. Database functions enforce the active administrator role and protect the last active administrator.
- `GET|POST /v1/organizations/:organizationId/invitations` and `DELETE .../:invitationId` — manage invitations. Creation returns a random token once with `Cache-Control: no-store`; it is stored only as a SHA-256 hash. No email delivery service is included, so an authorized administrator must deliver the token through an approved channel.
- `POST /v1/invitations/accept` — accepts an invitation only for an authenticated identity with a verified email matching the invitation.
- `GET /v1/organizations/:organizationId/audit` — reads immutable membership and invitation audit events for an organization administrator.

There is no automatic account or membership provisioning. A valid ZITADEL identity without an explicit local membership is denied.

## OIDC verifier and verified profile claims

The API requires these server-side settings at startup:

- `OIDC_ISSUER=https://auth.synexistech.co.zw`
- `OIDC_JWKS_URL=https://auth.synexistech.co.zw/oauth/v2/keys`
- `OIDC_AUDIENCE=<confirmed audience from the registered application>`

The verifier only permits RS256 and ES256, requires `iss`, `aud`, `exp`, and `sub`, and verifies the signature against remote JWKS. The ID token subject is the identity key; email is never used to provision or resolve an identity. Browser sessions are encrypted at rest. For invitation acceptance, the API may request OIDC UserInfo over HTTPS, requires its `sub` to match the verified ID token, and uses only an `email_verified: true` claim. UserInfo redirects are rejected. A bearer-token request may use an email only when it is a signed `email_verified: true` claim.

## Browser OIDC login

The BFF routes are `GET /auth/login`, `GET /auth/callback`, `GET /auth/session`, and `POST /auth/logout`. For the supplied production hostname, register `https://api.workspace.synexistech.co.zw/auth/callback`. The post-logout URI is `https://workspace.synexistech.co.zw/`.

The confidential Web client ID/secret, callback URI, frontend origin, post-logout URI, and 32-byte `OIDC_SESSION_ENCRYPTION_KEY` are required server-only values. The API uses PostgreSQL-backed encrypted sessions and transactions; it does not return ID or access tokens to the browser. See [ZITADEL OIDC notes](../docs/ZITADEL_OIDC.md) for registration and rollout details.

## Database migration boundary

`migrations/001_oidc_identity_tenant_foundation.sql` creates the separate `workspace_auth` identity, organization, and membership foundation. `migrations/002_organization_administration.sql` adds a permission catalog, administrator-checked member/invitation/audit functions, and append-only audit data. The runtime `synexis_app` role gets execute-only access to fixed `SECURITY DEFINER` functions and RLS-protected organization reads; it cannot read or mutate membership, invitation, or audit tables directly. Both migrations refuse to run as `synexis_app`, as a superuser/BYPASSRLS runtime, or if the runtime role is missing. Integration tests are `migrations/001_oidc_identity_tenant_foundation.test.sql` and `migrations/002_organization_administration.test.sql`; run them only on a disposable PostgreSQL database.

The seeded roles are `organization_admin` (all catalogued permissions), `manager`, and `member`. The API has no project, task, opportunity, finance, management, or governance data endpoints yet; the permission catalog does not create those modules. Those business APIs and tenant-scoped tables need implementation before those capabilities can be claimed.

The migrations do not convert or drop Supabase tables, apply to Supabase, or modify the currently deployed database. Existing migrations refer to Supabase `auth.users`, `auth.uid()`, and roles; do not apply them unchanged to Oracle PostgreSQL. Initial organization/member provisioning must remain disabled until each intended person's subject has been confirmed through that person's authenticated Workspace Hub session and the production migration/API revision has passed review and testing.

## Oracle deployment configuration

Copy `api/.env.example` to `/opt/workspace-hub/api.env` as a root-owned mode-600 server file. The selected API origin is `https://api.workspace.synexistech.co.zw`; DNS, TLS, and its Nginx route must be checked separately. Set the API audience from a verified access token. Store the client secret, encryption key, and existing database password only on the server. Never commit the deployment env file.

The Compose file creates a dedicated `workspace-hub` API service, joins the existing external `synexis-workspace-private` network, and publishes only `127.0.0.1:4000`. It reuses the existing dedicated PostgreSQL container and persistent volume; it does not publish, recreate, or alter PostgreSQL. Full preflight, deployment, health-check, backup, and restore instructions are in [Oracle API deployment preparation](../docs/ORACLE_API_DEPLOYMENT.md). No deployment has been run.
