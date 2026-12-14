import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function createEncryptedPgStore(pool, encodedKey) {
  if (!pool || typeof pool.query !== 'function') throw new Error('An initialized PostgreSQL pool is required');
  const key = Buffer.from(encodedKey || '', 'base64url');
  if (key.length !== 32) throw new Error('OIDC_SESSION_ENCRYPTION_KEY must decode to exactly 32 bytes');

  function encrypt(value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return { iv, tag: cipher.getAuthTag(), ciphertext };
  }

  function decrypt(row) {
    const decipher = createDecipheriv('aes-256-gcm', key, row.iv);
    decipher.setAuthTag(row.auth_tag);
    const plaintext = Buffer.concat([decipher.update(row.ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8'));
  }

  return Object.freeze({
    async get(kind, id) {
      const result = await pool.query(
        'SELECT iv, auth_tag, ciphertext, expires_at FROM workspace_auth.oidc_private_data WHERE kind = $1 AND id_hash = $2 AND expires_at > now()',
        [kind, id]
      );
      if (!result.rows[0]) return null;
      return decrypt(result.rows[0]);
    },
    async put(kind, id, value, expiresAt) {
      const { iv, tag, ciphertext } = encrypt(value);
      await pool.query('DELETE FROM workspace_auth.oidc_private_data WHERE expires_at <= now()');
      await pool.query(
        `INSERT INTO workspace_auth.oidc_private_data (kind, id_hash, iv, auth_tag, ciphertext, expires_at)
         VALUES ($1, $2, $3, $4, $5, to_timestamp($6::double precision / 1000.0))
         ON CONFLICT (kind, id_hash) DO UPDATE SET iv = EXCLUDED.iv, auth_tag = EXCLUDED.auth_tag,
           ciphertext = EXCLUDED.ciphertext, expires_at = EXCLUDED.expires_at`,
        [kind, id, iv, tag, ciphertext, expiresAt]
      );
    },
    async delete(kind, id) {
      await pool.query('DELETE FROM workspace_auth.oidc_private_data WHERE kind = $1 AND id_hash = $2', [kind, id]);
    }
  });
}
