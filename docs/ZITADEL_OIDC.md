# ZITADEL OIDC login foundation

## Current integration boundary

The static Vite frontend is deployed through GitHub Pages. The Node API runs as a separate container, publishes only `127.0.0.1:4000` on the host, and has outbound HTTPS through the API-only `workspace-hub-api-egress` bridge. The public API hostname is `api.workspace.synexistech.co.zw`; its HTTPS readiness endpoint and ZITADEL discovery endpoint have been verified. The backend callback is implemented at `GET /auth/callback`. Register this exact URI:

```text
https://api.workspace.synexistech.co.zw/auth/callback
```

Do not register the example hostname in `api/.env.example`.

The post-logout return route is the deployed frontend root:

```text
https://workspace.synexistech.co.zw/
```

The callback returns a successful login to the frontend root. GitHub Pages directly serves `/`, and the callback itself terminates on the Node API, so it does not depend on Pages SPA deep-link fallback behavior.

The API root `GET /` intentionally returns JSON endpoint metadata; it does not redirect to the frontend or initiate authentication. Nginx proxies the API hostname to the API service. Users start authentication from the frontend's explicit Sign in action, which navigates to `/auth/login`.

When `VITE_API_BASE_URL` is configured, the frontend uses ZITADEL as its sole sign-in path and restores the opaque API session before checking `GET /v1/me`. It does not require a parallel Supabase login. Every verified session can reach the basic Workspace Hub interface and its own identity profile, including when no local identity or organization membership is provisioned. That profile-only state does not expose company records or administrative functions. Organization routes still require an exact issuer-and-subject identity mapping, an active membership, and the required database permission. Browser-local preview mode is restricted to development builds with no configured authentication provider.

## Flow and session security

- The browser navigates to `GET /auth/login`; the API fetches the ZITADEL discovery document and builds an Authorization Code request with `state`, `nonce`, and an S256 PKCE challenge.
- The API stores the state, nonce, and verifier in PostgreSQL under a hash of a random short-lived transaction cookie. The cookie is `Secure`, `HttpOnly`, host-only, and `SameSite=Lax`.
- `GET /auth/callback` consumes the one-time transaction, exchanges the code server-to-server with the Web client secret and verifier, and verifies the ID-token signature using the discovered JWKS. It pins allowed signing algorithms to RS256/ES256 and validates issuer, audience, expiry, subject, and nonce.
- The API stores the ID token only in an AES-256-GCM encrypted PostgreSQL payload because it is needed as the logout hint; the access token is discarded after exchange. The browser receives only a random opaque HttpOnly session cookie; the cookie value is stored as a SHA-256 hash. The cookie expires at the earlier of the access-token expiry, ID-token expiry, or eight hours.
- `GET /auth/session` restores the session without exposing tokens. `POST /auth/logout` requires the exact configured frontend Origin and a custom request header, deletes the local session, and returns a ZITADEL end-session URL with the registered post-logout URI and ID-token hint.
- Tenant IDs, roles, and memberships continue to come from the backend identity/membership database. Browser API requests can authenticate with the opaque session cookie (bound to the configured Origin and custom request header); server-to-server API requests can use bearer access tokens, which are still signature/issuer/audience/expiry verified against JWKS. No values from browser state or token profile claims are used for authorization.

The authorization request asks for `openid profile email` plus the configured ZITADEL project audience scope. The API maps `name` from the verified ID token or subject-matched UserInfo response, falling back only to the same source's `given_name` and `family_name`. My Profile can display the email claim with its verification state; invitation acceptance still requires `email_verified: true` from the same claim source. Missing claims remain empty, and no identity fields are inferred from `sub` or used for account linking. Callback diagnostics record only whether standard claim fields were present and their verification-claim type, plus whether normalized fields were resolved; claim values, tokens, and subjects are never logged.

The session encryption key must be generated once, kept server-side, and included in the protected backup set. Losing it invalidates stored OIDC sessions; it does not invalidate the ZITADEL client or the user identities.

## ZITADEL application registration

Use the confidential **Web** application, Authorization Code flow, and PKCE S256. Register exactly:

- Redirect URI: `https://api.workspace.synexistech.co.zw/auth/callback`
- Post Logout URI: `https://workspace.synexistech.co.zw/`

Keep the redirect URI exact, including path and trailing slash behavior. The callback path is fixed to `/auth/callback` in API configuration validation. Do not add wildcard redirect URIs.

The API verifies access tokens against the configured API audience as a separate check. Set `OIDC_AUDIENCE` to the actual audience value present in a test access token for the registered application; do not infer it from the project display name or project ID.

## Environment variables

### Public frontend

- `VITE_API_BASE_URL`: HTTPS origin of the public API, with no path. This is public configuration and contains no secret.
- Existing `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` remain in use for the existing workspace data path.

### Server-only API

- `OIDC_ISSUER=https://auth.synexistech.co.zw`
- `OIDC_CLIENT_ID`: confidential Web application client ID.
- `OIDC_CLIENT_SECRET`: confidential Web application secret.
- `OIDC_REDIRECT_URI`: exact API HTTPS origin plus `/auth/callback`.
- `OIDC_POST_LOGOUT_REDIRECT_URI=https://workspace.synexistech.co.zw/`
- `APP_ORIGIN=https://workspace.synexistech.co.zw`
- `OIDC_AUDIENCE`: verified API audience claim.
- `OIDC_JWKS_URL`: discovery JWKS URI (currently expected at `https://auth.synexistech.co.zw/oauth/v2/keys`; confirm against live discovery).
- `OIDC_SESSION_ENCRYPTION_KEY`: base64url encoding of exactly 32 random bytes.
- Existing `DB_*` values, including `DB_PASSWORD`, remain server-only.

No OIDC secret, access token, refresh token, or encryption key belongs in a `VITE_` variable or Git.

## Database and deployment

Migrations 001 and 002 are applied to Oracle PostgreSQL after disposable-database verification. Migration 001 creates the encrypted OIDC transaction/session table and identity foundation. Migration 002 adds role definitions and permission-checked member, invitation, and audit functions. It seeds static role definitions only; it did not create users, organizations, memberships, invitations, or administrator assignments. Migration 003 and business-resource data remain undeployed.

The API is deployed and reachable over HTTPS. The API-only egress bridge provides ZITADEL discovery/token-exchange access while PostgreSQL remains on its original internal network. A fresh existing-user login was verified in production: the profile displays name and email from subject-matched UserInfo, with email verification accurately shown as unasserted. An unauthenticated invitation-list request returned 401; the authenticated zero-membership session received 403 for organization, finance, member-list, invitation-list, and audit requests.

The previous invitation-list HTTP 500 was caused by the missing `admin_list_invitations` PostgreSQL function (SQLSTATE `42883`) because migration 002 had not been applied. The API now returns a sanitized 503 for a missing database function rather than misreporting it as an authorization denial. Authorized administrator access and denials for ordinary/unprovisioned identities passed disposable-PostgreSQL tests. Production currently has no identity, organization, or membership records, so no live administrator exists for a positive 200 test; none was created.

Production setup, after the API hostname has valid DNS/TLS and the proxy route is reviewed:

1. Generate a 32-byte encryption key on the server: `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`.
2. Store the server-only variables in the protected API environment file; do not copy them into the frontend environment.
3. Apply and verify the additive database migration after a tested backup.
4. Configure the real API HTTPS origin to route `/auth/*` and `/v1/*` to the Node API while keeping port 4000 private.
5. Set `OIDC_REDIRECT_URI=https://api.workspace.synexistech.co.zw/auth/callback` and `VITE_API_BASE_URL=https://api.workspace.synexistech.co.zw`.
6. Register the exact callback and post-logout URIs above in the ZITADEL Web application.
7. Deploy the frontend change only after validation passes; it must target the already reachable API origin.

The existing Supabase authentication and data code remains present and unchanged as the active workspace data path. OIDC login should not be treated as a full application migration: business routes, membership provisioning, and a reviewed migration of Supabase-specific tables/RLS are still needed before Supabase can be retired.

## Local verification

```bash
cd api
npm test
cd ..
npm test
npm run build
```

The OIDC tests mock ZITADEL endpoints and keys; the production login and profile-only authorization behavior were also verified with an existing Synexis account. CI passed the API tests, frontend build, and disposable-PostgreSQL migration checks. Local frontend tests (15/15), API tests (62/62), and `npm run build` passed.
