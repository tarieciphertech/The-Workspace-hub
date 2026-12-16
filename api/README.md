# Synexis Workspace API

This API contains the Workspace Hub OIDC backend foundation and the feature-branch implementation of the first shared business modules. Production still runs an earlier API revision; none of the changes described below are deployed or applied to the Oracle database. Legacy Supabase paths remain for modules that have not been migrated.

## Endpoints

- `GET /health` — process health check; no database details are exposed.
- `GET /health/ready` — checks PostgreSQL connectivity and returns only readiness status.
- `GET /v1/me` — requires a verified bearer token or a valid server-side OIDC session and returns memberships resolved from the local identity database. Identities without a provisioned active membership receive `403`.
- `GET /v1/organizations/:organizationId` — treats the path ID only as a requested organization, then rechecks membership inside a transaction before setting transaction-local tenant context and selecting the RLS-protected organization row.
- `GET /v1/organizations/:organizationId/members` — lists issuer/subject membership records only after a database permission check.
- `PATCH /v1/organizations/:organizationId/members/:subject` — assigns a defined role or suspends/reactivates a member. Database functions enforce the active administrator role and protect the last active administrator.
- `GET|POST /v1/organizations/:organizationId/invitations` and `DELETE .../:invitationId` — manage invitations. Creation returns only the invitation metadata; a random token is stored as a SHA-256 hash and only its encrypted email payload reaches the server-side worker. Invitation creation and queue insertion share one database transaction.
- `GET /v1/organizations/:organizationId/email-deliveries` — lists limited delivery metadata after the database confirms organization-admin authorization. Addresses, message bodies, invitation codes, provider IDs, and encrypted payloads are not returned.
- `POST /webhooks/resend` — verifies the raw Svix-signed request, rejects stale signatures, de-duplicates event IDs, records provider-event audit history, and applies delivery-state changes monotonically by provider event time.
- `POST /v1/invitations/accept` — accepts an invitation only for an authenticated identity with a verified email matching the invitation.
- `GET|PUT /v1/organizations/:organizationId/notification-preferences` — reads and updates the caller's tenant-scoped notification and email preferences.
- `GET /v1/organizations/:organizationId/audit` — reads immutable membership and invitation audit events for an organization administrator.
- `GET|POST /v1/organizations/:organizationId/resources/{projects|tasks|opportunities|finance}` — paginated, searchable, RLS-isolated business records. Writes derive tenant and actor from the verified server identity and use role permissions.
- `PATCH /v1/organizations/:organizationId/resources/{projects|tasks|opportunities|finance}/:id` — updates a record using optimistic version checks; updates generate audit records.
- `GET /v1/organizations/:organizationId/assignees` — returns active members' issuer-scoped subjects and display names after `members.read` authorization.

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

`migrations/001_oidc_identity_tenant_foundation.sql` creates the separate `workspace_auth` identity, organization, and membership foundation. `migrations/002_organization_administration.sql` adds role definitions and administrator-checked member/invitation/audit functions. `migrations/003_business_operations.sql` adds tenant-scoped projects, milestones, tasks, comments, opportunities, and finance entries with row-level security, verified member assignment checks, optimistic versions, and actor-attributed audit triggers. `migrations/004_workspace_workflows.sql` adds workflow notifications and user preferences. `migrations/005_durable_email_queue.sql` adds encrypted email outbox storage, safe worker claims and retries, per-tenant backlog limits, Resend event de-duplication, delivery status ordering, and admin-only delivery history. Each migration expects a schema-owner role; never apply it using `synexis_app`. Integration SQL tests are intended for disposable PostgreSQL only.

The seeded roles include `organization_admin`, `manager`, `finance_manager`, `finance_viewer`, and `member`. The feature branch wires project, task, opportunity, finance, notification, invitation, and admin delivery views into the ZITADEL session-backed frontend. The email scheduler is safe to run on multiple API instances because notification keys are unique and queue insertion is idempotent; workers claim jobs with database row locks. Scheduling controls are `NOTIFICATION_SCHEDULER_INTERVAL_MS`, `EMAIL_WORKER_INTERVAL_MS`, and `EMAIL_WORKER_BATCH_SIZE`; batch size is capped at 20 to keep sequential sends within the five-minute worker lease. Pending and processing jobs are capped at 1,000 per organization. Provider calls time out after 10 seconds; retries are exponential, capped at six hours, and limited to five attempts by default. A stale processing lease is recoverable after five minutes. Sent and terminal jobs erase encrypted message content; metadata and provider events remain for audit/history.

Email delivery requires server-only `RESEND_API_KEY`, `EMAIL_FROM`, and a stable 32-byte base64url `EMAIL_QUEUE_ENCRYPTION_KEY`. Webhook reconciliation additionally requires `RESEND_WEBHOOK_SECRET`. Missing email configuration disables invitation delivery; no plaintext code is returned to the browser. Do not expose these values through `VITE_*` settings or frontend bundles.

The migrations do not convert or drop Supabase tables, apply to Supabase, or modify the currently deployed database. Existing migrations refer to Supabase `auth.users`, `auth.uid()`, and roles; do not apply them unchanged to Oracle PostgreSQL. Initial organization/member provisioning must remain disabled until each intended person's subject has been confirmed through that person's authenticated Workspace Hub session and the production migration/API revision has passed review and testing.

## Oracle deployment configuration

Copy `api/.env.example` to `/opt/workspace-hub/api.env` as a root-owned mode-600 server file. The selected API origin is `https://api.workspace.synexistech.co.zw`; DNS, TLS, and its Nginx route must be checked separately. Set the API audience from a verified access token. Store the client secret, encryption key, and existing database password only on the server. Never commit the deployment env file.

The Compose file creates a dedicated `workspace-hub` API service, joins the existing external `synexis-workspace-private` network, and publishes only `127.0.0.1:4000`. It reuses the existing dedicated PostgreSQL container and persistent volume; it does not publish, recreate, or alter PostgreSQL. Full preflight, deployment, health-check, backup, and restore instructions are in [Oracle API deployment preparation](../docs/ORACLE_API_DEPLOYMENT.md). No deployment has been run.
