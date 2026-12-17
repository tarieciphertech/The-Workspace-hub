import assert from 'node:assert/strict';
import test from 'node:test';
import { extractOidcProfile, mergeOidcProfiles } from './oidc-profile.js';

test('missing name and email claims do not create fallback identity fields', () => {
  assert.deepEqual(extractOidcProfile({ sub: 'verified-subject' }), {
    displayName: null,
    email: null,
    emailVerified: false
  });
});

test('maps standard name parts and normalizes verified email claims', () => {
  assert.deepEqual(extractOidcProfile({
    name: '  Ada Lovelace ',
    given_name: 'Ada',
    family_name: 'Lovelace',
    email: '  ADA@example.test ',
    email_verified: true
  }), {
    displayName: 'Ada Lovelace',
    email: 'ada@example.test',
    emailVerified: true
  });
  assert.deepEqual(extractOidcProfile({
    given_name: 'Grace',
    family_name: 'Hopper',
    email: 'grace@example.test',
    email_verified: true
  }), {
    displayName: 'Grace Hopper',
    email: 'grace@example.test',
    emailVerified: true
  });
});

test('preserves the email claim while keeping verification tied to its source', () => {
  assert.deepEqual(mergeOidcProfiles(
    { email: 'id@example.test', email_verified: true },
    { email: 'userinfo@example.test', email_verified: false }
  ), {
    displayName: null,
    email: 'userinfo@example.test',
    emailVerified: false
  });
  assert.deepEqual(mergeOidcProfiles(
    { email: 'same@example.test', email_verified: true },
    { email: 'same@example.test' }
  ), {
    displayName: null,
    email: 'same@example.test',
    emailVerified: true
  });
  assert.deepEqual(extractOidcProfile({
    email: 'unverified@example.test',
    email_verified: false
  }), {
    displayName: null,
    email: 'unverified@example.test',
    emailVerified: false
  });
});
