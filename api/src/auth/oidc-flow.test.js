import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createOidcFlow, readOidcFlowConfig } from './oidc-flow.js';

const issuer = 'https://auth.synexistech.co.zw';
const clientId = 'workspace-web-test';
const apiCallback = 'https://api.test.synexistech.co.zw/auth/callback';
const appOrigin = 'https://workspace.synexistech.co.zw';
const postLogoutUri = `${appOrigin}/`;
const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'flow-test-key', alg: 'RS256', use: 'sig' };
const keySet = createLocalJWKSet({ keys: [jwk] });

function config() {
  return readOidcFlowConfig({
    OIDC_ISSUER: issuer,
    OIDC_CLIENT_ID: clientId,
    OIDC_CLIENT_SECRET: 'test-only-secret',
    OIDC_REDIRECT_URI: apiCallback,
    OIDC_POST_LOGOUT_REDIRECT_URI: postLogoutUri,
    APP_ORIGIN: appOrigin,
    OIDC_SESSION_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64url')
  });
}

function makeStore(now) {
  const rows = new Map();
  return {
    rows,
    async get(kind, id) { const row = rows.get(`${kind}:${id}`); return row && row.expiresAt > now() ? row.value : null; },
    async put(kind, id, value, expiresAt) { rows.set(`${kind}:${id}`, { value, expiresAt }); },
    async delete(kind, id) { rows.delete(`${kind}:${id}`); }
  };
}

function response() {
  return {
    code: 200, headers: {}, location: null, body: null,
    status(code) { this.code = code; return this; },
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this; },
    redirect(code, url) { this.code = code; this.location = url; return this; },
    json(value) { this.body = value; return this; }
  };
}

function readCookie(header, cookieName) {
  const value = (Array.isArray(header) ? header : [header]).find((item) => item?.startsWith(`${cookieName}=`));
  return value?.match(/^[^=]+=([^;]*)/)?.[1];
}

async function idToken({ nonce, tokenIssuer = issuer, audience = clientId, authorizedParty, expiresAt = Math.floor(Date.now() / 1000) + 600, key = privateKey, claims = { name: 'Test User' } } = {}) {
  return new SignJWT({ ...claims, nonce, ...(authorizedParty ? { azp: authorizedParty } : {}) }).setProtectedHeader({ alg: 'RS256', kid: 'flow-test-key' })
    .setIssuer(tokenIssuer).setAudience(audience).setSubject('oidc-user-42')
    .setIssuedAt().setExpirationTime(expiresAt).sign(key);
}

function fakeFetch({ tokenOptions, failVerifier = false, userInfo = { sub: 'oidc-user-42', name: 'Test User', email: 'Test.User@example.com', email_verified: true } } = {}) {
  const requests = [];
  let expectedNonce;
  return {
    requests,
    setNonce(value) { expectedNonce = value; },
    async fetch(url, options = {}) {
      requests.push({ url: String(url), options });
      if (String(url) === `${issuer}/.well-known/openid-configuration`) {
        return { ok: true, async json() { return {
          issuer,
          authorization_endpoint: `${issuer}/oauth/v2/authorize`,
          token_endpoint: `${issuer}/oauth/v2/token`,
          jwks_uri: `${issuer}/oauth/v2/keys`,
          userinfo_endpoint: `${issuer}/oidc/v1/userinfo`,
          end_session_endpoint: `${issuer}/oidc/v1/end_session`
        }; } };
      }
      if (String(url) === `${issuer}/oauth/v2/token`) {
        const form = new URLSearchParams(options.body);
        assert.equal(form.get('grant_type'), 'authorization_code');
        assert.equal(form.get('redirect_uri'), apiCallback);
        assert.ok(form.get('code_verifier')?.length >= 43);
        if (failVerifier) return { ok: false, status: 400, async json() { return { error: 'invalid_grant' }; } };
        return { ok: true, async json() { return {
          id_token: await idToken({ ...tokenOptions, nonce: tokenOptions?.nonce ?? expectedNonce }), access_token: 'opaque-test-access-token', token_type: 'Bearer', expires_in: 600
        }; } };
      }
      if (String(url) === `${issuer}/oidc/v1/userinfo`) {
        assert.equal(options.headers.Authorization, 'Bearer opaque-test-access-token');
        return { ok: true, async json() { return userInfo; } };
      }
      throw new Error(`Unexpected URL ${url}`);
    }
  };
}

async function initiate(flow) {
  const res = response();
  await flow.login({ headers: {} }, res);
  const txnCookie = decodeURIComponent(readCookie(res.headers['set-cookie'], '__Host-workspace-oidc-txn'));
  const authUrl = new URL(res.location);
  const transactionId = createHash('sha256').update(txnCookie).digest('hex');
  return { res, txnCookie, authUrl, transactionId };
}

async function callback(flow, txnCookie, state, extraQuery = {}) {
  const res = response();
  await flow.callback({
    headers: { cookie: `__Host-workspace-oidc-txn=${encodeURIComponent(txnCookie)}` },
    query: { ...extraQuery, ...(extraQuery.error ? {} : { code: 'test-auth-code' }), state }
  }, res);
  return res;
}

test('authorization code flow uses discovery, state, nonce and S256 PKCE, then restores a secure session', async () => {
  let now = Date.now();
  const store = makeStore(() => now);
  const mock = fakeFetch();
  const flow = createOidcFlow({ config: config(), store, fetchImpl: mock.fetch, now: () => now, keySet });
  const { txnCookie, authUrl, transactionId } = await initiate(flow);
  assert.equal(authUrl.searchParams.get('client_id'), clientId);
  assert.equal(authUrl.searchParams.get('response_type'), 'code');
  assert.equal(authUrl.searchParams.get('redirect_uri'), apiCallback);
  assert.equal(authUrl.searchParams.get('scope'), 'openid profile email urn:zitadel:iam:org:project:id:403128186629521410:aud');
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.match(authUrl.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  const transaction = await store.get('transaction', transactionId);
  mock.setNonce(transaction.nonce);
  assert.ok(transaction.state);
  assert.ok(transaction.nonce);
  assert.ok(transaction.verifier);
  const expectedChallenge = createHash('sha256').update(transaction.verifier).digest('base64url');
  assert.equal(expectedChallenge, authUrl.searchParams.get('code_challenge'));
  assert.notEqual(transaction.verifier, authUrl.searchParams.get('code_challenge'));

  const res = await callback(flow, txnCookie, transaction.state);
  assert.equal(res.code, 303);
  assert.equal(res.location, `${appOrigin}/`);
  const sessionCookie = decodeURIComponent(readCookie(res.headers['set-cookie'], '__Host-workspace-session'));
  assert.ok(sessionCookie);
  assert.ok(res.headers['set-cookie'].some((entry) => entry.includes('HttpOnly; Secure; SameSite=Lax')));
  assert.equal(mock.requests.some((request) => request.url === `${issuer}/.well-known/openid-configuration`), true);

  const sessionRes = response();
  await flow.session({ headers: { cookie: `__Host-workspace-session=${encodeURIComponent(sessionCookie)}` } }, sessionRes);
  assert.deepEqual(sessionRes.body.user, {
    issuer,
    subject: 'oidc-user-42',
    displayName: 'Test User',
    email: 'test.user@example.com',
    emailVerified: true
  });
  assert.equal(sessionRes.body.authenticated, true);
  const cookieIdentity = await flow.resolveCookieIdentity({
    headers: { cookie: `__Host-workspace-session=${encodeURIComponent(sessionCookie)}` },
    get(name) { return { Origin: appOrigin, 'X-Workspace-Request': '1' }[name]; }
  });
  assert.deepEqual(cookieIdentity, { issuer, subject: 'oidc-user-42', displayName: 'Test User', email: 'test.user@example.com', emailVerified: true });
  const crossOriginIdentity = await flow.resolveCookieIdentity({
    headers: { cookie: `__Host-workspace-session=${encodeURIComponent(sessionCookie)}` },
    get(name) { return { Origin: 'https://attacker.example', 'X-Workspace-Request': '1' }[name]; }
  });
  assert.equal(crossOriginIdentity, null);
  now += 1000;
});


test('rejects a userinfo subject mismatch and preserves an unverified email as unverified', async () => {
  for (const userInfo of [
    { sub: 'different-user', email: 'cipher@synexistech.co.zw', email_verified: true },
    { sub: 'oidc-user-42', email: 'cipher@synexistech.co.zw', email_verified: false }
  ]) {
    const store = makeStore(Date.now);
    const mock = fakeFetch({ userInfo });
    const flow = createOidcFlow({ config: config(), store, fetchImpl: mock.fetch, keySet });
    const { txnCookie, transactionId } = await initiate(flow);
    const transaction = await store.get('transaction', transactionId);
    mock.setNonce(transaction.nonce);
    const result = await callback(flow, txnCookie, transaction.state);
    const sessionCookie = decodeURIComponent(readCookie(result.headers['set-cookie'], '__Host-workspace-session'));
    const sessionResponse = response();
    await flow.session({ headers: { cookie: `__Host-workspace-session=${encodeURIComponent(sessionCookie)}` } }, sessionResponse);
    if (userInfo.sub !== 'oidc-user-42') {
      assert.equal(result.code, 401);
      assert.deepEqual(sessionResponse.body, { authenticated: false });
    } else {
      assert.equal(sessionResponse.body.user.email, 'cipher@synexistech.co.zw');
      assert.equal(sessionResponse.body.user.emailVerified, false);
      const sessionIdentity = await flow.resolveCookieIdentity({
        headers: { cookie: `__Host-workspace-session=${encodeURIComponent(sessionCookie)}` },
        get(name) { return { Origin: appOrigin, 'X-Workspace-Request': '1' }[name]; }
      });
      assert.equal(sessionIdentity.email, 'cipher@synexistech.co.zw');
      assert.equal(sessionIdentity.emailVerified, false);
    }
  }
});

test('maps given and family names and accepts email only when the matching source verifies it', async () => {
  const store = makeStore(Date.now);
  const mock = fakeFetch({
    tokenOptions: { claims: { given_name: 'ID Given', family_name: 'ID Family', email: 'unverified@example.com', email_verified: false } },
    userInfo: {
      sub: 'oidc-user-42',
      given_name: 'Profile Given',
      family_name: 'Profile Family',
      email: 'Verified.User@example.com',
      email_verified: true
    }
  });
  const flow = createOidcFlow({ config: config(), store, fetchImpl: mock.fetch, keySet });
  const { txnCookie, transactionId } = await initiate(flow);
  const transaction = await store.get('transaction', transactionId);
  mock.setNonce(transaction.nonce);
  const result = await callback(flow, txnCookie, transaction.state);
  const sessionCookie = decodeURIComponent(readCookie(result.headers['set-cookie'], '__Host-workspace-session'));
  const sessionResponse = response();
  await flow.session({ headers: { cookie: `__Host-workspace-session=${encodeURIComponent(sessionCookie)}` } }, sessionResponse);
  assert.deepEqual(sessionResponse.body.user, {
    issuer,
    subject: 'oidc-user-42',
    displayName: 'Profile Given Profile Family',
    email: 'verified.user@example.com',
    emailVerified: true
  });
});

test('keeps missing profile claims empty instead of inventing identity fields', async () => {
  const store = makeStore(Date.now);
  const mock = fakeFetch({ tokenOptions: { claims: {} }, userInfo: { sub: 'oidc-user-42' } });
  const flow = createOidcFlow({ config: config(), store, fetchImpl: mock.fetch, keySet });
  const { txnCookie, transactionId } = await initiate(flow);
  const transaction = await store.get('transaction', transactionId);
  mock.setNonce(transaction.nonce);
  const result = await callback(flow, txnCookie, transaction.state);
  const sessionCookie = decodeURIComponent(readCookie(result.headers['set-cookie'], '__Host-workspace-session'));
  const sessionResponse = response();
  await flow.session({ headers: { cookie: `__Host-workspace-session=${encodeURIComponent(sessionCookie)}` } }, sessionResponse);
  assert.deepEqual(sessionResponse.body.user, {
    issuer,
    subject: 'oidc-user-42',
    displayName: null,
    email: null,
    emailVerified: false
  });
});

test('rejects missing or mismatched state and consumes the transaction', async () => {
  const store = makeStore(Date.now);
  const mock = fakeFetch();
  const flow = createOidcFlow({ config: config(), store, fetchImpl: mock.fetch, keySet });
  const { txnCookie, transactionId } = await initiate(flow);
  const res = await callback(flow, txnCookie, 'wrong-state');
  assert.equal(res.code, 400);
  assert.deepEqual(res.body, { error: 'invalid_oidc_state' });
  assert.equal(await store.get('transaction', transactionId), null);
  assert.equal(mock.requests.some((request) => request.url.endsWith('/oauth/v2/token')), false);
});

test('returns a validated cancellation to the fixed frontend origin and consumes its OIDC transaction', async () => {
  const store = makeStore(Date.now);
  const mock = fakeFetch();
  const flow = createOidcFlow({ config: config(), store, fetchImpl: mock.fetch, keySet });
  const { txnCookie, transactionId } = await initiate(flow);
  const transaction = await store.get('transaction', transactionId);
  const res = await callback(flow, txnCookie, transaction.state, { error: 'access_denied' });
  assert.equal(res.code, 303);
  assert.equal(res.location, `${appOrigin}/?auth_error=cancelled`);
  assert.equal(await store.get('transaction', transactionId), null);
  assert.equal(mock.requests.some((request) => request.url === `${issuer}/oauth/v2/token`), false);
});

test('rejects an ID token with an invalid nonce', async () => {
  const store = makeStore(Date.now);
  const mock = fakeFetch({ tokenOptions: { nonce: 'wrong-nonce' } });
  const flow = createOidcFlow({ config: config(), store, fetchImpl: mock.fetch, keySet });
  const { txnCookie, transactionId } = await initiate(flow);
  const transaction = await store.get('transaction', transactionId);
  mock.setNonce(transaction.nonce);
  const res = await callback(flow, txnCookie, transaction.state);
  assert.equal(res.code, 401);
  assert.deepEqual(res.body, { error: 'invalid_oidc_nonce' });
});

test('rejects ID tokens with invalid issuer, audience, signature, or expiry', async (t) => {
  const invalidSignature = await generateKeyPair('RS256');
  const cases = [
    ['issuer', { tokenIssuer: 'https://attacker.example' }],
    ['audience', { audience: 'another-client' }],
    ['authorized party', { audience: [clientId, 'another-client'], authorizedParty: 'another-client' }],
    ['signature', { key: invalidSignature.privateKey }],
    ['expiry', { expiresAt: Math.floor(Date.now() / 1000) - 60 }]
  ];
  for (const [name, tokenOptions] of cases) {
    await t.test(name, async () => {
      const store = makeStore(Date.now);
      const mock = fakeFetch({ tokenOptions });
      const flow = createOidcFlow({ config: config(), store, fetchImpl: mock.fetch, keySet });
      const { txnCookie, transactionId } = await initiate(flow);
      const transaction = await store.get('transaction', transactionId);
      mock.setNonce(transaction.nonce);
      const res = await callback(flow, txnCookie, transaction.state);
      assert.equal(res.code, 401);
      assert.deepEqual(res.body, { error: name === 'authorized party' ? 'invalid_oidc_authorized_party' : 'invalid_oidc_id_token' });
    });
  }
});

test('rejects a missing PKCE verifier and fails closed when token exchange rejects it', async () => {
  const store = makeStore(Date.now);
  const mock = fakeFetch({ failVerifier: true });
  const flow = createOidcFlow({ config: config(), store, fetchImpl: mock.fetch, keySet });
  const { txnCookie, transactionId } = await initiate(flow);
  const transaction = await store.get('transaction', transactionId);
  mock.setNonce(transaction.nonce);
  await store.put('transaction', transactionId, { ...transaction, verifier: null }, Date.now() + 60_000);
  const missingVerifier = await callback(flow, txnCookie, transaction.state);
  assert.equal(missingVerifier.code, 400);
  assert.deepEqual(missingVerifier.body, { error: 'invalid_oidc_transaction' });

  const second = await initiate(flow);
  const secondTransaction = await store.get('transaction', second.transactionId);
  const failedMock = fakeFetch({ failVerifier: true });
  failedMock.setNonce(secondTransaction.nonce);
  const failedExchangeFlow = createOidcFlow({ config: config(), store, fetchImpl: failedMock.fetch, keySet });
  const failedExchange = await callback(failedExchangeFlow, second.txnCookie, secondTransaction.state);
  assert.equal(failedExchange.code, 502);
  assert.deepEqual(failedExchange.body, { error: 'oidc_token_exchange_failed' });
});

test('logout revokes the local session and returns the registered ZITADEL post-logout URI', async () => {
  const store = makeStore(Date.now);
  const mock = fakeFetch();
  const flow = createOidcFlow({ config: config(), store, fetchImpl: mock.fetch, keySet });
  const { txnCookie, transactionId } = await initiate(flow);
  const transaction = await store.get('transaction', transactionId);
  mock.setNonce(transaction.nonce);
  const loginResponse = await callback(flow, txnCookie, transaction.state);
  const sessionCookie = decodeURIComponent(readCookie(loginResponse.headers['set-cookie'], '__Host-workspace-session'));
  const logoutRes = response();
  await flow.logout({ headers: { cookie: `__Host-workspace-session=${encodeURIComponent(sessionCookie)}` } }, logoutRes);
  const logoutUrl = new URL(logoutRes.body.logoutUrl);
  assert.equal(logoutUrl.origin, issuer);
  assert.equal(logoutUrl.pathname, '/oidc/v1/end_session');
  assert.equal(logoutUrl.searchParams.get('client_id'), clientId);
  assert.equal(logoutUrl.searchParams.get('post_logout_redirect_uri'), postLogoutUri);
  assert.ok(logoutUrl.searchParams.get('id_token_hint'));
  const sessionRes = response();
  await flow.session({ headers: { cookie: `__Host-workspace-session=${encodeURIComponent(sessionCookie)}` } }, sessionRes);
  assert.deepEqual(sessionRes.body, { authenticated: false });
  let nextCalled = false;
  flow.requireSameOrigin({ get: (key) => ({ Origin: appOrigin, 'X-Workspace-Request': '1' }[key]) }, response(), () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  const rejected = response();
  flow.requireSameOrigin({ get: (key) => ({ Origin: 'https://attacker.example', 'X-Workspace-Request': '1' }[key]) }, rejected, () => { throw new Error('CSRF guard did not run'); });
  assert.equal(rejected.code, 403);
  assert.deepEqual(rejected.body, { error: 'cross_origin_request_denied' });
});

test('session expiration is enforced on restoration', async () => {
  let now = Date.now();
  const store = makeStore(() => now);
  const flow = createOidcFlow({ config: config(), store, fetchImpl: fakeFetch().fetch, now: () => now, keySet });
  const { txnCookie, transactionId } = await initiate(flow);
  const transaction = await store.get('transaction', transactionId);
  const mock = fakeFetch();
  mock.setNonce(transaction.nonce);
  const configuredFlow = createOidcFlow({ config: config(), store, fetchImpl: mock.fetch, now: () => now, keySet });
  const loginResponse = await callback(configuredFlow, txnCookie, transaction.state);
  const sessionCookie = decodeURIComponent(readCookie(loginResponse.headers['set-cookie'], '__Host-workspace-session'));
  now += 9 * 60 * 60 * 1000;
  const res = response();
  await flow.session({ headers: { cookie: `__Host-workspace-session=${encodeURIComponent(sessionCookie)}` } }, res);
  assert.deepEqual(res.body, { authenticated: false });
  assert.match(res.headers['set-cookie'], /Max-Age=0/);
});

test('configuration requires a fixed secure callback route and exact app return origin', () => {
  assert.equal(config().redirectUri, apiCallback);
  assert.equal(config().postLogoutUri, postLogoutUri);
  assert.throws(() => readOidcFlowConfig({
    OIDC_ISSUER: issuer, OIDC_CLIENT_ID: clientId, OIDC_CLIENT_SECRET: 'secret',
    OIDC_REDIRECT_URI: 'https://api.example/other', OIDC_POST_LOGOUT_REDIRECT_URI: postLogoutUri,
    APP_ORIGIN: appOrigin, OIDC_SESSION_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64url')
  }), /callback route/);
});
