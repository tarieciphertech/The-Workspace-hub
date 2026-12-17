export function createWorkspaceApi(base, fetchImpl = fetch) {
  if (!base) throw new Error('Workspace API base URL is required');

  async function request(path, options = {}) {
    const response = await fetchImpl(`${base}${path}`, {
      ...options,
      credentials: 'include',
      cache: 'no-store',
      headers: {
        'X-Workspace-Request': '1',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers
      }
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(result.error || 'workspace_api_request_failed');
      error.status = response.status;
      error.code = result.error;
      throw error;
    }
    return result;
  }

  return Object.freeze({
    async getAccess() {
      const response = await fetchImpl(`${base}/v1/me`, {
        credentials: 'include',
        cache: 'no-store',
        headers: { 'X-Workspace-Request': '1' }
      });
      if (response.status === 401) return { status: 'unauthenticated' };
      if (response.status === 403) {
        const result = await response.json().catch(() => ({}));
        if (result.error === 'identity_not_provisioned') return { status: 'pending' };
        throw new Error('Workspace access was denied');
      }
      if (!response.ok) throw new Error('Could not check Workspace Hub access');
      const result = await response.json();
      const memberships = Array.isArray(result.memberships) ? result.memberships : [];
      return {
        status: memberships.length ? 'active' : 'basic',
        profile: result.profile || null,
        memberships
      };
    },
    async listResource(organizationId, resource, query = {}) {
      const params = new URLSearchParams(query);
      const suffix = params.size ? `?${params}` : '';
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/resources/${encodeURIComponent(resource)}${suffix}`);
    },
    async createResource(organizationId, resource, record) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/resources/${encodeURIComponent(resource)}`, {
        method: 'POST', body: JSON.stringify(record)
      });
    },
    async updateResource(organizationId, resource, id, patch) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/resources/${encodeURIComponent(resource)}/${encodeURIComponent(id)}`, {
        method: 'PATCH', body: JSON.stringify(patch)
      });
    },
    async getAssignees(organizationId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/assignees`);
    },
    async getAuditEvents(organizationId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/audit`);
    }
  });
}
