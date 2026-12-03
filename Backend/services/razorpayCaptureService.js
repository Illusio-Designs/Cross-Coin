'use strict';

const { sequelize } = require('../config/db.js');
const { committedTransaction } = require('../utils/committedTransaction.js');
const { toSmallestUnit } = require('../utils/amountConverter.js');

const failure = (message, status = 409) => Object.assign(new Error(message), { status });

function verifyCapture(payment, { orderRef, total }) {
  const amount = Number(total);
  if (!payment?.id || payment.order_id !== orderRef || payment.status !== 'captured' ||
      payment.currency !== 'INR' || Number(payment.amount_refunded || 0) !== 0 ||
      !Number.isFinite(amount) || amount <= 0 || Number(payment.amount) !== toSmallestUnit(amount, 'INR')) {
    throw failure('The captured Razorpay payment does not match the saved checkout.');
  }
}

async function confirmLinkedCapture(record, payment, { signature, source, req, actor } = {}) {
  const { Order } = require('../model/orderModel.js');
  const { Payment } = require('../model/paymentModel.js');
  const { OrderStatusHistory } = require('../model/orderStatusHistoryModel.js');
  await require('./prepaidRecoveryStore.js').ensureSchema();
  return committedTransaction(sequelize, async (transaction, afterCommit) => {
    const order = await Order.findByPk(record.order_id, { transaction, lock: true });
    const row = await Payment.findByPk(record.id, { transaction, lock: true });
    if (!order || !row || Number(row.order_id) !== Number(order.id) || Number(row.brand_id) !== Number(order.brand_id) ||
        row.payment_type === 'cod' || row.payment_gateway === 'CustomCheckout' ||
        (row.status !== 'failed' && row.transaction_id?.startsWith('pay_') && row.transaction_id !== payment.id)) {
      throw failure('This Razorpay payment does not belong to the linked order.');
    }
    verifyCapture(payment, { orderRef: row.razorpay_order_id, total: order.final_amount });
    if (['cancelled', 'order cancelled', 'rto', 'rto delivered', 'returned_rto', 'return_initiated'].includes(order.status) ||
        ['refund_pending', 'partial_refund', 'refunded', 'cancelled'].includes(order.payment_status) ||
        ['refund_pending', 'partial_refund', 'refunded', 'cancelled'].includes(row.status)) {
      throw failure('Payment was captured after this order was closed. Review the payment before fulfillment.');
    }

    const changed = order.payment_status !== 'paid';
    if (row.status !== 'successful' || row.transaction_id !== payment.id) {
      await row.update({
        status: 'successful', transaction_id: payment.id, amount_paid: Number(payment.amount),
        ...(signature ? { razorpay_signature: signature } : {}),
      }, { transaction });
    }
    if (changed) {
      const status = ['pending', 'pending_payment', 'awaiting_confirmation'].includes(order.status) ? 'confirmed' : order.status;
      await order.update({ payment_status: 'paid', status }, { transaction });
      await OrderStatusHistory.create({
        order_id: order.id, status, updated_by: actor?.id || null, notes: `Razorpay payment confirmed (${source || 'verified capture'})`,
      }, { transaction });
      const confirmation = require('./prepaidConfirmationService.js');
      await confirmation.enqueue(order, transaction);
      afterCommit(`prepaid order confirmation ${order.order_number}`, () => {
        confirmation.sendSoon(order.id);
        require('./orderEvents.js').emit('order.confirmed', order);
        return require('./orderService.js').syncOrderToShipping(order);
      });
      afterCommit(`purchase ${order.order_number}`, () =>
        require('./orderPurchaseService.js').sendLinkedOrderPurchase(order, req));
    }
    return { order, changed };
  });
}

async function completeNativeCapture(payment, { record, session, signature, source, req, actor } = {}) {
  if (!session) {
    if (!record?.order_id) throw failure('The saved checkout details are not available yet.');
    return confirmLinkedCapture(record, payment, { signature, source, req, actor });
  }

  if (record && (record.payment_gateway === 'CustomCheckout' ||
      Number(record.brand_id) !== Number(session.brand_id || 1) ||
      (record.reservation_id && record.reservation_id !== session.reservation_id))) {
    throw failure('This Razorpay payment does not belong to the saved checkout.');
  }
  verifyCapture(payment, { orderRef: record?.razorpay_order_id || payment.order_id, total: session.totals?.final });
  const result = await require('./orderCreationService.js').handlePaymentSuccess({
    session, razorpayPaymentId: payment.id, razorpayOrderId: payment.order_id,
    razorpaySignature: signature, source, req,
  });
  return { ...result, changed: result.created };
}

async function recordNativeFailure(record, orderRef, notes) {
  const { Order } = require('../model/orderModel.js');
  const { Payment } = require('../model/paymentModel.js');
  return sequelize.transaction(async (transaction) => {
    const order = record.order_id ? await Order.findByPk(record.order_id, { transaction, lock: true }) : null;
    const row = await Payment.findByPk(record.id, { transaction, lock: true });
    if (!row || row.status !== 'pending' || row.razorpay_order_id !== orderRef ||
        row.payment_gateway === 'CustomCheckout' || (order && order.payment_status !== 'pending') ||
        Number(row.order_id || 0) !== Number(order?.id || 0)) return false;
    await row.update({ status: 'failed', notes }, { transaction });
    if (order) await order.update({ payment_status: 'failed' }, { transaction });
    return true;
  });
}

module.exports = { completeNativeCapture, recordNativeFailure };
