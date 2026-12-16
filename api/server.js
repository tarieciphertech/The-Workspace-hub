import express from 'express';
import helmet from 'helmet';
import pg from 'pg';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { createRequireIdentity, readOidcConfiguration } from './src/auth/oidc.js';
import { MembershipDeniedError, resolveWorkspaceIdentity, withTenantTransaction } from './src/auth/tenant.js';
import { createOidcFlow, readOidcFlowConfig } from './src/auth/oidc-flow.js';
import { createEncryptedPgStore } from './src/auth/session-store.js';
import { createResendMailer } from './src/email/resend.js';
import { createEncryptedEmailQueue, createEmailWorker, verifyResendWebhook } from './src/email/queue.js';

const { Pool } = pg;
const ORGANIZATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBJECT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const ROLE_KEYS = new Set(['organization_admin', 'manager', 'finance_manager', 'finance_viewer', 'member']);
const RESOURCE_CONFIG = Object.freeze({
  projects: {
    table: 'projects', permission: 'projects.read', writePermission: 'projects.manage',
    fields: ['title','description','status','priority','progress','owner_subject','budget_amount','budget_currency','start_date','due_date'],
    searchable: ['title','description']
  },
  tasks: {
    table: 'tasks', permission: 'tasks.read', writePermission: 'tasks.manage',
    fields: ['project_id','title','description','department','priority','status','assignee_subject','due_date'],
    searchable: ['title','description','department']
  },
  opportunities: {
    table: 'opportunities', permission: 'opportunities.read', writePermission: 'opportunities.manage',
    fields: ['organization_name','contact_name','contact_email','contact_phone','segment','description','stage','estimated_value','currency','next_follow_up','owner_subject','notes'],
    searchable: ['organization_name','contact_name','segment','description']
  },
  finance: {
    table: 'finance_entries', permission: 'finance.read', writePermission: 'finance.manage',
    fields: ['title','entry_type','amount','currency','status','counterparty','reference','notes','due_date','period_start','period_end','paid_at','category_id'],
    searchable: ['title','counterparty','reference']
  },
  finance_categories: {
    table: 'finance_categories', permission: 'finance.read', writePermission: 'finance.categories.manage',
    fields: ['name','entry_type','status'], searchable: ['name']
  },
  decisions: {
    table: 'decisions', permission: 'decisions.read', writePermission: 'decisions.manage',
    fields: ['title','description','status','due_date','owner_subject'], searchable: ['title','description']
  }
});

function validateResourcePayload(resource, body, { partial = false } = {}) {
  const allowed = new Set(resource.fields);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'invalid_body';
  if (Object.keys(body).some((key) => !allowed.has(key))) return 'unknown_field';
  if (!partial && resource.fields.includes('title') && (typeof body.title !== 'string' || !body.title.trim())) return 'title_required';
  if (resource.table === 'finance_categories' && (!partial || body.name !== undefined) && (typeof body.name !== 'string' || !body.name.trim())) return 'category_name_required';
  if (!partial && resource.table === 'opportunities' && (typeof body.organization_name !== 'string' || !body.organization_name.trim())) return 'organization_name_required';
  if (resource.table === 'finance_entries') {
    if (!partial && (typeof body.amount !== 'string' || !/^\d{1,12}(\.\d{1,2})?$/.test(body.amount) || Number(body.amount) <= 0)) return 'invalid_amount';
    if (body.amount !== undefined && (typeof body.amount !== 'string' || !/^\d{1,12}(\.\d{1,2})?$/.test(body.amount) || Number(body.amount) <= 0)) return 'invalid_amount';
    if (body.currency !== undefined && !['USD','BWP'].includes(body.currency)) return 'invalid_currency';
  }
  if (resource.table === 'projects') {
    if (body.progress !== undefined && (!Number.isInteger(body.progress) || body.progress < 0 || body.progress > 100)) return 'invalid_progress';
    if (body.budget_amount !== undefined && body.budget_amount !== null && (typeof body.budget_amount !== 'string' || !/^\d{1,12}(\.\d{1,2})?$/.test(body.budget_amount))) return 'invalid_budget';
    if (body.budget_currency !== undefined && body.budget_currency !== null && !['USD','BWP'].includes(body.budget_currency)) return 'invalid_budget_currency';
  }
  for (const key of ['start_date','due_date','next_follow_up','period_start','period_end']) {
    if (body[key] !== undefined && body[key] !== null && (typeof body[key] !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body[key]) || Number.isNaN(Date.parse(`${body[key]}T00:00:00Z`)))) return 'invalid_date';
  }
  if (body.assignee_subject !== undefined && body.assignee_subject !== null && (typeof body.assignee_subject !== 'string' || !SUBJECT_PATTERN.test(body.assignee_subject))) return 'invalid_assignee';
  if (body.owner_subject !== undefined && body.owner_subject !== null && (typeof body.owner_subject !== 'string' || !SUBJECT_PATTERN.test(body.owner_subject))) return 'invalid_owner';
  if (body.contact_email !== undefined && body.contact_email !== null && (typeof body.contact_email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.contact_email))) return 'invalid_email';
  return null;
}

function sendBusinessError(error, res) {
  if (error instanceof MembershipDeniedError || error?.code === '42501') return res.status(403).json({ error: 'organization_access_denied' });
  if (error?.code === '23505') return res.status(409).json({ error: 'record_conflict' });
  if (['23502','23514','23503','22P02','22007','22003'].includes(error?.code)) return res.status(400).json({ error: 'invalid_business_record' });
  return res.status(500).json({ error: 'business_request_failed' });
}

function sendWorkflowError(error, res) {
  if (error instanceof MembershipDeniedError || error?.code === '42501') return res.status(403).json({ error: 'organization_access_denied' });
  if (error?.code === 'P0002') return res.status(404).json({ error: 'resource_not_found' });
  if (error?.code === '23505') return res.status(409).json({ error: 'record_conflict' });
  if (['22023','23514','23503','22P02','22007','22003'].includes(error?.code)) return res.status(400).json({ error: 'invalid_workflow_request' });
  return res.status(500).json({ error: 'workflow_request_failed' });
}

function sendAdminError(error, res) {
  switch (error?.code) {
    case '42501': return res.status(403).json({ error: 'organization_admin_required' });
    case 'P0002': return res.status(404).json({ error: 'organization_target_not_found' });
    case '22023':
    case '23514': return res.status(400).json({ error: 'invalid_administration_request' });
    case '23505': return res.status(409).json({ error: 'membership_or_invitation_conflict' });
    default: return res.status(500).json({ error: 'administration_request_failed' });
  }
}

function readInterval(environment, name, fallback, minimum, maximum) {
  const configured = environment[name];
  if (configured === undefined) return fallback;
  const value = Number(configured);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

export function readEmailScheduleConfig(environment = process.env) {
  return Object.freeze({
    notificationIntervalMs: readInterval(environment, 'NOTIFICATION_SCHEDULER_INTERVAL_MS', 60_000, 1_000, 86_400_000),
    workerIntervalMs: readInterval(environment, 'EMAIL_WORKER_INTERVAL_MS', 5_000, 250, 60_000),
    workerBatchSize: readInterval(environment, 'EMAIL_WORKER_BATCH_SIZE', 10, 1, 20)
  });
}

export function createApp({ pool, requireIdentity, oidcFlow = null, emailer = null, emailQueue = null, resendWebhookSecret = null }) {
  if (!pool || typeof requireIdentity !== 'function') {
    throw new Error('createApp requires a database pool and OIDC identity middleware');
  }

  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
  app.post('/webhooks/resend', express.raw({ type: 'application/json', limit: '64kb' }), async (req, res) => {
    const event = verifyResendWebhook(req.body, req.headers, resendWebhookSecret);
    if (!event) return res.status(401).json({ error: 'invalid_provider_webhook' });
    try {
      await pool.query('SELECT workspace_auth.reconcile_email_provider_event($1,$2,$3,$4)', [event.id,event.emailId,event.type,event.occurredAt]);
      return res.status(202).json({ received: true });
    } catch {
      console.error(JSON.stringify({ event: 'provider_webhook_reconciliation_failed', code: 'database_error' }));
      return res.status(503).json({ error: 'provider_event_temporarily_unavailable' });
    }
  });
  app.use(express.json({ limit: '100kb' }));
  app.use((req, res, next) => {
    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      console.log(JSON.stringify({
        event: 'http_request',
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Math.round(durationMs * 100) / 100
      }));
    });
    next();
  });

  if (oidcFlow) {
    app.use('/auth', (req, res, next) => {
      const origin = req.get('Origin');
      if (origin && origin !== oidcFlow.config.appOrigin && !(req.path === '/callback' && req.method === 'GET')) {
        return res.status(403).json({ error: 'cross_origin_request_denied' });
      }
      if (origin === oidcFlow.config.appOrigin) {
        res.setHeader('Access-Control-Allow-Origin', oidcFlow.config.appOrigin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS') {
        if (origin !== oidcFlow.config.appOrigin) return res.sendStatus(403);
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Workspace-Request');
        return res.sendStatus(204);
      }
      next();
    });
    app.get('/auth/login', (req, res, next) => oidcFlow.login(req, res).catch(next));
    app.get('/auth/callback', (req, res, next) => oidcFlow.callback(req, res).catch(next));
    app.get('/auth/session', (req, res, next) => oidcFlow.session(req, res).catch(next));
    app.post('/auth/logout', oidcFlow.requireSameOrigin, (req, res, next) => oidcFlow.logout(req, res).catch(next));
    app.use('/v1', (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      const origin = req.get('Origin');
      if (origin && origin !== oidcFlow.config.appOrigin) return res.status(403).json({ error: 'cross_origin_request_denied' });
      if (origin === oidcFlow.config.appOrigin) {
        res.setHeader('Access-Control-Allow-Origin', oidcFlow.config.appOrigin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS') {
        if (origin !== oidcFlow.config.appOrigin) return res.sendStatus(403);
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Workspace-Request');
        return res.sendStatus(204);
      }
      next();
    });
  }

  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'synexis-workspace-api',
      timestamp: new Date().toISOString()
    });
  });

  app.get('/health/ready', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.status(200).json({ status: 'ready', service: 'synexis-workspace-api' });
    } catch {
      res.status(503).json({ status: 'not_ready', service: 'synexis-workspace-api' });
    }
  });

  app.get('/v1/me', requireIdentity, async (req, res, next) => {
    try {
      const memberships = await resolveWorkspaceIdentity(pool, req.identity);
      if (memberships.length === 0) {
        return res.status(403).json({ error: 'identity_not_provisioned' });
      }

      await pool.query(
        'SELECT workspace_auth.update_identity_profile($1, $2, $3, $4, $5)',
        [req.identity.issuer, req.identity.subject, req.identity.displayName || null, req.identity.email || null, req.identity.emailVerified === true]
      );

      return res.status(200).json({
        identity: { issuer: req.identity.issuer, subject: req.identity.subject },
        memberships
      });
    } catch (error) {
      return next(error);
    }
  });

  app.get('/v1/organizations/:organizationId', requireIdentity, async (req, res, next) => {
    const { organizationId } = req.params;
    if (!ORGANIZATION_ID_PATTERN.test(organizationId)) {
      return res.status(400).json({ error: 'invalid_organization_id' });
    }

    try {
      const organization = await withTenantTransaction(
        pool,
        req.identity,
        organizationId,
        async (client) => {
          const result = await client.query(
            'SELECT id, slug, display_name, profile, updated_at FROM workspace_auth.organizations WHERE id = $1',
            [organizationId]
          );
          return result.rows[0] || null;
        }
      );

      if (!organization) {
        return res.status(404).json({ error: 'organization_not_found' });
      }
      return res.status(200).json({ organization });
    } catch (error) {
      if (error instanceof MembershipDeniedError) {
        return res.status(403).json({ error: 'organization_access_denied' });
      }
      return next(error);
    }
  });

  app.patch('/v1/organizations/:organizationId/profile', requireIdentity, async (req, res) => {
    const { organizationId } = req.params;
    const { displayName, profile } = req.body || {};
    if (!ORGANIZATION_ID_PATTERN.test(organizationId) || typeof displayName !== 'string' || !profile || typeof profile !== 'object' || Array.isArray(profile)) {
      return res.status(400).json({ error: 'invalid_organization_profile' });
    }
    try {
      const result = await pool.query(
        'SELECT * FROM workspace_auth.admin_update_organization_profile($1,$2,$3,$4,$5)',
        [req.identity.issuer, req.identity.subject, organizationId, displayName, profile]
      );
      return res.status(200).json({ organization: result.rows[0] });
    } catch (error) { return sendAdminError(error, res); }
  });

  app.get('/v1/organizations/:organizationId/dashboard', requireIdentity, async (req, res) => {
    const { organizationId } = req.params;
    if (!ORGANIZATION_ID_PATTERN.test(organizationId)) return res.status(400).json({ error: 'invalid_organization_id' });
    try {
      const dashboard = await withTenantTransaction(pool, req.identity, organizationId, async (client) => {
        const [projects, tasks, opportunities, permissions] = await Promise.all([
          client.query(`SELECT count(*)::integer AS total, count(*) FILTER(WHERE status NOT IN ('done','cancelled','archived'))::integer AS active FROM workspace_auth.projects WHERE organization_id=$1`, [organizationId]),
          client.query(`SELECT count(*) FILTER(WHERE status NOT IN ('done','cancelled'))::integer AS open, count(*) FILTER(WHERE status NOT IN ('done','cancelled') AND due_date<current_date)::integer AS overdue FROM workspace_auth.tasks WHERE organization_id=$1`, [organizationId]),
          client.query(`SELECT stage,count(*)::integer AS count FROM workspace_auth.opportunities WHERE organization_id=$1 GROUP BY stage`, [organizationId]),
          client.query(`SELECT workspace_auth.has_current_permission('finance.read') AS finance, workspace_auth.has_current_permission('approvals.read') AS approvals`)
        ]);
        let finance = [];
        if (permissions.rows[0]?.finance) {
          const rows = await client.query(`SELECT currency,entry_type,status,sum(amount)::text AS amount,count(*)::integer AS count FROM workspace_auth.finance_entries WHERE organization_id=$1 GROUP BY currency,entry_type,status ORDER BY currency,entry_type,status`, [organizationId]);
          finance = rows.rows;
        }
        const approvals = permissions.rows[0]?.approvals
          ? await client.query(`SELECT count(*)::integer AS pending FROM workspace_auth.approval_requests WHERE organization_id=$1 AND status='pending'`, [organizationId])
          : { rows: [{ pending: null }] };
        return { projects: projects.rows[0], tasks: tasks.rows[0], opportunities: opportunities.rows, finance: permissions.rows[0]?.finance ? finance : null, pendingApprovals: approvals.rows[0]?.pending };
      });
      return res.status(200).json(dashboard);
    } catch (error) { return sendBusinessError(error, res); }
  });

  app.get('/v1/organizations/:organizationId/approvals', requireIdentity, async (req, res) => {
    const { organizationId } = req.params;
    if (!ORGANIZATION_ID_PATTERN.test(organizationId)) return res.status(400).json({ error: 'invalid_organization_id' });
    const permission = req.query.mine === 'true' ? 'approvals.request' : 'approvals.read';
    try {
      const rows = await withTenantTransaction(pool, req.identity, organizationId, async (client) => {
        const mine = req.query.mine === 'true';
        return (await client.query(
          `SELECT * FROM workspace_auth.approval_requests WHERE organization_id=$1 ${mine ? 'AND requested_by_issuer=$2 AND requested_by_subject=$3' : ''} ORDER BY created_at DESC LIMIT 100`,
          mine ? [organizationId, req.identity.issuer, req.identity.subject] : [organizationId]
        )).rows;
      }, permission);
      return res.status(200).json({ requests: rows });
    } catch (error) { return sendBusinessError(error, res); }
  });

  app.post('/v1/organizations/:organizationId/approvals', requireIdentity, async (req, res) => {
    const { organizationId } = req.params; const { title, description = null, request_type = 'other' } = req.body || {};
    if (!ORGANIZATION_ID_PATTERN.test(organizationId) || typeof title !== 'string' || !title.trim() || title.length > 200 || !['finance','external_message','access_change','purchase','deployment','data_change','other'].includes(request_type) || (description !== null && (typeof description !== 'string' || description.length > 5000))) return res.status(400).json({ error: 'invalid_approval_request' });
    try {
      const row = await withTenantTransaction(pool, req.identity, organizationId, async (client) => (await client.query(
        'INSERT INTO workspace_auth.approval_requests(organization_id,title,description,request_type,requested_by_issuer,requested_by_subject) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
        [organizationId,title.trim(),description,request_type,req.identity.issuer,req.identity.subject]
      )).rows[0], 'approvals.request');
      return res.status(201).json({ request: row });
    } catch (error) { return sendWorkflowError(error, res); }
  });

  app.patch('/v1/organizations/:organizationId/approvals/:requestId', requireIdentity, async (req, res) => {
    const { organizationId, requestId } = req.params; const { status, review_note = null, version } = req.body || {};
    if (!ORGANIZATION_ID_PATTERN.test(organizationId) || !ORGANIZATION_ID_PATTERN.test(requestId) || !['approved','rejected'].includes(status) || !Number.isInteger(version) || (review_note !== null && (typeof review_note !== 'string' || review_note.length > 2000))) return res.status(400).json({ error: 'invalid_approval_review' });
    try {
      const changed = await withTenantTransaction(pool, req.identity, organizationId, async (client) => {
        const owner = await client.query('SELECT requested_by_issuer,requested_by_subject FROM workspace_auth.approval_requests WHERE id=$1 AND organization_id=$2 FOR UPDATE',[requestId,organizationId]);
        if (owner.rows[0]?.requested_by_issuer === req.identity.issuer && owner.rows[0]?.requested_by_subject === req.identity.subject) throw new MembershipDeniedError();
        const result = await client.query("UPDATE workspace_auth.approval_requests SET status=$1,review_note=$2,reviewed_by_issuer=$3,reviewed_by_subject=$4,reviewed_at=now() WHERE id=$5 AND organization_id=$6 AND version=$7 AND status='pending' RETURNING *", [status,review_note,req.identity.issuer,req.identity.subject,requestId,organizationId,version]);
        if (result.rows[0]) return { request: result.rows[0] };
        const exists = await client.query('SELECT 1 FROM workspace_auth.approval_requests WHERE id=$1 AND organization_id=$2',[requestId,organizationId]);
        return { error: exists.rowCount ? 'version_conflict' : 'record_not_found' };
      }, 'approvals.manage');
      if (changed.error) return res.status(changed.error === 'version_conflict' ? 409 : 404).json({ error: changed.error });
      return res.status(200).json(changed);
    } catch (error) { return sendWorkflowError(error, res); }
  });

  app.get('/v1/organizations/:organizationId/notifications', requireIdentity, async (req, res) => {
    const { organizationId } = req.params;
    if (!ORGANIZATION_ID_PATTERN.test(organizationId)) return res.status(400).json({ error: 'invalid_organization_id' });
    try {
      const notifications = await withTenantTransaction(pool, req.identity, organizationId, async (client) => (await client.query(
        'SELECT id,category,title,body,resource_type,resource_id,read_at,created_at FROM workspace_auth.notifications WHERE organization_id=$1 ORDER BY created_at DESC LIMIT 100',[organizationId]
      )).rows, 'notifications.read');
      return res.status(200).json({ notifications });
    } catch (error) { return sendBusinessError(error, res); }
  });

  app.patch('/v1/organizations/:organizationId/notifications/:notificationId', requireIdentity, async (req, res) => {
    const { organizationId, notificationId } = req.params; const { read = true } = req.body || {};
    if (!ORGANIZATION_ID_PATTERN.test(organizationId) || !ORGANIZATION_ID_PATTERN.test(notificationId) || typeof read !== 'boolean') return res.status(400).json({ error: 'invalid_notification_update' });
    try {
      const result = await withTenantTransaction(pool, req.identity, organizationId, async (client) => (await client.query(
        'UPDATE workspace_auth.notifications SET read_at=CASE WHEN $1 THEN coalesce(read_at,now()) ELSE NULL END WHERE id=$2 AND organization_id=$3 AND recipient_issuer=$4 AND recipient_subject=$5 RETURNING id,read_at',
        [read,notificationId,organizationId,req.identity.issuer,req.identity.subject]
      )).rows[0] || null, 'notifications.read');
      if (!result) return res.status(404).json({ error: 'notification_not_found' });
      return res.status(200).json({ notification: result });
    } catch (error) { return sendBusinessError(error, res); }
  });

  app.get('/v1/organizations/:organizationId/notification-preferences', requireIdentity, async (req, res) => {
    const { organizationId } = req.params;
    if (!ORGANIZATION_ID_PATTERN.test(organizationId)) return res.status(400).json({ error: 'invalid_organization_id' });
    try {
      const preferences = await withTenantTransaction(pool, req.identity, organizationId, async (client) => {
        const result = await client.query('SELECT in_app_enabled,email_enabled,categories,updated_at FROM workspace_auth.notification_preferences WHERE organization_id=$1 AND issuer=$2 AND subject=$3',[organizationId,req.identity.issuer,req.identity.subject]);
        return result.rows[0] || { in_app_enabled: true, email_enabled: false, categories: { task:true,project:true,opportunity:true,approval:true,invitation:true,system:true } };
      }, 'notifications.read');
      return res.status(200).json({ preferences });
    } catch (error) { return sendBusinessError(error, res); }
  });

  app.put('/v1/organizations/:organizationId/notification-preferences', requireIdentity, async (req, res) => {
    const { organizationId } = req.params; const { in_app_enabled, email_enabled, categories } = req.body || {};
    const allowedCategories = ['task','project','opportunity','approval','invitation','system'];
    if (!ORGANIZATION_ID_PATTERN.test(organizationId) || typeof in_app_enabled !== 'boolean' || typeof email_enabled !== 'boolean' || !categories || typeof categories !== 'object' || Array.isArray(categories) || Object.keys(categories).some(key => !allowedCategories.includes(key)) || Object.values(categories).some(value => typeof value !== 'boolean')) return res.status(400).json({ error: 'invalid_notification_preferences' });
    try {
      const preferences = await withTenantTransaction(pool, req.identity, organizationId, async (client) => (await client.query(
        'INSERT INTO workspace_auth.notification_preferences(organization_id,issuer,subject,in_app_enabled,email_enabled,categories) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(organization_id,issuer,subject) DO UPDATE SET in_app_enabled=excluded.in_app_enabled,email_enabled=excluded.email_enabled,categories=excluded.categories,updated_at=now() RETURNING in_app_enabled,email_enabled,categories,updated_at',
        [organizationId,req.identity.issuer,req.identity.subject,in_app_enabled,email_enabled,categories]
      )).rows[0], 'notifications.manage');
      return res.status(200).json({ preferences });
    } catch (error) { return sendWorkflowError(error, res); }
  });

  app.get('/v1/organizations/:organizationId/resources/:resource', requireIdentity, async (req, res) => {
    const { organizationId, resource: resourceKey } = req.params;
    const config = RESOURCE_CONFIG[resourceKey];
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 50);
    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 120) : '';
    const status = typeof req.query.status === 'string' ? req.query.status : null;
    if (!ORGANIZATION_ID_PATTERN.test(organizationId) || !config) return res.status(404).json({ error: 'resource_not_found' });
    if (!Number.isInteger(page) || page < 1 || page > 1000 || !Number.isInteger(limit) || limit < 1 || limit > 100) return res.status(400).json({ error: 'invalid_pagination' });
    if (resourceKey === 'tasks' && req.query.projectId !== undefined &&
        (typeof req.query.projectId !== 'string' || !ORGANIZATION_ID_PATTERN.test(req.query.projectId))) {
      return res.status(400).json({ error: 'invalid_project_id' });
    }
    try {
      const result = await withTenantTransaction(pool, req.identity, organizationId, async (client) => {
        const where = ['organization_id = $1'];
        const args = [organizationId];
        if (status) { args.push(status); where.push(`status = $${args.length}`); }
        if (resourceKey === 'tasks' && typeof req.query.projectId === 'string') {
          args.push(req.query.projectId); where.push(`project_id = $${args.length}`);
        }
        if (search) {
          args.push(`%${search.replace(/[\\%_]/g, '\\$&')}%`);
          const index = args.length;
          where.push(`(${config.searchable.map((field) => `${field} ILIKE $${index} ESCAPE '\\'`).join(' OR ')})`);
        }
        const offset = (page - 1) * limit;
        const count = await client.query(`SELECT count(*)::integer AS total FROM workspace_auth.${config.table} WHERE ${where.join(' AND ')}`, args);
        const rows = await client.query(
          `SELECT * FROM workspace_auth.${config.table} WHERE ${where.join(' AND ')} ORDER BY updated_at DESC, id DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
          [...args, limit, offset]
        );
        return { data: rows.rows, pagination: { page, limit, total: count.rows[0]?.total || 0 } };
      }, config.permission);
      return res.status(200).json(result);
    } catch (error) { return sendBusinessError(error, res); }
  });

  app.post('/v1/organizations/:organizationId/resources/:resource', requireIdentity, async (req, res) => {
    const { organizationId, resource: resourceKey } = req.params;
    const config = RESOURCE_CONFIG[resourceKey];
    if (!ORGANIZATION_ID_PATTERN.test(organizationId) || !config) return res.status(404).json({ error: 'resource_not_found' });
    const validation = validateResourcePayload(config, req.body);
    if (validation) return res.status(400).json({ error: validation });
    const fields = Object.keys(req.body);
    const columns = ['organization_id', 'created_by_issuer', 'created_by_subject', ...fields];
    const values = [organizationId, req.identity.issuer, req.identity.subject, ...fields.map((field) => req.body[field] === '' ? null : req.body[field])];
    const placeholders = values.map((_, index) => `$${index + 1}`);
    try {
      const result = await withTenantTransaction(pool, req.identity, organizationId, async (client) => {
        const created = await client.query(
          `INSERT INTO workspace_auth.${config.table} (${columns.join(',')}) VALUES (${placeholders.join(',')}) RETURNING *`, values
        );
        return created.rows[0];
      }, config.writePermission);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(201).json({ record: result });
    } catch (error) { return sendBusinessError(error, res); }
  });

  app.patch('/v1/organizations/:organizationId/resources/:resource/:id', requireIdentity, async (req, res) => {
    const { organizationId, resource: resourceKey, id } = req.params;
    const config = RESOURCE_CONFIG[resourceKey];
    if (!ORGANIZATION_ID_PATTERN.test(organizationId) || !ORGANIZATION_ID_PATTERN.test(id) || !config) return res.status(404).json({ error: 'resource_not_found' });
    const version = req.body?.version;
    const patch = { ...req.body };
    delete patch.version;
    const validation = validateResourcePayload(config, patch, { partial: true });
    if (validation || !Number.isInteger(version) || version < 1 || Object.keys(patch).length === 0) return res.status(400).json({ error: validation || 'version_required' });
    const fields = Object.keys(patch);
    try {
      const result = await withTenantTransaction(pool, req.identity, organizationId, async (client) => {
        const values = [...fields.map((field) => patch[field] === '' ? null : patch[field]), id, organizationId, version];
        const updates = fields.map((field, index) => `${field} = $${index + 1}`);
        const updated = await client.query(
          `UPDATE workspace_auth.${config.table} SET ${updates.join(',')} WHERE id = $${fields.length + 1} AND organization_id = $${fields.length + 2} AND version = $${fields.length + 3} RETURNING *`,
          values
        );
        if (updated.rows[0]) return { record: updated.rows[0] };
        const exists = await client.query(`SELECT 1 FROM workspace_auth.${config.table} WHERE id = $1 AND organization_id = $2`, [id, organizationId]);
        return { error: exists.rows.length ? 'version_conflict' : 'record_not_found' };
      }, config.writePermission);
      if (result.error === 'version_conflict') return res.status(409).json({ error: 'version_conflict' });
      if (result.error === 'record_not_found') return res.status(404).json({ error: 'record_not_found' });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json(result);
    } catch (error) { return sendBusinessError(error, res); }
  });

  app.delete('/v1/organizations/:organizationId/resources/:resource/:id', requireIdentity, async (req, res) => {
    const { organizationId, resource: resourceKey, id } = req.params;
    const config = RESOURCE_CONFIG[resourceKey];
    const archiveStatus = { projects: 'archived', tasks: 'cancelled', opportunities: 'lost', finance: 'cancelled', finance_categories: 'archived', decisions: 'cancelled' }[resourceKey];
    const version = req.body?.version;
    if (!ORGANIZATION_ID_PATTERN.test(organizationId) || !ORGANIZATION_ID_PATTERN.test(id) || !config || !archiveStatus) return res.status(404).json({ error: 'resource_not_found' });
    if (!Number.isInteger(version) || version < 1) return res.status(400).json({ error: 'version_required' });
    try {
      const result = await withTenantTransaction(pool, req.identity, organizationId, async client => {
        const changed = await client.query(
          `UPDATE workspace_auth.${config.table} SET status=$1 WHERE id=$2 AND organization_id=$3 AND version=$4 RETURNING *`,
          [archiveStatus,id,organizationId,version]
        );
        if (changed.rows[0]) return { record: changed.rows[0] };
        const exists = await client.query(`SELECT 1 FROM workspace_auth.${config.table} WHERE id=$1 AND organization_id=$2`,[id,organizationId]);
        return { error: exists.rowCount ? 'version_conflict' : 'record_not_found' };
      }, config.writePermission);
      if (result.error === 'version_conflict') return res.status(409).json({ error: result.error });
      if (result.error === 'record_not_found') return res.status(404).json({ error: result.error });
      return res.status(200).json(result);
    } catch (error) { return sendBusinessError(error,res); }
  });

  app.get('/v1/organizations/:organizationId/finance/reports', requireIdentity, async (req,res) => {
    const { organizationId }=req.params;
    const from=req.query.from; const to=req.query.to;
    if(!ORGANIZATION_ID_PATTERN.test(organizationId) || (from!==undefined&&!/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to!==undefined&&!/^\d{4}-\d{2}-\d{2}$/.test(to))) return res.status(400).json({error:'invalid_report_period'});
    try {
      const report=await withTenantTransaction(pool,req.identity,organizationId,async client=>{
        const result=await client.query(`SELECT currency,entry_type,status,sum(amount)::text AS amount,count(*)::integer AS count FROM workspace_auth.finance_entries WHERE organization_id=$1 AND ($2::date IS NULL OR coalesce(paid_at::date,due_date,created_at::date)>=$2::date) AND ($3::date IS NULL OR coalesce(paid_at::date,due_date,created_at::date)<=$3::date) GROUP BY currency,entry_type,status ORDER BY currency,entry_type,status`,[organizationId,from||null,to||null]);
        const cashflow=await client.query(`SELECT currency,date_trunc('month',coalesce(paid_at::date,due_date,created_at::date))::date AS month,entry_type,sum(amount)::text AS amount FROM workspace_auth.finance_entries WHERE organization_id=$1 AND ($2::date IS NULL OR coalesce(paid_at::date,due_date,created_at::date)>=$2::date) AND ($3::date IS NULL OR coalesce(paid_at::date,due_date,created_at::date)<=$3::date) GROUP BY currency,month,entry_type ORDER BY currency,month,entry_type`,[organizationId,from||null,to||null]);
        return {totals:result.rows,cashflow:cashflow.rows,from:from||null,to:to||null};
      },'finance.read');
      return res.status(200).json(report);
    } catch(error){return sendBusinessError(error,res);}
  });

  app.get('/v1/organizations/:organizationId/projects/:projectId/milestones', requireIdentity, async(req,res)=>{
    const {organizationId,projectId}=req.params;
    if(!ORGANIZATION_ID_PATTERN.test(organizationId)||!ORGANIZATION_ID_PATTERN.test(projectId)) return res.status(400).json({error:'invalid_resource_id'});
    try { const milestones=await withTenantTransaction(pool,req.identity,organizationId,async client=>{
      const parent=await client.query('SELECT 1 FROM workspace_auth.projects WHERE id=$1 AND organization_id=$2',[projectId,organizationId]);
      if(!parent.rowCount) return null;
      return (await client.query('SELECT * FROM workspace_auth.project_milestones WHERE project_id=$1 AND organization_id=$2 ORDER BY due_date NULLS LAST,created_at',[projectId,organizationId])).rows;
    },'projects.read');
    if(milestones===null)return res.status(404).json({error:'project_not_found'});
    return res.status(200).json({milestones}); } catch(error){return sendBusinessError(error,res);}
  });

  app.post('/v1/organizations/:organizationId/projects/:projectId/milestones', requireIdentity, async(req,res)=>{
    const {organizationId,projectId}=req.params; const {title,status='open',due_date=null}=req.body||{};
    if(!ORGANIZATION_ID_PATTERN.test(organizationId)||!ORGANIZATION_ID_PATTERN.test(projectId)||typeof title!=='string'||!title.trim()||!['open','in_progress','done','cancelled'].includes(status)) return res.status(400).json({error:'invalid_milestone'});
    if(due_date!==null&&(typeof due_date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(due_date)))return res.status(400).json({error:'invalid_milestone'});
    try{const milestone=await withTenantTransaction(pool,req.identity,organizationId,async(client,actor)=>{
      const result=await client.query('INSERT INTO workspace_auth.project_milestones(organization_id,project_id,title,status,due_date,created_by_issuer,created_by_subject) SELECT $1,$2,$3,$4,$5,$6,$7 WHERE EXISTS(SELECT 1 FROM workspace_auth.projects WHERE id=$2 AND organization_id=$1) RETURNING *',[organizationId,projectId,title.trim(),status,due_date,req.identity.issuer,req.identity.subject]);
      return result.rows[0]||null;
    },'projects.manage');
    if(!milestone)return res.status(404).json({error:'project_not_found'});
    return res.status(201).json({milestone});}catch(error){return sendWorkflowError(error,res);}
  });

  app.patch('/v1/organizations/:organizationId/milestones/:milestoneId',requireIdentity,async(req,res)=>{
    const {organizationId,milestoneId}=req.params; const {version,...patch}=req.body||{}; const allowed=['title','status','due_date'];
    if(!ORGANIZATION_ID_PATTERN.test(organizationId)||!ORGANIZATION_ID_PATTERN.test(milestoneId)||!Number.isInteger(version)||Object.keys(patch).length===0||Object.keys(patch).some(k=>!allowed.includes(k)))return res.status(400).json({error:'invalid_milestone_update'});
    try{const result=await withTenantTransaction(pool,req.identity,organizationId,async client=>{
      const keys=Object.keys(patch); const values=[...keys.map(k=>patch[k]),milestoneId,organizationId,version];
      const update=await client.query(`UPDATE workspace_auth.project_milestones SET ${keys.map((k,i)=>`${k}=$${i+1}`).join(',')} WHERE id=$${keys.length+1} AND organization_id=$${keys.length+2} AND version=$${keys.length+3} RETURNING *`,values);
      if(update.rows[0])return {milestone:update.rows[0]};
      const exists=await client.query('SELECT 1 FROM workspace_auth.project_milestones WHERE id=$1 AND organization_id=$2',[milestoneId,organizationId]);
      return {error:exists.rowCount?'version_conflict':'record_not_found'};
    },'projects.manage');
    if(result.error)return res.status(result.error==='version_conflict'?409:404).json({error:result.error}); return res.status(200).json(result);
    }catch(error){return sendWorkflowError(error,res);}
  });

  app.get('/v1/organizations/:organizationId/projects/:projectId/comments',requireIdentity,async(req,res)=>{
    const {organizationId,projectId}=req.params;if(!ORGANIZATION_ID_PATTERN.test(organizationId)||!ORGANIZATION_ID_PATTERN.test(projectId))return res.status(400).json({error:'invalid_resource_id'});
    try{const comments=await withTenantTransaction(pool,req.identity,organizationId,async client=>{
      const parent=await client.query('SELECT 1 FROM workspace_auth.projects WHERE id=$1 AND organization_id=$2',[projectId,organizationId]);if(!parent.rowCount)return null;
      return (await client.query('SELECT id,project_id,body,created_by_issuer,created_by_subject,created_at,updated_at,version FROM workspace_auth.project_comments WHERE project_id=$1 AND organization_id=$2 AND deleted_at IS NULL ORDER BY created_at',[projectId,organizationId])).rows;
    },'projects.read');if(comments===null)return res.status(404).json({error:'project_not_found'});return res.status(200).json({comments});}catch(error){return sendBusinessError(error,res);}
  });

  app.post('/v1/organizations/:organizationId/projects/:projectId/comments',requireIdentity,async(req,res)=>{
    const {organizationId,projectId}=req.params;const body=req.body?.body;if(!ORGANIZATION_ID_PATTERN.test(organizationId)||!ORGANIZATION_ID_PATTERN.test(projectId)||typeof body!=='string'||!body.trim()||body.length>5000)return res.status(400).json({error:'invalid_comment'});
    try{const comment=await withTenantTransaction(pool,req.identity,organizationId,async client=>(await client.query('INSERT INTO workspace_auth.project_comments(organization_id,project_id,body,created_by_issuer,created_by_subject) SELECT $1,$2,$3,$4,$5 WHERE EXISTS(SELECT 1 FROM workspace_auth.projects WHERE id=$2 AND organization_id=$1) RETURNING *',[organizationId,projectId,body.trim(),req.identity.issuer,req.identity.subject])).rows[0]||null,'projects.manage');
      if(!comment)return res.status(404).json({error:'project_not_found'});return res.status(201).json({comment});}catch(error){return sendWorkflowError(error,res);}
  });

  app.patch('/v1/organizations/:organizationId/project-comments/:commentId',requireIdentity,async(req,res)=>{
    const {organizationId,commentId}=req.params;const {body,version}=req.body||{};if(!ORGANIZATION_ID_PATTERN.test(organizationId)||!ORGANIZATION_ID_PATTERN.test(commentId)||typeof body!=='string'||!body.trim()||body.length>5000||!Number.isInteger(version))return res.status(400).json({error:'invalid_comment_update'});
    try{const result=await withTenantTransaction(pool,req.identity,organizationId,async client=>{
      const changed=await client.query('UPDATE workspace_auth.project_comments SET body=$1 WHERE id=$2 AND organization_id=$3 AND version=$4 AND deleted_at IS NULL RETURNING *',[body.trim(),commentId,organizationId,version]);if(changed.rows[0])return {comment:changed.rows[0]};
      const exists=await client.query('SELECT 1 FROM workspace_auth.project_comments WHERE id=$1 AND organization_id=$2',[commentId,organizationId]);return {error:exists.rowCount?'version_conflict':'record_not_found'};
    },'projects.manage');if(result.error)return res.status(result.error==='version_conflict'?409:404).json({error:result.error});return res.status(200).json(result);}catch(error){return sendWorkflowError(error,res);}
  });

  app.delete('/v1/organizations/:organizationId/project-comments/:commentId',requireIdentity,async(req,res)=>{
    const {organizationId,commentId}=req.params;const version=req.body?.version;if(!ORGANIZATION_ID_PATTERN.test(organizationId)||!ORGANIZATION_ID_PATTERN.test(commentId)||!Number.isInteger(version))return res.status(400).json({error:'version_required'});
    try{const result=await withTenantTransaction(pool,req.identity,organizationId,async client=>{
      const changed=await client.query('UPDATE workspace_auth.project_comments SET deleted_at=now() WHERE id=$1 AND organization_id=$2 AND version=$3 AND deleted_at IS NULL RETURNING id',[commentId,organizationId,version]);if(changed.rowCount)return {deleted:true};
      const exists=await client.query('SELECT 1 FROM workspace_auth.project_comments WHERE id=$1 AND organization_id=$2',[commentId,organizationId]);return {error:exists.rowCount?'version_conflict':'record_not_found'};
    },'projects.manage');if(result.error)return res.status(result.error==='version_conflict'?409:404).json({error:result.error});return res.status(200).json(result);}catch(error){return sendWorkflowError(error,res);}
  });

  app.get('/v1/organizations/:organizationId/tasks/:taskId/comments',requireIdentity,async(req,res)=>{
    const {organizationId,taskId}=req.params;if(!ORGANIZATION_ID_PATTERN.test(organizationId)||!ORGANIZATION_ID_PATTERN.test(taskId))return res.status(400).json({error:'invalid_resource_id'});
    try{const comments=await withTenantTransaction(pool,req.identity,organizationId,async client=>{
      const parent=await client.query('SELECT 1 FROM workspace_auth.tasks WHERE id=$1 AND organization_id=$2',[taskId,organizationId]);if(!parent.rowCount)return null;
      return (await client.query('SELECT id,task_id,body,created_by_issuer,created_by_subject,created_at,updated_at,version FROM workspace_auth.task_comments WHERE task_id=$1 AND organization_id=$2 AND deleted_at IS NULL ORDER BY created_at',[taskId,organizationId])).rows;
    },'tasks.read');if(comments===null)return res.status(404).json({error:'task_not_found'});return res.status(200).json({comments});}catch(error){return sendBusinessError(error,res);}
  });

  app.post('/v1/organizations/:organizationId/tasks/:taskId/comments',requireIdentity,async(req,res)=>{
    const {organizationId,taskId}=req.params;const body=req.body?.body;
    if(!ORGANIZATION_ID_PATTERN.test(organizationId)||!ORGANIZATION_ID_PATTERN.test(taskId)||typeof body!=='string'||!body.trim()||body.length>5000)return res.status(400).json({error:'invalid_comment'});
    try{const comment=await withTenantTransaction(pool,req.identity,organizationId,async client=>{
      const result=await client.query('INSERT INTO workspace_auth.task_comments(organization_id,task_id,body,created_by_issuer,created_by_subject) SELECT $1,$2,$3,$4,$5 WHERE EXISTS(SELECT 1 FROM workspace_auth.tasks WHERE id=$2 AND organization_id=$1) RETURNING *',[organizationId,taskId,body.trim(),req.identity.issuer,req.identity.subject]);return result.rows[0]||null;
    },'tasks.manage');if(!comment)return res.status(404).json({error:'task_not_found'});return res.status(201).json({comment});}catch(error){return sendWorkflowError(error,res);}
  });

  app.patch('/v1/organizations/:organizationId/comments/:commentId',requireIdentity,async(req,res)=>{
    const {organizationId,commentId}=req.params;const {body,version}=req.body||{};
    if(!ORGANIZATION_ID_PATTERN.test(organizationId)||!ORGANIZATION_ID_PATTERN.test(commentId)||typeof body!=='string'||!body.trim()||body.length>5000||!Number.isInteger(version))return res.status(400).json({error:'invalid_comment_update'});
    try{const result=await withTenantTransaction(pool,req.identity,organizationId,async client=>{
      const changed=await client.query('UPDATE workspace_auth.task_comments SET body=$1 WHERE id=$2 AND organization_id=$3 AND version=$4 AND deleted_at IS NULL RETURNING *',[body.trim(),commentId,organizationId,version]);if(changed.rows[0])return {comment:changed.rows[0]};
      const exists=await client.query('SELECT 1 FROM workspace_auth.task_comments WHERE id=$1 AND organization_id=$2',[commentId,organizationId]);return {error:exists.rowCount?'version_conflict':'record_not_found'};
    },'tasks.manage');if(result.error)return res.status(result.error==='version_conflict'?409:404).json({error:result.error});return res.status(200).json(result);}catch(error){return sendWorkflowError(error,res);}
  });

  app.delete('/v1/organizations/:organizationId/comments/:commentId',requireIdentity,async(req,res)=>{
    const {organizationId,commentId}=req.params;const version=req.body?.version;if(!ORGANIZATION_ID_PATTERN.test(organizationId)||!ORGANIZATION_ID_PATTERN.test(commentId)||!Number.isInteger(version))return res.status(400).json({error:'version_required'});
    try{const result=await withTenantTransaction(pool,req.identity,organizationId,async client=>{
      const changed=await client.query('UPDATE workspace_auth.task_comments SET deleted_at=now() WHERE id=$1 AND organization_id=$2 AND version=$3 AND deleted_at IS NULL RETURNING id',[commentId,organizationId,version]);if(changed.rowCount)return {deleted:true};
      const exists=await client.query('SELECT 1 FROM workspace_auth.task_comments WHERE id=$1 AND organization_id=$2',[commentId,organizationId]);return {error:exists.rowCount?'version_conflict':'record_not_found'};
    },'tasks.manage');if(result.error)return res.status(result.error==='version_conflict'?409:404).json({error:result.error});return res.status(200).json(result);}catch(error){return sendWorkflowError(error,res);}
  });

  app.post('/v1/organizations/:organizationId/opportunities/:opportunityId/convert',requireIdentity,async(req,res)=>{
    const {organizationId,opportunityId}=req.params;const version=req.body?.version;
    if(!ORGANIZATION_ID_PATTERN.test(organizationId)||!ORGANIZATION_ID_PATTERN.test(opportunityId)||!Number.isInteger(version))return res.status(400).json({error:'version_required'});
    try{const result=await withTenantTransaction(pool,req.identity,organizationId,async client=>{
      const permission=await client.query("SELECT workspace_auth.has_current_permission('projects.manage') AS allowed");if(!permission.rows[0]?.allowed)throw new MembershipDeniedError();
      const opportunity=await client.query('SELECT * FROM workspace_auth.opportunities WHERE id=$1 AND organization_id=$2 AND version=$3 FOR UPDATE',[opportunityId,organizationId,version]);
      if(!opportunity.rowCount){const exists=await client.query('SELECT 1 FROM workspace_auth.opportunities WHERE id=$1 AND organization_id=$2',[opportunityId,organizationId]);return {error:exists.rowCount?'version_conflict':'record_not_found'};}
      if(opportunity.rows[0].converted_project_id)return {projectId:opportunity.rows[0].converted_project_id,alreadyConverted:true};
      const row=opportunity.rows[0];
      const project=await client.query('INSERT INTO workspace_auth.projects(organization_id,title,description,owner_subject,created_by_issuer,created_by_subject) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',[organizationId,row.organization_name,row.description,row.owner_subject,req.identity.issuer,req.identity.subject]);
      await client.query("UPDATE workspace_auth.opportunities SET stage='won',converted_project_id=$1 WHERE id=$2 AND organization_id=$3",[project.rows[0].id,opportunityId,organizationId]);
      return {projectId:project.rows[0].id,alreadyConverted:false};
    },'opportunities.manage');if(result.error)return res.status(result.error==='version_conflict'?409:404).json({error:result.error});return res.status(201).json(result);}catch(error){return sendWorkflowError(error,res);}
  });

  app.get('/v1/organizations/:organizationId/resources/:resource/:id/activity',requireIdentity,async(req,res)=>{
    const {organizationId,resource,id}=req.params;
    const type={projects:'projects',tasks:'tasks',opportunities:'opportunities',finance:'finance_entries',decisions:'decisions'}[resource];
    if(!type||!ORGANIZATION_ID_PATTERN.test(organizationId)||!ORGANIZATION_ID_PATTERN.test(id))return res.status(400).json({error:'invalid_activity_query'});
    try{const result=await pool.query('SELECT * FROM workspace_auth.list_resource_activity($1,$2,$3,$4,$5)',[req.identity.issuer,req.identity.subject,organizationId,type,id]);return res.status(200).json({events:result.rows});}catch(error){return sendBusinessError(error,res);}
  });

  app.get('/v1/organizations/:organizationId/members', requireIdentity, async (req, res) => {
    const { organizationId } = req.params;
    if (!ORGANIZATION_ID_PATTERN.test(organizationId)) return res.status(400).json({ error: 'invalid_organization_id' });
    try {
      const result = await pool.query(
        'SELECT * FROM workspace_auth.admin_list_members($1, $2, $3)',
        [req.identity.issuer, req.identity.subject, organizationId]
      );
      return res.status(200).json({ members: result.rows });
    } catch (error) { return sendAdminError(error, res); }
  });

  app.get('/v1/organizations/:organizationId/assignees', requireIdentity, async (req, res) => {
    const { organizationId } = req.params;
    if (!ORGANIZATION_ID_PATTERN.test(organizationId)) return res.status(400).json({ error: 'invalid_organization_id' });
    try {
      const result = await pool.query(
        'SELECT * FROM workspace_auth.list_assignees($1, $2, $3)',
        [req.identity.issuer, req.identity.subject, organizationId]
      );
      return res.status(200).json({ assignees: result.rows });
    } catch (error) { return sendAdminError(error, res); }
  });

  app.patch('/v1/organizations/:organizationId/members/:subject', requireIdentity, async (req, res) => {
    const { organizationId, subject } = req.params;
    const { role, status } = req.body || {};
    if (!ORGANIZATION_ID_PATTERN.test(organizationId)) return res.status(400).json({ error: 'invalid_organization_id' });
    if (!SUBJECT_PATTERN.test(subject) || (role === undefined && status === undefined) ||
        (role !== undefined && !ROLE_KEYS.has(role)) || (status !== undefined && !['active', 'suspended'].includes(status))) {
      return res.status(400).json({ error: 'invalid_membership_update' });
    }
    try {
      const result = await pool.query(
        'SELECT * FROM workspace_auth.admin_set_membership($1, $2, $3, $4, $5, $6, $7)',
        [req.identity.issuer, req.identity.subject, req.identity.issuer, subject, organizationId, role ?? null, status ?? null]
      );
      return res.status(200).json({ membership: result.rows[0] });
    } catch (error) { return sendAdminError(error, res); }
  });

  app.get('/v1/organizations/:organizationId/invitations', requireIdentity, async (req, res) => {
    const { organizationId } = req.params;
    if (!ORGANIZATION_ID_PATTERN.test(organizationId)) return res.status(400).json({ error: 'invalid_organization_id' });
    try {
      const result = await pool.query(
        'SELECT * FROM workspace_auth.admin_list_invitations($1, $2, $3)',
        [req.identity.issuer, req.identity.subject, organizationId]
      );
      return res.status(200).json({ invitations: result.rows });
    } catch (error) { return sendAdminError(error, res); }
  });

  app.get('/v1/organizations/:organizationId/email-deliveries', requireIdentity, async (req, res) => {
    const { organizationId } = req.params;
    if (!ORGANIZATION_ID_PATTERN.test(organizationId)) return res.status(400).json({ error: 'invalid_organization_id' });
    try {
      const result = await pool.query('SELECT * FROM workspace_auth.admin_list_email_jobs($1,$2,$3,$4)',
        [req.identity.issuer, req.identity.subject, organizationId, 100]);
      return res.status(200).json({ deliveries: result.rows });
    } catch (error) { return sendAdminError(error, res); }
  });

  app.post('/v1/organizations/:organizationId/invitations', requireIdentity, async (req, res) => {
    const { organizationId } = req.params;
    const { email, role } = req.body || {};
    if (!ORGANIZATION_ID_PATTERN.test(organizationId)) return res.status(400).json({ error: 'invalid_organization_id' });
    if (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !ROLE_KEYS.has(role)) {
      return res.status(400).json({ error: 'invalid_invitation' });
    }
    if (!emailer || !emailQueue) return res.status(503).json({ error: 'email_delivery_not_configured' });
    const inviteToken = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(inviteToken).digest('hex');
    let client;
    let queueAttempted = false;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      const result = await client.query(
        'SELECT * FROM workspace_auth.admin_create_invitation($1, $2, $3, $4, $5, $6)',
        [req.identity.issuer, req.identity.subject, organizationId, email.trim().toLowerCase(), role, tokenHash]
      );
      queueAttempted = true;
      await emailQueue.enqueue({ organizationId, jobType: 'invitation', resourceType: 'invitation', resourceId: result.rows[0].id,
        idempotencyKey: `invitation:${result.rows[0].id}`, to: email.trim().toLowerCase(), subject: 'Workspace Hub invitation',
        text: `You have been invited to Synexis Workspace Hub. Sign in at ${oidcFlow?.config?.appOrigin || process.env.APP_ORIGIN || 'the Workspace Hub'}, then enter this one-time invitation code: ${inviteToken}`,
        actorIssuer: req.identity.issuer, actorSubject: req.identity.subject }, client);
      await client.query('COMMIT');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(202).json({ invitation: result.rows[0], delivery: 'queued' });
    } catch (error) {
      if (client) {
        try { await client.query('ROLLBACK'); }
        catch { console.error(JSON.stringify({ event: 'invitation_transaction_rollback_failed', code: 'database_error' })); }
      }
      if (queueAttempted) return res.status(503).json({ error: 'invitation_queue_unavailable' });
      return sendAdminError(error, res);
    } finally {
      client?.release();
    }
  });

  app.delete('/v1/organizations/:organizationId/invitations/:invitationId', requireIdentity, async (req, res) => {
    const { organizationId, invitationId } = req.params;
    if (!ORGANIZATION_ID_PATTERN.test(organizationId) || !ORGANIZATION_ID_PATTERN.test(invitationId)) {
      return res.status(400).json({ error: 'invalid_invitation_id' });
    }
    try {
      await pool.query(
        'SELECT workspace_auth.admin_revoke_invitation($1, $2, $3, $4)',
        [req.identity.issuer, req.identity.subject, organizationId, invitationId]
      );
      return res.status(204).end();
    } catch (error) { return sendAdminError(error, res); }
  });

  app.post('/v1/invitations/accept', requireIdentity, async (req, res) => {
    const { token } = req.body || {};
    if (!req.identity.emailVerified || typeof req.identity.email !== 'string') {
      return res.status(403).json({ error: 'verified_email_required' });
    }
    if (typeof token !== 'string' || token.length < 32 || token.length > 256) {
      return res.status(400).json({ error: 'invalid_invitation_token' });
    }
    const tokenHash = createHash('sha256').update(token).digest('hex');
    try {
      const result = await pool.query(
        'SELECT * FROM workspace_auth.accept_invitation($1, $2, $3, $4, $5)',
        [req.identity.issuer, req.identity.subject, req.identity.email, req.identity.emailVerified, tokenHash]
      );
      res.setHeader('Cache-Control', 'no-store');
      return res.status(201).json({ membership: result.rows[0] });
    } catch (error) { return sendAdminError(error, res); }
  });

  app.get('/v1/organizations/:organizationId/audit', requireIdentity, async (req, res) => {
    const { organizationId } = req.params;
    const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    if (!ORGANIZATION_ID_PATTERN.test(organizationId) || !Number.isInteger(limit) || limit < 1 || limit > 200) {
      return res.status(400).json({ error: 'invalid_audit_query' });
    }
    try {
      const result = await pool.query(
        'SELECT * FROM workspace_auth.admin_list_audit($1, $2, $3, $4)',
        [req.identity.issuer, req.identity.subject, organizationId, limit]
      );
      return res.status(200).json({ events: result.rows });
    } catch (error) { return sendAdminError(error, res); }
  });

  app.get('/', (_req, res) => {
    res.json({
      name: 'Synexis Workspace API',
      version: '0.1.0',
      endpoints: ['/health', '/health/ready', '/webhooks/resend', '/auth/login', '/auth/callback', '/auth/session', '/auth/logout', '/v1/me', '/v1/organizations/:organizationId', '/v1/organizations/:organizationId/dashboard', '/v1/organizations/:organizationId/resources/:resource', '/v1/organizations/:organizationId/finance/reports', '/v1/organizations/:organizationId/projects/:projectId/milestones', '/v1/organizations/:organizationId/tasks/:taskId/comments', '/v1/organizations/:organizationId/approvals', '/v1/organizations/:organizationId/notifications', '/v1/organizations/:organizationId/members', '/v1/organizations/:organizationId/invitations', '/v1/organizations/:organizationId/email-deliveries', '/v1/invitations/accept', '/v1/organizations/:organizationId/audit']
    });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use((error, _req, res, _next) => {
    console.error('Request handler failed:', error?.name || 'Error');
    res.status(500).json({ error: 'internal_server_error' });
  });

  return app;
}

export function createPool(environment = process.env) {
  const required = ['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASSWORD'];
  const missing = required.filter((name) => !environment[name]);
  if (missing.length) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  return new Pool({
    host: environment.DB_HOST,
    port: Number(environment.DB_PORT || 5432),
    database: environment.DB_NAME,
    user: environment.DB_USER,
    password: environment.DB_PASSWORD,
    max: 5,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000,
    ssl: environment.DB_SSL === 'true' ? { rejectUnauthorized: true } : false
  });
}

export async function startServer(environment = process.env) {
  const emailSchedule = readEmailScheduleConfig(environment);
  const oidcConfiguration = readOidcConfiguration(environment);
  const oidcFlowConfig = readOidcFlowConfig(environment);
  const pool = createPool(environment);
  const oidcStore = createEncryptedPgStore(pool, oidcFlowConfig.encryptionKey);
  const oidcFlow = createOidcFlow({ config: oidcFlowConfig, store: oidcStore });
  const emailer = createResendMailer({ apiKey: environment.RESEND_API_KEY, from: environment.EMAIL_FROM });
  const emailQueue = emailer && environment.EMAIL_QUEUE_ENCRYPTION_KEY
    ? createEncryptedEmailQueue(pool, environment.EMAIL_QUEUE_ENCRYPTION_KEY) : null;
  const emailWorker = createEmailWorker({ queue: emailQueue, emailer, limit: emailSchedule.workerBatchSize });
  const app = createApp({
    pool,
    requireIdentity: createRequireIdentity(oidcConfiguration, { resolveSession: oidcFlow.resolveCookieIdentity }),
    oidcFlow,
    emailer, emailQueue, resendWebhookSecret: environment.RESEND_WEBHOOK_SECRET
  });
  let notificationRunning = false;
  const runNotificationSchedule = async () => {
    if (notificationRunning) return;
    notificationRunning = true;
    try {
      const result = await pool.query('SELECT workspace_auth.enqueue_due_notifications(current_date) AS created');
      if (result.rows[0]?.created > 0) console.log(JSON.stringify({ event: 'scheduled_notifications_enqueued', count: result.rows[0].created }));
      if (emailQueue) {
        const candidates = await pool.query('SELECT * FROM workspace_auth.list_due_notification_email_candidates($1)', [100]);
        for (const row of candidates.rows) {
          await emailQueue.enqueue({ organizationId: row.organization_id, jobType: 'notification', resourceType: 'notifications',
            resourceId: row.notification_id, idempotencyKey: `notification:${row.notification_id}`, to: row.email,
            subject: row.title, text: row.body, actorIssuer: row.issuer, actorSubject: row.subject });
        }
        if (candidates.rowCount) console.log(JSON.stringify({ event: 'notification_email_jobs_enqueued', count: candidates.rowCount }));
      }
    } catch (error) {
      console.error(JSON.stringify({ event: 'scheduled_notifications_failed', code: 'database_error' }));
    } finally {
      notificationRunning = false;
    }
  };
  void runNotificationSchedule();
  const notificationTimer = setInterval(() => { void runNotificationSchedule(); }, emailSchedule.notificationIntervalMs);
  notificationTimer.unref();
  const runEmailWorker = () => {
    emailWorker?.processBatch().then((count) => {
      if (count) console.log(JSON.stringify({ event: 'email_jobs_processed', count }));
    }).catch(() => console.error(JSON.stringify({ event: 'email_worker_failed', code: 'worker_error' })));
  };
  if (emailWorker) runEmailWorker();
  const emailTimer = emailWorker ? setInterval(() => {
    runEmailWorker();
  }, emailSchedule.workerIntervalMs) : null;
  emailTimer?.unref();
  const port = Number(environment.PORT || 4000);
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`Synexis Workspace API listening on port ${port}`);
  });

  async function shutdown(signal) {
    console.log(`${signal} received; shutting down`);
    server.close(async () => {
      clearInterval(notificationTimer);
      if (emailTimer) clearInterval(emailTimer);
      await pool.end().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  return { app, pool, server };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer().catch((error) => {
    console.error('API startup failed:', error.message);
    process.exit(1);
  });
}
