import { createRemoteJWKSet, jwtVerify } from 'jose';

export const ALLOWED_SIGNING_ALGORITHMS = Object.freeze(['RS256', 'ES256']);

function requireHttpsUrl(value, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute HTTPS URL`);
  }

  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error(`${name} must be an absolute HTTPS URL without credentials or a fragment`);
  }

  return url;
}
export function readOidcConfiguration(environment = process.env) {
  const issuer = environment.OIDC_ISSUER;
  const audience = environment.OIDC_AUDIENCE;
  const jwksUrl = environment.OIDC_JWKS_URL;

  if (!issuer || !audience || !jwksUrl) {
    throw new Error('OIDC_ISSUER, OIDC_AUDIENCE and OIDC_JWKS_URL are required');
  }

  const issuerUrl = requireHttpsUrl(issuer, 'OIDC_ISSUER');
  const keySetUrl = requireHttpsUrl(jwksUrl, 'OIDC_JWKS_URL');

  if (issuerUrl.search || keySetUrl.search) {
    throw new Error('OIDC_ISSUER and OIDC_JWKS_URL must not contain query strings');
  }

  if (!audience.trim() || /\s/.test(audience)) {
    throw new Error('OIDC_AUDIENCE must be a non-empty value without whitespace');
  }

  return Object.freeze({ issuer, audience, jwksUrl: keySetUrl.href });
}

export function createRequireIdentity(configuration, options = {}) {
  const { issuer, audience, jwksUrl } = configuration;
  if (!issuer || !audience) {
    throw new Error('OIDC issuer and audience are required');
  }

  const issuerUrl = requireHttpsUrl(issuer, 'OIDC_ISSUER');
  const keySetUrl = requireHttpsUrl(jwksUrl, 'OIDC_JWKS_URL');
  if (issuerUrl.search || keySetUrl.search) {
    throw new Error('OIDC_ISSUER and OIDC_JWKS_URL must not contain query strings');
  }
  const keySet = options.keySet || createRemoteJWKSet(keySetUrl, {
    timeoutDuration: 5000,
    cooldownDuration: 30000,
    cacheMaxAge: 600000
  });

  return async function requireIdentity(req, res, next) {
    const authorization = req.headers.authorization || '';
    const match = authorization.match(/^Bearer\s+([^\s]+)$/i);

    if (!match) {
      if (typeof options.resolveSession === 'function') {
        try {
          const sessionIdentity = await options.resolveSession(req);
          if (sessionIdentity && sessionIdentity.issuer === issuer && typeof sessionIdentity.subject === 'string' && sessionIdentity.subject.length > 0) {
            req.identity = Object.freeze({
              issuer,
              subject: sessionIdentity.subject,
              displayName: typeof sessionIdentity.displayName === 'string' ? sessionIdentity.displayName : null,
              email: sessionIdentity.emailVerified === true && typeof sessionIdentity.email === 'string' ? sessionIdentity.email : null,
              emailVerified: sessionIdentity.emailVerified === true
            });
            return next();
          }
        } catch {
          return res.status(401).json({ error: 'invalid_session' });
        }
      }
      return res.status(401).json({ error: 'unauthorized' });
    }

    try {
      const { payload } = await jwtVerify(match[1], keySet, {
        issuer,
        audience,
        algorithms: ALLOWED_SIGNING_ALGORITHMS,
        requiredClaims: ['iss', 'aud', 'exp', 'sub']
      });

      if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= Date.now() / 1000) {
        return res.status(401).json({ error: 'invalid_token' });
      }

      if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
        return res.status(401).json({ error: 'invalid_identity' });
      }

      req.identity = Object.freeze({
        issuer,
        subject: payload.sub,
        displayName: typeof payload.name === 'string' ? payload.name : null,
        email: payload.email_verified === true && typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : null,
        emailVerified: payload.email_verified === true
      });
      return next();
    } catch {
      return res.status(401).json({ error: 'invalid_token' });
    }
  };
}
