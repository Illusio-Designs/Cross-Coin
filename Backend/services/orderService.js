'use strict';

/**
 * Order Service — production-grade business logic.
 * Handles: state machine, row locking, idempotency, Shipping sync,
 * audit logs, COD fraud prevention, cancellation with stock rollback.
 */

const { hasInventoryHold } = require('../utils/orderInventory.js');
const { logger } = require('../config/logging.js');
const orderEmitter = require('./orderEvents.js');
const { committedTransaction } = require('../utils/committedTransaction.js');
const { paymentStatusAfterCancellation, assertPaymentCanConfirm } = require('./orderPaymentPolicy.js');

// ── State machine ─────────────────────────────────────────────────────────────

const ALLOWED_TRANSITIONS = {
  awaiting_confirmation: ['confirmed', 'cancelled'],
  pending:               ['awaiting_confirmation', 'confirmed', 'cancelled'],
  confirmed:             ['processing', 'cancelled'],
  processing:            ['confirmed', 'booked', 'cancelled'],
  booked:                ['pickup initiated', 'cancelled'],
  'pickup initiated':    ['manifested', 'cancelled'],
  manifested:            ['in transit'],
  'in transit':          ['shipped', 'out for delivery', 'undelivered', 'exception'],
  shipped:               ['out for delivery', 'delivered', 'undelivered', 'rto'],
  'out for delivery':    ['delivered', 'undelivered', 'rto'],
  undelivered:           ['rto', 'out for delivery'],
  delivered:             ['return_initiated'],
  return_initiated:      ['returned_rto', 'delivered'],
  rto:                   ['rto delivered'],
  'rto delivered':       [],
  returned_rto:          [],
  cancelled:             [],
  'order cancelled':     [],
  exception:             ['cancelled'],
};

const DISPATCHED_STATUSES = [
  'shipped', 'in transit', 'out for delivery', 'delivered',
  'return_initiated', 'returned_rto', 'rto', 'rto delivered',
];

function assertTransition(currentStatus, nextStatus) {
  const allowed = ALLOWED_TRANSITIONS[currentStatus] || [];
  if (!allowed.includes(nextStatus)) {
    throw new Error(`Cannot transition order from "${currentStatus}" to "${nextStatus}"`);
  }
}

function getRtoRiskLevel(score) {
  if (score <= 10) return 'LOW';
  if (score <= 20) return 'MEDIUM';
  return 'HIGH';
}

// ── Row lock helper ───────────────────────────────────────────────────────────

async function getOrderForUpdate(orderId, transaction) {
  const { Order } = require('../model/orderModel.js');
  const [rows] = await require('../config/db.js').sequelize.query(
    'SELECT * FROM orders WHERE id = ? FOR UPDATE',
    { replacements: [orderId], transaction, type: require('sequelize').QueryTypes.SELECT }
  );
  if (!rows) throw new Error('Order not found');
  return Order.build(rows, { isNewRecord: false, raw: true });
}

// ── Audit log ─────────────────────────────────────────────────────────────────

async function auditLog(orderId, action, performedBy, role, metadata = {}, transaction = null) {
  const { sequelize } = require('../config/db.js');
  await sequelize.query(`
    INSERT INTO order_audit_logs (order_id, action, performed_by, role, metadata, created_at)
    VALUES (?, ?, ?, ?, ?, NOW())
  `, {
    replacements: [orderId, action, performedBy, role, JSON.stringify(metadata)],
    transaction,
  });
}

// ── Confirm order (admin) ─────────────────────────────────────────────────────

async function confirmOrder(orderId, adminId) {
  const { Order } = require('../model/orderModel.js');
  const { OrderStatusHistory } = require('../model/orderStatusHistoryModel.js');
  const { sequelize } = require('../config/db.js');

  return committedTransaction(sequelize, async (t, afterCommit) => {
    // Row lock — prevents race condition if admin clicks confirm twice
    const [rows] = await sequelize.query(
      'SELECT * FROM orders WHERE id = ? FOR UPDATE',
      { replacements: [orderId], transaction: t }
    );
    if (!rows.length) throw new Error('Order not found');
    const order = await Order.findByPk(orderId, { transaction: t });

    const shortage = hasInventoryHold(order);
    if (!shortage) assertTransition(order.status, 'confirmed');
    assertPaymentCanConfirm(order);
    if (shortage) {
      const { OrderItem } = require('../model/orderItemModel.js');
      const { ProductVariation } = require('../model/productVariationModel.js');
      const items = await OrderItem.findAll({ where: { order_id: order.id }, order: [['variation_id', 'ASC'], ['id', 'ASC']], transaction: t });
      for (const item of items) {
        const missing = Number(item.quantity) - Number(item.stock_deducted_quantity ?? item.quantity);
        if (missing <= 0) continue;
        const variant = await ProductVariation.findByPk(item.variation_id, { transaction: t, lock: true });
        if (!variant || Number(variant.stock) < missing) {
          throw Object.assign(new Error('There is still insufficient stock to confirm this order.'), { status: 409 });
        }
        await variant.update({ stock: Number(variant.stock) - missing }, { transaction: t });
        await item.update({ stock_deducted_quantity: item.quantity }, { transaction: t });
      }
      afterCommit(`inventory for ${order.order_number}`, () => Promise.allSettled([
        require('./cacheManager.js').invalidate('product:*'), require('./cacheManager.js').invalidate('products:*'),
        ...[...new Set(items.map((item) => item.product_id))].map((id) => require('./customCheckoutService.js').pushProductAllBrands(id)),
      ]));
    }

    await order.update({ status: 'confirmed', ...(shortage ? { shipping_sync_error: null } : {}) }, { transaction: t });
    await OrderStatusHistory.create({
      order_id: order.id,
      status: 'confirmed',
      updated_by: adminId,
      notes: 'Order confirmed by admin',
    }, { transaction: t });

    await auditLog(order.id, 'confirm', adminId, 'admin', {}, t);

    // Emit events AFTER commit
    afterCommit(`confirm ${order.order_number}`, async () => {
      try { orderEmitter.emit('order.confirmed', order); } catch (e) { logger.warn('[orderService] order.confirmed emit failed:', e.message); }
      // Courier booking is done from the Dashboard; just log the sync state.
      const { OrderShipment } = require('../model/orderShipmentModel.js');

      try {
        const shipment = await OrderShipment.findOne({ where: { order_id: order.id } });
        if (shipment) {
          logger.info(`[orderService] Order ${order.order_number} already synced with ${shipment.provider}`);
        } else {
          logger.info(`[orderService] Order ${order.order_number} confirmed — awaiting courier booking.`);
        }
      } catch (e) {
        logger.warn('[orderService] Auto-sync logic failed:', e.message);
      }
    });

    return order;
  });
}

// ── Cancel order ──────────────────────────────────────────────────────────────

async function cancelOrder(orderId, { reason, cancelledBy, isAdmin = false }) {
  const { Order } = require('../model/orderModel.js');
  const { OrderItem } = require('../model/orderItemModel.js');
  const { OrderStatusHistory } = require('../model/orderStatusHistoryModel.js');
  const { ProductVariation } = require('../model/productVariationModel.js');
  const loyaltyService = require('./loyaltyService.js');
  const { sequelize } = require('../config/db.js');

  return committedTransaction(sequelize, async (t, afterCommit) => {
    // Row lock — prevents concurrent cancel + confirm race
    const [rows] = await sequelize.query(
      'SELECT * FROM orders WHERE id = ? FOR UPDATE',
      { replacements: [orderId], transaction: t }
    );
    if (!rows.length) throw new Error('Order not found');
    const order = await Order.findByPk(orderId, { transaction: t });

    if (DISPATCHED_STATUSES.includes(order.status)) {
      throw new Error(`Cannot cancel order in "${order.status}" status`);
    }

    const userAllowed = ['awaiting_confirmation', 'pending', 'confirmed', 'processing'];
    const adminAllowed = [...userAllowed, 'booked', ...(hasInventoryHold(order) ? ['exception'] : [])];
    const allowed = isAdmin ? adminAllowed : userAllowed;

    if (!allowed.includes(order.status)) {
      throw new Error(`Cannot cancel order in "${order.status}" status`);
    }

    // Restore stock
    const items = await OrderItem.findAll({ where: { order_id: order.id }, transaction: t });
    for (const item of items) {
      const deducted = Number(item.stock_deducted_quantity ?? item.quantity);
      if (item.variation_id && deducted > 0) {
        await ProductVariation.increment('stock', { by: deducted, where: { id: item.variation_id }, transaction: t });
      }
    }

    // Give the coupon use back — only if a usage row existed (usage is recorded
    // only when a discount applied), never below zero.
    await require('./couponRulesService.js').releaseCouponUse(order, t);

    // Refund loyalty points
    if (order.user_id) {
      await loyaltyService.refundPoints(order.user_id, order.id, order.brand_id || 1, { transaction: t });
    }

    const newPaymentStatus = paymentStatusAfterCancellation(order.payment_status);

    await order.update({ status: 'cancelled', payment_status: newPaymentStatus }, { transaction: t });

    await OrderStatusHistory.create({
      order_id: order.id,
      status: 'cancelled',
      updated_by: cancelledBy || null,
      notes: reason || 'Cancelled',
    }, { transaction: t });

    await auditLog(order.id, 'cancel', cancelledBy, isAdmin ? 'admin' : 'user', { reason }, t);

    // Cancel at the shipping provider that issued the AWB (after commit), so a
    // synced/booked order is cancelled on BOTH sides — our DB (above) and the
    // courier (iThink order/cancel.json).
    afterCommit(`courier cancellation ${order.order_number}`, () => cancelAtCourier(order, reason));

    // Auto-refund prepaid orders
    if (order.payment_status === 'refund_pending') {
      afterCommit(`cancellation refund ${order.order_number}`, async () => {
        try {
          const { autoRefundOnCancel } = require('./refundService.js');
          await autoRefundOnCancel(order.id, reason, cancelledBy);
        } catch (e) { logger.warn(`Auto-refund failed for ${order.order_number}:`, e.message); }
      });
    }

    order._cancelReason = reason;
    afterCommit(`cancellation notification ${order.order_number}`, () => orderEmitter.emit('order.cancelled', order));

    return order;
  });
}

// ── Shipping sync (with race condition protection) ───────────────────────────────

async function syncOrderToShipping(order) {
  const { Order } = require('../model/orderModel.js');
  const { Op } = require('sequelize');
  const { ITHINK_RECOVERY_ORDER_STATES, isUnconfirmedIThinkBooking } = require('./iThinkCourierRouting.js');
  if (isUnconfirmedIThinkBooking(order.shipping_sync_error)) return;

  // COD confirmation and prepaid fulfillment both use the next iThink batch.
  // Manual and scheduled booking then go through orderShippingController.
  const batchDate = require('./pickupScheduleService.js').nextBatchDate();
  const [queued] = await Order.update(
    { pickup_hold_until: batchDate, shipping_sync_status: 'pending' },
    { where: {
      id: order.id, shipping_waybill: null, pickup_hold_until: null,
      status: { [Op.in]: ITHINK_RECOVERY_ORDER_STATES }, shipping_sync_error: order.shipping_sync_error ?? null,
    } }
  ).catch((error) => {
    logger.warn(`[Shipping] Queue for batch failed for ${order.order_number}: ${error.message}`);
    return [0];
  });
  if (queued) logger.info(`[Shipping] iThink ${order.order_number} queued for the ${batchDate} 11:00 IST booking batch`);
}

/**
 * Cancel a booked order at the shipping provider that issued the AWB (iThink /
 * Shipping). Best-effort + non-blocking. The AWB may live on the order row OR only
 * in order_shipments — check both, else the courier-side cancel silently gets
 * skipped and the order stays active in iThink even though it's cancelled here.
 * Called from cancelOrder AND from a status-change to "cancelled".
 */
function cancelAtCourier(order, reason) {
  setImmediate(async () => {
    const { OrderShipment } = require('../model/orderShipmentModel.js');
    let waybill = order.shipping_waybill || null;
    try {
      if (!waybill) {
        const shp = await OrderShipment.findOne({ where: { order_id: order.id }, attributes: ['waybill', 'tracking_number'] });
        waybill = shp?.waybill || shp?.tracking_number || null;
      }
      if (!waybill) {
        const { getRecordedBookingWaybill } = require('./forwardBookingAttemptService.js');
        waybill = await getRecordedBookingWaybill(order.id);
      }
      if (!waybill) return;
      const { resolveProviderForOrder } = require('../controller/orderShippingController.js');
      const { service: provider, name: providerName } = await resolveProviderForOrder(order);
      await provider.cancelOrder(waybill, reason || 'Order cancelled');
      logger.info(`✅ ${providerName} cancel confirmed for ${order.order_number} (AWB ${waybill})`);
      try { await OrderShipment.update({ sync_status: 'cancelled', sync_error: null }, { where: { order_id: order.id } }); } catch (_) { /* optional */ }
    } catch (e) {
      logger.error(`⚠️ Courier cancel FAILED for ${order.order_number} (AWB ${waybill || 'n/a'}) — cancel it manually in the courier panel: ${e.message}`);
      try { await OrderShipment.update({ sync_error: `Courier cancel failed: ${e.message}` }, { where: { order_id: order.id } }); } catch (_) { /* optional */ }
    }
  });
}

module.exports = {
  confirmOrder,
  cancelOrder,
  cancelAtCourier,
  syncOrderToShipping,
  assertTransition,
  getRtoRiskLevel,
  auditLog,
  ALLOWED_TRANSITIONS,
  DISPATCHED_STATUSES,
};
