import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { createEncryptedEmailQueue } from './queue.js';

const { Pool } = pg;
const databaseUrl = process.env.EMAIL_TEST_DATABASE_URL;

test('PostgreSQL email queue persists, claims concurrently, recovers leases, retries, and audits provider events', {
  skip: !databaseUrl
}, async (t) => {
  const pool = new Pool({ connectionString: databaseUrl, max: 5 });
  const clients = [];
  t.after(async () => {
    clients.forEach((client) => client.release());
    await pool.end();
  });

  const actorId = randomUUID();
  const organizationId = randomUUID();
  const otherOrganizationId = randomUUID();
  const issuer = 'https://auth.synexistech.co.zw';
  const subject = `email-test-${randomUUID()}`;
  const key = randomBytes(32).toString('base64url');
  await pool.query('INSERT INTO workspace_auth.users(id,verified_email,email_verified) VALUES($1,$2,true)', [actorId, `${subject}@example.test`]);
  await pool.query('INSERT INTO workspace_auth.external_identities(issuer,subject,user_id) VALUES($1,$2,$3)', [issuer, subject, actorId]);
  await pool.query('INSERT INTO workspace_auth.organizations(id,slug,display_name) VALUES($1,$2,$3),($4,$5,$6)', [
    organizationId, `email-${organizationId.slice(0, 8)}`, 'Email Integration',
    otherOrganizationId, `other-${otherOrganizationId.slice(0, 8)}`, 'Other Integration'
  ]);
  await pool.query(
    "INSERT INTO workspace_auth.memberships(user_id,organization_id,role,status) VALUES($1,$2,'organization_admin','active')",
    [actorId, organizationId]
  );

  async function connectAsApp() {
    const client = await pool.connect();
    clients.push(client);
    await client.query('SET ROLE synexis_app');
    return client;
  }
  async function createInvitationJob(client, email, idempotencyKey, maxAttempts = 3) {
    const tokenHash = randomBytes(32).toString('hex');
    const invitation = await client.query(
      'SELECT id FROM workspace_auth.admin_create_invitation($1,$2,$3,$4,$5,$6)',
      [issuer, subject, organizationId, email, 'member', tokenHash]
    );
    const id = invitation.rows[0].id;
    const queue = createEncryptedEmailQueue({ query: (sql, values) => client.query(sql, values) }, key);
    const job = await queue.enqueue({
      organizationId, jobType: 'invitation', resourceType: 'invitation', resourceId: id,
      idempotencyKey, to: email, subject: 'Integration invitation', text: 'Encrypted test-only message',
      actorIssuer: issuer, actorSubject: subject, maxAttempts
    });
    return { invitationId: id, jobId: job.id, queue };
  }

  const firstClient = await connectAsApp();
  const secondClient = await connectAsApp();
  const recoveryClient = await connectAsApp();

  const first = await createInvitationJob(firstClient, `${randomUUID()}@example.test`, `integration:${randomUUID()}`);
  const second = await createInvitationJob(secondClient, `${randomUUID()}@example.test`, `integration:${randomUUID()}`);
  const claims = await Promise.all([
    firstClient.query("SELECT * FROM workspace_auth.claim_email_jobs('integration-worker-one',1)"),
    secondClient.query("SELECT * FROM workspace_auth.claim_email_jobs('integration-worker-two',1)")
  ]);
  const claimedIds = claims.flatMap((result) => result.rows.map((row) => row.id));
  assert.equal(claimedIds.length, 2);
  assert.deepEqual(new Set(claimedIds), new Set([first.jobId, second.jobId]));
  const originalWorker = claims[0].rows.some((row) => row.id === first.jobId)
    ? 'integration-worker-one' : 'integration-worker-two';

  const encrypted = await pool.query('SELECT encrypted_iv,auth_tag,ciphertext FROM workspace_auth.email_outbox WHERE id=$1', [first.jobId]);
  assert.equal(encrypted.rows[0].ciphertext.includes(Buffer.from('Encrypted test-only message')), false);

  await pool.query("UPDATE workspace_auth.email_outbox SET locked_at=clock_timestamp()-interval '6 minutes' WHERE id=$1", [first.jobId]);
  const recovered = await recoveryClient.query("SELECT * FROM workspace_auth.claim_email_jobs('integration-worker-restarted',1)");
  assert.equal(recovered.rows[0]?.id, first.jobId);
  assert.equal(recovered.rows[0]?.attempt_count, 2);
  await assert.rejects(
    firstClient.query('SELECT * FROM workspace_auth.finish_email_job($1,$2,false,NULL,$3,1)', [first.jobId, originalWorker, 'stale_worker']),
    { code: '42501' }
  );
  const retry = await recoveryClient.query('SELECT * FROM workspace_auth.finish_email_job($1,$2,false,NULL,$3,1)', [
    first.jobId, 'integration-worker-restarted', 'provider_unavailable'
  ]);
  assert.equal(retry.rows[0].status, 'pending');
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  const retryClaim = await firstClient.query("SELECT * FROM workspace_auth.claim_email_jobs('integration-worker-retry',1)");
  assert.equal(retryClaim.rows[0]?.id, first.jobId);
  assert.equal(retryClaim.rows[0]?.attempt_count, 3);
  const eventTime = new Date();
  const accepted = await firstClient.query(
    'SELECT workspace_auth.reconcile_email_provider_event($1,$2,$3,$4) AS accepted',
    ['integration-delivered', 'provider-integration-message', 'email.delivered', eventTime]
  );
  assert.equal(accepted.rows[0].accepted, true);
  await firstClient.query('SELECT * FROM workspace_auth.finish_email_job($1,$2,true,$3,NULL)', [
    first.jobId, 'integration-worker-retry', 'provider-integration-message'
  ]);

  const duplicate = await secondClient.query(
    'SELECT workspace_auth.reconcile_email_provider_event($1,$2,$3,$4) AS accepted',
    ['integration-delivered', 'provider-integration-message', 'email.delivered', eventTime]
  );
  assert.equal(duplicate.rows[0].accepted, false);
  await secondClient.query(
    'SELECT workspace_auth.reconcile_email_provider_event($1,$2,$3,$4)',
    ['integration-old-sent', 'provider-integration-message', 'email.sent', new Date(eventTime.getTime() - 1000)]
  );
  const status = await firstClient.query(
    "SELECT provider_status FROM workspace_auth.admin_list_email_jobs($1,$2,$3,100) WHERE id=$4",
    [issuer, subject, organizationId, first.jobId]
  );
  assert.equal(status.rows[0]?.provider_status, 'delivered');

  const permanent = await createInvitationJob(
    recoveryClient, `${randomUUID()}@example.test`, `integration:${randomUUID()}`, 1
  );
  const permanentClaim = await recoveryClient.query("SELECT * FROM workspace_auth.claim_email_jobs('integration-permanent',1)");
  assert.equal(permanentClaim.rows[0]?.id, permanent.jobId);
  const failed = await recoveryClient.query('SELECT * FROM workspace_auth.finish_email_job($1,$2,false,NULL,$3)', [
    permanent.jobId, 'integration-permanent', 'private@example.test'
  ]);
  assert.equal(failed.rows[0].status, 'failed');
  const failureDetails = await recoveryClient.query(
    "SELECT last_error_code FROM workspace_auth.admin_list_email_jobs($1,$2,$3,100) WHERE id=$4",
    [issuer, subject, organizationId, permanent.jobId]
  );
  assert.equal(failureDetails.rows[0].last_error_code, 'email_delivery_failed');

  await assert.rejects(firstClient.query('SELECT * FROM workspace_auth.email_outbox'), { code: '42501' });
  await assert.rejects(
    firstClient.query('SELECT * FROM workspace_auth.admin_list_email_jobs($1,$2,$3,100)', [issuer, subject, otherOrganizationId]),
    { code: '42501' }
  );
  assert.equal(second.jobId === first.jobId, false);
});
