import { createWorkspaceApi } from './workspace-api.js';

const configuredBase = import.meta.env?.VITE_API_BASE_URL?.trim();

function getApiBase() {
  if (!configuredBase) return null;
  const url = new URL(configuredBase);
  if (url.protocol !== 'https:' && !(import.meta.env.DEV && url.hostname === 'localhost')) {
    throw new Error('VITE_API_BASE_URL must use HTTPS');
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('VITE_API_BASE_URL must be an origin without credentials, path, query, or fragment');
  }
  return url.origin;
}

export const isZitadelConfigured = Boolean(configuredBase);

export async function getZitadelSession() {
  const base = getApiBase();
  if (!base) return null;
  const response = await fetch(`${base}/auth/session`, { credentials: 'include', cache: 'no-store' });
  if (!response.ok) throw new Error('Could not restore the ZITADEL session');
  return response.json();
}

export async function getWorkspaceAccess() {
  const base = getApiBase();
  if (!base) return { status: 'configuration-error' };
  return createWorkspaceApi(base).getAccess();
}

export function getWorkspaceApi() {
  const base = getApiBase();
  if (!base) throw new Error('Workspace API is not configured');
  return createWorkspaceApi(base);
}

export function beginZitadelLogin() {
  const base = getApiBase();
  if (!base) throw new Error('ZITADEL login is not configured');
  window.location.assign(`${base}/auth/login`);
}

export async function beginZitadelLogout() {
  const base = getApiBase();
  if (!base) throw new Error('ZITADEL login is not configured');
  const response = await fetch(`${base}/auth/logout`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'X-Workspace-Request': '1' }
  });
  if (!response.ok) throw new Error('Could not end the ZITADEL session');
  const { logoutUrl } = await response.json();
  const target = new URL(logoutUrl);
  if (target.protocol !== 'https:' || target.origin !== 'https://auth.synexistech.co.zw') {
    throw new Error('ZITADEL returned an unexpected logout URL');
  }
  window.location.assign(target.href);
}
