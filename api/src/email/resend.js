export class EmailDeliveryError extends Error {
  constructor(code = 'email_delivery_failed') {
    super(code);
    this.name = 'EmailDeliveryError';
    this.code = code;
  }
}

export function createResendMailer({ apiKey, from, fetchImpl = fetch }) {
  if (!apiKey || !from) return null;
  return Object.freeze({
    async send({ to, subject, text }) {
      if (typeof to !== 'string' || to.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to) ||
          typeof subject !== 'string' || subject.length < 1 || subject.length > 180 ||
          typeof text !== 'string' || text.length < 1 || text.length > 10000) {
        throw new EmailDeliveryError('invalid_email_message');
      }
      let response;
      try {
        response = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST', redirect: 'error',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from, to: [to], subject, text })
        });
      } catch {
        throw new EmailDeliveryError('email_provider_unavailable');
      }
      if (!response.ok) throw new EmailDeliveryError(`email_provider_http_${response.status}`);
      const result = await response.json().catch(() => null);
      if (!result || typeof result.id !== 'string') throw new EmailDeliveryError('email_provider_invalid_response');
      return { messageId: result.id };
    }
  });
}
