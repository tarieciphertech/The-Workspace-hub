# Oracle backend and OIDC implementation

## Delivery boundary

This implementation is developed on `feat/oracle-oidc-tenant-foundation`. It is not deployed and does not alter the production database.

## Authentication contract

The API verifies bearer access tokens using the configured OIDC issuer and remote JWKS. Required server-only settings:

- `OIDC_ISSUER`: exact issuer URL from the identity provider
- `OIDC_AUDIENCE`: API audience expected in access tokens
- `OIDC_JWKS_URL`: provider's published JWKS endpoint

The verifier accepts RS256 and ES256 signatures, checks issuer and audience, and requires a non-empty subject. It does not trust identity or tenant IDs supplied in request bodies or query strings.

The verified OIDC `sub` is an external identity key, not a local database user ID. The next database migration must map the pair (`issuer`, `subject`) to a local user record.

## Authorization contract

Authentication and authorization are separate. After token verification, API services must:

1. Resolve the local user from the verified issuer and subject.
2. Load active organization memberships and role grants from PostgreSQL.
3. Require an explicit organization selection for tenant-scoped operations.
4. Validate that the user is an active member of that organization.
5. Begin a database transaction and set tenant/user context with transaction-local settings.
6. Perform tenant-scoped queries inside that transaction only.
7. Clear context automatically at transaction end; never rely on session-level settings with a pooled connection.

The API must never accept a tenant ID as proof of access. PostgreSQL policies must verify the transaction-local context against active membership. The runtime DB role must not own protected tables, have BYPASSRLS, or have privileges to disable row-level security.

## Database migration plan

The existing Supabase SQL files are reference material only. They contain `auth.users`, `auth.uid()`, Supabase roles, and RLS assumptions that cannot be applied unchanged to Oracle PostgreSQL.

The Oracle migration will be additive and reviewed before execution. It will establish local users, external OIDC identities, organizations, memberships, role/permission grants, and tenant-context functions before converting operational tables away from Supabase-specific foreign keys. Existing data must be backed up and mapped before any constraint is replaced.

## Deployment gates

Do not deploy until all of the following are verified:

- Identity provider issuer, audience, and JWKS URL are confirmed from the actual Synexis OIDC application.
- Invalid, expired, wrong-issuer, and wrong-audience tokens return 401.
- A valid token without membership cannot read tenant data.
- A member of tenant A cannot read or mutate tenant B.
- Connection-pool reuse does not leak tenant context between requests.
- Runtime role is non-owner and does not have BYPASSRLS.
- Migrations have a tested backup and rollback/restore procedure.
- Existing Oracle applications and containers remain healthy.

No OIDC secrets, client secrets, or database passwords belong in Git or Vite variables.
