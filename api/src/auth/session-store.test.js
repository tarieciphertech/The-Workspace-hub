import assert from 'node:assert/strict';
import test from 'node:test';
import { createEncryptedPgStore } from './session-store.js';

const key = Buffer.alloc(32, 9).toString('base64url');

test('encrypts session and transaction data before PostgreSQL storage and restores it', async () => {
  let stored;
  const pool = {
    async query(sql, args) {
      if (sql.startsWith('INSERT INTO')) {
        stored = { kind: args[0], id: args[1], iv: args[2], auth_tag: args[3], ciphertext: args[4] };
        return { rows: [] };
      }
      if (sql.startsWith('SELECT')) return { rows: [stored] };
      if (sql.startsWith('DELETE')) { stored = null; return { rows: [] }; }
      throw new Error('Unexpected SQL');
    }
  };
  const store = createEncryptedPgStore(pool, key);
  const sensitive = { accessToken: 'access-token-secret', idToken: 'signed-id-token', verifier: 'pkce-verifier-secret' };
  await store.put('session', 'a'.repeat(64), sensitive, Date.now() + 60_000);
  assert.ok(stored.iv.length === 12);
  assert.ok(stored.auth_tag.length === 16);
  assert.equal(stored.ciphertext.includes(Buffer.from('access-token-secret')), false);
  assert.deepEqual(await store.get('session', 'a'.repeat(64)), sensitive);
  await store.delete('session', 'a'.repeat(64));
  assert.equal(stored, null);
});

test('rejects keys that do not decode to exactly 32 bytes', () => {
  assert.throws(() => createEncryptedPgStore({ query() {} }, Buffer.alloc(16).toString('base64url')), /32 bytes/);
});
