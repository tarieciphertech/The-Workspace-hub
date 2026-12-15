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
