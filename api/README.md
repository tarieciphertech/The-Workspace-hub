# Synexis Workspace API

This isolated API provides ZITADEL browser authentication, PostgreSQL-backed organization identity and membership, organization administration, and the first tenant-scoped business-resource endpoints. It is deployed to Oracle; the frontend still contains Supabase-backed paths for modules not yet migrated, and this work does not complete the Supabase business-data migration.

## Endpoints

- `GET /health` — process health check; no database details are exposed.
- `GET /health/ready` — checks PostgreSQL connectivity and returns only readiness status.
- `GET /v1/me` — requires a verified bearer token or valid server-side OIDC session and returns the caller's verified identity profile plus memberships resolved only by exact issuer and subject. An authenticated identity with no active membership receives profile-only access and an empty membership list.
- `GET /v1/organizations/:organizationId` — treats the path ID only as a requested organization, then rechecks membership inside a transaction before setting transaction-local tenant context and selecting the RLS-protected organization row.
- `GET /v1/organizations/:organizationId/members` — lists issuer/subject membership records only after a database permission check.
- `PATCH /v1/organizations/:organizationId/members/:subject` — assigns a defined role or suspends/reactivates a member. Database functions enforce the active administrator role and protect the last active administrator.
- `GET|POST /v1/organizations/:organizationId/invitations` and `DELETE .../:invitationId` — manage invitations. Creation returns a random token once with `Cache-Control: no-store`; it is stored only as a SHA-256 hash. No email delivery service is included, so an authorized administrator must deliver the token through an approved channel.
- `POST /v1/invitations/accept` — accepts an invitation only for an authenticated identity with a verified email matching the invitation.
- `GET /v1/organizations/:organizationId/audit` — reads immutable membership and invitation audit events for an organization administrator.
- `GET|POST /v1/organizations/:organizationId/resources/{projects|tasks|opportunities|finance}` — paginated, searchable, RLS-isolated business records. Writes derive tenant and actor from the verified server identity and use role permissions.
- `PATCH /v1/organizations/:organizationId/resources/{projects|tasks|opportunities|finance}/:id` — updates a record using optimistic version checks; updates generate audit records.
- `GET /v1/organizations/:organizationId/assignees` — returns active members' issuer-scoped subjects and display names after `members.read` authorization.

Sign-in does not automatically provision or link accounts or memberships. A valid ZITADEL identity without an explicit local membership can access only its own session profile. Invitation acceptance is separate and requires an existing matching invitation, the same trusted issuer, and a verified email; it provisions the invited identity and membership only after that explicit acceptance. Organization data and administrative operations require active membership and database-enforced permissions.

## OIDC verifier and verified profile claims

The API requires these server-side settings at startup:

- `OIDC_ISSUER=https://auth.synexistech.co.zw`
- `OIDC_JWKS_URL=https://auth.synexistech.co.zw/oauth/v2/keys`
- `OIDC_AUDIENCE=<confirmed audience from the registered application>`

The verifier only permits RS256 and ES256, requires `iss`, `aud`, `exp`, and `sub`, and verifies the signature against remote JWKS. The ID token subject is the identity key; email is never used to provision or resolve an identity. Invalid tokens return a generic 401. Issuer and JWKS URLs must use HTTPS. Browser sessions are encrypted at rest. Profile mapping reads `name`, or joins `given_name` and `family_name` when `name` is absent, from the verified ID token and subject-matched UserInfo response. The user's own profile can display an email claim with its verification state; invitation acceptance still requires `email_verified: true` from the same claim source. UserInfo redirects are rejected. Callback diagnostics record only standard claim presence/types and resolved-field booleans, never claim values, tokens, or subjects. Never put a client secret in frontend code; the browser uses Authorization Code with PKCE.

## Browser OIDC login

The BFF routes are `GET /auth/login`, `GET /auth/callback`, `GET /auth/session`, and `POST /auth/logout`. For the supplied production hostname, register `https://api.workspace.synexistech.co.zw/auth/callback`. The post-logout URI is `https://workspace.synexistech.co.zw/`.

The confidential Web client ID/secret, callback URI, frontend origin, post-logout URI, and 32-byte `OIDC_SESSION_ENCRYPTION_KEY` are required server-only values. The API uses PostgreSQL-backed encrypted sessions and transactions; it does not return ID or access tokens to the browser. See [ZITADEL OIDC notes](../docs/ZITADEL_OIDC.md) for registration and rollout details.

## Database migration boundary

`migrations/001_oidc_identity_tenant_foundation.sql` creates the separate `workspace_auth` identity, organization, and membership foundation. `migrations/002_organization_administration.sql` adds static role definitions and administrator-checked member/invitation/audit functions; it is deployed to production without any user, organization, membership, invitation, or administrator assignments. `migrations/003_business_operations.sql` adds tenant-scoped projects, milestones, tasks, comments, opportunities, and finance entries with row-level security, verified member assignment checks, optimistic versions, and actor-attributed audit triggers; it is not deployed. Each migration is additive, expects a reviewed schema-owner role, and must never be applied using `synexis_app`. Migration and integration SQL tests are intended for disposable PostgreSQL only.

The seeded roles include `organization_admin`, `manager`, `finance_manager`, `finance_viewer`, and `member`. The current main revision wires list/create/update flows for projects, tasks, opportunities, and finance into the ZITADEL session-backed frontend. It does not yet implement project milestones/comments screens, full edit/archive workflows, finance budgets/invoices/reporting, dashboard summaries, management settings, QA, decisions, approvals, notifications, or email delivery. Those remain incomplete and must not be treated as deployed capabilities.

The Oracle migrations do not convert or drop Supabase tables or apply to Supabase. Existing Supabase migrations refer to `auth.users`, `auth.uid()`, and Supabase roles; do not apply them unchanged to Oracle PostgreSQL. The migrations refuse execution under the runtime role or an unsafe superuser/BYPASSRLS context. Initial organization/member provisioning must remain disabled until each intended person's subject has been confirmed through that person's authenticated Workspace Hub session and the production migration/API revision has passed review and testing. The Oracle endpoints cover only the first shared modules; Supabase-backed business data remains unmigrated.

## Oracle deployment configuration

The production API origin is `https://api.workspace.synexistech.co.zw`; its HTTPS readiness endpoint and ZITADEL discovery are reachable. Keep `/opt/workspace-hub/api.env` root-owned with mode `600`. Set the API audience from a verified access token. Store the client secret, encryption key, and existing database password only on the server. Never commit the deployment env file.

The Compose file creates a dedicated `workspace-hub` API service, joins the existing internal `synexis-workspace-private` database network and the dedicated `workspace-hub-api-egress` bridge, and publishes only `127.0.0.1:4000`. PostgreSQL remains attached only to its existing internal network. The API-only bridge provides the outbound HTTPS access required for ZITADEL discovery and token exchange; it does not publish another port. The API reuses the existing PostgreSQL container and persistent volume and does not recreate or alter either. Full deployment, health-check, backup, and restore instructions are in [Oracle API deployment and operations](../docs/ORACLE_API_DEPLOYMENT.md).
