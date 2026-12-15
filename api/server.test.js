import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createHmac, randomBytes } from 'node:crypto';
import { createApp, readEmailScheduleConfig } from './server.js';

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
    '/health', '/health/ready', '/webhooks/resend', '/auth/login', '/auth/callback', '/auth/session', '/auth/logout',
    '/v1/me', '/v1/organizations/:organizationId', '/v1/organizations/:organizationId/dashboard', '/v1/organizations/:organizationId/resources/:resource', '/v1/organizations/:organizationId/finance/reports', '/v1/organizations/:organizationId/projects/:projectId/milestones', '/v1/organizations/:organizationId/tasks/:taskId/comments', '/v1/organizations/:organizationId/approvals', '/v1/organizations/:organizationId/notifications', '/v1/organizations/:organizationId/members',
    '/v1/organizations/:organizationId/invitations', '/v1/organizations/:organizationId/email-deliveries', '/v1/invitations/accept', '/v1/organizations/:organizationId/audit'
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

test('invitation creation durably enqueues encrypted email and does not return invitation token to browser', async (t) => {
  let enqueueArgs; let inviteTokenInEmail = false; const statements = [];
  const client = {
    async query(sql, values) {
      statements.push(sql);
      if (sql.includes('admin_create_invitation')) return { rows: [{ id: '55555555-5555-4555-8555-555555555555' }] };
      return { rows: [] };
    },
    release() {}
  };
  const pool = { async connect() { return client; } };
  const emailer = { async send() { throw new Error('worker must send asynchronously'); } };
  const emailQueue = { async enqueue(job, db) { enqueueArgs = job; inviteTokenInEmail = /one-time invitation code: [A-Za-z0-9_-]{43}/.test(job.text); assert.equal(db, client); return { id: 'job-id', status: 'pending' }; } };
  const baseUrl = await startApp(t, pool, { emailer, emailQueue });
  const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}/invitations`, {
    method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'invitee@example.test', role: 'member' })
  });
  assert.equal(response.status, 202);
  const body = await response.json();
  assert.equal(body.delivery, 'queued');
  assert.equal(body.inviteToken, undefined);
  assert.equal(inviteTokenInEmail, true);
  assert.equal(enqueueArgs.idempotencyKey, 'invitation:55555555-5555-4555-8555-555555555555');
  assert.equal(enqueueArgs.actorSubject, identity.subject);
  assert.deepEqual(statements, [
    'BEGIN',
    'SELECT * FROM workspace_auth.admin_create_invitation($1, $2, $3, $4, $5, $6)',
    'COMMIT'
  ]);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('invitation and queue insertion roll back together when queue persistence fails', async (t) => {
  const statements = [];
  const client = {
    async query(sql) { statements.push(sql); return { rows: [{ id: '55555555-5555-4555-8555-555555555555' }] }; },
    release() {}
  };
  const pool = { async connect() { return client; } };
  const baseUrl = await startApp(t, pool, {
    emailer: { async send() {} },
    emailQueue: { async enqueue() { throw new Error('database unavailable'); } }
  });
  const response = await fetch(`${baseUrl}/v1/organizations/${organizationId}/invitations`, {
    method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'invitee@example.test', role: 'member' })
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'invitation_queue_unavailable' });
  assert.deepEqual(statements, [
    'BEGIN',
    'SELECT * FROM workspace_auth.admin_create_invitation($1, $2, $3, $4, $5, $6)',
    'ROLLBACK'
  ]);
});

test('Resend webhook endpoint accepts only verified raw events and is replay-aware downstream', async (t) => {
  const signingKey = randomBytes(32);
  const secret = `whsec_${signingKey.toString('base64')}`;
  const id = 'evt_test_1'; const timestamp = String(Math.floor(Date.now() / 1000));
  const rawBody = Buffer.from(JSON.stringify({
    type: 'email.delivered', created_at: new Date(Number(timestamp) * 1000).toISOString(),
    data: { email_id: 'mail_test_1' }
  }));
  const signature = createHmac('sha256', signingKey).update(`${id}.${timestamp}.`).update(rawBody).digest('base64');
  const calls = [];
  const baseUrl = await startApp(t, { async query(sql, values) { calls.push({ sql, values }); return { rows: [{ reconcile_email_provider_event: true }] }; } }, { resendWebhookSecret: secret });
  const invalid = await fetch(`${baseUrl}/webhooks/resend`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': 'v1,invalid' },
    body: rawBody
  });
  assert.equal(invalid.status, 401);
  assert.equal(calls.length, 0);
  const accepted = await fetch(`${baseUrl}/webhooks/resend`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}` },
    body: rawBody
  });
  assert.equal(accepted.status, 202);
  assert.match(calls[0].sql, /reconcile_email_provider_event/);
  assert.deepEqual(calls[0].values, [id, 'mail_test_1', 'email.delivered', new Date(Number(timestamp) * 1000).toISOString()]);
});

test('verified provider webhooks receive a retryable response when persistence is unavailable', async (t) => {
  const signingKey = randomBytes(32);
  const secret = `whsec_${signingKey.toString('base64')}`;
  const id = 'evt_retry_test'; const timestamp = String(Math.floor(Date.now() / 1000));
  const rawBody = Buffer.from(JSON.stringify({
    type: 'email.delivered', created_at: new Date(Number(timestamp) * 1000).toISOString(),
    data: { email_id: 'mail_retry_test' }
  }));
  const signature = createHmac('sha256', signingKey).update(`${id}.${timestamp}.`).update(rawBody).digest('base64');
  const baseUrl = await startApp(t, { async query() { throw new Error('database unavailable'); } }, { resendWebhookSecret: secret });
  const response = await fetch(`${baseUrl}/webhooks/resend`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}` },
    body: rawBody
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'provider_event_temporarily_unavailable' });
});

test('email scheduler intervals use bounded configuration', () => {
  assert.deepEqual(readEmailScheduleConfig({}), {
    notificationIntervalMs: 60_000, workerIntervalMs: 5_000, workerBatchSize: 10
  });
  assert.deepEqual(readEmailScheduleConfig({
    NOTIFICATION_SCHEDULER_INTERVAL_MS: '120000', EMAIL_WORKER_INTERVAL_MS: '3000', EMAIL_WORKER_BATCH_SIZE: '20'
  }), { notificationIntervalMs: 120_000, workerIntervalMs: 3_000, workerBatchSize: 20 });
  assert.throws(() => readEmailScheduleConfig({ EMAIL_WORKER_BATCH_SIZE: '21' }), /must be an integer/);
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
