export function canUsePreviewMode({ development, supabaseConfigured, zitadelConfigured }) {
  return Boolean(development && !supabaseConfigured && !zitadelConfigured);
}

export function getLoginErrorMessage(code) {
  if (code === 'cancelled') return 'Sign-in was cancelled. You can try again when ready.';
  if (code === 'failed') return 'Sign-in could not be completed. Please try again.';
  return '';
}

export function getWorkspaceAuthState({ zitadelConfigured, loading, session, access, previewAllowed }) {
  if (loading) return 'loading';
  if (zitadelConfigured) {
    if (!session?.authenticated) return 'sign-in';
    if (!access || access.status === 'loading') return 'checking-access';
    if (access.status === 'unauthenticated') return 'sign-in';
    if (access.status === 'pending') return 'access-pending';
    if (access.status === 'active') return 'workspace-connected';
    return 'access-error';
  }
  if (previewAllowed) return 'preview';
  return 'legacy';
}
