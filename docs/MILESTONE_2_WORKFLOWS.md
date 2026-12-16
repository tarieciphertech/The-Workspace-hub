# Workspace Hub workflow milestone 2

This branch adds Workspace Hub API and frontend workflow foundations. It is not a production deployment or approval to migrate the Oracle database.

## Additive schema

Apply migrations 001 through 004, in order, only to a disposable or staging database using a separate schema owner. Migration 004 adds finance categories, opportunity-to-project conversion linkage, decisions, approval requests, organization profile metadata, persistent notification preferences and records, email delivery events, audit coverage, task comment versions, and task-derived project progress. It extends role permissions without changing membership records. The migration test is `api/migrations/004_workspace_workflows.test.sql` and rolls back its fixtures.

Run API tests with `npm test --prefix api`; run migration tests after applying 001–004 to a disposable PostgreSQL database. Never run migration 004 against production until a verified backup and restore drill, review, and rollback procedure are recorded.

## API workflows

- Generic tenant-scoped create/read/update and soft archive for projects, tasks, opportunities, finance entries, categories, and decisions.
- Project milestones and project comments; task comments; resource activity queries; task completion updates derived project progress.
- Opportunity conversion creates a project and links it in one tenant transaction.
- Finance reports group totals and cash flow by currency. Amounts stay as decimal strings at the API boundary and are not combined across currencies; the browser formatter uses integer cents.
- Dashboard counts and permitted finance/approval metrics come from PostgreSQL.
- Organization profile, existing member/role/status/invitation administration, decisions, approval submission/review, audit history, and per-user notifications/preferences.
- A server-side scheduled notification enqueue runs every minute. Database uniqueness makes a same-day enqueue idempotent.

API writes verify the OIDC identity and organization membership, set transaction-local tenant context, and rely on PostgreSQL row-level security and role permissions. Approval review is limited to authorized reviewers and disallows self-review. Financial, membership, invitation, approval, profile, and business record mutations are audited.

## Email

Invitation creation fails closed when email is not configured. Configure server-only `RESEND_API_KEY` and `EMAIL_FROM`; the frontend receives no invitation code. Recipients sign in, then enter the emailed one-time code on the access-pending page. The code is not placed in a URL. The adapter redacts provider response bodies and delivery is retried up to three times synchronously. A failed delivery is recorded and its invitation is revoked. Durable queued delivery/retry, notification reminder emails, provider webhooks, and delivery-status reconciliation are not implemented in this milestone.

## Frontend and remaining gaps

ZITADEL mode now reads dashboard metrics, decisions, approvals, members, invitations, and audit records through the API. Task comments and organization administration use authenticated API calls. Existing Supabase dependencies, migrations, and fallback workflows remain in place pending a separate migration verification.

The notification and preference UI, finance category/report UI, invitation code acceptance UI, and organization administration screens are connected to the API in this milestone. Comprehensive project/task/opportunity activity panels and frontend end-to-end tests remain unfinished. Email reminders are not sent; notifications currently cover scheduled in-app task, project, and opportunity reminders. The live ZITADEL/OIDC production path, Oracle backup/restore, review, deployment, and production schema migration have not been performed.
