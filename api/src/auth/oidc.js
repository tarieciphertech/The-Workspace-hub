import { createRemoteJWKSet, jwtVerify } from 'jose';

const required = ['OIDC_ISSUER', 'OIDC_AUDIENCE', 'OIDC_JWKS_URL'];
const missing = required.filter((key) => !process.env[key]);
if (missing.length) {
  throw new Error(`OIDC configuration is incomplete: ${missing.join(', ')}`);
}

const issuer = process.env.OIDC_ISSUER;
const audience = process.env.OIDC_AUDIENCE;
const jwksUrl = new URL(process.env.OIDC_JWKS_URL);
const jwks = createRemoteJWKSet(jwksUrl, {
  timeoutDuration: 5000,
  cooldownDuration: 30000,
  cacheMaxAge: 600000
});

/**
 * Verify an access token against the configured OIDC issuer and JWKS.
 * This middleware authenticates identity only; tenant authorization must
 * happen separately after loading active memberships from PostgreSQL.
 */
export async function requireIdentity(req, res, next) {
  const authorization = req.headers.authorization || '';
  const match = authorization.match(/^Bearer\s+(.+)$/i);

  if (!match) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  try {
    const { payload } = await jwtVerify(match[1], jwks, {
      issuer,
      audience,
      algorithms: ['RS256', 'ES256']
    });

    if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
      return res.status(401).json({ error: 'invalid_identity' });
    }

    req.identity = Object.freeze({
      subject: payload.sub,
      issuer,
      email: typeof payload.email === 'string' ? payload.email : null,
      name: typeof payload.name === 'string' ? payload.name : null
    });

    return next();
  } catch {
    return res.status(401).json({ error: 'invalid_token' });
  }
}
