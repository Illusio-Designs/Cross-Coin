const { Op } = require('sequelize');
const { sequelize } = require('../config/db.js');
const { logger } = require('../config/logging.js');
const { OrderItem } = require('../model/orderItemModel.js');
const { OrderStatusHistory } = require('../model/orderStatusHistoryModel.js');
const { Payment } = require('../model/paymentModel.js');
const { ShippingAddress } = require('../model/shippingAddressModel.js');
const { ProductVariation } = require('../model/productVariationModel.js');
const { deferTransactionEffect } = require('../utils/transactionEffects.js');
const { shouldAdvanceOrderStatus } = require('./shipmentStatusPolicy.js');
const { cancellationRefundInfo, paymentStatusAfterCancellation } = require('./orderPaymentPolicy.js');
const loyaltyService = require('./loyaltyService.js');

// Restore stock for a returned (RTO) order exactly once. The
// rto_stock_restoration ledger doubles as the idempotency guard: if any row
// exists for the order, stock was already put back (by the webhook, polling,
// or an earlier RTO stage) and nothing is done. Returns units restored.
const RTO_FAMILY = ['rto', 'rto delivered', 'returned_rto'];
async function restoreRtoStockOnce(order, transaction, source, reason) {
  const [[done]] = await sequelize.query(
    'SELECT COUNT(*) AS n FROM rto_stock_restoration WHERE order_id = ?',
    { replacements: [order.id], transaction }
  );
  if (Number(done?.n) > 0) return 0;

  const items = await OrderItem.findAll({ where: { order_id: order.id }, transaction });
  let units = 0;
  for (const item of items) {
    const deducted = Number(item.stock_deducted_quantity ?? item.quantity);
    if (!item.variation_id || deducted <= 0) continue;
    let before = 0, after = 0;
    if (item.variation_id) {
      const v = await ProductVariation.findByPk(item.variation_id, { transaction, lock: transaction ? transaction.LOCK.UPDATE : undefined });
      if (v) {
        before = Number(v.stock) || 0;
        after = before + deducted;
        await v.update({ stock: after }, { transaction });
        units += deducted;
      }
    }
    await sequelize.query(
      `INSERT INTO rto_stock_restoration
         (order_id, order_number, product_id, variation_id, quantity_restored, stock_before, stock_after, restored_by, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      { replacements: [order.id, order.order_number, item.product_id, item.variation_id || null,
          deducted, before, after, source, `Auto-restored via ${source}. Reason: ${reason || 'RTO'}`], transaction }
    );
  }
  deferTransactionEffect(transaction, `RTO loyalty ${order.order_number}`, () => {
    loyaltyService.reversePointsLater(order.id, { reason: 'returned to us (RTO)' });
  });
  logger.info(`📦 RTO stock restored for ${order.order_number}: ${units} unit(s) via ${source}`);
  return units;
}

const CLOSED_SHIPMENT = new Set([...RTO_FAMILY, 'cancelled', 'order cancelled']);
const RETURN_RECEIPT = new Set(['rto delivered', 'returned_rto']);

async function recordCodCollection(order, transaction) {
  const payment = await Payment.findOne({
    where: {
      order_id: order.id,
      brand_id: order.brand_id,
      payment_type: 'cod',
      amount_paid: { [Op.gte]: 0 },
    },
    order: [['id', 'DESC']],
    transaction,
    lock: true,
  });

  if (payment) {
    if (['completed', 'successful'].includes(payment.status)) return true;
    if (payment.status !== 'pending') return false;
    await payment.update({ status: 'completed' }, { transaction });
    return true;
  }

  await Payment.create({
    order_id: order.id,
    user_id: order.user_id,
    guest_user_id: order.guest_user_id,
    brand_id: order.brand_id,
    payment_type: 'cod',
    // Native COD ledger rows store rupees. Existing gateway rows keep their own unit.
    amount_paid: order.final_amount,
    status: 'completed',
    transaction_id: `COD-${order.order_number}`,
    notes: 'COD collection recorded from courier delivery scan',
  }, { transaction });
  return true;
}

async function publishShipmentStatus(order, status, previousStatus, reason) {
  await require('./ndrService.js').onStatus(order, status, reason)
    .catch((err) => logger.warn(`NDR case update skipped for ${order.order_number}: ${err.message}`));

  const address = await ShippingAddress.findOne({ where: { id: order.shipping_address_id } });
  const phone = address?.phone || order.GuestUser?.phone;
  if (!phone) return;

  const whatsapp = require('./whatsappService.js');
  const brandId = order.brand_id || 1;
  const recipient = {
    name: (address?.full_name || order.GuestUser?.firstName || '').split(' ')[0] || 'there',
    orderNumber: order.order_number,
  };
  if (['shipped', 'in transit'].includes(status) && !['shipped', 'in transit'].includes(previousStatus)) {
    await whatsapp.sendOrderShipped(phone, {
      ...recipient, awbNumber: order.shipping_waybill || order.tracking_number,
    }, brandId);
  } else if (status === 'out for delivery') {
    await whatsapp.sendOutForDelivery(phone, {
      ...recipient, courierName: order.courier_name || 'our courier partner',
    }, brandId);
  } else if (status === 'undelivered') {
    await whatsapp.sendDeliveryFailed(phone, { ...recipient, reason }, brandId);
  } else if (status === 'delivered') {
    await whatsapp.sendDeliveredWithInvoice(phone, recipient, brandId);
  } else if (status === 'cancelled' || status === 'order cancelled') {
    await whatsapp.sendOrderCancelled(phone, { ...recipient, refundInfo: cancellationRefundInfo(order) }, brandId);
  } else if (status === 'rto') {
    if (order.payment_type === 'cod') {
      await whatsapp.sendRtoCod(phone, recipient, brandId);
    } else {
      await whatsapp.sendRtoPrepaid(phone, { ...recipient, amount: Number(order.final_amount || 0).toFixed(2) }, brandId);
    }
  }
}

// The caller holds the order row lock for the duration of this transaction.
async function applyShipmentTransition(order, incoming, {
  transaction, tracking = {}, syncedAt, source, historyActor = source, reason, notes,
}) {
  const previousStatus = order.status;
  const statusAdvanced = shouldAdvanceOrderStatus(previousStatus, incoming);
  const status = statusAdvanced ? incoming : previousStatus;
  const isCod = order.payment_type === 'cod';
  const updates = { ...tracking };
  if (statusAdvanced) {
    updates.status = status;
    if (syncedAt) updates.shipping_last_synced_at = syncedAt;
  }

  // Repeated delivery scans can repair earlier webhook deliveries with pending
  // collection. Only the carrier payout report establishes remittance.
  if (incoming === 'delivered' && status === 'delivered' && order.payment_status === 'pending' && isCod) {
    if (await recordCodCollection(order, transaction)) updates.payment_status = 'paid';
  }

  if (statusAdvanced && CLOSED_SHIPMENT.has(status)) {
    if (isCod) {
      if (['pending', 'failed'].includes(order.payment_status)) {
        updates.payment_status = 'cancelled';
        await Payment.update({ status: 'cancelled' }, {
          where: { order_id: order.id, brand_id: order.brand_id, payment_type: 'cod', status: ['pending', 'failed'] },
          transaction,
        });
      }
    } else {
      const paymentStatus = paymentStatusAfterCancellation(order.payment_status);
      if (paymentStatus !== order.payment_status) updates.payment_status = paymentStatus;
      if (order.payment_status === 'paid') {
        await Payment.update({ status: 'refund_pending' }, {
          where: {
            order_id: order.id,
            brand_id: order.brand_id,
            amount_paid: { [Op.gt]: 0 },
            status: ['successful', 'completed'],
          },
          transaction,
        });
      }
    }
  }

  if (Object.keys(updates).length) await order.update(updates, { transaction });
  const result = { statusAdvanced, previousStatus, status, paymentStatusChanged: 'payment_status' in updates };
  if (!statusAdvanced) return result;

  let historyNotes = notes;
  if (RTO_FAMILY.includes(status) && !RTO_FAMILY.includes(previousStatus)) {
    const units = await restoreRtoStockOnce(order, transaction, source, reason);
    if (units > 0) historyNotes += ` - Stock auto-restored: ${units} unit(s)`;
  }
  if (status === 'delivered' && order.user_id) {
    try {
      await loyaltyService.creditPoints(order.user_id, order.id, order.final_amount, order.brand_id || 1, { transaction });
    } catch (err) {
      logger.warn(`Loyalty credit skipped for order ${order.order_number}: ${err.message}`);
    }
  }

  await OrderStatusHistory.create({
    order_id: order.id,
    status,
    notes: updates.payment_status ? `${historyNotes}. Payment status: ${updates.payment_status}` : historyNotes,
    created_by: historyActor,
  }, { transaction });

  if (RETURN_RECEIPT.has(status) && !isCod) {
    deferTransactionEffect(transaction, `RTO refund ${order.order_number}`, () =>
      require('./refundService.js').autoRefundOnRtoReceipt(
        order.id, reason ? `RTO received at warehouse (${reason})` : 'Prepaid RTO received at warehouse', null
      ));
  }
  deferTransactionEffect(transaction, `status notice ${order.order_number}`, () =>
    publishShipmentStatus(order, status, previousStatus, reason));
  return result;
}

module.exports = { applyShipmentTransition };
