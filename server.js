// Barre 74 E-Shop ERP — standalone web app.
// Stack: Node.js + Express + Postgres (DATABASE_URL). Sessions via cookies.
// First account created becomes admin; admins can promote users to agent/admin.
require('dotenv').config();
const express = require('express');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse } = require('@simplewebauthn/server');
const { pool, initDb, getSettings, setSettings, money } = require('./db');
const { assistantReply, draftReply } = require('./lib/ai');
const paystack = require('./lib/paystack');
const cloudinary = require('./lib/cloudinary');
const notify = require('./lib/notify');
const COUNTRIES = require('./lib/countries');

const app = express();
app.disable('x-powered-by');

// Product categories shown when "All products" is tapped on the shop.
const CATEGORIES = [
  'Electronics',
  'Kitchen & Cookware',
  'Home Appliances',
  'Furniture',
  'Jewelries',
  'Fashion',
];
function validCategory(value) {
  return CATEGORIES.includes(value) ? value : '';
}
// Subcategory tree from Kyle's handwritten list (2026-12-13).
const CATEGORY_TREE = {
  'Electronics': {
    '': ['TVs', 'Phones', 'Laptops', 'Tablets', 'Headphones & Earbuds', 'Speakers',
         'Smart Watches', 'Chargers & Cables', 'Cameras', 'Gaming'],
  },
  'Kitchen & Cookware': {
    '': ['Pots & Pans', 'Frying Pans', 'Pressure Cookers', 'Rice Cookers', 'Air Fryers',
         'Kettles', 'Plates & Bowls', 'Cutlery', 'Cooking Utensils', 'Food Storage'],
  },
  'Fashion': {
    'Men': ['Shoes and Sneakers', 'Belts', 'Tops', 'Pants', 'Inners'],
    'Women': ['Bags', 'Slippers', 'Full Shoes', 'Bonnets', 'Underwear', 'PJs'],
  },
  'Jewelries': {
    'Women': ['Watches', 'Ear Rings', 'Necklace', 'Anklets', 'Promise Rings', 'Wedding Rings'],
    'Men': ['Watches', 'Necklace', 'Wedding Rings'],
  },
  'Home Appliances': {
    '': ['Deep Freezers', 'Refrigerators', 'Microwave', 'Home Theatre', 'Air Conditioners',
         'Ceiling and Standing Fans', 'Washing Machines and Dryers', 'Vacuums', 'Blenders & Mixers'],
  },
};
// All valid subcategory paths for a category, e.g. "Men > Belts" or "Microwave".
function subcategoryPaths(category) {
  const groups = CATEGORY_TREE[category] || {};
  const paths = [];
  for (const [group, items] of Object.entries(groups)) {
    for (const item of items) paths.push(group ? `${group} > ${item}` : item);
  }
  return paths;
}
function validSubcategory(category, value) {
  return subcategoryPaths(category).includes(value) ? value : '';
}
const PORT = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('trust proxy', 1); // Render terminates TLS in front of the app
app.use(express.urlencoded({ extended: true, limit: '100kb' }));
// Express 4 does not forward rejected promises from async handlers to the
// error middleware, and Node crashes on unhandled rejections — wrap every
// route handler so a bad ID or DB hiccup returns 500 instead of killing
// the shop.
for (const method of ['get', 'post']) {
  const original = app[method].bind(app);
  app[method] = (path, ...handlers) => original(path, ...handlers.map((h) =>
    h.length >= 4 ? h : (req, res, next) => Promise.resolve(h(req, res, next)).catch(next)));
}
// Numeric route IDs only; anything else is a clean 404, not a pg error.
for (const param of ['id', 'imageId']) {
  app.param(param, (req, res, next, value) => {
    if (!/^\d+$/.test(String(value)) || Number(value) > 2147483647) return res.status(404).send('Not found.');
    req.params[param] = parseInt(value, 10);
    next();
  });
}
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self' https://checkout.paystack.com");
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.set('Referrer-Policy', 'same-origin');
  res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.set('Cross-Origin-Opener-Policy', 'same-origin');
  if (process.env.NODE_ENV === 'production') {
    res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});
// Simple in-memory rate limit for auth endpoints (per IP).
const authAttempts = new Map();
function authRateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip || 'unknown';
  const hits = (authAttempts.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
  if (hits.length >= 30) return res.status(429).send('Too many attempts. Please wait a few minutes and try again.');
  hits.push(now);
  authAttempts.set(key, hits);
  if (authAttempts.size > 5000) {
    for (const [k, v] of authAttempts) {
      if (!v.some((t) => now - t < 15 * 60 * 1000)) authAttempts.delete(k);
    }
  }
  next();
}

// Looser limiter for logged-in write actions (wishlist, reviews, support).
const writeAttempts = new Map();
function writeRateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip || 'unknown';
  const hits = (writeAttempts.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
  if (hits.length >= 120) return res.status(429).send('Too many requests. Please wait a few minutes and try again.');
  hits.push(now);
  writeAttempts.set(key, hits);
  if (writeAttempts.size > 5000) {
    for (const [k, v] of writeAttempts) {
      if (!v.some((t) => now - t < 15 * 60 * 1000)) writeAttempts.delete(k);
    }
  }
  next();
}

// References are barre74-<orderId>-<timestamp>, fresh per attempt, and
// orders.paystack_reference holds only the latest. An earlier attempt
// that actually succeeds (e.g. bank transfer landing late) must still
// match its order, so fall back to the encoded order ID. Callers still
// verify amount/currency/status before marking paid.
async function orderByReference(reference) {
  const { rows } = await pool.query(
    'SELECT * FROM orders WHERE paystack_reference = $1', [reference]
  );
  if (rows[0]) return rows[0];
  const m = /^barre74-(\d+)-\d+$/.exec(String(reference || ''));
  if (!m || Number(m[1]) > 2147483647) return null;
  const { rows: byId } = await pool.query('SELECT * FROM orders WHERE id = $1', [Number(m[1])]);
  return byId[0] || null;
}

// Paystack webhook: registered BEFORE express.json() so the raw body is
// available for HMAC signature verification. It answers 200 for events it
// processed (or ignored) and 401 when the signature does not check out.
app.post('/payment/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!paystack.isConfigured()) return res.status(503).send('Payments are not configured.');
  const signature = req.get('x-paystack-signature');
  if (!paystack.verifyWebhookSignature(req.body, signature)) {
    return res.status(401).send('Bad signature.');
  }
  let event;
  try {
    event = JSON.parse(req.body.toString('utf8'));
  } catch (e) {
    return res.status(400).send('Bad JSON.');
  }
  if (event.event === 'charge.success' && event.data && event.data.reference) {
    const order = await orderByReference(event.data.reference);
    // Only mark paid on a verified success with the exact order amount.
    if (order && order.status !== 'cancelled' && ['unpaid', 'failed'].includes(order.payment_status) &&
        event.data.status === 'success' &&
        event.data.currency === 'GHS' &&
        event.data.amount === order.total_cents) {
      const upd = await pool.query(
        "UPDATE orders SET payment_status = 'paid', paid_at = now(), paystack_reference = $2 WHERE id = $1 AND payment_status IN ('unpaid', 'failed') AND status <> 'cancelled' AND total_cents = $3",
        [order.id, event.data.reference, event.data.amount]
      );
      if (!upd.rowCount) console.error(`ORPHAN PAYMENT: verified success ref ${event.data.reference} for order ${order.id} could not be applied (cancelled/total changed) — manual refund needed.`);
    }
  }
  if ((event.event === 'refund.processed' || event.event === 'refund.failed') && event.data) {
    const ref = event.data.transaction && event.data.transaction.reference;
    if (ref) {
      const next = event.event === 'refund.processed' ? 'refunded' : 'paid';
      await pool.query(
        "UPDATE orders SET payment_status = $1 WHERE paystack_reference = $2 AND payment_status = 'refund_pending'",
        [next, ref]);
    }
  }
  res.status(200).send('OK');
});

app.use(express.json({ limit: '100kb' }));
// NOTE: express.static + the private /uploads attachment guard are
// registered after the session middleware below — the guard needs
// req.session to know who is asking, and must run before static files
// are served or private attachments would be public.

// Product photo uploads: files picked on the admin's phone or laptop are
// stored in Cloudinary when CLOUDINARY_* is set (durable: photos survive
// redeploys and restarts), and fall back to public/uploads served as
// /uploads/<file> when it is not. On Render's free tier the local disk is
// ephemeral, so uploaded files are lost on redeploy or restart — set up
// Cloudinary (free tier, see README) before relying on photos.
// Uploads stream straight to disk (never held in RAM), so several large
// phone photos at once cannot exhaust the free instance's memory.
// Only images (JPG, PNG, WebP, GIF) up to 10MB each are accepted. The
// inventory form also shrinks photos in the browser before upload
// (public/photo-compress.js), so a 4MB phone photo arrives at ~300-500KB.
const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase();
      cb(null, `tmp-${Date.now()}-${require('crypto').randomBytes(8).toString('hex')}${ext}`);
    },
  }),
  fileFilter: (req, file, cb) => {
    const okTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
    const okExts = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (okTypes.includes(file.mimetype) && okExts.includes(ext)) return cb(null, true);
    cb(new Error('Only JPG, PNG, WebP or GIF images are accepted.'));
  },
  limits: { fileSize: 10 * 1024 * 1024 },
});
// Runs the multi-file upload (one cover photo + up to 8 extra photos)
// and turns a bad file into a plain message instead of a crash, so the
// admin can pick another photo. Temp files from a failed upload are
// removed so they never pile up on disk.
function handleUpload(req, res, next) {
  upload.fields([
    { name: 'image_file', maxCount: 1 },
    { name: 'image_files', maxCount: 8 },
  ])(req, res, (err) => {
    if (err) {
      for (const list of Object.values(req.files || {})) {
        for (const f of list || []) fs.unlink(f.path, () => {});
      }
      return res.status(400).send(
        `Photo upload failed: ${err.message} <a href="/admin/inventory">Back to inventory</a>`
      );
    }
    next();
  });
}
// Store an uploaded photo and return its URL. With Cloudinary configured
// the file goes to the cloud; otherwise the streamed temp file is renamed
// into place under public/uploads. The temp file is always removed
// afterwards (uploaded to the cloud, renamed, or on failure).
// Returns { ok: true, url } or { ok: false, error }.
async function storePhoto(file) {
  if (!file) return { ok: true, url: '' };
  if (cloudinary.isConfigured()) {
    const uploaded = await cloudinary.uploadFile(file.path, file.originalname);
    fs.unlink(file.path, () => {});
    return uploaded;
  }
  const ext = path.extname(file.originalname || '').toLowerCase();
  const filename = `${Date.now()}-${require('crypto').randomBytes(8).toString('hex')}${ext}`;
  try {
    await fs.promises.rename(file.path, path.join(UPLOAD_DIR, filename));
    return { ok: true, url: `/uploads/${filename}` };
  } catch (e) {
    fs.unlink(file.path, () => {});
    return { ok: false, error: `Could not save the photo: ${e.message}` };
  }
}
// Store several uploaded photos and return their URLs.
// Returns { ok: true, urls } or { ok: false, error } (fails fast: if any
// photo cannot be stored, none are kept).
async function storePhotoFiles(files) {
  const urls = [];
  for (const file of files || []) {
    const stored = await storePhoto(file);
    if (!stored.ok) return { ok: false, error: stored.error };
    urls.push(stored.url);
  }
  return { ok: true, urls };
}
// Support-ticket attachments: images, PDFs and common documents, up to
// 5 files of 10MB each per message. Customers, agents and admins all use
// the same upload; files go to Cloudinary (durable) with local fallback.
const ATTACHMENT_TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain', '.zip': 'application/zip',
};
const attachmentUpload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase();
      cb(null, `tmp-${Date.now()}-${require('crypto').randomBytes(8).toString('hex')}${ext}`);
    },
  }),
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ATTACHMENT_TYPES[ext]) return cb(null, true);
    cb(new Error('Attachments must be JPG, PNG, WebP, GIF, PDF, Word, Excel, TXT or ZIP files.'));
  },
  limits: { fileSize: 10 * 1024 * 1024, files: 5 },
});
function handleAttachmentUpload(req, res, next) {
  attachmentUpload.array('attachments', 5)(req, res, (err) => {
    if (err) {
      for (const f of req.files || []) fs.unlink(f.path, () => {});
      return res.status(400).send(
        `Attachment upload failed. Attachments must be JPG, PNG, WebP, GIF, PDF, Word, Excel, TXT or ZIP files up to 10MB. <a href="/support">Back to support</a>`
      );
    }
    next();
  });
}
function attachmentContentOk(filePath, ext) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    const n = fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    const head = buf.subarray(0, n);
    const starts = (bytes) => bytes.every((b, i) => head[i] === b);
    switch (ext) {
      case '.jpg': case '.jpeg': return starts([0xff, 0xd8, 0xff]);
      case '.png': return starts([0x89, 0x50, 0x4e, 0x47]);
      case '.gif': return head.toString('ascii', 0, 4) === 'GIF8';
      case '.webp': return head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP';
      case '.pdf': return head.toString('ascii', 0, 4) === '%PDF';
      case '.zip': case '.docx': case '.xlsx': return starts([0x50, 0x4b, 0x03, 0x04]);
      case '.doc': case '.xls': return starts([0xd0, 0xcf, 0x11, 0xe0]);
      case '.txt': return !head.includes(0);
      default: return false;
    }
  } catch (e) { return false; }
}
async function storeAttachments(messageId, files) {
  // Validate every file before storing any, so a bad file can't leave
  // partial attachments behind.
  for (const file of files || []) {
    const ext0 = path.extname(file.originalname || '').toLowerCase();
    if (!attachmentContentOk(file.path, ext0)) {
      for (const f of files || []) fs.unlink(f.path, () => {});
      return { ok: false, error: 'That attachment file does not match its file type. Please send the original file.' };
    }
  }
  for (const file of files || []) {
    const sniffExt = path.extname(file.originalname || '').toLowerCase();
    if (!attachmentContentOk(file.path, sniffExt)) {
      fs.unlink(file.path, () => {});
      return { ok: false, error: 'That attachment file does not match its file type. Please send the original file.' };
    }
    const ext = path.extname(file.originalname || '').toLowerCase();
    const isImage = (ATTACHMENT_TYPES[ext] || '').startsWith('image/');
    let url = '';
    if (cloudinary.isConfigured()) {
      const uploaded = await cloudinary.uploadAttachment(file.path, isImage);
      fs.unlink(file.path, () => {});
      if (!uploaded.ok) return uploaded;
      url = uploaded.url;
    } else {
      const filename = `${Date.now()}-${require('crypto').randomBytes(8).toString('hex')}${ext}`;
      try {
        await fs.promises.rename(file.path, path.join(UPLOAD_DIR, filename));
        url = `/uploads/${filename}`;
      } catch (e) {
        fs.unlink(file.path, () => {});
        return { ok: false, error: `Could not save the attachment: ${e.message}` };
      }
    }
    await pool.query(
      'INSERT INTO ticket_attachments (message_id, url, file_name, mime_type) VALUES ($1, $2, $3, $4)',
      [messageId, url, String(file.originalname || 'attachment').replace(/[<>"'\\\u0000-\u001f\u007f]/g, '').slice(0, 200) || 'attachment', ATTACHMENT_TYPES[ext] || file.mimetype || '']
    );
  }
  return { ok: true };
}

// Extra gallery photos for a product, in display order.
async function productImages(productId) {
  const { rows } = await pool.query(
    'SELECT id, image_url FROM product_images WHERE product_id = $1 ORDER BY position ASC, id ASC',
    [productId]
  );
  return rows;
}
async function removePhoto(imageUrl) {
  if (!imageUrl) return;
  try {
    const { rows } = await pool.query(
      `SELECT (SELECT COUNT(*) FROM products WHERE image_url = $1) +
              (SELECT COUNT(*) FROM product_images WHERE image_url = $1) +
              (SELECT COUNT(*) FROM users WHERE avatar_url = $1) AS n`, [imageUrl]);
    if (Number(rows[0].n) > 1) return; // shared with another product/user
  } catch (e) { /* fall through to delete */ }
  if (cloudinary.isCloudinaryUrl(imageUrl)) {
    cloudinary.deleteByUrl(imageUrl).catch(() => {});
    return;
  }
  if (!imageUrl.startsWith('/uploads/')) return;
  const file = path.join(UPLOAD_DIR, path.basename(imageUrl));
  fs.unlink(file, () => {});
}

if (!process.env.SESSION_SECRET && process.env.NODE_ENV === 'production') {
  console.warn('WARNING: SESSION_SECRET is not set; using an insecure default. Set it in Render.');
}
app.use(session({
  // Sessions live in Postgres (not server memory), so logins survive
  // restarts/sleeps on Render's free tier.
  store: new pgSession({ pool, tableName: 'session', createTableIfNotExists: true }),
  secret: process.env.SESSION_SECRET || 'barre74-dev-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
  },
}));

// Support attachments under /uploads are private: only the ticket owner
// or staff may fetch them. Product photos/avatars in the same folder
// stay public. Fail closed: a DB error must never serve the file.
app.get('/uploads/:file', async (req, res, next) => {
  try {
    const url = '/uploads/' + req.params.file;
    const { rows } = await pool.query(
      `SELECT t.user_id FROM ticket_attachments a
       JOIN ticket_messages m ON m.id = a.message_id
       JOIN tickets t ON t.id = m.ticket_id
       WHERE a.url = $1 LIMIT 1`, [url]);
    if (!rows.length) return next();
    const uid = req.session && req.session.userId;
    if (!uid) return res.status(403).send('Login required.');
    if (rows[0].user_id === uid) return next();
    const { rows: me } = await pool.query('SELECT role FROM users WHERE id = $1', [uid]);
    if (me.length && (me[0].role === 'admin' || me[0].role === 'agent')) return next();
    return res.status(403).send('Not your attachment.');
  } catch (e) { return res.status(500).send('Could not check that file. Try again.'); }
});
app.use(express.static(path.join(__dirname, 'public')));

// CSRF protection: every POST must carry the session token (the footer
// script adds it to forms and fetch calls). Paystack's webhook is exempt —
// it is authenticated by its HMAC signature instead.
app.use((req, res, next) => {
  if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  res.locals.csrfToken = req.session.csrfToken;
  if (req.method === 'POST' && req.path !== '/payment/webhook') {
    const sent = (req.body && req.body._csrf) || req.query._csrf || req.get('x-csrf-token') || '';
    const ok = sent.length === req.session.csrfToken.length &&
      crypto.timingSafeEqual(Buffer.from(sent), Buffer.from(req.session.csrfToken));
    if (!ok) return res.status(403).send('Security check failed. Please go back, refresh the page, and try again.');
  }
  next();
});

// ---- helpers -------------------------------------------------------------
app.use(async (req, res, next) => {
  res.locals.settings = await getSettings().catch(() => ({
    shop_name: 'Barre 74 E-Shop', tagline: '', currency: 'GHS',
    accent_color: '#6d28d9', announcement: '', default_mode: 'auto',
  }));
  res.locals.categories = CATEGORIES;
  res.locals.countries = COUNTRIES;
  res.locals.categoryTree = CATEGORY_TREE;
  res.locals.user = null;
  if (req.session.userId) {
    const { rows } = await pool.query(
      'SELECT id, name, first_name, email, phone, role, avatar_url, status, must_change_password FROM users WHERE id = $1',
      [req.session.userId]
    ).catch(() => ({ rows: [] }));
    res.locals.user = rows[0] || null;
    // A paused (or deleted) account loses its session immediately.
    if (!res.locals.user || res.locals.user.status === 'paused') {
      res.locals.user = null;
      delete req.session.userId;
    }
  }
  // One-time greeting set right after login; the header picks
  // morning/afternoon/evening from the visitor's own device clock.
  res.locals.greet = req.session.greet || null;
  delete req.session.greet;
  res.locals.money = (cents) => money(cents, res.locals.settings.currency || 'GHS');
  res.locals.stars = (n) => '★★★★★'.slice(0, Math.max(0, Math.min(5, Math.round(Number(n) || 0)))) + '☆☆☆☆☆'.slice(0, 5 - Math.max(0, Math.min(5, Math.round(Number(n) || 0))));
  res.locals.currentPath = req.path;
  res.locals.siteUrl = (process.env.SITE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  res.locals.newsletterJoined = req.query.newsletter === 'joined';
  res.locals.photoStorage = cloudinary.isConfigured() ? 'cloud' : 'local';
  // Cart item count for the header badge (no database hit: the cart lives
  // in the session).
  res.locals.cartCount = (req.session.cart || []).reduce((n, i) => n + (i.qty || 0), 0);
  res.locals.unreadNotifications = 0;
  if (res.locals.user) {
    const { rows } = await pool.query(
      'SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1 AND is_read = FALSE',
      [res.locals.user.id]
    ).catch(() => ({ rows: [{ n: 0 }] }));
    res.locals.unreadNotifications = rows[0] ? rows[0].n : 0;
  }
  next();
});

// Temporary-password accounts must set their own password first.
app.use((req, res, next) => {
  if (res.locals.user && res.locals.user.must_change_password &&
      !['/account', '/account/password', '/logout'].includes(req.path) &&
      !req.path.includes('.')) {
    return res.redirect('/account?saved=temp-password');
  }
  next();
});

// Analytics: count shop page views (not admin, API, or assets).
app.use((req, res, next) => {
  const skipView = ['/admin', '/dashboard', '/services-health', '/api', '/login', '/register', '/cart', '/checkout', '/account', '/support', '/orders', '/forgot-password', '/verify', '/notifications'];
  if (req.method === 'GET' && !skipView.some((p) => req.path.startsWith(p)) && !req.path.includes('.')) {
    pool.query('INSERT INTO page_views (path) VALUES ($1)', [req.path.slice(0, 200)]).catch(() => {});
    if (Math.random() < 0.01) pool.query("DELETE FROM page_views WHERE created_at < now() - INTERVAL '90 days'").catch(() => {});
  }
  next();
});
const requireLogin = (req, res, next) =>
  res.locals.user ? next() : res.redirect('/login');
const requireStaff = (req, res, next) => {
  if (!res.locals.user) return res.redirect('/login');
  return (res.locals.user.role === 'admin' || res.locals.user.role === 'agent')
    ? next() : res.status(403).send('Staff only.');
};
const requireAdmin = (req, res, next) => {
  if (!res.locals.user) return res.redirect('/login');
  return res.locals.user.role === 'admin'
    ? next() : res.status(403).send('Admin only.');
};

function cartItems(req) {
  return req.session.cart || [];
}
async function cartDetail(req) {
  const items = cartItems(req);
  if (!items.length) return { lines: [], total: 0 };
  const ids = items.map((i) => i.productId);
  const { rows } = await pool.query(
    'SELECT id, name, price_cents, stock, image_url, options FROM products WHERE id = ANY($1)', [ids]
  );
  const lines = items.map((i) => {
    const p = rows.find((r) => r.id === i.productId);
    return p ? { ...p, qty: i.qty, option: i.option || '', rawImage: i.image || '', selectedImage: i.image || p.image_url,
      lineKey: i.productId + '|' + (i.option || '') + '|' + (i.image || ''),
      lineTotal: p.price_cents * i.qty } : null;
  }).filter(Boolean);
  // Prune deleted products from the session cart so the badge stays true.
  if (lines.length !== items.length && req.session) {
    const alive = new Set(rows.map((r) => r.id));
    req.session.cart = items.filter((i) => alive.has(i.productId));
  }
  return { lines, total: lines.reduce((s, l) => s + l.lineTotal, 0) };
}

const RATING_COLS = `, (SELECT COALESCE(AVG(rating),0) FROM reviews WHERE product_id = products.id) AS avg_rating,
  (SELECT COUNT(*)::int FROM reviews WHERE product_id = products.id) AS review_count`;
const RATING_COLS_P = `, (SELECT COALESCE(AVG(rating),0) FROM reviews WHERE product_id = p.id) AS avg_rating,
  (SELECT COUNT(*)::int FROM reviews WHERE product_id = p.id) AS review_count`;
async function wishlistIds(req) {
  if (!req.session || !req.session.userId) return [];
  const { rows } = await pool.query('SELECT product_id FROM wishlists WHERE user_id = $1', [req.session.userId]);
  return rows.map((r) => r.product_id);
}
function safeReturnTo(value, fallback) {
  const v = String(value || '');
  return (v.startsWith('/') && !v.startsWith('//') && !v.includes('\\') && !/[\u0000-\u0020]/.test(v)) ? v : fallback;
}
// Validate a coupon against a cart total. Returns {coupon, discount} or {error}.
// `db` is pool or a transaction client; checkout passes its client + lock.
async function validateCoupon(db, code, totalCents, lock) {
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) return { error: 'Enter a coupon code.' };
  const { rows } = await db.query(
    `SELECT * FROM coupons WHERE code = $1${lock ? ' FOR UPDATE' : ''}`, [clean]);
  const c = rows[0];
  if (!c || !c.active) return { error: 'That coupon code is not valid.' };
  if (c.expires_at && new Date(c.expires_at) < new Date()) return { error: 'That coupon has expired.' };
  if (c.max_uses != null && c.used_count >= c.max_uses) return { error: 'That coupon has reached its usage limit.' };
  if (totalCents < c.min_cents) return { error: `That coupon needs a minimum order of ${money(c.min_cents, 'GHS')}.` };
  let discount = c.kind === 'percent' ? Math.floor(totalCents * Math.min(c.value, 100) / 100) : c.value;
  discount = Math.max(0, Math.min(discount, totalCents));
  return { coupon: c, discount };
}

// ---- auth ----------------------------------------------------------------
// Accounts register with an email OR a phone number (or both) and a
// password. Passwords are hashed with bcrypt (salted and deliberately
// slow, which is what makes password hashing safe). When email (SMTP) or
// SMS (Twilio) is configured, the new account must confirm a 6-digit
// code sent to that email/phone before it can be used, and customers can
// also log in with a code instead of a password. Until those keys are
// set, accounts are created verified, exactly as before.
function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  return email || null;
}

function normalizePhone(value) {
  let phone = String(value || '').replace(/[\s()-]/g, '');
  if (!phone) return null;
  if (/^0\d{9}$/.test(phone)) phone = `+233${phone.slice(1)}`; // Ghana local format
  return phone;
}

// Phone fields submit a country dial code plus a numbers-only national
// number; combine them into one international number (+233241234567).
function combinePhone(countryCode, national) {
  const code = String(countryCode || '').trim();
  const digits = String(national || '').replace(/\D/g, '').replace(/^0+/, '');
  if (!/^\+\d{1,4}$/.test(code) || !digits) return normalizePhone(national);
  return code + digits;
}

function looksLikeEmail(value) {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value || '');
}

function displayName(first, middle, last) {
  return [first, middle, last].map((p) => String(p || '').trim()).filter(Boolean).join(' ');
}
function firstNameOf(user) {
  return user.first_name || String(user.name || '').split(' ')[0] || 'there';
}
// Date of birth must be a real date and make the person 18 or older.
function validDob(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
  if (!m) return null;
  const dob = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (dob.getUTCFullYear() !== +m[1] || dob.getUTCMonth() !== +m[2] - 1 || dob.getUTCDate() !== +m[3]) return null;
  const now = new Date();
  let age = now.getUTCFullYear() - dob.getUTCFullYear();
  if (now.getUTCMonth() < dob.getUTCMonth() ||
      (now.getUTCMonth() === dob.getUTCMonth() && now.getUTCDate() < dob.getUTCDate())) age -= 1;
  if (age < 18 || age > 120) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}
// Start a logged-in session and queue the time-of-day greeting.
function loginUser(req, user) {
  const cart = req.session.cart;
  return new Promise((resolve) => {
    req.session.regenerate(() => {
      req.session.userId = user.id;
      req.session.greet = firstNameOf(user);
      if (cart) req.session.cart = cart;
      req.session.save(() => resolve());
    });
  });
}

// After a password reset/change, kill the user's other sessions so a
// stolen session doesn't survive. Current session (req.sessionID) stays.
async function revokeOtherSessions(req, userId) {
  await pool.query(
    "DELETE FROM session WHERE sess->>'userId' = $1 AND sid <> $2",
    [String(userId), req.sessionID || '']
  ).catch(() => {});
}

async function findUserByIdentifier(identifier) {
  if (looksLikeEmail(identifier)) {
    const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [
      normalizeEmail(identifier),
    ]);
    return rows[0] || null;
  }
  const { rows } = await pool.query('SELECT * FROM users WHERE phone = $1', [
    normalizePhone(identifier),
  ]);
  return rows[0] || null;
}

// Confirmation codes are short-lived, so a fast SHA-256 hash is the right
// tool for storing them (unlike passwords, which use bcrypt above).
function hashCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

// Create and send a 6-digit code. Returns { ok } or { ok: false, error }.
async function issueCode(identifier, purpose, shopName) {
  const { rows: recent } = await pool.query(
    `SELECT created_at FROM verification_codes
     WHERE identifier = $1 AND purpose = $2 AND created_at > now() - interval '60 seconds'
     ORDER BY created_at DESC LIMIT 1`,
    [identifier, purpose]
  );
  if (recent.length) {
    return { ok: false, error: 'A code was just sent. Wait a minute before asking for another.' };
  }
  // Per-identifier hourly cap (all purposes): stops code-bombing one
  // victim from rotating IPs and burning the Brevo/Twilio quota.
  const { rows: hourly } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM code_sends
     WHERE identifier = $1 AND created_at > now() - interval '1 hour'`,
    [identifier]
  ).catch(() => ({ rows: [{ n: 0 }] }));
  if (hourly[0] && hourly[0].n >= 10) {
    return { ok: false, error: 'Too many codes requested. Please wait a while and try again.' };
  }
  const code = String(crypto.randomInt(100000, 1000000));
  await pool.query('DELETE FROM verification_codes WHERE identifier = $1 AND purpose = $2', [
    identifier,
    purpose,
  ]);
  await pool.query(
    `INSERT INTO verification_codes (identifier, purpose, code_hash, expires_at)
     VALUES ($1, $2, $3, now() + interval '10 minutes')`,
    [identifier, purpose, hashCode(code)]
  );
  pool.query('INSERT INTO code_sends (identifier) VALUES ($1)', [identifier]).catch(() => {});
  pool.query("DELETE FROM code_sends WHERE created_at < now() - interval '1 day'").catch(() => {});
  // Wait briefly for the send so a provider rejection (e.g. unverified
  // sender) is surfaced instead of a false "code sent" that strands the
  // account unverified. Cap the wait: a slow provider must not hang
  // registration/login — the code is stored and works whenever the
  // message lands (10-minute expiry), with resend as backup.
  const sending = looksLikeEmail(identifier)
    ? notify.sendEmailCode(identifier, code, shopName)
    : notify.sendSmsCode(identifier, code, shopName);
  const sent = await Promise.race([
    sending.catch((e) => ({ ok: false, error: e.message })),
    new Promise((resolve) => setTimeout(() => resolve(null), 8000)),
  ]);
  if (sent && !sent.ok) {
    console.error(`Could not send ${purpose} code to ${identifier}: ${sent.error}`);
    return { ok: false, error: 'We could not send the code just now. Please try again in a minute.' };
  }
  return { ok: true };
}

// Check a code the customer typed. Returns { ok } or { ok: false, error }.
async function checkCode(identifier, purpose, code) {
  const { rows } = await pool.query(
    `SELECT * FROM verification_codes
     WHERE identifier = $1 AND purpose = $2 ORDER BY created_at DESC LIMIT 1`,
    [identifier, purpose]
  );
  const row = rows[0];
  if (!row || new Date(row.expires_at) < new Date()) {
    return { ok: false, error: 'That code has expired. Ask for a new one.' };
  }
  // Claim one attempt atomically BEFORE comparing, so parallel guesses
  // can't all read attempts=0 and bypass the 5-try cap.
  const { rows: claimed } = await pool.query(
    'UPDATE verification_codes SET attempts = attempts + 1 WHERE id = $1 AND attempts < 5 RETURNING attempts',
    [row.id]
  );
  if (!claimed.length) {
    return { ok: false, error: 'Too many wrong tries. Ask for a new code.' };
  }
  const given = Buffer.from(hashCode(String(code || '').trim()));
  const stored = Buffer.from(row.code_hash);
  if (given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) {
    return { ok: false, error: 'That code is not right. Check it and try again.' };
  }
  await pool.query('DELETE FROM verification_codes WHERE identifier = $1 AND purpose = $2', [
    identifier,
    purpose,
  ]);
  return { ok: true };
}

// Which channel (if any) must confirm a code for this account right now?
function channelToVerify(email, phone) {
  if (email && notify.emailConfigured()) return email;
  if (phone && notify.smsConfigured()) return phone;
  return null;
}

app.get('/register', (req, res) => res.render('register', { error: null, values: {} }));
app.post('/register', authRateLimit, async (req, res) => {
  const firstName = String(req.body.first_name || '').trim().slice(0, 100);
  const middleName = String(req.body.middle_name || '').trim().slice(0, 100);
  const lastName = String(req.body.last_name || '').trim().slice(0, 100);
  const dob = validDob(req.body.date_of_birth);
  const email = normalizeEmail(req.body.email);
  const phone = combinePhone(req.body.phone_country, req.body.phone);
  const password = String(req.body.password || '');
  const confirm = String(req.body.confirm_password || '');
  const values = {
    first_name: firstName, middle_name: middleName, last_name: lastName,
    date_of_birth: String(req.body.date_of_birth || ''),
    email: email || '', phone: phone || '',
  };
  const fail = (error) => res.render('register', { error, values });

  if (!firstName) return fail('Please enter your first name.');
  if (!lastName) return fail('Please enter your last name.');
  if (!dob) return fail('Please enter your date of birth. You must be 18 or older to create an account.');
  if (!email) return fail('Please enter your email address.');
  if (!phone) return fail('Please enter your phone number.');
  if (email && !looksLikeEmail(email)) return fail('That email address does not look right.');
  if (phone && !/^\+?\d{9,15}$/.test(phone)) return fail('That phone number does not look right.');
  if (password.length < 8) return fail('Password must be at least 8 characters.');
  if (password !== confirm) return fail('The two passwords do not match. Type them again.');

  // Hash before taking the lock/client: bcrypt is slow, and holding a
  // pool client + advisory lock through it (and through issueCode /
  // loginUser, which need their own connections) can deadlock the pool
  // under concurrent registrations.
  const hash = await bcrypt.hash(password, 10);
  const verifyChannel = channelToVerify(email, phone);
  const regClient = await pool.connect();
  let newUser = null;
  let role = 'customer';
  try {
    await regClient.query('SELECT pg_advisory_lock(74074)');
    const count = await regClient.query('SELECT COUNT(*)::int AS n FROM users');
    role = count.rows[0].n === 0 ? 'admin' : 'customer'; // first account = admin
    const { rows } = await regClient.query(
      `INSERT INTO users (name, first_name, middle_name, last_name, date_of_birth,
                          email, phone, email_verified, phone_verified, password_hash, role)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [
        displayName(firstName, middleName, lastName),
        firstName,
        middleName || null,
        lastName,
        dob,
        email,
        phone,
        Boolean(email) && verifyChannel !== email && !notify.emailConfigured(),
        Boolean(phone) && verifyChannel !== phone && !notify.smsConfigured(),
        hash,
        role,
      ]
    );
    newUser = rows[0];
  } catch (e) {
    if (e.code === '23505') {
      return fail('That email or phone number already has an account. Try logging in.');
    }
    throw e;
  } finally {
    await regClient.query('SELECT pg_advisory_unlock(74074)').catch(() => {});
    regClient.release();
  }
  // Client + lock released: the steps below need their own connections.
  // Alert admins/agents (bell + email) whenever a new account is created.
  staffIds(newUser.id).then((ids) => notifyUsers(req, ids,
    `New account created: ${displayName(firstName, middleName, lastName)}`,
    `${displayName(firstName, middleName, lastName)} just created an account on ${res.locals.settings.shop_name}. Email: ${email || '—'} · Phone: ${phone || '—'}`,
    '/admin/users')).catch(() => {});
  if (verifyChannel) {
    const issued = await issueCode(verifyChannel, 'register', res.locals.settings.shop_name);
    const notice = issued.ok
      ? `We sent a 6-digit code to ${verifyChannel}. Enter it to finish creating your account.`
      : issued.error;
    return res.render('verify', {
      identifier: verifyChannel,
      purpose: 'register',
      error: issued.ok ? null : issued.error,
      notice: issued.ok ? notice : null,
    });
  }
  await loginUser(req, { id: newUser.id, first_name: firstName });
  res.redirect(role === 'admin' ? '/dashboard' : '/');
});

app.get('/verify', (req, res) => {
  const identifier = String(req.query.identifier || '');
  const purpose = req.query.purpose === 'login' ? 'login' : 'register';
  res.render('verify', { identifier, purpose, error: null, notice: null });
});

app.post('/verify', authRateLimit, async (req, res) => {
  const identifier = looksLikeEmail(req.body.identifier)
    ? normalizeEmail(req.body.identifier)
    : normalizePhone(req.body.identifier);
  const purpose = req.body.purpose === 'login' ? 'login' : 'register';
  const result = await checkCode(identifier, purpose, req.body.code);
  if (!result.ok) {
    return res.render('verify', { identifier, purpose, error: result.error, notice: null });
  }
  const user = await findUserByIdentifier(identifier);
  if (!user) {
    return res.render('verify', {
      identifier,
      purpose,
      error: 'We could not find that account. Try registering again.',
      notice: null,
    });
  }
  if (user.status === 'paused') {
    return res.render('verify', {
      identifier, purpose,
      error: 'This account is paused. Contact the shop to reactivate it.',
      notice: null,
    });
  }
  if (looksLikeEmail(identifier)) {
    await pool.query('UPDATE users SET email_verified = TRUE WHERE id = $1', [user.id]);
  } else {
    await pool.query('UPDATE users SET phone_verified = TRUE WHERE id = $1', [user.id]);
  }
  await loginUser(req, user);
  res.redirect(user.role === 'customer' ? '/' : '/dashboard');
});

app.post('/verify/resend', authRateLimit, async (req, res) => {
  const identifier = looksLikeEmail(req.body.identifier)
    ? normalizeEmail(req.body.identifier)
    : normalizePhone(req.body.identifier);
  const purpose = req.body.purpose === 'login' ? 'login' : 'register';
  const user = await findUserByIdentifier(identifier);
  // Same response whether or not the account exists (no enumeration).
  if (user) await issueCode(identifier, purpose, res.locals.settings.shop_name);
  res.render('verify', {
    identifier,
    purpose,
    error: null,
    notice: `If an account exists for ${identifier}, a new code is on its way.`,
  });
});

app.get('/login', (req, res) =>
  res.render('login', {
    error: null,
    notice: req.query.paused
      ? 'Your account has been paused. Contact the shop if you want it reactivated.'
      : req.query.deleted
        ? 'Your account has been deleted.'
        : null,
    codeLoginAvailable: notify.emailConfigured() || notify.smsConfigured(),
  })
);
app.post('/login', authRateLimit, async (req, res) => {
  const identifier = String(req.body.identifier || req.body.email || '').trim();
  const password = String(req.body.password || '');
  const fail = (error) =>
    res.render('login', {
      error,
      notice: null,
      codeLoginAvailable: notify.emailConfigured() || notify.smsConfigured(),
    });
  const user = await findUserByIdentifier(identifier);
  if (user && user.locked_until && new Date(user.locked_until) > new Date()) {
    return fail('Too many wrong passwords. This account is locked for a few minutes — please wait and try again, or use Log in with a code.');
  }
  // Dummy hash for unknown users so response timing doesn't reveal
  // whether the account exists.
  const hashToCheck = user ? user.password_hash
    : '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';
  if (!user || !(await bcrypt.compare(password, hashToCheck))) {
    if (user) {
      await pool.query(
        `UPDATE users SET failed_login_attempts = failed_login_attempts + 1,
           locked_until = CASE WHEN failed_login_attempts + 1 >= 5
             THEN now() + INTERVAL '15 minutes' ELSE locked_until END
         WHERE id = $1`, [user.id]).catch(() => {});
    }
    return fail('Wrong email/phone or password.');
  }
  await pool.query(
    'UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = $1',
    [user.id]).catch(() => {});
  if (user.status === 'paused') {
    return fail('This account is paused. Contact the shop to reactivate it.');
  }
  // Account exists but never confirmed its code: send a fresh one. The
  // gate is the channel that was meant to be verified (email when email
  // codes are configured), no matter which identifier was used to log in —
  // otherwise phone login bypasses email verification entirely.
  const channel = (user.email && notify.emailConfigured()) ? user.email : user.phone;
  const verified = channel === user.email ? user.email_verified : user.phone_verified;
  const providerReady = channel === user.email
    ? notify.emailConfigured()
    : notify.smsConfigured();
  if (channel && !verified && providerReady) {
    const issued = await issueCode(channel, 'register', res.locals.settings.shop_name);
    return res.render('verify', {
      identifier: channel,
      purpose: 'register',
      error: issued.ok ? null : issued.error,
      notice: issued.ok
        ? `Your account still needs confirming. We sent a 6-digit code to ${channel}.`
        : null,
    });
  }
  await loginUser(req, user);
  res.redirect(user.role === 'customer' ? '/' : '/dashboard');
});

// Log in with a confirmation code instead of a password.
app.get('/login/code', (req, res) => res.render('login-code', { error: null }));
app.post('/login/code', authRateLimit, async (req, res) => {
  const raw = String(req.body.identifier || '').trim();
  const identifier = looksLikeEmail(raw) ? normalizeEmail(raw) : normalizePhone(raw);
  if (!identifier) return res.render('login-code', { error: 'Enter your email or phone number.' });
  const providerReady = looksLikeEmail(identifier)
    ? notify.emailConfigured()
    : notify.smsConfigured();
  if (!providerReady) {
    return res.render('login-code', {
      error: 'Code login is not set up on this shop yet. Please log in with your password.',
    });
  }
  const user = await findUserByIdentifier(identifier);
  if (user && user.status !== 'paused') await issueCode(identifier, 'login', res.locals.settings.shop_name);
  // Same message either way, so this never reveals whether an account exists.
  res.render('verify', {
    identifier,
    purpose: 'login',
    error: null,
    notice: `If an account exists for ${identifier}, a 6-digit code is on its way.`,
  });
});

// Forgot password: a code goes to the account's email or phone; entering
// it with a new password resets the password. The request step gives the
// same answer whether or not an account exists.
app.get('/forgot-password', (req, res) =>
  res.render('forgot-password', { error: null, notice: null, pendingReset: req.session.pendingReset || null })
);
app.post('/forgot-password', authRateLimit, async (req, res) => {
  const raw = String(req.body.identifier || '').trim();
  const identifier = looksLikeEmail(raw) ? normalizeEmail(raw) : normalizePhone(raw);
  const render = (error, notice) => res.render('forgot-password', {
    error, notice, pendingReset: req.session.pendingReset || null,
  });
  if (!identifier) return render('Enter your email or phone number.', null);
  const providerReady = looksLikeEmail(identifier)
    ? notify.emailConfigured()
    : notify.smsConfigured();
  if (!providerReady) {
    return render(
      looksLikeEmail(identifier)
        ? 'Email codes are not set up on this shop yet. Contact the shop for help.'
        : 'SMS codes are not set up on this shop yet. Use your email instead, or contact the shop.',
      null
    );
  }
  const user = await findUserByIdentifier(identifier);
  // Ignore issue errors here: surfacing "code just sent" only when the
  // account exists would reveal that it exists.
  if (user) await issueCode(identifier, 'reset', res.locals.settings.shop_name);
  req.session.pendingReset = identifier; // same response either way
  render(null, `If an account exists for ${identifier}, a 6-digit code is on its way. Enter it below with your new password.`);
});
app.post('/reset-password', authRateLimit, async (req, res) => {
  const identifier = req.session.pendingReset;
  const render = (error) => res.render('forgot-password', {
    error, notice: null, pendingReset: identifier || null,
  });
  if (!identifier) return render('Request a code first, then enter it here.');
  const password = String(req.body.password || '');
  const confirm = String(req.body.confirm_password || '');
  if (password.length < 8) return render('Password must be at least 8 characters.');
  if (password !== confirm) return render('The two passwords do not match. Type them again.');
  const result = await checkCode(identifier, 'reset', req.body.code);
  if (!result.ok) return render(result.error);
  const user = await findUserByIdentifier(identifier);
  if (!user) return render('We could not find that account. Try registering instead.');
  // Proving control of the inbox/phone also verifies that channel.
  const verifiedCol = looksLikeEmail(identifier) ? 'email_verified' : 'phone_verified';
  await pool.query(`UPDATE users SET password_hash = $1, must_change_password = FALSE, failed_login_attempts = 0, locked_until = NULL, ${verifiedCol} = TRUE WHERE id = $2`, [
    await bcrypt.hash(password, 10), user.id,
  ]);
  await revokeOtherSessions(req, user.id);
  delete req.session.pendingReset;
  if (user.status === 'paused') return res.redirect('/login?paused=1');
  await loginUser(req, user);
  res.redirect(user.role === 'customer' ? '/' : '/dashboard');
});

app.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

// ---- my account: profile, contact, password, pause/delete -----------------
async function fullUser(id) {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
  return rows[0] || null;
}
async function renderAccount(req, res, extra = {}) {
  const account = await fullUser(res.locals.user.id);
  const pk = await pool.query('SELECT COUNT(*)::int AS n FROM webauthn_credentials WHERE user_id = $1', [account.id]);
  res.render('account', {
    passkeyCount: pk.rows[0].n,
    regions: GHANA_REGIONS,
    account,
    pendingContact: req.session.pendingContact || null,
    error: null,
    notice: null,
    emailCodesReady: notify.emailConfigured(),
    smsCodesReady: notify.smsConfigured(),
    ...extra,
  });
}


// ---- Face / passkey login (WebAuthn) -------------------------------------
function rpInfo(req) {
  const host = req.get('host') || '';
  return { rpID: host.split(':')[0], origin: `${req.protocol}://${host}` };
}
app.post('/account/passkey/options', requireLogin, authRateLimit, async (req, res) => {
  const user = res.locals.user;
  const { rows: existing } = await pool.query('SELECT id, transports FROM webauthn_credentials WHERE user_id = $1', [user.id]);
  const options = await generateRegistrationOptions({
    rpName: res.locals.settings.shop_name,
    rpID: rpInfo(req).rpID,
    userName: user.email || user.phone || `user-${user.id}`,
    userID: new TextEncoder().encode(String(user.id)),
    attestationType: 'none',
    excludeCredentials: existing.map((c) => ({ id: c.id, transports: c.transports ? c.transports.split(',') : undefined })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
  });
  req.session.passkeyChallenge = options.challenge;
  res.json(options);
});
app.post('/account/passkey/verify', requireLogin, authRateLimit, async (req, res) => {
  try {
    const verification = await verifyRegistrationResponse({
      response: req.body,
      expectedChallenge: req.session.passkeyChallenge,
      expectedOrigin: rpInfo(req).origin,
      expectedRPID: rpInfo(req).rpID,
    });
    if (!verification.verified || !verification.registrationInfo) { delete req.session.passkeyChallenge; return res.status(400).json({ error: 'Could not verify this device. Try again.' }); }
    const cred = verification.registrationInfo.credential;
    // Never silently transfer a credential from another account.
    const { rowCount } = await pool.query(
      `INSERT INTO webauthn_credentials (id, user_id, public_key, counter, transports)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET public_key = EXCLUDED.public_key, counter = EXCLUDED.counter
       WHERE webauthn_credentials.user_id = EXCLUDED.user_id`,
      [cred.id, res.locals.user.id, Buffer.from(cred.publicKey).toString('base64url'), cred.counter,
       (req.body.response && req.body.response.transports ? req.body.response.transports.join(',') : '')]);
    if (!rowCount) { delete req.session.passkeyChallenge; return res.status(400).json({ error: 'This device is already set up for another account.' }); }
    delete req.session.passkeyChallenge;
    res.json({ ok: true });
  } catch (e) {
    delete req.session.passkeyChallenge;
    res.status(400).json({ error: 'Could not set up face login on this device.' });
  }
});
app.post('/account/shipping', requireLogin, writeRateLimit, async (req, res) => {
  const shipping = parseShipping(req.body);
  if (shipping.error) return renderAccount(req, res, { error: shipping.error });
  await pool.query(`UPDATE users SET shipping_region=$1, shipping_town=$2, shipping_address=$3,
                    shipping_digital_address=$4, shipping_phone=$5 WHERE id=$6`,
    [shipping.region, shipping.town, shipping.address, shipping.digital, shipping.phone, res.locals.user.id]);
  res.redirect('/account?saved=shipping');
});
app.post('/account/passkey/remove', requireLogin, writeRateLimit, async (req, res) => {
  await pool.query('DELETE FROM webauthn_credentials WHERE user_id = $1', [res.locals.user.id]);
  res.redirect('/account?saved=passkey-removed');
});
app.post('/login/passkey/options', authRateLimit, async (req, res) => {
  const options = await generateAuthenticationOptions({ rpID: rpInfo(req).rpID, userVerification: 'required' });
  req.session.passkeyChallenge = options.challenge;
  res.json(options);
});
app.post('/login/passkey/verify', authRateLimit, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM webauthn_credentials WHERE id = $1', [String(req.body.id || '')]);
    const cred = rows[0];
    if (!cred) return res.status(400).json({ error: 'Face login is not set up for this device yet. Log in with your password, then enable it in My account.' });
    const verification = await verifyAuthenticationResponse({
      response: req.body,
      expectedChallenge: req.session.passkeyChallenge,
      expectedOrigin: rpInfo(req).origin,
      expectedRPID: rpInfo(req).rpID,
      requireUserVerification: true,
      credential: {
        id: cred.id,
        publicKey: new Uint8Array(Buffer.from(cred.public_key, 'base64url')),
        counter: Number(cred.counter),
        transports: cred.transports ? cred.transports.split(',') : undefined,
      },
    });
    if (!verification.verified) return res.status(400).json({ error: 'Face login failed. Try again or use your password.' });
    await pool.query('UPDATE webauthn_credentials SET counter = $1 WHERE id = $2',
      [verification.authenticationInfo.newCounter, cred.id]);
    const { rows: users } = await pool.query('SELECT * FROM users WHERE id = $1', [cred.user_id]);
    const user = users[0];
    if (!user || user.status === 'paused') return res.status(400).json({ error: 'This account is paused. Contact the shop to reactivate it.' });
    delete req.session.passkeyChallenge;
    await loginUser(req, user);
    res.json({ ok: true });
  } catch (e) {
    delete req.session.passkeyChallenge;
    res.status(400).json({ error: 'Face login failed. Try again or use your password.' });
  }
});

app.get('/account', requireLogin, async (req, res) => {
  const notices = {
    profile: 'Your profile has been updated.',
    avatar: 'Your profile photo has been updated.',
    contact: 'Your contact details have been updated and verified.',
    password: 'Your password has been changed.',
    'passkey-removed': 'Face login has been removed from your account.',
    shipping: 'Your Ghana shipping address has been saved.',
  };
  await renderAccount(req, res, { notice: notices[req.query.saved] || null });
});

app.post('/account/profile', requireLogin, writeRateLimit, async (req, res) => {
  const firstName = String(req.body.first_name || '').trim().slice(0, 100);
  const middleName = String(req.body.middle_name || '').trim().slice(0, 100);
  const lastName = String(req.body.last_name || '').trim().slice(0, 100);
  const dob = validDob(req.body.date_of_birth);
  if (!firstName || !lastName) {
    return renderAccount(req, res, { error: 'First name and last name are required.' });
  }
  if (!dob) {
    return renderAccount(req, res, { error: 'Please enter a valid date of birth. You must be 18 or older.' });
  }
  await pool.query(
    `UPDATE users SET first_name = $1, middle_name = $2, last_name = $3,
            date_of_birth = $4, name = $5 WHERE id = $6`,
    [firstName, middleName || null, lastName, dob,
     displayName(firstName, middleName, lastName), res.locals.user.id]
  );
  res.redirect('/account?saved=profile');
});

// Avatar upload: one image, same storage as product photos.
function handleAvatarUpload(req, res, next) {
  upload.single('avatar')(req, res, async (err) => {
    if (err) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return renderAccount(req, res, { error: `Photo upload failed: ${err.message}` });
    }
    next();
  });
}
app.post('/account/avatar', requireLogin, writeRateLimit, handleAvatarUpload, async (req, res) => {
  if (!req.file) return renderAccount(req, res, { error: 'Choose a photo first.' });
  const stored = await storePhoto(req.file);
  if (!stored.ok) return renderAccount(req, res, { error: stored.error });
  const account = await fullUser(res.locals.user.id);
  if (account.avatar_url) removePhoto(account.avatar_url);
  await pool.query('UPDATE users SET avatar_url = $1 WHERE id = $2', [stored.url, account.id]);
  res.redirect('/account?saved=avatar');
});
app.post('/account/avatar/remove', requireLogin, writeRateLimit, async (req, res) => {
  const account = await fullUser(res.locals.user.id);
  if (account.avatar_url) removePhoto(account.avatar_url);
  await pool.query('UPDATE users SET avatar_url = NULL WHERE id = $1', [account.id]);
  res.redirect('/account?saved=avatar');
});

// Change email/phone: a code goes to the NEW address/number and the change
// only applies once that code is entered.
app.post('/account/contact', requireLogin, authRateLimit, async (req, res) => {
  const field = req.body.field === 'phone' ? 'phone' : 'email';
  const value = field === 'email' ? normalizeEmail(req.body.value) : combinePhone(req.body.phone_country, req.body.value);
  const account = await fullUser(res.locals.user.id);
  if (!value) return renderAccount(req, res, { error: `Enter your new ${field}.` });
  if (field === 'email' && !looksLikeEmail(value)) {
    return renderAccount(req, res, { error: 'That email address does not look right.' });
  }
  if (field === 'phone' && !/^\+?\d{9,15}$/.test(value)) {
    return renderAccount(req, res, { error: 'That phone number does not look right.' });
  }
  if (value === account[field]) {
    return renderAccount(req, res, { error: `That is already your ${field}.` });
  }
  const providerReady = field === 'email' ? notify.emailConfigured() : notify.smsConfigured();
  if (!providerReady) {
    return renderAccount(req, res, {
      error: field === 'email'
        ? 'Email verification is not set up on this shop yet.'
        : 'SMS verification is not set up on this shop yet, so phone numbers cannot be changed here.',
    });
  }
  const taken = await pool.query(
    `SELECT id FROM users WHERE ${field} = $1 AND id <> $2`, [value, account.id]
  );
  if (taken.rows.length) {
    return renderAccount(req, res, { error: `That ${field} already belongs to another account.` });
  }
  const issued = await issueCode(value, 'change', res.locals.settings.shop_name);
  if (!issued.ok) return renderAccount(req, res, { error: issued.error });
  req.session.pendingContact = { field, value };
  await renderAccount(req, res, {
    notice: `We sent a 6-digit code to ${value}. Enter it below to confirm the change.`,
  });
});
app.post('/account/contact/verify', requireLogin, writeRateLimit, async (req, res) => {
  const pending = req.session.pendingContact;
  if (!pending) return renderAccount(req, res, { error: 'Start the change again to get a new code.' });
  const result = await checkCode(pending.value, 'change', req.body.code);
  if (!result.ok) return renderAccount(req, res, { error: result.error });
  const verifiedCol = pending.field === 'email' ? 'email_verified' : 'phone_verified';
  try {
    await pool.query(
      `UPDATE users SET ${pending.field} = $1, ${verifiedCol} = TRUE WHERE id = $2`,
      [pending.value, res.locals.user.id]
    );
  } catch (e) {
    if (e.code === '23505') {
      delete req.session.pendingContact;
      return renderAccount(req, res, { error: `That ${pending.field} already belongs to another account.` });
    }
    throw e;
  }
  delete req.session.pendingContact;
  res.redirect('/account?saved=contact');
});
app.post('/account/contact/cancel', requireLogin, (req, res) => {
  delete req.session.pendingContact;
  res.redirect('/account');
});

app.post('/account/password', requireLogin, authRateLimit, async (req, res) => {
  const account = await fullUser(res.locals.user.id);
  const current = String(req.body.current_password || '');
  const next = String(req.body.new_password || '');
  const confirm = String(req.body.confirm_password || '');
  if (!(await bcrypt.compare(current, account.password_hash))) {
    return renderAccount(req, res, { error: 'Your current password is not correct.' });
  }
  if (next.length < 8) {
    return renderAccount(req, res, { error: 'New password must be at least 8 characters.' });
  }
  if (next !== confirm) {
    return renderAccount(req, res, { error: 'The two new passwords do not match.' });
  }
  await pool.query('UPDATE users SET password_hash = $1, must_change_password = FALSE WHERE id = $2', [
    await bcrypt.hash(next, 10), account.id,
  ]);
  await revokeOtherSessions(req, account.id);
  res.redirect('/account?saved=password');
});

// Pause or delete your own account. Both need your password. Admins cannot
// pause/delete themselves here, so the shop is never left without an admin;
// another admin can do it from the Users page.
async function ownAccountAction(req, res, action) {
  const account = await fullUser(res.locals.user.id);
  if (account.role === 'admin') {
    return renderAccount(req, res, {
      error: 'Admin accounts cannot be paused or deleted here. Ask another admin to do it from the Users page.',
    });
  }
  const password = String(req.body.password || '');
  if (!(await bcrypt.compare(password, account.password_hash))) {
    return renderAccount(req, res, { error: 'Your password is not correct.' });
  }
  if (action === 'pause') {
    await pool.query("UPDATE users SET status = 'paused' WHERE id = $1", [account.id]);
    return req.session.destroy(() => res.redirect('/login?paused=1'));
  }
  const identifiers = [account.email, account.phone].filter(Boolean);
  if (identifiers.length) {
    await pool.query('DELETE FROM verification_codes WHERE identifier = ANY($1)', [identifiers]);
  }
  if (account.avatar_url) removePhoto(account.avatar_url);
  await pool.query('DELETE FROM users WHERE id = $1', [account.id]);
  return req.session.destroy(() => res.redirect('/login?deleted=1'));
}
app.post('/account/pause', requireLogin, authRateLimit, (req, res) => ownAccountAction(req, res, 'pause'));
app.post('/account/delete', requireLogin, authRateLimit, (req, res) => ownAccountAction(req, res, 'delete'));

// ---- SEO: sitemap + robots ----------------------------------------------
app.get('/robots.txt', (req, res) => {
  const base = (process.env.SITE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  res.type('text/plain').send(`User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /account\nDisallow: /cart\nDisallow: /orders\nDisallow: /support\nSitemap: ${base}/sitemap.xml\n`);
});
app.get('/sitemap.xml', async (req, res) => {
  const base = (process.env.SITE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  const escXml = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const paths = ['/', '/services', '/about', '/contact', '/faq', '/delivery-returns', '/track-order'];
  const { rows } = await pool.query('SELECT id, created_at FROM products ORDER BY created_at DESC LIMIT 500').catch(() => ({ rows: [] }));
  const urls = paths.map((p) => `  <url><loc>${escXml(base + p)}</loc></url>`)
    .concat(rows.map((r) => `  <url><loc>${escXml(base + '/products/' + r.id)}</loc><lastmod>${new Date(r.created_at).toISOString().slice(0, 10)}</lastmod></url>`));
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`);
});

// ---- shop ----------------------------------------------------------------
app.get('/', async (req, res) => {
  const q = (typeof req.query.q === 'string' ? req.query.q : '').trim();
  const category = validCategory(req.query.category || '');
  const subcategory = validSubcategory(category, req.query.subcategory || '');
  const conditions = [];
  const params = [];
  if (q) {
    params.push(`%${q.replace(/[%_\\]/g, '\\$&')}%`);
    conditions.push(`(name ILIKE $${params.length} OR description ILIKE $${params.length})`);
  }
  if (category) {
    params.push(category);
    conditions.push(`category = $${params.length}`);
  }
  if (subcategory) {
    params.push(subcategory);
    conditions.push(`subcategory = $${params.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows: products } = await pool.query(
    `SELECT products.* ${RATING_COLS} FROM products ${where} ORDER BY created_at DESC LIMIT 500`, params
  );
  const cart = await cartDetail(req);
  let topProducts = [];
  let recentOrders = [];
  if (!q && !category) {
    const top = await pool.query(
      `SELECT p.*, COALESCE(SUM(oi.qty), 0) AS sold ${RATING_COLS_P}
       FROM products p LEFT JOIN order_items oi ON oi.product_id = p.id
       AND oi.order_id IN (SELECT id FROM orders WHERE status <> 'cancelled')
       GROUP BY p.id ORDER BY sold DESC, p.created_at DESC LIMIT 4`);
    topProducts = top.rows;
    if (req.session && req.session.userId) {
      const ro = await pool.query(
        `SELECT o.id, o.status, o.payment_status, o.total_cents, o.created_at,
                COALESCE((SELECT string_agg(name || ' x' || qty, ', ') FROM order_items WHERE order_id=o.id),'') AS items
         FROM orders o WHERE o.user_id = $1 ORDER BY o.created_at DESC LIMIT 3`, [req.session.userId]);
      recentOrders = ro.rows;
    }
  }
  const searchNames = (await pool.query('SELECT name FROM products ORDER BY created_at DESC LIMIT 500').catch(() => ({ rows: [] }))).rows.map((r) => r.name);
  res.render('shop', { products, cart, error: req.query.error || null, q, category, subcategory, topProducts, recentOrders, searchNames, wishlist: await wishlistIds(req) });
});

// Product detail page: big photo, description, stock and quantity picker.
app.get('/products/:id', async (req, res) => {
  const { rows } = await pool.query(`SELECT products.* ${RATING_COLS} FROM products WHERE id = $1`, [req.params.id]);
  const product = rows[0];
  if (!product) return res.status(404).send('Product not found.');
  const { rows: related } = await pool.query(
    `SELECT products.* ${RATING_COLS} FROM products WHERE id != $1 ORDER BY (category = $2 AND $2 <> '') DESC, created_at DESC LIMIT 4`, [product.id, product.category || '']
  );
  const images = await productImages(product.id);
  const cart = await cartDetail(req);
  const { rows: reviews } = await pool.query(
    `SELECT r.*, u.name AS reviewer_name FROM reviews r JOIN users u ON u.id = r.user_id
     WHERE r.product_id = $1 ORDER BY r.updated_at DESC LIMIT 100`, [product.id]);
  const myReview = (req.session && req.session.userId)
    ? reviews.find((r) => r.user_id === req.session.userId) || null : null;
  res.locals.pageTitle = product.name;
  res.locals.pageDescription = (product.description || `${product.name} at ${res.locals.settings.shop_name} — pay securely online with MoMo, card, or bank transfer. Delivery across Ghana.`).slice(0, 300);
  res.locals.ogType = 'product';
  // Scrapers need absolute image URLs; local /uploads paths get the site origin.
  const absImage = product.image_url
    ? (product.image_url.startsWith('http') ? product.image_url : res.locals.siteUrl + product.image_url)
    : '';
  res.locals.ogImage = absImage;
  res.locals.productJsonLd = {
    '@context': 'https://schema.org', '@type': 'Product', name: product.name,
    description: product.description || product.name,
    image: absImage ? [absImage] : undefined,
    offers: { '@type': 'Offer', priceCurrency: 'GHS', price: (product.price_cents / 100).toFixed(2),
      availability: product.stock > 0 ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
      url: `${res.locals.siteUrl}/products/${product.id}` },
    ...(product.review_count > 0 ? { aggregateRating: { '@type': 'AggregateRating',
      ratingValue: Number(product.avg_rating).toFixed(1), reviewCount: product.review_count } } : {}),
  };
  res.render('product', { product, related, images, cart, reviews, myReview,
    wishlist: await wishlistIds(req), error: req.query.error || null,
    notice: req.query.notice || null });
});

app.post('/cart/add', async (req, res) => {
  const productId = parseInt(req.body.productId, 10);
  if (!Number.isInteger(productId) || productId < 1 || productId > 2147483647) return res.redirect('/');
  const qty = Math.max(1, parseInt(req.body.qty, 10) || 1);
  const { rows } = await pool.query('SELECT id, stock, options, image_url FROM products WHERE id = $1', [productId]);
  if (!rows.length) return res.redirect('/');
  // Exactly what the customer clicked to select: the chosen option must be
  // one of this product's options, and the chosen photo must be one of this
  // product's photos — anything else is rejected, never silently swapped.
  const allowedOptions = String(rows[0].options || '').split(',').map((o) => o.trim()).filter(Boolean);
  let option = String(req.body.option || '').trim();
  if (allowedOptions.length && !allowedOptions.includes(option)) {
    return res.redirect(`/products/${productId}?error=choose-option`);
  }
  if (!allowedOptions.length) option = '';
  let image = String(req.body.image || '').trim();
  if (image) {
    const { rows: imgs } = await pool.query(
      'SELECT image_url FROM product_images WHERE product_id = $1', [productId]);
    const allowedImages = [rows[0].image_url, ...imgs.map((r) => r.image_url)].filter(Boolean);
    if (!allowedImages.includes(image)) image = '';
  }
  req.session.cart = cartItems(req);
  const line = req.session.cart.find((i) => i.productId === productId
    && (i.option || '') === option && (i.image || '') === image);
  const sameProductQty = req.session.cart
    .filter((i) => i.productId === productId).reduce((n, i) => n + i.qty, 0);
  if (sameProductQty + qty > rows[0].stock) return res.redirect('/?error=not-enough-stock');
  if (line) line.qty += qty; else req.session.cart.push({ productId, qty, option, image });
  res.redirect('/cart');
});

const GHANA_REGIONS = ['Ahafo','Ashanti','Bono','Bono East','Central','Eastern','Greater Accra','North East','Northern','Oti','Savannah','Upper East','Upper West','Volta','Western','Western North'];
function parseShipping(body) {
  const region = String(body.shipping_region || '').trim();
  const town = String(body.shipping_town || '').trim().slice(0, 120);
  const address = String(body.shipping_address || '').trim().slice(0, 300);
  const digital = String(body.shipping_digital_address || '').trim().toUpperCase();
  const phone = String(body.shipping_phone || '').trim().slice(0, 30);
  if (!GHANA_REGIONS.includes(region)) return { error: 'Please choose your region in Ghana. We deliver within Ghana only.' };
  if (!town) return { error: 'Please enter your town or city in Ghana.' };
  if (digital && !/^[A-Z]{2}-\d{3}-\d{4}$/.test(digital)) {
    return { error: 'Ghana digital address must look like AK-123-4567 (two letters, three numbers, four numbers).' };
  }
  return { region, town, address, digital, phone };
}
app.get('/cart', async (req, res) => {
  const cart = await cartDetail(req);
  let savedShipping = null;
  if (res.locals.user) {
    const { rows } = await pool.query(
      'SELECT shipping_region, shipping_town, shipping_address, shipping_digital_address, shipping_phone, phone FROM users WHERE id = $1',
      [res.locals.user.id]);
    savedShipping = rows[0] || null;
  }
  let couponInfo = null;
  if (req.session.couponCode && cart.lines.length) {
    const v = await validateCoupon(pool, req.session.couponCode, cart.total, false);
    couponInfo = v.error ? { code: req.session.couponCode, error: v.error }
      : { code: v.coupon.code, discount: v.discount };
    if (v.error) delete req.session.couponCode;
  }
  res.render('cart', { cart, error: req.query.error || null, regions: GHANA_REGIONS, savedShipping,
    couponInfo, couponMsg: req.query.coupon || null });
});

function sameLine(i, req) {
  return i.productId === parseInt(req.body.productId, 10)
    && (i.option || '') === String(req.body.option || '')
    && (i.image || '') === String(req.body.image || '');
}
app.post('/cart/remove', (req, res) => {
  req.session.cart = cartItems(req).filter((i) => !sameLine(i, req));
  res.redirect('/cart');
});

// Change a cart line's quantity (plus/minus buttons). Quantity is clamped
// to available stock; zero removes the line.
app.post('/cart/update', async (req, res) => {
  const productId = parseInt(req.body.productId, 10);
  const qty = parseInt(req.body.qty, 10);
  req.session.cart = cartItems(req);
  const line = req.session.cart.find((i) => sameLine(i, req));
  if (!line) return res.redirect('/cart');
  if (!qty || qty <= 0) {
    req.session.cart = req.session.cart.filter((i) => !sameLine(i, req));
    return res.redirect('/cart');
  }
  const { rows } = await pool.query('SELECT stock FROM products WHERE id = $1', [productId]);
  if (!rows.length) {
    req.session.cart = req.session.cart.filter((i) => !sameLine(i, req));
    return res.redirect('/cart');
  }
  const otherQty = req.session.cart
    .filter((i) => i.productId === productId && !sameLine(i, req))
    .reduce((n, i) => n + i.qty, 0);
  const wanted = Math.min(qty, Math.max(0, rows[0].stock - otherQty));
  if (wanted <= 0) {
    req.session.cart = req.session.cart.filter((i) => !sameLine(i, req));
  } else {
    line.qty = wanted;
  }
  res.redirect('/cart');
});

app.post('/checkout', requireLogin, writeRateLimit, async (req, res) => {
  if (req.session.checkingOut) return res.redirect('/cart');
  const shipping = parseShipping(req.body);
  if (shipping.error) return res.redirect('/cart?error=' + encodeURIComponent(shipping.error));
  const cart = await cartDetail(req);
  if (!cart.lines.length) return res.redirect('/cart');
  req.session.checkingOut = true;
  const savedCart = req.session.cart;
  req.session.cart = [];
  let client;
  try {
    client = await pool.connect();
  } catch (e) {
    req.session.cart = savedCart;
    delete req.session.checkingOut;
    return res.redirect('/cart?error=' + encodeURIComponent('Checkout is temporarily unavailable. Please try again in a moment.'));
  }
  try {
    await client.query('BEGIN');
    // Serialize checkouts per user: parallel submits can't duplicate orders.
    await client.query('SELECT pg_advisory_xact_lock($1)', [740000 + res.locals.user.id]);
    const { rows: unpaidRows } = await client.query(
      "SELECT COUNT(*)::int AS n FROM orders WHERE user_id = $1 AND payment_status IN ('unpaid','failed') AND status IN ('pending','accepted')",
      [res.locals.user.id]);
    if (unpaidRows[0].n >= 10) throw new Error('You have several unpaid orders. Please pay or contact the shop about them before placing another.');
    // Aggregate per product (same product can be several cart lines) and
    // re-read current prices inside the transaction.
    const wanted = new Map();
    for (const line of cart.lines) wanted.set(line.id, (wanted.get(line.id) || 0) + line.qty);
    const fresh = new Map();
    for (const [pid, qty] of [...wanted].sort((a, b) => a[0] - b[0])) { // sorted locks: no deadlock
      const { rows } = await client.query(
        'SELECT stock, price_cents, name FROM products WHERE id = $1 FOR UPDATE', [pid]
      );
      if (!rows.length || rows[0].stock < qty) {
        throw new Error(`Not enough stock for ${rows.length ? rows[0].name : 'an item in your cart'}.`);
      }
      fresh.set(pid, rows[0]);
    }
    let total = 0;
    for (const line of cart.lines) {
      line.price_cents = fresh.get(line.id).price_cents;
      total += line.price_cents * line.qty;
    }
    // Coupon re-validated server-side inside the transaction (never trust client).
    let couponCode = '';
    let discountCents = 0;
    if (req.session.couponCode) {
      const v = await validateCoupon(client, req.session.couponCode, total, true);
      if (v.error) throw new Error(v.error + ' Please remove the coupon and try again.');
      couponCode = v.coupon.code;
      discountCents = v.discount;
      total -= discountCents;
      await client.query('UPDATE coupons SET used_count = used_count + 1 WHERE id = $1', [v.coupon.id]);
    }
    const { rows: dupRows } = await client.query(
      `SELECT id FROM orders WHERE user_id = $1 AND total_cents = $2 AND coupon_code = $3
         AND created_at > now() - INTERVAL '2 minutes' AND status IN ('pending','accepted')
       ORDER BY id DESC LIMIT 1`,
      [res.locals.user.id, total, couponCode]);
    if (dupRows.length) {
      await client.query('COMMIT');
      req.session.cart = []; delete req.session.couponCode; delete req.session.checkingOut;
      client.release();
      return res.redirect(`/orders/${dupRows[0].id}?placed=1`);
    }
    const { rows: orderRows } = await client.query(
      `INSERT INTO orders (user_id, customer_name, status, total_cents, payment_status, paid_at,
         shipping_region, shipping_town, shipping_address, shipping_digital_address, shipping_phone,
         coupon_code, discount_cents)
       VALUES ($1, $2, $3, $4, $12, $13, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [res.locals.user.id, res.locals.user.name, 'accepted', total,
       shipping.region, shipping.town, shipping.address, shipping.digital, shipping.phone,
       couponCode, discountCents,
       total <= 0 ? 'paid' : 'unpaid', total <= 0 ? new Date() : null] // auto-accepted; 100% coupon = nothing to pay
    );
    const orderId = orderRows[0].id;
    for (const line of cart.lines) {
      await client.query(
        'INSERT INTO order_items (order_id, product_id, name, price_cents, qty, selected_option, image_url) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [orderId, line.id, line.name, line.price_cents, line.qty, line.option || '', line.selectedImage || '']
      );
      await client.query('UPDATE products SET stock = stock - $1 WHERE id = $2', [line.qty, line.id]);
    }
    await client.query('COMMIT');
    req.session.cart = [];
    delete req.session.couponCode;
    delete req.session.checkingOut;
    // Remember the address for next time.
    pool.query(`UPDATE users SET shipping_region=$1, shipping_town=$2, shipping_address=$3,
                shipping_digital_address=$4, shipping_phone=$5 WHERE id=$6`,
      [shipping.region, shipping.town, shipping.address, shipping.digital, shipping.phone, res.locals.user.id]).catch(() => {});
    // Orders are auto-accepted: tell the customer, and alert staff.
    notifyUsers(req, [res.locals.user.id],
      `Order #${orderId} accepted`,
      `Your order #${orderId} has been accepted. Total: ${money(total, res.locals.settings.currency || 'GHS')}. Please complete your payment online with MoMo, card, or bank transfer to confirm your order.`,
      `/orders/${orderId}`);
    staffIds(res.locals.user.id).then((ids) => notifyUsers(req, ids,
      `New order #${orderId} (auto-accepted)`,
      `${res.locals.user.name} placed order #${orderId}. Total: ${money(total, res.locals.settings.currency || 'GHS')}.`,
      '/admin/orders')).catch(() => {});
    res.redirect(`/orders/${orderId}?placed=1`);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    req.session.cart = savedCart;
    delete req.session.checkingOut;
    res.redirect('/cart?error=' + encodeURIComponent(e.message));
  } finally {
    client.release();
  }
});

// ---- my orders -----------------------------------------------------------
app.get('/orders', requireLogin, async (req, res) => {
  const { rows: orders } = await pool.query(
    'SELECT * FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200', [res.locals.user.id]
  );
  res.render('my-orders', { orders });
});

app.get('/orders/:id', requireLogin, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  const order = rows[0];
  if (!order) return res.status(404).send('Order not found.');
  const isStaff = ['admin', 'agent'].includes(res.locals.user.role);
  if (order.user_id !== res.locals.user.id && !isStaff) return res.status(403).send('Not your order.');
  const { rows: items } = await pool.query(
    'SELECT * FROM order_items WHERE order_id = $1', [order.id]
  );
  res.render('order-detail', {
    order,
    items,
    placed: req.query.placed === '1',
    paid: req.query.paid === '1',
    paymentFailed: req.query.payment === 'failed',
    paymentError: typeof req.query.payment_error === 'string' ? req.query.payment_error : null,
  });
});

// ---- Paystack payments (Ghana mobile money + bank cards) ------------------
// Hosted checkout: the customer pays on Paystack's page (card or MoMo) and
// Paystack redirects back here. The order is marked paid only after a
// server-side verification confirms success and the exact amount.
// Amounts are stored in cents, which for GHS is pesewas (1 cedi = 100).
async function loadOrderForPayment(req, res) {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  const order = rows[0];
  if (!order) {
    res.status(404).send('Order not found.');
    return null;
  }
  const isStaff = ['admin', 'agent'].includes(res.locals.user.role);
  if (order.user_id !== res.locals.user.id && !isStaff) {
    res.status(403).send('Not your order.');
    return null;
  }
  return order;
}

app.post('/orders/:id/pay', requireLogin, writeRateLimit, async (req, res) => {
  const order = await loadOrderForPayment(req, res);
  if (!order) return;
  if (order.payment_status === 'paid') return res.redirect(`/orders/${order.id}`);
  if (order.payment_status === 'refunded' || order.payment_status === 'refund_pending') {
    return res.redirect(`/orders/${order.id}?payment_error=` + encodeURIComponent('This order was refunded, so it cannot be paid again. Place a new order instead.'));
  }
  if (!order.total_cents || order.total_cents <= 0) {
    return res.redirect(`/orders/${order.id}?payment_error=` + encodeURIComponent('This order has no amount to pay.'));
  }
  if (order.status === 'cancelled') {
    return res.redirect(`/orders/${order.id}?payment_error=` + encodeURIComponent('This order was cancelled, so it cannot be paid.'));
  }
  if (!paystack.isConfigured()) {
    return res.redirect(`/orders/${order.id}?payment_error=` + encodeURIComponent('Payments are not set up yet. The shop owner needs to add the Paystack secret key (see README).'));
  }
  const payerEmail = (await pool.query('SELECT email FROM users WHERE id = $1', [order.user_id])).rows[0]?.email || res.locals.user.email;
  if (!payerEmail) {
    return res.redirect(`/orders/${order.id}?payment_error=` + encodeURIComponent('Please add an email address in My account first — Paystack needs one for your receipt.'));
  }
  const reference = `barre74-${order.id}-${Date.now()}`; // fresh reference per attempt
  const callbackUrl = `${res.locals.siteUrl}/payment/callback`;
  await pool.query('UPDATE orders SET paystack_reference = $1 WHERE id = $2', [reference, order.id]);
  const init = await paystack.initializeTransaction({
    email: payerEmail,
    amountPesewas: order.total_cents,
    reference,
    callbackUrl,
  });
  if (!init.ok) {
    return res.redirect(`/orders/${order.id}?payment_error=` + encodeURIComponent(`Could not start the payment: ${init.error}`));
  }
  res.redirect(init.authorization_url);
});

app.get('/payment/callback', requireLogin, async (req, res) => {
  const reference = typeof req.query.reference === 'string' ? req.query.reference : '';
  if (!reference) return res.redirect('/orders');
  const order = await orderByReference(reference);
  if (!order) return res.status(404).send('Order not found for this payment.');
  const isStaff = ['admin', 'agent'].includes(res.locals.user.role);
  if (order.user_id !== res.locals.user.id && !isStaff) return res.status(403).send('Not your order.');
  if (order.payment_status === 'paid') return res.redirect(`/orders/${order.id}?paid=1`);
  const verification = await paystack.verifyTransaction(reference);
  if (paystack.isVerifiedPaid(verification, order)) {
    const upd = await pool.query(
      "UPDATE orders SET payment_status = 'paid', paid_at = now(), paystack_reference = $2 WHERE id = $1 AND payment_status IN ('unpaid', 'failed') AND status <> 'cancelled' AND total_cents = $3",
      [order.id, reference, verification.amount]
    );
    if (!upd.rowCount) {
      console.error(`ORPHAN PAYMENT: verified success ref ${reference} for order ${order.id} could not be applied — manual refund needed.`);
      return res.redirect(`/orders/${order.id}?payment_error=` + encodeURIComponent('Your payment went through but this order had changed. Please contact the shop — we will sort it out or refund you.'));
    }
    return res.redirect(`/orders/${order.id}?paid=1`);
  }
  // Only a definitive Paystack failure marks the order failed; pending
  // (MoMo prompt, bank transfer) or verify errors leave it unpaid so the
  // webhook / a later verify can still settle it.
  if (verification.ok && ['failed', 'abandoned', 'reversed'].includes(verification.status)) {
    await pool.query("UPDATE orders SET payment_status = 'failed' WHERE id = $1 AND payment_status = 'unpaid'", [order.id]);
  }
  const reason = verification.ok
    ? 'Paystack did not confirm this payment as successful.'
    : `Could not verify the payment: ${verification.error}`;
  res.redirect(`/orders/${order.id}?payment=failed&payment_error=` + encodeURIComponent(reason));
});

// ---- host dashboard ------------------------------------------------------
app.get('/dashboard', requireStaff, async (req, res) => {
  const [rev, counts, payments, lowStock, openTickets, recent] = await Promise.all([
    pool.query("SELECT COALESCE(SUM(total_cents),0)::bigint AS total FROM orders WHERE status IN ('accepted','completed') AND payment_status = 'paid'"),
    pool.query(`SELECT
        COUNT(*) FILTER (WHERE status='pending')::int AS pending,
        COUNT(*) FILTER (WHERE status='accepted')::int AS accepted,
        COUNT(*)::int AS all_orders FROM orders`),
    pool.query(`SELECT
        COUNT(*) FILTER (WHERE payment_status='paid')::int AS paid_orders,
        COUNT(*) FILTER (WHERE payment_status='unpaid')::int AS unpaid_orders,
        COALESCE(SUM(total_cents) FILTER (WHERE payment_status='paid'),0)::bigint AS paid_revenue FROM orders`),
    pool.query('SELECT * FROM products WHERE stock <= low_stock_threshold ORDER BY stock ASC'),
    pool.query("SELECT COUNT(*)::int AS n FROM tickets WHERE status != 'closed'"),
    pool.query(`SELECT o.*, COALESCE((SELECT string_agg(name || ' x' || qty, ', ') FROM order_items WHERE order_id=o.id),'') AS items
      FROM orders o ORDER BY o.created_at DESC LIMIT 8`),
  ]);
  res.render('dashboard', {
    revenue: rev.rows[0].total,
    counts: counts.rows[0],
    payments: payments.rows[0],
    lowStock: lowStock.rows,
    openTickets: openTickets.rows[0].n,
    recent: recent.rows,
  });
});

// ---- order management (staff) --------------------------------------------

// ---- analytics & reports (admin) -----------------------------------------
app.get('/admin/reports', requireAdmin, async (req, res) => {
  const [daily, byStatus, byPayment, topProducts, views, usersDaily, totals] = await Promise.all([
    pool.query(`SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
        COUNT(o.id)::int AS orders,
        COALESCE(SUM(o.total_cents) FILTER (WHERE o.payment_status = 'paid'), 0)::bigint AS paid_cents,
        COALESCE(SUM(o.total_cents), 0)::bigint AS total_cents
      FROM generate_series(CURRENT_DATE - INTERVAL '29 days', CURRENT_DATE, INTERVAL '1 day') AS d(day)
      LEFT JOIN orders o ON o.created_at::date = d.day
      GROUP BY d.day ORDER BY d.day`),
    pool.query(`SELECT status, COUNT(*)::int AS n, COALESCE(SUM(total_cents),0)::int AS cents
      FROM orders GROUP BY status ORDER BY n DESC`),
    pool.query(`SELECT payment_status, COUNT(*)::int AS n, COALESCE(SUM(total_cents),0)::int AS cents
      FROM orders GROUP BY payment_status ORDER BY n DESC`),
    pool.query(`SELECT oi.name, SUM(oi.qty)::int AS qty,
        SUM(oi.qty * oi.price_cents)::int AS cents
      FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.status <> 'cancelled'
      GROUP BY oi.name ORDER BY cents DESC LIMIT 10`),
    pool.query(`SELECT path, COUNT(*)::int AS n FROM page_views
      WHERE created_at > now() - INTERVAL '30 days'
      GROUP BY path ORDER BY n DESC LIMIT 10`).catch(() => ({ rows: [] })),
    pool.query(`SELECT COUNT(*)::int AS n FROM users WHERE created_at > now() - INTERVAL '30 days'`),
    pool.query(`SELECT COUNT(*)::int AS orders,
        COALESCE(SUM(total_cents) FILTER (WHERE payment_status = 'paid'),0)::int AS paid_cents,
        COALESCE(AVG(total_cents),0)::int AS avg_cents FROM orders`),
  ]);
  const views30 = await pool.query(
    `SELECT COUNT(*)::int AS n FROM page_views WHERE created_at > now() - INTERVAL '30 days'`
  ).catch(() => ({ rows: [{ n: 0 }] }));
  res.render('reports', {
    daily: daily.rows, byStatus: byStatus.rows, byPayment: byPayment.rows,
    topProducts: topProducts.rows, topPages: views.rows,
    newUsers30: usersDaily.rows[0].n, totals: totals.rows[0],
    views30: views30.rows[0].n,
  });
});
app.get('/admin/reports/orders.csv', requireAdmin, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT o.id, o.created_at, o.customer_name, o.status, o.payment_status,
            o.total_cents, u.email, u.phone
     FROM orders o LEFT JOIN users u ON u.id = o.user_id ORDER BY o.id`);
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/^[=+\-@\t\r]/, "'$&").replace(/"/g, '""') + '"';
  const csv = ['Order,Date,Customer,Status,Payment,Total (GHS),Email,Phone']
    .concat(rows.map((r) => [r.id, new Date(r.created_at).toISOString(), r.customer_name,
      r.status, r.payment_status, (r.total_cents / 100).toFixed(2), r.email, r.phone].map(esc).join(',')))
    .join('\n');
  res.set('Content-Type', 'text/csv');
  res.set('Content-Disposition', 'attachment; filename="orders-report.csv"');
  res.send(csv);
});

app.get('/admin/orders', requireStaff, async (req, res) => {
  const filter = ['pending','accepted','completed','cancelled','paid','unpaid'].includes(req.query.status) ? req.query.status : 'all';
  const where = ['paid','unpaid'].includes(filter) ? 'WHERE o.payment_status = $1'
    : filter !== 'all' ? 'WHERE o.status = $1' : '';
  const { rows: orders } = await pool.query(
    `SELECT o.*, COALESCE((SELECT string_agg(name || ' x' || qty, ', ') FROM order_items WHERE order_id=o.id),'') AS items
     FROM orders o ${where} ORDER BY o.created_at DESC LIMIT 300`,
    where ? [filter] : []
  );
  res.render('admin-orders', { orders, filter, notice: req.query.notice || '' });
});

// Give a coupon use back when its order is cancelled/deleted/refunded,
// once only (coupon_restored flag).
async function restoreCouponUse(client, order) {
  if (!order.coupon_code || order.coupon_restored) return;
  await client.query('UPDATE coupons SET used_count = GREATEST(0, used_count - 1) WHERE code = $1', [order.coupon_code]);
  await client.query('UPDATE orders SET coupon_restored = TRUE WHERE id = $1', [order.id]);
}

app.post('/admin/orders/:id/status', requireAdmin, async (req, res) => {
  const { status } = req.body;
  if (!['pending', 'accepted', 'completed', 'cancelled'].includes(status)) {
    return res.redirect('/admin/orders');
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [req.params.id]);
    const order = rows[0];
    if (!order) throw new Error('Order not found.');
    // Cancelled and completed orders are final: resurrecting one would
    // corrupt stock (returned on cancel, consumed on complete).
    if (['cancelled', 'completed'].includes(order.status) && status !== order.status) {
      throw new Error('That order is final and cannot change status.');
    }
    if (status === 'cancelled' && order.payment_status === 'paid') {
      throw new Error('This order is paid. Refund it first, then cancel.');
    }
    if (status === 'cancelled' && order.payment_status === 'refund_pending') {
      throw new Error('A refund is in progress for this order. Wait for it to finish before cancelling.');
    }
    if (status === 'completed' && order.payment_status !== 'paid') {
      throw new Error('This order is not paid yet, so it cannot be completed.');
    }
    // Cancelling returns stock to inventory (only if the goods never left:
    // a completed order's stock is not returned).
    if (status === 'cancelled' && ['pending', 'accepted'].includes(order.status)) {
      const { rows: items } = await client.query('SELECT product_id, qty FROM order_items WHERE order_id = $1', [order.id]);
      for (const item of items) {
        if (item.product_id) await client.query('UPDATE products SET stock = stock + $1 WHERE id = $2', [item.qty, item.product_id]);
      }
      await restoreCouponUse(client, order);
    }
    await client.query('UPDATE orders SET status = $1 WHERE id = $2', [status, order.id]);
    await client.query('COMMIT');
    res.redirect('/admin/orders?notice=' + encodeURIComponent(`Order #${order.id} is now ${status}.`));
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.redirect('/admin/orders?notice=' + encodeURIComponent(e.message));
  } finally {
    client.release();
  }
});

// Edit an order: customer name, status, and item quantities (stock adjusted by delta).
app.get('/admin/orders/:id/edit', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).send('Order not found.');
  const { rows: items } = await pool.query('SELECT * FROM order_items WHERE order_id = $1', [rows[0].id]);
  res.render('order-edit', { order: rows[0], items, error: null });
});

app.post('/admin/orders/:id/edit', requireAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [req.params.id]);
    const order = rows[0];
    if (!order) throw new Error('Order not found.');
    if (['paid', 'refund_pending', 'refunded'].includes(order.payment_status) || ['cancelled', 'completed'].includes(order.status)) {
      throw new Error('Paid, refund-pending, cancelled, or completed orders cannot be edited. Refund or cancel from the orders list instead.');
    }
    const { rows: items } = await client.query('SELECT * FROM order_items WHERE order_id = $1 FOR UPDATE', [order.id]);
    let total = 0;
    for (const item of items) {
      const qty = Math.min(1000000, Math.max(0, parseInt(req.body['qty_' + item.id], 10) || 0));
      const delta = qty - item.qty;
      if (delta > 0) {
        const { rows: p } = await client.query('SELECT stock FROM products WHERE id = $1 FOR UPDATE', [item.product_id]);
        if (!p.length || p[0].stock < delta) throw new Error(`Not enough stock for ${item.name}.`);
        await client.query('UPDATE products SET stock = stock - $1 WHERE id = $2', [delta, item.product_id]);
      } else if (delta < 0) {
        await client.query('UPDATE products SET stock = stock + $1 WHERE id = $2', [-delta, item.product_id]);
      }
      if (qty === 0) {
        await client.query('DELETE FROM order_items WHERE id = $1', [item.id]);
      } else {
        await client.query('UPDATE order_items SET qty = $1 WHERE id = $2', [qty, item.id]);
        total += item.price_cents * qty;
      }
    }
    const status = ['pending', 'accepted'].includes(req.body.status) ? req.body.status : order.status;
    // Keep any coupon discount (capped at the new subtotal) instead of
    // silently restoring the full price on edit.
    const discount = Math.min(order.discount_cents || 0, total);
    const newTotal = total - discount;
    await client.query(
      `UPDATE orders SET customer_name = $1, status = $2, total_cents = $3, discount_cents = $4,
         payment_status = CASE WHEN $3 <= 0 THEN 'paid' ELSE payment_status END,
         paid_at = CASE WHEN $3 <= 0 AND paid_at IS NULL THEN now() ELSE paid_at END
       WHERE id = $5`,
      [String(req.body.customer_name || order.customer_name).slice(0, 200), status, newTotal, discount, order.id]
    );
    await client.query('COMMIT');
    res.redirect('/admin/orders');
  } catch (e) {
    await client.query('ROLLBACK');
    const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).send('Order not found.');
    const { rows: items } = await pool.query('SELECT * FROM order_items WHERE order_id = $1', [req.params.id]);
    res.render('order-edit', { order: rows[0], items, error: e.message });
  } finally {
    client.release();
  }
});

// Delete an order: returns stock when the order was pending or accepted.
app.post('/admin/orders/:id/delete', requireAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [req.params.id]);
    const order = rows[0];
    if (order && ['paid', 'refund_pending'].includes(order.payment_status)) throw new Error('Paid or refund-pending orders cannot be deleted; refund first.');
    if (order && ['pending', 'accepted'].includes(order.status)) {
      const { rows: items } = await client.query('SELECT product_id, qty FROM order_items WHERE order_id = $1', [order.id]);
      for (const item of items) {
        if (item.product_id) await client.query('UPDATE products SET stock = stock + $1 WHERE id = $2', [item.qty, item.product_id]);
      }
      await restoreCouponUse(client, order);
    }
    await client.query('DELETE FROM orders WHERE id = $1', [req.params.id]);
    await client.query('COMMIT');
    res.redirect('/admin/orders?notice=' + encodeURIComponent('Order deleted.'));
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    res.redirect('/admin/orders?notice=' + encodeURIComponent(e.message));
  } finally {
    client.release();
  }
});


// Refund a paid order in full through Paystack (admin only).
app.post('/admin/orders/:id/refund', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  const order = rows[0];
  if (!order) return res.redirect('/admin/orders?notice=' + encodeURIComponent('Order not found.'));
  if (order.payment_status !== 'paid' || !order.paystack_reference) {
    return res.redirect('/admin/orders?notice=' + encodeURIComponent('Only paid Paystack orders can be refunded.'));
  }
  // Claim the refund atomically so a double-click cannot refund twice.
  const claim = await pool.query(
    "UPDATE orders SET payment_status = 'refund_pending' WHERE id = $1 AND payment_status = 'paid'",
    [order.id]
  );
  if (!claim.rowCount) {
    return res.redirect('/admin/orders?notice=' + encodeURIComponent('That order is no longer marked paid, so no refund was sent.'));
  }
  const result = await paystack.refundTransaction(order.paystack_reference, order.total_cents);
  if (!result.ok || result.status === 'failed') {
    await pool.query("UPDATE orders SET payment_status = 'paid' WHERE id = $1 AND payment_status = 'refund_pending'", [order.id]);
    return res.redirect('/admin/orders?notice=' + encodeURIComponent('Refund failed: ' + (result.error || 'Paystack reported the refund as failed.')));
  }
  if (result.status === 'processed' || result.status === 'success') {
    await pool.query("UPDATE orders SET payment_status = 'refunded' WHERE id = $1 AND payment_status = 'refund_pending'", [order.id]);
  }
  res.redirect('/admin/orders?notice=' + encodeURIComponent(`Refund sent for order #${order.id} (Paystack status: ${result.status}).`));
});

// ---- inventory (admin) ----------------------------------------------------
app.get('/admin/inventory', requireAdmin, async (req, res) => {
  const { rows: products } = await pool.query('SELECT * FROM products ORDER BY name LIMIT 500');
  const { rows: allImages } = await pool.query('SELECT id, product_id, image_url FROM product_images ORDER BY position ASC, id ASC');
  for (const p of products) p.images = allImages.filter((i) => i.product_id === p.id);
  res.render('inventory', { products });
});

app.post('/admin/inventory/add', requireAdmin, handleUpload, async (req, res) => {
  const { description, price, stock, low_stock_threshold, image_url } = req.body;
  const name = typeof req.body.name === 'string' ? req.body.name : '';
  if (!name.trim()) return res.status(400).send('Product name is required. <a href="/admin/inventory">Back</a>');
  const files = (req.files && req.files.image_file) || [];
  const extraFiles = (req.files && req.files.image_files) || [];
  let finalImage = image_url || '';
  if (files.length) {
    const stored = await storePhoto(files[0]);
    if (!stored.ok) {
      return res.status(400).send(
        `Photo upload failed: ${stored.error} <a href="/admin/inventory">Back to inventory</a>`
      );
    }
    finalImage = stored.url;
  }
  const extras = await storePhotoFiles(extraFiles);
  if (!extras.ok) {
    if (finalImage) removePhoto(finalImage);
    return res.status(400).send(
      `Photo upload failed: ${extras.error} <a href="/admin/inventory">Back to inventory</a>`
    );
  }
  const { rows } = await pool.query(
    'INSERT INTO products (name, description, price_cents, stock, low_stock_threshold, image_url, category, subcategory, options) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
    [name.trim(), description || '', Math.min(100000000, Math.max(0, Math.round((parseFloat(price) || 0) * 100))), Math.min(1000000, Math.max(0, parseInt(stock, 10) || 0)), Math.max(0, parseInt(low_stock_threshold, 10) || 5), finalImage, validCategory(req.body.category), validSubcategory(validCategory(req.body.category), req.body.subcategory), String(req.body.options || '').trim()]
  );
  const productId = rows[0].id;
  for (let i = 0; i < extras.urls.length; i++) {
    await pool.query(
      'INSERT INTO product_images (product_id, image_url, position) VALUES ($1, $2, $3)',
      [productId, extras.urls[i], i + 1]
    );
  }
  res.redirect('/admin/inventory');
});

app.post('/admin/inventory/:id/edit', requireAdmin, handleUpload, async (req, res) => {
  const { description, price, stock, low_stock_threshold, image_url } = req.body;
  const name = typeof req.body.name === 'string' ? req.body.name : '';
  if (!name.trim()) return res.status(400).send('Product name is required. <a href="/admin/inventory">Back to inventory</a>');
  const { rows } = await pool.query('SELECT image_url, stock FROM products WHERE id = $1', [req.params.id]);
  const oldImage = rows[0] ? rows[0].image_url : '';
  // Stale-form guard: if admin didn't change the stock field, keep the
  // current DB stock (sales since the form was rendered must not be
  // resurrected by an unrelated edit).
  const submittedStock = Math.min(1000000, Math.max(0, parseInt(stock, 10) || 0));
  const originalStock = parseInt(req.body.stock_original, 10);
  const finalStock = (rows[0] && Number.isInteger(originalStock) && submittedStock === originalStock)
    ? rows[0].stock : submittedStock;
  const files = (req.files && req.files.image_file) || [];
  const extraFiles = (req.files && req.files.image_files) || [];
  let finalImage = image_url || '';
  if (files.length) {
    const stored = await storePhoto(files[0]);
    if (!stored.ok) {
      return res.status(400).send(
        `Photo upload failed: ${stored.error} <a href="/admin/inventory">Back to inventory</a>`
      );
    }
    finalImage = stored.url;
  }
  const extras = await storePhotoFiles(extraFiles);
  if (!extras.ok) {
    if (files.length && finalImage) removePhoto(finalImage);
    return res.status(400).send(
      `Photo upload failed: ${extras.error} <a href="/admin/inventory">Back to inventory</a>`
    );
  }
  if (files.length && oldImage && oldImage !== finalImage) removePhoto(oldImage);
  await pool.query(
    'UPDATE products SET name=$1, description=$2, price_cents=$3, stock=$4, low_stock_threshold=$5, image_url=$6, category=$7, subcategory=$8, options=$9 WHERE id=$10',
    [name.trim(), description || '', Math.min(100000000, Math.max(0, Math.round((parseFloat(price) || 0) * 100))), finalStock, Math.max(0, parseInt(low_stock_threshold, 10) || 5), finalImage, validCategory(req.body.category), validSubcategory(validCategory(req.body.category), req.body.subcategory), String(req.body.options || '').trim(), req.params.id]
  );
  const { rows: existing } = await pool.query(
    'SELECT COALESCE(MAX(position), 0)::int AS max_pos FROM product_images WHERE product_id = $1',
    [req.params.id]
  );
  let pos = existing[0].max_pos;
  for (const url of extras.urls) {
    pos += 1;
    await pool.query(
      'INSERT INTO product_images (product_id, image_url, position) VALUES ($1, $2, $3)',
      [req.params.id, url, pos]
    );
  }
  res.redirect('/admin/inventory');
});

// Remove one extra gallery photo (the cover photo is managed by Edit).
app.post('/admin/inventory/:id/images/:imageId/delete', requireAdmin, async (req, res) => {
  const { rows } = await pool.query(
    'SELECT image_url FROM product_images WHERE id = $1 AND product_id = $2',
    [req.params.imageId, req.params.id]
  );
  if (rows[0]) {
    removePhoto(rows[0].image_url);
    await pool.query('DELETE FROM product_images WHERE id = $1', [req.params.imageId]);
  }
  res.redirect('/admin/inventory');
});

app.post('/admin/inventory/:id/delete', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT image_url FROM products WHERE id = $1', [req.params.id]);
  if (rows[0]) removePhoto(rows[0].image_url);
  const images = await productImages(req.params.id);
  for (const img of images) removePhoto(img.image_url);
  await pool.query('DELETE FROM products WHERE id = $1', [req.params.id]);
  res.redirect('/admin/inventory');
});

// One-tap restock: adds a set amount (default +10) to stock.
app.post('/admin/inventory/:id/restock', requireAdmin, async (req, res) => {
  const amount = Math.max(1, Math.min(100000, parseInt(req.body.amount, 10) || 10));
  await pool.query('UPDATE products SET stock = stock + $1 WHERE id = $2', [amount, req.params.id]);
  res.redirect('/admin/inventory');
});

// ---- users & roles (admin) -------------------------------------------------
app.get('/admin/users', requireAdmin, async (req, res) => {
  const { rows: users } = await pool.query(
    `SELECT id, name, first_name, middle_name, last_name, date_of_birth,
            email, phone, role, status, avatar_url, created_at,
            email_verified, phone_verified
     FROM users ORDER BY created_at DESC LIMIT 500`
  );
  const tempPassword = req.session.tempPassword || null; delete req.session.tempPassword;
  res.render('users', { users, error: req.query.error || null, notice: req.query.notice || null, tempPassword });
});

// Pause or reactivate a user account (admin only, never yourself).
app.post('/admin/users/:id/status', requireAdmin, async (req, res) => {
  const targetId = parseInt(req.params.id, 10);
  const status = req.body.status === 'paused' ? 'paused' : 'active';
  if (!targetId || targetId === res.locals.user.id) {
    return res.redirect('/admin/users?error=self');
  }
  await pool.query('UPDATE users SET status = $1 WHERE id = $2', [status, targetId]);
  res.redirect('/admin/users?notice=' + encodeURIComponent(status === 'paused' ? 'Account paused.' : 'Account reactivated.'));
});

// Delete a user account (admin only). Orders and tickets are kept; their
// user link is set to NULL by the foreign keys. An admin can never delete
// their own account.
app.post('/admin/users/:id/delete', requireAdmin, async (req, res) => {
  const targetId = parseInt(req.params.id, 10);
  if (!targetId || targetId === res.locals.user.id) {
    return res.redirect('/admin/users?error=self');
  }
  const { rows } = await pool.query('SELECT email, phone FROM users WHERE id = $1', [targetId]);
  if (rows.length) {
    const identifiers = [rows[0].email, rows[0].phone].filter(Boolean);
    if (identifiers.length) {
      await pool.query('DELETE FROM verification_codes WHERE identifier = ANY($1)', [identifiers]);
    }
    await pool.query('DELETE FROM users WHERE id = $1', [targetId]);
  }
  res.redirect('/admin/users');
});

app.post('/admin/users/:id/role', requireAdmin, async (req, res) => {
  const { role } = req.body;
  if (!['admin', 'agent', 'customer'].includes(role)) return res.redirect('/admin/users');
  if (parseInt(req.params.id, 10) === res.locals.user.id) {
    return res.redirect('/admin/users?error=self'); // never lock yourself out
  }
  await pool.query('UPDATE users SET role = $1 WHERE id = $2', [role, req.params.id]);
  res.redirect('/admin/users');
});


// ---- admin password help (2026-12-20) -------------------------------------
// Admin confirms the customer's identity + re-enters own password, then
// either emails a 1-hour reset link or issues a one-time temporary
// password (shown once, must be changed at next login). All logged.
app.post('/admin/users/:id/password-help', requireAdmin, authRateLimit, async (req, res) => {
  const targetId = parseInt(req.params.id, 10);
  const mode = req.body.mode === 'temp' ? 'temp' : 'link';
  const back = (msg) => res.redirect('/admin/users?notice=' + encodeURIComponent(msg));
  if (!targetId || targetId === res.locals.user.id) return back('You cannot reset your own password here. Use My account.');
  if (req.body.identity_confirmed !== 'yes') return back('Please confirm you verified the customer identity first.');
  const admin = await fullUser(res.locals.user.id);
  if (!(await bcrypt.compare(String(req.body.admin_password || ''), admin.password_hash))) {
    return back('Your admin password was not correct. Nothing was changed.');
  }
  const target = await fullUser(targetId);
  if (!target) return back('User not found.');
  if (mode === 'link') {
    if (!target.email) return back(`${target.name} has no email on file, so a reset link cannot be sent. Use a temporary password instead.`);
    const token = crypto.randomBytes(32).toString('hex');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    await pool.query('UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [targetId]);
    await pool.query(
      "INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, created_by) VALUES ($1,$2, now() + INTERVAL '1 hour', $3)",
      [targetId, hash, admin.id]);
    const link = `${res.locals.siteUrl}/reset-link/${token}`;
    const sent = await notify.sendEmail(target.email, 'Reset your New Barrie 74 password',
      `Hello ${target.first_name || target.name},\n\nOur team helped you start a password reset. Open this link within 1 hour to choose a new password:\n${link}\n\nIf you did not ask for this, ignore this email and contact the shop.`,
      res.locals.settings.shop_name);
    await pool.query('INSERT INTO admin_audit_log (admin_id, action, target_user_id, detail) VALUES ($1,$2,$3,$4)',
      [admin.id, 'password_reset_link', targetId, sent && sent.ok ? 'link emailed' : 'link created, email failed']);
    return back(sent && sent.ok
      ? `Reset link sent to ${target.email}. It expires in 1 hour.`
      : `Reset link created but the email could not be sent. Try again, or use a temporary password.`);
  }
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const temp = Array.from(crypto.randomBytes(12), (b) => alphabet[b % alphabet.length]).join('');
  await pool.query(
    'UPDATE users SET password_hash = $1, must_change_password = TRUE, failed_login_attempts = 0, locked_until = NULL WHERE id = $2',
    [await bcrypt.hash(temp, 10), targetId]);
  await pool.query('DELETE FROM session WHERE sess->>\'userId\' = $1', [String(targetId)]).catch(() => {});
  await pool.query('INSERT INTO admin_audit_log (admin_id, action, target_user_id, detail) VALUES ($1,$2,$3,$4)',
    [admin.id, 'temporary_password', targetId, 'temporary password issued']);
  req.session.tempPassword = { name: target.name, email: target.email || target.phone || '', temp };
  return back(`Temporary password created for ${target.name}. It is shown once below — give it to the customer now.`);
});

app.get('/reset-link/:token', async (req, res) => {
  const hash = crypto.createHash('sha256').update(String(req.params.token || '')).digest('hex');
  const { rows } = await pool.query(
    'SELECT id FROM password_reset_tokens WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()', [hash]);
  res.render('reset-link', { token: req.params.token, valid: rows.length > 0, error: null });
});
app.post('/reset-link/:token', authRateLimit, async (req, res) => {
  const password = String(req.body.password || '');
  const confirm = String(req.body.confirm_password || '');
  const render = (error, valid = true) => res.render('reset-link', { token: req.params.token, valid, error });
  if (password.length < 8) return render('Password must be at least 8 characters.');
  if (password !== confirm) return render('The two passwords do not match. Type them again.');
  const hash = crypto.createHash('sha256').update(String(req.params.token || '')).digest('hex');
  const { rows } = await pool.query(
    `UPDATE password_reset_tokens SET used_at = now()
     WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`, [hash]);
  if (!rows.length) return render('This reset link is invalid or has expired. Ask the shop for a new one.', false);
  const userId = rows[0].user_id;
  await pool.query(
    'UPDATE users SET password_hash = $1, must_change_password = FALSE, failed_login_attempts = 0, locked_until = NULL WHERE id = $2',
    [await bcrypt.hash(password, 10), userId]);
  await pool.query('DELETE FROM session WHERE sess->>\'userId\' = $1', [String(userId)]).catch(() => {});
  const user = await fullUser(userId);
  if (!user || user.status === 'paused') return res.redirect('/login?paused=1');
  await loginUser(req, user);
  res.redirect(user.role === 'customer' ? '/' : '/dashboard');
});

// ---- settings (admin) -------------------------------------------------------
app.get('/admin/settings', requireAdmin, (req, res) => res.render('settings', {}));
app.post('/admin/settings', requireAdmin, async (req, res) => {
  await setSettings({
    shop_name: String(req.body.shop_name || 'Barre 74 E-Shop').slice(0, 100),
    tagline: String(req.body.tagline || '').slice(0, 200),
    currency: paystack.isConfigured() ? 'GHS' : String(req.body.currency || 'GHS').toUpperCase().slice(0, 3),
    accent_color: /^#[0-9a-fA-F]{6}$/.test(req.body.accent_color || '') ? req.body.accent_color : '#9a7b1e',
    announcement: String(req.body.announcement || '').slice(0, 300),
    default_mode: ['auto', 'light', 'dark'].includes(req.body.default_mode)
      ? req.body.default_mode : 'auto',
  });
  res.redirect('/admin/settings?saved=1');
});


// ---- notifications -----------------------------------------------------------
// In-app notification (bell in the header) plus an email, sent in the
// background so a slow mail provider never blocks the page. Used for
// support-ticket activity both ways: staff replies notify the customer,
// customer tickets/replies notify the admin and agents.
function notifyUsers(req, userIds, title, body, link) {
  const ids = [...new Set((userIds || []).filter(Boolean))];
  if (!ids.length) return;
  const shopName = (resShopName(req));
  const base = (process.env.SITE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
  (async () => {
    const { rows } = await pool.query(
      'SELECT id, email FROM users WHERE id = ANY($1::int[])', [ids]
    );
    for (const u of rows) {
     try {
      await pool.query(
        'INSERT INTO notifications (user_id, title, body, link) VALUES ($1, $2, $3, $4)',
        [u.id, title, body || '', link || '']
      );
      if (u.email) {
        const result = await notify.sendEmail(
          u.email,
          `${title} — ${shopName}`,
          `${body || title}\n\nOpen it here: ${base}${link || ''}\n\n— ${shopName}`,
          shopName
        );
        if (!result.ok) console.error('Notification email failed:', result.error);
      }
     } catch (e) { console.error('notifyUsers recipient failed:', e.message); }
    }
  })().catch((e) => console.error('notifyUsers failed:', e.message));
}

function resShopName(req) {
  return (req.res && req.res.locals.settings && req.res.locals.settings.shop_name) || 'the shop';
}

async function staffIds(exceptId) {
  const { rows } = await pool.query(
    "SELECT id FROM users WHERE role IN ('admin','agent') AND status = 'active'"
  );
  return rows.map((r) => r.id).filter((id) => id !== exceptId);
}

app.get('/notifications', requireLogin, async (req, res) => {
  const { rows: notifications } = await pool.query(
    'SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
    [res.locals.user.id]
  );
  if (notifications.length) {
    await pool.query(
      'UPDATE notifications SET is_read = TRUE WHERE id = ANY($1::int[])',
      [notifications.map((n) => n.id)]
    );
  }
  const { rows: unreadRows } = await pool.query(
    'SELECT COUNT(*)::int AS n FROM notifications WHERE user_id = $1 AND is_read = FALSE',
    [res.locals.user.id]);
  res.locals.unreadNotifications = unreadRows[0] ? unreadRows[0].n : 0;
  res.render('notifications', { notifications });
});

// ---- support tickets ---------------------------------------------------------
app.get('/support', requireLogin, async (req, res) => {
  const isStaff = ['admin', 'agent'].includes(res.locals.user.role);
  const { rows: tickets } = isStaff
    ? await pool.query(`SELECT t.*, u.name AS customer_name, a.name AS assignee_name
        FROM tickets t LEFT JOIN users u ON u.id = t.user_id LEFT JOIN users a ON a.id = t.assignee_id
        ORDER BY t.created_at DESC LIMIT 300`)
    : await pool.query('SELECT * FROM tickets WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200', [res.locals.user.id]);
  res.render('tickets', { tickets, isStaff });
});

app.post('/support/new', requireLogin, writeRateLimit, handleAttachmentUpload, async (req, res) => {
  const subject = typeof req.body.subject === 'string' ? req.body.subject.slice(0, 200) : '';
  const message = typeof req.body.message === 'string' ? req.body.message.slice(0, 5000) : '';
  if (!subject.trim() || (!message.trim() && !(req.files && req.files.length))) return res.redirect('/support');
  const { rows } = await pool.query(
    'INSERT INTO tickets (user_id, subject, status) VALUES ($1, $2, $3) RETURNING id',
    [res.locals.user.id, subject.trim(), 'open']
  );
  const { rows: msgRows } = await pool.query(
    'INSERT INTO ticket_messages (ticket_id, user_id, body) VALUES ($1, $2, $3) RETURNING id',
    [rows[0].id, res.locals.user.id, message.trim()]
  );
  const storedNew = await storeAttachments(msgRows[0].id, req.files);
  if (!storedNew.ok) return res.status(400).send(`${storedNew.error} <a href="/support/${rows[0].id}">Open the ticket</a>`);
  notifyUsers(
    req,
    await staffIds(res.locals.user.id),
    `New support ticket: ${subject.trim()}`,
    `${res.locals.user.name} opened a support ticket: "${subject.trim()}".`,
    `/support/${rows[0].id}`
  );
  res.redirect(`/support/${rows[0].id}`);
});

app.get('/support/:id', requireLogin, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT t.*, u.name AS customer_name, a.name AS assignee_name
     FROM tickets t LEFT JOIN users u ON u.id = t.user_id LEFT JOIN users a ON a.id = t.assignee_id
     WHERE t.id = $1`, [req.params.id]
  );
  const ticket = rows[0];
  if (!ticket) return res.status(404).send('Ticket not found.');
  const isStaff = ['admin', 'agent'].includes(res.locals.user.role);
  if (ticket.user_id !== res.locals.user.id && !isStaff) return res.status(403).send('Not your ticket.');
  const { rows: messages } = await pool.query(
    `SELECT m.*, u.name AS author_name FROM ticket_messages m LEFT JOIN users u ON u.id = m.user_id
     WHERE m.ticket_id = $1 ORDER BY m.created_at`, [ticket.id]
  );
  const { rows: staff } = await pool.query(
    "SELECT id, name, role FROM users WHERE role IN ('admin','agent') ORDER BY name"
  );
  const { rows: attachments } = await pool.query(
    `SELECT a.* FROM ticket_attachments a
     JOIN ticket_messages m ON m.id = a.message_id
     WHERE m.ticket_id = $1 ORDER BY a.id`, [ticket.id]
  );
  for (const m of messages) m.attachments = attachments.filter((a) => a.message_id === m.id).map((a) => ({ ...a, url: '/support/attachments/' + a.id }));
  res.render('ticket-detail', { ticket, messages, staff, isStaff, draft: null });
});

app.post('/support/:id/reply', requireLogin, writeRateLimit, handleAttachmentUpload, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
  const ticket = rows[0];
  if (!ticket) return res.status(404).send('Ticket not found.');
  const isStaff = ['admin', 'agent'].includes(res.locals.user.role);
  if (ticket.user_id !== res.locals.user.id && !isStaff) return res.status(403).send('Not your ticket.');
  const hasFiles = (req.files || []).length > 0;
  const replyBody = typeof req.body.body === 'string' ? req.body.body : '';
  if (replyBody.trim() || hasFiles) {
    const { rows: msgRows } = await pool.query(
      'INSERT INTO ticket_messages (ticket_id, user_id, body) VALUES ($1, $2, $3) RETURNING id',
      [ticket.id, res.locals.user.id, replyBody.trim().slice(0, 5000)]
    );
    const storedReply = await storeAttachments(msgRows[0].id, req.files);
    if (!storedReply.ok) return res.status(400).send(`${storedReply.error} <a href="/support/${ticket.id}">Back to the ticket</a>`);
    if (isStaff && ticket.status === 'open') {
      await pool.query("UPDATE tickets SET status = 'in_progress' WHERE id = $1", [ticket.id]);
    }
    if (!isStaff && ticket.status === 'closed') {
      await pool.query("UPDATE tickets SET status = 'open' WHERE id = $1", [ticket.id]);
    }
    if (isStaff) {
      // Agent/admin replied -> notify the customer.
      if (ticket.user_id && ticket.user_id !== res.locals.user.id) {
        notifyUsers(
          req,
          [ticket.user_id],
          `Support replied: ${ticket.subject}`,
          `${res.locals.user.name} replied to your support ticket "${ticket.subject}".`,
          `/support/${ticket.id}`
        );
      }
    } else {
      // Customer replied -> notify the assignee, or all staff if unassigned.
      const targets = ticket.assignee_id
        ? [ticket.assignee_id]
        : await staffIds(res.locals.user.id);
      notifyUsers(
        req,
        targets.filter((id) => id !== res.locals.user.id),
        `Customer replied: ${ticket.subject}`,
        `${res.locals.user.name} replied on support ticket "${ticket.subject}".`,
        `/support/${ticket.id}`
      );
    }
  }
  res.redirect(`/support/${ticket.id}`);
});


// Typing indicator: in-memory heartbeats per ticket (no DB needed).
// A client posts while typing; others poll and see who is typing.
const typingState = new Map();
const presenceState = new Map(); // ticketId -> Map(userId -> {name, role, expires})
const staffPresence = new Map(); // userId -> {name, role, expires} (site-wide) // ticketId -> Map(userId -> {name, role, expires})
async function loadTicketForUser(req, res) {
  const { rows } = await pool.query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
  const ticket = rows[0];
  if (!ticket) { res.status(404).json({ error: 'Ticket not found.' }); return null; }
  const isStaff = ['admin', 'agent'].includes(res.locals.user.role);
  if (ticket.user_id !== res.locals.user.id && !isStaff) {
    res.status(403).json({ error: 'Not your ticket.' });
    return null;
  }
  return ticket;
}
app.post('/support/:id/typing', requireLogin, async (req, res) => {
  const ticket = await loadTicketForUser(req, res);
  if (!ticket) return;
  if (!typingState.has(ticket.id)) typingState.set(ticket.id, new Map());
  typingState.get(ticket.id).set(res.locals.user.id, {
    name: res.locals.user.first_name || res.locals.user.name,
    role: res.locals.user.role,
    expires: Date.now() + 4000,
  });
  res.json({ ok: true });
});
app.get('/support/:id/typing', requireLogin, async (req, res) => {
  const ticket = await loadTicketForUser(req, res);
  if (!ticket) return;
  const now = Date.now();
  const typers = [];
  const perTicket = typingState.get(ticket.id);
  if (perTicket) {
    for (const [userId, info] of perTicket) {
      if (info.expires < now) { perTicket.delete(userId); continue; }
      if (userId !== res.locals.user.id) typers.push({ name: info.name, role: info.role });
    }
    if (!perTicket.size) typingState.delete(ticket.id);
  }
  res.json({ typing: typers });
});

app.post('/support/:id/assign', requireStaff, async (req, res) => {
  let assigneeId = parseInt(req.body.assignee_id, 10) || null;
  if (assigneeId) {
    const { rows: staff } = await pool.query(
      "SELECT id FROM users WHERE id = $1 AND role IN ('admin', 'agent') AND status = 'active'", [assigneeId]);
    if (!staff.length) assigneeId = null;
  }
  await pool.query('UPDATE tickets SET assignee_id = $1 WHERE id = $2', [assigneeId, req.params.id]);
  if (assigneeId && assigneeId !== res.locals.user.id) {
    const { rows } = await pool.query('SELECT subject FROM tickets WHERE id = $1', [req.params.id]);
    notifyUsers(
      req,
      [assigneeId],
      `Ticket assigned to you: ${rows[0] ? rows[0].subject : ''}`,
      `${res.locals.user.name} assigned you a support ticket.`,
      `/support/${req.params.id}`
    );
  }
  res.redirect(`/support/${req.params.id}`);
});

app.post('/support/:id/status', requireStaff, async (req, res) => {
  const { status } = req.body;
  if (['open', 'in_progress', 'closed'].includes(status)) {
    await pool.query('UPDATE tickets SET status = $1 WHERE id = $2', [status, req.params.id]);
    const { rows } = await pool.query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
    const ticket = rows[0];
    if (ticket && ticket.user_id && ticket.user_id !== res.locals.user.id) {
      const label = { open: 'reopened', in_progress: 'in progress', closed: 'closed' }[status];
      notifyUsers(
        req,
        [ticket.user_id],
        `Ticket ${label}: ${ticket.subject}`,
        `Your support ticket "${ticket.subject}" is now ${label}.`,
        `/support/${ticket.id}`
      );
    }
  }
  res.redirect(`/support/${req.params.id}`);
});

// Staff site-wide presence heartbeat (footer sends it on every page for
// admins/agents), so Aduako can connect customers to someone online.
app.post('/api/staff-presence', requireStaff, async (req, res) => {
  staffPresence.set(res.locals.user.id, {
    name: res.locals.user.first_name || res.locals.user.name,
    role: res.locals.user.role,
    expires: Date.now() + 45000,
  });
  res.json({ ok: true });
});
function onlineStaff() {
  const now = Date.now();
  const list = [];
  for (const [id, info] of staffPresence) {
    if (info.expires < now) { staffPresence.delete(id); continue; }
    list.push({ id, name: info.name, role: info.role });
  }
  return list;
}

// Live chat presence: heartbeat while the ticket room is open; shows who
// (customer / admin / agent) is online right now.
app.post('/support/:id/presence', requireLogin, async (req, res) => {
  const ticket = await loadTicketForUser(req, res);
  if (!ticket) return;
  if (!presenceState.has(ticket.id)) presenceState.set(ticket.id, new Map());
  presenceState.get(ticket.id).set(res.locals.user.id, {
    name: res.locals.user.first_name || res.locals.user.name,
    role: res.locals.user.role,
    expires: Date.now() + 12000,
  });
  res.json({ ok: true });
});
app.get('/support/:id/presence', requireLogin, async (req, res) => {
  const ticket = await loadTicketForUser(req, res);
  if (!ticket) return;
  const now = Date.now();
  const online = [];
  const perTicket = presenceState.get(ticket.id);
  if (perTicket) {
    for (const [userId, info] of perTicket) {
      if (info.expires < now) { perTicket.delete(userId); continue; }
      online.push({ id: userId, name: info.name, role: info.role, me: userId === res.locals.user.id });
    }
    if (!perTicket.size) presenceState.delete(ticket.id);
  }
  res.json({ online, customerId: ticket.user_id, assigneeId: ticket.assignee_id });
});
// Live messages: poll for new messages without refreshing the page.
// Private attachment download: only the ticket owner or staff. The stored
// Cloudinary/local URL is never exposed to the browser.
app.get('/support/attachments/:attId', requireLogin, async (req, res) => {
  const attId = parseInt(req.params.attId, 10);
  if (!attId || attId > 2147483647) return res.status(404).send('Not found.');
  const { rows } = await pool.query(
    `SELECT a.url, a.file_name, a.mime_type, t.user_id FROM ticket_attachments a
     JOIN ticket_messages m ON m.id = a.message_id
     JOIN tickets t ON t.id = m.ticket_id
     WHERE a.id = $1`, [attId]);
  const att = rows[0];
  if (!att) return res.status(404).send('Not found.');
  const isStaff = ['admin', 'agent'].includes(res.locals.user.role);
  if (!isStaff && att.user_id !== res.locals.user.id) return res.status(403).send('Not your attachment.');
  res.set('Content-Type', att.mime_type || 'application/octet-stream');
  const safeName = String(att.file_name || 'attachment').replace(/["\\\u0000-\u001f\u007f]/g, '');
  const asciiName = safeName.replace(/[^\x20-\x7e]/g, '_') || 'attachment';
  res.set('Content-Disposition', `inline; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`);
  res.set('Cache-Control', 'private, no-store');
  if (att.url.startsWith('/uploads/')) {
    return res.sendFile(path.join(UPLOAD_DIR, path.basename(att.url)));
  }
  try {
    // New attachments are Cloudinary-authenticated: fetch via a signed
    // URL. Older public ones fall back to the stored URL.
    const isImage = String(att.mime_type || '').startsWith('image/');
    const signed = cloudinary.isCloudinaryUrl(att.url)
      ? cloudinary.signedAttachmentUrl(att.url, isImage) : null;
    let upstream = signed
      ? await fetch(signed, { signal: AbortSignal.timeout(20000) }).catch(() => null)
      : null;
    if (!upstream || !upstream.ok) {
      upstream = await fetch(att.url, { signal: AbortSignal.timeout(20000) });
    }
    if (!upstream.ok) return res.status(502).send('Could not fetch attachment.');
    const buf = Buffer.from(await upstream.arrayBuffer());
    return res.send(buf);
  } catch (e) { return res.status(502).send('Could not fetch attachment.'); }
});
app.get('/support/:id/messages', requireLogin, async (req, res) => {
  const ticket = await loadTicketForUser(req, res);
  if (!ticket) return;
  const after = parseInt(req.query.after, 10) || 0;
  const { rows } = await pool.query(
    `SELECT m.id, m.body, m.is_ai, m.user_id, m.created_at, u.name AS author_name, u.role AS author_role
     FROM ticket_messages m LEFT JOIN users u ON u.id = m.user_id
     WHERE m.ticket_id = $1 AND m.id > $2 ORDER BY m.id`,
    [ticket.id, after]);
  if (rows.length) {
    const { rows: atts } = await pool.query(
      'SELECT id, message_id, file_name, mime_type FROM ticket_attachments WHERE message_id = ANY($1)',
      [rows.map((r) => r.id)]);
    for (const m of rows) m.attachments = atts.filter((a) => a.message_id === m.id).map((a) => ({ ...a, url: '/support/attachments/' + a.id }));
  }
  res.json({ messages: rows, me: res.locals.user.id });
});

// AI-drafted reply for staff (rule-based, from ticket + live data).
app.post('/support/:id/draft', requireStaff, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
  const ticket = rows[0];
  if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
  const { rows: messages } = await pool.query(
    'SELECT body FROM ticket_messages WHERE ticket_id = $1 ORDER BY created_at', [ticket.id]
  );
  const draft = await draftReply(ticket, messages, res.locals.settings);
  res.json({ draft });
});

// ---- AI assistant (rule-based, no external key) ------------------------------
const assistantHits = new Map();
function assistantRateLimit(req, res, next) {
  const now = Date.now(); const key = req.ip || 'unknown';
  const hits = (assistantHits.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
  if (hits.length >= 120) return res.status(429).json({ name: 'Aduako', reply: 'Too many messages — please wait a few minutes.' });
  hits.push(now); assistantHits.set(key, hits); next();
}
app.post('/api/assistant', assistantRateLimit, async (req, res) => {
  const message = String(req.body.message || '').slice(0, 1000);
  // Human handoff: Aduako automatically connects the customer to an online
  // admin/agent (or notifies the whole team if nobody is online).
  if (/human|agent|admin|real person|talk to someone|speak to someone|customer service/i.test(message)) {
    if (!res.locals.user) {
      return res.json({ name: 'Aduako', reply: 'I can connect you to our team right away — please log in or create an account first so they can chat with you: /login' });
    }
    if (['admin', 'agent'].includes(res.locals.user.role)) {
      return res.json({ name: 'Aduako', reply: 'You are already on the support team — open Support to see customer tickets: /support' });
    }
    // Reuse an open ticket if the customer already has one.
    const { rows: open } = await pool.query(
      `SELECT id, assignee_id FROM tickets
       WHERE user_id = $1 AND status IN ('open', 'in_progress')
       ORDER BY created_at DESC LIMIT 1`, [res.locals.user.id]);
    let ticketId = open.length ? open[0].id : null;
    const isNewTicket = !ticketId;
    let assigneeId = open.length ? open[0].assignee_id : null;
    const online = onlineStaff();
    // Pick the online admin/agent with the fewest open assigned tickets.
    let chosen = null;
    if (online.length) {
      const counts = await Promise.all(online.map(async (st) => {
        const { rows } = await pool.query(
          `SELECT COUNT(*)::int AS n FROM tickets
           WHERE assignee_id = $1 AND status IN ('open', 'in_progress')`, [st.id]);
        return { ...st, open: rows[0].n };
      }));
      counts.sort((a, b) => a.open - b.open);
      chosen = counts[0];
    }
    if (!ticketId) {
      const { rows } = await pool.query(
        'INSERT INTO tickets (user_id, subject, status, assignee_id) VALUES ($1, $2, $3, $4) RETURNING id',
        [res.locals.user.id, 'Live chat — customer asked for a human', 'open', chosen ? chosen.id : null]);
      ticketId = rows[0].id;
      assigneeId = chosen ? chosen.id : null;
      await pool.query(
        'INSERT INTO ticket_messages (ticket_id, user_id, body, is_ai) VALUES ($1, NULL, $2, TRUE)',
        [ticketId, `Aduako connected ${res.locals.user.name} to ${chosen ? chosen.name + ' (' + chosen.role + ')' : 'the support team'}. The customer asked to talk to a human.`]);
    } else if (!assigneeId && chosen) {
      await pool.query('UPDATE tickets SET assignee_id = $1 WHERE id = $2', [chosen.id, ticketId]);
      assigneeId = chosen.id;
    }
    const targets = chosen ? [chosen.id] : (assigneeId ? [assigneeId] : await staffIds(res.locals.user.id));
    notifyUsers(req, targets,
      `Live chat: ${res.locals.user.name} wants a human`,
      `Aduako connected ${res.locals.user.name} to you in ticket #${ticketId}. They are waiting in the chat room.`,
      `/support/${ticketId}`);
    return res.json({
      name: 'Aduako',
      ticketId,
      reply: chosen
        ? `You are connected! ${chosen.name} (${chosen.role}) is online now and has been notified. Join the live chat here: /support/${ticketId}`
        : `I have opened a live chat for you and notified our admins and agents — the first one online will join you there. Open it here: /support/${ticketId}`,
    });
  }
  const reply = await assistantReply(
    message, res.locals.settings,
    res.locals.user ? res.locals.user.id : null);
  res.json({ reply, name: 'Aduako' });
});


// ---- info pages, wishlist, reviews, coupons, tracking, newsletter (2026-12-18) ----
app.get('/services', (req, res) => res.render('services', { pageTitle: 'Our Services', pageDescription: 'Online retail, pre-orders and wholesale, GHS and Yuan exchange, Pay for Me supplier payments, mini importation and master class at New Barrie 74.' }));
app.get('/about', (req, res) => res.render('about', {}));
app.get('/contact', (req, res) => res.render('contact', {}));
app.get('/faq', (req, res) => res.render('faq', {}));
app.get('/delivery-returns', (req, res) => res.render('delivery-returns', {}));

app.post('/wishlist/toggle', requireLogin, writeRateLimit, async (req, res) => {
  const productId = parseInt(req.body.productId, 10);
  const back = safeReturnTo(req.body.returnTo, '/wishlist');
  if (!Number.isInteger(productId) || productId > 2147483647) return res.redirect(back);
  const { rows } = await pool.query('SELECT id FROM products WHERE id = $1', [productId]);
  if (!rows.length) return res.redirect(back);
  const del = await pool.query(
    'DELETE FROM wishlists WHERE user_id = $1 AND product_id = $2', [res.locals.user.id, productId]);
  if (!del.rowCount) {
    await pool.query(
      'INSERT INTO wishlists (user_id, product_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [res.locals.user.id, productId]);
  }
  res.redirect(back);
});
app.get('/wishlist', requireLogin, async (req, res) => {
  const { rows: items } = await pool.query(
    `SELECT products.* ${RATING_COLS} FROM wishlists
     JOIN products ON products.id = wishlists.product_id
     WHERE wishlists.user_id = $1 ORDER BY wishlists.created_at DESC LIMIT 200`,
    [res.locals.user.id]);
  res.render('wishlist', { items });
});

app.post('/products/:id/reviews', requireLogin, writeRateLimit, async (req, res) => {
  const productId = parseInt(req.params.id, 10);
  const rating = parseInt(req.body.rating, 10);
  const comment = String(req.body.comment || '').trim().slice(0, 1000);
  if (!Number.isInteger(productId) || !(rating >= 1 && rating <= 5)) {
    return res.redirect(`/products/${productId}?error=review-rating`);
  }
  const { rows } = await pool.query('SELECT id FROM products WHERE id = $1', [productId]);
  if (!rows.length) return res.status(404).send('Product not found.');
  await pool.query(
    `INSERT INTO reviews (user_id, product_id, rating, comment) VALUES ($1, $2, $3, $4)
     ON CONFLICT (user_id, product_id)
     DO UPDATE SET rating = EXCLUDED.rating, comment = EXCLUDED.comment, updated_at = now()`,
    [res.locals.user.id, productId, rating, comment]);
  res.redirect(`/products/${productId}?notice=review-saved#reviews`);
});
app.post('/products/:id/reviews/delete', requireLogin, writeRateLimit, async (req, res) => {
  const productId = parseInt(req.params.id, 10);
  await pool.query('DELETE FROM reviews WHERE user_id = $1 AND product_id = $2',
    [res.locals.user.id, productId]);
  res.redirect(`/products/${productId}?notice=review-deleted#reviews`);
});

app.post('/cart/coupon', authRateLimit, async (req, res) => {
  if (String(req.body.action || '') === 'remove') {
    delete req.session.couponCode;
    return res.redirect('/cart?coupon=removed');
  }
  const cart = await cartDetail(req);
  if (!cart.lines.length) return res.redirect('/cart?coupon=' + encodeURIComponent('Add something to your cart first.'));
  const v = await validateCoupon(pool, req.body.code, cart.total, false);
  if (v.error) return res.redirect('/cart?coupon=' + encodeURIComponent(v.error));
  req.session.couponCode = v.coupon.code;
  res.redirect('/cart?coupon=applied');
});

app.get('/admin/coupons', requireAdmin, async (req, res) => {
  const { rows: coupons } = await pool.query('SELECT * FROM coupons ORDER BY created_at DESC LIMIT 200');
  res.render('admin-coupons', { coupons, error: req.query.error || null, notice: req.query.notice || null });
});
app.post('/admin/coupons', requireAdmin, async (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 40);
  const kind = req.body.kind === 'fixed' ? 'fixed' : 'percent';
  const rawValue = parseFloat(req.body.value);
  const value = kind === 'percent' ? Math.round(rawValue) : Math.round(rawValue * 100);
  const minCents = Math.min(100000000, Math.max(0, Math.round((parseFloat(req.body.min_amount) || 0) * 100)));
  const maxUses = Math.min(1000000, Math.max(0, parseInt(req.body.max_uses, 10) || 0));
  const expires = String(req.body.expires_at || '').trim();
  const expiresDate = expires ? new Date(expires + 'T23:59:59') : null;
  if (!code || !(value > 0) || (kind === 'percent' && value > 100) ||
      (kind === 'fixed' && value > 100000000) ||
      (expiresDate && isNaN(expiresDate.getTime()))) {
    return res.redirect('/admin/coupons?error=' + encodeURIComponent('Enter a code, a valid value (percent 1-100, or a GHS amount), and a valid expiry date.'));
  }
  try {
    await pool.query(
      `INSERT INTO coupons (code, kind, value, active, min_cents, expires_at, max_uses)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [code, kind, value, req.body.active !== 'off', minCents,
       expiresDate,
       Number.isInteger(maxUses) && maxUses > 0 ? maxUses : null]);
  } catch (e) {
    return res.redirect('/admin/coupons?error=' + encodeURIComponent('That code already exists.'));
  }
  res.redirect('/admin/coupons?notice=created');
});
app.post('/admin/coupons/:id/toggle', requireAdmin, async (req, res) => {
  await pool.query('UPDATE coupons SET active = NOT active WHERE id = $1', [parseInt(req.params.id, 10)]);
  res.redirect('/admin/coupons?notice=updated');
});
app.post('/admin/coupons/:id/delete', requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM coupons WHERE id = $1', [parseInt(req.params.id, 10)]);
  res.redirect('/admin/coupons?notice=deleted');
});

app.get('/track-order', (req, res) => res.render('track-order', { result: null, error: null, values: {} }));
app.post('/track-order', authRateLimit, async (req, res) => {
  const orderId = parseInt(String(req.body.order_id || '').replace(/[^0-9]/g, ''), 10);
  const identifier = String(req.body.identifier || '').trim();
  const values = { order_id: req.body.order_id || '', identifier };
  const fail = () => res.render('track-order', { result: null, values,
    error: 'We could not find an order matching that number and email/phone. Please check and try again.' });
  if (!Number.isInteger(orderId) || orderId > 2147483647 || !identifier) return fail();
  const { rows } = await pool.query(
    `SELECT o.*, u.email AS user_email, u.phone AS user_phone FROM orders o
     LEFT JOIN users u ON u.id = o.user_id WHERE o.id = $1`, [orderId]);
  const order = rows[0];
  if (!order) return fail();
  const digits = (v) => String(v || '').replace(/\D/g, '');
  const idDigits = digits(identifier);
  const emailMatch = order.user_email && identifier.toLowerCase() === order.user_email.toLowerCase();
  const phoneMatch = idDigits.length >= 9 && [order.user_phone, order.shipping_phone]
    .some((ph) => { const d = digits(ph); return d && (d === idDigits || d.endsWith(idDigits.slice(-9))); });
  if (!emailMatch && !phoneMatch) return fail();
  const { rows: items } = await pool.query(
    'SELECT name, price_cents, qty, selected_option FROM order_items WHERE order_id = $1', [orderId]);
  res.render('track-order', { result: { order, items }, error: null, values });
});

app.post('/newsletter', authRateLimit, async (req, res) => {
  const email = normalizeEmail(req.body.email);
  const back = safeReturnTo(req.body.returnTo, '/');
  if (!email || email.length > 254 || !looksLikeEmail(email)) {
    return res.redirect(back + (back.includes('?') ? '&' : '?') + 'newsletter=invalid');
  }
  await pool.query(
    'INSERT INTO newsletter_subscribers (email) VALUES ($1) ON CONFLICT (email) DO NOTHING', [email]);
  res.redirect(back + (back.includes('?') ? '&' : '?') + 'newsletter=joined');
});
app.get('/admin/newsletter', requireAdmin, async (req, res) => {
  const { rows: subscribers } = await pool.query(
    'SELECT * FROM newsletter_subscribers ORDER BY created_at DESC LIMIT 500');
  res.render('admin-newsletter', { subscribers });
});

// ---- errors & start ----------------------------------------------------------
app.use((req, res) => {
  res.status(404);
  try {
    res.render('error', { code: 404, message: 'Sorry, that page does not exist.' });
  } catch (e) { res.send('Page not found.'); }
});
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).send('That file is too large (10MB max). Please go back and try a smaller photo or file.');
  }
  if (err && err.name === 'MulterError') {
    return res.status(400).send('Upload problem. Please go back and try again.');
  }
  console.error(err);
  res.status(500);
  try {
    res.render('error', { code: 500, message: 'Something went wrong on our side. Please try again in a moment.' });
  } catch (e) { res.send('Something went wrong. Please try again.'); }
});


// Auto-cancel unpaid orders after 24 hours (owner's instruction
// 2026-12-20): returns stock, restores coupon use, notifies customer.
async function autoCancelUnpaidOrders() {
  const client = await pool.connect().catch(() => null);
  if (!client) return;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [740999]);
    const { rows: stale } = await client.query(
      `SELECT * FROM orders
       WHERE payment_status IN ('unpaid','failed')
         AND status IN ('pending','accepted')
         AND created_at < now() - INTERVAL '24 hours'
       ORDER BY id LIMIT 100 FOR UPDATE`);
    for (const order of stale) {
      const { rows: items } = await client.query(
        'SELECT product_id, qty FROM order_items WHERE order_id = $1', [order.id]);
      for (const item of items) {
        if (item.product_id) {
          await client.query('UPDATE products SET stock = stock + $1 WHERE id = $2', [item.qty, item.product_id]);
        }
      }
      await restoreCouponUse(client, order);
      await client.query("UPDATE orders SET status = 'cancelled' WHERE id = $1", [order.id]);
    }
    await client.query('COMMIT');
    for (const order of stale) {
      if (order.user_id) {
        notifyUsers(null, [order.user_id],
          `Order #${order.id} cancelled`,
          `Your order #${order.id} was cancelled automatically because payment was not completed within 24 hours. You can place the order again any time.`,
          `/orders/${order.id}`);
      }
    }
    if (stale.length) console.log(`Auto-cancelled ${stale.length} unpaid order(s) older than 24h.`);
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Auto-cancel unpaid orders failed:', e.message);
  } finally {
    client.release();
  }
}

initDb()
  .then(() => {
    console.log(`Photo storage: ${cloudinary.isConfigured() ? 'Cloudinary (durable)' : 'local disk (ephemeral on Render free tier — set CLOUDINARY_* for durable photos)'}`);
    app.listen(PORT, () => console.log(`Barre 74 E-Shop ERP listening on port ${PORT}`));
    setTimeout(autoCancelUnpaidOrders, 60 * 1000).unref();
    setInterval(autoCancelUnpaidOrders, 15 * 60 * 1000).unref();
    // Keep-alive: Render's free plan sleeps after ~15 minutes without
    // visitors, and the wake-up wait can fail on phones. Pinging our own
    // public URL every 10 minutes keeps the shop awake. Kyle approved
    // this on 2026-12-12; remove this block to let it sleep again.
    const publicUrl = process.env.RENDER_EXTERNAL_URL;
    if (publicUrl && typeof fetch === 'function') {
      setInterval(() => {
        fetch(publicUrl).catch(() => {});
      }, 10 * 60 * 1000).unref();
    }
  })
  .catch((err) => {
    console.error('Failed to start:', err);
    process.exit(1);
  });
