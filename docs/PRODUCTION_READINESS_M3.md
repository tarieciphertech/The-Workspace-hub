# Milestone 3 production readiness and recovery

This document describes the Milestone 3 email implementation and the release boundary. As of 2026-12-16, the Oracle API still runs image `workspace-hub-api:99706acd1283694d03abb763ac4cb460fc14082c`; no Milestone 3 API deployment or production migration has been performed. The live frontend homepage, API liveness/readiness, and ZITADEL discovery return HTTP 200; the live frontend bundle references the configured API origin. `/auth/session` reports unauthenticated. A live interactive ZITADEL login/callback and authenticated user workflows have not been verified.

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

The Oracle `synexis_workspace` database is PostgreSQL 16.15. It contains the migration 001 identity foundation, no migration-history table, and no objects from migrations 002–005. The five `workspace_auth` base tables contain 0 users, 0 external identities, 0 organizations, 0 memberships, and 1 `oidc_private_data` row. The database role inventory confirms `synexis_app` is neither superuser nor `BYPASSRLS`. The protected API environment and running container contain no `RESEND_API_KEY`, `EMAIL_FROM`, `RESEND_WEBHOOK_SECRET`, or `EMAIL_QUEUE_ENCRYPTION_KEY`; no secret values were read or displayed.

A fresh database custom archive and globals/roles backup were created on 2026-12-16 and are root-owned mode `0600`. The archive is readable by `pg_restore --list` and was restored successfully into a separate PostgreSQL 16.15 tmpfs-only container (no production volume or published port). The restored schema contained the same five base tables, the same table counts, and 21 constraints. The restore and migration evidence, including exact file paths, sizes, and checksums, is recorded in the root-only server file `/opt/workspace-hub/backups/workspace-hub-backup-verification-20261216.txt`. The archive is access-restricted but not encrypted or stored off-host; create an encrypted off-host copy before a production change window.

Migrations 002–005 and their SQL tests passed on that restored production copy. The complete API suite with PostgreSQL integration enabled passed 62/62 tests against the migrated disposable copy. This does not constitute a production migration or a live external-integration/E2E test. The existing API deployment must not be advanced until test identities and tenant workflows are validated, Resend is configured, the remaining Supabase cutover is planned, and release approval is obtained.

## Migration and deployment procedure (not executed)

1. Confirm the exact reviewed release commit and green CI. Confirm the database target is the dedicated `synexis_workspace` database and `synexis_app` role; do not run against another project's database.
2. Record the current migration state and take a fresh database and globals/roles backup immediately before the change. Restore it to an isolated disposable PostgreSQL instance and verify counts, constraints, owners, and application-level reads. The 2026-12-16 restore drill is evidence for the current snapshot, not a substitute for a fresh pre-change backup or encrypted off-host copy.
3. Migration 001 is already present. Migrations 002–005 passed against the restored copy. They contain no `DROP TABLE`, `TRUNCATE`, or `DELETE FROM`; migrations 003–004 intentionally drop/recreate specific functions and replace policies/triggers inside transactions, and migrations 002–004 update seeded role permissions. Review function consumers and runtime compatibility with the current API image before any production change. After approval, apply 002–005 with the schema-owner account, one migration at a time, using `psql -v ON_ERROR_STOP=1`. There are no down migrations; use a reviewed forward fix or the approved recovery procedure rather than speculative rollback SQL. Never recreate the production volume.
4. Build the API image tagged by full commit SHA, render Compose config, inspect loopback-only port mapping and database network, then deploy only the API component using the dedicated Compose project.
5. Run readiness, OIDC callback/login/logout, organization access-control, business workflow, email queue/retry, webhook-signature, and frontend smoke checks. Confirm audit records and logs contain no addresses, tokens, invitation codes, or provider response bodies.
6. If checks fail, roll the API image back to the previous immutable tag. Schema changes are transactional but have no down migrations; preserve the schema and use a reviewed forward fix or restore a verified pre-migration backup only under an approved recovery window. Do not run speculative down migrations.

## Backup and restore

Use the [Oracle API deployment and recovery runbook](ORACLE_API_DEPLOYMENT.md#database-migration-backup-and-restore) for root-only database and globals backups, archive verification, and isolated tmpfs restore steps.

The 2026-12-16 backup was restored and checked in a disposable tmpfs-only PostgreSQL container. The archive is access-restricted but not encrypted or off-host; the full metadata and restore results are in the root-only server verification record above. Create an encrypted off-host copy before production changes. Do not perform a restore test inside the production PostgreSQL container or against its volume.

## Monitoring and operations

- `/health` is process liveness; `/health/ready` checks PostgreSQL connectivity.
- Monitor container restart count, PostgreSQL health, disk usage, API 5xx rates, OIDC discovery/callback failures, queue age, pending/failed email counts via the organization admin email-deliveries endpoint, and provider webhook outcomes.
- Application logs use fixed event names and safe error codes. Never add request bodies, cookies, authorization headers, email payloads, invitation codes, or provider credentials to logs.
- Outbox retries use exponential backoff and a maximum attempt count. Failed invitation delivery revokes the outstanding invitation. Sent/terminal records erase encrypted message content; metadata retention must follow the organization's policy.
- Resend idempotency prevents duplicate provider sends for a job key during provider idempotency retention. Delayed retries beyond provider retention need manual reconciliation before requeue.

## Verification checklist

- Take and restore a fresh production backup in an isolated disposable PostgreSQL instance before release.
- On the Oracle development checkout, run `npm ci --prefix api`, `npm --prefix api test` with `EMAIL_TEST_DATABASE_URL` pointed only at a disposable database, frontend `npm test`, `npm run build`, all five migration SQL tests, and both dependency audits. Never point integration tests at production.
- Completed on Oracle for this branch: all five migration SQL tests passed; migrations 002–005 and their SQL tests also passed on the restored production copy; the complete API suite passed 62/62 with PostgreSQL 16 integration enabled, including concurrent claims, webhook-before-send reconciliation, worker restart recovery, retries, and permanent failure; frontend tests passed 14/14; the production frontend build succeeded; API and frontend dependency audits each reported 0 vulnerabilities. GitHub Actions run 65 passed both jobs (`build` and `api-postgres-migration`). Not completed: interactive ZITADEL login/callback and authenticated browser workflows, a two-organization end-to-end pass, and a live Resend delivery/webhook test. Resend configuration is absent and no test ZITADEL identities/organizations are provisioned. The repository still contains legacy Supabase authentication and business-data access; no Supabase data migration has occurred. The requested security review did not complete because its review agent could not resolve/reach the Oracle checkout; do not treat automated test success as a completed security audit.
- Confirm each active ZITADEL subject resolves to the expected organization membership; test an unprovisioned subject and a foreign-organization subject.
- Submit/approve an approval, create/update/archive project and task records, convert an opportunity, create finance entries in separate currencies, inspect dashboard/report aggregates, and verify audit records.
- Simulate email provider success, transient and permanent errors, stale worker lease, duplicate queue key, invalid webhook signature, and valid provider reconciliation.
- Check frontend workflows against the API without removing Supabase until all listed paths and data have been migrated and verified.

## Rollback

1. Restore the previous API image tag in the Workspace Hub Compose file and recreate only the Workspace Hub API service.
2. Keep migrations 005 and its outbox rows in place; the prior image will ignore them. Do not drop objects or data.
3. If data integrity is affected, stop only the Workspace Hub API and restore the verified backup into an isolated recovery DB first; obtain approval before cutover.
4. Preserve Nginx, DNS, certificates, unrelated services, and volumes throughout.
