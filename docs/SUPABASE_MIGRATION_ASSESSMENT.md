# Supabase dependency and migration assessment

Current status (2026-12-16): the feature-branch source still imports Supabase for legacy authentication and business-data paths. Production remains on the earlier API image and its PostgreSQL database has only the identity foundation; no Supabase authentication or business-data migration has been performed. Migrations 002–005 were validated only against an isolated restored copy, not production. Do not remove legacy paths or switch production traffic until the identity mapping, per-tenant data reconciliation, workflow parity, and rollback plan below are completed.

Inventory reviewed on the Milestone 3 feature branch. This is an assessment only; no Supabase package, migration, project setting, or production data was changed.

## Active frontend references

| Location | Current use | Replacement / exit criterion |
|---|---|---|
| `src/lib/supabase.js` | Creates the browser Supabase client from Vite public variables and persists its auth session. | Remove only after ZITADEL browser session bootstrap and API-backed workspace data are the sole production paths. |
| `src/App.jsx` | Retains Supabase session restore/auth-state listener, email/password sign-in/out, organization membership lookup, and direct reads/writes to `organization_members`, `workspace_tasks`, `growth_opportunities`, `workspace_projects`, `qa_defects`, `workspace_decisions`, `finance_entries`, `workspace_approval_requests`, `workspace_audit_events`; also invokes `review_workspace_approval`. | Replace every path with API endpoints backed by Oracle PostgreSQL; compare permissions, row counts, behavior, and audit effects before disabling a Supabase call. |
| `package.json` / lockfile | `@supabase/supabase-js` dependency remains installed. | Remove after the source inventory has no runtime imports and build/test pass without it. |
| `supabase/migrations/20261020000000_workspace_hub_foundation.sql` | Legacy organization/member, tasks, opportunities, projects, QA defects, decisions, and audit schema/policies. | Preserve as historical migration; map data and RLS semantics to the API schema before migration. |
| `supabase/migrations/20261026000000_finance_entries.sql` | Legacy finance schema and policies. | Reconcile rows and currencies with API finance model; verify integer-cent/decimal arithmetic and reports. |
| `supabase/migrations/20261027000000_governance_foundation.sql` | Legacy approvals/governance schema and RPC. | Migrate pending/completed state and audit provenance; compare approval authorization rules. |

## Required migration sequence

1. Export a consistent, encrypted Supabase backup and record table counts, primary keys, organization ownership, identity keys, and timestamps.
2. Map Supabase auth UUIDs to verified ZITADEL `issuer` + immutable `subject` from authenticated records. Never map by email alone.
3. Transform data into the Oracle PostgreSQL schema in a staging database. Preserve organization boundaries, state, IDs where compatible, and audit history; identify orphaned references and conflicts.
4. Validate row counts and representative business workflows and test cross-organization access denial. Keep source data and Supabase service enabled during this validation.
5. Plan a controlled write freeze or dual-write strategy, perform a final delta export, reconcile counts, and obtain owner approval before switching production traffic.
6. Retain a tested rollback path to the previous application and source database until the new path is verified. Remove Supabase migrations/dependencies only in a later reviewed change after every workflow and data set has passed acceptance.

## Remaining work

The repository still has substantial direct Supabase auth and data access in `src/App.jsx`. ZITADEL-backed API paths already coexist with those legacy paths, but this inventory does not claim a complete cutover or data migration. Production must keep its current authentication/data configuration until the replacement covers all calls above and integration tests prove equivalent tenant isolation and authorization.
