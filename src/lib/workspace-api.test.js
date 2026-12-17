import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkspaceApi } from './workspace-api.js';

test('workspace access restores a session with same-site cookies and the CSRF marker', async () => {
  let request;
  const api = createWorkspaceApi('https://api.example.test', async (url, options) => {
    request = { url, options };
    return {
      status: 200,
      ok: true,
      async json() {
        return {
          profile: { displayName: 'Verified User', email: 'verified@example.test', emailVerified: true },
          memberships: [{ organization_id: 'org-1' }]
        };
      }
    };
  });
  assert.deepEqual(await api.getAccess(), {
    status: 'active',
    profile: { displayName: 'Verified User', email: 'verified@example.test', emailVerified: true },
    memberships: [{ organization_id: 'org-1' }]
  });
  assert.equal(request.url, 'https://api.example.test/v1/me');
  assert.equal(request.options.credentials, 'include');
  assert.equal(request.options.cache, 'no-store');
  assert.equal(request.options.headers['X-Workspace-Request'], '1');
});

test('an identity without a provisioned membership gets profile-only access', async () => {
  const api = createWorkspaceApi('https://api.example.test', async () => ({
    status: 200,
    ok: true,
    async json() {
      return {
        profile: { displayName: 'Verified User', email: 'verified@example.test', emailVerified: true },
        memberships: []
      };
    }
  }));
  assert.deepEqual(await api.getAccess(), {
    status: 'basic',
    profile: { displayName: 'Verified User', email: 'verified@example.test', emailVerified: true },
    memberships: []
  });
});

test('preserves an unverified email claim for the profile UI', async () => {
  const api = createWorkspaceApi('https://api.example.test', async () => ({
    status: 200,
    ok: true,
    async json() {
      return {
        profile: { displayName: 'Verified User', email: 'user@example.test', emailVerified: false },
        memberships: []
      };
    }
  }));
  assert.deepEqual(await api.getAccess(), {
    status: 'basic',
    profile: { displayName: 'Verified User', email: 'user@example.test', emailVerified: false },
    memberships: []
  });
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

test('legacy identity provisioning errors do not become a pending sign-in state', async () => {
  const api = createWorkspaceApi('https://api.example.test', async () => ({
    status: 403, ok: false, async json() { return { error: 'identity_not_provisioned' }; }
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
