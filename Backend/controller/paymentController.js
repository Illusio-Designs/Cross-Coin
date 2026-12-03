const { Payment } = require('../model/paymentModel.js');
const { Order } = require('../model/orderModel.js');
const { User } = require('../model/userModel.js');
const { GuestUser } = require('../model/guestUserModel.js');
const { Op } = require('sequelize');
const { sequelize } = require('../config/db.js');
const razorpayService = require('../services/razorpayService');
const crypto = require('crypto');
const settingsHelper = require('../services/settingsHelper');
const { logger } = require('../config/logging.js');
const { sendFacebookEvent } = require('../integration/facebookPixel.js');
const { sendGAEvent, sendGARefund } = require('../integration/googleAnalytics.js');
const { committedTransaction } = require('../utils/committedTransaction.js');
const { OrderItem } = require('../model/orderItemModel.js');
const { setImmediate } = require('timers');

// ── Admin: Dashboard → Payments (services/paymentsAdminService.js) ─────────
// GET  /api/payments/admin/list?period=1|7|30&tab=all|paid|failed|pending|refund|cod|cancelled&q=&brandId=&page=&limit=
// GET  /api/payments/admin/summary?period=&brandId=
// GET  /api/payments/admin/mismatches?brandId=&refresh=1   (dry-run vs Razorpay, cached 10 min)
// POST /api/payments/admin/mismatches/fix { orderId } | { paymentId, action: 'create'|'refund' }   (admin only)
const paymentsAdmin = require('../services/paymentsAdminService.js');
const adminFail = (res, error, what) => {
    logger.error(`Payments admin: ${what} failed: ${error.message}`);
    res.status(500).json({ success: false, message: `Couldn’t load ${what} — please try again.` });
};

module.exports.adminListPayments = async (req, res) => {
    try { res.json({ success: true, ...(await paymentsAdmin.listPayments(req.query)) }); }
    catch (error) { adminFail(res, error, 'payments'); }
};

module.exports.adminPaymentsSummary = async (req, res) => {
    try { res.json({ success: true, ...(await paymentsAdmin.summary(req.query)) }); }
    catch (error) { adminFail(res, error, 'the payment totals'); }
};

module.exports.adminPaymentMismatches = async (req, res) => {
    try { res.json({ success: true, ...(await paymentsAdmin.mismatches({ brandId: req.query.brandId, refresh: req.query.refresh === '1' })) }); }
    catch (error) { adminFail(res, error, 'the Razorpay check'); }
};

const { istPaymentDay } = require('../services/sharedRazorpayPayments.js');

module.exports.adminMissingRazorpayOrders = async (req, res) => {
    const { date } = req.query;
    const day = istPaymentDay(date);
    if (!day) return res.status(400).json({ message: 'Choose one valid payment date.' });
    try {
        const result = await paymentsAdmin.findMissingRazorpayOrders(day);
        return res.json({ success: true, ...result, date });
    } catch (error) {
        return adminFail(res, error, 'the Razorpay missing-order scan');
    }
};

module.exports.adminCodRemittance = async (req, res) => {
    const date = req.method === 'POST' ? req.body?.date : req.query.date;
    const shipments = req.method === 'POST' ? req.body?.shipments : undefined;
    if (req.method === 'POST' && !Array.isArray(shipments)) {
        return res.status(400).json({ message: 'Select an iThink remittance CSV.' });
    }
    if (!istPaymentDay(date)) return res.status(400).json({ message: 'Choose one valid remittance date.' });
    try {
        const result = await require('../services/codRemittanceService.js').reconcileCod(date, shipments);
        return res.json({ success: true, ...result, date });
    } catch (error) {
        if (error.status === 400) return res.status(400).json({ message: error.message });
        return adminFail(res, error, 'the iThink COD remittance');
    }
};

module.exports.adminLookupRazorpayPayment = async (req, res) => {
    const { paymentRef } = req.params;
    if (!/^pay_[a-zA-Z0-9]{6,64}$/.test(paymentRef)) return res.status(400).json({ message: 'Enter a valid Razorpay payment ID starting with pay_.' });
    try {
        const { lookupRazorpayPayment } = require('../services/paymentReconciliationService.js');
        const result = await lookupRazorpayPayment(paymentRef, req.query?.date);
        if (result.error) return res.status(result.status).json({ message: result.error });
        const { localPaymentId, canCreate, canLink, ...lookup } = result;
        return res.json({ success: true, ...lookup });
    } catch (error) {
        return adminFail(res, error, 'the Razorpay payment');
    }
};

module.exports.adminFixPaymentMismatch = async (req, res) => {
    try {
        const r = await paymentsAdmin.fixMismatch(req.body || {}, { id: req.user.id, role: 'admin' });
        res.status(r.ok ? 200 : r.status || 500).json({ success: r.ok, changed: !!r.changed, message: r.message });
    } catch (error) {
        logger.error(`Payments admin: fix failed for ${JSON.stringify(req.body || {})}: ${error.message}`);
        res.status(500).json({ success: false, message: 'Couldn’t fix it — nothing was changed. Please try again.' });
    }
};

// Update order with payment details after successful payment
// Supports BOTH flows:
//   - NEW (payment-first): reservation_id on payment record → create order from session
//   - OLD (legacy): orderId in request → confirm existing order
module.exports.updateOrderPayment = async (req, res) => {
  try {
    const { orderId, razorpayPaymentId, razorpayOrderId, razorpaySignature, reservation_id } = req.body;
    
    logger.info('Updating order payment:', { orderId, razorpayPaymentId, razorpayOrderId, reservation_id });

    if (!razorpayPaymentId || !razorpayOrderId || !razorpaySignature) {
      return res.status(400).json({ message: 'razorpayPaymentId, razorpayOrderId, and razorpaySignature are required' });
    }

    // The Razorpay order belongs to one brand's account: take the brand from
    // our pending payment row (or the checkout session) and verify with that
    // brand's secret — not always brand 1.
    const stockReservation = require('../services/stockReservationService.js');
    const pendingRow = await Payment.findOne({ where: { razorpay_order_id: razorpayOrderId, amount_paid: { [Op.gt]: 0 } }, order: [['id', 'ASC']] });
    const session = await stockReservation.getReservationByRazorpayOrder(razorpayOrderId);
    const brandId = (pendingRow && pendingRow.brand_id) || (session && session.brand_id) || 1;

    const isValidSignature = await razorpayService.verifySignature(
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      brandId
    );

    if (!isValidSignature) {
      return res.status(400).json({ message: 'Invalid payment signature' });
    }

    if ((!session && !pendingRow?.order_id) || (orderId && pendingRow?.order_id && String(orderId) !== String(pendingRow.order_id))) {
      return res.status(409).json({ message: 'We are still matching this payment to its order. Please do not pay again.' });
    }
    if (pendingRow?.order_id && pendingRow.transaction_id === razorpayPaymentId && ['successful', 'completed'].includes(pendingRow.status)) {
      const saved = await Order.findByPk(pendingRow.order_id);
      if (saved?.payment_status === 'paid' && Number(saved.brand_id) === Number(brandId)) {
        return res.json({ success: true, message: 'Payment already processed', order: saved });
      }
    }
    let payment;
    try { payment = await razorpayService.getPayment(razorpayPaymentId, brandId); }
    catch (error) {
      return res.status(502).json({ message: 'We could not confirm the Razorpay payment yet. Please do not pay again.' });
    }
    if (payment?.id !== razorpayPaymentId || payment.order_id !== razorpayOrderId) {
      return res.status(409).json({ message: 'This payment does not belong to the checkout.' });
    }
    if (payment.status !== 'captured') {
      return res.status(202).json({ success: false, code: 'CHECKOUT_CONFIRMATION_PENDING',
        message: 'We are still confirming your Razorpay payment. Please do not pay again.' });
    }
    const { order, changed } = await require('../services/razorpayCaptureService.js').completeNativeCapture(payment, {
      record: pendingRow, session, signature: razorpaySignature, source: 'verify', req,
    });
    res.json({ success: true, message: changed ? 'Payment verified and order saved' : 'Payment already processed', order });
    if (!changed || session) return;

    // Analytics (non-blocking)
    setImmediate(async () => {
      try {
        const [items, orderUser, guestUser, shippingAddr] = await Promise.all([
          OrderItem.findAll({
            where: { order_id: order.id },
            include: [{ model: require('../model/productModel.js').Product, as: 'Product', attributes: ['id', 'name'] }]
          }),
          order.user_id ? User.findByPk(order.user_id, { attributes: ['email', 'username'] }) : null,
          order.guest_user_id ? GuestUser.findByPk(order.guest_user_id, { attributes: ['email', 'firstName', 'lastName', 'phone'] }) : null,
          order.shipping_address_id ? require('../model/shippingAddressModel.js').ShippingAddress.findByPk(order.shipping_address_id) : null,
        ]);
        const email = orderUser?.email || guestUser?.email || null;
        const phone = shippingAddr?.phone || guestUser?.phone || null;
        let firstName, lastName;
        if (orderUser) {
          const parts = (orderUser.username || '').trim().split(/\s+/);
          firstName = parts[0] || null;
          lastName = parts.slice(1).join(' ') || null;
        } else {
          firstName = guestUser?.firstName || null;
          lastName = guestUser?.lastName || null;
        }
        const eventPayload = {
          brand_id: order.brand_id || 1, external_id: order.user_id || null, order_number: order.order_number,
          total_amount: parseFloat(order.final_amount), final_amount: parseFloat(order.final_amount),
          currency: 'INR', ip_address: req.ip || null, user_agent: req.headers['user-agent'] || null,
          email, phone, first_name: firstName, last_name: lastName,
          zip_code: shippingAddr?.pincode || null, city: shippingAddr?.city || null,
          state: shippingAddr?.state || null, country: 'in',
          fbc: req.body?.fbc || req.cookies?._fbc || null, fbp: req.body?.fbp || req.cookies?._fbp || null,
          marketing_consent: req.body?.marketing_consent, consent_session_id: req.cookies?.session_id || null,
          items: items.map(i => ({ product_id: i.product_id, quantity: i.quantity, price: parseFloat(i.price || 0), name: i.Product?.name || '' })),
        };
        await Promise.allSettled([
              Promise.resolve().then(() => sendFacebookEvent('Purchase', eventPayload)),
              Promise.resolve().then(() => sendGAEvent('purchase', eventPayload)),
            ]).then((results) => {
              const failed = results.find((result) => result.status === 'rejected');
              if (failed) throw failed.reason;
            });
      } catch (err) { logger.error('Analytics Purchase event error:', err.message); }
    });

  } catch (error) {
    logger.error('Error updating order payment:', error);
    res.status(error.status || 500).json({ message: error.status ? error.message : 'We could not confirm your order yet. Please do not pay again.' });
  }
};

// Handle explicit payment failure reported by the client (Razorpay payment.failed event)
module.exports.handlePaymentFailure = async (req, res) => {
  try {
    const { orderId, razorpayOrderId, errorCode, errorDescription } = req.body;

    if (!orderId || !razorpayOrderId) {
      return res.status(400).json({ message: 'orderId and razorpayOrderId are required' });
    }

    // Validate that this razorpay order was actually created by us, for THIS
    // order, and that the caller owns the order (route requires login).
    const existingPayment = await Payment.findOne({
      where: { razorpay_order_id: razorpayOrderId }
    });
    if (!existingPayment) {
      return res.status(403).json({ message: 'Unknown razorpay order' });
    }
    if (String(existingPayment.order_id) !== String(orderId)) {
      return res.status(403).json({ message: 'This payment does not belong to that order' });
    }

    const order = await Order.findByPk(orderId);
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }
    const { hasAnyRole, STAFF_ROLES } = require('../middleware/authMiddleware.js');
    if (order.user_id !== req.user.id && !hasAnyRole(req.user, STAFF_ROLES)) {
      return res.status(403).json({ message: 'Access denied' });
    }

    await require('../services/razorpayCaptureService.js').recordNativeFailure(
      existingPayment, razorpayOrderId, errorDescription ? `${errorCode || 'PAYMENT_FAILED'}: ${errorDescription}` : 'Payment failed',
    );

    logger.info(`Payment failure recorded for order ${orderId}, razorpay_order_id: ${razorpayOrderId}`);
    res.json({ success: true, message: 'Payment failure recorded' });
  } catch (error) {
    logger.error('Error recording payment failure:', error);
    res.status(500).json({ message: 'Failed to record payment failure', error: error.message });
  }
};

// Razorpay Webhook — server-to-server event handler (Task 13)
// Route must be registered with express.raw() middleware, NOT express.json()
// so req.rawBody is available for signature verification.
module.exports.razorpayWebhook = async (req, res) => {
  try {
    // Verify x-razorpay-signature header
    const receivedSig = req.headers['x-razorpay-signature'];
    if (!receivedSig) {
      return res.status(400).json({ message: 'Missing signature header' });
    }

    const rawBody = req.rawBody || req.body;
    const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : JSON.stringify(rawBody);

    // Each brand has its own Razorpay account and webhook secret. Try the
    // brand of the payment the event is about first, then every other brand
    // that has a secret (refund events, payments we have no row for).
    let parsed = req.body;
    if (Buffer.isBuffer(parsed)) { try { parsed = JSON.parse(bodyStr); } catch (_) { parsed = {}; } }
    const rzpOrderRef = parsed?.payload?.payment?.entity?.order_id || null;
    const brandIds = [];
    if (rzpOrderRef) {
      const row = await Payment.findOne({ where: { razorpay_order_id: rzpOrderRef }, attributes: ['brand_id'] });
      if (row && row.brand_id) brandIds.push(Number(row.brand_id));
    }
    const [secretRows] = await sequelize.query("SELECT DISTINCT brand_id FROM brand_settings WHERE `key` = 'RAZORPAY_WEBHOOK_SECRET'");
    for (const r of secretRows || []) if (!brandIds.includes(Number(r.brand_id))) brandIds.push(Number(r.brand_id));
    if (!brandIds.includes(1)) brandIds.push(1); // env fallback lives under brand 1

    const received = Buffer.from(String(receivedSig));
    let configured = false;
    let verified = false;
    for (const b of brandIds) {
      const secret = await settingsHelper.getSetting(b, 'RAZORPAY_WEBHOOK_SECRET');
      if (!secret) continue;
      configured = true;
      const expected = Buffer.from(crypto.createHmac('sha256', secret).update(bodyStr).digest('hex'));
      if (expected.length === received.length && crypto.timingSafeEqual(expected, received)) { verified = true; break; }
    }
    if (!configured) {
      logger.error('RAZORPAY_WEBHOOK_SECRET not configured — rejecting webhook');
      return res.status(400).json({ message: 'Webhook not configured' });
    }
    if (!verified) {
      logger.warn('Razorpay webhook: invalid signature');
      return res.status(400).json({ message: 'Invalid signature' });
    }

    const event = parsed;
    const eventId = req.headers['x-razorpay-event-id'] || event.id;
    const eventType = event.event;

    // Idempotency: skip if already processed. The event is recorded only
    // AFTER it was handled, so a failure answers 5xx and Razorpay retries it.
    if (eventId) {
      try {
        const [existing] = await sequelize.query(
          `SELECT id FROM webhooks_log WHERE event_id = ? LIMIT 1`,
          { replacements: [eventId] }
        );
        if (existing && existing.length > 0) {
          logger.info(`Razorpay webhook: duplicate event ${eventId}, skipping`);
          return res.status(200).json({ status: 'duplicate' });
        }
      } catch (dbErr) {
        // webhooks_log table may not exist yet — non-fatal, continue processing
        logger.warn('webhooks_log lookup skipped:', dbErr.message);
      }
    }

    // Handle payment.captured — mark order as paid
    if (eventType === 'payment.captured') {
      const payment = event.payload?.payment?.entity;
      if (payment) {
        const rzpOrderId = payment.order_id;
        const rzpPaymentId = payment.id;

        const stockReservation = require('../services/stockReservationService.js');
        if (!rzpPaymentId) return res.status(200).json({ status: 'ignored' });
        const paymentRecord = rzpOrderId && await Payment.findOne({
          where: { razorpay_order_id: rzpOrderId, amount_paid: { [Op.gt]: 0 } },
        });
        if (paymentRecord?.payment_gateway !== 'CustomCheckout') {
          const session = rzpOrderId && await stockReservation.getReservationByRazorpayOrder(rzpOrderId);
          if (session || paymentRecord?.order_id) {
            await require('../services/razorpayCaptureService.js').completeNativeCapture(payment, {
              record: paymentRecord, session, source: 'webhook',
            });
          } else {
            await require('../services/prepaidOrderRecovery.js').handleCapture(payment);
          }
        }
      }
    }

    // Handle payment.failed
    if (eventType === 'payment.failed') {
      const payment = event.payload?.payment?.entity;
      if (payment) {
        const paymentRecord = payment.order_id && await Payment.findOne({
          where: { razorpay_order_id: payment.order_id, amount_paid: { [Op.gt]: 0 } },
        });
        if (paymentRecord?.status === 'pending') {
          await require('../services/razorpayCaptureService.js').recordNativeFailure(
            paymentRecord, payment.order_id, payment.error_description || 'Payment failed via webhook',
          );
        }
      }
    }

    // Tracked refunds settle through the same ledger as API responses and polling.
    // Older rows retain the legacy webhook handling below.
    if (eventType === 'refund.processed' || eventType === 'refund.failed') {
      const refund = event.payload?.refund?.entity;
      if (refund?.id) {
        const refundService = require('../services/refundService.js');
        const refundRow = await refundService.findRazorpayRefundAttempt(refund);
        if (!refundRow) {
          if (/^pending-[0-9a-f]{30}$/.test(String(refund.receipt || ''))) throw new Error('Razorpay refund attempt is not available yet.');
          logger.warn(`Razorpay ${eventType}: no local refund row for ${refund.id}`);
        } else if (refundRow.status === 'refund_pending' || refundService.isTrackedRefund(refundRow)) {
          await refundService.settleRazorpayRefund(refundRow, refund, eventType === 'refund.processed' ? 'processed' : 'failed');
        } else if (eventType === 'refund.processed') {
          await committedTransaction(sequelize, async (t, afterCommit) => {
            const current = await Payment.findByPk(refundRow.id, { transaction: t, lock: true });
            if (!current || current.status === 'failed' || /processed by Razorpay/.test(current.notes || '')) return;
            await current.update({ notes: `${current.notes || ''} · processed by Razorpay ${new Date().toISOString().slice(0, 10)}`.trim() }, { transaction: t });
            const order = await Order.findOne({ where: { id: current.order_id, brand_id: current.brand_id }, transaction: t });
            if (order) afterCommit(`GA4 refund ${refund.id}`, () => sendGARefund(order, Number(refund.amount ?? -current.amount_paid)));
          });
        } else if (refundRow.status !== 'failed') {
          const { OrderStatusHistory } = require('../model/orderStatusHistoryModel.js');
          const reason = refund.notes?.reason || refund.error_description || 'Razorpay reported the refund as failed';
          await sequelize.transaction(async (t) => {
            await refundRow.update({ status: 'failed', notes: `${refundRow.notes || ''} · FAILED: ${reason}`.trim() }, { transaction: t });
            const original = refund.payment_id
              ? await Payment.findOne({ where: { transaction_id: refund.payment_id }, transaction: t })
              : null;
            if (original && ['refunded', 'partial_refund'].includes(original.status)) {
              await original.update({ status: 'refund_pending' }, { transaction: t });
            }
            const order = await Order.findByPk(refundRow.order_id, { transaction: t });
            if (order) {
              await order.update({ payment_status: 'refund_pending' }, { transaction: t });
              await OrderStatusHistory.create({
                order_id: order.id, status: order.status,
                notes: `Refund ${refund.id} FAILED at Razorpay (₹${(Number(refund.amount) || 0) / 100}). Retry the refund.`,
              }, { transaction: t });
              const { Return } = require('../model/returnModel.js');
              await Return.update(
                { status: 'received', refunded_at: null, admin_note: `Razorpay refund ${refund.id} failed — issue the refund again.` },
                { where: { order_id: order.id, status: 'refunded' }, transaction: t }
              );
            }
          });
          logger.error(`Razorpay refund ${refund.id} FAILED for payment ${refund.payment_id} — order moved to refund_pending`);
        }
      }
    }

    if (eventId) {
      try {
        await sequelize.query(
          `INSERT IGNORE INTO webhooks_log (event_id, event_type, processed_at) VALUES (?, ?, NOW())`,
          { replacements: [eventId, eventType] }
        );
      } catch (dbErr) {
        logger.warn('webhooks_log insert skipped:', dbErr.message);
      }
    }
    res.status(200).json({ status: 'ok' });
  } catch (error) {
    logger.error('Razorpay webhook error:', error.message);
    res.status(500).json({ message: 'Webhook processing failed' });
  }
};
