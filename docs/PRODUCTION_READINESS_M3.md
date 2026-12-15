# Milestone 3 production readiness and recovery

This document describes the Milestone 3 email implementation and the release boundary. As of 2026-12-15, the Oracle API is still running commit `99706acd1283694d03abb763ac4cb460fc14082c`; public API liveness/readiness and frontend requests returned HTTP 200. No Milestone 3 API deployment or production migration was performed by this work.

## Release inputs and secrets

Configure these in the server-only `/opt/workspace-hub/api.env` file (root-owned, mode `0600`):

- Existing database, ZITADEL client, OIDC issuer/audience/JWKS, API callback, frontend origin, database password, and `OIDC_SESSION_ENCRYPTION_KEY` values remain required as documented in `api/.env.example`.
- `RESEND_API_KEY` and `EMAIL_FROM` configure the provider. Without them, invitation delivery fails closed.
- `EMAIL_QUEUE_ENCRYPTION_KEY` is a separate, stable 32-byte base64url key for AES-256-GCM encrypted outbox payloads. Generate it once on the server with `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`. Back it up with the database; losing it makes queued messages undecryptable.
- `RESEND_WEBHOOK_SECRET` is the server-only `whsec_...` secret. Configure the provider to POST events to `https://api.workspace.synexistech.co.zw/webhooks/resend` and retain the signing secret in the server environment.
- `NOTIFICATION_SCHEDULER_INTERVAL_MS` (default `60000`), `EMAIL_WORKER_INTERVAL_MS` (default `5000`), and `EMAIL_WORKER_BATCH_SIZE` (default `10`, maximum `20`) bound the scheduler and worker cadence. The batch limit keeps sequential sends within the five-minute worker lease. Values are validated at startup.

Never place any of these values in `VITE_*`, frontend source, issue comments, CI output, or logs. Do not rotate either encryption key without a coordinated maintenance plan.

## Queue, worker, and reminder operation

Migration 005 adds `workspace_auth.email_outbox` and `workspace_auth.email_provider_events`. Recipient addresses, message bodies, and invitation codes are encrypted with AES-256-GCM and authenticated against tenant/job metadata; the recipient lookup value is keyed. Invitation rows and their queue jobs are committed in one database transaction. Queue operations are idempotent and cap pending/processing jobs at 1,000 per organization.

The API starts one bounded worker and notification scheduler per instance. The database claims work with `FOR UPDATE SKIP LOCKED`; unique notification keys and idempotent inserts make the scheduler safe across instances. A worker lease expires after five minutes, and provider calls time out after ten seconds. The configured batch is capped at 20 jobs to keep sequential processing within the lease. Transient errors use exponential backoff capped at six hours and a maximum of five attempts by default. Jobs that exhaust attempts are terminally failed; pending invitations are revoked. Sent and terminal jobs erase encrypted payloads. Provider event IDs are unique, and delivery status advances by provider event timestamp with deterministic tie handling, including provider events received before send confirmation. Provider events and delivery transitions are visible in organization audit history; admin delivery records are organization-authorized.

Email reminders are derived from due workspace notifications and are eligible only when the recipient has a verified address, an active organization membership, email notifications enabled, and the notification category enabled. The database job key is derived from the notification ID, preventing duplicate email jobs. A failed terminal job is not silently recreated.

The API container runs the bounded worker alongside the API; no separately managed worker process exists. Configure these variables on the API container and deploy the reviewed API image to apply changes. Monitor pending/failed counts and queue age through the organization admin delivery endpoint. Configure Resend to call the webhook endpoint above; use Svix's production signing secret. Webhook requests must be raw JSON and within the signature timestamp tolerance.

Completed outbox metadata and provider events currently have no automated archival/retention task. Agree a retention policy and implement a reviewed archival process before sustained production use; the active backlog cap does not bound historical rows.

## Database migration and production status

The Oracle `synexis_workspace` database is PostgreSQL 16.15. Read-only inspection found the identity foundation from migration 001, no migration-history table, and no objects from migrations 002–005. A `workspace_auth.email_outbox` table and the migration 005 enqueue/claim functions were absent. No backup archive was present in `/opt/workspace-hub/backups` during inspection. Production `api.env` is not readable by the SSH deployment user; the running API container's environment-key inventory contained no Resend or email queue variables. No secret values were read or displayed.

Migrations 001–005 and their SQL tests were run on an isolated, tmpfs-backed PostgreSQL 16 disposable container on the Oracle host. This does not constitute a production backup, restore drill, or production migration. The existing API deployment should not be advanced until a production backup is created and restored successfully in isolation, the migration is rechecked against that restored database, and email secrets are provisioned through the approved server-only process.

## Migration and deployment procedure (not executed)

1. Confirm the exact reviewed release commit and green CI. Confirm the database target is the dedicated `synexis_workspace` database and `synexis_app` role; do not run against another project's database.
2. Record current migration revision and take a database backup as below. Restore it to an isolated disposable PostgreSQL instance and verify counts and application-level reads.
3. Migration 001 is already present in the inspected database. After a successful restore drill and release approval, apply additive migrations 002–005 using the schema-owner account, one migration at a time, with `psql -v ON_ERROR_STOP=1`. Review migration 005 permissions and email-data retention. Do not use `DROP`, `TRUNCATE`, or recreate the production volume.
4. Build the API image tagged by full commit SHA, render Compose config, inspect loopback-only port mapping and database network, then deploy only the API component using the dedicated Compose project.
5. Run readiness, OIDC callback/login/logout, organization access-control, business workflow, email queue/retry, webhook-signature, and frontend smoke checks. Confirm audit records and logs contain no addresses, tokens, invitation codes, or provider response bodies.
6. If checks fail, roll the API image back to the previous immutable tag. Migrations are additive; preserve the schema and use a forward fix or restore a verified pre-migration backup only under an approved recovery window. Do not run speculative down migrations.

## Backup and restore

Example commands (run on the VPS with environment loaded from the protected file; never put password literals in command arguments):

```sh
umask 077
docker exec synexis-workspace-db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' \
  > "/opt/workspace-hub/backups/synexis_workspace-$(date -u +%Y%m%dT%H%M%SZ).dump"
pg_restore --list /opt/workspace-hub/backups/<verified-backup>.dump >/dev/null
```

Use an encrypted off-host copy with access controls and retention. A backup is not considered verified until restored into a separate disposable database and checked. Include the environment file and both encryption keys in a separately encrypted secrets backup; never bundle secrets with an unencrypted SQL archive. Restoration should target a newly created isolated recovery database, validate schema/data and service health, and only then be considered for cutover. No production backup or restore was created or performed as part of this branch work.

## Monitoring and operations

- `/health` is process liveness; `/health/ready` checks PostgreSQL connectivity.
- Monitor container restart count, PostgreSQL health, disk usage, API 5xx rates, OIDC discovery/callback failures, queue age, pending/failed email counts via the organization admin email-deliveries endpoint, and provider webhook outcomes.
- Application logs use fixed event names and safe error codes. Never add request bodies, cookies, authorization headers, email payloads, invitation codes, or provider credentials to logs.
- Outbox retries use exponential backoff and a maximum attempt count. Failed invitation delivery revokes the outstanding invitation. Sent/terminal records erase encrypted message content; metadata retention must follow the organization's policy.
- Resend idempotency prevents duplicate provider sends for a job key during provider idempotency retention. Delayed retries beyond provider retention need manual reconciliation before requeue.

## Verification checklist

- Restore the production backup in a disposable DB before release.
- On the Oracle development checkout, run `npm ci --prefix api`, `npm --prefix api test` with `EMAIL_TEST_DATABASE_URL` pointed only at a disposable database, frontend `npm test`, `npm run build`, all five migration SQL tests, and both dependency audits. Never point integration tests at production.
- Completed on Oracle for this branch: all five migration SQL tests passed; the complete API suite passed 62/62 with the PostgreSQL 16 integration test enabled, including concurrent claims, webhook-before-send reconciliation, worker restart recovery, retries, and permanent failure; frontend tests passed 14/14; the production frontend build succeeded; API and frontend dependency audits each reported 0 vulnerabilities.
- Confirm each active ZITADEL subject resolves to the expected organization membership; test an unprovisioned subject and a foreign-organization subject.
- Submit/approve an approval, create/update/archive project and task records, convert an opportunity, create finance entries in separate currencies, inspect dashboard/report aggregates, and verify audit records.
- Simulate email provider success, transient and permanent errors, stale worker lease, duplicate queue key, invalid webhook signature, and valid provider reconciliation.
- Check frontend workflows against the API without removing Supabase until all listed paths and data have been migrated and verified.

## Rollback

1. Restore the previous API image tag in the Workspace Hub Compose file and recreate only the Workspace Hub API service.
2. Keep migrations 005 and its outbox rows in place; the prior image will ignore them. Do not drop objects or data.
3. If data integrity is affected, stop only the Workspace Hub API and restore the verified backup into an isolated recovery DB first; obtain approval before cutover.
4. Preserve Nginx, DNS, certificates, unrelated services, and volumes throughout.
