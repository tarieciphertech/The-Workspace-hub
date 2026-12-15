import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createApp } from './server.js';

const identity = { issuer: 'https://auth.synexistech.co.zw', subject: 'verified-subject' };
const organizationId = '22222222-2222-4222-8222-222222222222';
const membership = {
  user_id: '11111111-1111-4111-8111-111111111111',
  organization_id: organizationId,
  organization_slug: 'synexis',
  organization_name: 'Synexis',
  membership_role: 'partner'
};

function testIdentity(req, res, next) {
  if (req.headers.authorization !== 'Bearer test-token') {
    return res.status(401).json({ error: 'unauthorized' });
  }
  req.identity = identity;
  return next();
}

async function startApp(t, pool) {
  const server = createApp({ pool, requireIdentity: testIdentity }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('health endpoints do not disclose database name or role', async (t) => {
  const pool = { async query() { return { rows: [{ '?column?': 1 }] }; } };
  const baseUrl = await startApp(t, pool);
  const health = await fetch(`${baseUrl}/health`);
  const ready = await fetch(`${baseUrl}/health/ready`);
  assert.equal(health.status, 200);
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { status: 'ready', service: 'synexis-workspace-api' });
});

test('API root is an intentional JSON endpoint and does not redirect into the frontend', async (t) => {
  const baseUrl = await startApp(t, { async query() { return { rows: [] }; } });
  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type')?.includes('application/json'), true);
  assert.deepEqual((await response.json()).endpoints, [
    '/health', '/health/ready', '/auth/login', '/auth/callback', '/auth/session', '/auth/logout',
    '/v1/me', '/v1/organizations/:organizationId'
  ]);
});

test('requires a bearer identity for workspace routes', async (t) => {
  const baseUrl = await startApp(t, { async query() { return { rows: [] }; } });
  const response = await fetch(`${baseUrl}/v1/me`);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: 'unauthorized' });
});

test('allows credentialed session checks only from the configured frontend origin', async (t) => {
  const oidcFlow = {
    config: { appOrigin: 'https://workspace.synexistech.co.zw' },
    login(_req, res) { return Promise.resolve(res.sendStatus(200)); },
    callback(_req, res) { return Promise.resolve(res.sendStatus(200)); },
    session(_req, res) { return Promise.resolve(res.status(200).json({ authenticated: false })); },
    logout(_req, res) { return Promise.resolve(res.sendStatus(200)); },
    requireSameOrigin(_req, _res, next) { return next(); }
  };
  const server = createApp({
    pool: { async query() { return { rows: [] }; } },
    requireIdentity: testIdentity,
    oidcFlow
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const session = await fetch(`${baseUrl}/auth/session`, { headers: { origin: oidcFlow.config.appOrigin } });
  assert.equal(session.status, 200);
  assert.equal(session.headers.get('access-control-allow-origin'), oidcFlow.config.appOrigin);
  assert.equal(session.headers.get('access-control-allow-credentials'), 'true');
  assert.deepEqual(await session.json(), { authenticated: false });

  const preflight = await fetch(`${baseUrl}/auth/session`, {
    method: 'OPTIONS',
    headers: { origin: oidcFlow.config.appOrigin, 'access-control-request-method': 'GET' }
  });
  assert.equal(preflight.status, 204);

  const attacker = await fetch(`${baseUrl}/auth/session`, { headers: { origin: 'https://attacker.example' } });
  assert.equal(attacker.status, 403);
});

test('returns only memberships resolved by issuer and subject', async (t) => {
  const pool = {
    async query(sql, args) {
      assert.match(sql, /workspace_auth\.resolve_identity/);
      assert.deepEqual(args, [identity.issuer, identity.subject]);
      return { rows: [membership] };
    }
  };
  const baseUrl = await startApp(t, pool);
  const response = await fetch(`${baseUrl}/v1/me`, { headers: { authorization: 'Bearer test-token' } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    identity,
    memberships: [{
      userId: membership.user_id,
      organizationId,
      organizationSlug: 'synexis',
      organizationName: 'Synexis',
      role: 'partner'
    }]
  });
});

test('denies an authenticated identity without a provisioned organization membership', async (t) => {
  const pool = {
    async query(sql, args) {
      assert.match(sql, /workspace_auth\.resolve_identity/);
      assert.deepEqual(args, [identity.issuer, identity.subject]);
      return { rows: [] };
    }
  };
  const baseUrl = await startApp(t, pool);
  const response = await fetch(`${baseUrl}/v1/me`, { headers: { authorization: 'Bearer test-token' } });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'identity_not_provisioned' });
});

test('denies an organization selector without membership and never queries tenant data', async (t) => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.startsWith('SELECT * FROM workspace_auth.authorize_membership')) return { rows: [] };
      return { rows: [] };
    },
    release() {}
  };
  const baseUrl = await startApp(t, { async connect() { return client; } });
  const otherId = '33333333-3333-4333-8333-333333333333';
  const response = await fetch(`${baseUrl}/v1/organizations/${otherId}`, {
    headers: { authorization: 'Bearer test-token' }
  });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'organization_access_denied' });
  assert.equal(statements.some((sql) => sql.startsWith('SELECT id, slug, display_name')), false);
  assert.equal(statements.at(-1), 'ROLLBACK');
});

test('reads organization data only after membership check and RLS context setup', async (t) => {
  const statements = [];
  const client = {
    async query(sql, args = []) {
      statements.push({ sql, args });
      if (sql.startsWith('SELECT * FROM workspace_auth.authorize_membership')) return { rows: [membership] };
      if (sql.startsWith('SELECT id, slug, display_name')) {
        return { rows: [{ id: organizationId, slug: 'synexis', display_name: 'Synexis' }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  const baseUrl = await startApp(t, { async connect() { return client; } });
  const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}`, {
    headers: { authorization: 'Bearer test-token' }
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    organization: { id: organizationId, slug: 'synexis', display_name: 'Synexis' }
  });
  assert.deepEqual(statements[2].args, [membership.user_id, organizationId]);
  assert.equal(statements.at(-1).sql, 'COMMIT');
});
