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

const { Pool } = pg;
const ORGANIZATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBJECT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const ROLE_KEYS = new Set(['organization_admin', 'manager', 'member']);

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

export function createApp({ pool, requireIdentity, oidcFlow = null }) {
  if (!pool || typeof requireIdentity !== 'function') {
    throw new Error('createApp requires a database pool and OIDC identity middleware');
  }

  const app = express();
  app.disable('x-powered-by');
  app.use(helmet());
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
            'SELECT id, slug, display_name FROM workspace_auth.organizations WHERE id = $1',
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

  app.post('/v1/organizations/:organizationId/invitations', requireIdentity, async (req, res) => {
    const { organizationId } = req.params;
    const { email, role } = req.body || {};
    if (!ORGANIZATION_ID_PATTERN.test(organizationId)) return res.status(400).json({ error: 'invalid_organization_id' });
    if (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !ROLE_KEYS.has(role)) {
      return res.status(400).json({ error: 'invalid_invitation' });
    }
    const inviteToken = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(inviteToken).digest('hex');
    try {
      const result = await pool.query(
        'SELECT * FROM workspace_auth.admin_create_invitation($1, $2, $3, $4, $5, $6)',
        [req.identity.issuer, req.identity.subject, organizationId, email.trim().toLowerCase(), role, tokenHash]
      );
      res.setHeader('Cache-Control', 'no-store');
      return res.status(201).json({ invitation: result.rows[0], inviteToken });
    } catch (error) { return sendAdminError(error, res); }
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
      endpoints: ['/health', '/health/ready', '/auth/login', '/auth/callback', '/auth/session', '/auth/logout', '/v1/me', '/v1/organizations/:organizationId', '/v1/organizations/:organizationId/members', '/v1/organizations/:organizationId/invitations', '/v1/invitations/accept', '/v1/organizations/:organizationId/audit']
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
  const oidcConfiguration = readOidcConfiguration(environment);
  const oidcFlowConfig = readOidcFlowConfig(environment);
  const pool = createPool(environment);
  const oidcStore = createEncryptedPgStore(pool, oidcFlowConfig.encryptionKey);
  const oidcFlow = createOidcFlow({ config: oidcFlowConfig, store: oidcStore });
  const app = createApp({
    pool,
    requireIdentity: createRequireIdentity(oidcConfiguration, { resolveSession: oidcFlow.resolveCookieIdentity }),
    oidcFlow
  });
  const port = Number(environment.PORT || 4000);
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`Synexis Workspace API listening on port ${port}`);
  });

  async function shutdown(signal) {
    console.log(`${signal} received; shutting down`);
    server.close(async () => {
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
