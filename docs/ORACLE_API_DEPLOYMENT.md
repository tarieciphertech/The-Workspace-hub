# Oracle API deployment preparation

This file prepares a later deployment. The commands below have **not** been run on the VPS. No DNS, Nginx, Docker, database, or volume configuration was changed.

## Repository inspection

- Frontend: React/Vite static site, deployed by `.github/workflows/deploy-pages.yml` to GitHub Pages.
- Backend: Node.js 22 Alpine image, Express 4, ES modules. Production start command is `node server.js` (`npm start` is an equivalent script).
- Bind behavior: Express listens on `0.0.0.0:${PORT:-4000}` inside the container. Compose publishes only `127.0.0.1:4000:4000` on the VPS.
- Health endpoints: `/health` checks the process; `/health/ready` checks PostgreSQL connectivity. Compose health-checks `/health/ready`.
- Logging: the API emits JSON request logs containing method, path without query string, status, and duration. It does not log headers, codes, tokens, passwords, or bodies. Compose rotates JSON logs at 10 MiB and keeps five files.
- Database: the API requires PostgreSQL. Existing deployment documentation identifies the dedicated Synexis database `synexis_workspace`, runtime role `synexis_app`, container `synexis-workspace-db`, private network `synexis-workspace-private`, and named volume `synexis_workspace_pg_data`. The deployment reuses that database service and volume; it does not create or recreate PostgreSQL.
- OIDC callback/logout: API routes are implemented as `GET /auth/callback` and `POST /auth/logout`. The exact Redirect URI is `https://api.workspace.synexistech.co.zw/auth/callback`; Post Logout URI is `https://workspace.synexistech.co.zw/`.

These database and network names come from the repository's deployment inventory and have not been verified against the live VPS in this task.

## Isolation and persistence

The `workspace-hub` Compose project creates a separately named API container and joins the existing private Synexis network so it can reach its already dedicated database. The API has no public host binding, no local database port, no fixed container name, a read-only root filesystem, dropped Linux capabilities, no-new-privileges, and an init process.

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

## Pre-deployment blockers to verify

1. Confirm `api.workspace.synexistech.co.zw` resolves to `129.151.191.134`. This task does not change DNS.
2. Confirm a valid TLS certificate covers the API hostname and that ACME renewal remains available. No certificate was inspected or changed here.
3. Inspect the VPS for a conflict on `127.0.0.1:4000`, the Compose project/container name, network/database reachability, disk space, and current container health before starting anything.
4. Confirm the existing database container, network, database, role, and named volume match the repository inventory. Do not recreate the database or volume.
5. Register the exact Redirect URI and Post Logout URI in the ZITADEL confidential Web application. Keep the client ID/secret on the server; determine the API audience from a verified access token before setting `OIDC_AUDIENCE`.
6. Apply the additive identity/session migration only after testing it against a disposable PostgreSQL database and creating/verifying a backup. The migration has not been applied.
7. Review and add a dedicated Nginx virtual host for `api.workspace.synexistech.co.zw` that forwards HTTPS traffic to `127.0.0.1:4000`, preserves ACME handling, and passes `Host`, `X-Forwarded-For`, and `X-Forwarded-Proto`. Do not edit or reload Nginx until its existing configuration has been inspected and a config test succeeds.

## Deployment commands for a later approved release

First place a reviewed release checkout in `/opt/workspace-hub`, create and protect its server environment file, and complete the blockers above. Then validate and build the API Compose project:

```bash
sudo docker compose -p workspace-hub \
  --env-file /opt/workspace-hub/api.env \
  -f /opt/workspace-hub/api/compose.api.yml config --quiet

sudo docker compose -p workspace-hub \
  --env-file /opt/workspace-hub/api.env \
  -f /opt/workspace-hub/api/compose.api.yml build --pull api
```

After explicit deployment approval and successful preflight, start only the API service (it relies on the existing database):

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

Check the OIDC discovery document and JWKS after HTTPS routing is active, then test login, callback, session restore, logout, and tenant membership with a test account. A `running` container alone is not a successful deployment.

## Database migration, backup, and restore

Migration file: `api/migrations/001_oidc_identity_tenant_foundation.sql`. It is additive and creates the `workspace_auth` identity/membership schema and encrypted OIDC session/transaction table. Do not apply until its PostgreSQL CI/disposable-database verification passes and the existing database configuration is checked. Apply it with the schema owner, never the application runtime role.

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

Do not remove, rename, or recreate `synexis_workspace_pg_data` as part of an application deployment. No backup or restore was performed in this task.

## Upgrade and rollback

Use a new immutable `WORKSPACE_HUB_IMAGE_TAG` for each reviewed release. Run Compose config validation, build that tag, then update only the API service with `up -d --no-deps api`. For rollback, restore the previous image tag and recreate only the API container. Database migrations require a separately reviewed forward or restore plan; do not assume an application rollback reverses a schema migration.
