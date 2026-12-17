# Synexis Workspace Hub — Deployment Status

## Frontend

- Production site: `https://workspace.synexistech.co.zw/` (GitHub Pages).
- `.github/workflows/deploy-pages.yml` deploys changes pushed to `main`.
- Commit `a535efd` is published; the Pages deployment workflow succeeded.
- A fresh existing-user sign-in was verified in the live browser. My Profile displays the identity-provider name and email, labels the email “Not asserted by ZITADEL,” and shows zero active organization memberships.

## Oracle API and database

- API release: `workspace-hub-api:codex-admin-authz-76eb238`.
- The API container is healthy and publishes port 4000 only at `127.0.0.1`.
- Local and public `https://api.workspace.synexistech.co.zw/health/ready` requests returned HTTP 200 after deployment.
- ZITADEL discovery returned HTTP 200 from inside the API container.
- API network: the existing internal `synexis-workspace-private` network for PostgreSQL, plus API-only `workspace-hub-api-egress` for outbound HTTPS.
- PostgreSQL remains healthy and attached only to `synexis-workspace-private`; its container and named volume were not recreated.
- Existing Nginx routing was not modified during this API rollout.
- Migration 002 was applied after a verified custom-format database backup. Migration 003 was not applied.
- Migration 002 installed five static role definitions and guarded admin functions. It created no users, external identities, organizations, memberships, invitations, or administrator assignments.

## Authentication and access status

- A fresh verified ZITADEL session reached the Workspace Hub and loaded `/v1/me` with zero memberships. The live profile displayed the actual name and email without linking by email or creating a local user or membership.
- The authorization request includes `openid profile email`. Value-free callback diagnostics showed the ID token lacked the standard name/email claims, while the subject-matched UserInfo response included name, given name, family name, and email but did not assert `email_verified`. The UI therefore displays the email as unverified. Invitation acceptance still requires a positively asserted verified-email claim.
- The prior invitation-list HTTP 500 was caused by the absent migration 002 function (`admin_list_invitations`; PostgreSQL SQLSTATE `42883`). The API now maps only missing-function errors to a sanitized HTTP 503; database permission denials remain HTTP 403.
- After migration and API rollout, an unauthenticated invitation-list request returned 401. The authenticated zero-membership session received HTTP 403 for organization, finance, member-list, invitation-list, and audit requests. `/v1/me` remained HTTP 200.
- Disposable-PostgreSQL tests verified that an authorized organization administrator can list invitations, while an unprovisioned identity, ordinary member, and administrator from another organization are denied. Other permitted membership/invitation/audit operations also passed their migration tests.
- Exact ZITADEL issuer and subject remain the identity key; there is no email-based auto-linking or membership provisioning during login.

## Validation and remaining work

- GitHub validation and Pages deployment succeeded for `76eb238`. Local frontend tests (15/15), API tests (62/62), and `npm run build` passed. CI passed API/build checks and all three disposable-PostgreSQL migrations, including the updated invitation authorization cases.
- Production API readiness, OIDC discovery, loopback-only port binding, API-only egress, and PostgreSQL's private-network isolation are verified. The API runtime role can execute the admin functions but cannot directly select invitation or audit tables.
- Production currently has no identity, organization, or membership records, so there is no existing administrator account for a live positive authorization test. No test user or membership was created. Positive admin access is verified in disposable PostgreSQL; live administrator access remains unverified until an approved administrator is provisioned separately.
- Migration 003 and business-resource operations remain undeployed. Do not treat this change as enabling company-data access.
- The existing database backup remains on the VPS; an encrypted off-host copy is still needed for disaster recovery.

See [Oracle API deployment and operations](ORACLE_API_DEPLOYMENT.md) for deployment checks and rollback instructions.
