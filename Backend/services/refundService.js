'use strict';

const { logger } = require('../config/logging.js');
const { sequelize } = require('../config/db.js');
const { committedTransaction } = require('../utils/committedTransaction.js');
const { resolveRefundAmount } = require('../utils/refundAmount.js');
const { Op } = require('sequelize');
const { randomBytes } = require('node:crypto');

const refundableStatuses = ['successful', 'completed', 'refund_pending', 'partial_refund'];
const completedStatuses = ['processed', 'completed', 'success', 'successful', 'refunded'];
const failedStatuses = ['failed', 'rejected', 'cancelled', 'canceled'];
const newAttemptReference = () => `pending-${randomBytes(15).toString('hex')}`;
const completedTotal = (rows) => rows.reduce((total, row) => total + (row.status === 'refunded' ? -Number(row.amount_paid) : 0), 0);

function refundLedger(Payment, order, transaction, payment) {
  const where = { order_id: order?.id ?? null, brand_id: order?.brand_id ?? payment.brand_id, amount_paid: { [Op.lt]: 0 } };
  if (!order) where.notes = { [Op.like]: `Original payment #${payment.id} ·%` };
  return Payment.findAll({ where, transaction, lock: true });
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
async function processRefund({ paymentId, amount = null, reason, adminId, brandId = 1, returnId, expectedRemaining }) {
  const { Payment } = require('../model/paymentModel.js');
  const { Order } = require('../model/orderModel.js');
  const { OrderStatusHistory } = require('../model/orderStatusHistoryModel.js');
  const { auditLog } = require('./orderService.js');

  const attempt = await committedTransaction(sequelize, async (t) => {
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
    if (order.payment_status === 'refunded') throw new Error('This order has already been refunded.');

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
    if (expectedRemaining != null && Number(expectedRemaining) !== (paidPaise - alreadyRefunded) / 100) {
      throw new Error('The refundable balance changed. Refresh the order before submitting another refund.');
    }
    const { amount: refundAmount, paise: refundPaise } = resolveRefundAmount(amount, (paidPaise - alreadyRefunded) / 100);
    const isPartial = refundPaise < paidPaise;
    const refundRef = newAttemptReference();
    const refundRow = await Payment.create({
      order_id: order.id,
      user_id: order.user_id,
      guest_user_id: payment.guest_user_id || null,
      payment_type: payment.payment_type,
      payment_gateway: isCustomCheckout ? 'CustomCheckout' : 'Razorpay',
      transaction_id: refundRef,
      razorpay_order_id: payment.razorpay_order_id,
      amount_paid: -refundPaise,
      status: 'refund_pending',
      notes: `Original payment #${payment.id}${returnId ? ` · Linked return #${returnId}` : ''} · Attempt ${refundRef} · Refund for order ${order.order_number}: ${reason}`,
      brand_id: brandId,
    }, { transaction: t });
    await payment.update({ status: 'refund_pending' }, { transaction: t });
    await order.update({ payment_status: 'refund_pending' }, { transaction: t });
    await OrderStatusHistory.create({
      order_id: order.id, status: order.status, updated_by: adminId,
      notes: `Refund of ₹${refundAmount} recorded for provider submission. Attempt: ${refundRef}`,
    }, { transaction: t });
    await auditLog(order.id, 'refund', adminId, adminId ? 'admin' : 'system', {
      refundAmount, isPartial, refundId: refundRef, gateway: isCustomCheckout ? 'custom-checkout' : 'razorpay', reason,
    }, t);
    return { refundRow, refundRef, payment, order, refundAmount, isPartial, isCustomCheckout };
  });

  return submitRefund(attempt, { reason, adminId, brandId });
}

async function submitRefund(attempt, { reason, adminId, brandId }) {
  const { refundRow, refundRef, payment, order, refundAmount, isPartial, isCustomCheckout } = attempt;
  let outcome;
  try {
    if (isCustomCheckout) {
      const cartId = (payment.notes || '').match(/cart_id\s+([\w-]+)/)?.[1];
      const response = await require('./customCheckoutService.js').initiateRefund(order.brand_id, {
        transaction_id: payment.transaction_id,
        ...(cartId && cartId !== '-' ? { cart_id: cartId } : {}),
        amount: refundAmount,
        refund_type: isPartial ? 'PARTIAL' : 'FULL',
      });
      const data = response?.result || response?.data?.data || response?.data || response || {};
      const reference = data.refund_id || data.id || data.transaction_id;
      const id = reference && reference !== payment.transaction_id ? String(reference) : null;
      let status = data.refund_status || data.status || 'INITIATED';
      if (data.refund_status == null && ['success', 'successful'].includes(String(status).toLowerCase())) status = 'INITIATED';
      outcome = { id, status };
    } else {
      outcome = await require('./razorpayService.js').createRefund(payment.transaction_id, {
        receipt: refundRef,
        amount: refundAmount,
        notes: { reason, ...(order ? { order_number: order.order_number } : {}), admin_id: adminId },
        brandId,
      });
    }
  } catch (err) {
    // A timeout or connection error can occur after the gateway accepted the refund.
    // Keep the request reserved until a provider record resolves it.
    if (err.refundNotSubmitted) outcome = { status: 'failed' };
    else logger.warn(`[Refund] Unconfirmed attempt ${refundRef}: ${err.message}`);
  }

  const outcomeStatus = String(outcome?.status || '').trim().toLowerCase();
  let saved;
  if (outcome?.id || failedStatuses.includes(outcomeStatus)) {
    try {
      saved = await applyRefundOutcome(refundRow, outcome);
    } catch (err) {
      logger.error(`[Refund] Could not apply provider result for ${refundRef}: ${err.message}`);
    }
  }
  if (saved?.status === 'failed') throw new Error('The refund could not be submitted or was rejected by the gateway. You can retry it.');
  const completed = saved?.status === 'refunded';
  return {
    success: true,
    refund: {
      razorpay_refund_id: saved?.providerId || null,
      attempt_reference: refundRef,
      amount: refundAmount,
      is_partial: isPartial,
      status: saved ? (completed ? 'processed' : outcome.status) : 'verification_required',
      completed,
    },
    payment: { id: payment.id, status: saved?.paymentStatus || 'refund_pending' },
    order: order ? { id: order.id, order_number: order.order_number, payment_status: saved?.paymentStatus || 'refund_pending' } : null,
  };
}

async function processOrphanRefund(paymentId, truth, adminId) {
  const { Payment } = require('../model/paymentModel.js');
  const attempt = await committedTransaction(sequelize, async (transaction) => {
    const payment = await Payment.findByPk(paymentId, { transaction, lock: true });
    if (!payment || payment.order_id || payment.payment_type === 'cod') throw new Error('Payment is no longer eligible for an orphan refund.');
    if (!['pending', 'failed', 'successful', 'refund_pending'].includes(payment.status)) {
      throw new Error('Payment is already refunded or is no longer eligible.');
    }
    const ledger = await refundLedger(Payment, null, transaction, payment);
    if (ledger.some(row => row.status === 'refund_pending') || (payment.status === 'refund_pending' && ledger.length === 0)) {
      throw new Error('A refund is already awaiting provider confirmation.');
    }
    const amount = Number(truth.amount);
    if (truth.status !== 'captured' || truth.currency !== 'INR' || !Number.isSafeInteger(amount) || amount <= 0 ||
        amount !== Number(payment.amount_paid) || Number(truth.amount_refunded || 0) !== 0 ||
        (payment.transaction_id?.startsWith('pay_') && payment.transaction_id !== truth.id)) {
      throw new Error('Razorpay payment does not match the refundable balance.');
    }
    const refundRef = newAttemptReference();
    const refundRow = await Payment.create({
      order_id: null, user_id: payment.user_id, guest_user_id: payment.guest_user_id,
      payment_type: 'razorpay', payment_gateway: 'Razorpay', brand_id: payment.brand_id,
      transaction_id: refundRef, razorpay_order_id: payment.razorpay_order_id,
      amount_paid: -amount, status: 'refund_pending',
      notes: `Original payment #${payment.id} · Attempt ${refundRef} · Refund of captured payment with no order`,
    }, { transaction });
    await payment.update({ status: 'refund_pending', transaction_id: truth.id }, { transaction });
    return { refundRow, refundRef, payment, refundAmount: amount / 100, isPartial: false };
  });
  return submitRefund(attempt, { reason: 'Paid but no order was created', adminId, brandId: attempt.payment.brand_id });
}

function originalPaymentId(row) {
  return Number(String(row.notes || '').match(/^Original payment #(\d+)/)?.[1]);
}

function isTrackedRefund(row) {
  return / · Attempt pending-[0-9a-f]{30} · /.test(row.notes || '');
}

function isUnconfirmedReference(value) {
  return String(value || '').startsWith('pending-');
}

function refundResult(row, paymentStatus) {
  return {
    status: row.status,
    providerId: isUnconfirmedReference(row.transaction_id) ? null : row.transaction_id,
    paymentStatus,
  };
}

async function applyRefundOutcome(refundRow, provider) {
  const status = String(provider.status || '').trim().toLowerCase();
  const completed = completedStatuses.includes(status);
  const failed = failedStatuses.includes(status);
  const { Payment } = require('../model/paymentModel.js');
  const { Order } = require('../model/orderModel.js');
  const { OrderStatusHistory } = require('../model/orderStatusHistoryModel.js');
  return committedTransaction(sequelize, async (transaction, afterCommit) => {
    const order = refundRow.order_id ? await Order.findByPk(refundRow.order_id, { transaction, lock: true }) : null;
    if (refundRow.order_id && (!order || Number(order.brand_id) !== Number(refundRow.brand_id))) return null;
    const paymentId = originalPaymentId(refundRow);
    const payment = paymentId && await Payment.findByPk(paymentId, { transaction, lock: true });
    if (!payment || Number(payment.order_id) !== Number(order?.id ?? null) || Number(payment.brand_id) !== Number(refundRow.brand_id)) return null;
    const ledger = await refundLedger(Payment, order, transaction, payment);
    const current = ledger.find((row) => Number(row.id) === Number(refundRow.id));
    if (!current) return null;
    const amount = -Number(current.amount_paid);
    if ((provider.amount != null && Number(provider.amount) !== amount) ||
        (provider.payment_id && provider.payment_id !== payment.transaction_id) ||
        (provider.id && !isUnconfirmedReference(current.transaction_id) && current.transaction_id !== provider.id)) {
      throw new Error('Provider refund does not match the saved attempt.');
    }
    if (current.status !== 'refund_pending') return { ...refundResult(current, payment.status), changed: false };
    if (provider.id && ledger.some(row => row !== current && row.transaction_id === provider.id)) {
      throw new Error('Provider refund is already linked to another attempt.');
    }

    const updates = {};
    if (provider.id) updates.transaction_id = provider.id;
    if (!completed && !failed) {
      if (Object.keys(updates).length) await current.update(updates, { transaction });
      return { ...refundResult(current, payment.status), changed: false };
    }
    if (completed && isUnconfirmedReference(updates.transaction_id || current.transaction_id)) return null;

    const total = completedTotal(ledger) + (completed ? amount : 0);
    const paymentStatus = total >= Number(payment.amount_paid) ? 'refunded' : total > 0 ? 'partial_refund' : 'refund_pending';
    updates.status = completed ? 'refunded' : 'failed';
    if (completed && String(current.payment_gateway).toLowerCase() !== 'customcheckout') {
      updates.notes = `${current.notes} · processed by Razorpay ${new Date().toISOString().slice(0, 10)}`;
    }
    await current.update(updates, { transaction });
    await payment.update({ status: paymentStatus }, { transaction });
    if (!order) return { ...refundResult(current, paymentStatus), changed: true };
    await order.update({ payment_status: paymentStatus }, { transaction });
    const returnId = Number(String(current.notes || '').match(/ · Linked return #(\d+)/)?.[1]);
    if (completed && returnId) {
      const { Return } = require('../model/returnModel.js');
      await Return.update({ payment_id: payment.id, status: 'refunded', refund_amount: amount / 100, refunded_at: new Date() }, {
        where: { id: returnId, order_id: order.id, status: 'received' }, transaction,
      });
      if (order.status === 'return_initiated') await order.update({ status: 'returned_rto' }, { transaction });
    }
    await OrderStatusHistory.create({ order_id: order.id, status: order.status,
      notes: `Refund ${current.transaction_id} ${completed ? 'confirmed' : 'failed'} at the payment provider.`,
    }, { transaction });
    if (completed) refundEffects(afterCommit, order, current.transaction_id, amount, amount < Number(payment.amount_paid));
    return { ...refundResult(current, paymentStatus), changed: true };
  });
}

async function settleRefund(refundRow, providerStatus) {
  return (await applyRefundOutcome(refundRow, { status: providerStatus }))?.changed === true;
}

async function reconcilePendingRefunds() {
  const { Payment } = require('../model/paymentModel.js');
  const { refundReports } = require('./customCheckoutService.js');
  const razorpay = require('./razorpayService.js');
  const rows = await Payment.findAll({
    where: { status: 'refund_pending', amount_paid: { [Op.lt]: 0 },
      updatedAt: { [Op.lt]: new Date(Date.now() - 60 * 1000) } },
    order: [['updatedAt', 'ASC'], ['id', 'ASC']], limit: 20,
  });
  let settled = 0;
  const errors = [];
  for (const row of rows) {
    try {
      const original = await Payment.findByPk(originalPaymentId(row) || null);
      if (!original || Number(original.brand_id) !== Number(row.brand_id)) throw new Error('Original payment is missing.');
      const unresolved = isUnconfirmedReference(row.transaction_id);
      let outcome;
      if (String(row.payment_gateway).toLowerCase() === 'customcheckout') {
        if (unresolved) throw new Error('Verify the refund in Shiprocket. The provider reference was not returned.');
        const report = await refundReports(row.brand_id, { refund_id: row.transaction_id, transaction_id: original.transaction_id });
        const data = report?.result ?? report?.data?.data ?? report?.data ?? report;
        const records = Array.isArray(data) ? data : data?.refunds ?? data?.records ?? [data];
        const record = Array.isArray(records) && records.find(item => String(item?.refund_id ?? item?.id ?? '') === String(row.transaction_id));
        if (record) outcome = { id: row.transaction_id, status: record.refund_status ?? record.status };
      } else {
        outcome = unresolved
          ? await razorpay.findRefundByReceipt(original.transaction_id, row.transaction_id, row.brand_id)
          : await razorpay.getRefund(original.transaction_id, row.transaction_id, row.brand_id);
      }
      if (!outcome) throw new Error('The provider has not returned a matched refund. Verify before retrying.');
      if ((await applyRefundOutcome(row, outcome))?.changed) settled++;
    } catch (error) {
      errors.push(`Refund ${row.id} (${row.transaction_id}): ${error.message}`);
    }
    // Don't update a stale model instance or overwrite a concurrent settlement.
    await Payment.update({ updatedAt: new Date() }, { where: { id: row.id, status: 'refund_pending' } });
  }
  return { status: errors.length ? (settled ? 'partial' : 'failed') : 'ok',
    summary: `${settled} confirmed or failed · ${rows.length} checked`, error: errors.join('\n') || null };
}

async function findRazorpayRefundAttempt(refund) {
  const { Payment } = require('../model/paymentModel.js');
  const reference = refund.receipt;
  const providerMatch = await Payment.findOne({ where: { transaction_id: refund.id, amount_paid: { [Op.lt]: 0 } } });
  if (String(providerMatch?.payment_gateway || '').toLowerCase() === 'customcheckout') return null;
  if (providerMatch || !/^pending-[0-9a-f]{30}$/.test(String(reference || ''))) return providerMatch;
  return Payment.findOne({
    where: { transaction_id: reference, payment_gateway: 'Razorpay', status: 'refund_pending', amount_paid: { [Op.lt]: 0 } },
  });
}

async function settleRazorpayRefund(row, refund, status) {
  if (!refund.payment_id || !Number.isSafeInteger(Number(refund.amount))) throw new Error('Razorpay refund details are incomplete.');
  const result = await applyRefundOutcome(row, { ...refund, status });
  if (!result) throw new Error('Razorpay refund attempt could not be settled.');
  return result;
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

module.exports = { processRefund, processOrphanRefund, settleRefund, reconcilePendingRefunds, findRazorpayRefundAttempt, settleRazorpayRefund, isTrackedRefund, autoRefundOnCancel, autoRefundOnRtoReceipt };
