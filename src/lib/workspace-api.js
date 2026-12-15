export function createWorkspaceApi(base, fetchImpl = fetch) {
  if (!base) throw new Error('Workspace API base URL is required');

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
      return { status: 'active', memberships: Array.isArray(result.memberships) ? result.memberships : [] };
    }
  });
}
