# Oracle API deployment and operations

The profile-only sign-in API release `workspace-hub-api:codex-profile-unverified-email-a535efd` is running in production. Its container is healthy, publishes only `127.0.0.1:4000`, and reaches ZITADEL through the API-only `workspace-hub-api-egress` bridge. Both local and public `/health/ready` checks returned HTTP 200 after deployment. The discovery endpoint returned HTTP 200 from inside the API container. A fresh existing-user login displayed the user's name and email on My Profile; the email was explicitly marked as not asserted by ZITADEL.

The database remains healthy on the existing internal network only. No database, volume, migration, Nginx, or other service was changed for this API rollout. A live organization-data request returned 403 for the zero-membership session. An administrative invitation-list request returned 500 without data; administration must remain disabled until this endpoint returns a verified authorization denial and the required permission configuration is deployed.

## Repository inspection

- Frontend: React/Vite static site, deployed by `.github/workflows/deploy-pages.yml` to GitHub Pages.
- Backend: Node.js 22 Alpine image, Express 4, ES modules. Production start command is `node server.js` (`npm start` is an equivalent script).
- Bind behavior: Express listens on `0.0.0.0:${PORT:-4000}` inside the container. Compose publishes only `127.0.0.1:4000:4000` on the VPS.
- Health endpoints: `/health` checks the process; `/health/ready` checks PostgreSQL connectivity. Compose health-checks `/health/ready`.
- Logging: the API emits JSON request logs containing method, path without query string, status, and duration. It does not log headers, codes, tokens, passwords, or bodies. Compose rotates JSON logs at 10 MiB and keeps five files.
- Database: the API requires PostgreSQL. Existing deployment documentation identifies the dedicated Synexis database `synexis_workspace`, runtime role `synexis_app`, container `synexis-workspace-db`, private network `synexis-workspace-private`, and named volume `synexis_workspace_pg_data`. The deployment reuses that database service and volume; it does not create or recreate PostgreSQL.
- OIDC callback/logout: API routes are implemented as `GET /auth/callback` and `POST /auth/logout`. The exact Redirect URI is `https://api.workspace.synexistech.co.zw/auth/callback`; Post Logout URI is `https://workspace.synexistech.co.zw/`.

The database container and its network isolation were checked on the live VPS. PostgreSQL remains attached only to `synexis-workspace-private`.

## Isolation and persistence

The `workspace-hub` Compose project creates a separately named API container and attaches it to two networks: the existing internal `synexis-workspace-private` network for PostgreSQL, and a dedicated `workspace-hub-api-egress` bridge used only by the API for outbound HTTPS to ZITADEL. PostgreSQL remains on its original internal network and is not attached to the egress bridge. The API's only host port is bound to `127.0.0.1:4000` for the existing Nginx proxy; it has no public host binding, no local database port, no fixed container name, a read-only root filesystem, dropped Linux capabilities, no-new-privileges, and an init process.

The API itself is stateless. OIDC transactions and encrypted server-side sessions live in PostgreSQL, so persistent storage remains the existing PostgreSQL named volume `synexis_workspace_pg_data`. No new volume or database container is declared in the API Compose file; that avoids creating a duplicate database or affecting the already documented database service.

## Environment configuration

Create `/opt/workspace-hub/api.env` from `api/.env.example`, owned by root with mode `600`. Required server-only values:

- `DB_HOST` (defaults to `synexis-workspace-db`), `DB_PORT` (defaults to `5432`), `DB_NAME` (defaults to `synexis_workspace`), `DB_USER` (defaults to `synexis_app`), `SYNEXIS_APP_DB_PASSWORD`, and `DB_SSL`.
- `OIDC_ISSUER=https://auth.synexistech.co.zw`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_AUDIENCE`, and `OIDC_JWKS_URL` verified from the registered ZITADEL application and discovery document.
- `OIDC_REDIRECT_URI=https://api.workspace.synexistech.co.zw/auth/callback`.
- `OIDC_POST_LOGOUT_REDIRECT_URI=https://workspace.synexistech.co.zw/` and `APP_ORIGIN=https://workspace.synexistech.co.zw`.
- `OIDC_SESSION_ENCRYPTION_KEY`: a stable base64url-encoded 32-byte key. Generate it once on the server with `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`; keep a separate protected recovery copy. Do not regenerate it during upgrades.
- `WORKSPACE_HUB_IMAGE_TAG`: immutable release/image tag for rollback tracking.

The frontend has one public setting, `VITE_API_BASE_URL=https://api.workspace.synexistech.co.zw`. Do not put client secrets, database credentials, encryption keys, or tokens in Vite variables.

## Production checks still required

1. Complete a live login with an existing verified ZITADEL identity, then verify callback handling and session restoration.
2. Verify `/v1/me` returns that user's own profile when the identity has no organization membership.
3. Verify that same session is denied company-data and administrative operations.
4. Confirm intended production users have exact issuer-and-subject identity mappings before claiming that their existing records are linked. Do not link identities by email or provision memberships during sign-in. The production Oracle auth tables were previously found empty; Supabase records were not inspected.
5. Keep an encrypted off-host copy of the existing database backup and protected OIDC encryption key.

## Commands for a subsequent API release

Keep `/opt/workspace-hub/api.env` root-owned with mode `600`. Use an immutable release tag and validate/build the API Compose project before updating only the API service:

```bash
sudo docker compose -p workspace-hub \
  --env-file /opt/workspace-hub/api.env \
  -f /opt/workspace-hub/api/compose.api.yml config --quiet

sudo docker compose -p workspace-hub \
  --env-file /opt/workspace-hub/api.env \
  -f /opt/workspace-hub/api/compose.api.yml build --pull api
```

Start only the API service (it relies on the existing database):

```bash
sudo docker compose -p workspace-hub \
  --env-file /opt/workspace-hub/api.env \
  -f /opt/workspace-hub/api/compose.api.yml up -d --no-deps api

sudo docker compose -p workspace-hub \
  --env-file /opt/workspace-hub/api.env \
  -f /opt/workspace-hub/api/compose.api.yml ps
sudo docker compose -p workspace-hub \
  --env-file /opt/workspace-hub/api.env \
  -f /opt/workspace-hub/api/compose.api.yml logs --tail=100 api
curl -fsS http://127.0.0.1:4000/health
curl -fsS http://127.0.0.1:4000/health/ready
curl -fsS https://api.workspace.synexistech.co.zw/health/ready
```

After each update, verify container health, loopback-only port publishing, API-only egress network membership, PostgreSQL remaining on the internal network, public readiness, and ZITADEL discovery. A `running` container alone is not a successful deployment.

## Database migration, backup, and restore

Migration file: `api/migrations/001_oidc_identity_tenant_foundation.sql`. It is additive and creates the `workspace_auth` identity/membership schema and encrypted OIDC session/transaction table. This migration was applied to production before this API rollout after a disposable-database restore and verification; no migration was run during this rollout. Apply future migrations only after PostgreSQL CI/disposable-database verification and a checked backup, using the schema owner, never the application runtime role.

After those checks and a verified backup, the schema-owner command would be:

```bash
sudo docker exec -i synexis-workspace-db \
  psql -U postgres -d synexis_workspace -v ON_ERROR_STOP=1 \
  < /opt/workspace-hub/api/migrations/001_oidc_identity_tenant_foundation.sql
```

Create an encrypted/off-host database backup before migration and on a scheduled cadence. Example dump command, after confirming the container's database administrator account:

```bash
sudo install -d -o root -g root -m 700 /opt/workspace-hub/backups
set -o pipefail
sudo docker exec synexis-workspace-db pg_dump -U postgres -d synexis_workspace -Fc \
  | sudo tee "/opt/workspace-hub/backups/synexis_workspace-$(date -u +%Y%m%dT%H%M%SZ).dump" >/dev/null
sudo chmod 600 /opt/workspace-hub/backups/synexis_workspace-*.dump
sudo docker exec -i synexis-workspace-db pg_restore --list \
  < /opt/workspace-hub/backups/synexis_workspace-REPLACE_WITH_TIMESTAMP.dump
```

Verify each dump with `pg_restore --list` and copy it to encrypted off-host storage. Back up the protected API environment and the OIDC session-encryption key separately under encryption; the database dump alone cannot restore active OIDC sessions without that key.

For a restore drill, create a separate temporary database (never restore over the live database), then verify its schema and sample queries:

```bash
sudo docker exec synexis-workspace-db createdb -U postgres workspace_hub_restore_test
sudo docker exec -i synexis-workspace-db \
  pg_restore -U postgres -d workspace_hub_restore_test --exit-on-error \
  < /opt/workspace-hub/backups/synexis_workspace-REPLACE_WITH_TIMESTAMP.dump
```

Do not remove, rename, or recreate `synexis_workspace_pg_data` as part of an application deployment. No backup or restore was performed for this API rollout.

## Upgrade and rollback

Use a new immutable `WORKSPACE_HUB_IMAGE_TAG` for each reviewed release. Run Compose config validation, build that tag, then update only the API service with `up -d --no-deps api`. For rollback, restore the previous image tag and recreate only the API container. Database migrations require a separately reviewed forward or restore plan; do not assume an application rollback reverses a schema migration.
