import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkspaceApi } from './workspace-api.js';

test('workspace access restores a session with same-site cookies and the CSRF marker', async () => {
  let request;
  const api = createWorkspaceApi('https://api.example.test', async (url, options) => {
    request = { url, options };
    return { status: 200, ok: true, async json() { return { memberships: [{ organization_id: 'org-1' }] }; } };
  });
  assert.deepEqual(await api.getAccess(), { status: 'active', memberships: [{ organization_id: 'org-1' }] });
  assert.equal(request.url, 'https://api.example.test/v1/me');
  assert.equal(request.options.credentials, 'include');
  assert.equal(request.options.cache, 'no-store');
  assert.equal(request.options.headers['X-Workspace-Request'], '1');
});

test('an identity without a provisioned membership becomes access pending', async () => {
  const api = createWorkspaceApi('https://api.example.test', async () => ({
    status: 403, ok: false, async json() { return { error: 'identity_not_provisioned' }; }
  }));
  assert.deepEqual(await api.getAccess(), { status: 'pending' });
});

test('unauthenticated sessions remain signed out', async () => {
  const api = createWorkspaceApi('https://api.example.test', async () => ({ status: 401, ok: false }));
  assert.deepEqual(await api.getAccess(), { status: 'unauthenticated' });
});

test('unexpected authorization failures fail closed', async () => {
  const api = createWorkspaceApi('https://api.example.test', async () => ({
    status: 403, ok: false, async json() { return { error: 'organization_access_denied' }; }
  }));
  await assert.rejects(api.getAccess(), /access was denied/);
});

test('business module requests use the server session cookie and serialize only requested records', async () => {
  const requests = [];
  const api = createWorkspaceApi('https://api.example.test', async (url, options) => {
    requests.push({ url, options });
    return { status: 201, ok: true, async json() { return { record: { id: 'record-1' } }; } };
  });
  await api.createResource('org-1', 'tasks', { title: 'Review release', assignee_subject: 'verified-subject' });
  assert.equal(requests[0].url, 'https://api.example.test/v1/organizations/org-1/resources/tasks');
  assert.equal(requests[0].options.credentials, 'include');
  assert.equal(requests[0].options.headers['X-Workspace-Request'], '1');
  assert.equal(requests[0].options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(requests[0].options.body), { title: 'Review release', assignee_subject: 'verified-subject' });
  assert.equal(requests[0].options.headers.Authorization, undefined);
});

test('resource and audit reads encode organization selectors and fail closed on authorization errors', async () => {
  const requests = [];
  const api = createWorkspaceApi('https://api.example.test', async (url, options) => {
    requests.push({ url, options });
    return { status: 403, ok: false, async json() { return { error: 'organization_access_denied' }; } };
  });
  await assert.rejects(api.listResource('org-1', 'finance', { page: '2', search: 'budget' }), /organization_access_denied/);
  assert.match(requests[0].url, /resources\/finance\?page=2&search=budget$/);
  await assert.rejects(api.getAuditEvents('org-1'), /organization_access_denied/);
});

test('workflow clients route milestone, comment, approval, report and admin operations through the cookie session', async () => {
  const requests = []
  const api = createWorkspaceApi('https://api.example.test', async (url, options) => {
    requests.push({ url, options })
    return { status: 200, ok: true, async json() { return { result: true } } }
  })
  await api.getDashboard('org/1')
  await api.getFinanceReport('org-1', { from: '2026-01-01', to: '2026-01-31' })
  await api.createMilestone('org-1', 'project-1', { title: 'Release' })
  await api.addTaskComment('org-1', 'task-1', 'Ready')
  await api.reviewApproval('org-1', 'approval-1', { status: 'approved', version: 1 })
  await api.updateMember('org-1', 'subject-1', { role: 'manager' })
  assert.match(requests[0].url, /organizations\/org%2F1\/dashboard$/)
  assert.match(requests[1].url, /finance\/reports\?from=2026-01-01&to=2026-01-31$/)
  assert.match(requests[2].url, /projects\/project-1\/milestones$/)
  assert.match(requests[3].url, /tasks\/task-1\/comments$/)
  assert.match(requests[4].url, /approvals\/approval-1$/)
  assert.match(requests[5].url, /members\/subject-1$/)
  for (const request of requests) {
    assert.equal(request.options.credentials, 'include')
    assert.equal(request.options.headers.Authorization, undefined)
  }
})
