import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import test from 'node:test';
import { createEmailWorker, createEncryptedEmailQueue, decryptEmailPayload, encryptEmailPayload, verifyResendWebhook } from './queue.js';

const key = randomBytes(32).toString('base64url');

test('email queue envelopes encrypt content and authenticate tampering', () => {
  const envelope = encryptEmailPayload(key, { to: 'private@example.test', text: 'secret invitation' }, 'tenant/job');
  assert.deepEqual(decryptEmailPayload(key, envelope, 'tenant/job'), { to: 'private@example.test', text: 'secret invitation' });
  assert.throws(() => decryptEmailPayload(key, envelope, 'another-tenant/job'));
  const changed = { ...envelope, ciphertext: Buffer.from(envelope.ciphertext) };
  changed.ciphertext[0] ^= 1;
  assert.throws(() => decryptEmailPayload(key, changed, 'tenant/job'));
  assert.throws(() => encryptEmailPayload('weak', {}), /32 bytes/);
});

test('email queue persists ciphertext and binds it to tenant and job identity', async () => {
  let call;
  const queue = createEncryptedEmailQueue({
    async query(sql, values) { call = { sql, values }; return { rows: [{ id: 'job-id', status: 'pending' }] }; }
  }, key);
  const result = await queue.enqueue({
    organizationId: 'org-1', jobType: 'notification', resourceType: 'notifications', resourceId: 'notice-1',
    idempotencyKey: 'notification:notice-1', to: 'Private@example.test', subject: 'Reminder', text: 'Sensitive content',
    actorIssuer: 'https://issuer.example', actorSubject: 'subject-1'
  });
  assert.deepEqual(result, { id: 'job-id', status: 'pending' });
  assert.match(call.sql, /enqueue_email_job/);
  assert.equal(Buffer.concat([call.values[6], call.values[7], call.values[8]]).includes(Buffer.from('Sensitive content')), false);
  const job = {
    organization_id: 'org-1', job_type: 'notification', resource_type: 'notifications', resource_id: 'notice-1',
    idempotency_key: 'notification:notice-1', encrypted_iv: call.values[6], auth_tag: call.values[7], ciphertext: call.values[8]
  };
  assert.deepEqual(queue.decrypt(job), { to: 'private@example.test', subject: 'Reminder', text: 'Sensitive content' });
  assert.throws(() => queue.decrypt({ ...job, organization_id: 'other-org' }));
});

test('email worker sends with provider idempotency key and persists success without exposing payload', async () => {
  let sent; let finalized;
  const payload = { to: 'private@example.test', subject: 'Invitation', text: 'secret' };
  const queue = {
    async claim() { return [{ id: 'job', idempotency_key: 'invitation:job' }]; },
    decrypt() { return payload; },
    async finish(job, worker, result) { finalized = { job, worker, result }; }
  };
  const worker = createEmailWorker({ queue, emailer: { async send(message) { sent = message; return { messageId: 'provider-id' }; } }, workerId: 'test' });
  assert.equal(await worker.processBatch(), 1);
  assert.equal(sent.idempotencyKey, 'invitation:job');
  assert.equal(sent.to, payload.to);
  assert.deepEqual(finalized.result, { success: true, messageId: 'provider-id' });
});

test('email worker records permanent send errors and does not treat persistence failures as send failures', async () => {
  let saved; let sendCount = 0;
  const queue = {
    async claim() { return [{ id: 'job', idempotency_key: 'job-key' }]; },
    decrypt() { return { to: 'private@example.test', subject: 'Subject', text: 'Body' }; },
    async finish(_job, _worker, result) { saved = result; }
  };
  const worker = createEmailWorker({
    queue, emailer: { async send() { sendCount += 1; const error = new Error('permanent'); error.code = 'email_provider_http_550'; throw error; } }
  });
  assert.equal(await worker.processBatch(), 1);
  assert.deepEqual(saved, { success: false, errorCode: 'email_provider_http_550' });

  const persistenceFailure = createEmailWorker({
    queue: { ...queue, async finish() { throw new Error('database unavailable'); } },
    emailer: { async send() { sendCount += 1; return { messageId: 'provider-id' }; } }
  });
  await assert.rejects(persistenceFailure.processBatch(), /database unavailable/);
  assert.equal(sendCount, 2);
});

test('Resend webhook verifies Svix signature and rejects stale, altered, or malformed events', () => {
  const signingKey = randomBytes(32); const secret = `whsec_${signingKey.toString('base64')}`;
  const id = 'evt_test_1'; const timestamp = String(1_800_000_000);
  const body = Buffer.from(JSON.stringify({ type: 'email.delivered', created_at: '2026-12-15T00:00:00Z', data: { email_id: 'mail_1' } }));
  const signature = createHmac('sha256', signingKey).update(`${id}.${timestamp}.`).update(body).digest('base64');
  const headers = { 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': `v1,${signature}` };
  assert.deepEqual(verifyResendWebhook(body, headers, secret, { now: 1_800_000_000_000 }), {
    id, type: 'email.delivered', emailId: 'mail_1', occurredAt: '2026-12-15T00:00:00Z'
  });
  assert.equal(verifyResendWebhook(body, { ...headers, 'svix-signature': 'v1,AAAA' }, secret, { now: 1_800_000_000_000 }), null);
  assert.equal(verifyResendWebhook(body, headers, secret, { now: 1_800_000_400_000 }), null);
  assert.equal(verifyResendWebhook(Buffer.from('{'), headers, secret, { now: 1_800_000_000_000 }), null);
  const unsupportedBody = Buffer.from(JSON.stringify({ type: 'email.opened', created_at: '2026-12-15T00:00:00Z', data: { email_id: 'mail_1' } }));
  const unsupportedSignature = createHmac('sha256', signingKey).update(`${id}.${timestamp}.`).update(unsupportedBody).digest('base64');
  assert.equal(verifyResendWebhook(unsupportedBody, { ...headers, 'svix-signature': `v1,${unsupportedSignature}` }, secret, { now: 1_800_000_000_000 }), null);
});
