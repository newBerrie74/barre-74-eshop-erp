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

## Tech

Node.js + Express, server-rendered pages (EJS), Postgres for all data
(`DATABASE_URL`). Passwords are hashed with bcrypt; sessions use secure
cookies. There is no SQLite anywhere — Render's free filesystem is
ephemeral, so accounts and orders must live in Postgres to survive
restarts.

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
  size for getting started; Render's free databases currently expire after
  90 days, so upgrade the database plan before then if the shop is live.
- Nothing is seeded into the production database. The shop starts empty.

## First-run steps (after deploy)

1. Open the shop URL and **create the first account** — it becomes the
   **admin** automatically.
2. Log in, go to **Inventory**, and add your real products (name, price,
   stock, low-stock level).
3. In **Settings**, set the shop name, tagline, currency and accent colour.
4. Share the shop URL with customers — they click **Create account**,
   then shop and place orders.
5. To give someone staff access: **Users → change their role** to agent
   or admin.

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
  tickets, settings, assistant API)
- `db.js` — Postgres pool, schema, settings
- `lib/ai.js` — rule-based assistant + draft replies (no external key)
- `views/` — EJS pages; `public/style.css` — styling
- `scripts/seed.js` — optional sample products (manual only)
- `render.yaml` — Render Blueprint (web service + Postgres)
