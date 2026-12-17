import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from 'jose';
import { createRequireIdentity, readOidcConfiguration } from './oidc.js';

const issuer = 'https://auth.synexistech.co.zw';
const audience = '403128186629521410';
const jwksUrl = `${issuer}/oauth/v2/keys`;
const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'test-rsa', alg: 'RS256', use: 'sig' };
const { publicKey: ecPublicKey, privateKey: ecPrivateKey } = await generateKeyPair('ES256');
const ecJwk = { ...(await exportJWK(ecPublicKey)), kid: 'test-ec', alg: 'ES256', use: 'sig' };
const verifier = createRequireIdentity({ issuer, audience, jwksUrl }, {
  keySet: createLocalJWKSet({ keys: [jwk, ecJwk] })
});

async function makeToken(options = {}) {
  const {
    key = privateKey,
    alg = 'RS256',
    kid = 'test-rsa',
    tokenIssuer = issuer,
    tokenAudience = audience,
    subject = 'user-123',
    expiresAt = Math.floor(Date.now() / 1000) + 300,
    includeSubject = true,
    includeExpiry = true,
    claims = {}
  } = options;

  let token = new SignJWT(claims).setProtectedHeader({ alg, kid, typ: 'JWT' });
  if (includeSubject) token = token.setSubject(subject);
  if (tokenIssuer) token = token.setIssuer(tokenIssuer);
  if (tokenAudience) token = token.setAudience(tokenAudience);
  if (includeExpiry) token = token.setExpirationTime(expiresAt);
  return token.sign(key);
}

async function invoke(token) {
  const req = { headers: token ? { authorization: `Bearer ${token}` } : {} };
  const response = {
    code: 200,
    body: null,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; }
  };
  let nextCalled = false;
  await verifier(req, response, () => { nextCalled = true; });
  return { req, response, nextCalled };
}

test('accepts a valid RS256 token and does not treat unverified email claims as verified', async () => {
  const result = await invoke(await makeToken());
  assert.equal(result.response.code, 200);
  assert.equal(result.nextCalled, true);
  assert.deepEqual(result.req.identity, { issuer, subject: 'user-123', displayName: null, email: null, emailVerified: false });
});

test('exposes an email for invitation checks only when the signed token marks it verified', async () => {
  const result = await invoke(await makeToken({ claims: { email: 'Owner@Example.test', email_verified: true } }));
  assert.deepEqual(result.req.identity, { issuer, subject: 'user-123', displayName: null, email: 'owner@example.test', emailVerified: true });
});

test('preserves an unverified email claim without marking it verified', async () => {
  const result = await invoke(await makeToken({ claims: { email: 'Owner@Example.test', email_verified: false } }));
  assert.deepEqual(result.req.identity, { issuer, subject: 'user-123', displayName: null, email: 'owner@example.test', emailVerified: false });
});

test('maps standard name parts and verified email from a signed token', async () => {
  const result = await invoke(await makeToken({
    claims: {
      given_name: 'Ada',
      family_name: 'Lovelace',
      email: 'Ada@Example.test',
      email_verified: true
    }
  }));
  assert.deepEqual(result.req.identity, {
    issuer,
    subject: 'user-123',
    displayName: 'Ada Lovelace',
    email: 'ada@example.test',
    emailVerified: true
  });
});

test('accepts the configured project audience when it is one entry in the JWT aud array', async () => {
  const result = await invoke(await makeToken({ tokenAudience: ['another-client', audience] }));
  assert.equal(result.response.code, 200);
  assert.equal(result.nextCalled, true);
  assert.deepEqual(result.req.identity, { issuer, subject: 'user-123', displayName: null, email: null, emailVerified: false });
});

test('accepts an ES256 token from the configured signing algorithm allowlist', async () => {
  const result = await invoke(await makeToken({ key: ecPrivateKey, alg: 'ES256', kid: 'test-ec' }));
  assert.equal(result.response.code, 200);
  assert.equal(result.nextCalled, true);
});

test('rejects a missing bearer token', async () => {
  const result = await invoke();
  assert.equal(result.response.code, 401);
  assert.equal(result.response.body.error, 'unauthorized');
});

test('rejects expired tokens and tokens without an exp claim', async () => {
  const expired = await invoke(await makeToken({ expiresAt: Math.floor(Date.now() / 1000) - 60 }));
  const missingExpiry = await invoke(await makeToken({ includeExpiry: false }));
  assert.equal(expired.response.code, 401);
  assert.equal(missingExpiry.response.code, 401);
});

test('rejects wrong issuer, wrong audience, and missing subject', async () => {
  const wrongIssuer = await invoke(await makeToken({ tokenIssuer: 'https://attacker.example' }));
  const wrongAudience = await invoke(await makeToken({ tokenAudience: 'another-api' }));
  const missingSubject = await invoke(await makeToken({ includeSubject: false }));
  assert.equal(wrongIssuer.response.code, 401);
  assert.equal(wrongAudience.response.code, 401);
  assert.equal(missingSubject.response.code, 401);
});

test('rejects an invalid signature and an unapproved signing algorithm', async () => {
  const otherKeys = await generateKeyPair('RS256');
  const invalidSignature = await invoke(await makeToken({ key: otherKeys.privateKey }));
  const hmacKey = new TextEncoder().encode('a test-only secret that is long enough');
  const invalidAlgorithm = await invoke(await makeToken({ key: hmacKey, alg: 'HS256' }));
  assert.equal(invalidSignature.response.code, 401);
  assert.equal(invalidAlgorithm.response.code, 401);
});

test('accepts an opaque BFF session only through the server session resolver and ignores browser identity headers', async () => {
  const bffVerifier = createRequireIdentity({ issuer, audience, jwksUrl }, {
    keySet: createLocalJWKSet({ keys: [jwk] }),
    async resolveSession(req) {
      assert.equal(req.headers['x-user-id'], 'attacker-controlled-user');
      assert.equal(req.headers['x-organization-id'], 'attacker-controlled-tenant');
      return { issuer, subject: 'session-resolved-subject', email: 'admin@example.test', emailVerified: true };
    }
  });
  const req = { headers: { cookie: '__Host-workspace-session=opaque', 'x-user-id': 'attacker-controlled-user', 'x-organization-id': 'attacker-controlled-tenant' } };
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  let nextCalled = false;
  await bffVerifier(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.deepEqual(req.identity, { issuer, subject: 'session-resolved-subject', displayName: null, email: 'admin@example.test', emailVerified: true });
});

test('rejects an unavailable or invalid server-side session', async () => {
  const bffVerifier = createRequireIdentity({ issuer, audience, jwksUrl }, { async resolveSession() { return null; } });
  const result = await invokeWithVerifier(bffVerifier, { headers: { cookie: '__Host-workspace-session=forged' } });
  assert.equal(result.response.code, 401);
});

async function invokeWithVerifier(verifier, req) {
  const response = {
    code: 200,
    body: null,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; }
  };
  let nextCalled = false;
  await verifier(req, response, () => { nextCalled = true; });
  return { req, response, nextCalled };
}

test('requires HTTPS issuer and JWKS URLs', () => {
  assert.throws(() => readOidcConfiguration({
    OIDC_ISSUER: 'http://auth.example',
    OIDC_AUDIENCE: audience,
    OIDC_JWKS_URL: jwksUrl
  }), /HTTPS/);
  assert.throws(() => readOidcConfiguration({
    OIDC_ISSUER: issuer,
    OIDC_AUDIENCE: audience,
    OIDC_JWKS_URL: 'http://auth.example/keys'
  }), /HTTPS/);
  assert.throws(() => createRequireIdentity({ issuer: 'http://auth.example', audience, jwksUrl }, {
    keySet: createLocalJWKSet({ keys: [jwk] })
  }), /HTTPS/);
});

test('preserves the configured issuer exactly for issuer-claim validation', () => {
  const configuredIssuer = `${issuer}/`;
  const configuration = readOidcConfiguration({
    OIDC_ISSUER: configuredIssuer,
    OIDC_AUDIENCE: audience,
    OIDC_JWKS_URL: jwksUrl
  });
  assert.equal(configuration.issuer, configuredIssuer);
});
