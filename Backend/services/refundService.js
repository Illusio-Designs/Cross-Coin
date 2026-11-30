'use strict';

const { logger } = require('../config/logging.js');
const { sequelize } = require('../config/db.js');
const { committedTransaction } = require('../utils/committedTransaction.js');
const { resolveRefundAmount } = require('../utils/refundAmount.js');
const { Op } = require('sequelize');

const refundableStatuses = ['successful', 'completed', 'refund_pending', 'partial_refund'];
const completedStatuses = ['processed', 'completed', 'success', 'successful', 'refunded'];
const failedStatuses = ['failed', 'rejected', 'cancelled', 'canceled'];
const completedTotal = (rows) => rows.reduce((total, row) => total + (row.status === 'refunded' ? -Number(row.amount_paid) : 0), 0);

function refundLedger(Payment, order, transaction) {
  return Payment.findAll({ where: { order_id: order.id, brand_id: order.brand_id, amount_paid: { [Op.lt]: 0 } }, transaction, lock: true });
}

function refundEffects(afterCommit, order, refundId, refundPaise, isPartial) {
  afterCommit(`GA4 refund ${refundId}`, () => require('../integration/googleAnalytics.js').sendGARefund(order, refundPaise));
  afterCommit(`refund loyalty ${order.order_number}`, () => require('./loyaltyService.js').reversePointsLater(order.id, {
    amount: isPartial ? refundPaise / 100 : null, ref: refundId, reason: isPartial ? 'part refunded' : 'refunded',
  }));
  afterCommit(`refund notification ${order.order_number}`, async () => {
    const { ShippingAddress } = require('../model/shippingAddressModel.js');
    const addr = await ShippingAddress.findByPk(order.shipping_address_id);
    if (addr?.phone) await require('./whatsappService.js').sendRefundProcessed(addr.phone, {
      name: (addr.full_name || '').split(' ')[0] || 'there', orderNumber: order.order_number,
      amount: (refundPaise / 100).toFixed(2), paymentMethod: 'Original Payment Method',
    }, order.brand_id);
  });
}

/**
 * Refund Service — handles full and partial refunds via Razorpay.
 *
 * Flows:
 * 1. Admin manual refund (full or partial)
 * 2. Auto-refund on prepaid order cancellation
 * 3. Return refund after RTO/return received
 *
 * Tracks refund status in payments table + order_audit_logs.
 */

/**
 * Process a refund for a payment.
 *
 * @param {object} options
 * @param {number} options.paymentId - Payment record ID
 * @param {number|null} options.amount - Refund amount in rupees (null = full refund)
 * @param {string} options.reason - Refund reason
 * @param {number} options.adminId - Admin user ID performing the refund
 * @param {number} options.brandId - Brand ID
 * @returns {{ success, refund, payment }}
 */
async function processRefund({ paymentId, amount = null, reason, adminId, brandId = 1, returnId }) {
  const { Payment } = require('../model/paymentModel.js');
  const { Order } = require('../model/orderModel.js');
  const { OrderStatusHistory } = require('../model/orderStatusHistoryModel.js');
  const razorpayService = require('./razorpayService.js');
  const { auditLog } = require('./orderService.js');

  return committedTransaction(sequelize, async (t, afterCommit) => {
    // Lock fulfillment first, matching cancellation/shipping lock order. Then
    // re-read the payment with a lock so a waiting refund sees the first result.
    const reference = await Payment.findByPk(paymentId, { transaction: t });
    if (!reference) throw new Error('Payment not found');
    const order = await Order.findByPk(reference.order_id, { transaction: t, lock: true });
    if (!order) throw new Error('Order not found for this payment');
    const payment = await Payment.findByPk(paymentId, { transaction: t, lock: true });
    if (!payment || String(payment.order_id) !== String(order.id)) throw new Error('Payment does not belong to this order');
    if (!Number.isSafeInteger(Number(brandId)) || Number(brandId) <= 0 ||
        Number(payment.brand_id) !== Number(brandId) || Number(order.brand_id) !== Number(brandId)) {
      throw new Error('Payment and order must belong to the requested store');
    }
    let customerReturn;
    if (returnId) {
      const { Return } = require('../model/returnModel.js');
      customerReturn = await Return.findByPk(returnId, { transaction: t, lock: true });
      if (customerReturn?.status !== 'received' || Number(customerReturn.order_id) !== Number(order.id)) {
        throw new Error('This return is no longer awaiting a refund.');
      }
    }
    if (payment.payment_type === 'cod') throw new Error('Cash on Delivery refunds require the manual payout workflow');

    // Custom-checkout payments refund through the provider's refund API, not
    // our Razorpay keys (their pg transaction belongs to the provider's MID).
    const isCustomCheckout = String(payment.payment_gateway || '').toLowerCase() === 'customcheckout'
      || /custom checkout/i.test(payment.notes || '');

    if (!payment.transaction_id || (!isCustomCheckout && !payment.transaction_id.startsWith('pay_'))) {
      throw new Error('The original online payment reference is missing.');
    }

    // Check refundable status. The payments table uses 'successful' (paid) and
    // 'completed'; it has NO 'paid' value — the old list silently blocked every
    // refund, so prepaid customers never got their money back.
    if (!refundableStatuses.includes(payment.status)) {
      throw new Error(`Cannot refund payment in "${payment.status}" status`);
    }

    const REFUNDABLE_ORDER = ['cancelled', 'order cancelled', 'return_initiated', 'returned_rto', 'rto delivered'];
    if (!REFUNDABLE_ORDER.includes(order.status)) {
      throw new Error(`Refund not allowed for orders in "${order.status}" status`);
    }

    // Calculate refund amount — in RUPEES from here on. Every refundable
    // payment row (Razorpay 'pay_…' and CustomCheckout) stores amount_paid in
    // PAISE; reading it as rupees made every full refund request 100x the
    // money, so Razorpay rejected it and orders stuck at refund_pending.
    const paidPaise = Number(payment.amount_paid);
    if (!Number.isSafeInteger(paidPaise) || paidPaise <= 0) throw new Error('The refundable payment amount is invalid');
    const ledger = await refundLedger(Payment, order, t);
    if (ledger.some((row) => row.status === 'refund_pending')) {
      throw new Error('A refund is already awaiting provider confirmation.');
    }
    const alreadyRefunded = completedTotal(ledger);
    const { amount: refundAmount, paise: refundPaise } = resolveRefundAmount(amount, (paidPaise - alreadyRefunded) / 100);
    const isPartial = refundPaise < paidPaise;
    const aggregateStatus = alreadyRefunded + refundPaise >= paidPaise ? 'refunded' : 'partial_refund';

    // Call the gateway's refund API (provider for custom checkout, else Razorpay)
    let refundId, refundStatus;
    let explicitRefundStatus = false;
    if (isCustomCheckout) {
      const customCheckout = require('./customCheckoutService.js');
      const cartId = (payment.notes || '').match(/cart_id\s+([\w-]+)/i)?.[1];
      try {
        const resp = await customCheckout.initiateRefund(order.brand_id || brandId, {
          transaction_id: payment.transaction_id,
          ...(cartId && cartId !== '-' ? { cart_id: cartId } : {}),
          amount: refundAmount,
          refund_type: isPartial ? 'PARTIAL' : 'FULL',
        });
        const d = resp?.data?.data || resp?.data || resp || {};
        explicitRefundStatus = d.refund_status != null;
        refundId = d.refund_id || d.id || (d.transaction_id !== payment.transaction_id ? d.transaction_id : null);
        refundStatus = d.refund_status || d.status || 'INITIATED';
      } catch (err) {
        throw new Error(`Custom checkout refund failed: ${err.message}`);
      }
    } else {
      let razorpayRefund;
      try {
        razorpayRefund = await razorpayService.createRefund(payment.transaction_id, {
          amount: refundAmount,
          notes: { reason, order_number: order.order_number, admin_id: adminId },
          brandId,
        });
      } catch (err) {
        throw new Error(`Razorpay refund failed: ${err.message}`);
      }
      refundId = razorpayRefund.id;
      refundStatus = razorpayRefund.status;
    }
    const gatewayLabel = isCustomCheckout ? 'Custom checkout refund ref' : 'Razorpay refund ID';
    const normalizedStatus = String(refundStatus || '').toLowerCase();
    const refundCompleted = isCustomCheckout && !explicitRefundStatus
      ? ['processed', 'completed', 'refunded'].includes(normalizedStatus)
      : completedStatuses.includes(normalizedStatus);
    if (failedStatuses.includes(normalizedStatus)) throw new Error(`${gatewayLabel}: the gateway rejected the refund.`);
    const refundRef = refundId || `pending-${require('node:crypto').randomUUID()}`;
    // Share this marker with the Razorpay webhook so an already processed
    // API response and its later webhook emit only one GA4 refund.
    const processedNote = refundCompleted && !isCustomCheckout
      ? ` · processed by Razorpay ${new Date().toISOString().slice(0, 10)}`
      : '';

    // Update payment record
    await payment.update({
      status: refundCompleted ? aggregateStatus : 'refund_pending',
    }, { transaction: t });

    // Update order payment status
    await order.update({
      payment_status: refundCompleted ? aggregateStatus : 'refund_pending',
    }, { transaction: t });

    // Create refund record in payments table (negative amount)
    await Payment.create({
      order_id: order.id,
      user_id: order.user_id,
      guest_user_id: payment.guest_user_id || null,
      payment_type: payment.payment_type,
      payment_gateway: payment.payment_gateway || (isCustomCheckout ? 'CustomCheckout' : 'Razorpay'),
      transaction_id: refundRef,
      razorpay_order_id: payment.razorpay_order_id,
      // Store in paise like every other gateway payment row.
      amount_paid: -refundPaise,
      status: refundCompleted ? 'refunded' : 'refund_pending',
      notes: `Original payment #${payment.id}${returnId ? ` · Linked return #${returnId}` : ''} · Refund for order ${order.order_number}: ${reason}${processedNote}`,
      brand_id: brandId,
    }, { transaction: t });

    // Status history
    await OrderStatusHistory.create({
      order_id: order.id,
      status: order.status,
      updated_by: adminId,
      notes: `Refund of ₹${refundAmount} ${refundCompleted ? 'processed' : 'awaiting provider confirmation'}. ${gatewayLabel}: ${refundRef}`,
    }, { transaction: t });

    // Audit log
    await auditLog(order.id, 'refund', adminId, 'admin', {
      refundAmount,
      isPartial,
      refundId, gateway: isCustomCheckout ? "custom-checkout" : "razorpay",
      reason,
    }, t);

    if (refundCompleted) {
      if (customerReturn) {
        await customerReturn.update({ payment_id: payment.id, status: 'refunded', refunded_at: new Date() }, { transaction: t });
        if (order.status === 'return_initiated') await order.update({ status: 'returned_rto' }, { transaction: t });
      }
      refundEffects(afterCommit, order, refundRef, refundPaise, isPartial);
    }

    return {
      success: true,
      refund: {
        razorpay_refund_id: refundId,
        amount: refundAmount,
        is_partial: isPartial,
        status: refundStatus,
        completed: refundCompleted,
      },
      payment: { id: payment.id, status: payment.status },
      order: { id: order.id, order_number: order.order_number, payment_status: order.payment_status },
    };
  });
}

async function settleRefund(refundRow, providerStatus) {
  const status = String(providerStatus || '').trim().toLowerCase();
  const completed = completedStatuses.includes(status);
  if (!completed && !failedStatuses.includes(status)) return false;
  const { Payment } = require('../model/paymentModel.js');
  const { Order } = require('../model/orderModel.js');
  const { OrderStatusHistory } = require('../model/orderStatusHistoryModel.js');
  return committedTransaction(sequelize, async (transaction, afterCommit) => {
    const order = await Order.findByPk(refundRow.order_id, { transaction, lock: true });
    if (!order || Number(order.brand_id) !== Number(refundRow.brand_id)) return false;
    const paymentId = Number(String(refundRow.notes || '').match(/^Original payment #(\d+)/)?.[1]);
    const payment = paymentId && await Payment.findByPk(paymentId, { transaction, lock: true });
    if (!payment || Number(payment.order_id) !== Number(order.id)) return false;
    const ledger = await refundLedger(Payment, order, transaction);
    const current = ledger.find((row) => Number(row.id) === Number(refundRow.id));
    if (current?.status !== 'refund_pending') return false;
    const amount = -Number(current.amount_paid);
    const total = completedTotal(ledger) + (completed ? amount : 0);
    const full = total >= Number(payment.amount_paid);
    const paymentStatus = full ? 'refunded' : total > 0 ? 'partial_refund' : 'refund_pending';
    await current.update({ status: completed ? 'refunded' : 'failed' }, { transaction });
    await payment.update({ status: paymentStatus }, { transaction });
    await order.update({ payment_status: paymentStatus }, { transaction });
    const returnId = Number(String(current.notes || '').match(/ · Linked return #(\d+)/)?.[1]);
    if (completed && returnId) {
      const { Return } = require('../model/returnModel.js');
      await Return.update({ payment_id: payment.id, status: 'refunded', refunded_at: new Date() }, {
        where: { id: returnId, order_id: order.id, status: 'received' }, transaction,
      });
      if (order.status === 'return_initiated') await order.update({ status: 'returned_rto' }, { transaction });
    }
    await OrderStatusHistory.create({ order_id: order.id, status: order.status,
      notes: `Refund ${current.transaction_id} ${completed ? 'confirmed' : 'failed'} at the payment provider.`,
    }, { transaction });
    if (completed) refundEffects(afterCommit, order, current.transaction_id, amount, amount < Number(payment.amount_paid));
    return true;
  });
}

async function reconcileShiprocketRefunds() {
  const { Payment } = require('../model/paymentModel.js');
  const { refundReports } = require('./customCheckoutService.js');
  const rows = await Payment.findAll({
    where: { payment_gateway: 'CustomCheckout', status: 'refund_pending', amount_paid: { [Op.lt]: 0 } },
    order: [['updatedAt', 'ASC'], ['id', 'ASC']], limit: 20,
  });
  let settled = 0;
  const errors = [];
  for (const row of rows) {
    try {
      const originalId = Number(String(row.notes || '').match(/^Original payment #(\d+)/)?.[1]);
      const original = originalId && await Payment.findByPk(originalId);
      if (!original || String(row.transaction_id).startsWith('pending-')) throw new Error('Original payment or Shiprocket refund reference is missing.');
      const report = await refundReports(row.brand_id, { refund_id: row.transaction_id, transaction_id: original.transaction_id });
      const data = report?.result ?? report?.data?.data ?? report?.data ?? report;
      const records = Array.isArray(data) ? data : data?.refunds ?? data?.records ?? [data];
      const record = Array.isArray(records) && records.find((item) => String(item?.refund_id ?? item?.id ?? '') === String(row.transaction_id));
      if (!record) throw new Error('Shiprocket has not returned this refund reference.');
      if (await settleRefund(row, record.refund_status ?? record.status)) settled++;
    } catch (error) {
      errors.push(`Refund ${row.id}: ${error.message}`);
    }
    await row.changed('updatedAt', true);
    await row.save({ fields: ['updatedAt'] });
  }
  return { status: errors.length ? (settled ? 'partial' : 'failed') : 'ok',
    summary: `${settled} confirmed or failed · ${rows.length} checked`, error: errors.join('\n') || null };
}

/**
 * Auto-refund for prepaid cancelled orders.
 * Called from orderService.cancelOrder when payment_status is 'paid'.
 */
async function autoRefundOnCancel(orderId, reason, adminId) {
  const { Payment } = require('../model/paymentModel.js');

  // The paid payment row uses status 'successful' / 'completed' (NOT 'paid') and
  // stores the Razorpay payment id (pay_…) in transaction_id. The old query used
  // 'paid', matched nothing, and skipped every auto-refund.
  const payment = await Payment.findOne({
    where: { order_id: orderId, status: refundableStatuses, amount_paid: { [Op.gt]: 0 } },
    order: [['createdAt', 'DESC']],
  });

  if (!payment || (!payment.transaction_id?.startsWith('pay_') && String(payment.payment_gateway || '').toLowerCase() !== 'customcheckout')) {
    logger.info(`[Refund] No refundable payment for order ${orderId} — skipping auto-refund`);
    return null;
  }

  try {
    return await processRefund({
      paymentId: payment.id,
      amount: null, // full refund
      reason: reason || 'Auto-refund on order cancellation',
      adminId: adminId || null,
      brandId: payment.brand_id || 1,
    });
  } catch (err) {
    logger.error(`[Refund] Auto-refund failed for order ${orderId}:`, err.message);
    return null;
  }
}

/**
 * Auto-refund for a prepaid RTO order once the returned parcel is RECEIVED and
 * confirmed at the warehouse (order status 'rto delivered' / 'returned_rto').
 *
 * This is the rule-compliant trigger: on RTO *start* the money is NOT moved —
 * the order/payment are parked at 'refund_pending' and the customer gets the
 * "refund on the way" notice. Only when the goods are physically back do we call
 * this, which issues the real Razorpay refund and sends the "Refund Initiated"
 * WhatsApp message (via processRefund). COD RTOs never reach here (no pay_ id).
 *
 * Idempotent-ish: the paid row flips to 'refunded' after a successful refund, so
 * a second warehouse webhook finds nothing refundable and quietly no-ops.
 */
async function autoRefundOnRtoReceipt(orderId, reason, adminId) {
  const { Payment } = require('../model/paymentModel.js');

  // Accept the paid row in any still-refundable state. After RTO start we set it
  // to 'refund_pending'; a straight webhook may still show 'successful'/'completed'.
  const payment = await Payment.findOne({
    where: { order_id: orderId, status: refundableStatuses, amount_paid: { [Op.gt]: 0 } },
    order: [['createdAt', 'DESC']],
  });

  if (!payment || (!payment.transaction_id?.startsWith('pay_') && String(payment.payment_gateway || '').toLowerCase() !== 'customcheckout')) {
    logger.info(`[Refund] No refundable prepaid payment for RTO order ${orderId} — skipping warehouse-receipt refund`);
    return null;
  }

  try {
    return await processRefund({
      paymentId: payment.id,
      amount: null, // full refund
      reason: reason || 'Prepaid RTO — returned parcel received at warehouse',
      adminId: adminId || null,
      brandId: payment.brand_id || 1,
    });
  } catch (err) {
    logger.error(`[Refund] Warehouse-receipt RTO refund failed for order ${orderId}:`, err.message);
    return null;
  }
}

module.exports = { processRefund, settleRefund, reconcileShiprocketRefunds, autoRefundOnCancel, autoRefundOnRtoReceipt };
