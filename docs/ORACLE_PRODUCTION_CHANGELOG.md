# Oracle production change record

## 2026-12-17 — Admin authorization repair

1. Confirmed the production invitation-list failure was a missing migration: `workspace_auth.admin_list_invitations` and the migration 002 role/invitation schema were absent; PostgreSQL returned SQLSTATE `42883`, which the previous API handler surfaced as HTTP 500.
2. Before changes, backed up the current API `server.js`, migration 001 SQL, and database to `/opt/workspace-hub/backups/api-authz-before-76eb238/`. The custom-format database dump passed `pg_restore --list`; it is mode `0600`.
3. Applied additive migration 002 as `synexis_bootstrap` after CI/disposable-PostgreSQL tests. The migration installed five static role definitions and protected admin functions. No production users, external identities, organizations, memberships, invitations, or administrator assignments were created. Migration 003 was not applied.
4. Deployed `workspace-hub-api:codex-admin-authz-76eb238` by recreating only the API service. The database container and volume were not recreated. The runtime role can execute admin functions but cannot directly select invitation or audit tables.
5. Verified local/public API readiness and ZITADEL discovery; unauthenticated invitation listing returns 401. The existing authenticated zero-membership session receives 403 for organization, finance, member-list, invitation-list, and audit requests, while `/v1/me` remains 200.
6. Disposable-PostgreSQL tests verify that an authorized organization administrator can list invitations and that an unprovisioned identity, ordinary member, or admin from another organization is denied. Production currently has no identities, organizations, or memberships, so positive admin access was not tested live and no admin fixture was created.

Date: 2026-12-14 (Africa/Harare)

## Completed changes

1. Started the existing `synexis-workspace-db` container in place; it is PostgreSQL 16.15, healthy, and still uses `synexis_workspace_pg_data` on the private `synexis-workspace-private` network. The container was not recreated.
2. Backed up `/opt/synexis-workspace/db/init/01-create-app-role.sh` to `/opt/workspace-hub/backups/01-create-app-role.sh.before-mode-fix`, then changed the source file mode from `0500` to `0444`. This makes the mounted script readable to the container's unprivileged PostgreSQL user for a future empty-cluster initialization. It did not rerun initialization.
3. Created the missing `synexis_app` login from the existing server-side `SYNEXIS_APP_DB_PASSWORD`; its verified role flags are non-superuser, no `CREATEDB`, no `CREATEROLE`, no replication, and no `BYPASSRLS`. It can connect to `synexis_workspace`.
4. Created `/opt/workspace-hub/backups/synexis_workspace-20261214T173425Z.dump` with mode `0600`. `pg_restore --list` accepted the custom archive. The archive was restored into a temporary PostgreSQL 16 database; the migration and rollback-only tenant isolation SQL test passed there. The temporary database was removed afterward. No off-host backup was made.
5. Applied `api/migrations/001_oidc_identity_tenant_foundation.sql` to `synexis_workspace` after the backup and disposable restore/migration test. It created five `workspace_auth` tables. Verified the application role can execute the identity resolver and cannot directly select membership rows. No user or membership rows were added.
6. Added `/etc/nginx/sites-available/api-workspace-hub` and its enabled symlink. HTTP preserves `/.well-known/acme-challenge/` through `/var/www/certbot`; other HTTP requests redirect to HTTPS. HTTPS uses the new certificate and proxies to `127.0.0.1:4000`. Access logging is disabled in this virtual host to avoid recording OIDC authorization query parameters.
7. Obtained `/etc/letsencrypt/live/api.workspace.synexistech.co.zw/fullchain.pem` and its key without replacing another certificate. The certificate covers the API hostname and expires 2027-03-14. Certbot configured renewal using the webroot challenge.
8. Ran `nginx -t` successfully before reload. Existing virtual-host files were not edited.
9. Staged API source under `/opt/workspace-hub/api` and built `workspace-hub-api:codex-zitadel-browser-oidc-20261214`. The API container has not been started; port 4000 remains unbound.

## Current blockers

- No ZITADEL confidential Web client ID, client secret, or verified access-token audience was present in the VPS environment or repository. No API environment file was created and no guessed credentials were used.
- The API container is not running, so `https://api.workspace.synexistech.co.zw/health` currently cannot return a successful API response.
- Frontend data operations still use Supabase. The OIDC addition is not a completed Supabase replacement, and the feature branch has not been deployed to GitHub Pages.
- The verified database backup is local to the VPS and needs an encrypted off-host copy.

## Rollback

### API and Nginx

No API container is running, so there is no API service to stop or roll back. To remove only the new API virtual host and restore the former default handling for this hostname:

```bash
sudo rm /etc/nginx/sites-enabled/api-workspace-hub
sudo nginx -t && sudo systemctl reload nginx
```

The certificate and disabled file under `sites-available` may remain for a later retry; removing either is unnecessary. The built image can also remain unused. Do not remove the database volume.

### Database

The pre-migration backup is `/opt/workspace-hub/backups/synexis_workspace-20261214T173425Z.dump`. Do not restore over the current database or drop `workspace_auth` automatically. If recovery is required, restore that dump into a separately named database, verify it, then explicitly repoint the Workspace Hub API to that database. This preserves the current production database for investigation and avoids destroying any records created after this change.

The role-init script's previous copy and mode are in `/opt/workspace-hub/backups/01-create-app-role.sh.before-mode-fix`; restore it only if intentionally reverting to the known failing initialization behavior.
