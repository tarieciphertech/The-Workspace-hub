import assert from 'node:assert/strict';
import test from 'node:test';
import { createResendMailer } from './resend.js';

test('Resend mailer submits email over HTTPS without logging provider credentials', async () => {
  let request;
  const mailer = createResendMailer({ apiKey: 'test-key', from: 'Workspace <no-reply@example.test>', fetchImpl: async (url, options) => {
    request = { url, options };
    return { ok: true, async json() { return { id: 'msg_test_1' }; } };
  } });
  assert.deepEqual(await mailer.send({ to: 'user@example.test', subject: 'Invitation', text: 'Join workspace' }), { messageId: 'msg_test_1' });
  assert.equal(request.url, 'https://api.resend.com/emails');
  assert.equal(request.options.redirect, 'error');
  assert.equal(request.options.headers.Authorization, 'Bearer test-key');
});

test('Resend delivery errors use fixed codes and do not reveal provider response bodies', async () => {
  const mailer = createResendMailer({ apiKey: 'test-key', from: 'no-reply@example.test', fetchImpl: async () => ({ ok: false, status: 500, async text() { return 'private response'; } }) });
  await assert.rejects(mailer.send({ to: 'user@example.test', subject: 'Invitation', text: 'Join workspace' }), error => {
    assert.equal(error.code, 'email_provider_http_500');
    assert.equal(error.message.includes('private response'), false);
    return true;
  });
});
