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

async function startApp(t, pool, extra = {}) {
  const server = createApp({ pool, requireIdentity: testIdentity, ...extra }).listen(0, '127.0.0.1');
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
    '/v1/me', '/v1/organizations/:organizationId', '/v1/organizations/:organizationId/dashboard', '/v1/organizations/:organizationId/resources/:resource', '/v1/organizations/:organizationId/finance/reports', '/v1/organizations/:organizationId/projects/:projectId/milestones', '/v1/organizations/:organizationId/tasks/:taskId/comments', '/v1/organizations/:organizationId/approvals', '/v1/organizations/:organizationId/notifications', '/v1/organizations/:organizationId/members',
    '/v1/organizations/:organizationId/invitations', '/v1/invitations/accept', '/v1/organizations/:organizationId/audit'
  ]);
});

test('member administration delegates authorization and identity resolution to the database function', async (t) => {
  const calls = [];
  const pool = { async query(sql, args) {
    calls.push({ sql, args });
    return { rows: [{ issuer: identity.issuer, subject: 'verified-subject', role: 'organization_admin', status: 'active' }] };
  } };
  const baseUrl = await startApp(t, pool);
  const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}/members`, {
    headers: { authorization: 'Bearer test-token' }
  });
  assert.equal(response.status, 200);
  assert.match(calls[0].sql, /workspace_auth\.admin_list_members/);
  assert.deepEqual(calls[0].args, [identity.issuer, identity.subject, organizationId]);
  assert.equal((await response.json()).members[0].role, 'organization_admin');
});

test('member role changes are denied when database authorization rejects the actor', async (t) => {
  const pool = { async query() { const error = new Error('denied'); error.code = '42501'; throw error; } };
  const baseUrl = await startApp(t, pool);
  const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}/members/target-subject`, {
    method: 'PATCH', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'organization_admin' })
  });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'organization_admin_required' });
});

test('invitation creation fails closed if transactional email is not configured', async (t) => {
  let queried = false;
  const baseUrl = await startApp(t, { async query() { queried = true; return { rows: [] }; } });
  const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}/invitations`, {
    method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'Invitee@Example.test', role: 'member' })
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'email_delivery_not_configured' });
  assert.equal(queried, false);
});

test('configured email delivery retries failures and does not return invitation token to the browser', async (t) => {
  let attempts = 0; let inviteTokenInEmail = false; let deliveryArgs;
  const pool = { async query(sql, values) {
    if (sql.includes('admin_create_invitation')) return { rows: [{ id: '55555555-5555-4555-8555-555555555555' }] };
    if (sql.includes('record_email_delivery')) { deliveryArgs = values; return { rows: [{ record_email_delivery: 'delivery-id' }] }; }
    return { rows: [] };
  } };
  const emailer = { async send(message) {
    attempts += 1; inviteTokenInEmail = /one-time invitation code: [A-Za-z0-9_-]{43}/.test(message.text);
    if (attempts < 2) { const error = new Error('provider failed'); error.code = 'email_provider_unavailable'; throw error; }
    return { messageId: 'provider-message-id' };
  } };
  const baseUrl = await startApp(t, pool, { emailer });
  const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}/invitations`, {
    method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'invitee@example.test', role: 'member' })
  });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.delivery, 'sent');
  assert.equal(body.inviteToken, undefined);
  assert.equal(attempts, 2);
  assert.equal(inviteTokenInEmail, true);
  assert.equal(deliveryArgs[5], 'sent');
  assert.equal(deliveryArgs[6], 'provider-message-id');
});

test('invitation acceptance requires server-verified email and never trusts request identity fields', async (t) => {
  let queried = false;
  const pool = { async query() { queried = true; return { rows: [] }; } };
  const baseUrl = await startApp(t, pool);
  const response = await fetch(`${baseUrl}/v1/invitations/accept`, {
    method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'x'.repeat(43), email: 'victim@example.test', subject: 'attacker-subject' })
  });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'verified_email_required' });
  assert.equal(queried, false);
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
      if (sql.includes('workspace_auth.resolve_identity')) {
        assert.deepEqual(args, [identity.issuer, identity.subject]);
        return { rows: [membership] };
      }
      assert.match(sql, /workspace_auth\.update_identity_profile/);
      assert.deepEqual(args, [identity.issuer, identity.subject, null, null, false]);
      return { rows: [{ update_identity_profile: false }] };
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
      if (sql.includes('has_current_permission')) return { rows: [{ allowed: true }] };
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
  assert.deepEqual(statements[2].args, [membership.user_id, organizationId, identity.issuer, identity.subject]);
  assert.equal(statements.at(-1).sql, 'COMMIT');
});

test('business record creation uses verified tenant and actor context inside the authorized transaction', async (t) => {
  const statements = [];
  const client = {
    async query(sql, args = []) {
      statements.push({ sql, args });
      if (sql.startsWith('SELECT * FROM workspace_auth.authorize_membership')) return { rows: [membership] };
      if (sql.includes('has_current_permission')) return { rows: [{ allowed: true }] };
      if (sql.startsWith('INSERT INTO workspace_auth.tasks')) return { rows: [{ id: '66666666-6666-4666-8666-666666666666', title: 'Release review', version: 1 }] };
      return { rows: [] };
    },
    release() {}
  };
  const baseUrl = await startApp(t, { async connect() { return client; } });
  const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}/resources/tasks`, {
    method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Release review', status: 'todo', assignee_subject: null })
  });
  assert.equal(response.status, 201);
  assert.equal(statements[2].args[2], identity.issuer);
  assert.equal(statements[2].args[3], identity.subject);
  const insert = statements.find(({ sql }) => sql.startsWith('INSERT INTO workspace_auth.tasks'));
  assert.ok(insert);
  assert.equal(insert.args[0], organizationId);
  assert.equal(insert.args[1], identity.issuer);
  assert.equal(insert.args[2], identity.subject);
  assert.equal(statements.at(-1).sql, 'COMMIT');

  const forgedTenant = await fetch(`${baseUrl}/v1/organizations/${organizationId}/resources/tasks`, {
    method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Forged scope', organization_id: '33333333-3333-4333-8333-333333333333' })
  });
  assert.equal(forgedTenant.status, 400);
  assert.deepEqual(await forgedTenant.json(), { error: 'unknown_field' });
});

test('finance record access is denied before business queries when role permission is absent', async (t) => {
  const statements = [];
  const client = {
    async query(sql, args = []) {
      statements.push({ sql, args });
      if (sql.startsWith('SELECT * FROM workspace_auth.authorize_membership')) return { rows: [membership] };
      if (sql.includes('has_current_permission')) return { rows: [{ allowed: false }] };
      return { rows: [] };
    },
    release() {}
  };
  const baseUrl = await startApp(t, { async connect() { return client; } });
  const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}/resources/finance`, {
    headers: { authorization: 'Bearer test-token' }
  });
  assert.equal(response.status, 403);
  assert.equal(statements.some(({ sql }) => sql.startsWith('SELECT count(*) FROM workspace_auth.finance_entries')), false);
  assert.equal(statements.at(-1).sql, 'ROLLBACK');
});

test('invalid project filters fail before opening a tenant transaction', async (t) => {
  let connected = false;
  const baseUrl = await startApp(t, { async connect() { connected = true; throw new Error('unexpected connection'); } });
  const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}/resources/tasks?projectId=bad`, {
    headers: { authorization: 'Bearer test-token' }
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: 'invalid_project_id' });
  assert.equal(connected, false);
});
