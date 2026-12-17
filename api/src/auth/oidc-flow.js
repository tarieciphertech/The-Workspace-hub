import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { mergeOidcProfiles } from './oidc-profile.js';

const COOKIE_SESSION = '__Host-workspace-session';
const COOKIE_TRANSACTION = '__Host-workspace-oidc-txn';
const TRANSACTION_TTL_SECONDS = 600;
const SESSION_TTL_SECONDS = 60 * 60 * 8;
const ALLOWED_ALGORITHMS = ['RS256', 'ES256'];

const b64url = (value) => Buffer.from(value).toString('base64url');
const randomSecret = (bytes = 32) => randomBytes(bytes).toString('base64url');
const digest = (value) => createHash('sha256').update(value).digest('hex');

function secureUrl(value, name) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} must be an absolute HTTPS URL`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error(`${name} must be an absolute HTTPS URL without credentials or a fragment`);
  }
  return url;
}

export function readOidcFlowConfig(env = process.env) {
  const issuer = env.OIDC_ISSUER;
  const clientId = env.OIDC_CLIENT_ID;
  const clientSecret = env.OIDC_CLIENT_SECRET;
  const redirectUri = env.OIDC_REDIRECT_URI;
  const postLogoutUri = env.OIDC_POST_LOGOUT_REDIRECT_URI;
  const appOrigin = env.APP_ORIGIN;
  const encryptionKey = env.OIDC_SESSION_ENCRYPTION_KEY;
  if (![issuer, clientId, clientSecret, redirectUri, postLogoutUri, appOrigin, encryptionKey].every(Boolean)) {
    throw new Error('OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_REDIRECT_URI, OIDC_POST_LOGOUT_REDIRECT_URI, APP_ORIGIN and OIDC_SESSION_ENCRYPTION_KEY are required');
  }
  const issuerUrl = secureUrl(issuer, 'OIDC_ISSUER');
  const callback = secureUrl(redirectUri, 'OIDC_REDIRECT_URI');
  const logout = secureUrl(postLogoutUri, 'OIDC_POST_LOGOUT_REDIRECT_URI');
  const app = secureUrl(appOrigin, 'APP_ORIGIN');
  if (issuerUrl.search || issuerUrl.pathname !== '/' && issuerUrl.pathname !== '') throw new Error('OIDC_ISSUER must be an origin without a path or query');
  if (callback.search || logout.search || callback.hash || logout.hash || app.search || app.pathname !== '/') throw new Error('OIDC redirect URIs must be clean HTTPS URLs and APP_ORIGIN must be a root origin');
  if (callback.pathname !== '/auth/callback') throw new Error('OIDC_REDIRECT_URI must use the API callback route /auth/callback');
  if (logout.origin !== app.origin || logout.pathname !== '/') throw new Error('OIDC_POST_LOGOUT_REDIRECT_URI must be the root of APP_ORIGIN');
  if (Buffer.from(encryptionKey, 'base64url').length !== 32) throw new Error('OIDC_SESSION_ENCRYPTION_KEY must be a base64url-encoded 32-byte key');
  return Object.freeze({ issuer: issuerUrl.origin, clientId, clientSecret, redirectUri: callback.href, postLogoutUri: logout.href, appOrigin: app.origin, encryptionKey });
}

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((part) => part.trim().split(/=(.*)/s)).filter(([key, value]) => key && value !== undefined).map(([key, value]) => [key, decodeURIComponent(value)]));
}

function cookie(name, value, maxAge) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

function equal(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

async function fetchJson(fetchImpl, url, options) {
  const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`OIDC endpoint returned ${response.status}`);
  return response.json();
}

function profileClaimPresence(claims) {
  const presence = {};
  for (const name of ['name', 'given_name', 'family_name', 'email']) {
    presence[name] = typeof claims?.[name] === 'string' && claims[name].trim().length > 0;
  }
  presence.email_verified = claims?.email_verified === true;
  presence.email_verified_type = typeof claims?.email_verified;
  return presence;
}

export function createOidcFlow({ config, store, fetchImpl = fetch, now = () => Date.now(), keySet }) {
  if (!config || !store || typeof store.get !== 'function' || typeof store.put !== 'function' || typeof store.delete !== 'function') {
    throw new Error('OIDC flow requires config and an encrypted persistent store');
  }
  const discoveryUrl = `${config.issuer}/.well-known/openid-configuration`;
  let metadataPromise;

  async function metadata() {
    metadataPromise ||= fetchJson(fetchImpl, discoveryUrl).then((document) => {
      if (document.issuer !== config.issuer) throw new Error('OIDC discovery issuer does not match configured issuer');
      for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri', 'end_session_endpoint']) {
        const value = document[field];
        if (typeof value !== 'string' || new URL(value).protocol !== 'https:') throw new Error(`OIDC discovery ${field} must be HTTPS`);
      }
      if (typeof document.userinfo_endpoint === 'string') {
        const userInfoUrl = new URL(document.userinfo_endpoint);
        if (userInfoUrl.protocol !== 'https:' || userInfoUrl.origin !== config.issuer) {
          throw new Error('OIDC discovery userinfo_endpoint must use the configured HTTPS issuer origin');
        }
      }
      return document;
    });
    return metadataPromise;
  }

  async function login(req, res) {
    const provider = await metadata();
    const transactionId = randomSecret();
    const state = randomSecret();
    const nonce = randomSecret();
    const verifier = randomSecret(48);
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    await store.put('transaction', digest(transactionId), { state, nonce, verifier }, now() + TRANSACTION_TTL_SECONDS * 1000);
    const url = new URL(provider.authorization_endpoint);
    url.search = new URLSearchParams({
      client_id: config.clientId,
      response_type: 'code',
      redirect_uri: config.redirectUri,
      scope: 'openid profile email urn:zitadel:iam:org:project:id:403128186629521410:aud',
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256'
    }).toString();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Set-Cookie', cookie(COOKIE_TRANSACTION, transactionId, TRANSACTION_TTL_SECONDS));
    res.redirect(302, url.href);
  }

  async function callback(req, res) {
    const cookies = parseCookies(req.headers.cookie);
    const transactionId = cookies[COOKIE_TRANSACTION];
    const code = req.query.code;
    const state = req.query.state;
    const providerError = req.query.error;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Set-Cookie', [cookie(COOKIE_TRANSACTION, '', 0), cookie(COOKIE_SESSION, '', 0)]);
    if (!transactionId || typeof state !== 'string') return res.status(400).json({ error: 'invalid_oidc_callback' });
    const transaction = await store.get('transaction', digest(transactionId));
    await store.delete('transaction', digest(transactionId));
    if (!transaction || !equal(state, transaction.state)) return res.status(400).json({ error: 'invalid_oidc_state' });
    if (typeof providerError === 'string') {
      const reason = providerError === 'access_denied' ? 'cancelled' : 'failed';
      return res.redirect(303, `${config.appOrigin}/?auth_error=${reason}`);
    }
    if (typeof code !== 'string' || !code) return res.status(400).json({ error: 'invalid_oidc_callback' });
    if (typeof transaction.nonce !== 'string' || typeof transaction.verifier !== 'string' || transaction.verifier.length < 43) {
      return res.status(400).json({ error: 'invalid_oidc_transaction' });
    }

    let provider;
    let token;
    try {
      provider = await metadata();
      token = await fetchJson(fetchImpl, provider.token_endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${Buffer.from(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`).toString('base64')}`
        },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: config.redirectUri, code_verifier: transaction.verifier })
      });
    } catch {
      return res.status(502).json({ error: 'oidc_token_exchange_failed' });
    }
    if (typeof token.id_token !== 'string' || typeof token.access_token !== 'string' || !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
      return res.status(400).json({ error: 'invalid_oidc_token_response' });
    }
    const jwks = keySet || createRemoteJWKSet(new URL(provider.jwks_uri), { timeoutDuration: 5000, cooldownDuration: 30000, cacheMaxAge: 600000 });
    let payload;
    try {
      ({ payload } = await jwtVerify(token.id_token, jwks, {
        issuer: config.issuer,
        audience: config.clientId,
        algorithms: ALLOWED_ALGORITHMS,
        requiredClaims: ['iss', 'aud', 'exp', 'iat', 'sub', 'nonce']
      }));
    } catch {
      return res.status(401).json({ error: 'invalid_oidc_id_token' });
    }
    if (!equal(payload.nonce, transaction.nonce)) return res.status(401).json({ error: 'invalid_oidc_nonce' });
    if ((Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== config.clientId) ||
        (payload.azp !== undefined && payload.azp !== config.clientId)) {
      return res.status(401).json({ error: 'invalid_oidc_authorized_party' });
    }
    if (typeof payload.sub !== 'string' || payload.sub.length === 0 || typeof payload.exp !== 'number' ||
        typeof payload.iat !== 'number' || payload.iat > now() / 1000 + 60) {
      return res.status(401).json({ error: 'invalid_oidc_identity' });
    }

    let userInfoClaims = null;
    if (provider.userinfo_endpoint) {
      try {
        const userInfo = await fetchJson(fetchImpl, provider.userinfo_endpoint, {
          headers: { Authorization: `Bearer ${token.access_token}` },
          redirect: 'error'
        });
        if (userInfo.sub !== payload.sub) return res.status(401).json({ error: 'invalid_oidc_userinfo_subject' });
        userInfoClaims = userInfo;
      } catch {
        console.warn(JSON.stringify({ event: 'oidc_userinfo_unavailable' }));
      }
    }
    const profile = mergeOidcProfiles(payload, userInfoClaims);
    console.log(JSON.stringify({
      event: 'oidc_profile_claim_presence',
      idToken: profileClaimPresence(payload),
      userInfo: profileClaimPresence(userInfoClaims),
      resolved: { displayName: Boolean(profile.displayName), emailVerified: profile.emailVerified }
    }));

    const sessionId = randomSecret();
    const tokenExpiresAt = now() + token.expires_in * 1000;
    const expiresAt = Math.min(payload.exp * 1000, tokenExpiresAt, now() + SESSION_TTL_SECONDS * 1000);
    await store.put('session', digest(sessionId), {
      issuer: config.issuer,
      subject: payload.sub,
      expiresAt,
      idToken: token.id_token,
      displayName: profile.displayName,
      email: profile.email,
      emailVerified: profile.emailVerified
    }, expiresAt);
    res.setHeader('Set-Cookie', [
      cookie(COOKIE_TRANSACTION, '', 0),
      cookie(COOKIE_SESSION, sessionId, Math.max(0, Math.floor((expiresAt - now()) / 1000)))
    ]);
    return res.redirect(303, `${config.appOrigin}/`);
  }

  async function session(req, res) {
    const sessionId = parseCookies(req.headers.cookie)[COOKIE_SESSION];
    const value = sessionId ? await store.get('session', digest(sessionId)) : null;
    if (!value || value.expiresAt <= now()) {
      if (sessionId) await store.delete('session', digest(sessionId));
      res.setHeader('Set-Cookie', cookie(COOKIE_SESSION, '', 0));
      return res.status(200).json({ authenticated: false });
    }
    return res.status(200).json({
      authenticated: true,
      user: {
        issuer: value.issuer,
        subject: value.subject,
        displayName: value.displayName,
        email: typeof value.email === 'string' ? value.email : null,
        emailVerified: value.emailVerified === true
      },
      expiresAt: new Date(value.expiresAt).toISOString()
    });
  }

  async function resolveCookieIdentity(req) {
    if (req.get?.('Origin') !== config.appOrigin || req.get?.('X-Workspace-Request') !== '1') return null;
    const sessionId = parseCookies(req.headers.cookie)[COOKIE_SESSION];
    if (!sessionId) return null;
    const sessionValue = await store.get('session', digest(sessionId));
    if (!sessionValue || sessionValue.expiresAt <= now() || sessionValue.issuer !== config.issuer) {
      await store.delete('session', digest(sessionId));
      return null;
    }
    return {
      issuer: sessionValue.issuer,
      subject: sessionValue.subject,
      displayName: typeof sessionValue.displayName === 'string' ? sessionValue.displayName : null,
      email: typeof sessionValue.email === 'string' ? sessionValue.email : null,
      emailVerified: sessionValue.emailVerified === true
    };
  }

  async function logout(req, res) {
    const sessionId = parseCookies(req.headers.cookie)[COOKIE_SESSION];
    const value = sessionId ? await store.get('session', digest(sessionId)) : null;
    if (sessionId) await store.delete('session', digest(sessionId));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Set-Cookie', cookie(COOKIE_SESSION, '', 0));
    const provider = await metadata();
    const url = new URL(provider.end_session_endpoint);
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('post_logout_redirect_uri', config.postLogoutUri);
    if (value?.idToken) url.searchParams.set('id_token_hint', value.idToken);
    return res.status(200).json({ logoutUrl: url.href });
  }

  function requireSameOrigin(req, res, next) {
    if (req.get('Origin') !== config.appOrigin || req.get('X-Workspace-Request') !== '1') {
      return res.status(403).json({ error: 'cross_origin_request_denied' });
    }
    next();
  }

  return { login, callback, session, logout, resolveCookieIdentity, requireSameOrigin, config };
}

export const oidcRoutePaths = Object.freeze({ login: '/auth/login', callback: '/auth/callback', session: '/auth/session', logout: '/auth/logout' });
