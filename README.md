# Barre 74 E-Shop ERP

A web-based ERP for the Barre 74 E-Shop. Customers create accounts and shop in
the browser; the shop owner manages orders, inventory, users and support
tickets from a host dashboard.

## Features

- **Accounts & roles** — customers create an account and log in. The very
  first account created on a fresh database becomes **admin**. Admins can
  promote users to **agent** (orders + tickets) or **admin** (everything).
- **Host dashboard** — revenue, pending/accepted order counts, low-stock
  warnings, open ticket totals, recent orders.
- **Shop** — customers browse products and place orders against live stock;
  stock drops when an order is placed.
- **Order management** — accept, edit (status, customer name, quantities —
  stock adjusts automatically) and delete orders; deleting or cancelling an
  order returns its stock.
- **Inventory** — add/edit/delete products, one-tap restock (+10), low-stock
  warnings.
- **Customer service** — support tickets with agent assignment and statuses,
  plus a rule-based **AI assistant** that answers from the live product
  catalog and order statuses (no external AI key needed), and **AI-drafted
  replies** for staff.
- **Customizable UI** — shop name, tagline, currency, accent colour and an
  announcement banner, all editable in Settings (admin).
- **Payments (Paystack)** — customers pay unpaid orders with Ghana mobile
  money (MTN MoMo, Vodafone Cash, AirtelTigo Money) or a bank debit card
  on Paystack's hosted checkout. Orders show `unpaid` / `paid` /
  `failed`; an order is marked paid only after server-side verification.
  See "Payments with Paystack" below.

## Tech

Node.js + Express, server-rendered pages (EJS), Postgres for all data
(`DATABASE_URL`). Passwords are hashed with bcrypt; sessions use secure
cookies. There is no SQLite anywhere — Render's free filesystem is
ephemeral, so accounts and orders must live in Postgres to survive
restarts.

## Payments with Paystack (Ghana mobile money + bank cards)

Customers pay on Paystack's hosted checkout page with **MTN MoMo,
Vodafone Cash, AirtelTigo Money or a Ghana bank debit card**. No card or
MoMo PIN data ever touches this server — Paystack collects it and sends
the customer back here. An order is marked **paid** only after this
server verifies the transaction with Paystack and the amount matches the
order total exactly.

- **Currency:** payments are charged in **GHS**. Set the shop currency to
  `GHS` in **Settings** so prices show in cedis. Amounts are stored in
  cents, which for GHS is pesewas (1 cedi = 100 pesewas), so the order
  total goes to Paystack unchanged.
- **Paying:** on **My Orders** or an order page, an unpaid order shows a
  **Pay now** button. Checkout directs the customer to pay online (MoMo, card, or bank
  transfer) — payment is completed online before delivery, and the host
  can still accept, edit or cancel an unpaid order.
- **Payment status:** every order carries `unpaid`, `paid` or `failed`,
  shown on the host dashboard (paid/unpaid counts and paid revenue), the
  admin order list and detail pages, and the customer's My Orders page.
  A failed payment leaves the order unpaid and the customer can retry.

### Enable payments (owner steps)

1. **Sign up at Paystack** — https://dashboard.paystack.com — and
   complete the business profile for Ghana. In **Test Mode**, open
   **Settings → API Keys & Webhooks** and copy the **Test Secret Key**
   (`sk_test_...`).
2. **Set the key on Render** — open the web service in the Render
   Dashboard → **Environment** → add `PAYSTACK_SECRET_KEY` with the test
   key, then save (the service redeploys). For local testing, put the
   same key in `.env`.
3. **Set the shop currency to GHS** in the shop's **Settings** page.
4. **Webhook (optional but recommended)** — in the same Paystack
   settings page, set the **Webhook URL** to
   `https://<your-render-service-url>/payment/webhook` and copy the
   **webhook signing secret** into the `PAYSTACK_WEBHOOK_SECRET`
   environment variable on Render. The webhook marks orders paid even if
   the customer closes the browser before the redirect back. Without it,
   payment is confirmed from the redirect callback alone. If no webhook
   secret is set, the secret key is used to verify webhook signatures.
5. **Test it** — in test mode, pay with Paystack's test card
   `4084084084084081` (any future expiry, CVV `408`) or test mobile
   money through the simulated MoMo prompt on the checkout page. Confirm
   the order shows **paid** on the dashboard.
6. **Go live** — switch Paystack to **Live Mode**, copy the **Live
   Secret Key** (`sk_live_...`), replace `PAYSTACK_SECRET_KEY` on Render,
   and update the webhook URL/secret from the live settings page if you
   use webhooks. Never paste a live key into chat, a file, or git.

### How it works (technical)

- `POST /orders/:id/pay` — initializes a Paystack transaction
  (`POST https://api.paystack.co/transaction/initialize`, amount in
  pesewas, `currency: GHS`, `channels: ["card", "mobile_money"]`) and
  redirects the customer to `authorization_url`.
- `GET /payment/callback?reference=...` — Paystack redirects here after
  checkout; the server verifies the transaction
  (`GET https://api.paystack.co/transaction/verify/:reference`) and
  marks the order paid only when `data.status` is `success`, the
  currency is GHS and the amount matches the order total.
- `POST /payment/webhook` — Paystack sends `charge.success` events;
  the `x-paystack-signature` header (HMAC-SHA512 of the raw body) is
  verified before the order is marked paid.
- Configuration is only through environment variables
  (`PAYSTACK_SECRET_KEY`, `PAYSTACK_WEBHOOK_SECRET`). No keys are
  hardcoded or committed.

## Deploy on Render (free tier)

1. Push this folder to a Git repository (GitHub/GitLab/Bitbucket).
2. In the Render Dashboard: **New → Blueprint**, connect the repo, and
   confirm. Render creates:
   - the **barre-74-eshop-erp** web service (free), and
   - the **barre74-db** Postgres database (free), wired in as `DATABASE_URL`.
   - `SESSION_SECRET` is generated automatically.
3. Wait for the first deploy to finish, then open the service URL.

Notes:

- Render's free web service sleeps after inactivity and can take ~30–60
  seconds to wake on the first visit. The free Postgres plan is the right
  size for getting started; the free database created for this shop
  expires 2027-01-09 (about 30 days after creation), so upgrade the
  database plan before then if the shop is live.
- Nothing is seeded into the production database. The shop starts empty.

## First-run steps (after deploy)

1. Open the shop URL and **create the first account** — it becomes the
   **admin** automatically.
2. Log in, go to **Inventory**, and add your real products (name, price,
   stock, low-stock level). For each product you can pick a photo straight
   from your phone or laptop ("Photo from your device") or paste an image
   URL instead. Photos must be JPG, PNG, WebP or GIF and under 10MB each.
   Photos are shrunk in your browser before upload (at most 1600px,
   JPEG), so several large phone photos send quickly instead of stalling.
   You can also add up to 8 extra photos per product ("More photos") — for example
   different colours — and customers can browse them on the product page.
   **Durable photos:** by default uploads are stored on the server's disk,
   and on Render's free tier they are lost when the service redeploys or
   restarts. To make photos survive redeploys, create a free account at
   [Cloudinary](https://cloudinary.com) (free tier: 25 GB storage), open
   Dashboard → API Keys, and set three environment variables on the Render
   service (Dashboard → Environment): `CLOUDINARY_CLOUD_NAME`,
   `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`. Then redeploy — new
   uploads go to Cloudinary automatically, and the Inventory page will
   confirm "Photos are stored in the cloud". No code change is needed.
3. In **Settings**, set the shop name, tagline, currency and accent colour.
4. Share the shop URL with customers — they click **Create account**,
   then shop and place orders.
5. To give someone staff access: **Users → change their role** to agent
   or admin.

## Accounts: email or phone, confirmation codes

Customers register with an **email or a phone number** (one is enough)
and a password they type twice to confirm. Password fields have a
Show/Hide button. Passwords are hashed with **bcrypt** (salted and
deliberately slow — the standard for passwords; a fast hash like plain
SHA-256 would let attackers guess billions of passwords per second if
the database ever leaked). Confirmation codes are stored as SHA-256
hashes, which is the right tool for short-lived codes.

**Confirmation codes** (verify the email/phone at sign-up, and log in
with a code instead of a password) switch on per channel when you set
the sending keys in Render (Dashboard → Environment), then redeploy:

- **Email codes (free):** use Gmail with an app password — Google
  Account → Security → 2-Step Verification → App passwords — then set
  `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_USER` (your Gmail
  address), `SMTP_PASS` (the 16-character app password). Codes are sent
  from your Gmail.
- **SMS codes (paid):** create a [Twilio](https://www.twilio.com)
  account, buy a number, and set `TWILIO_ACCOUNT_SID`,
  `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` (your Twilio number). Twilio
  charges per SMS (a few US cents to Ghana).

Until a channel's keys are set, that channel's accounts are created
verified and code login stays hidden, so the shop keeps working.
Codes are 6 digits, expire in 10 minutes, allow 5 tries, and a new
code can be requested once a minute.

## Optional sample products (local / testing only)

```sh
npm run seed
```

Adds three clearly-labelled sample products, and only if the products
table is empty. It never runs automatically.

## Run locally

```sh
# needs a local Postgres database
cp .env.example .env   # then edit DATABASE_URL
npm install
npm start              # http://localhost:3000
```

## Files

- `server.js` — the whole app (routes, auth, shop, orders, inventory,
  tickets, settings, assistant API, Paystack payments)
- `db.js` — Postgres pool, schema, settings
- `lib/ai.js` — rule-based assistant + draft replies (no external key)
- `lib/paystack.js` — Paystack initialize / verify / webhook signature
- `views/` — EJS pages; `public/style.css` — styling
- `scripts/seed.js` — optional sample products (manual only)
- `render.yaml` — Render Blueprint (web service + Postgres)
