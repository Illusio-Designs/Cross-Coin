const { randomUUID } = require('crypto');
const { QueryTypes } = require('sequelize');
const { sequelize } = require('../config/db.js');
const { logger } = require('../config/logging.js');

const REVIEW_MESSAGE = 'iThink did not confirm an AWB. Check the order in iThink before booking again.';
let schema;

// These writes commit independently of the order transaction. An external AWB
// must survive a rollback or a worker restart while the order is being saved.
const query = (sql, replacements = [], type) => sequelize.query(sql, { replacements, type, transaction: null });

function ensureSchema() {
  schema ||= query(`CREATE TABLE IF NOT EXISTS forward_booking_attempts (
    order_id INT PRIMARY KEY, token CHAR(36) NOT NULL,
    state VARCHAR(12) NOT NULL, booking_date CHAR(10) NOT NULL,
    started_at DATETIME NOT NULL, result_json TEXT
  ) ENGINE=InnoDB`).catch((error) => {
    schema = null;
    throw error;
  });
  return schema;
}

// Warm up the table as soon as the module loads so concurrent first-booking
// calls never race against each other on table creation.
setImmediate(() => ensureSchema().catch(() => {}));

async function getAttempt(orderId) {
  await ensureSchema();
  const [attempt] = await query(`SELECT token, state, booking_date, result_json,
    started_at > UTC_TIMESTAMP() - INTERVAL 5 MINUTE AS active
    FROM forward_booking_attempts WHERE order_id = ?`, [orderId], QueryTypes.SELECT);
  return attempt;
}

function formatBookingDate(date = new Date()) {
  const value = new Date(date);
  if (!Number.isFinite(value.getTime())) return null;
  const pad = (part) => String(part).padStart(2, '0');
  return `${pad(value.getDate())}-${pad(value.getMonth() + 1)}-${value.getFullYear()}`;
}

function hasConfirmedAwb(result) {
  return result?.success === true && !result.requiresReview && Boolean(String(result.waybill ?? '').trim());
}

async function rememberBooking(orderId, token, result) {
  const { orderId: providerOrderId, waybill, routeCode, courierId, courierName, labelUrl } = result;
  const saved = { success: true, orderId: providerOrderId, waybill, routeCode, courierId, courierName, labelUrl };
  await query(`UPDATE forward_booking_attempts SET state = 'booked', result_json = ?
    WHERE order_id = ? AND token = ?`, [JSON.stringify(saved), orderId, token]);
  return saved;
}

async function removeAttempt(orderId, token) {
  await query('DELETE FROM forward_booking_attempts WHERE order_id = ? AND token = ?', [orderId, token]);
}

async function lookupShipment(order, provider, attempt) {
  if (typeof provider.findBookedShipment !== 'function') return null;
  const dates = attempt ? [attempt.booking_date] : [...new Set([
    formatBookingDate(), order.updatedAt ? formatBookingDate(order.updatedAt) : null,
    order.createdAt ? formatBookingDate(order.createdAt) : null,
  ].filter(Boolean))];
  for (const date of dates) {
    const result = await provider.findBookedShipment(order.order_number, date);
    if (hasConfirmedAwb(result)) {
      if (!attempt) {
        const token = await claimAttempt(order.id, date);
        if (!token) throw new Error('The booking attempt changed while checking iThink.');
        return rememberBooking(order.id, token, result);
      }
      return rememberBooking(order.id, attempt.token, result);
    }
  }
  return null;
}

async function claimAttempt(orderId, date) {
  const token = randomUUID();
  await query(`INSERT INTO forward_booking_attempts (order_id, token, state, booking_date, started_at)
    VALUES (?, ?, 'submitting', ?, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE order_id = order_id`, [orderId, token, date]);
  return (await getAttempt(orderId))?.token === token ? token : null;
}

async function getRecordedBookingWaybill(orderId) {
  const attempt = await getAttempt(orderId);
  return attempt?.state === 'booked' ? JSON.parse(attempt.result_json).waybill : null;
}

// The caller holds the order row lock while checking and finalizing an attempt.
async function bookForwardShipment(order, provider, payload, { checkOnly = false, reviewed = false, priorWarning = false } = {}) {
  const previous = await getAttempt(order.id);
  if (previous?.state === 'booked') return JSON.parse(previous.result_json);
  if (previous?.state === 'submitting' && Number(previous.active)) {
    return { success: false, requiresReview: true, message: `${REVIEW_MESSAGE} The previous request may still be processing. Check again in a few minutes.` };
  }
  if (previous || checkOnly || priorWarning) {
    const found = await lookupShipment(order, provider, previous);
    if (found) return found;
    if (checkOnly || !reviewed) return { success: false, requiresReview: true, message: REVIEW_MESSAGE };
    // Staff confirmed the current attempt has no shipment in iThink.
    if (previous) await removeAttempt(order.id, previous.token);
  }

  const date = formatBookingDate();
  const token = await claimAttempt(order.id, date);
  if (!token) {
    return { success: false, action: 'skipped', message: 'A booking request is already in progress.' };
  }

  let result;
  try {
    result = await provider.createOrUpdateForwardOrder({ ...payload, bookingDate: date });
  } catch (error) {
    logger.warn(`iThink booking response unavailable for ${order.order_number}: ${error.message}`);
  }
  if (hasConfirmedAwb(result)) {
    try {
      return await rememberBooking(order.id, token, result);
    } catch (error) {
      logger.error(`Failed to persist iThink AWB for ${order.order_number}: ${error.message}`);
      return { success: false, requiresReview: true, message: `iThink issued AWB ${result.waybill} but the booking could not be saved. Use Check iThink for AWB to verify it.` };
    }
  }
  if (result?.success === false && result.requiresReview === false) {
    await removeAttempt(order.id, token);
    return result;
  }

  // Persist uncertainty before doing any additional provider or order work.
  await query("UPDATE forward_booking_attempts SET state = 'uncertain' WHERE order_id = ? AND token = ?", [order.id, token]);
  // Structured ambiguous responses already checked iThink in the provider.
  if (!result) {
    const found = await lookupShipment(order, provider, { token, booking_date: date });
    if (found) return found;
  }
  return { success: false, requiresReview: true, message: result?.message || REVIEW_MESSAGE };
}

module.exports = { bookForwardShipment, getRecordedBookingWaybill, REVIEW_MESSAGE };
