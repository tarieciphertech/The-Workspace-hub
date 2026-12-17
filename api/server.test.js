import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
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
  req.identity = {
    ...identity,
    displayName: 'Verified User',
    email: 'verified@example.test',
    emailVerified: true
  };
  return next();
}

async function startApp(t, pool, requireIdentity = testIdentity) {
  const server = createApp({ pool, requireIdentity }).listen(0, '127.0.0.1');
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
    '/v1/me', '/v1/organizations/:organizationId',
    '/v1/organizations/:organizationId/resources/:resource',
    '/v1/organizations/:organizationId/resources/:resource/:id',
    '/v1/organizations/:organizationId/members', '/v1/organizations/:organizationId/members/:subject',
    '/v1/organizations/:organizationId/invitations', '/v1/organizations/:organizationId/invitations/:invitationId',
    '/v1/organizations/:organizationId/assignees', '/v1/organizations/:organizationId/audit',
    '/v1/invitations/accept'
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

test('invitation listing requires authentication and sends the verified issuer, subject, and organization to PostgreSQL', async (t) => {
  const calls = [];
  const pool = { async query(sql, args) {
    calls.push({ sql, args });
    return { rows: [{ id: '55555555-5555-4555-8555-555555555555', email: 'invitee@example.test' }] };
  } };
  const baseUrl = await startApp(t, pool);
  const unauthenticated = await fetch(`${baseUrl}/v1/organizations/${organizationId}/invitations`);
  assert.equal(unauthenticated.status, 401);
  assert.deepEqual(await unauthenticated.json(), { error: 'unauthorized' });
  assert.equal(calls.length, 0);

  const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}/invitations`, {
    headers: { authorization: 'Bearer test-token' }
  });
  assert.equal(response.status, 200);
  assert.match(calls[0].sql, /workspace_auth\.admin_list_invitations/);
  assert.deepEqual(calls[0].args, [identity.issuer, identity.subject, organizationId]);
  assert.deepEqual((await response.json()).invitations, [
    { id: '55555555-5555-4555-8555-555555555555', email: 'invitee@example.test' }
  ]);
});

test('unprovisioned identities and ordinary members are denied invitation listing without database details', async (t) => {
  const calls = [];
  const identities = new Map([
    ['Bearer unprovisioned-token', 'unprovisioned-subject'],
    ['Bearer member-token', 'member-subject']
  ]);
  const requireIdentity = (req, res, next) => {
    const subject = identities.get(req.headers.authorization);
    if (!subject) return res.status(401).json({ error: 'unauthorized' });
    req.identity = { ...identity, subject };
    return next();
  };
  const pool = { async query(sql, args) {
    calls.push({ sql, args });
    throw Object.assign(new Error('private database detail'), { code: '42501' });
  } };
  const baseUrl = await startApp(t, pool, requireIdentity);

  for (const [authorization, subject] of identities) {
    const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}/invitations`, {
      headers: { authorization }
    });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'organization_admin_required' });
    assert.deepEqual(calls.at(-1).args, [identity.issuer, subject, organizationId]);
  }
  assert.equal(calls.length, 2);
});

test('missing admin database functions return a sanitized unavailable response, not an authorization denial', async (t) => {
  const pool = { async query() {
    throw Object.assign(new Error('schema detail must not be exposed'), { code: '42883' });
  } };
  const baseUrl = await startApp(t, pool);
  const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}/invitations`, {
    headers: { authorization: 'Bearer test-token' }
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'administration_unavailable' });
});

test('unexpected invitation-list database errors stay generic and do not leak details', async (t) => {
  const pool = { async query() {
    throw Object.assign(new Error('private database detail'), { code: 'XX000' });
  } };
  const baseUrl = await startApp(t, pool);
  const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}/invitations`, {
    headers: { authorization: 'Bearer test-token' }
  });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'administration_request_failed' });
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

test('invitation creation stores only a token hash and returns a one-time no-store token', async (t) => {
  let args;
  const pool = { async query(_sql, values) { args = values; return { rows: [{ id: '55555555-5555-4555-8555-555555555555', expires_at: '2030-01-01T00:00:00.000Z' }] }; } };
  const baseUrl = await startApp(t, pool);
  const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}/invitations`, {
    method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'Invitee@Example.test', role: 'member' })
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.equal(body.invitation.id, '55555555-5555-4555-8555-555555555555');
  assert.match(body.inviteToken, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(args[5], body.inviteToken);
  assert.equal(args[3], 'invitee@example.test');
  assert.equal(args[5], createHash('sha256').update(body.inviteToken).digest('hex'));
});

test('invitation acceptance requires server-verified email and never trusts request identity fields', async (t) => {
  let queried = false;
  const pool = { async query() { queried = true; return { rows: [] }; } };
  const baseUrl = await startApp(t, pool, (req, res, next) => {
    testIdentity(req, res, () => {
      req.identity = { ...req.identity, emailVerified: false };
      next();
    });
  });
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
      throw new Error(`Unexpected query: ${sql}`);
    }
  };
  const baseUrl = await startApp(t, pool);
  const response = await fetch(`${baseUrl}/v1/me`, { headers: { authorization: 'Bearer test-token' } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    identity,
    profile: { displayName: 'Verified User', email: 'verified@example.test', emailVerified: true },
    memberships: [{
      userId: membership.user_id,
      organizationId,
      organizationSlug: 'synexis',
      organizationName: 'Synexis',
      role: 'partner'
    }]
  });
});

test('returns the verified profile to an authenticated identity without a membership', async (t) => {
  const pool = {
    async query(sql, args) {
      assert.match(sql, /workspace_auth\.resolve_identity/);
      assert.deepEqual(args, [identity.issuer, identity.subject]);
      return { rows: [] };
    }
  };
  const baseUrl = await startApp(t, pool);
  const response = await fetch(`${baseUrl}/v1/me`, { headers: { authorization: 'Bearer test-token' } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    identity,
    profile: { displayName: 'Verified User', email: 'verified@example.test', emailVerified: true },
    memberships: []
  });
});

test('returns an unverified profile email while preserving its verification status', async (t) => {
  const pool = { async query() { return { rows: [] }; } };
  const requireIdentity = (req, res, next) => testIdentity(req, res, () => {
    req.identity = { ...req.identity, email: 'user@example.test', emailVerified: false };
    next();
  });
  const baseUrl = await startApp(t, pool, requireIdentity);
  const response = await fetch(`${baseUrl}/v1/me`, { headers: { authorization: 'Bearer test-token' } });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).profile, {
    displayName: 'Verified User',
    email: 'user@example.test',
    emailVerified: false
  });
});

test('profile-only access does not authorize organization data or administration', async (t) => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.startsWith('SELECT * FROM workspace_auth.authorize_membership')) return { rows: [] };
      return { rows: [] };
    },
    release() {}
  };
  const pool = {
    async query(sql, args) {
      if (sql.includes('workspace_auth.resolve_identity')) {
        assert.deepEqual(args, [identity.issuer, identity.subject]);
        return { rows: [] };
      }
      if (sql.includes('workspace_auth.admin_list_members')) {
        throw Object.assign(new Error('forbidden'), { code: '42501' });
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    async connect() { return client; }
  };
  const baseUrl = await startApp(t, pool);
  const profile = await fetch(`${baseUrl}/v1/me`, { headers: { authorization: 'Bearer test-token' } });
  const records = await fetch(`${baseUrl}/v1/organizations/${organizationId}/resources/finance`, {
    headers: { authorization: 'Bearer test-token' }
  });
  const members = await fetch(`${baseUrl}/v1/organizations/${organizationId}/members`, {
    headers: { authorization: 'Bearer test-token' }
  });
  assert.equal(profile.status, 200);
  assert.equal(records.status, 403);
  assert.deepEqual(await records.json(), { error: 'organization_access_denied' });
  assert.equal(members.status, 403);
  assert.deepEqual(await members.json(), { error: 'organization_admin_required' });
  assert.equal(statements.some((sql) => sql.startsWith('SELECT count(*) FROM workspace_auth.finance_entries')), false);
  assert.equal(statements.at(-1), 'ROLLBACK');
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
