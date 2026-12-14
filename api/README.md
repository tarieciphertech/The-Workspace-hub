# Synexis Workspace API

This is an isolated backend foundation. The frontend still uses its current Supabase client; this API and its identity migration are not deployed or applied to the production database.

## Endpoints

- `GET /health` — process health check; no database details are exposed.
- `GET /health/ready` — checks PostgreSQL connectivity and returns only readiness status.
- `GET /v1/me` — requires a verified bearer token or a valid server-side OIDC session and returns memberships resolved from the local identity database. Identities without a provisioned active membership receive `403`.
- `GET /v1/organizations/:organizationId` — treats the path ID only as a requested organization, then rechecks membership inside a transaction before setting transaction-local tenant context and selecting the RLS-protected organization row.

There is no automatic account or membership provisioning. A valid ZITADEL identity without an explicit local membership is denied.

## OIDC verifier

The API requires these server-side settings at startup:

- `OIDC_ISSUER=https://auth.synexistech.co.zw`
- `OIDC_JWKS_URL=https://auth.synexistech.co.zw/oauth/v2/keys`
- `OIDC_AUDIENCE=<confirmed audience from the registered application>`

The verifier only permits RS256 and ES256, requires `iss`, `aud`, `exp`, and `sub`, verifies the signature against remote JWKS, and attaches only (`issuer`, `subject`) to the request. Invalid tokens return a generic 401. JWKS and issuer URLs must use HTTPS. Do not put a client secret in frontend code; a browser client should use Authorization Code with PKCE.

## Browser OIDC login

The BFF routes are `GET /auth/login`, `GET /auth/callback`, `GET /auth/session`, and `POST /auth/logout`. For the supplied production hostname, register `https://api.workspace.synexistech.co.zw/auth/callback`. The post-logout URI is `https://workspace.synexistech.co.zw/`.

The confidential Web client ID/secret, callback URI, frontend origin, post-logout URI, and 32-byte `OIDC_SESSION_ENCRYPTION_KEY` are required server-only values. The API uses PostgreSQL-backed encrypted sessions and transactions; it does not return ID or access tokens to the browser. See [ZITADEL OIDC notes](../docs/ZITADEL_OIDC.md) for registration and rollout details.

## Database migration boundary

`migrations/001_oidc_identity_tenant_foundation.sql` is an additive, un-applied migration. It creates the separate `workspace_auth` identity, organization, and membership foundation; the runtime `synexis_app` role gets only the function and RLS-protected organization access it needs. The migration refuses to run as `synexis_app`, as a superuser/BYPASSRLS runtime, or if the runtime role is missing. Run it only with a reviewed schema-owner role in a disposable test database first.

The migration does not convert or drop Supabase tables, apply to Supabase, or modify the currently deployed database. Existing migrations refer to Supabase `auth.users`, `auth.uid()`, and roles; do not apply them unchanged to Oracle PostgreSQL. Business tables and policies need an independently reviewed additive migration before the frontend can switch.

## Oracle deployment configuration

Copy `api/.env.example` to `/opt/workspace-hub/api.env` as a root-owned mode-600 server file. The selected API origin is `https://api.workspace.synexistech.co.zw`; DNS, TLS, and its Nginx route must be checked separately. Set the API audience from a verified access token. Store the client secret, encryption key, and existing database password only on the server. Never commit the deployment env file.

The Compose file creates a dedicated `workspace-hub` API service, joins the existing external `synexis-workspace-private` network, and publishes only `127.0.0.1:4000`. It reuses the existing dedicated PostgreSQL container and persistent volume; it does not publish, recreate, or alter PostgreSQL. Full preflight, deployment, health-check, backup, and restore instructions are in [Oracle API deployment preparation](../docs/ORACLE_API_DEPLOYMENT.md). No deployment has been run.
