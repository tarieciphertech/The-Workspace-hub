import assert from 'node:assert/strict';
import test from 'node:test';
import { canUsePreviewMode, getLoginErrorMessage, getWorkspaceAuthState } from './workspace-auth-state.js';

test('login errors expose only fixed user-facing messages', () => {
  assert.equal(getLoginErrorMessage('cancelled'), 'Sign-in was cancelled. You can try again when ready.');
  assert.equal(getLoginErrorMessage('failed'), 'Sign-in could not be completed. Please try again.');
  assert.equal(getLoginErrorMessage('https://attacker.example'), '');
});

test('browser preview is development-only and disabled when an identity provider is configured', () => {
  assert.equal(canUsePreviewMode({ development: true, supabaseConfigured: false, zitadelConfigured: false }), true);
  assert.equal(canUsePreviewMode({ development: false, supabaseConfigured: false, zitadelConfigured: false }), false);
  assert.equal(canUsePreviewMode({ development: true, supabaseConfigured: true, zitadelConfigured: false }), false);
  assert.equal(canUsePreviewMode({ development: true, supabaseConfigured: false, zitadelConfigured: true }), false);
});

test('unauthenticated users get a ZITADEL sign-in state', () => {
  assert.equal(getWorkspaceAuthState({ zitadelConfigured: true, loading: false, session: null }), 'sign-in');
});

test('authenticated identities without membership get basic workspace access', () => {
  assert.equal(getWorkspaceAuthState({
    zitadelConfigured: true,
    loading: false,
    session: { authenticated: true },
    access: { status: 'basic' }
  }), 'workspace-basic');
});

test('active membership never falls back to browser preview records', () => {
  assert.equal(getWorkspaceAuthState({
    zitadelConfigured: true,
    loading: false,
    session: { authenticated: true },
    access: { status: 'active' },
    previewAllowed: true
  }), 'workspace-connected');
});

test('preview is available only when explicitly allowed without production identity configuration', () => {
  assert.equal(getWorkspaceAuthState({ zitadelConfigured: false, loading: false, previewAllowed: true }), 'preview');
  assert.equal(getWorkspaceAuthState({ zitadelConfigured: false, loading: false, previewAllowed: false }), 'legacy');
});

test('loading takes precedence over auth or preview routes', () => {
  assert.equal(getWorkspaceAuthState({ zitadelConfigured: true, loading: true, previewAllowed: true }), 'loading');
});
