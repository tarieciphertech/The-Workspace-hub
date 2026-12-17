# Oracle backend and OIDC security

## Delivery boundary

The authentication foundation is merged on `main`. A healthy API endpoint or successful frontend deployment alone does not prove that a user completed ZITADEL sign-in; production readiness requires verifying the callback, restored session, own-profile access, and authorization denials with a real test identity.

## Authentication contract

The API accepts either a verified bearer JWT or an opaque server-side OIDC session. Bearer JWTs are validated using ZITADEL's HTTPS JWKS endpoint and require:

- exact issuer: `https://auth.synexistech.co.zw`
- the audience actually issued to the registered API client (still to be confirmed after client registration)
- present `exp`, `iss`, `aud`, and non-empty `sub` claims
- valid signature under a remote JWKS key and only RS256 or ES256

Expired, invalid-signature, wrong-issuer, wrong-audience, unsupported-algorithm, missing-claim, and missing-token cases return 401. The middleware stores only verified issuer and subject as the external identity key. Email and tenant values from the client do not establish identity or membership.

## Authorization and tenant context

The additive `workspace_auth` schema maps the exact verified (`issuer`, `subject`) pair to a local user, then to active organizations and roles. There is no just-in-time account or membership creation and no email-based identity linking. Any valid OIDC session can read its own verified session profile from `GET /v1/me`; without a mapped active membership it receives no organization memberships and cannot access company records or administrative operations.

An organization ID in a path is a requested selector only. The database rechecks (`issuer`, `subject`, organization ID) inside a transaction before the API sets `app.user_id` and `app.organization_id` with transaction-local `set_config(..., true)`. The protected organization query runs on that same transaction and is filtered by RLS. The connection is committed/rolled back and released before reuse.

The migration owner creates the identity tables; the `synexis_app` runtime role must not own them, be a superuser, or have `BYPASSRLS`. It receives no direct access to identity or membership tables, only execution of fixed `SECURITY DEFINER` lookup functions and RLS-filtered organization reads. Business tables still need their own additive RLS policies and must use the same transaction wrapper before any tenant data route is added.

## Database migration boundary

`api/migrations/001_oidc_identity_tenant_foundation.sql` is additive and is recorded as applied to the existing Oracle database in `docs/DEPLOYMENT_STATUS.md`. Do not reapply it or assume existing identity, user, organization, or membership rows; verify production state before any data change. Test any new migration in a disposable PostgreSQL database using a separate schema-owner role. Do not apply the Supabase migrations unchanged: they use `auth.users`, `auth.uid()`, Supabase roles, and policies. Preserve those files until a data-preserving replacement and rollback plan has been reviewed.

## Remaining integration gates

- Sign in to ZITADEL once, register the Workspace Hub OIDC client, and confirm its client ID, callback URL, and access-token audience.
- Test a live signed access token against the deployed JWKS, then test expired, wrong-issuer, wrong-audience, invalid-signature, and unsupported-algorithm tokens.
- Verify existing identities using exact issuer-and-subject mappings; do not infer links from an email or create users or memberships during login.
- Verify a valid identity without membership can read its own profile, while organization data and administrative requests remain denied.
- Add business API routes only after each query uses the authorized transaction context and RLS.
- Test tenant A versus tenant B, pooled-connection reuse, role ownership/BYPASSRLS, and migration rollback.
- Implement the frontend Authorization Code + PKCE replacement without a frontend secret. Remove Supabase authentication only after the whole path and data migration are implemented and tested.
- Back up the current database and test migration/restore before production authentication changes.

No OIDC client secret, database password, or signing key belongs in Git or a Vite variable. This worktree is not merged or deployed.
