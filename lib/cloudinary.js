// Durable product-photo storage with Cloudinary (free tier).
// When the three CLOUDINARY_* variables are set, uploaded photos go to
// Cloudinary and survive Render redeploys and restarts. When they are not
// set, the app falls back to local disk (public/uploads), which on Render's
// free tier is ephemeral — photos are lost on redeploy/restart.
//
// Config (environment variables only, never hardcoded):
//   CLOUDINARY_CLOUD_NAME   Cloudinary cloud name
//   CLOUDINARY_API_KEY      Cloudinary API key
//   CLOUDINARY_API_SECRET   Cloudinary API secret
// Docs: https://cloudinary.com/documentation/node_integration
const cloudinary = require('cloudinary').v2;

const FOLDER = 'barre-74-eshop';

function isConfigured() {
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
    process.env.CLOUDINARY_API_KEY &&
    process.env.CLOUDINARY_API_SECRET
  );
}

function configure() {
  if (!isConfigured()) return false;
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
  return true;
}

// Upload a file from disk (multer disk storage) to Cloudinary.
// Returns { ok: true, url } or { ok: false, error }.
function uploadFile(filePath) {
  if (!isConfigured()) {
    return Promise.resolve({ ok: false, error: 'Cloudinary is not configured.' });
  }
  configure();
  return new Promise((resolve) => {
    cloudinary.uploader.upload(
      filePath,
      { folder: FOLDER, resource_type: 'image' },
      (err, result) => {
        if (err || !result || !result.secure_url) {
          // Log the detail server-side only: Cloudinary error messages can
          // echo the configured api_key, which must never reach the page.
          console.error('Cloudinary upload failed:', (err && err.message) || 'no result');
          resolve({ ok: false, error: 'The photo could not be uploaded to cloud storage. Check the Cloudinary settings and try again.' });
        } else {
          resolve({ ok: true, url: result.secure_url });
        }
      }
    );
  });
}

// Extract the Cloudinary public_id from a secure_url so the image can be
// deleted later. Returns null for non-Cloudinary URLs.
// Example: https://res.cloudinary.com/demo/image/upload/v123/barre-74-eshop/abc.jpg
//   -> 'barre-74-eshop/abc'
function publicIdFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  const m = /\/(?:image|raw)\/(?:upload|authenticated)\//.exec(url);
  if (!m) return null;
  let rest = url.slice(m.index + m[0].length);
  rest = rest.replace(/^v\d+\//, ''); // strip the version segment
  rest = rest.replace(/\.[^.]+$/, ''); // strip the file extension
  return rest || null;
}

// Signed delivery URL for an authenticated attachment (server-side only;
// the browser only ever sees the shop's own attachment proxy route).
function signedAttachmentUrl(url, isImage) {
  const publicId = publicIdFromUrl(url);
  if (!publicId || !isConfigured()) return null;
  configure();
  const ext = (String(url).match(/\.([a-z0-9]+)(?:\?.*)?$/i) || [])[1] || '';
  return cloudinary.url(publicId, {
    type: 'authenticated',
    resource_type: isImage ? 'image' : 'raw',
    sign_url: true,
    secure: true,
    format: ext || undefined,
  });
}

// Best-effort delete of a Cloudinary image. Never throws.
async function deleteByUrl(url) {
  const publicId = publicIdFromUrl(url);
  if (!publicId || !isConfigured()) return false;
  configure();
  try {
    await cloudinary.uploader.destroy(publicId, { resource_type: 'image' });
    return true;
  } catch (e) {
    return false;
  }
}

function isCloudinaryUrl(url) {
  return Boolean(url && typeof url === 'string' && url.includes('res.cloudinary.com/'));
}

// Upload a support-ticket attachment. Images go as image resources;
// PDFs/documents go as raw so Cloudinary delivers them (image-type PDFs
// are blocked by default on free accounts).
function uploadAttachment(filePath, isImage) {
  if (!isConfigured()) {
    return Promise.resolve({ ok: false, error: 'Cloudinary is not configured.' });
  }
  configure();
  return new Promise((resolve) => {
    cloudinary.uploader.upload(
      filePath,
      // Authenticated delivery: the URL alone is not enough to fetch it;
      // the shop proxies downloads through its authorized route.
      { folder: FOLDER + '/support', resource_type: isImage ? 'image' : 'raw', type: 'authenticated' },
      (err, result) => {
        if (err || !result || !result.secure_url) {
          console.error('Cloudinary attachment upload failed:', (err && err.message) || 'no result');
          resolve({ ok: false, error: 'The attachment could not be uploaded to cloud storage. Try again.' });
        } else {
          resolve({ ok: true, url: result.secure_url });
        }
      }
    );
  });
}

module.exports = {
  isConfigured,
  uploadFile,
  uploadAttachment,
  signedAttachmentUrl,
  deleteByUrl,
  isCloudinaryUrl,
  publicIdFromUrl,
};
