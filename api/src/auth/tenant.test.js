import assert from 'node:assert/strict';
import test from 'node:test';
import { MembershipDeniedError, resolveWorkspaceIdentity, withTenantTransaction } from './tenant.js';

const identity = { issuer: 'https://auth.synexistech.co.zw', subject: 'oidc-subject-1' };
const membership = {
  user_id: '11111111-1111-4111-8111-111111111111',
  organization_id: '22222222-2222-4222-8222-222222222222',
  organization_slug: 'synexis',
  organization_name: 'Synexis',
  membership_role: 'partner'
};

test('resolves memberships by the verified issuer and subject only', async () => {
  let queryArgs;
  const pool = {
    async query(sql, args) {
      assert.match(sql, /workspace_auth\.resolve_identity/);
      queryArgs = args;
      return { rows: [membership] };
    }
  };

  const result = await resolveWorkspaceIdentity(pool, identity);
  assert.deepEqual(queryArgs, [identity.issuer, identity.subject]);
  assert.deepEqual(result, [{
    userId: membership.user_id,
    organizationId: membership.organization_id,
    organizationSlug: 'synexis',
    organizationName: 'Synexis',
    role: 'partner'
  }]);
});

test('starts a transaction, rechecks membership, then sets transaction-local context', async () => {
  const statements = [];
  let released = false;
  const client = {
    async query(sql, args = []) {
      statements.push({ sql, args });
      if (sql.startsWith('SELECT * FROM workspace_auth.authorize_membership')) {
        return { rows: [membership] };
      }
      if (sql.includes('has_current_permission')) return { rows: [{ allowed: true }] };
      if (sql.startsWith('SELECT id, slug, display_name')) {
        return { rows: [{ id: membership.organization_id, slug: 'synexis', display_name: 'Synexis' }] };
      }
      return { rows: [] };
    },
    release() { released = true; }
  };
  const pool = { async connect() { return client; } };

  const result = await withTenantTransaction(pool, identity, membership.organization_id, async (tx) => {
    assert.equal(tx, client);
    return (await tx.query('SELECT id, slug, display_name FROM workspace_auth.organizations WHERE id = $1', [membership.organization_id])).rows[0];
  });

  assert.deepEqual(result, { id: membership.organization_id, slug: 'synexis', display_name: 'Synexis' });
  assert.deepEqual(statements[0], { sql: 'BEGIN', args: [] });
  assert.deepEqual(statements[1].args, [identity.issuer, identity.subject, membership.organization_id]);
  assert.match(statements[2].sql, /set_config\('app\.user_id', \$1, true\)/);
  assert.deepEqual(statements[2].args, [membership.user_id, membership.organization_id, identity.issuer, identity.subject]);
  assert.match(statements[3].sql, /has_current_permission/);
  assert.deepEqual(statements[3].args, ['organization.read']);
  assert.equal(statements.at(-1).sql, 'COMMIT');
  assert.equal(released, true);
});

test('rejects an unapproved organization selector and never runs tenant work', async () => {
  const statements = [];
  let released = false;
  const client = {
    async query(sql, args = []) {
      statements.push({ sql, args });
      if (sql.startsWith('SELECT * FROM workspace_auth.authorize_membership')) return { rows: [] };
      return { rows: [] };
    },
    release() { released = true; }
  };
  const pool = { async connect() { return client; } };
  let operationCalled = false;

  await assert.rejects(
    withTenantTransaction(pool, identity, '33333333-3333-4333-8333-333333333333', async () => {
      operationCalled = true;
    }),
    MembershipDeniedError
  );

  assert.equal(operationCalled, false);
  assert.equal(statements.some(({ sql }) => sql.includes('set_config')), false);
  assert.equal(statements.at(-1).sql, 'ROLLBACK');
  assert.equal(released, true);
});

test('rolls back and releases the connection when a tenant query fails', async () => {
  const statements = [];
  let released = false;
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.startsWith('SELECT * FROM workspace_auth.authorize_membership')) return { rows: [membership] };
      if (sql.includes('has_current_permission')) return { rows: [{ allowed: true }] };
      if (sql === 'SELECT broken') throw new Error('database failure');
      return { rows: [] };
    },
    release() { released = true; }
  };

  await assert.rejects(
    withTenantTransaction({ async connect() { return client; } }, identity, membership.organization_id, async (tx) => tx.query('SELECT broken')),
    /database failure/
  );
  assert.equal(statements.at(-1), 'ROLLBACK');
  assert.equal(released, true);
});

test('denies a member when its role lacks the requested module permission', async () => {
  const statements = [];
  let operationCalled = false;
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.startsWith('SELECT * FROM workspace_auth.authorize_membership')) return { rows: [membership] };
      if (sql.includes('has_current_permission')) return { rows: [{ allowed: false }] };
      return { rows: [] };
    },
    release() {}
  };
  await assert.rejects(
    withTenantTransaction({ async connect() { return client; } }, identity, membership.organization_id, async () => { operationCalled = true; }, 'finance.manage'),
    MembershipDeniedError
  );
  assert.equal(operationCalled, false);
  assert.equal(statements.at(-1), 'ROLLBACK');
});
