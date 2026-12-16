// Paystack payments for the Barre 74 E-Shop ERP.
// Uses Paystack's hosted checkout (redirect) so no card or mobile-money
// PIN data ever touches this server. Customers pay with Ghana mobile money
// (MTN MoMo, Vodafone Cash, AirtelTigo Money), Ghana bank debit cards, or
// Pay with Bank Transfer (transfer from their own bank account to a unique
// account number Paystack generates for that transaction).
//
// Docs: https://paystack.com/docs/v2/payments/online/checkout/redirect
//   Initialize: POST https://api.paystack.co/transaction/initialize
//     body: { email, amount (pesewas for GHS), reference, currency: 'GHS',
//             channels: ['card', 'mobile_money', 'bank_transfer'], callback_url }
//     -> data.authorization_url, data.access_code, data.reference
//   Verify: GET https://api.paystack.co/transaction/verify/:reference
//     -> data.status === 'success' and data.amount matches the order.
//   Webhook: POST to your URL, event 'charge.success', signed with
//     HMAC-SHA512 in the x-paystack-signature header.
//
// Config (environment variables only, never hardcoded):
//   PAYSTACK_SECRET_KEY    required to take payments (sk_test_... / sk_live_...)
//   PAYSTACK_PUBLIC_KEY    not needed for redirect checkout (kept for docs)
//   PAYSTACK_WEBHOOK_SECRET optional; falls back to PAYSTACK_SECRET_KEY
//   PAYSTACK_API_BASE      optional override for local testing (default api.paystack.co)
const crypto = require('crypto');

const API_BASE = (process.env.PAYSTACK_API_BASE || 'https://api.paystack.co').replace(/\/$/, '');

function secretKey() {
  return process.env.PAYSTACK_SECRET_KEY || '';
}

function webhookSecret() {
  return process.env.PAYSTACK_WEBHOOK_SECRET || secretKey();
}

function isConfigured() {
  return Boolean(secretKey());
}

async function paystackFetch(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    signal: AbortSignal.timeout(15000),
    ...options,
    headers: {
      Authorization: `Bearer ${secretKey()}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  let body = null;
  try {
    body = await res.json();
  } catch (e) {
    body = null;
  }
  return { ok: res.ok, status: res.status, body };
}

// Start a hosted checkout. amountPesewas is the order total in pesewas
// (for GHS, 1 cedi = 100 pesewas, so the stored total_cents IS pesewas).
// Returns { ok: true, authorization_url, access_code, reference }
// or { ok: false, error }.
async function initializeTransaction({ email, amountPesewas, reference, callbackUrl }) {
  if (!isConfigured()) {
    return { ok: false, error: 'Paystack is not configured. Set PAYSTACK_SECRET_KEY.' };
  }
  try {
    const { ok, status, body } = await paystackFetch('/transaction/initialize', {
      method: 'POST', signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        email,
        amount: amountPesewas,
        reference,
        currency: 'GHS',
        channels: ['card', 'mobile_money', 'bank_transfer'],
        callback_url: callbackUrl,
      }),
    });
    if (!ok || !body || !body.status || !body.data || !body.data.authorization_url) {
      const msg = (body && body.message) || `Paystack returned HTTP ${status}.`;
      return { ok: false, error: msg };
    }
    return {
      ok: true,
      authorization_url: body.data.authorization_url,
      access_code: body.data.access_code,
      reference: body.data.reference,
    };
  } catch (e) {
    return { ok: false, error: `Could not reach Paystack: ${e.message}` };
  }
}

// Verify a transaction by reference, server-side.
// Returns { ok: true, status, amount, currency, reference, channel, gateway_response }
// or { ok: false, error }.
async function verifyTransaction(reference) {
  if (!isConfigured()) {
    return { ok: false, error: 'Paystack is not configured. Set PAYSTACK_SECRET_KEY.' };
  }
  try {
    const { ok, status, body } = await paystackFetch(
      `/transaction/verify/${encodeURIComponent(reference)}`
    );
    if (!ok || !body || !body.status || !body.data) {
      const msg = (body && body.message) || `Paystack returned HTTP ${status}.`;
      return { ok: false, error: msg };
    }
    return {
      ok: true,
      status: body.data.status,
      amount: body.data.amount,
      currency: body.data.currency,
      reference: body.data.reference,
      channel: body.data.channel,
      gateway_response: body.data.gateway_response,
    };
  } catch (e) {
    return { ok: false, error: `Could not reach Paystack: ${e.message}` };
  }
}

// A verification counts as paid only when Paystack says success, the
// currency is GHS, and the amount charged matches the order total.
function isVerifiedPaid(verification, order) {
  return Boolean(
    verification && verification.ok &&
    verification.status === 'success' &&
    verification.currency === 'GHS' &&
    verification.amount === order.total_cents
  );
}

// Verify the x-paystack-signature header against the raw request body.
// Paystack signs webhooks with HMAC-SHA512 using the webhook signing secret
// (PAYSTACK_WEBHOOK_SECRET), or the secret key when no separate secret is set.
function verifyWebhookSignature(rawBody, signatureHeader) {
  const secret = webhookSecret();
  if (!secret || !signatureHeader) return false;
  const expected = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signatureHeader), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Refund a transaction in full (amount in pesewas) via Paystack.
// POST /refund { transaction: reference, amount } -> data.status
// ('pending' / 'processing' / 'processed' / 'failed').
async function refundTransaction(reference, amountPesewas) {
  if (!isConfigured()) {
    return { ok: false, error: 'Paystack is not configured. Set PAYSTACK_SECRET_KEY.' };
  }
  try {
    const { ok, status, body } = await paystackFetch('/refund', {
      method: 'POST', signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ transaction: reference, amount: amountPesewas }),
    });
    if (!ok || !body || !body.status || !body.data) {
      const msg = (body && body.message) || `Paystack returned HTTP ${status}.`;
      return { ok: false, error: msg };
    }
    return { ok: true, status: body.data.status, amount: body.data.amount };
  } catch (e) {
    return { ok: false, error: `Could not reach Paystack: ${e.message}` };
  }
}

module.exports = {
  refundTransaction,
  isConfigured,
  initializeTransaction,
  verifyTransaction,
  isVerifiedPaid,
  verifyWebhookSignature,
};
