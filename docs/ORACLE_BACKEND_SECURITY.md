# Oracle backend and OIDC security

## Delivery boundary

The foundation is being prepared in a local worktree based on `feat/oracle-oidc-tenant-foundation`. The existing PR remains a draft, and the frontend, production database, and running authentication path have not been changed.

## Authentication contract

The API validates bearer JWTs using ZITADEL's HTTPS JWKS endpoint. It requires:

- exact issuer: `https://auth.synexistech.co.zw`
- the audience actually issued to the registered API client (still to be confirmed after client registration)
- present `exp`, `iss`, `aud`, and non-empty `sub` claims
- valid signature under a remote JWKS key and only RS256 or ES256

Expired, invalid-signature, wrong-issuer, wrong-audience, unsupported-algorithm, missing-claim, and missing-token cases return 401. The middleware stores only verified issuer and subject as the external identity key. Email and tenant values from the client do not establish identity or membership.

## Authorization and tenant context

The additive `workspace_auth` schema maps (`issuer`, `subject`) to a local user, then to active organizations and roles. There is no just-in-time account creation. A valid OIDC user without an explicitly provisioned active membership is denied.

An organization ID in a path is a requested selector only. The database rechecks (`issuer`, `subject`, organization ID) inside a transaction before the API sets `app.user_id` and `app.organization_id` with transaction-local `set_config(..., true)`. The protected organization query runs on that same transaction and is filtered by RLS. The connection is committed/rolled back and released before reuse.

The migration owner creates the identity tables; the `synexis_app` runtime role must not own them, be a superuser, or have `BYPASSRLS`. It receives no direct access to identity or membership tables, only execution of fixed `SECURITY DEFINER` lookup functions and RLS-filtered organization reads. Business tables still need their own additive RLS policies and must use the same transaction wrapper before any tenant data route is added.

## Database migration boundary

`api/migrations/001_oidc_identity_tenant_foundation.sql` is not applied. Review and test it in a disposable PostgreSQL database using a separate schema-owner role. It is designed to stop if the runtime role is missing or privileged. Do not apply the Supabase migrations unchanged: they use `auth.users`, `auth.uid()`, Supabase roles, and policies. Preserve those files until a data-preserving replacement and rollback plan has been reviewed.

## Remaining integration gates

- Sign in to ZITADEL once, register the Workspace Hub OIDC client, and confirm its client ID, callback URL, and access-token audience.
- Test a live signed access token against the deployed JWKS, then test expired, wrong-issuer, wrong-audience, invalid-signature, and unsupported-algorithm tokens.
- Provision local users and active memberships explicitly; verify a valid identity without membership receives 403.
- Add business API routes only after each query uses the authorized transaction context and RLS.
- Test tenant A versus tenant B, pooled-connection reuse, role ownership/BYPASSRLS, and migration rollback.
- Implement the frontend Authorization Code + PKCE replacement without a frontend secret. Remove Supabase authentication only after the whole path and data migration are implemented and tested.
- Back up the current database and test migration/restore before production authentication changes.

No OIDC client secret, database password, or signing key belongs in Git or a Vite variable. This worktree is not merged or deployed.
