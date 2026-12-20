// Sending confirmation codes by email and SMS.
//
// Email codes go out over SMTP (for example Gmail with an app password)
// when SMTP_HOST / SMTP_USER / SMTP_PASS are set. SMS codes go out over
// the Twilio API when TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN /
// TWILIO_FROM are set. When a provider is not configured, verification
// for that channel is skipped and accounts work as before — set the keys
// in Render (Environment) to switch verification on. See README.

let transporter = null;

function emailConfigured() {
  // Brevo's HTTPS API is preferred: Render's free plan blocks outbound
  // SMTP ports, so Gmail SMTP times out there. SMTP remains a fallback
  // for hosts that allow it.
  return Boolean(
    (process.env.BREVO_API_KEY && (process.env.BREVO_SENDER || process.env.SMTP_USER)) ||
      (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS)
  );
}

async function sendViaBrevoMessage(email, subject, text, shopName) {
  const sender = process.env.BREVO_SENDER || process.env.SMTP_USER;
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': process.env.BREVO_API_KEY,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      sender: { email: sender, name: shopName },
      to: [{ email }],
      subject,
      textContent: text,
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Brevo ${res.status}: ${detail.slice(0, 200)}`);
  }
}

async function sendViaBrevo(email, code, shopName) {
  const sender = process.env.BREVO_SENDER || process.env.SMTP_USER;
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': process.env.BREVO_API_KEY,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      sender: { email: sender, name: shopName },
      to: [{ email }],
      subject: `Your ${shopName} confirmation code: ${code}`,
      textContent:
        `Your confirmation code for ${shopName} is ${code}.\n\n` +
        'It expires in 10 minutes. If you did not ask for this code, you can ignore this email.',
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Brevo ${res.status}: ${detail.slice(0, 200)}`);
  }
}

function smsConfigured() {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM
  );
}

function getTransporter() {
  if (!transporter) {
    const nodemailer = require('nodemailer');
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT || 587) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      // Never let a slow mail server hang a page load.
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });
  }
  return transporter;
}

// Returns { ok: true } or { ok: false, error }. Never throws.
async function sendEmailCode(email, code, shopName) {
  if (!emailConfigured()) return { ok: false, error: 'Email is not configured.' };
  try {
    if (process.env.BREVO_API_KEY) {
      try { await sendViaBrevo(email, code, shopName); return { ok: true }; }
      catch (e) { if (!(process.env.SMTP_HOST && process.env.SMTP_PASS)) throw e; }
    }
    await getTransporter().sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: email,
      subject: `Your ${shopName} confirmation code: ${code}`,
      text:
        `Your confirmation code for ${shopName} is ${code}.\n\n` +
        'It expires in 10 minutes. If you did not ask for this code, you can ignore this email.',
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Returns { ok: true } or { ok: false, error }. Never throws.
async function sendSmsCode(phone, code, shopName) {
  if (!smsConfigured()) return { ok: false, error: 'SMS is not configured.' };
  try {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const auth = Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
    const body = new URLSearchParams({
      To: phone,
      From: process.env.TWILIO_FROM,
      Body: `Your ${shopName} confirmation code is ${code}. It expires in 10 minutes.`,
    });
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return { ok: false, error: `Twilio ${res.status}: ${detail.slice(0, 200)}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// General notification email (support replies etc.). Never throws.
async function sendEmail(email, subject, text, shopName) {
  if (!email || !emailConfigured()) return { ok: false, error: 'Email is not configured.' };
  try {
    if (process.env.BREVO_API_KEY) {
      try { await sendViaBrevoMessage(email, subject, text, shopName); return { ok: true }; }
      catch (e) { if (!(process.env.SMTP_HOST && process.env.SMTP_PASS)) throw e; }
    }
    await getTransporter().sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to: email,
      subject,
      text,
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

module.exports = { emailConfigured, smsConfigured, sendEmailCode, sendSmsCode, sendEmail };
