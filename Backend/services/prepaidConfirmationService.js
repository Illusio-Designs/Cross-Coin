'use strict';

const { randomUUID } = require('node:crypto');
const { logger } = require('../config/logging.js');
const store = require('./prepaidRecoveryStore.js');

async function enqueue(order, transaction) {
  await store.query(`INSERT IGNORE INTO prepaid_order_confirmations (order_id, next_at)
    VALUES (:orderId, UTC_TIMESTAMP())`, { orderId: order.id }, { transaction });
  order._queuedPaymentConfirmation = true;
}

async function sendNext(orderId = null) {
  await store.ensureSchema();
  const lease = randomUUID();
  await store.query(`UPDATE prepaid_order_confirmations
    SET lease = :lease, lease_until = UTC_TIMESTAMP() + INTERVAL 5 MINUTE
    WHERE state = 'pending' AND next_at <= UTC_TIMESTAMP()
      AND (lease_until IS NULL OR lease_until <= UTC_TIMESTAMP())
      AND (:orderId IS NULL OR order_id = :orderId)
    ORDER BY next_at, order_id LIMIT 1`, { lease, orderId });
  const [job] = await store.rows('SELECT * FROM prepaid_order_confirmations WHERE lease = :lease', { lease });
  if (!job) return null;

  let state;
  let reason = null;
  try {
    const { Order } = require('../model/orderModel.js');
    const { ShippingAddress } = require('../model/shippingAddressModel.js');
    const order = await Order.findByPk(job.order_id);
    if (!order || order.payment_status !== 'paid' || ['cancelled', 'order cancelled'].includes(order.status)) {
      state = 'skipped';
    } else {
      const address = await ShippingAddress.findByPk(order.shipping_address_id);
      if (!address?.phone) throw new Error('The saved shipping address has no phone number.');
      const result = await require('./whatsappService.js').sendOrderConfirmation(address.phone, {
        name: (address.full_name || '').split(' ')[0] || 'there',
        orderNumber: order.order_number,
        total: Number(order.final_amount).toFixed(2),
      }, order.brand_id);
      if (!result?.skipped && !result?.messages?.[0]?.id) throw new Error('WhatsApp did not return a message ID.');
      state = result?.skipped ? 'skipped' : 'sent';
    }
  } catch (error) {
    state = Number(job.attempts) >= 7 ? 'failed' : 'pending';
    reason = String(error.code || 'WhatsApp confirmation unavailable');
    logger.warn(`[prepaid-confirmation] Order #${job.order_id}: ${reason}`);
  }

  const minutes = Math.min(30, 2 ** Math.min(5, Number(job.attempts)));
  await store.query(`UPDATE prepaid_order_confirmations
    SET state = :state, attempts = attempts + 1, reason = :reason, lease = NULL, lease_until = NULL,
        next_at = TIMESTAMPADD(MINUTE, :minutes, UTC_TIMESTAMP())
    WHERE order_id = :id AND lease = :lease`, { id: job.order_id, state, reason, lease, minutes });
  return { state, orderId: job.order_id };
}

function sendSoon(orderId) {
  setImmediate(() => sendNext(orderId).catch(error =>
    logger.warn(`[prepaid-confirmation] Could not process order #${orderId}: ${error.message}`)));
}

async function run() {
  const results = await Promise.all(Array.from({ length: 8 }, () => sendNext()));
  const processed = results.filter(Boolean);
  const errors = processed.filter(result => result.state === 'failed');
  return {
    status: errors.length ? 'partial' : 'ok',
    summary: `${processed.filter(result => result.state === 'sent').length} sent · ${processed.length} checked`,
    error: errors.length ? errors.map(result => `Unable to confirm order #${result.orderId} on WhatsApp`).join('\n') : null,
  };
}

module.exports = { enqueue, sendSoon, run };
