# Synexis Workspace Hub — Deployment Status

Updated: 2026-12-14

## Frontend

- Repository: `tarieciphertech/The-Workspace-hub`, default branch `main`.
- Build: React + Vite, Node.js 22.
- GitHub Actions deployment workflow: `.github/workflows/deploy-pages.yml`.
- Build validation workflow: `.github/workflows/validate.yml`.
- Production custom domain: `https://workspace.synexistech.co.zw/`.
- `public/CNAME` contains `workspace.synexistech.co.zw`; `vite.config.js` uses `/`, matching the custom-domain root.
- The Pages workflow builds and deploys on `main`; a feature branch does not deploy by itself. Source configuration does not prove that the current live deployment is healthy.

### GitHub Pages setup and verification

1. Open repository **Settings → Pages** and confirm **GitHub Actions** is the source.
2. Open **Actions → Deploy Workspace Hub to GitHub Pages** and verify the latest production run.
3. Test the custom domain, assets, root route, and authentication callback return.

## Oracle backend and database

The dedicated Synexis PostgreSQL service is already provisioned on the existing Oracle host:

- Compose directory: `/opt/synexis-workspace`
- Database container: `synexis-workspace-db`
- Database: `synexis_workspace`
- App database role: `synexis_app` (least-privilege, non-superuser)
- Private Docker network: `synexis-workspace-private`
- Persistent volume: `synexis_workspace_pg_data`
- Environment file: `/opt/synexis-workspace/.env` (root-owned, mode 600)
- PostgreSQL has no published host port; keep it private.

Existing MeritMatrix, HomeBridge, Cypher and other host services must remain untouched.

### Production work completed on 2026-12-14

- Recovered the existing `synexis-workspace-db` container in place. It is PostgreSQL 16.15 and is healthy on `synexis-workspace-private`; its existing named volume remains attached.
- The stopped container had exited cleanly after a fast-shutdown request. The init script was unreadable to the container's unprivileged PostgreSQL process. Its original file was backed up and its mode corrected from `0500` to `0444`; the existing data directory was not reinitialized.
- Created the missing `synexis_app` login using the already configured server-side password, with no superuser, database-creation, role-creation, replication, or `BYPASSRLS` privileges. Connectivity was verified.
- Created `/opt/workspace-hub/backups/synexis_workspace-20261214T173425Z.dump` (root-owned, mode `0600`). Its archive catalog was checked and it was restored into a temporary PostgreSQL 16 database. The disposable copy was migrated and passed the rollback-only tenant isolation SQL test, then the temporary database was removed.
- Applied `api/migrations/001_oidc_identity_tenant_foundation.sql` to production. The five `workspace_auth` tables exist; the app role can call the identity resolver and cannot directly read membership rows. The database remains healthy.
- Added a dedicated Nginx virtual host and a Let's Encrypt certificate for `api.workspace.synexistech.co.zw` (expires 2027-03-14). The HTTP challenge route remains available and redirects other HTTP requests to HTTPS. The Nginx configuration passed `nginx -t` before reload.
- Staged the API source in `/opt/workspace-hub/api` and built image `workspace-hub-api:codex-zitadel-browser-oidc-20261214`. The Compose project validates as one API service, bound only to `127.0.0.1:4000`, using the existing database and private network. No API container has been started.

### Remaining blockers

- The API image is built but not running. The protected API environment file has not been created because a ZITADEL confidential Web application client ID, client secret, and verified access-token audience are not available on the VPS or in the repository. Do not substitute guessed values.
- The production API hostname resolves to the VPS and now has a valid API-specific certificate and Nginx route. Until the API container starts, `/health` through HTTPS returns a gateway error.
- The repository changes remain on an unmerged feature branch. GitHub Pages deploys only from `main`; the feature branch has not been deployed.
- Frontend business data still uses the existing Supabase client. OIDC login does not replace that data path or migrate Supabase-specific tables and RLS policies.
- The database migration was tested on a restored PostgreSQL 16 copy and applied to production. User and organization membership provisioning remains a controlled backend task; no users or memberships were invented.
- ZITADEL login, callback, session restoration, and logout have only been unit-tested with mock provider responses. A live login cannot run until the Web client is registered with the exact redirect and logout URIs, server-only credentials and actual API audience are installed, and the API is running.
- The verified backup is currently on the VPS only. An encrypted off-host copy is still required for disaster recovery.

**Important:** A successful GitHub Pages deployment only publishes the frontend. It does not establish the API callback or complete the data migration. Keep the current Supabase integration available until OIDC, the business API, tenant checks, and migrations are separately tested. Do not enter confidential company records in Preview mode.

See [ORACLE_PRODUCTION_CHANGELOG.md](ORACLE_PRODUCTION_CHANGELOG.md) for the production change record and rollback steps.
