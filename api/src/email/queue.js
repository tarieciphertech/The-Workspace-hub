import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

function keyBytes(value) {
  if (typeof value !== 'string') throw new Error('EMAIL_QUEUE_ENCRYPTION_KEY must be configured');
  const key = Buffer.from(value, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== value) throw new Error('EMAIL_QUEUE_ENCRYPTION_KEY must be 32 bytes in base64url');
  return key;
}

export function encryptEmailPayload(keyValue, payload, associatedData = null) {
  const key = keyBytes(keyValue); const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  if (associatedData !== null) cipher.setAAD(Buffer.from(associatedData));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return { iv, authTag: cipher.getAuthTag(), ciphertext };
}

export function decryptEmailPayload(keyValue, envelope, associatedData = null) {
  const decipher = createDecipheriv('aes-256-gcm', keyBytes(keyValue), envelope.iv);
  if (associatedData !== null) decipher.setAAD(Buffer.from(associatedData));
  decipher.setAuthTag(envelope.authTag);
  return JSON.parse(Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]).toString('utf8'));
}

function emailJobAad(job) {
  return JSON.stringify([job.organizationId, job.jobType, job.resourceType, job.resourceId, job.idempotencyKey]);
}

export function createEncryptedEmailQueue(pool, keyValue) {
  const encryptionKey = keyBytes(keyValue);
  const recipientHashKey = createHmac('sha256', encryptionKey).update('workspace-email-recipient-key-v1\0').digest();
  return Object.freeze({
    async enqueue({ organizationId, jobType, resourceType, resourceId, idempotencyKey, to, subject, text, actorIssuer, actorSubject, maxAttempts = 5 }, client = pool) {
      if (typeof to !== 'string' || to.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to.trim()) ||
          typeof subject !== 'string' || subject.length < 1 || subject.length > 180 ||
          typeof text !== 'string' || text.length < 1 || text.length > 10000) {
        throw new TypeError('invalid email job payload');
      }
      const email = to.trim().toLowerCase();
      const job = { organizationId, jobType, resourceType, resourceId, idempotencyKey };
      const encrypted = encryptEmailPayload(keyValue, { to: email, subject, text }, emailJobAad(job));
      const recipientHash = createHmac('sha256', recipientHashKey).update(email).digest('hex');
      const result = await client.query('SELECT * FROM workspace_auth.enqueue_email_job($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)', [
        organizationId, jobType, resourceType, resourceId, idempotencyKey, recipientHash,
        encrypted.iv, encrypted.authTag, encrypted.ciphertext, actorIssuer ?? null, actorSubject ?? null, maxAttempts
      ]);
      return result.rows[0];
    },
    async claim(workerId, limit = 10) {
      const result = await pool.query('SELECT * FROM workspace_auth.claim_email_jobs($1,$2)', [workerId, limit]);
      return result.rows;
    },
    async finish(job, workerId, result) {
      return pool.query('SELECT * FROM workspace_auth.finish_email_job($1,$2,$3,$4,$5)', [job.id, workerId,
        result.success, result.messageId ?? null, result.errorCode ?? null]);
    },
    decrypt(job) {
      return decryptEmailPayload(keyValue, {
        iv: job.encrypted_iv, authTag: job.auth_tag, ciphertext: job.ciphertext
      }, emailJobAad({
        organizationId: job.organization_id,
        jobType: job.job_type,
        resourceType: job.resource_type,
        resourceId: job.resource_id,
        idempotencyKey: job.idempotency_key
      }));
    }
  });
}

export function createEmailWorker({ queue, emailer, workerId = `workspace-${randomUUID()}`, limit = 10 }) {
  if (!queue || !emailer) return null;
  let running = false;
  return Object.freeze({
    async processBatch() {
      if (running) return 0;
      running = true;
      try {
        const jobs = await queue.claim(workerId, limit);
        for (const job of jobs) {
          let result;
          try {
            const payload = queue.decrypt(job);
            const sent = await emailer.send({ ...payload, idempotencyKey: job.idempotency_key });
            if (typeof sent?.messageId !== 'string' || sent.messageId.length < 1 || sent.messageId.length > 256) {
              throw Object.assign(new Error('email_provider_invalid_response'), { code: 'email_provider_invalid_response' });
            }
            result = { success: true, messageId: sent.messageId };
          } catch (error) {
            result = { success: false, errorCode: typeof error?.code === 'string' ? error.code.slice(0, 80) : 'email_delivery_failed' };
          }
          await queue.finish(job, workerId, result);
        }
        return jobs.length;
      } finally { running = false; }
    }
  });
}

export function verifyResendWebhook(rawBody, headers, secret, { now = Date.now() } = {}) {
  if (!Buffer.isBuffer(rawBody) || rawBody.length > 65536 || !headers || typeof headers !== 'object' ||
      typeof secret !== 'string' || !secret.startsWith('whsec_')) return null;
  const id = headers['svix-id']; const timestamp = headers['svix-timestamp']; const signatures = headers['svix-signature'];
  const seconds = Number(timestamp);
  if (typeof id !== 'string' || id.length > 256 || !Number.isInteger(seconds) || Math.abs(now / 1000 - seconds) > 300 || typeof signatures !== 'string') return null;
  const encodedKey = secret.slice(6);
  const key = Buffer.from(encodedKey, 'base64');
  if (!key.length || key.toString('base64') !== encodedKey) return null;
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(rawBody).digest();
  const matches = signatures.split(' ').some((entry) => {
    const [version, encoded] = entry.split(',');
    if (version !== 'v1' || !encoded) return false;
    try { const actual = Buffer.from(encoded, 'base64'); return actual.length === expected.length && timingSafeEqual(actual, expected); } catch { return false; }
  });
  if (!matches) return null;
  try {
    const event = JSON.parse(rawBody.toString('utf8'));
    if (!['email.sent', 'email.delivered', 'email.delivery_delayed', 'email.bounced', 'email.complained', 'email.failed'].includes(event.type) ||
        typeof event.data?.email_id !== 'string' || event.data.email_id.length < 1 || event.data.email_id.length > 256 ||
        typeof event.created_at !== 'string' || event.created_at.length > 64 || !Number.isFinite(Date.parse(event.created_at))) return null;
    return { id, type: event.type, emailId: event.data.email_id, occurredAt: event.created_at };
  } catch { return null; }
}
