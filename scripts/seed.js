// Optional seed script: adds a few clearly-labelled SAMPLE products.
// Only runs when explicitly invoked: `npm run seed`.
// It never runs on deploy or server start, and it does nothing if products
// already exist, so it cannot overwrite real shop data.
require('dotenv').config();
const { pool, initDb } = require('../db');

const SAMPLE_PRODUCTS = [
  {
    name: 'Sample — Yoga Mat',
    description: 'Sample product — replace with a real product.',
    price_cents: 4999,
    stock: 10,
    low_stock_threshold: 3,
  },
  {
    name: 'Sample — Resistance Band Set',
    description: 'Sample product — replace with a real product.',
    price_cents: 2999,
    stock: 15,
    low_stock_threshold: 5,
  },
  {
    name: 'Sample — Water Bottle 1L',
    description: 'Sample product — replace with a real product.',
    price_cents: 1999,
    stock: 4,
    low_stock_threshold: 5,
  },
];

async function main() {
  await initDb();
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM products');
  if (rows[0].n > 0) {
    console.log(`Products already exist (${rows[0].n}) — seed skipped.`);
    process.exit(0);
  }
  for (const p of SAMPLE_PRODUCTS) {
    await pool.query(
      'INSERT INTO products (name, description, price_cents, stock, low_stock_threshold) VALUES ($1,$2,$3,$4,$5)',
      [p.name, p.description, p.price_cents, p.stock, p.low_stock_threshold]
    );
  }
  console.log(`Seeded ${SAMPLE_PRODUCTS.length} sample products.`);
  process.exit(0);
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
