// Aduako — the shop chatbot. Rule-based assistant: answers from the LIVE product catalog and order
// statuses. No external AI key or network call is used.
const { pool, money } = require('../db');

/**
 * Answer a customer question using live data.
 * @param {string} rawMessage - the customer's message
 * @param {object} settings - shop settings (name, currency, ...)
 * @param {number|null} userId - the asking customer's id, for order lookups
 * @returns {Promise<string>} reply text
 */
async function assistantReply(rawMessage, settings, userId) {
  const msg = String(rawMessage || '').toLowerCase();
  const cur = settings.currency || 'GHS';
  const shop = settings.shop_name || 'our shop';

  // Order status: "order 12", "my order", "where is my order"
  const orderMatch = msg.match(/order\s*#?(\d+)/);
  if (orderMatch) {
    const id = parseInt(orderMatch[1], 10);
    const { rows } = await pool.query(
      'SELECT id, status, total_cents, created_at FROM orders WHERE id = $1 AND user_id = $2',
      [id, userId]
    );
    if (!rows.length) return `I couldn't find order #${id}. Double-check the number — you can see all your orders on your account page.`;
    const o = rows[0];
    return `Order #${o.id} is currently "${o.status}". Total: ${money(o.total_cents, cur)}. Placed on ${new Date(o.created_at).toLocaleDateString()}. If you need changes, open a support ticket and our team will help.`;
  }
  if (/my order|where.*order|order status|track/.test(msg) && userId) {
    const { rows } = await pool.query(
      'SELECT id, status, total_cents FROM orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 3',
      [userId]
    );
    if (!rows.length) return `You don't have any orders with us yet. Browse the shop and place your first order any time!`;
    return 'Your most recent orders:\n' + rows
      .map((o) => `#${o.id} — ${o.status} — ${money(o.total_cents, cur)}`)
      .join('\n');
  }

  // Product price / stock: match a product name (or part of it) in the message.
  const { rows: products } = await pool.query(
    'SELECT id, name, price_cents, stock FROM products ORDER BY name'
  );
  if (products.length) {
    const hit = products.find((p) => msg.includes(p.name.toLowerCase()));
    if (hit) {
      const stockText = hit.stock > 0
        ? `Yes — ${hit.stock} in stock.`
        : 'Sorry, it is currently out of stock.';
      return `${hit.name} costs ${money(hit.price_cents, cur)}. ${stockText}`;
    }
    if (/price|how much|cost/.test(msg)) {
      return 'Here are our products:\n' + products.slice(0, 20)
        .map((p) => `${p.name} — ${money(p.price_cents, cur)}${p.stock > 0 ? '' : ' (out of stock)'}`)
        .join('\n');
    }
    if (/in stock|available|do you have/.test(msg)) {
      const inStock = products.filter((p) => p.stock > 0);
      if (!inStock.length) return 'Everything is out of stock right now — please check back soon.';
      return 'In stock right now:\n' + inStock.slice(0, 20)
        .map((p) => `${p.name} — ${p.stock} left — ${money(p.price_cents, cur)}`)
        .join('\n');
    }
  } else {
    if (/price|product|stock|shop|buy/.test(msg)) {
      return `${shop} doesn't have any products listed yet. Please check back soon, or open a support ticket and we'll let you know when new stock arrives.`;
    }
  }

  // Hours / delivery / returns / contact fallbacks.
  if (/hour|open|close|when.*open/.test(msg)) {
    return `${shop} is an online shop, so you can browse and order any time. Orders are reviewed by our team during business hours.`;
  }
  if (/deliver|ship/.test(msg)) {
    return 'Delivery details are arranged with our team after you place an order. Open a support ticket if you need delivery to a specific address.';
  }
  if (/service|yuan|rmb|exchange|pay for me|supplier|import|master ?class|wholesale|pre-?order/.test(msg)) {
    return 'Our services: 1) Online retail sales here in the shop, 2) Pre-orders & wholesale, 3) GHS to Yuan (RMB) exchange, 4) Pay for Me — we pay your Chinese supplier for you, 5) Mini importation help and a master class. See the Services page, or message us on WhatsApp 437-269-5545 to start.';
  }
  if (/pay|payment|momo|card|bank/.test(msg)) {
    return 'You can pay online with MTN MoMo, Vodafone Cash, AirtelTigo Money, a bank debit card, or by bank transfer from your bank account. Payment is completed online before delivery. Open your order and tap "Pay now".';
  }
  if (/return|refund/.test(msg)) {
    return 'For returns or refunds, please open a support ticket with your order number and our team will help you.';
  }
  if (/human|agent|person|talk to someone/.test(msg)) {
    return 'Of course — open a support ticket on the Support page and one of our admins or agents will chat with you live there. You can also keep chatting with me here for product and order questions.';
  }
  if (/\b(hi|hello|hey)\b/.test(msg)) {
    return `Hello! I am Aduako, the ${shop} assistant. Ask me about a product's price or stock, or about an order — for example "How much is the Chica Tv?" or "Order #3 status".`;
  }

  return `I can help with product prices and stock, and order statuses. Try asking e.g. "What products do you have?", "Is [product] in stock?", or "What is the status of order #1?" — or open a support ticket for anything else.`;
}

/**
 * Draft a staff reply for a support ticket, from the ticket + live data.
 * @param {object} ticket - { id, subject }
 * @param {Array} messages - ticket messages, oldest first
 * @param {object} settings - shop settings
 * @returns {Promise<string>} draft reply text
 */
async function draftReply(ticket, messages, settings) {
  const cur = settings.currency || 'GHS';
  const shop = settings.shop_name || 'our shop';
  const text = `${ticket.subject} ${(messages || []).map((m) => m.body).join(' ')}`.toLowerCase();

  const orderMatch = text.match(/order\s*#?(\d+)/);
  if (orderMatch) {
    const { rows } = await pool.query(
      'SELECT id, status, total_cents FROM orders WHERE id = $1 AND user_id = $2',
      [parseInt(orderMatch[1], 10), ticket.user_id]
    );
    if (rows.length) {
      const o = rows[0];
      return `Hi, thanks for reaching out about order #${o.id}. I checked and your order is currently "${o.status}" (total ${money(o.total_cents, cur)}). ${o.status === 'pending' ? 'Our team is reviewing it and will update you as soon as it is accepted.' : ''} Let me know if there is anything else I can help with. — ${shop} support`;
    }
  }

  const { rows: products } = await pool.query('SELECT name, price_cents, stock FROM products');
  const hit = products.find((p) => text.includes(p.name.toLowerCase()));
  if (hit) {
    return `Hi, thanks for asking about the ${hit.name}. It costs ${money(hit.price_cents, cur)} and we currently have ${hit.stock} in stock. You can order it right from the shop page. Is there anything else I can help with? — ${shop} support`;
  }

  if (/return|refund/.test(text)) {
    return 'Hi, sorry to hear that. Could you share your order number and a photo of the item if possible? Once I have that I can start the return for you. — ' + shop + ' support';
  }
  if (/deliver|ship/.test(text)) {
    return 'Hi, thanks for your message. Could you confirm your delivery address and preferred day? I will check the delivery options for your order and get back to you shortly. — ' + shop + ' support';
  }

  return `Hi, thanks for contacting ${shop} support. I've received your message about "${ticket.subject}" and I'm looking into it now. I'll follow up here as soon as I have an update. — ${shop} support`;
}

module.exports = { assistantReply, draftReply };
