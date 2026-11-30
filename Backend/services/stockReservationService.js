'use strict';

/**
 * Stock Reservation Service
 * 
 * Redis-based temporary stock reservation for prepaid checkout.
 * Reserves stock while user completes payment (10 min TTL).
 * Prevents overselling without touching DB until payment confirmed.
 *
 * Redis Keys:
 *   stock:reservation:{reservation_id}  → JSON session (10 min TTL)
 *   stock:reserved:{variation_id}       → total reserved qty (no TTL, managed by service)
 *   checkout:rzp:{razorpay_order_id}    → reservation_id (15 min TTL, for webhook recovery)
 *
 * The session is also kept in MySQL (checkout_session_store, keyed by the
 * Razorpay order id, 7 days) so a payment captured after the Redis keys
 * expired — a late webhook, a slow verify, the nightly reconciliation — can
 * still create the order instead of leaving the customer charged with none.
 *   checkout_session_store (razorpay_order_id PK, reservation_id, brand_id,
 *                           session LONGTEXT, created_at) — created lazily.
 */

const crypto = require('crypto');
const { logger } = require('../config/logging.js');

const RESERVATION_TTL = 600;       // 10 minutes
const RETRY_EXTEND_TTL = 300;      // 5 extra minutes on retry
const RZP_MAP_TTL = 900;           // 15 minutes for razorpay→reservation mapping

const KEY_RESERVATION = (id) => `stock:reservation:${id}`;
const KEY_RESERVED_QTY = (varId) => `stock:reserved:${varId}`;
const KEY_RZP_MAP = (rzpOrderId) => `checkout:rzp:${rzpOrderId}`;

function generateReservationId() {
  return `res_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * Get Redis client (safe — returns null if Redis is down)
 */
function getRedis() {
  const redisService = require('./redisService.js');
  if (!redisService.isReady()) return null;
  return redisService;
}

/**
 * Get total reserved quantity for a variation across all active reservations.
 */
async function getReservedQty(variationId) {
  const redis = getRedis();
  if (!redis) return 0;
  const val = await redis.get(KEY_RESERVED_QTY(variationId));
  return parseInt(val) || 0;
}

/**
 * Get available stock = DB stock - reserved qty.
 */
async function getAvailableStock(variationId, dbStock) {
  const reserved = await getReservedQty(variationId);
  return Math.max(0, dbStock - reserved);
}

/**
 * Reserve stock for a checkout session.
 *
 * @param {number} userId
 * @param {Array} items - [{ variation_id, quantity, product_id, price, discount, subtotal }]
 * @param {object} sessionData - additional checkout data (address, totals, coupon, etc.)
 * @returns {{ reservationId, expiresIn }} or throws on insufficient stock
 */
async function reserveStock(userId, items, sessionData = {}) {
  const redis = getRedis();
  if (!redis) {
    throw new Error('Redis unavailable — cannot reserve stock. Please try again.');
  }

  const { ProductVariation } = require('../model/productVariationModel.js');
  const client = redis.getClient();

  const reservationId = generateReservationId();

  const requested = new Map();
  for (const { variation_id, quantity } of items) {
    const id = String(variation_id);
    requested.set(id, (requested.get(id) || 0) + Number(quantity));
  }
  const stock = [];
  for (const [id, quantity] of requested) {
    const variation = await ProductVariation.findByPk(id, {
      attributes: ['id', 'stock'],
    });
    if (!variation) throw new Error(`Variation ${id} not found`);
    stock.push({ id, quantity, stock: Number(variation.stock) || 0 });
  }

  // All stock checks passed — now atomically reserve using a Lua script
  // This prevents race conditions between check and increment
  const luaScript = `
    local items = cjson.decode(ARGV[1])
    for _, item in ipairs(items) do
      local key = "stock:reserved:" .. item.id
      local reserved = tonumber(redis.call("GET", key) or "0")
      if item.stock - reserved < item.quantity then return 0 end
    end
    for _, item in ipairs(items) do
      local key = "stock:reserved:" .. item.id
      redis.call("INCRBY", key, item.quantity)
    end
    redis.call("SET", KEYS[1], ARGV[2], "EX", ARGV[3])
    return 1
  `;

  // Store full checkout session
  const session = {
    reservation_id: reservationId,
    user_id: userId,
    items: items.map(i => ({
      product_id: i.product_id,
      variation_id: i.variation_id,
      quantity: i.quantity,
      price: i.price,
      discount: i.discount || 0,
      subtotal: i.subtotal,
    })),
    ...sessionData,
    created_at: new Date().toISOString(),
  };

  const reserved = await client.eval(luaScript, 1,
    KEY_RESERVATION(reservationId),
    JSON.stringify(stock),
    JSON.stringify(session),
    RESERVATION_TTL
  );
  if (Number(reserved) !== 1) throw new Error('Insufficient stock for one or more items.');

  logger.info(`[StockReservation] Reserved stock for user ${userId}, reservation: ${reservationId}`);

  return { reservationId, expiresIn: RESERVATION_TTL };
}

/**
 * Release a reservation — decrement reserved counters and delete session.
 */
async function releaseReservation(reservationId) {
  const redis = getRedis();
  if (!redis) return;

  const client = redis.getClient();
  const raw = await client.get(KEY_RESERVATION(reservationId));
  if (!raw) {
    logger.info(`[StockReservation] Reservation ${reservationId} already expired/released`);
    return;
  }

  const session = JSON.parse(raw);

  // Decrement reserved qty for each item
  for (const item of session.items) {
    await client.decrby(KEY_RESERVED_QTY(item.variation_id), item.quantity);
    // Floor at 0 — never go negative
    const current = parseInt(await client.get(KEY_RESERVED_QTY(item.variation_id))) || 0;
    if (current < 0) {
      await client.set(KEY_RESERVED_QTY(item.variation_id), '0');
    }
  }

  // Delete session key
  await client.del(KEY_RESERVATION(reservationId));

  // Clean up razorpay mapping if exists
  if (session.razorpay_order_id) {
    await client.del(KEY_RZP_MAP(session.razorpay_order_id));
  }

  logger.info(`[StockReservation] Released reservation ${reservationId}`);
}

/**
 * Get checkout session data for a reservation.
 * Returns null if expired.
 */
async function getReservation(reservationId) {
  const redis = getRedis();
  if (!redis) return null;

  const raw = await redis.get(KEY_RESERVATION(reservationId));
  if (!raw) return null;
  return JSON.parse(raw);
}

/**
 * Extend reservation TTL (used on payment retry).
 */
async function extendReservation(reservationId, extraSeconds = RETRY_EXTEND_TTL) {
  const redis = getRedis();
  if (!redis) return false;

  const client = redis.getClient();
  const exists = await client.exists(KEY_RESERVATION(reservationId));
  if (!exists) return false;

  const currentTTL = await client.ttl(KEY_RESERVATION(reservationId));
  const newTTL = Math.max(currentTTL, 0) + extraSeconds;
  await client.expire(KEY_RESERVATION(reservationId), newTTL);

  logger.info(`[StockReservation] Extended reservation ${reservationId} by ${extraSeconds}s (new TTL: ${newTTL}s)`);
  return true;
}

/**
 * Link a Razorpay order ID to a reservation (for webhook recovery).
 */
async function linkRazorpayOrder(razorpayOrderId, reservationId) {
  const redis = getRedis();
  if (!redis) throw new Error('Checkout session storage is unavailable.');

  const client = redis.getClient();
  const key = KEY_RESERVATION(reservationId);
  const raw = await client.get(key);
  if (!raw) throw new Error('Checkout session expired before payment opened. Please start again.');

  const session = JSON.parse(raw);
  session.razorpay_order_id = razorpayOrderId;
  // A gateway order can be returned to the browser only when we can recover
  // its checkout even if Redis expires or the customer closes the checkout.
  await persistSession(razorpayOrderId, session);

  const ttl = await client.ttl(key);
  await client.set(key, JSON.stringify(session), 'XX', 'EX', Math.max(ttl, 60));
  await client.set(KEY_RZP_MAP(razorpayOrderId), reservationId, 'EX', RZP_MAP_TTL);
}

// ── Durable copy of the session (MySQL) ────────────────────────────────────
const STORE_KEEP_DAYS = 7;
let storeSchema = null;
function ensureStore() {
  if (!storeSchema) {
    const { sequelize } = require('../config/db.js');
    storeSchema = sequelize.query(`CREATE TABLE IF NOT EXISTS checkout_session_store (
        razorpay_order_id VARCHAR(64) NOT NULL PRIMARY KEY,
        reservation_id VARCHAR(100) NOT NULL,
        brand_id INT NULL,
        session LONGTEXT NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_css_reservation (reservation_id),
        KEY idx_css_created (created_at)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`).catch((e) => { storeSchema = null; throw e; });
  }
  return storeSchema;
}

let lastPrune = 0;
async function persistSession(razorpayOrderId, session) {
  await ensureStore();
  const { sequelize } = require('../config/db.js');
  await sequelize.query(
    `INSERT INTO checkout_session_store (razorpay_order_id, reservation_id, brand_id, session, created_at)
     VALUES (?, ?, ?, ?, NOW())
     ON DUPLICATE KEY UPDATE session = VALUES(session), reservation_id = VALUES(reservation_id)`,
    { replacements: [razorpayOrderId, session.reservation_id, session.brand_id || null, JSON.stringify(session)] }
  );
  if (Date.now() - lastPrune > 6 * 3600 * 1000) {
    lastPrune = Date.now();
    await sequelize.query(`DELETE FROM checkout_session_store WHERE created_at < NOW() - INTERVAL ${STORE_KEEP_DAYS} DAY`)
      .catch((e) => logger.warn(`[StockReservation] Checkout session cleanup skipped: ${e.message}`));
  }
}

/** The durable copy, or null. */
async function getStoredSession(razorpayOrderId) {
  if (!razorpayOrderId) return null;
  try {
    await ensureStore();
    const { sequelize } = require('../config/db.js');
    const [rows] = await sequelize.query('SELECT session FROM checkout_session_store WHERE razorpay_order_id = ? LIMIT 1',
      { replacements: [razorpayOrderId] });
    return rows && rows[0] ? JSON.parse(rows[0].session) : null;
  } catch (e) {
    logger.warn(`[StockReservation] Durable session lookup failed for ${razorpayOrderId}: ${e.message}`);
    return null;
  }
}

/**
 * Find reservation by Razorpay order ID (webhook recovery). Falls back to the
 * durable MySQL copy once the Redis keys have expired.
 */
async function getReservationByRazorpayOrder(razorpayOrderId) {
  if (!razorpayOrderId) return null;
  const redis = getRedis();
  if (redis) {
    try {
      const reservationId = await redis.get(KEY_RZP_MAP(razorpayOrderId));
      if (reservationId) {
        const live = await getReservation(reservationId);
        if (live?.razorpay_order_id === razorpayOrderId) return live;
      }
    } catch (error) {
      logger.warn(`[StockReservation] Redis checkout lookup failed for ${razorpayOrderId}: ${error.message}`);
    }
  }
  return getStoredSession(razorpayOrderId);
}

/**
 * Cleanup: scan for leaked reserved counters.
 * Called by cron every 2 minutes.
 *
 * Approach: scan all stock:reserved:* keys, for each check if any
 * active reservation references that variation. If total from active
 * reservations < counter value, correct it.
 */
async function cleanupLeakedReservations() {
  const redis = getRedis();
  if (!redis) return { corrected: 0 };

  const client = redis.getClient();
  let corrected = 0;

  // Get all reserved qty keys
  const reservedKeys = [];
  let cursor = '0';
  do {
    const [newCursor, keys] = await client.scan(cursor, 'MATCH', 'stock:reserved:*', 'COUNT', 100);
    cursor = newCursor;
    reservedKeys.push(...keys);
  } while (cursor !== '0');

  if (reservedKeys.length === 0) return { corrected: 0 };

  // Get all active reservation sessions
  const reservationKeys = [];
  cursor = '0';
  do {
    const [newCursor, keys] = await client.scan(cursor, 'MATCH', 'stock:reservation:*', 'COUNT', 100);
    cursor = newCursor;
    reservationKeys.push(...keys);
  } while (cursor !== '0');

  // Build actual reserved qty per variation from active sessions
  const actualReserved = {};
  for (const key of reservationKeys) {
    const raw = await client.get(key);
    if (!raw) continue;
    try {
      const session = JSON.parse(raw);
      for (const item of session.items) {
        const varId = String(item.variation_id);
        actualReserved[varId] = (actualReserved[varId] || 0) + item.quantity;
      }
    } catch (e) {
      logger.warn(`[StockReservation] Corrupt session key: ${key}`);
    }
  }

  // Compare and correct
  for (const key of reservedKeys) {
    const varId = key.replace('stock:reserved:', '');
    const storedQty = parseInt(await client.get(key)) || 0;
    const actualQty = actualReserved[varId] || 0;

    if (storedQty !== actualQty) {
      if (actualQty === 0) {
        await client.del(key);
      } else {
        await client.set(key, String(actualQty));
      }
      corrected++;
      logger.info(`[StockReservation] Corrected reserved qty for variation ${varId}: ${storedQty} → ${actualQty}`);
    }
  }

  return { corrected, checked: reservedKeys.length };
}

module.exports = {
  reserveStock,
  releaseReservation,
  getReservation,
  extendReservation,
  getReservedQty,
  getAvailableStock,
  linkRazorpayOrder,
  getReservationByRazorpayOrder,
  getStoredSession,
  cleanupLeakedReservations,
  RESERVATION_TTL,
  RETRY_EXTEND_TTL,
};
