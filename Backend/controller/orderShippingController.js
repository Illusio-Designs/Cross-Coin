const { hasInventoryHold } = require('../utils/orderInventory.js');
const { Order } = require("../model/orderModel.js");
const { OrderItem } = require("../model/orderItemModel.js");
const { OrderStatusHistory } = require("../model/orderStatusHistoryModel.js");
const { Product } = require("../model/productModel.js");
const { ProductVariation } = require("../model/productVariationModel.js");
const { ShippingAddress } = require("../model/shippingAddressModel.js");
const { Payment } = require("../model/paymentModel.js");
const { User } = require("../model/userModel.js");
const { GuestUser } = require("../model/guestUserModel.js");
const Brand = require("../model/brandModel.js");
const { OrderShipment } = require("../model/orderShipmentModel.js");
const { Op } = require("sequelize");
const { sequelize } = require("../config/db.js");
const { logger } = require("../config/logging.js");
const { setImmediate } = require("timers");
const settingsHelper = require("../services/settingsHelper");
const shippingValidationService = require('../services/shippingValidationService.js');
const shippingProviderFactory = require('../services/shippingProviderFactory.js');
const loyaltyService = require('../services/loyaltyService.js');
const { getAddressHash } = require('../services/addressQualityService.js');
const { AddressQualityScore } = require('../model/addressQualityScoreModel.js');
const { auditLog: orderAuditLog } = require('../services/orderService.js');
const crypto = require('crypto');
const { deferTransactionEffect, commitTransaction, rollbackTransaction } = require('../utils/transactionEffects.js');
const { paymentStatusAfterCancellation, cancellationRefundInfo } = require('../services/orderPaymentPolicy.js');

// Use the same courier progression rules for pushed scans and tracking polls.
const { shouldAdvanceOrderStatus } = require('../services/shipmentStatusPolicy.js');

// ── Shipping sync retry policy ──────────────────────────────────────────────
// A transient failure (provider timeout / 5xx / auth blip) is worth retrying.
// A PERMANENT failure (bad address, non-serviceable pincode, no serviceable
// courier) will NEVER succeed on retry — retrying it just burns courier API
// calls + DB connections and, worse, re-fires the admin alert every cron cycle.
// So we detect permanent failures and "park" the order past the retry cap in a
// single attempt instead of grinding through 5 pointless retries forever.
const MAX_SYNC_ATTEMPTS = 5;      // transient failures retry up to this many times
const PARKED_ATTEMPTS = 999;      // sentinel: give up + admin already alerted, never retry/alert again

// Signatures of failures that cannot be fixed by retrying — they need a human
// (fix the address, or the customer's pincode simply isn't serviceable).
// NOTE: deliberately does NOT include the aggregate "no courier available / all
// couriers failed" message — that one is ambiguous (a transient provider outage
// produces it too). Whether an all-couriers-failed outcome is permanent is
// decided by autoSelectCourierWithFallback, which inspects each courier's own
// error and only flags permanent when EVERY attempt failed permanently.
const PERMANENT_FAILURE_PATTERNS = [
  /not\s+serviceable|unserviceable/i,
  /not\s+deliverable/i,
  /invalid\s+pin\s*code/i,
  /is\s+missing/i,              // validation: address/name/city/state/phone missing
  /must\s+be\s+(a\s+valid|exactly|6\s+digits)/i,
  /no\s+items/i,
  /no\s+customer/i,
];
function isPermanentShippingFailure(message) {
  if (!message) return false;
  const text = String(message);
  return PERMANENT_FAILURE_PATTERNS.some((re) => re.test(text));
}
module.exports.isPermanentShippingFailure = isPermanentShippingFailure;

/**
 * Pick the right shipping service for an order.
 *  - If the order already has a shipment row, reuse that provider (you can't
 *    update tracking on iThink for an order that was created in Shipping, etc).
 *  - Otherwise fall back to the brand's currently-active SHIPPING_PROVIDER.
 * Returns { service, name }.
 */
async function resolveProviderForOrder(order) {
  const brandId = order?.brand_id || 1;

  // Prefer the provider recorded at sync time. A waybill is only meaningful
  // on the provider that issued it — querying tracking on a different one
  // returns "No tracking data found".
  if (order?.id) {
    try {
      const shipment = await OrderShipment.findOne({
        where: { order_id: order.id },
        attributes: ['provider'],
      });
      if (shipment?.provider) {
        const service = shippingProviderFactory.getProviderByName(shipment.provider, brandId);
        logger.debug(`📦 Using provider ${shipment.provider} (from order_shipments) for order ${order.order_number}`);
        return { service, name: shipment.provider };
      }
    } catch (err) {
      logger.warn(`Could not read shipment provider for order ${order.id}: ${err.message}`);
    }
  }

  // Fallback: brand's current SHIPPING_PROVIDER setting (for un-synced orders).
  const name = await shippingProviderFactory.getProviderName(brandId);
  const service = await shippingProviderFactory.getShippingProvider(brandId);
  logger.debug(`📦 Using provider ${name} (brand default) for brand ${brandId}`);
  return { service, name };
}

// Exposed so other modules (e.g. orderService.cancelOrder) can route a call
// to the provider that actually issued the AWB.
module.exports.resolveProviderForOrder = resolveProviderForOrder;
// Exposed so the integration queue worker can auto-select a courier off the
// request path (see services/integrationQueueWorkers.js → shipping:sync-order).
module.exports.autoSelectCourierWithFallback = autoSelectCourierWithFallback;

const {
  getIThinkRoute, describeIThinkRoute, isCourierExcluded, courierKey,
  discoverIThinkCouriers, orderIThinkOptions, isQuotedIThinkService, isCourierRouteRejection, isUnconfirmedIThinkBooking, ITHINK_RECOVERY_ORDER_STATES, canRecoverIThinkBooking, isActiveIThinkRecovery, makeRecoveryStatus, isIThinkCod,
} = require('../services/iThinkCourierRouting.js');

// Build the eligible courier list before booking. An explicit pick takes priority,
// followed by Delhivery and Shadowfax. Advance only on a definitive rejection.
async function autoSelectCourierWithFallback(order, provider, transaction = null, selected = null, recovery = null) {
  if (!order.ShippingAddress || !order.OrderItems) {
    const reloaded = await Order.findByPk(order.id, {
      transaction,
      include: [{ model: ShippingAddress, as: 'ShippingAddress' }, { model: OrderItem, as: 'OrderItems' }],
    });
    if (reloaded) {
      order.ShippingAddress ||= reloaded.ShippingAddress;
      order.OrderItems ||= reloaded.OrderItems;
    }
  }

  const destination = String(order.ShippingAddress?.pincode || '').trim();
  if (!/^\d{6}$/.test(destination)) {
    return { success: false, permanent: true, error: 'The delivery pincode must be exactly 6 digits.' };
  }
  if (!order.OrderItems?.length) return { success: false, permanent: true, error: 'Order has no items.' };

  const route = await getIThinkRoute(order);
  if (!/^\d{6}$/.test(route.from)) {
    return { success: false, permanent: true, error: 'Set a valid iThink pickup pincode in Shipping settings.' };
  }

  const tried = new Set();
  const tryCourier = async (courier, source) => {
    const key = courierKey(courier);
    if (tried.has(key) || isCourierExcluded(route, courier.logistics)) return null;
    tried.add(key);

    const args = [order, transaction, provider, 'ithink', courier.logistics, courier.s_type];
    if (recovery) args.push(recovery.bookingError);
    const result = await module.exports.enhancedSyncSingleOrder(...args);
    if (result.success) {
      logger.info(`[auto-courier] ${order.order_number}: booked with ${key}`);
      return { success: true, courier: result.courier || courier.logistics,
        selection: { courier: key, source, paymentMode: route.paymentMode, pickupPincode: route.from, deliveryPincode: route.to },
        result: { ...result, selection: { courier: key, source } } };
    }
    if (result.requiresReview || !result.courierRejected) return result;
    logger.info(`[auto-courier] ${order.order_number}: ${key} rejected ${describeIThinkRoute(route)}`);
    return null;
  };

  // Get the exact forward shipment quote and the general pincode matrix.
  // Reviewed retries use explicit quoted services even if the matrix omits them.
  const [rateReply, matrixReply] = await Promise.allSettled([
    discoverIThinkCouriers(provider, route, false),
    discoverIThinkCouriers(provider, route, true),
  ]);
  if (rateReply.status === 'rejected') logger.warn(`[auto-courier] ${order.order_number}: rate check failed: ${rateReply.reason.message}`);
  if (matrixReply.status === 'rejected') logger.warn(`[auto-courier] ${order.order_number}: pincode check failed: ${matrixReply.reason.message}`);
  const rates = rateReply.status === 'fulfilled' ? rateReply.value : [];
  const matrix = matrixReply.status === 'fulfilled' ? matrixReply.value : null;
  const rateByKey = new Map(rates.map((courier) => [courierKey(courier), courier]));
  const candidates = matrix === null ? rates : matrix.map((courier) => {
    const quoted = rateByKey.get(courierKey(courier));
    return quoted ? { ...courier, raw: { ...courier.raw, ...quoted } } : courier;
  });
  const source = matrix === null ? 'rate check' : 'pickup and delivery pincode check';
  const selectedKey = selected ? courierKey({
    logistics: String(selected.logistics || '').trim().toLowerCase(),
    s_type: String(selected.s_type || 'surface').trim().toLowerCase(),
  }) : null;
  const firstCarriers = ['delhivery', 'shadowfax'];
  const quotedServices = orderIThinkOptions(rates.filter(courier =>
    (recovery || firstCarriers.includes(courier.logistics)) && isQuotedIThinkService(courier, route)), route);
  const eligible = new Map();
  for (const [options, eligibilitySource] of [
    [quotedServices, 'forward shipment quote'],
    [orderIThinkOptions(candidates, route), source],
  ]) {
    for (const courier of options) {
      const key = courierKey(courier);
      if (key !== recovery?.skipCourier && !eligible.has(key)) {
        eligible.set(key, { courier, source: eligibilitySource });
      }
    }
  }

  const selectedOption = selectedKey ? eligible.get(selectedKey) : null;
  if (selectedKey && !selectedOption) {
    logger.info(`[auto-courier] ${order.order_number}: selected ${selectedKey} cannot carry ${describeIThinkRoute(route)}; choosing a serviceable courier`);
  }
  const options = [...eligible.values()];
  const preferred = firstCarriers.map(carrier => options.find(option =>
    option.courier.logistics === carrier && (!recovery || option.source === 'forward shipment quote')));
  for (const option of new Set([selectedOption, ...preferred, ...options])) {
    if (!option) continue;
    const result = await tryCourier(option.courier, option.source);
    if (result) return result;
  }

  // The operator already confirmed there was no shipment. Give the previously
  // rejected service one last opportunity only with a fresh, exact quote and
  // only after every other candidate gave a definitive route rejection.
  const previouslyRejected = quotedServices.find(courier => courierKey(courier) === recovery?.skipCourier);
  if (previouslyRejected) {
    const result = await tryCourier(previouslyRejected, 'forward shipment quote');
    if (result) return result;
  }

  const shippingRoute = describeIThinkRoute(route);
  if (matrix === null && !rates.length) {
    return { success: false, permanent: false, error: `iThink could not confirm courier availability for ${shippingRoute}. Try booking again.` };
  }
  const attempted = [...tried].join(', ');
  return {
    success: false,
    permanent: true,
    notServiceable: true,
    error: attempted
      ? `No eligible iThink courier accepted ${shippingRoute}. Tried: ${attempted}.`
      : recovery?.skipCourier
        ? `iThink returned no other eligible courier service for ${shippingRoute}.`
        : `iThink returned no eligible courier for ${shippingRoute}.`,
  };
}

// ── Dual-write helper: sync shipment data to order_shipments table ──────
async function upsertShipment(orderId, data, transaction = null) {
  try {
    const opts = transaction ? { transaction } : {};
    const existing = await OrderShipment.findOne({ where: { order_id: orderId }, ...opts });
    const payload = {
      order_id: orderId,
      provider: data.provider || existing?.provider || 'ithink',
      provider_order_id: data.provider_order_id || data.shipping_order_id || null,
      waybill: data.waybill || data.shipping_waybill || null,
      tracking_number: data.tracking_number || null,
      tracking_url: data.tracking_url || null,
      route_code: data.route_code || data.shipping_route_code || null,
      courier_id: data.courier_id || data.shipping_courier_id || null,
      courier_name: data.courier_name || null,
      label_url: data.label_url || data.shipping_label_url || null,
      label_downloaded: data.label_downloaded ?? data.shipping_label_downloaded ?? false,
      label_downloaded_at: data.label_downloaded_at || data.shipping_label_downloaded_at || null,
      label_downloaded_by: data.label_downloaded_by || data.shipping_label_downloaded_by || null,
      sync_status: data.sync_status || data.shipping_sync_status || 'pending',
      sync_attempts: data.sync_attempts ?? data.shipping_sync_attempts ?? 0,
      sync_error: data.sync_error || data.shipping_sync_error || null,
      last_synced_at: data.last_synced_at || data.shipping_last_synced_at || null,
    };
    // Remove undefined values
    Object.keys(payload).forEach(k => payload[k] === undefined && delete payload[k]);
    if (existing) {
      await existing.update(payload, opts);
    } else {
      await OrderShipment.create(payload, opts);
    }
  } catch (err) {
    logger.warn(`upsertShipment failed for order ${orderId}: ${err.message}`);
  }
}

// Handle Shipping webhook for order updates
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

module.exports.handleShippingWebhook = async (req, res) => {
  const transaction = await sequelize.transaction();
  let webhookEventId = null;   // hoisted so the catch can flag a failed event

  try {
    const raw = req.body || {};
    // Log the RAW payload so the exact iThink shape is visible in production the
    // first time a real webhook lands (helps confirm/adjust the field mapping).
    logger.info('🔔 Shipping webhook received: ' + JSON.stringify(raw).slice(0, 800));

    // Both iThink and Shipping POST here, and iThink may nest a single shipment
    // under `data` (object or array). Normalise across every field name we've
    // seen so the handler works regardless of provider/version.
    const d = Array.isArray(raw.data) ? (raw.data[0] || {})
      : (raw.data && typeof raw.data === 'object' ? raw.data : raw);
    const pick = (...keys) => {
      for (const k of keys) {
        if (raw[k] != null && raw[k] !== '') return raw[k];
        if (d[k] != null && d[k] !== '') return d[k];
      }
      return undefined;
    };
    const waybill       = pick('waybill', 'awb', 'awb_number', 'awbno', 'tracking_number');
    const status        = pick('status', 'current_status', 'current_status_code', 'shipment_status', 'scan_status');
    const courier_name  = pick('courier_name', 'logistic', 'logistic_name', 'courier', 'carrier');
    const order_id      = pick('order_id', 'reference_no', 'refnum', 'order_number', 'reference', 'client_order_id');
    const remark        = pick('remark', 'remarks', 'message', 'instructions', 'status_remark');
    const delivery_date = pick('delivery_date', 'delivered_date', 'deliveredDate');
    const rto_reason    = pick('rto_reason', 'return_reason', 'ndr_reason');

    if (!waybill && !order_id) {
      // iThink's webhook panel sends a test/verification request with a sample
      // or empty body. A 400 here makes the panel mark the URL invalid and stop
      // deliveries entirely, so acknowledge pings with a 200 instead.
      await rollbackTransaction(transaction);
      logger.info('🔔 Shipping webhook ping (no waybill/order id) — acknowledged.');
      return res.status(200).json({ success: true, message: 'Webhook endpoint reachable' });
    }

    // ── Deduplicate + persist the raw event ──────────────────────────────────
    // event_key collapses repeat deliveries of the SAME status; distinct
    // statuses (out for delivery → delivered) get distinct keys, so a real
    // transition is never suppressed but an exact duplicate is. Stored on a
    // separate connection (no txn) so the audit row survives a later rollback.
    const mappedIncoming = status
      ? shippingProviderFactory.getProviderByName('ithink', 1).mapShippingStatusToCrossCoin(status)
      : null;
    const eventKey = (waybill || order_id)
      ? `ithink:${waybill || order_id}:${String(status || '').toLowerCase().trim()}:${delivery_date || ''}`
      : crypto.createHash('sha256').update(JSON.stringify(raw)).digest('hex');

    try {
      const [dup] = await sequelize.query(
        'SELECT id, processed FROM shipment_webhook_events WHERE event_key = ? LIMIT 1',
        { replacements: [eventKey] }
      );
      if (dup.length && dup[0].processed) {
        await rollbackTransaction(transaction);
        logger.info(`↩︎ Duplicate shipping webhook ignored (event_key=${eventKey})`);
        return res.status(200).json({ success: true, message: 'Webhook already processed (duplicate)' });
      }
      if (dup.length) {
        webhookEventId = dup[0].id;   // a previous attempt failed — reprocess it
      } else {
        const [ins] = await sequelize.query(
          `INSERT INTO shipment_webhook_events
             (provider, event_key, waybill, order_ref, courier_status, mapped_status, payload, processed, createdAt)
           VALUES ('ithink', ?, ?, ?, ?, ?, ?, false, NOW())`,
          { replacements: [eventKey, waybill || null, order_id || null, status || null, mappedIncoming, JSON.stringify(raw).slice(0, 60000)] }
        );
        webhookEventId = ins?.insertId ?? null;
      }
    } catch (err) {
      // Never let audit-storage failure break the actual status update.
      logger.warn('shipment_webhook_events store failed: ' + err.message);
    }

    // Reverse (return) pickup AWBs belong to a Return, not the forward order —
    // advance the return and stop, so a reverse 'delivered' never touches the
    // order that was originally shipped.
    try {
      const { applyReversePickupEvent } = require('./returnController.js');
      if (waybill && await applyReversePickupEvent(waybill, status)) {
        await rollbackTransaction(transaction);
        if (webhookEventId) {
          sequelize.query(
            "UPDATE shipment_webhook_events SET processed = true, processedAt = NOW(), processing_error = NULL WHERE id = ?",
            { replacements: [webhookEventId] }
          ).catch(() => {});
        }
        return res.status(200).json({ success: true, message: 'Reverse pickup event applied to return' });
      }
    } catch (e) {
      logger.warn('reverse pickup webhook handling failed: ' + e.message);
    }

    // Find order by Shipping waybill or order ID. Only include the identifiers
    // the payload actually carries — Sequelize throws on an `undefined` WHERE
    // value, and iThink's events often send just the AWB with no order id.
    const lookup = [];
    if (waybill) lookup.push({ shipping_waybill: String(waybill) });
    if (order_id) {
      lookup.push({ shipping_order_id: String(order_id) });
      lookup.push({ order_number: String(order_id) });
    }
    const order = await Order.findOne({
      where: { [Op.or]: lookup },
      include: [
        { model: User, as: "User", attributes: ["id", "email", "username"] },
        {
          model: GuestUser,
          as: "GuestUser",
          attributes: ["id", "email", "firstName", "lastName"],
        },
        {
          model: Payment,
          as: "Payment"
        }
      ],
      transaction,
      lock: true,
    });

    if (!order) {
      // Unknown waybill/order — usually the panel's dummy test event (e.g.
      // waybill 1234567890) or an event for an order that predates us. A 404
      // makes some courier panels retry or count the webhook as failing, so
      // acknowledge with 200 and mark the stored event as ignored instead.
      logger.info(`🔔 Shipping webhook for unknown waybill/order (${waybill || order_id}) — acknowledged and ignored.`);
      await rollbackTransaction(transaction);
      if (webhookEventId) {
        sequelize.query(
          "UPDATE shipment_webhook_events SET processed = true, processedAt = NOW(), processing_error = 'ignored: no matching order' WHERE id = ?",
          { replacements: [webhookEventId] }
        ).catch(() => {});
      }
      return res.status(200).json({ success: true, message: 'No matching order — event ignored' });
    }

    logger.debug(`📦 Processing webhook for Order: ${order.order_number}, Current Status: ${order.status}`);

    // Update order with Shipping tracking information
    const updateData = {};
    if (waybill) updateData.tracking_number = waybill;
    if (courier_name) updateData.courier_name = courier_name;

    // Map Shipping status to our order status — but only ever move FORWARD.
    let orderStatus = order.status;
    const prevOrderStatus = order.status;
    let statusAdvanced = false;
    let webhookNotes = `Shipping webhook: ${status}`;

    if (status) {
      const mappedStatus = mappedIncoming;
      if (shouldAdvanceOrderStatus(order.status, mappedStatus)) {
        orderStatus = mappedStatus;
        updateData.status = orderStatus;
        statusAdvanced = true;

        if (waybill) webhookNotes += ` - AWB: ${waybill}`;
        if (courier_name) webhookNotes += ` - Courier: ${courier_name}`;
        if (remark) webhookNotes += ` - Remark: ${remark}`;
        if (rto_reason) webhookNotes += ` - RTO Reason: ${rto_reason}`;
      } else {
        // Stale / out-of-order / duplicate scan — keep the order where it is.
        // The raw event is still stored above for the audit trail; we just
        // don't let it drag the order status backward.
        logger.info(`↩︎ Non-forward status "${mappedStatus}" ignored for ${order.order_number} (current: ${order.status})`);
        webhookNotes = `Shipping webhook (kept ${order.status}, ignored non-forward ${mappedStatus})`;
      }
    }

    // ===== AUTOMATIC RTO HANDLING =====
    if (orderStatus === 'rto' && order.status !== 'rto') {
      logger.debug(`🔄 Automatic RTO processing initiated for Order: ${order.order_number}`);

      // Update payment status for COD orders — NO refund (nothing was paid).
      // Rule: COD cancellations and RTO orders → no refund initiated.
      if (order.payment_type === 'cod') {
        updateData.payment_status = 'failed';
        logger.debug(`💳 COD payment marked as failed for RTO order (no refund due)`);
      }

      // Prepaid RTO — do NOT refund yet and do NOT mark it 'refunded'. Rule: the
      // refund is initiated ONLY after the returned product is received and
      // confirmed at the warehouse (order status 'rto delivered'/'returned_rto',
      // handled below). Here we only park the payment at 'refund_pending' so the
      // books stay honest — the money has not moved.
      if (order.payment_type !== 'cod' && order.payment_status === 'paid') {
        updateData.payment_status = 'refund_pending';

        const payment = order.Payment || null;
        if (payment) {
          await payment.update({
            status: 'refund_pending',
            notes: `RTO started — refund pending warehouse receipt. Reason: ${rto_reason || 'Return to Origin'}`
          }, { transaction });

          logger.debug(`⏳ Prepaid RTO parked at refund_pending (awaiting warehouse receipt): ₹${order.final_amount}`);
          webhookNotes += ` - Prepaid refund pending warehouse receipt`;
        }
      }

    }

    // Stock comes back when the order ENTERS the RTO family (rto / rto delivered
    // / returned_rto) from a live status — once per order, ledger-guarded.
    // Orders already in RTO before this code had stock restored by the old DB
    // trigger (no ledger rows), so a later 'rto delivered' must not restock again.
    if (statusAdvanced && RTO_FAMILY.includes(orderStatus) && !RTO_FAMILY.includes(order.status)) {
      const units = await restoreRtoStockOnce(order, transaction, 'shipping_webhook', rto_reason);
      if (units > 0) webhookNotes += ` - Stock auto-restored: ${units} unit(s)`;
    }

    // Update order
    if (Object.keys(updateData).length > 0) {
      await order.update(updateData, { transaction });

      // Dual-write to order_shipments
      await upsertShipment(order.id, {
        waybill: waybill || order.shipping_waybill,
        tracking_number: waybill || order.tracking_number,
        courier_name: courier_name || order.courier_name,
        sync_status: 'synced',
        last_synced_at: new Date(),
      }, transaction);

      // Credit loyalty points when an authenticated user's order is delivered.
      // Gated on statusAdvanced so a duplicate "delivered" never double-credits.
      if (statusAdvanced && orderStatus === "delivered" && order.user_id) {
        try {
          await loyaltyService.creditPoints(
            order.user_id,
            order.id,
            order.final_amount,
            order.brand_id || 1,
            { transaction }
          );
        } catch (loyaltyErr) {
          logger.warn(
            `Loyalty credit skipped for order ${order.order_number}: ${loyaltyErr.message}`
          );
        }
      }

      // Add a status-history entry only on a real forward transition, so the
      // order timeline isn't polluted by tracking-only refreshes or ignored
      // out-of-order scans (those still live in shipment_webhook_events).
      if (statusAdvanced) {
        await OrderStatusHistory.create({
          order_id: order.id,
          status: orderStatus,
          notes: webhookNotes,
          created_by: "shipping_webhook",
        }, { transaction });
      }

      logger.debug(`✅ Order ${order.order_number} updated:`, {
        status: orderStatus,
        tracking_number: waybill,
        courier: courier_name,
        payment_status: updateData.payment_status
      });
    }

    if (statusAdvanced && ['rto delivered', 'returned_rto'].includes(orderStatus) && order.payment_type !== 'cod') {
      deferTransactionEffect(transaction, `RTO refund ${order.order_number}`, () =>
        require('../services/refundService.js').autoRefundOnRtoReceipt(order.id, `RTO received at warehouse (${rto_reason || 'Return to Origin'})`, null));
    }

    await commitTransaction(transaction);

    // Mark the raw event as successfully processed (best-effort).
    if (webhookEventId) {
      sequelize.query(
        'UPDATE shipment_webhook_events SET processed = true, processedAt = NOW() WHERE id = ?',
        { replacements: [webhookEventId] }
      ).catch(() => {});
    }

    res.json({
      success: true,
      message: "Webhook processed successfully",
      order_number: order.order_number,
      status: orderStatus
    });

    // Send WhatsApp status notifications only on a real forward transition,
    // so a duplicate/out-of-order webhook never re-pings the customer.
    if (statusAdvanced) setImmediate(async () => {
      try {
        // Failed-delivery case: open on "undelivered", close on delivered/RTO/cancel.
        await require('../services/ndrService.js').onStatus(order, orderStatus, rto_reason || remark)
          .catch((e) => logger.warn(`NDR case update skipped for ${order.order_number}: ${e.message}`));
        const whatsappService = require('../services/whatsappService.js');
        const addr = await ShippingAddress.findOne({ where: { id: order.shipping_address_id } });
        const phone = addr?.phone || order.GuestUser?.phone;
        if (!phone) return;
        const name = (addr?.full_name || order.GuestUser?.firstName || '').split(' ')[0] || 'there';

        if ((orderStatus === 'shipped' || orderStatus === 'in transit')
            && !['shipped', 'in transit'].includes(prevOrderStatus)) {
          // "Shipped" once — the shipped → in transit step must not re-send it.
          await whatsappService.sendOrderShipped(phone, {
            name,
            orderNumber: order.order_number,
            awbNumber: waybill || order.shipping_waybill,
            // trackingUrl omitted: sendOrderShipped builds the brand's own link.
          }, order.brand_id || 1);
        } else if (orderStatus === 'out for delivery') {
          await whatsappService.sendOutForDelivery(phone, {
            name,
            orderNumber: order.order_number,
            courierName: courier_name || order.courier_name || 'our courier partner'
          }, order.brand_id || 1);
        } else if (orderStatus === 'undelivered') {
          await whatsappService.sendDeliveryFailed(phone, {
            name, orderNumber: order.order_number, reason: rto_reason || remark,
          }, order.brand_id || 1);
        } else if (orderStatus === 'delivered') {
          // One message on delivery: thank-you + GST invoice download.
          await whatsappService.sendDeliveredWithInvoice(phone, { name, orderNumber: order.order_number }, order.brand_id || 1);
        } else if (orderStatus === 'cancelled' || orderStatus === 'order cancelled') {
          await whatsappService.sendOrderCancelled(phone, {
            name,
            orderNumber: order.order_number,
            refundInfo: cancellationRefundInfo(order)
          }, order.brand_id || 1);
        } else if (orderStatus === 'rto' || orderStatus === 'rto delivered' || orderStatus === 'returned_rto') {
          const isWarehouseReceipt = orderStatus === 'rto delivered' || orderStatus === 'returned_rto';
          if (order.payment_type === 'cod') {
            // COD RTO → no refund, ever. One notice is enough; only send it on the
            // first RTO transition so a later 'rto delivered' doesn't double-ping.
            if (!isWarehouseReceipt) {
              await whatsappService.sendRtoCod(phone, { name, orderNumber: order.order_number }, order.brand_id || 1);
            }
          } else if (!isWarehouseReceipt) {
            // Prepaid RTO just started — set the expectation, move no money.
            await whatsappService.sendRtoPrepaid(phone, {
              name, orderNumber: order.order_number, amount: Number(order.final_amount || 0).toFixed(2),
            }, order.brand_id || 1);
          }
        }
      } catch (waErr) {
        logger.warn('WhatsApp status notification failed:', waErr.message);
      }
    });

  } catch (error) {
    await rollbackTransaction(transaction);
    logger.error("❌ Error processing Shipping webhook:", error);
    // Flag the stored raw event so it can be retried/inspected (best-effort).
    if (webhookEventId) {
      sequelize.query(
        'UPDATE shipment_webhook_events SET processed = false, processing_error = ? WHERE id = ?',
        { replacements: [String(error.message).slice(0, 1000), webhookEventId] }
      ).catch(() => {});
    }
    res.status(500).json({
      success: false,
      message: "Failed to process webhook",
      error: error.message
    });
  }
};

// ── Webhook diagnostics ──────────────────────────────────────────────────
// Lists the most recent inbound shipping webhooks (from shipment_webhook_events)
// so an admin can SEE whether the courier is actually pushing to us — without
// digging through server logs. Empty list => provider isn't reaching this
// backend yet (callback URL not set to api.<domain>/api/orders/shipping/webhook).
module.exports.getShippingWebhookEvents = async (req, res) => {
  try {
    // Server-side filter / search / paging (Dashboard → Shipping & courier).
    // ?limit= alone still returns the newest N, as before.
    const { listWebhookEvents } = require('../services/shippingAdminService.js');
    const data = await listWebhookEvents({
      page: req.query.page,
      pageSize: req.query.pageSize || req.query.limit,
      filter: req.query.filter,
      q: req.query.q,
      brandId: req.query.brandId,
    });
    res.json({ success: true, ...data });
  } catch (error) {
    logger.error('getShippingWebhookEvents error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to load webhook events', error: error.message });
  }
};

// Replay a stored webhook event — re-runs the exact payload the courier sent
// through the normal webhook handler, so an admin can re-apply a failed or
// missed status update without waiting for the courier to resend it.
module.exports.replayShippingWebhookEvent = async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, message: 'Event id required' });

    const [rows] = await sequelize.query(
      'SELECT id, payload FROM shipment_webhook_events WHERE id = ? LIMIT 1',
      { replacements: [id] }
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Webhook event not found' });

    let payload;
    try { payload = JSON.parse(rows[0].payload || '{}'); }
    catch { return res.status(400).json({ success: false, message: 'Stored payload is not valid JSON' }); }

    // Clear the processed flag so the handler's dedupe check reprocesses this
    // same event row instead of short-circuiting as a duplicate.
    await sequelize.query(
      'UPDATE shipment_webhook_events SET processed = false, processing_error = NULL WHERE id = ?',
      { replacements: [id] }
    );

    logger.info(`🔁 Replaying shipping webhook event #${id} (admin ${req.user?.id})`);
    const replayReq = { body: payload, headers: {}, webhookVerified: true };
    return module.exports.handleShippingWebhook(replayReq, res);
  } catch (error) {
    logger.error('replayShippingWebhookEvent error:', error.message);
    return res.status(500).json({ success: false, message: 'Replay failed', error: error.message });
  }
};

// Get tracking info for an order — uses the provider that issued the AWB.
module.exports.getShippingTrackingForOrder = async (req, res) => {
  try {
    const { id } = req.params; // order id
    const order = await Order.findByPk(id);
    if (!order || !order.shipping_waybill) {
      return res
        .status(404)
        .json({ message: "Order or waybill not found" });
    }
    // Shoppers may only track their own orders; staff may track any.
    const { hasAnyRole, STAFF_ROLES } = require("../middleware/authMiddleware.js");
    if (!hasAnyRole(req.user, STAFF_ROLES) && order.user_id !== req.user.id) {
      return res.status(403).json({ message: "Access denied" });
    }
    const { service: provider, name: providerName } = await resolveProviderForOrder(order);
    const tracking = await provider.getShipmentStatus(order.shipping_waybill);
    res.json({ tracking, provider: providerName });
  } catch (error) {
    logger.error("Error fetching tracking:", error);
    res.status(500).json({
      message: "Failed to fetch tracking",
      error: error.message,
    });
  }
};

// Get shipping label for an order — uses the provider that issued the AWB.
module.exports.getShippingLabelForOrder = async (req, res) => {
  try {
    const { id } = req.params; // order id
    const order = await Order.findByPk(id);
    if (!order || !order.shipping_waybill) {
      return res
        .status(404)
        .json({ message: "Order or waybill not found" });
    }
    // Labels carry the full delivery address — staff only, or the order owner.
    const { hasAnyRole, STAFF_ROLES } = require("../middleware/authMiddleware.js");
    if (!hasAnyRole(req.user, STAFF_ROLES) && order.user_id !== req.user.id) {
      return res.status(403).json({ message: "Access denied" });
    }
    const { service: provider, name: providerName } = await resolveProviderForOrder(order);
    const labelData = await provider.getShippingLabel(order.shipping_waybill);
    res.json({ label_data: labelData, provider: providerName });
  } catch (error) {
    logger.error("Error fetching label:", error);
    res.status(500).json({
      message: "Failed to fetch label",
      error: error.message,
    });
  }
};

// Courier list — retained as a stable endpoint for the dashboard. Couriers are
// now auto-selected per order from iThink's live rate/serviceability check
// (see autoSelectCourierWithFallback), so there is no static list to return.
module.exports.getShippingCouriers = async (req, res) => {
  res.json({ couriers: [] });
};

// Cancel orders at the shipping provider (bulk). Routes each order to the
// provider that actually issued its AWB.
module.exports.cancelOrdersInShipping = async (req, res) => {
  try {
    const { orderIds } = req.body;

    if (!orderIds || !Array.isArray(orderIds) || orderIds.length === 0) {
      return res.status(400).json({ message: "Order IDs are required" });
    }

    const results = {
      total: orderIds.length,
      successful: 0,
      failed: 0,
      errors: [],
    };

    // Delegate each order to the full admin cancel (orderService.cancelOrder):
    // it cancels at the courier AND restores stock, coupon usage and loyalty
    // points, refunds prepaid orders, writes history/audit and notifies the
    // customer. The old loop only flipped the status, leaking all of that.
    const orderService = require('../services/orderService.js');
    for (const orderId of orderIds) {
      try {
        await orderService.cancelOrder(orderId, {
          reason: 'Bulk cancellation',
          cancelledBy: req.user?.id,
          isAdmin: true,
        });
        results.successful++;
        logger.debug(`Order ${orderId} cancelled (bulk)`);
      } catch (error) {
        results.failed++;
        results.errors.push(`Order ${orderId}: ${error.message}`);
      }
    }

    res.json({
      message: "Order cancellation sync completed",
      results,
    });
  } catch (error) {
    logger.error("Error cancelling orders:", error);
    res.status(500).json({
      message: "Failed to cancel orders",
      error: error.message,
    });
  }
};

// Enhanced sync functions with comprehensive order management

// Enhanced single order sync with comprehensive logic
module.exports.enhancedSyncSingleOrder = async (order, transaction = null, provider = null, providerName = null, selectedLogistics = null, serviceType = null, reviewedBookingError = null) => {
  const localTransaction = transaction || await sequelize.transaction();
  const shouldCommit = !transaction;
  let bookedWaybill;

  try {
    // Resolve inside the owned transaction's failure handling too.
    if (!provider) {
      const resolved = await resolveProviderForOrder(order);
      provider = resolved.service;
      providerName = resolved.name;
    }

    logger.debug(`🔍 Enhanced sync for order ${order.order_number} via ${providerName}${selectedLogistics ? ` with courier: ${selectedLogistics}` : ''}`);

    // STEP 1: Check if order is already synced or currently syncing
    const isSynced = !!order.shipping_waybill;
    const isSyncing = order.shipping_sync_status === 'syncing';

    if (isSyncing) {
      logger.debug(`⏳ Order ${order.order_number} is currently syncing. Skipping to avoid duplicate...`);
      if (shouldCommit) await commitTransaction(localTransaction);

      return {
        success: false,
        error: `Order ${order.order_number} is already being synced. Please wait.`,
        action: 'skipped'
      };
    }

    if (!isSynced) {
      // ── Pickup-schedule HOLD ─────────────────────────────────────────────
      // iThink auto-collects the next working day after the label is generated,
      // and its domestic API takes no pickup date — so the only way to honour an
      // admin-blocked pickup day is to NOT book yet. If booking now would land
      // the pickup on a blocked day, hold the order (keep it 'pending', stamp
      // pickup_hold_until) and let the daily pickup-hold cron book it a day
      // later. Fail-soft: shouldHoldForPickup returns null on any error, so a
      // schedule problem never stalls a booking.
      let holdUntil = null, nextAllowed = null;
      try {
        const pickupSvc = require('../services/pickupScheduleService.js');
        holdUntil = await pickupSvc.shouldHoldForPickup();
        if (holdUntil) {
          try { nextAllowed = await pickupSvc.getNextPickupDate(); } catch (_) {}
        }
      } catch (e) {
        logger.warn(`[pickup] hold check failed for ${order.order_number}: ${e.message}`);
      }
      // A failed save/commit is not a failed schedule lookup: never continue
      // into courier booking after failing to persist an intentional hold.
      if (holdUntil) {
        if (reviewedBookingError) {
          if (shouldCommit) await rollbackTransaction(localTransaction);
          return { success: false, requiresReview: true, error: `Pickup is blocked on ${holdUntil}. Check iThink again when pickup is available.` };
        }
        await order.update({
          shipping_sync_status: 'pending',
          pickup_hold_until: holdUntil,
          ...(nextAllowed ? { scheduled_pickup_date: nextAllowed } : {}),
        }, { transaction: localTransaction });
        if (shouldCommit) await commitTransaction(localTransaction);
        logger.info(`[pickup] Holding ${order.order_number} — booking now would pick up on blocked ${holdUntil}; will auto-book after then (pickup ~a day later).`);
        return {
          success: false,
          held: true,
          action: 'held',
          holdUntil,
          error: `Pickup on ${holdUntil} is a no-pickup day — order held and will book automatically after that day.`,
        };
      }

      // STEP 2: Order not synced — create at the active provider.

      // iThink requires an explicit courier. If the caller didn't pick one,
      // auto-select the best available (delhivery → amazon → xpressbees) so the
      // Sync button and bulk sync book directly with no manual pick — restoring
      // the previous auto-courier behaviour. The recursive calls pass an explicit
      // courier, so there is no loop; Shipping picks internally so it's unaffected.
      if (providerName === 'ithink' && !selectedLogistics) {
        logger.debug(`🔄 Order ${order.order_number}: no courier given — auto-selecting for iThink.`);
        const auto = await module.exports.autoSelectCourierWithFallback(order, provider, localTransaction);
        bookedWaybill = auto.result?.waybill;
        if (shouldCommit) {
          if (auto.success) await commitTransaction(localTransaction);
          else if (auto.held) await commitTransaction(localTransaction);
          else await rollbackTransaction(localTransaction);
        }
        return auto.success
          ? { success: true, action: 'synced', provider: providerName, courier: auto.courier, ...(auto.result || {}) }
          : auto;
      }

      logger.debug(`📝 Order ${order.order_number} not synced. Creating in ${providerName}...`);

      const createResult = await module.exports.createOrderInShipping(order, localTransaction, provider, providerName, selectedLogistics, serviceType, reviewedBookingError);

      if (createResult.success) {
        if (providerName === 'ithink') bookedWaybill = createResult.waybill;
        logger.debug(`✅ Order ${order.order_number} created in ${providerName}`);

        // "Packed & ready" WhatsApp — the order is now booked with a courier.
        deferTransactionEffect(localTransaction, `packed notice ${order.order_number}`, async () => {
          try {
            const whatsappService = require('../services/whatsappService.js');
            const addr = await ShippingAddress.findOne({ where: { id: order.shipping_address_id } });
            const phone = addr?.phone || order.GuestUser?.phone;
            if (!phone) return;
            const name = (addr?.full_name || order.GuestUser?.firstName || '').split(' ')[0] || 'there';
            await whatsappService.sendOrderPacked(phone, { name, orderNumber: order.order_number }, order.brand_id || 1);
          } catch (e) { logger.warn(`[WhatsApp] order_packed notify failed for ${order.order_number}: ${e.message}`); }
        });

        if (shouldCommit) await commitTransaction(localTransaction);

        return {
          success: true,
          action: 'synced',
          status: order.status,
          provider: providerName,
          shipping_order_id: createResult.shipping_order_id,
          waybill: createResult.waybill,
          courier: createResult.courier,
          message: `Order created and synced with ${providerName}`
        };
      } else {
        if (shouldCommit) await rollbackTransaction(localTransaction);
        return createResult;
      }
    } else {
      // STEP 3: Order already synced — update status from provider
      logger.debug(`🔄 Order ${order.order_number} already synced (${providerName}). Checking for updates...`);

      const updateResult = await module.exports.updateOrderStatusFromShipping(order, localTransaction, provider, providerName);

      if (updateResult.success) {
        logger.debug(`✅ Order ${order.order_number} status updated via ${providerName}`);

        if (shouldCommit) await commitTransaction(localTransaction);

        return {
          success: true,
          action: updateResult.statusChanged ? 'updated' : 'skipped',
          status: updateResult.newStatus || order.status,
          provider: providerName,
          shipping_order_id: order.shipping_order_id,
          waybill: order.shipping_waybill,
          message: updateResult.message
        };
      } else {
        throw new Error(updateResult.error);
      }
    }

  } catch (error) {
    logger.error(`❌ Enhanced sync failed for ${order.order_number}:`, error.message);
    if (shouldCommit) await rollbackTransaction(localTransaction);

    return {
      success: false,
      requiresReview: !!bookedWaybill,
      error: bookedWaybill ? `iThink issued AWB ${bookedWaybill} but the booking could not be saved. Check iThink before booking again.` : error.message,
    };
  }
};

// Validate order data before Shipping sync — returns array of issues
module.exports.validateOrderForShipping = (order) => {
  const issues = [];
  if (hasInventoryHold(order)) {
    issues.push('Inventory shortage. Replenish stock and confirm the order before shipping.');
  }
  const addr = order.ShippingAddress;

  if (!addr) {
    issues.push('Shipping address is missing');
    return issues; // no point checking further
  }
  if (!String(addr.full_name || '').trim()) issues.push('Shipping address: full name is missing');
  if (!String(addr.address || '').trim()) issues.push('Shipping address: address is missing');
  if (!String(addr.city || '').trim()) issues.push('Shipping address: city is missing');
  if (!String(addr.state || '').trim()) issues.push('Shipping address: state is missing');
  if (!String(addr.pincode || '').trim()) {
    issues.push('Shipping address: pincode is missing');
  } else if (!/^\d{6}$/.test(String(addr.pincode).trim())) {
    issues.push('Shipping address: pincode must be exactly 6 digits');
  }
  if (!addr.phone) {
    issues.push('Shipping address: phone is missing');
  } else {
    const digits = String(addr.phone).replace(/\D/g, '').slice(-10);
    if (!/^[6-9]\d{9}$/.test(digits)) {
      issues.push('Shipping address: phone must be a valid 10-digit Indian mobile number');
    }
  }

  if (!order.OrderItems || order.OrderItems.length === 0) {
    issues.push('Order has no items');
  }

  const customer = order.User || order.GuestUser;
  if (!customer) issues.push('No customer (user or guest) linked to order');

  return issues;
};

// Create order at the active shipping provider for the order's brand.
// Method name kept for backward compatibility; despite "Shipping" in the name it
// dispatches to whichever provider is currently configured (Shipping or iThink).
module.exports.createOrderInShipping = async (order, transaction, provider = null, providerName = null, selectedLogistics = null, serviceType = null, reviewedBookingError = null) => {
  let bookedWaybill;
  try {
    if (!provider) {
      const resolved = await resolveProviderForOrder(order);
      provider = resolved.service;
      providerName = resolved.name;
    }

    logger.debug(`🚀 Creating order ${order.order_number} in ${providerName}...${selectedLogistics ? ` with courier: ${selectedLogistics}` : ''}`);

    // Reload order to get latest data and prevent race conditions
    await order.reload({ transaction, ...(reviewedBookingError ? { lock: true } : {}) });

    if (reviewedBookingError) {
      const existingShipment = await OrderShipment.findOne({
        where: { order_id: order.id },
        attributes: ['waybill', 'tracking_number'],
        transaction,
      });
      if (order.shipping_waybill || order.tracking_number || existingShipment?.waybill || existingShipment?.tracking_number) {
        return { success: false, action: 'skipped', error: 'This order already has an AWB or tracking number.' };
      }
    }

    // Double-check if order was already synced by another process
    if (order.shipping_waybill) {
      logger.debug(`⚠️ Order ${order.order_number} already has Shipping data. Skipping creation.`);
      return {
        success: true,
        shipping_order_id: order.shipping_order_id,
        waybill: order.shipping_waybill,
        route_code: order.shipping_route_code,
        already_synced: true
      };
    }

    if (providerName === 'ithink' && isUnconfirmedIThinkBooking(order.shipping_sync_error) &&
        (!reviewedBookingError || reviewedBookingError !== order.shipping_sync_error || !canRecoverIThinkBooking(order.shipping_sync_error))) {
      return { success: false, requiresReview: true, error: order.shipping_sync_error };
    }
    if (reviewedBookingError && (reviewedBookingError !== order.shipping_sync_error ||
        !ITHINK_RECOVERY_ORDER_STATES.includes(order.status))) {
      return { success: false, action: 'skipped', error: 'The reviewed booking changed. Check this order again.' };
    }

    // Validate order data before sending to Shipping
    const validationIssues = module.exports.validateOrderForShipping(order);
    if (validationIssues.length > 0) {
      const errorMsg = validationIssues.join('; ');
      logger.error(`❌ Order ${order.order_number} failed Shipping validation: ${errorMsg}`);
      await order.update({
        shipping_sync_status: 'failed',
        shipping_sync_error: errorMsg,
      }, { transaction });
      return {
        success: false,
        error: errorMsg
      };
    }

    // Clear any previous sync error on retry
    if (order.shipping_sync_error && !reviewedBookingError) {
      await order.update({ shipping_sync_error: null }, { transaction });
    }

    // Next allowed pickup date from the shared schedule (weekly offs + blocked
    // dates), computed BEFORE the booking so it can be sent to the courier.
    // Fail-soft: never block a booking if this errors.
    let scheduledPickupDate = null;
    try {
      scheduledPickupDate = await require('../services/pickupScheduleService.js').getNextPickupDate();
    } catch (e) {
      logger.warn(`pickup schedule: could not compute pickup date for ${order.order_number}: ${e.message}`);
    }

    // Prepare order payload (same shape works for both providers — each service
    // formats it internally for its own API)
    const shippingOrderData = await module.exports.prepareShippingOrderData(order, providerName, selectedLogistics, serviceType);
    // Pass the computed pickup date through to the provider. iThink's domestic
    // API may ignore it (pickup_date is documented only on their international
    // endpoint), but the booking is already HELD so the pickup can't land on a
    // blocked day; this just asks iThink to collect on the exact allowed date.
    if (scheduledPickupDate) shippingOrderData.pickup_Date = scheduledPickupDate;

    // Create order using the resolved provider
    const result = await provider.createOrUpdateForwardOrder(shippingOrderData);
    if (providerName === 'ithink') bookedWaybill = result.waybill;

    logger.debug(`=== ${providerName} Create Order Result ===`);
    logger.debug('Success:', result.success);
    logger.debug('Order ID:', result.orderId);
    logger.debug('Waybill:', result.waybill);
    logger.debug('Label URL:', result.labelUrl);
    logger.debug('Full Result:', JSON.stringify(result, null, 2));

    if (result.success) {
      // Generate/fetch label for waybill based on provider
      let labelUrl = result.labelUrl || null;

      if (result.waybill) {
        logger.debug(`📄 Fetching label for waybill: ${result.waybill} (Provider: ${providerName})`);
        try {
          let labelData = null;

          if (providerName === 'ithink') {
            // iThink: use getLabel for PDF
            labelData = await provider.getLabel({ waybills: [result.waybill] });
            logger.debug('📦 iThink Label Response:', JSON.stringify(labelData, null, 2));

            if (labelData && labelData.pdfUrl) {
              labelUrl = labelData.pdfUrl;
            } else if (labelData && labelData.file_name) {
              labelUrl = labelData.file_name;
            }
          } else {
            // Shipping: use getShippingLabel
            labelData = await provider.getShippingLabel(result.waybill);
            logger.debug('📦 Shipping Label Response:', JSON.stringify(labelData, null, 2));

            if (labelData) {
              if (Array.isArray(labelData.data) && labelData.data.length > 0) {
                labelUrl = labelData.data[0].labelurl || labelData.data[0].label_url || labelData.data[0].LabelUrl;
              } else if (labelData.data && typeof labelData.data === 'object') {
                labelUrl = labelData.data.labelurl || labelData.data.label_url || labelData.data.LabelUrl;
              } else if (labelData.labelurl || labelData.label_url || labelData.LabelUrl) {
                labelUrl = labelData.labelurl || labelData.label_url || labelData.LabelUrl;
              }
            }
          }

          if (labelUrl) {
            logger.debug(`✅ Label/Manifest URL: ${labelUrl}`);
          } else {
            logger.debug('⚠️ Label/Manifest URL not found in response');
          }
        } catch (labelError) {
          logger.error(`❌ Failed to fetch ${providerName} label:`, labelError.message);
        }
      }

      // Update order with provider details (shipping_* columns used for both Shipping and iThink).
      // scheduledPickupDate was computed before the booking (and sent to the
      // provider); stamp it here, and clear any pickup hold now that it's booked.
      await order.update({
        shipping_order_id: result.orderId || null,
        shipping_waybill: result.waybill || null,
        shipping_route_code: result.routeCode || null,
        shipping_label_url: labelUrl || null,
        shipping_courier_id: result.courierId || null,
        courier_name: result.courierName || null,
        tracking_number: result.waybill || null,
        status: 'processing',
        shipping_sync_status: 'synced',
        shipping_sync_error: null,
        shipping_sync_attempts: 0,
        shipping_last_synced_at: new Date(), // Track last sync time
        pickup_hold_until: null, // booked — no longer held
        ...(scheduledPickupDate ? { scheduled_pickup_date: scheduledPickupDate } : {}),
      }, { transaction });

      // Dual-write to order_shipments table — record the provider that was used
      await upsertShipment(order.id, {
        provider: providerName,
        provider_order_id: result.orderId,
        waybill: result.waybill,
        tracking_number: result.waybill,
        route_code: result.routeCode,
        courier_id: result.courierId || null,
        courier_name: result.courierName || null,
        label_url: labelUrl,
        sync_status: 'synced',
        last_synced_at: new Date(),
      }, transaction);

      // Create status history
      await OrderStatusHistory.create({
        order_id: order.id,
        status: 'processing',
        notes: `Order synced with ${providerName}. AWB: ${result.waybill}${result.courierName ? ` - Courier: ${result.courierName}` : ''}`,
        created_by: `${providerName}_sync_system`
      }, { transaction });

      logger.debug(`✅ Order ${order.order_number} created in ${providerName} with AWB: ${result.waybill}${result.courierName ? `, Courier: ${result.courierName}` : ''}`);

      // If courier name or tracking URL not in create response, try shipment summary
      if ((!result.courierName || !order.tracking_url) && result.waybill) {
        try {
          const shipmentStatus = await provider.getShipmentStatus(result.waybill);
          logger.debug('📡 Shipment summary after create:', JSON.stringify(shipmentStatus, null, 2));
          const summaryUpdates = {};

          if (!result.courierName) {
            const courierFromSummary = shipmentStatus?.courier_name || shipmentStatus?.courierName || shipmentStatus?.summary?.courier_name || shipmentStatus?.data?.courier_name || null;
            if (courierFromSummary) {
              summaryUpdates.courier_name = courierFromSummary;
              logger.debug(`📦 Courier name from shipment summary: ${courierFromSummary}`);
            }
          }

          const trackingUrlFromSummary = shipmentStatus?.tracking_url || shipmentStatus?.trackingUrl || shipmentStatus?.summary?.tracking_url || shipmentStatus?.data?.tracking_url || null;
          if (trackingUrlFromSummary) {
            summaryUpdates.tracking_url = trackingUrlFromSummary;
            logger.debug(`🔗 Tracking URL from shipment summary: ${trackingUrlFromSummary}`);
          }

          if (Object.keys(summaryUpdates).length > 0) {
            await order.update(summaryUpdates, { transaction });
            await upsertShipment(order.id, summaryUpdates, transaction);
          }
        } catch (courierErr) {
          logger.debug(`⚠️ Could not fetch shipment summary: ${courierErr.message}`);
        }
      }

      // Generate label automatically and get PDF URL
      let labelUrl2 = null;
      let labelId = null;
      try {
        if (result.waybill && typeof provider.getLabel === 'function') {
          logger.debug(`📑 Generating label for order ${order.order_number}...`);
          const labelResult = await provider.getLabel({ waybills: [result.waybill] });
          if (labelResult.success) {
            labelUrl2 = labelResult.pdfUrl;
            labelId = labelResult.labelId;
            logger.debug(`✅ Label generated. PDF URL: ${labelUrl2}`);
          } else {
            logger.debug(`⚠️ Label generation failed: ${labelResult.error}`);
          }
        }
      } catch (labelErr) {
        logger.debug(`⚠️ Could not generate label: ${labelErr.message}`);
      }

      return {
        success: true,
        shipping_order_id: result.orderId,
        waybill: result.waybill,
        route_code: result.routeCode,
        labelId: labelId,
        labelUrl2: labelUrl2,
        courier: order.courier_name || result.courierName || null,
      };
    } else {
      const error = new Error(result.message || `Failed to create order in ${providerName}`);
      error.courierRejected = result.courierRejected;
      error.requiresReview = result.requiresReview;
      throw error;
    }

  } catch (error) {
    logger.error(`❌ Failed to create order ${order.order_number} in ${providerName}:`, error.message);
    // Fold in the iThink booking diagnostics captured on THIS same request
    // (provider._lastBookingRaw) so the resolved pickup id, detected field
    // issues, and iThink's raw reply show up directly in the Sync-Failed
    // tooltip / courier modal — no separate URL, survives cPanel recycling.
    let diag = '';
    try {
      const raw = provider && provider._lastBookingRaw;
      // Only attach the raw technical diagnostic for genuinely unexplained errors.
      // Clear messages (e.g. "pincode not serviceable") stay clean for the admin.
      const generic = /did not return a waybill|some error occured|unknown error|network error|no response/i.test(error.message || '');
      if (raw && generic) {
        const parts = [];
        if (raw.resolved_pickup_address_id !== undefined) parts.push(`pickup_id=${raw.resolved_pickup_address_id || 'EMPTY'}`);
        // Data-level fields — a top-level "Some error occured" (no per-shipment
        // data) usually means iThink rejected one of these, not a shipment field.
        const rq = raw.request || {};
        parts.push(`logistics='${rq.logistics ?? ''}' s_type='${rq.s_type ?? ''}' order_type='${rq.order_type ?? ''}'`);
        if (Array.isArray(raw.field_issues) && raw.field_issues.length) parts.push(`issues: ${raw.field_issues.join('; ')}`);
        if (raw.response) parts.push(`iThink: ${JSON.stringify(raw.response).slice(0, 200)}`);
        if (raw.error) parts.push(`transport: ${raw.error}`);
        if (parts.length) diag = ` — [${parts.join(' | ')}]`;
      }
    } catch (_) { /* diagnostics must never mask the real error */ }
    const unconfirmed = providerName === 'ithink' && isUnconfirmedIThinkBooking(error.message);
    const requiresReview = !!bookedWaybill || !!error.requiresReview || unconfirmed;
    const courierRejected = providerName === 'ithink' && !requiresReview && (error.courierRejected ?? isCourierRouteRejection(error.message));
    const destination = String(order.ShippingAddress?.pincode || '').trim();
    return {
      success: false,
      error: bookedWaybill
        ? `iThink issued AWB ${bookedWaybill} but the booking could not be saved. Check iThink before booking again.`
        : courierRejected ? (/not serviceable/i.test(error.message) ? error.message : `iThink rejected ${selectedLogistics} for the route to delivery pincode ${destination}.`) : `${error.message}${diag}`,
      courierRejected,
      requiresReview,
    };
  }
};

// Update order status from the provider that originally shipped it.
// Method name kept for backward compatibility — it dispatches to whatever
// provider the order's shipment row was created under.
module.exports.updateOrderStatusFromShipping = async (order, transaction, provider = null, providerName = null) => {
  try {
    if (!provider) {
      const resolved = await resolveProviderForOrder(order);
      provider = resolved.service;
      providerName = resolved.name;
    }

    logger.debug(`🔄 Updating status for order ${order.order_number} from ${providerName}...`);
    logger.debug(`📋 Current order details - Label URL: ${order.shipping_label_url || 'MISSING'}, Waybill: ${order.shipping_waybill || 'MISSING'}`);

    const waybill = order.shipping_waybill || order.tracking_number;

    if (!waybill) {
      return {
        success: false,
        error: 'No waybill found for order'
      };
    }

    // Fetch label URL if not already present (check for both NULL and empty string)
    if ((!order.shipping_label_url || order.shipping_label_url.trim() === '') && waybill) {
      logger.debug(`📄 Label URL missing. Attempting to fetch for waybill: ${waybill}`);

      const orderId = order.shipping_order_id;

      if (orderId) {
        let labelUrl = null;

        // Construct label URL based on provider
        if (providerName === 'ithink') {
          // iThink typically provides the label URL via API, so we'll try to fetch it
          logger.debug(`📄 Fetching iThink label URL via API for waybill: ${waybill}`);
          try {
            const labelData = await provider.getShippingLabel(waybill);
            if (labelData) {
              if (Array.isArray(labelData.data) && labelData.data.length > 0) {
                labelUrl = labelData.data[0].labelurl || labelData.data[0].label_url || labelData.data[0].LabelUrl;
              } else if (labelData.data && typeof labelData.data === 'object') {
                labelUrl = labelData.data.labelurl || labelData.data.label_url || labelData.data.LabelUrl;
              } else if (labelData.labelurl || labelData.label_url || labelData.LabelUrl) {
                labelUrl = labelData.labelurl || labelData.label_url || labelData.LabelUrl;
              }
              if (labelUrl) logger.debug(`✅ iThink label URL fetched: ${labelUrl}`);
            }
          } catch (fetchErr) {
            logger.debug(`⚠️ Could not fetch iThink label URL: ${fetchErr.message}`);
          }
        }

        if (labelUrl) {
          try {
            await order.update({
              shipping_label_url: labelUrl,
              notes: order.notes ? `${order.notes}\niThink Manifest: Label URL obtained` : `iThink Manifest: Label URL obtained`
            }, { transaction });
            await upsertShipment(order.id, { label_url: labelUrl }, transaction);
            await order.reload({ transaction });
            logger.debug(`💾 Manifest URL saved to database`);
          } catch (updateError) {
            logger.error('❌ Failed to save label URL:', updateError.message);
          }
        } else {
          logger.debug(`⚠️ Could not fetch label URL`);
        }
      } else {
        logger.debug(`⚠️ Order ID not found, cannot fetch label`);
      }
    } else {
      logger.debug(`✓ Manifest URL already exists: ${order.shipping_label_url}`);
    }

    // Get tracking history from provider
    const trackingResult = await provider.getTrackingHistory(waybill);
    logger.debug(`📡 ${providerName} tracking response:`, JSON.stringify(trackingResult, null, 2));

    // The provider call can take seconds. Lock and reload AFTER it returns so
    // a webhook or another poll cannot apply the same transition twice.
    // Lock the base order row without has-many joins/subqueries. Poll side
    // effects fetch their address separately and do not need eager associations.
    if (!transaction) throw new Error('A transaction is required for shipping status updates');
    await order.reload({ transaction, lock: true, include: [] });
    if (String(order.shipping_waybill || order.tracking_number) !== String(waybill)) {
      return { success: true, statusChanged: false, message: 'Tracking reference changed; stale response ignored' };
    }

    // Extract tracking data based on provider format
    let statusData = null;
    let providerStatus = null;

    if (providerName === 'ithink') {
      // iThink V3 format: { status_code: 200, data: { "<AWB>": { current_status, ... } } }
      // The response key is the AWB string, but iThink occasionally returns it
      // trimmed/normalised. Try several lookups before giving up.
      const data = trackingResult?.data;
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        const wbStr = String(waybill).trim();
        statusData =
          data[waybill] ||
          data[wbStr] ||
          data[wbStr.replace(/^0+/, '')] ||  // some couriers strip leading zeros
          null;

        // Fallback: single-AWB query usually returns exactly one entry, so if
        // we asked for one waybill and got exactly one back, use that entry
        // regardless of how it's keyed.
        if (!statusData) {
          const entries = Object.values(data).filter(v => v && typeof v === 'object');
          if (entries.length === 1) statusData = entries[0];
        }

        if (statusData) providerStatus = statusData.current_status;
      }
    } else {
      // Shipping format: { summary: { status, courier_name, ... } }
      if (trackingResult && trackingResult.summary) {
        statusData = trackingResult.summary;
        providerStatus = statusData.status;
      }
    }

    if (statusData && providerStatus) {
      const newStatus = provider.mapShippingStatusToCrossCoin(providerStatus);

      // Extract courier name from tracking data (try every possible field)
      const courierFromTracking = statusData.courier_name
        || statusData.courierName
        || statusData.courier
        || statusData.Courier
        || trackingResult.courier_name
        || trackingResult.courierName
        || null;
      if (courierFromTracking && courierFromTracking !== order.courier_name) {
        await order.update({ courier_name: courierFromTracking }, { transaction });
        await upsertShipment(order.id, { courier_name: courierFromTracking }, transaction);
        logger.debug(`📦 Courier name updated from tracking: ${courierFromTracking}`);
      }

      // Extract tracking URL from tracking data
      const trackingUrl = statusData.tracking_url
        || statusData.trackingUrl
        || statusData.tracking_link
        || trackingResult.tracking_url
        || trackingResult.trackingUrl
        || null;
      if (trackingUrl && trackingUrl !== order.tracking_url) {
        await order.update({ tracking_url: trackingUrl }, { transaction });
        await upsertShipment(order.id, { tracking_url: trackingUrl }, transaction);
        logger.debug(`🔗 Tracking URL updated: ${trackingUrl}`);
      }

      logger.debug(`📊 ${providerName} status: "${providerStatus}" → CrossCoin status: "${newStatus}"`);

      const statusChanged = shouldAdvanceOrderStatus(order.status, newStatus);

      if (statusChanged) {
        const prevStatusForRto = order.status;
        // Prepare update data
        const updateData = {
          status: newStatus,
          shipping_last_synced_at: new Date() // Track last sync time
        };

        // SPECIAL HANDLING: Update payment status based on order status
        if (newStatus === 'delivered' && order.payment_type === 'cod') {
          // COD orders: mark as paid when delivered
          updateData.payment_status = 'paid';
          logger.debug(`💰 Order ${order.order_number} is delivered COD. Updating payment status to paid...`);
        } else if (newStatus === 'cancelled' || newStatus === 'rto' || newStatus === 'rto delivered') {
          // Preserve refunds while closing fulfillment. COD still has no
          // online refund to initiate, but an existing refund must survive.
          updateData.payment_status = order.payment_type === 'cod' && order.payment_status === 'paid'
            ? 'cancelled' : paymentStatusAfterCancellation(order.payment_status);
        }

        // Update order status and payment status
        await order.update(updateData, { transaction });

        // RTO detected by polling must restore stock too (webhook-only before) —
        // only on entering the RTO family, same rule as the webhook.
        if (RTO_FAMILY.includes(newStatus) && !RTO_FAMILY.includes(prevStatusForRto)) {
          await restoreRtoStockOnce(order, transaction, 'shipping_sync', 'RTO detected by status sync');
        }

        // Credit loyalty points when an authenticated user's order is delivered.
        if (newStatus === 'delivered' && order.user_id) {
          try {
            await loyaltyService.creditPoints(
              order.user_id,
              order.id,
              order.final_amount,
              order.brand_id || 1,
              { transaction }
            );
          } catch (loyaltyErr) {
            logger.warn(
              `Loyalty credit skipped for order ${order.order_number}: ${loyaltyErr.message}`
            );
          }
        }

        // Create status history
        await OrderStatusHistory.create({
          order_id: order.id,
          status: newStatus,
          notes: `Status updated from ${providerName}. Provider status: ${providerStatus}${updateData.payment_status ? `. Payment status: ${updateData.payment_status}` : ''}`,
          created_by: `${providerName}_sync_system`
        }, { transaction });

        // Handle payment records for delivered COD orders
        if (newStatus === 'delivered' && order.payment_type === 'cod') {

          await order.update({
            payment_status: 'paid'
          }, { transaction });

          // Create payment record if not exists
          const existingPayment = await Payment.findOne({
            where: { order_id: order.id }
          });

          if (!existingPayment) {
            await Payment.create({
              order_id: order.id,
              payment_type: 'cod',
              amount_paid: order.final_amount,
              status: 'completed',
              transaction_id: `COD-${order.order_number}`,
              brand_id: order.brand_id, // ✅ Use brand_id from order for consistency
              notes: 'COD payment completed on delivery'
            }, { transaction });
          } else {
            await existingPayment.update({
              status: 'completed',
              payment_date: new Date(),
              notes: 'COD payment completed on delivery'
            }, { transaction });
          }

          logger.debug(`✅ Payment status updated to paid for COD order ${order.order_number}`);
        }

        // Handle payment records for cancelled/RTO orders
        if ((newStatus === 'cancelled' || newStatus === 'rto' || newStatus === 'rto delivered') && order.payment_type !== 'cod' && order.payment_status === 'paid') {
          const existingPayment = await Payment.findOne({
            where: { order_id: order.id }
          });

          if (existingPayment) {
            await existingPayment.update({
              status: 'refund_pending',
              notes: `Refund pending due to order ${newStatus}`
            }, { transaction });
            logger.debug(`💸 Payment marked for refund for order ${order.order_number}`);
          }
        }

        logger.debug(`✅ Order ${order.order_number} status updated: ${prevStatusForRto} → ${newStatus}`);

        // Audit trail: record every shipping-driven status transition.
        try {
          await orderAuditLog(
            order.id,
            'shipping_status_change',
            null,
            `${providerName || 'shipping'}_sync`,
            {
              from: prevStatusForRto,
              to: newStatus,
              provider: providerName,
              provider_status: providerStatus,
            },
            transaction,
          );
        } catch (auditErr) {
          logger.warn(`Audit log skipped for ${order.order_number}: ${auditErr.message}`);
        }

        // Update address-quality success / failure counters on terminal states.
        // Runs after the transaction commits so it can't fail the status update.
        // Uses raw SQL UPDATE on the unique address_hash so we don't have to
        // round-trip through a SELECT first.
        const _qualityOrder = order;
        const _qualityNewStatus = newStatus;
        deferTransactionEffect(transaction, `address quality ${order.order_number}`, async () => {
          try {
            const addr = _qualityOrder.ShippingAddress
              || (_qualityOrder.shipping_address_id
                  ? await ShippingAddress.findOne({ where: { id: _qualityOrder.shipping_address_id } })
                  : null);
            if (!addr || !addr.address || !addr.pincode) return;
            // Prefer the persisted hash on shipping_addresses; fall back to
            // recompute for legacy rows that pre-date the migration.
            const hash = addr.address_hash || getAddressHash({
              line1: addr.address,
              line2: addr.landmark || '',
              city:  addr.city,
              state: addr.state,
              pincode: addr.pincode,
            });
            if (_qualityNewStatus === 'delivered') {
              await AddressQualityScore.increment('delivery_success_count', { where: { address_hash: hash } });
            } else if (['undelivered', 'rto', 'rto delivered', 'returned_rto'].includes(_qualityNewStatus)) {
              await AddressQualityScore.increment('delivery_failure_count', { where: { address_hash: hash } });
            }
          } catch (qErr) {
            logger.warn(`Address quality counter update skipped for ${_qualityOrder.order_number}: ${qErr.message}`);
          }
        });

        if (['rto delivered', 'returned_rto'].includes(newStatus) && order.payment_type !== 'cod') {
          deferTransactionEffect(transaction, `RTO refund ${order.order_number}`, () =>
            require('../services/refundService.js').autoRefundOnRtoReceipt(order.id, 'Prepaid RTO received at warehouse', null));
        }

        // Notify customer via WhatsApp (fire-and-forget, runs after transaction commits)
        const _notifyPhone = order.shipping_address_id;
        const _notifyOrder = order;
        const _notifyStatus = newStatus;
        const _notifyPrev = prevStatusForRto;
        deferTransactionEffect(transaction, `status notice ${order.order_number}`, async () => {
          try {
            await require('../services/ndrService.js')
              .onStatus(_notifyOrder, _notifyStatus, statusData.remark || statusData.ndr_reason || statusData.reason || null)
              .catch((e) => logger.warn(`NDR case update skipped for ${_notifyOrder.order_number}: ${e.message}`));
            const whatsappSvc = require('../services/whatsappService.js');
            const addr = await ShippingAddress.findOne({ where: { id: _notifyPhone } });
            const phone = addr?.phone;
            if (!phone) return;
            const name = (addr?.full_name || '').split(' ')[0] || 'there';

            if ((_notifyStatus === 'shipped' || _notifyStatus === 'in transit')
                && !['shipped', 'in transit'].includes(_notifyPrev)) {
              await whatsappSvc.sendOrderShipped(phone, {
                name,
                orderNumber: _notifyOrder.order_number,
                awbNumber: _notifyOrder.shipping_waybill || _notifyOrder.tracking_number,
                // trackingUrl omitted: sendOrderShipped builds the brand's own link.
              }, _notifyOrder.brand_id || 1);
            } else if (_notifyStatus === 'out for delivery') {
              await whatsappSvc.sendOutForDelivery(phone, {
                name,
                orderNumber: _notifyOrder.order_number,
                courierName: _notifyOrder.courier_name || 'our courier partner',
              }, _notifyOrder.brand_id || 1);
            } else if (_notifyStatus === 'undelivered') {
              await whatsappSvc.sendDeliveryFailed(phone, {
                name,
                orderNumber: _notifyOrder.order_number,
                reason: statusData.remark || statusData.ndr_reason || statusData.reason || null,
              }, _notifyOrder.brand_id || 1);
            } else if (_notifyStatus === 'delivered') {
              // One message on delivery: thank-you + GST invoice download.
              await whatsappSvc.sendDeliveredWithInvoice(phone, {
                name,
                orderNumber: _notifyOrder.order_number,
              }, _notifyOrder.brand_id || 1);
            } else if (_notifyStatus === 'cancelled' || _notifyStatus === 'order cancelled') {
              await whatsappSvc.sendOrderCancelled(phone, {
                name,
                orderNumber: _notifyOrder.order_number,
                refundInfo: cancellationRefundInfo(_notifyOrder),
              }, _notifyOrder.brand_id || 1);
            } else if (_notifyStatus === 'rto' || _notifyStatus === 'rto delivered' || _notifyStatus === 'returned_rto') {
              const isWarehouseReceipt = _notifyStatus === 'rto delivered' || _notifyStatus === 'returned_rto';
              if (_notifyOrder.payment_type === 'cod') {
                // COD RTO → no refund. Notify once, on the first RTO transition.
                if (!isWarehouseReceipt) {
                  await whatsappSvc.sendRtoCod(phone, { name, orderNumber: _notifyOrder.order_number }, _notifyOrder.brand_id || 1);
                }
              } else if (!isWarehouseReceipt) {
                // Prepaid RTO started → set expectation, move no money.
                await whatsappSvc.sendRtoPrepaid(phone, {
                  name, orderNumber: _notifyOrder.order_number, amount: Number(_notifyOrder.final_amount || 0).toFixed(2),
                }, _notifyOrder.brand_id || 1);
              }
            }
          } catch (waErr) {
            logger.warn(`[Shipping] WhatsApp status notification failed for ${_notifyOrder.order_number}: ${waErr.message}`);
          }
        });

        return {
          success: true,
          statusChanged: true,
          newStatus: newStatus,
          previousStatus: prevStatusForRto,
          message: `Status updated from ${prevStatusForRto} to ${newStatus}`
        };
      } else {
        logger.debug(`📋 Order ${order.order_number} status unchanged: ${order.status}`);

        // Update last synced timestamp even if status unchanged
        await order.update({
          shipping_last_synced_at: new Date()
        }, { transaction });

        // Even if status unchanged, ensure we have label URL
        if (!order.shipping_label_url && waybill) {
          logger.debug(`📄 Status unchanged but label URL missing. Already fetched above.`);
        }

        return {
          success: true,
          statusChanged: false,
          message: 'Status unchanged'
        };
      }

      // Fallback: if courier name or tracking URL still missing, try shipment summary
      await order.reload({ transaction });
      if (!order.courier_name || !order.tracking_url) {
        try {
          const summary = await provider.getShipmentStatus(waybill);
          logger.debug(`📡 ${providerName} shipment summary fallback:`, JSON.stringify(summary, null, 2));
          const updates = {};
          const shipmentUpdates = {};

          if (!order.courier_name) {
            const cn = summary?.courier_name || summary?.courierName || summary?.data?.courier_name
              || summary?.summary?.courier_name || null;
            if (cn) { updates.courier_name = cn; shipmentUpdates.courier_name = cn; }
          }
          if (!order.tracking_url) {
            const tu = summary?.tracking_url || summary?.trackingUrl || summary?.data?.tracking_url
              || summary?.summary?.tracking_url || null;
            if (tu) { updates.tracking_url = tu; shipmentUpdates.tracking_url = tu; }
          }

          if (Object.keys(updates).length > 0) {
            await order.update(updates, { transaction });
            await upsertShipment(order.id, shipmentUpdates, transaction);
            logger.debug(`📦 Shipment summary fallback filled: ${JSON.stringify(updates)}`);
          }
        } catch (summaryErr) {
          logger.debug(`⚠️ Shipment summary fallback failed: ${summaryErr.message}`);
        }
      }

    } else {
      const dataObj = trackingResult?.data;
      const responseKeys = (dataObj && typeof dataObj === 'object' && !Array.isArray(dataObj))
        ? Object.keys(dataObj)
        : [];
      const topStatusCode = trackingResult?.status_code ?? null;
      const topMessage = trackingResult?.status_message || trackingResult?.message || null;
      logger.warn(
        `⚠️ No tracking data in ${providerName} for AWB "${waybill}" ` +
        `(order ${order.order_number}). status_code=${topStatusCode}, ` +
        `response keys=[${responseKeys.join(',')}], message=${topMessage || 'none'}. ` +
        `Full response: ${JSON.stringify(trackingResult)}`
      );
      return {
        success: false,
        error: `No tracking data in ${providerName} for AWB ${waybill}` +
          (responseKeys.length > 0 ? ` (response keyed by: ${responseKeys.join(', ')})` : '') +
          (topMessage ? ` — ${topMessage}` : ''),
        awb: waybill,
        response_keys: responseKeys,
      };
    }

  } catch (error) {
    logger.error(`❌ Failed to update status for order ${order.order_number}:`, error.message);
    return {
      success: false,
      error: error.message
    };
  }
};

// Prepare order data for Shipping API
module.exports.prepareShippingOrderData = async (order, providerName = 'ithink', selectedLogistics = null, serviceType = null) => {
  try {
    // Get customer details
    const customer = order.User || order.GuestUser;
    const shippingAddress = order.ShippingAddress;

    // Use shipping address full_name first, then fall back to customer info
    const customerName = shippingAddress?.full_name
      || (customer?.firstName && customer?.lastName
          ? `${customer.firstName} ${customer.lastName}`
          : customer?.username || customer?.email)
      || 'Customer';

    const customerMobile = shippingAddress?.phone || customer?.phone;
    if (!customerMobile) {
      throw new Error(`Order ${order.order_number}: No phone number found for shipping`);
    }
    const customerEmail = customer?.email || '';

    // Prepare products array
    const products = order.OrderItems.map(item => ({
      productId: item.Product?.id || '',
      productName: item.Product?.name || 'Product',
      unitPrice: parseFloat(item.price) || 0,
      quantity: item.quantity || 1,
      productCategory: 'Socks',
      sku: item.ProductVariation?.sku || item.Product?.sku || `PROD-${item.Product?.id || ''}`,
      hsnCode: item.Product?.hsn_code || '',
      taxRate: 0,
      productDiscount: 0
    }));

    // Calculate shipment dimensions based on item quantities
    const dims = shippingProviderFactory.getProviderByName('ithink', 1).calculateShipmentDimensions(order.OrderItems);

    // iThink-only mode: resolve warehouse ID from ITHINK_PICKUP_ADDRESS_ID setting
    const brandId = order.brand_id || 1;
    let pickAddressId = null;
    let returnAddressId = null;

    logger.debug(`📍 Resolving warehouse ID for ${providerName} (Brand: ${brandId})`);

    settingsHelper.clearCache(brandId);

    if (providerName === 'ithink') {
      pickAddressId = await settingsHelper.getSetting(brandId, 'ITHINK_PICKUP_ADDRESS_ID', null);
      returnAddressId = await settingsHelper.getSetting(brandId, 'ITHINK_RETURN_ADDRESS_ID', pickAddressId);
      logger.debug(`🏢 iThink Warehouse: pickup=${pickAddressId}, return=${returnAddressId}`);
      if (!pickAddressId) {
        throw new Error(`ITHINK_PICKUP_ADDRESS_ID is not configured for brand ${brandId}. Set it in Dashboard → Settings → Shipping.`);
      }
    }

    // Prepare order payload — the same shape works for both providers; each
    // service's formatter picks the fields it needs.
    const shippingOrderData = {
      orderId: order.order_number,
      customer_Name: customerName,
      customer_Mobile: customerMobile,
      customer_Emailid: customerEmail,
      customer_Address: shippingAddress?.address || '',
      landMark: '',
      customer_Address_Type: 'Home',
      customer_PinCode: String(shippingAddress?.pincode || '').trim(),
      customer_City: String(shippingAddress?.city || '').trim(),
      customer_State: String(shippingAddress?.state || '').trim(),
      payment_Mode: (providerName === 'ithink' ? isIThinkCod(order) : order.payment_type === 'cod') ? 1 : 2,
      express_Type: 'surface',
      is_Ndd: 0,
      order_Amount: parseFloat(order.total_amount) || 0,
      tax_Amount: 0,
      extra_Charges: parseFloat(order.shipping_fee) || 0,
      total_Amount: parseFloat(order.final_amount) || 0,
      shipment_Weight: dims.shipment_Weight,
      shipment_Length: dims.shipment_Length,
      shipment_Width: dims.shipment_Width,
      shipment_Height: dims.shipment_Height,
      latitude: 0,
      longitude: 0,
      pick_Address_ID: pickAddressId,
      return_Address_ID: returnAddressId,
      products: products,
      courierId: 0, // Auto-selection
      // For iThink courier selection (passed by admin via modal)
      logistics: selectedLogistics || null,
      s_type: serviceType || null
    };

    return shippingOrderData;

  } catch (error) {
    logger.error('Error preparing order data:', error);
    throw error;
  }
};

async function queueManualBooking(order, selection = {}) {
  // Preserve the last provider response so the worker can detect a partial
  // booking even if it was recorded after the endpoint loaded the order.
  const [updated] = await Order.update({ shipping_sync_status: 'pending', shipping_sync_attempts: 0 }, {
    where: {
      id: order.id, shipping_waybill: null, shipping_sync_error: order.shipping_sync_error ?? null,
      shipping_sync_status: { [Op.notIn]: ['synced', 'syncing'] },
    },
  });
  if (!updated) return false;
  const { enqueue } = require('../services/integrationQueue.js');
  await enqueue('shipping:sync-order', { orderId: order.id, auto: false, ...selection },
    { attempts: 3, backoff: { type: 'exponential', delay: 8000 }, requireProcessor: true });
  return true;
}

// A review confirmation applies only to the currently displayed failure.
module.exports.recoverIThinkBooking = async (req, res) => {
  if (req.body?.confirmedNoShipment !== true) {
    return res.status(400).json({ success: false, message: 'Confirm that iThink has no shipment for this order.' });
  }
  try {
    const order = await Order.findByPk(req.params.id, {
      attributes: ['id', 'status', 'shipping_waybill', 'tracking_number', 'shipping_sync_status', 'shipping_sync_error'],
    });
    if (!order) return res.status(404).json({ success: false, message: 'Order not found.' });
    if (order.shipping_waybill || order.tracking_number || order.shipping_sync_status !== 'failed' ||
        !ITHINK_RECOVERY_ORDER_STATES.includes(order.status) ||
        !canRecoverIThinkBooking(order.shipping_sync_error) || isActiveIThinkRecovery(order.shipping_sync_error) || req.body.reviewedError !== order.shipping_sync_error) {
      return res.status(409).json({ success: false, message: 'The booking has changed or cannot be retried. Refresh the order and check iThink again.' });
    }
    const queuedError = makeRecoveryStatus('queued', order.shipping_sync_error, 'Waiting for a booking worker.');
    const [queued] = await Order.update({ shipping_sync_error: queuedError }, {
      where: {
        id: order.id, shipping_waybill: null,
        [Op.or]: [{ tracking_number: null }, { tracking_number: '' }],
        shipping_sync_status: 'failed', status: { [Op.in]: ITHINK_RECOVERY_ORDER_STATES },
        shipping_sync_error: order.shipping_sync_error,
      },
    });
    if (!queued) return res.status(409).json({ success: false, message: 'The booking changed. Refresh the order and check iThink again.' });
    const { enqueue } = require('../services/integrationQueue.js');
    try {
      await enqueue('shipping:sync-order', {
        orderId: order.id, auto: false,
        recovery: { reviewedError: queuedError, reviewedBy: req.user?.id },
      }, { attempts: 3, backoff: { type: 'fixed', delay: 5000 }, requireProcessor: true });
    } catch (error) {
      await Order.update({ shipping_sync_error: order.shipping_sync_error }, {
        where: { id: order.id, shipping_waybill: null, shipping_sync_error: queuedError },
      });
      throw error;
    }
    return res.status(202).json({ success: true, queued: true, bookingStatus: queuedError, message: 'Booking retry queued. OBZUS will check current courier availability.' });
  } catch (error) {
    logger.error('Failed to queue iThink booking recovery:', error.message);
    return res.status(500).json({ success: false, message: 'Could not queue the booking retry.' });
  }
};

// Enhanced single order sync endpoint
module.exports.syncSingleOrderWithShipping = async (req, res) => {
  try {
    const { id } = req.params;

    // Light lookup only — the slow courier booking runs in the background queue,
    // never inside this request, so the response is instant and a slow iThink
    // call can't tie up a Passenger worker (which surfaced as "Network Error" on
    // other requests).
    const order = await Order.findByPk(id, {
      attributes: ['id', 'order_number', 'status', 'shipping_sync_status', 'shipping_waybill', 'shipping_sync_error'],
    });
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });

    if (['cancelled', 'order cancelled'].includes(order.status)) {
      return res.json({ success: true, skipped: true, message: `Order ${order.order_number} is cancelled. No sync needed.` });
    }
    if (order.shipping_waybill || order.shipping_sync_status === 'synced') {
      return res.json({ success: true, queued: false, message: `Order ${order.order_number} is already booked.` });
    }
    if (isUnconfirmedIThinkBooking(order.shipping_sync_error)) {
      return res.status(409).json({ success: false, message: 'Check the order in iThink for an AWB before booking again.' });
    }

    // Mark "booking in progress" so the row shows Pending Sync, then hand the
    // actual courier booking to the shipping:sync-order worker (auto-selects the
    // best courier, retries on transient failure, records the AWB / error).
    if (!await queueManualBooking(order)) {
      return res.status(409).json({ success: false, message: 'The booking changed. Refresh the order and check its current status.' });
    }

    return res.json({
      success: true,
      queued: true,
      message: `Booking queued for ${order.order_number}.`,
      data: { order: { id: order.id, order_number: order.order_number, status: order.status } },
    });
  } catch (error) {
    logger.error('❌ SINGLE ORDER SYNC (enqueue) FAILED:', error);
    return res.status(500).json({ success: false, message: 'Could not start booking', error: error.message });
  }
};

// ══════════════════════════════════════════════════════════════════════════════
// Bulk Status Refresh — fetch latest Shipping status for old/synced orders.
// Run by the twice-daily cron:shipping-status-refresh job (no HTTP route).
// Query params: ?limit=50&status=processing,booked,shipped&older_than_days=0
// ══════════════════════════════════════════════════════════════════════════════
module.exports.bulkRefreshShippingStatus = async (req, res) => {
  try {
    // Resolve provider for the requested brand (default 1) just to fail fast if
    // credentials are wrong. Inside the loop, each order resolves its own
    // provider based on the shipment row that created it.
    const defaultBrandId = parseInt(req.query?.brand_id, 10) || 1;
    const defaultProvider = await shippingProviderFactory.getShippingProvider(defaultBrandId);
    const defaultProviderName = await shippingProviderFactory.getProviderName(defaultBrandId);

    logger.debug(`=== BULK ${defaultProviderName.toUpperCase()} STATUS REFRESH START ===`);

    // STEP 1: Test the default provider connection
    const testResult = await defaultProvider.testConnection();
    if (!testResult.success) {
      return res.status(400).json({
        success: false,
        message: `${defaultProviderName} connection failed`,
        provider: defaultProviderName,
        error: testResult.message,
      });
    }

    // STEP 2: Parse filters
    const limit = Math.min(parseInt(req.query.limit) || 50, 300);
    const olderThanDays = parseInt(req.query.older_than_days) || 0;
    const statusFilter = req.query.status
      ? req.query.status.split(',').map(s => s.trim()).filter(s => !['delivered', 'rto delivered', 'cancelled', 'order cancelled'].includes(s))
      : ['confirmed', 'processing', 'booked', 'pickup initiated', 'manifested', 'in transit', 'shipped', 'out for delivery', 'undelivered', 'rto', 'exception'];

    const dateFilter = olderThanDays > 0
      ? { [Op.lt]: new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000) }
      : { [Op.ne]: null };

    // STEP 3: Fetch orders that have a waybill and are in active statuses
    const orders = await Order.findAll({
      where: {
        shipping_waybill: { [Op.and]: [{ [Op.ne]: null }, { [Op.ne]: '' }] },
        status: { [Op.in]: statusFilter },
        order_number: { [Op.notLike]: '%TEST%' },
        createdAt: dateFilter,
      },
      include: [
        { model: OrderItem, as: 'OrderItems', include: [{ model: Product, as: 'Product' }, { model: ProductVariation, as: 'ProductVariation' }] },
        { model: User, as: 'User', attributes: ['id', 'username', 'email'], required: false },
        { model: GuestUser, as: 'GuestUser', attributes: ['id', 'email', 'firstName', 'lastName', 'phone'], required: false },
        { model: ShippingAddress, as: 'ShippingAddress' },
        { model: Payment, as: 'Payment' },
      ],
      order: [['createdAt', 'ASC']],
      limit,
    });

    logger.debug(`📦 Found ${orders.length} synced orders to refresh (limit: ${limit}, statuses: ${statusFilter.join(',')})`);

    const results = {
      total: orders.length,
      updated: 0,
      unchanged: 0,
      validation_failed: 0,
      errors: 0,
      details: [],
      validation_issues: [],
      errors_list: [],
    };

    // STEP 4: Process each order with its own transaction, in bounded batches.
    // Each order opens a transaction + several sub-queries + a courier API call,
    // so a batch can hold up to BATCH_SIZE DB connections at once. Keep this a
    // few UNDER the DB pool (DB_POOL_MAX, default 10) so a batch can never drain
    // the whole pool — otherwise, on a slow/loaded DB, orders time out waiting
    // for a connection ("Operation timeout"). Env-tunable: raise it once the DB
    // is healthy (disk freed) for faster refreshes.
    const BATCH_SIZE = Math.max(1, parseInt(process.env.SHIPPING_REFRESH_BATCH, 10) || 5);
    for (let i = 0; i < orders.length; i += BATCH_SIZE) {
      const batch = orders.slice(i, i + BATCH_SIZE);

      const batchPromises = batch.map(async (order) => {
        // ── Pre-refresh validation ──────────────────────────────────────
        // A malformed address must not abort the whole batch (Promise.all).
        let issues;
        try { issues = module.exports.validateOrderForShipping(order); }
        catch (e) { issues = [`Could not validate: ${e.message}`]; }
        if (issues.length > 0) {
          results.validation_failed++;
          results.validation_issues.push({
            order_number: order.order_number,
            order_id: order.id,
            status: order.status,
            waybill: order.shipping_waybill,
            issues,
          });
          // Still attempt refresh — validation issues don't block status reads
          logger.warn(`⚠️ Order ${order.order_number} has validation issues: ${issues.join('; ')}`);
        }

        const orderTx = await sequelize.transaction();
        try {
          const refreshResult = await module.exports.updateOrderStatusFromShipping(order, orderTx);

          if (refreshResult.success) {
            await commitTransaction(orderTx);

            if (refreshResult.statusChanged) {
              results.updated++;
              results.details.push({
                order_number: order.order_number,
                order_id: order.id,
                previous_status: refreshResult.previousStatus,
                new_status: refreshResult.newStatus,
                waybill: order.shipping_waybill,
                payment_status_changed: refreshResult.newStatus === 'delivered' || refreshResult.newStatus === 'rto',
                message: refreshResult.message,
              });
            } else {
              results.unchanged++;
            }
          } else {
            await rollbackTransaction(orderTx);
            results.errors++;
            results.errors_list.push({
              order_number: order.order_number,
              awb: refreshResult.awb || order.shipping_waybill || order.tracking_number || null,
              error: refreshResult.error,
              ...(refreshResult.response_keys ? { ithink_response_keys: refreshResult.response_keys } : {}),
            });
          }
        } catch (err) {
          await rollbackTransaction(orderTx);
          results.errors++;
          results.errors_list.push({
            order_number: order.order_number,
            awb: order.shipping_waybill || order.tracking_number || null,
            error: err.message,
          });
        }
      });

      await Promise.all(batchPromises);

      // Rate-limit between batches
      if (i + BATCH_SIZE < orders.length) {
        await new Promise(r => setTimeout(r, 1000));
      }
    }

    logger.debug("\n=== BULK REFRESH SUMMARY ===");
    logger.debug(`📦 Total: ${results.total} | ✅ Updated: ${results.updated} | ➖ Unchanged: ${results.unchanged} | ⚠️ Validation issues: ${results.validation_failed} | ❌ Errors: ${results.errors}`);

    return res.json({
      success: true,
      message: `Bulk status refresh completed: ${results.updated} updated, ${results.unchanged} unchanged, ${results.errors} errors`,
      data: results,
    });

  } catch (error) {
    logger.error("❌ BULK REFRESH FAILED:", error);
    return res.status(500).json({ success: false, message: 'Bulk status refresh failed', error: error.message });
  }
};

// ══════════════════════════════════════════════════════════════════════════════
// Get available couriers for an order (rate check)
// GET /api/orders/:id/shipping/couriers
// Returns list of couriers with rates and ETAs for admin to pick from
// ══════════════════════════════════════════════════════════════════════════════
module.exports.getAvailableCouriers = async (req, res) => {
  try {
    const orderId = req.params.id;

    // 1. Validate order first
    const { validateOrderForShipping } = require('../services/shippingValidationService');
    const validation = await validateOrderForShipping(orderId);

    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: 'Order has validation errors — fix these before selecting a courier',
        errors: validation.errors,
        warnings: validation.warnings,
      });
    }

    // 2. Load order + address for pincode
    const order = await Order.findByPk(orderId, {
      include: [
        { model: ShippingAddress, as: 'ShippingAddress' },
        { model: OrderItem, as: 'OrderItems' },
      ],
    });

    if (!order || !order.ShippingAddress) {
      return res.status(404).json({ success: false, message: 'Order or shipping address not found' });
    }

    // 3. Get provider and fetch couriers
    const { getShippingProvider, getProviderName } = require('../services/shippingProviderFactory');
    const providerName = await getProviderName(order.brand_id || 1);
    const provider = await getShippingProvider(order.brand_id || 1);

    const totalQty = order.OrderItems.reduce((s, i) => s + (i.quantity || 0), 0);
    const route = providerName === 'ithink' ? await getIThinkRoute(order) : null;
    const warehousePincode = route?.from || await settingsHelper.getSetting(order.brand_id || 1, 'DEFAULT_WAREHOUSE_PINCODE', '395006');
    let couriers = [];
    if (route) {
      try {
        couriers = await discoverIThinkCouriers(provider, route);
      } catch (error) {
        logger.warn(`iThink rate check unavailable for ${order.order_number}: ${error.message}`);
      }
      if (!couriers.length) couriers = await discoverIThinkCouriers(provider, route, true);
      return res.json({
        success: true,
        provider: providerName,
        order_number: order.order_number,
        route: { from: route.from, to: route.to, city: order.ShippingAddress.city, payment_type: order.payment_type },
        warnings: validation.warnings,
        couriers: orderIThinkOptions(couriers, route),
      });
    } else {
      // Shipping rate calculator
      const rates = await provider.calculateRates({
        source_Pincode: warehousePincode,
        destination_Pincode: order.ShippingAddress.pincode,
        payment_Mode: order.payment_type === 'cod' ? 'COD' : 'P',
        amount: parseFloat(order.final_amount),
        express_Type: 'surface',
        shipment_Weight: totalQty * 0.07,
        shipment_Length: 14,
        shipment_Width: 3,
        shipment_Height: 10 * totalQty,
      });
      couriers = Array.isArray(rates) ? rates : (rates?.data || []);
    }

    // Optional blocklist — hide excluded couriers from the picker (empty by
    // default, so DTDC is shown). Set COURIER_EXCLUDE to block specific couriers.
    const excludeRaw = await settingsHelper.getSetting(order.brand_id || 1, 'COURIER_EXCLUDE', '');
    const excludeList = String(excludeRaw || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (excludeList.length && Array.isArray(couriers)) {
      couriers = couriers.filter((c) => {
        const name = String(
          c?.logistics || c?.code || c?.name || c?.courier_name || c?.logistics_name || c?.courier || ''
        ).toLowerCase();
        return !excludeList.some((tok) => name.includes(tok));
      });
    }

    // Surface only — every parcel ships surface, not air/express. Keep surface
    // (economy) services when the route has any; fall back to all otherwise so
    // the picker is never empty.
    if (Array.isArray(couriers) && couriers.length) {
      const sTypeOf = (c) => String(c?.s_type || c?.service_type || c?.serviceType || c?.service || '').toLowerCase();
      const isSurface = (c) => { const t = sTypeOf(c); return !t || /econom|surface|ground|standard|deliver/i.test(t); };
      const surface = couriers.filter(isSurface);
      if (surface.length) couriers = surface;
    }

    return res.json({
      success: true,
      provider: providerName,
      order_number: order.order_number,
      route: {
        from: warehousePincode,
        to: order.ShippingAddress.pincode,
        city: order.ShippingAddress.city,
        payment_type: order.payment_type,
      },
      warnings: validation.warnings,
      couriers,
    });
  } catch (error) {
    logger.error('getAvailableCouriers error:', error.message);
    return res.status(500).json({ success: false, message: 'Failed to fetch couriers', error: error.message });
  }
};

/**
 * Sync an order with a user-selected courier
 * POST /api/orders/:id/sync-with-courier
 * Body: { logistics: 'delhivery', s_type: 'surface' }
 */
module.exports.syncWithCourier = async (req, res) => {
  try {
    const { id } = req.params;
    let { logistics, s_type, auto } = req.body;
    s_type = s_type || 'surface';

    logger.debug(`=== SYNC WITH COURIER (queued): Order ${id}, Logistics: ${logistics}, Auto: ${auto} ===`);

    // Lightweight, connection-safe pre-checks — plain reads, NO long-lived
    // transaction and NO external courier call on the request path. The slow
    // provider round-trip is handed to the integration queue so this endpoint
    // returns immediately and never pins a DB connection (which is what used
    // to exhaust `max_user_connections` and surface as "Network Error" on the
    // dashboard).
    const order = await Order.findByPk(id, {
      include: [{ model: ShippingAddress, as: 'ShippingAddress' }],
    });
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    if (order.status === 'cancelled') {
      return res.json({
        success: true,
        message: `Order ${order.order_number} is cancelled. No sync needed.`,
        data: { order: { id: order.id, order_number: order.order_number, status: order.status, action: 'skipped' } },
      });
    }
    if (order.shipping_waybill || order.shipping_sync_status === 'synced') {
      return res.json({ success: true, queued: false, message: `Order ${order.order_number} is already booked.` });
    }
    if (isUnconfirmedIThinkBooking(order.shipping_sync_error)) {
      return res.status(409).json({ success: false, message: 'Check the order in iThink for an AWB before booking again.' });
    }

    // Validate (reads only) before queueing so operators get instant feedback
    // on bad addresses instead of a silent queued failure.
    const { validateOrderForShipping } = require('../services/shippingValidationService');
    const validation = await validateOrderForShipping(id);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: 'Order has validation errors',
        errors: validation.errors,
      });
    }

    // Hand off to the integration queue (Bull on Redis). Bounded worker
    // concurrency caps how many syncs hold a DB connection at once. If Redis
    // is down, enqueue() runs the job inline AFTER this response is sent, so
    // the request still never holds a connection during the provider call.
    if (!await queueManualBooking(order, {
      logistics: (auto ? null : logistics) || null,
      serviceType: s_type,
    })) {
      return res.status(409).json({ success: false, message: 'The booking changed. Refresh the order and check its current status.' });
    }

    // NOTE: we deliberately do NOT pre-set shipping_sync_status to 'syncing' here.
    // enhancedSyncSingleOrder treats 'syncing' as "already in flight" and would
    // skip the job we just queued. The worker owns the sync state machine.

    return res.status(202).json({
      success: true,
      queued: true,
      message: `Booking queued for ${order.order_number}. If iThink rejects the selected courier for this route, another eligible courier will be tried.`,
      data: {
        auto: !!auto || !logistics,
        logistics: (auto ? null : logistics) || null,
        order: { id: order.id, order_number: order.order_number, status: order.status, action: 'queued' },
      },
    });
  } catch (error) {
    logger.error('❌ SYNC WITH COURIER (queue) FAILED:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to queue order sync',
      error: error.message,
    });
  }
};

/**
 * Generate label for a single order
 * GET /api/orders/:id/label/generate
 */
module.exports.generateLabelForOrder = async (req, res) => {
  try {
    const { id } = req.params;

    logger.debug(`=== GENERATE LABEL FOR ORDER ${id} ===`);

    // Fetch the order with shipment info
    const order = await Order.findByPk(id, {
      include: [
        { model: OrderShipment, as: 'Shipment' }
      ]
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: `Order ${id} not found`
      });
    }

    // Check if order has a waybill (is synced)
    const waybill = order.Shipment?.waybill || order.shipping_waybill;
    if (!waybill) {
      return res.status(400).json({
        success: false,
        message: `Order ${order.order_number} has not been synced yet. Please sync the order first.`
      });
    }

    // Get provider for this order
    const { service: provider, name: providerName } = await resolveProviderForOrder(order);

    logger.debug(`📄 Generating label for waybill: ${waybill} via ${providerName}`);

    // Call provider to generate label
    let labelResult = null;
    let labelUrl = null;
    let labelProviderError = null;

    if (providerName === 'ithink' && typeof provider.getLabel === 'function') {
      labelResult = await provider.getLabel({ waybills: [waybill] });
      if (labelResult.success) {
        labelUrl = labelResult.pdfUrl || labelResult.file_name;
        logger.debug(`✅ iThink label generated. URL: ${labelUrl}`);
      } else {
        labelProviderError = labelResult.error || labelResult.message || null;
        logger.warn(`⚠️ iThink label generation failed: ${labelProviderError}`);
      }
    }

    // If we got a label URL but it's not saved, save it
    if (labelUrl && (!order.shipping_label_url || order.shipping_label_url !== labelUrl)) {
      await order.update({ shipping_label_url: labelUrl });
      if (order.Shipment) {
        await order.Shipment.update({ label_url: labelUrl });
      }
      logger.debug(`💾 Label URL saved to database`);
    }

    if (labelUrl) {
      return res.json({
        success: true,
        message: `Label generated for order ${order.order_number}`,
        data: {
          provider: providerName,
          order_id: order.id,
          order_number: order.order_number,
          waybill: waybill,
          labelUrl: labelUrl,
          labelId: `LABEL-${order.id}-${Date.now()}`
        }
      });
    } else {
      logger.warn(`⚠️ Could not generate label for order ${order.order_number}: ${labelProviderError || 'no provider response'}`);
      return res.status(400).json({
        success: false,
        message: labelProviderError
          ? `Label generation failed for order ${order.order_number}: ${labelProviderError}`
          : `Could not generate label for order ${order.order_number}. Try syncing the order again or contact support.`,
        data: {
          order_number: order.order_number,
          waybill: waybill,
          provider: providerName,
          provider_error: labelProviderError,
        }
      });
    }

  } catch (error) {
    logger.error('❌ GENERATE LABEL FAILED:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to generate label',
      error: error.message
    });
  }
};


