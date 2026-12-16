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
      return { status: 'active', memberships: Array.isArray(result.memberships) ? result.memberships : [] };
    },
    async getOrganization(organizationId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}`);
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
    async convertOpportunity(organizationId, opportunityId, version) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/opportunities/${encodeURIComponent(opportunityId)}/convert`, { method: 'POST', body: JSON.stringify({ version }) });
    },
    async archiveResource(organizationId, resource, id, version) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/resources/${encodeURIComponent(resource)}/${encodeURIComponent(id)}`, {
        method: 'DELETE', body: JSON.stringify({ version })
      });
    },
    async getDashboard(organizationId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/dashboard`);
    },
    async getFinanceReport(organizationId, query = {}) {
      const params = new URLSearchParams(query); const suffix = params.size ? `?${params}` : '';
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/finance/reports${suffix}`);
    },
    async getMilestones(organizationId, projectId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/projects/${encodeURIComponent(projectId)}/milestones`);
    },
    async createMilestone(organizationId, projectId, milestone) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/projects/${encodeURIComponent(projectId)}/milestones`, { method: 'POST', body: JSON.stringify(milestone) });
    },
    async updateMilestone(organizationId, milestoneId, patch) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/milestones/${encodeURIComponent(milestoneId)}`, { method: 'PATCH', body: JSON.stringify(patch) });
    },
    async getProjectComments(organizationId, projectId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/projects/${encodeURIComponent(projectId)}/comments`);
    },
    async addProjectComment(organizationId, projectId, body) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/projects/${encodeURIComponent(projectId)}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
    },
    async getTaskComments(organizationId, taskId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/tasks/${encodeURIComponent(taskId)}/comments`);
    },
    async addTaskComment(organizationId, taskId, body) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/tasks/${encodeURIComponent(taskId)}/comments`, { method: 'POST', body: JSON.stringify({ body }) });
    },
    async getActivity(organizationId, resource, id) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/resources/${encodeURIComponent(resource)}/${encodeURIComponent(id)}/activity`);
    },
    async listNotifications(organizationId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/notifications`);
    },
    async updateNotification(organizationId, notificationId, read = true) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/notifications/${encodeURIComponent(notificationId)}`, { method: 'PATCH', body: JSON.stringify({ read }) });
    },
    async setNotificationPreferences(organizationId, preferences) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/notification-preferences`, { method: 'PUT', body: JSON.stringify(preferences) });
    },
    async getNotificationPreferences(organizationId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/notification-preferences`);
    },
    async listApprovals(organizationId, { mine = false } = {}) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/approvals${mine ? '?mine=true' : ''}`);
    },
    async createApproval(organizationId, requestRecord) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/approvals`, { method: 'POST', body: JSON.stringify(requestRecord) });
    },
    async reviewApproval(organizationId, requestId, review) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/approvals/${encodeURIComponent(requestId)}`, { method: 'PATCH', body: JSON.stringify(review) });
    },
    async getAssignees(organizationId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/assignees`);
    },
    async getAuditEvents(organizationId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/audit`);
    },
    async listMembers(organizationId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/members`);
    },
    async updateOrganizationProfile(organizationId, displayName, profile = {}) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/profile`, { method: 'PATCH', body: JSON.stringify({ displayName, profile }) });
    },
    async updateMember(organizationId, subject, patch) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(subject)}`, { method: 'PATCH', body: JSON.stringify(patch) });
    },
    async listInvitations(organizationId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/invitations`);
    },
    async listEmailDeliveries(organizationId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/email-deliveries`);
    },
    async createInvitation(organizationId, invitation) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/invitations`, { method: 'POST', body: JSON.stringify(invitation) });
    },
    async revokeInvitation(organizationId, invitationId) {
      return request(`/v1/organizations/${encodeURIComponent(organizationId)}/invitations/${encodeURIComponent(invitationId)}`, { method: 'DELETE' });
    },
    async acceptInvitation(token) {
      return request('/v1/invitations/accept', { method: 'POST', body: JSON.stringify({ token }) });
    }
  });
}
