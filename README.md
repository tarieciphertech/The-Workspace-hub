# Synexis Technologies — Workspace Hub

**Brand:** Synexis Technologies  
**Tagline:** Beyond the Expected.  
**Visual identity:** near-black / midnight backgrounds, luminous violet and purple accents, silver-white wordmark, restrained glow effects.

The Workspace Hub is the internal operations workspace for Synexis Technologies, the new multi-partner umbrella company being registered in Zimbabwe. The app will use the existing Oracle host as its deployment platform, with a separately isolated Synexis application service, database, credentials, backups and domain configuration. It must not reuse Cypher Technologies application data or disrupt existing services.

The platform is designed for three founding partners, with Cipher and Shelton leading IT, and supports multiple business lines under one company workspace. Product and company-facing copy should use **Synexis Technologies**; “Workspace Hub” remains the name of the internal product.

## Product areas

- **Partner overview:** open work, overdue items, opportunities, active projects, QA defects and decisions needing attention.
- **Tasks and workflow:** priorities, departments, deadlines, status and clear ownership.
- **Growth and sales:** school-system opportunities, software testing/QA prospects, follow-ups and pipeline stages.
- **Finance:** browser-preview tracking for budgets, expenses, customer invoices and income, with currency-separated summaries and an indicative cash-basis surplus. This is a planning aid, not an accounting ledger or tax report.
- **Projects:** shared initiatives with status, progress, business-line association and deadlines.
- **Quality assurance:** defect register with severity, status, reproduction notes and retesting stages; test-case storage is included in the database foundation.
- **Decisions:** a record of partner decisions, context, status and review date.
- **Approvals & audit:** the legacy UI includes approval and audit workflows backed by Supabase-specific schema. They are not yet connected to the Oracle API; Preview requests remain local to the current browser.
- **AI agent architecture:** a proposal for specialist agents and safe orchestration is documented; no agent API or automated external action is live.
- **Business units:** a database foundation for adding more business lines later.

## Recent codebase changes

The latest governance stage adds:

1. `supabase/migrations/20261027000000_governance_foundation.sql`
   - Adds organization-scoped approval requests for finance, external messages, access changes, purchases, deployments, data changes and other actions.
   - Adds a controlled review function for authorized workspace managers. A requester cannot approve or reject their own request.
   - Adds an audit-event table and triggers for task, sales opportunity, project, QA defect, decision, finance and approval-request changes.
   - Audit events store actor, action, table, record ID, timestamp and changed field names—not full row snapshots.
   - Audit reads are limited to workspace managers; clients do not receive direct audit-table write permissions.
2. `src/App.jsx`
   - Adds the **Approvals & audit** navigation page, request submission form, review notes, approve/reject controls, audit-event table, role-aware audit visibility and local-only preview persistence.
   - Connected review actions call the `review_workspace_approval` database function; the browser does not directly update approval decisions.
3. `docs/GOVERNANCE_FOUNDATION.md`
   - Explains the schema, permission boundaries, current gaps and a verification checklist for when the separate company database is ready.
4. Earlier finance and AI architecture work remains in place:
   - `supabase/migrations/20261026000000_finance_entries.sql` defines the finance records table.
   - `docs/AI_AGENT_ARCHITECTURE.md` documents the proposed orchestration model and guardrails.

**Important:** these Supabase migrations are legacy reference files only. They have not been applied to Supabase or production. The Oracle API now supports the first shared modules (projects, tasks, opportunities, and finance) through organization-scoped PostgreSQL migrations; this is not a completed migration of all Supabase business data. The approvals and audit UI still uses the legacy Supabase schema. Preview mode is not a security test and cannot simulate distinct partner identities.

## Tech stack

- React + Vite
- Isolated Node API and Oracle PostgreSQL identity, membership, administration, audit, and initial business-resource endpoints (not deployed)
- ZITADEL Authorization Code + PKCE with server-side sessions (requires a configured public API origin and server-only client settings)
- GitHub Actions for build validation

The production architecture is GitHub Pages frontend + Oracle API + Oracle PostgreSQL. Supabase-specific code and migrations remain only for legacy modules and are not the production backend. Never put client secrets, database passwords, service-role credentials, or tokens in Vite variables or the browser bundle.

## Run locally

1. Install dependencies with `npm install`.
2. Start development with `npm run dev`.
3. Verify the production build with `npm run build`.
4. For authenticated shared modules, configure `VITE_API_BASE_URL` and the server-side ZITADEL/API settings. The frontend currently uses the Oracle API for projects, tasks, opportunities, and finance; other connected modules still contain legacy Supabase paths and are not part of this migration.

In local development without Supabase or ZITADEL/API configuration, the app opens in **Preview mode** using sample records. Preview changes are saved in the current browser's local storage so they survive refreshes, but they are not shared with other partners and are not a backup. Clearing browser storage or using another browser/device will not carry those changes over.

## Oracle deployment plan

Oracle is the selected hosting and database platform; Supabase is no longer the target for new deployment work. The existing Supabase client and SQL migrations are legacy implementation artifacts to be reviewed and migrated—not applied to a Supabase project.

1. Keep the current Oracle host and its existing services intact; do not rebuild the host.
2. Deploy Synexis as a separately named service with its own environment file, network rules, domain/HTTPS configuration and logs.
3. Use a dedicated PostgreSQL database and database role for Synexis, separate from all other applications and credentials.
4. The profile-only identity API is deployed and existing-user sign-in is verified. Organization data and administration require exact issuer/subject identities, active memberships, and database-enforced permissions.
5. Apply only reviewed, additive Oracle PostgreSQL migrations through an approved production change process. Migrations 001–002 provide the deployed identity/session and guarded administration foundations; migration 003 defines business-resource schemas and is not deployed. The legacy Supabase-specific `auth.users`, `auth.uid()`, policies, and RPC patterns must not be copied or applied to Oracle unchanged. This work does not finish migrating Supabase business data.
6. Configure encrypted/off-host backups and test a restore before production data is entered.
7. Verify that existing services remain healthy and test with separate partner accounts before launch.

The API is deployed at `https://api.workspace.synexistech.co.zw` and uses the existing ZITADEL Web-client configuration. The user's profile is available without an organization membership; sign-in does not automatically provision or link identities. Invitation acceptance is a separate explicit flow that requires a matching invitation and verified email. No production organization memberships or administrator assignments have been created. Do not treat this as a completed Supabase business-data migration.

See [`docs/ZITADEL_OIDC.md`](docs/ZITADEL_OIDC.md) for the callback architecture, exact post-logout URI, required environment variables, and deployment blockers.

## Legacy Supabase migration files

These files document the first data model and are retained as migration references only:
- `supabase/migrations/20261020000000_workspace_hub_foundation.sql`
- `supabase/migrations/20261026000000_finance_entries.sql`
- `supabase/migrations/20261027000000_governance_foundation.sql`

Do not apply these migrations to a Supabase instance as part of the Oracle plan. Review and port their schema, constraints and authorization rules to the dedicated Synexis database. The earlier Supabase-specific founder setup instructions are no longer the deployment procedure.

Legacy Supabase migration files are not a provisioning procedure. Do not create Supabase Auth users or apply Supabase migrations for production. Organization and membership provisioning for Oracle must use a reviewed, controlled process based on each person's verified ZITADEL issuer and subject; no credentials or production SQL should be hard-coded in source control.

### Security and governance notes

- Oracle business-resource records are scoped by `organization_id`; membership checks and PostgreSQL row-level security restrict access to active workspace members.
- Oracle API roles and permissions are defined in the additive migrations; they are not interchangeable with the legacy Supabase roles and policies.
- The legacy governance migration adds an approval-review function and metadata-only audit triggers for Supabase. The approval UI is not connected to the Oracle API and must not be treated as a production governance workflow.
- The audit trail begins only after its migration is applied; it does not backfill prior activity.
- Backup/recovery procedures and a restore drill are not yet implemented. Complete these before production use of important company records.
- The finance view is not a full accounting ledger, tax report, or audited profitability statement.
- AI agent orchestration is a proposal in `docs/AI_AGENT_ARCHITECTURE.md`; no agent API, automated email, scheduled job, or external action is active.
- Keep OpenAI and integration secrets server-side. Require human approval for financial, external, destructive or company-representing actions until the partners explicitly agree otherwise.

## Deployment

The repository includes GitHub Pages frontend assets and the isolated Oracle API/PostgreSQL foundation. Production configuration and deployment remain separate work; preserve existing Oracle services, production configuration, security controls, and database volumes.

## Implementation status

- [x] Synexis Technologies branding applied to the app shell, document metadata and visual theme
- [x] Dashboard visual refresh: purple ambient lighting, branded hero panel, responsive quick actions, motion-safe micro-interactions and richer panel styling
- [x] React + Vite foundation and responsive operations dashboard
- [x] Preview mode with browser-local persistence for supported records
- [x] Initial Supabase-oriented schema reference (legacy; not applied)
- [x] Isolated API OIDC token verification and browser login/session/logout foundation (not deployed)
- [ ] Configure the public API origin and complete live ZITADEL flow verification
- [x] Add initial Oracle API operations for projects, tasks, opportunities, and finance with tenant-scoped permissions
- [ ] Migrate remaining Supabase-backed business modules and validate their Oracle PostgreSQL permissions
- [x] Task, sales opportunity, project, QA defect and decision pages
- [x] Finance page and migration file
- [x] Proposed AI agent architecture and safety guardrails documented
- [x] Governance migration for approval requests and audit events prepared in GitHub
- [x] Review and test Oracle migrations with disposable PostgreSQL before any separately approved production change
- [ ] Verify role boundaries with separate test accounts
- [x] Build approval queue and audit-history UI (requires connected governance schema for shared operation)
- [ ] Add fine-grained role permissions and backup/recovery runbook
- [ ] Add deadline reminders and sales follow-up drafts with explicit review/approval
- [ ] Implement server-side AI orchestration only after the governance and audit checks are tested
- [ ] Configure CI deployment after hosting is chosen
