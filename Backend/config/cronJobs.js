const cron = require('node-cron');

/**
 * Scheduled jobs — the registry (JOBS) and their wiring (initializeCronJobs).
 *
 * Each entry: key, plain-English name and schedule (shown on the dashboard's
 * System health page), the cron expression + time zone, how it runs, and
 * run() — the job itself, which returns a one-line plain-English summary
 * (or { summary, status }) that services/jobRunService.js records per run.
 *
 * How a job runs:
 *   mode 'inline' — node-cron runs it right on the tick (light jobs).
 *   mode 'queue'  — the tick only enqueues a Bull message `cron:<key>`; the
 *                   queue worker runs it one-at-a-time (concurrency 1) and it
 *                   can move to a dedicated worker with zero code change.
 *                   queue: 'once' — attempts:1, NO retry (these jobs send
 *                   customer WhatsApp messages; a retry could re-send) and a
 *                   jobId per minute-slot, so with several app instances
 *                   firing the same tick Bull keeps ONE job for that slot.
 *                   queue: 'retry' — Bull's default retries (5 attempts,
 *                   exponential backoff); also enqueued by the HTTP cron
 *                   trigger (/api/cron/run, see routes/routesManager.js).
 * Falls back to inline execution when Redis is unavailable (see
 * services/integrationQueue.js).
 *
 * tz: 'Asia/Kolkata' pins a job to IST; tz: null follows the server clock
 * (left as it was — the System health page shows the real next run).
 *
 * Every run (scheduled or "Run now") goes through runLogged(): one run of a
 * job at a time, timed, and recorded in job_runs.
 */

const IST = 'Asia/Kolkata';

// ── Summary helpers ────────────────────────────────────────────────────────
// "9 sent · 2 skipped (no number) · 1 failed" — zero counts are left out.
function countLine(head, parts) {
  return [head, ...parts.filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`)].join(' · ');
}
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
// Some sends failed → partial; all of them failed → failed.
const statusFor = (done, failed) => (failed > 0 ? (done > 0 ? 'partial' : 'failed') : 'ok');

function addWhatsAppFailure(failures, err, whatsappService) {
  const reason = whatsappService.sendFailureReason(err);
  failures.set(reason, (failures.get(reason) || 0) + 1);
}

function whatsAppFailureDetails(failures) {
  return [...failures].slice(0, 8).map(([reason, count]) => `${count} × ${reason}`).join('\n') || null;
}

function acceptedMessageId(result) {
  const id = result?.messages?.[0]?.id;
  if (!id) throw new Error('WhatsApp did not return a message ID');
  return id;
}

// Cart-rule gate reasons (services/cartRecoveryService.js) → summary labels.
const GATE_LABEL = {
  below_min: 'skipped (below minimum value)',
  quiet_hours: 'waiting (quiet hours)',
  too_soon: 'waiting',
  messaged_recently: 'skipped (messaged recently)',
  ordered: 'skipped (already ordered)',
  no_number: 'skipped (no number)',
};
function gateParts(gateSkips) {
  return Object.entries(gateSkips).map(([reason, n]) => [n, GATE_LABEL[reason] || `skipped (${reason})`]);
}

// ── Job bodies ─────────────────────────────────────────────────────────────

// Courier status refresh (moved here from integrationQueueWorkers.js).
async function shippingStatusRefresh() {
  const orderShippingController = require('../controller/orderShippingController.js');
  const mockReq = {
    user: { id: 'system', username: 'cron_job' },
    // Recent webhook transitions already provided a fresh courier update.
    shippingRefreshStaleBefore: new Date(Date.now() - 2 * 60 * 60 * 1000),
    query: {
      limit: 100,
      status: 'confirmed,processing,booked,pickup initiated,manifested,in transit,shipped,out for delivery,undelivered,rto,exception',
    },
  };
  let result = null;
  let failure = null;
  const mockRes = {
    json: (data) => { result = data; },
    status: (code) => ({ json: (body) => { failure = { code, body }; } }),
  };
  await orderShippingController.bulkRefreshShippingStatus(mockReq, mockRes);
  if (failure) {
    const why = failure.body?.error || failure.body?.message || `error ${failure.code}`;
    return { status: 'failed', summary: `Couldn't refresh: ${why}`.slice(0, 200), error: JSON.stringify(failure.body || {}).slice(0, 2000) };
  }
  const r = result?.data || {};
  if (!r.total) return 'No shipments to check';
  const ok = (r.updated || 0) + (r.unchanged || 0);
  const errs = (r.errors || 0) + (r.validation_failed || 0);
  return {
    status: statusFor(ok, errs),
    summary: countLine(`${plural(r.total, 'shipment', 'shipments')} checked · ${r.updated || 0} updated`, [[errs, "couldn't be checked"]]),
    error: errs ? (r.errors_list || []).slice(0, 5).map((e) => `${e.order_number}: ${e.error}`).join('\n') || null : null,
  };
}

// Daily booking batch. iThink orders are NOT booked on payment; each is queued
// with pickup_hold_until (the date of its batch). This run books every order
// whose batch date has arrived. Booking at 11:00 IST (past the courier's
// same-day cut-off) makes iThink schedule the pickup for the NEXT day — so
// orders placed before 11:00 book today and are picked up tomorrow; a batch
// held through a closed day books once the pickup lands on an allowed day.
// The queue worker re-checks the schedule: it books, or re-holds to the next
// allowed day.
async function releaseHeldPickups() {
  const { Order } = require('../model/orderModel.js');
  const { Op } = require('sequelize');
  const { ITHINK_RECOVERY_ORDER_STATES } = require('../services/iThinkCourierRouting.js');
  const todayIst = new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
  const due = await Order.findAll({
    where: {
      pickup_hold_until: { [Op.ne]: null, [Op.lte]: todayIst },
      shipping_waybill: null,
      status: { [Op.in]: ITHINK_RECOVERY_ORDER_STATES },
    },
    attributes: ['id', 'order_number'],
    limit: 500,
  });
  if (!due.length) return 'No orders waiting to be booked';
  const { enqueue } = require('../services/integrationQueue.js');
  let queued = 0;
  for (const o of due) {
    try { await enqueue('shipping:sync-order', { orderId: o.id, attempt: 1 }); queued++; } catch (_) {}
  }
  const failed = due.length - queued;
  return {
    status: statusFor(queued, failed),
    summary: countLine(`${plural(queued, 'held order', 'held orders')} sent for booking`, [[failed, "couldn't be queued"]]),
  };
}

// Leaked stock-reservation cleanup. Abandoned checkouts let their reservation
// session expire, but the stock:reserved counter has no TTL, so without this
// sweep popular items drift into phantom "out of stock" while the DB still
// has inventory.
async function reservationCleanup() {
  const { cleanupLeakedReservations } = require('../services/stockReservationService.js');
  const { corrected } = await cleanupLeakedReservations();
  return corrected > 0 ? `${plural(corrected, 'stuck stock hold', 'stuck stock holds')} released` : 'Nothing to fix';
}

// Keeps time-based badges (new arrival) and stock badges current without
// anyone editing a product.
async function badgeRefresh() {
  const { checked, changed } = await require('../services/badgeService.js').refreshAllBadges();
  return `${changed} of ${plural(checked, 'product badge', 'product badges')} updated`;
}

// Loyalty points expiry (moved here from integrationQueueWorkers.js).
async function loyaltyExpiry() {
  const result = await require('../services/loyaltyService.js').expirePoints();
  const n = result?.expiredCount || 0;
  return n ? `${plural(n, 'batch', 'batches')} of points expired` : 'No points due to expire';
}

// For every Razorpay payment marked pending/failed in the last 48h, ask
// Razorpay what really happened and reconcile our local row. Catches dropped
// webhooks and signature-rejection races.
async function paymentReconciliation() {
  const { reconcileRecentPayments } = require('../services/paymentReconciliationService.js');
  // Queue mode if Bull is wired; falls back to inline if Redis is down.
  // RECON_USE_QUEUE=false lets an operator force inline if needed.
  const useQueue = process.env.RECON_USE_QUEUE !== 'false';
  const s = await reconcileRecentPayments({ sinceHours: 48, limit: 500, useQueue });
  if (s.mode === 'queue') {
    // Payments charged at Razorpay with no order yet are handled inline.
    const o = s.orphans || {};
    const orphanParts = [[o.corrected || 0, 'charged-without-order fixed'], [o.skipped || 0, 'charged-without-order left for an admin'], [o.errors || 0, "charged-without-order couldn't be checked"]];
    if (!s.total && !o.checked) return 'No unpaid online payments to check';
    return {
      status: statusFor(s.enqueued + (o.corrected || 0), (s.total - s.enqueued) + (o.errors || 0)),
      summary: countLine(`${plural(s.enqueued, 'unpaid online payment', 'unpaid online payments')} sent for checking with Razorpay`, [[s.total - s.enqueued, "couldn't be queued"], ...orphanParts]),
    };
  }
  if (!s.checked) return 'No unpaid online payments to check';
  return {
    status: statusFor(s.checked - s.errors, s.errors),
    summary: countLine(`${plural(s.checked, 'payment', 'payments')} checked · ${s.corrected} fixed (paid at Razorpay)`, [[s.errors, "couldn't be checked"]]),
  };
}

// DPDP data retention sweep. Drops stale analytics / leads / contact /
// abandoned-guest rows per the configured windows. Order & invoice data is
// never touched. A handful of bounded DELETEs.
async function dataRetention() {
  const { runRetention } = require('../services/dataRetentionService.js');
  const s = await runRetention();
  await require('../services/serverWatchService.js').pruneHistory();
  const LABEL = { funnel_events: 'visit events', utm_tracking: 'ad-click records', lead_captures: 'leads', contact_messages: 'contact messages', guest_users: 'guest accounts' };
  const removed = Object.entries(s).filter(([, v]) => typeof v === 'number' && v > 0).map(([k, v]) => `${v} ${LABEL[k] || k}`);
  const errored = Object.entries(s).filter(([, v]) => v === 'error').map(([k]) => LABEL[k] || k);
  const head = removed.length ? `Removed ${removed.join(' · ')}` : 'Nothing old enough to remove';
  if (!errored.length) return head;
  return { status: 'partial', summary: `${head} · couldn't clean ${errored.join(', ')}` };
}

// Meta ad spend (Reports → Ads): every store's linked ad account, ad level,
// one row per ad per day into ad_spend_daily. First run backfills 90 days,
// later runs refresh the last 3 (Meta revises recent days). Skipped until a
// token and at least one ad account are linked.
async function metaAdsSync() {
  return require('../services/metaAdsService.js').syncAll();
}

// ── Abandoned Cart Recovery (logged-in carts) ─────────────────────────────
// Finds carts with items that haven't converted to an order in 1 hour.
async function abandonedCart() {
  // Load via associations to ensure all relationships are registered
  const { Cart, CartItem, User, Order, Product, Brand } = require('../model/associations.js');
  const { Op } = require('sequelize');
  const whatsappService = require('../services/whatsappService.js');

  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const oneDayAgo  = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // Find active carts updated between 1h and 24h ago (not too old, not too fresh)
  const abandonedCarts = await Cart.findAll({
    where: { status: 'active', updatedAt: { [Op.between]: [oneDayAgo, oneHourAgo] } },
    include: [
      { model: CartItem, as: 'CartItems', required: true, include: [{ model: Product,
        include: [{ model: Brand, as: 'Brands', attributes: ['id'], through: { attributes: [] } }] }] },
      { model: User, attributes: ['id', 'username', 'phone', 'email'] },
    ],
  });
  if (!abandonedCarts.length) return 'No abandoned carts';

  let sent = 0; let noPhone = 0; let ordered = 0; let optedOut = 0; let switchedOff = 0; let failed = 0; let unknownStore = 0;
  const gateSkips = {};
  const failures = new Map();
  for (const cart of abandonedCarts) {
    try {
      const user = cart.User;
      if (!user?.phone) { noPhone++; continue; }

      // Old server carts don't carry a storefront. Only use one when every
      // item belongs to the same, unambiguous store. Shiprocket captures
      // already have the actual checkout brand and are processed separately.
      const firstItem = cart.CartItems[0];
      const brandId = firstItem?.Product?.Brands?.[0]?.id;
      if (!brandId || !cart.CartItems.every((item) =>
        item.Product?.Brands?.length === 1 && item.Product.Brands[0].id === brandId)) { unknownStore++; continue; }
      const recentOrder = await Order.findOne({ where: { user_id: user.id, brand_id: brandId, createdAt: { [Op.gte]: cart.updatedAt } } });
      if (recentOrder) { ordered++; continue; }

      // Cart total (price/qty) — needed by the cart rules (minimum value).
      const cartTotal = cart.CartItems.reduce((sum, it) => {
        const price = Number(it.price ?? it.Product?.price ?? 0);
        return sum + price * Number(it.quantity || 1);
      }, 0);

      // STOP is per phone on the shared number (not per brand).
      if (await whatsappService.isPhoneOptedOut(user.phone)) { optedOut++; continue; }
      // Carts-page rules (wait, quiet hours, minimum value, coupon) + no
      // double message with the checkout-capture flow.
      const gate = await require('../services/cartRecoveryService.js').shouldSendServerCart({ phone: user.phone, brandId, value: cartTotal, leftAt: cart.updatedAt });
      if (gate.reason === 'check_failed') throw new Error(`Saved-cart check failed: ${gate.error || 'unknown error'}`);
      if (!gate.ok) { gateSkips[gate.reason] = (gateSkips[gate.reason] || 0) + 1; continue; }

      const productName = firstItem?.Product?.name || 'your items';
      const extra = cart.CartItems.length > 1 ? ` (+${cart.CartItems.length - 1} more)` : '';
      let productImage = null;
      try {
        const { ProductImage } = require('../model/associations.js');
        if (firstItem?.Product?.id && ProductImage) {
          const img = await ProductImage.findOne({ where: { product_id: firstItem.Product.id }, order: [['id', 'ASC']] });
          const url = require('../services/imagekitService.js').getOptimizedUrl(img?.image_url, 'medium');
          if (/^https:\/\//i.test(url || '')) productImage = url;
        }
      } catch (_) { /* image is optional — header falls back to the brand logo */ }

      // Recovery token so the "Complete Order" link rebuilds this server
      // cart on any device (the shopper isn't logged in inside WhatsApp's
      // in-app browser). Null on failure → link still opens the store.
      const recovery = require('../services/cartRecoveryService.js');
      const capture = await recovery.prepareServerCartRecovery({
        phone: user.phone, name: user.username, brandId, userId: user.id,
        cartItems: cart.CartItems, summary: productName + extra, value: cartTotal, leftAt: cart.updatedAt,
      });
      const r = await whatsappService.sendAbandonedCart(user.phone, {
        customerName: user.username,
        itemsSummary: productName + extra,
        total: cartTotal ? cartTotal.toFixed(0) : undefined,
        productImage,
        couponCode: gate.coupon,
        recoverToken: capture?.token,
      }, brandId);
      if (r && r.skipped) { switchedOff++; continue; } // switched off — leave the cart as is
      const messageId = acceptedMessageId(r);
      if (capture?.row) await recovery.markMessaged(capture.row, messageId);
      // Mark the cart abandoned so the hourly cron never re-messages it.
      // (Previously nothing marked it, so the same cart was messaged every
      // hour for up to ~23 hours.) It re-arms to 'active' when the shopper
      // adds to the cart again — see cartController.addToCart.
      await cart.update({ status: 'abandoned' });
      sent++;
    } catch (e) { failed++; addWhatsAppFailure(failures, e, whatsappService); }
  }
  return {
    status: statusFor(sent, failed),
    error: whatsAppFailureDetails(failures),
    summary: countLine(`${sent} sent`, [
      [noPhone, 'skipped (no number)'], [ordered, 'skipped (already ordered)'], [optedOut, 'skipped (opted out)'],
      [unknownStore, 'skipped (store could not be identified)'],
      ...gateParts(gateSkips), [switchedOff, 'skipped (message switched off)'], [failed, 'failed'],
    ]),
  };
}

// ── Abandoned Checkout Recovery (captured carts) ──────────────────────────
// Covers EVERY drop-off that reached checkout with a phone — guest OR
// logged-in, COD OR prepaid — via the abandoned_carts capture table. Sends one
// recovery WhatsApp per row once it's older than the Carts-page wait and still
// 'pending' (not converted). Opt-out is honoured per phone.
async function abandonedCheckout() {
  const { AbandonedCart } = require('../model/abandonedCartModel.js');
  const { Op } = require('sequelize');
  const whatsappService = require('../services/whatsappService.js');

  // Wait / quiet-hours / minimum-value rules come from the Carts page
  // (whatsapp_settings, see services/cartRecoveryService.js).
  const rec = require('../services/cartRecoveryService.js');
  const { from: dayAgo, to: cutoff } = rec.cronWindow(await rec.getCartRules());

  const rows = await AbandonedCart.findAll({
    where: { status: 'pending', waSent: false, updatedAt: { [Op.between]: [dayAgo, cutoff] } },
    order: [['updatedAt', 'ASC'], ['id', 'ASC']],
    limit: 200,
  });
  if (!rows.length) return 'No checkout drop-offs to message';

  let sent = 0; let noPhone = 0; let optedOut = 0; let switchedOff = 0; let failed = 0;
  const gateSkips = {};
  const failures = new Map();
  for (const row of rows) {
    try {
      const phone = row.phone; // decrypted via model getter
      const last10 = String(phone || '').replace(/\D/g, '').slice(-10);
      if (last10.length !== 10) { noPhone++; continue; }
      const brandId = row.brandId || 1;

      // Respect WhatsApp marketing opt-out (per phone — one shared number).
      if (await whatsappService.isPhoneOptedOut(last10)) { await row.update({ status: 'messaged', waSent: true }); optedOut++; continue; }
      const gate = await rec.checkBeforeSend(row);
      if (gate.reason === 'check_failed') throw new Error(`Checkout-cart check failed: ${gate.error || 'unknown error'}`);
      if (!gate.ok) { gateSkips[gate.reason] = (gateSkips[gate.reason] || 0) + 1; continue; }

      const r = await whatsappService.sendAbandonedCart(phone, {
        customerName: row.customerName,
        itemsSummary: row.cartSummary || 'your items',
        total: row.cartValue != null ? Number(row.cartValue).toFixed(0) : undefined,
        // No per-item image in the capture table — header falls back to logo.
        couponCode: gate.coupon,
        // Unguessable token → the "Complete Order" link rebuilds the cart on
        // any device (rows captured before tokens existed get one now).
        recoverToken: await rec.ensureToken(row),
      }, brandId);
      // Switched off on the Automations page → not sent, leave the row.
      if (r && r.skipped) { switchedOff++; continue; }
      await rec.markMessaged(row, acceptedMessageId(r));
      sent++;
    } catch (e) { failed++; addWhatsAppFailure(failures, e, whatsappService); }
  }
  return {
    status: statusFor(sent, failed),
    error: whatsAppFailureDetails(failures),
    summary: countLine(`${sent} sent`, [
      [noPhone, 'skipped (no number)'], [optedOut, 'skipped (opted out)'],
      ...gateParts(gateSkips), [switchedOff, 'skipped (message switched off)'], [failed, 'failed'],
    ]),
  };
}

async function cartRecovery() {
  // Process the checkout capture first. Its send marker also suppresses the
  // reminder from a saved cart for the same shopper and store.
  const runs = [];
  try {
    const capture = await abandonedCheckout();
    runs.push(typeof capture === 'string' ? { summary: capture, status: 'ok' } : capture);
  } catch (error) {
    runs.push({ status: 'failed', summary: 'Checkout drop-offs could not be checked', error: error.message });
  }
  const { ranSince, runLogged } = require('../services/jobRunService.js');
  const savedCartKey = 'abandoned-cart';
  // Reuse the old run history and lock so deploys preserve the hourly cadence.
  if (!await ranSince(savedCartKey, new Date(Date.now() - 60 * 60 * 1000))) {
    const saved = await runLogged(savedCartKey, abandonedCart, { reportFailure: false });
    if (!saved.busy) runs.push({ ...saved, summary: `Saved carts: ${saved.summary}` });
  }
  const problems = runs.filter(({ status }) => status === 'failed' || status === 'partial');
  return {
    status: runs.every(({ status }) => status === 'failed') ? 'failed' : problems.length ? 'partial' : 'ok',
    summary: runs.map(({ summary }) => summary).join(' · '),
    error: problems.map(({ error, summary }) => error || summary).join('\n') || null,
  };
}

// ── Review Request ────────────────────────────────────────────────────────
// Asks for a review 3 days after delivery — registered AND guest orders.
// "Delivered" time = the latest 'delivered' row in order_status_history
// (orders have no delivered_at column); orders.updated_at only stands in for
// orders that never got a history row. updated_at moves on any edit, so it is
// only a pre-filter (it is always >= the delivered time).
async function reviewRequest() {
  const { sequelize: reviewDb } = require('../config/db.js');
  const { Order } = require('../model/orderModel.js');
  const { OrderItem } = require('../model/orderItemModel.js');
  const { Product } = require('../model/productModel.js');
  const { User } = require('../model/userModel.js');
  const { GuestUser } = require('../model/associations.js');
  const { ShippingAddress } = require('../model/shippingAddressModel.js');
  const { Review } = require('../model/reviewModel.js');
  const { Op, QueryTypes } = require('sequelize');
  const whatsappService = require('../services/whatsappService.js');

  const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  const due = await reviewDb.query(
    `SELECT o.id,
            COALESCE((SELECT MAX(h.created_at) FROM order_status_history h
                       WHERE h.order_id = o.id AND h.status = 'delivered'), o.updated_at) AS delivered_at
       FROM orders o
      WHERE o.status = 'delivered'
        AND o.review_requested_at IS NULL
        AND (o.user_id IS NOT NULL OR o.guest_user_id IS NOT NULL)
        AND o.updated_at >= :from
     HAVING delivered_at BETWEEN :from AND :to
      ORDER BY delivered_at, o.id
      LIMIT 500`,
    // Never ask twice for the same order: review_requested_at is stamped below.
    { replacements: { from: sevenDaysAgo, to: threeDaysAgo }, type: QueryTypes.SELECT },
  );
  if (!due.length) return 'No delivered orders to ask';

  const deliveredOrders = await Order.findAll({
    where: { id: { [Op.in]: due.map((r) => r.id) } },
    include: [
      { model: User, attributes: ['id', 'username', 'phone', 'email'] },
      { model: GuestUser, as: 'GuestUser', attributes: ['id', 'firstName', 'phone', 'email'], required: false },
      { model: ShippingAddress, as: 'ShippingAddress', attributes: ['phone'] },
      { model: OrderItem, as: 'OrderItems', include: [{ model: Product, as: 'Product', attributes: ['id', 'name', 'slug'] }] },
    ],
  });

  let sent = 0; let noPhone = 0; let optedOut = 0; let reviewed = 0; let switchedOff = 0; let failed = 0;
  const failures = new Map();
  for (const order of deliveredOrders) {
    try {
      const phone = order.User?.phone || order.GuestUser?.phone || order.ShippingAddress?.phone;
      if (!phone) { noPhone++; continue; }

      // Check opted out (per phone)
      if (await whatsappService.isPhoneOptedOut(phone)) { optedOut++; continue; }

      // Already reviewed any product in this order? Storefront reviews are saved
      // without userId (name + email only), so match the account id OR either
      // email on the order (the reviews collation is case-insensitive).
      const productIds = order.OrderItems.map(i => i.product_id);
      const emails = [...new Set([order.User?.email, order.GuestUser?.email]
        .map((e) => String(e || '').trim()).filter((e) => e.includes('@')))];
      const who = [];
      if (order.user_id) who.push({ userId: order.user_id });
      if (emails.length) who.push({ guestEmail: { [Op.in]: emails } });
      const existingReview = who.length
        ? await Review.findOne({ where: { brandId: order.brand_id || 1, productId: { [Op.in]: productIds }, [Op.or]: who }, attributes: ['id'] })
        : null;
      if (existingReview) { reviewed++; continue; }

      const firstProduct = order.OrderItems[0]?.Product;
      if (!firstProduct) continue;

      const r = await whatsappService.sendReviewRequest(phone, {
        customerName: order.User?.username || order.GuestUser?.firstName,
        productName: firstProduct.name,
        productSlug: firstProduct.slug,
      }, order.brand_id || 1);
      if (r?.skipped) { switchedOff++; continue; }
      acceptedMessageId(r);
      await reviewDb.query('UPDATE orders SET review_requested_at = ? WHERE id = ?', { replacements: [new Date(), order.id] });
      sent++;
    } catch (e) { failed++; addWhatsAppFailure(failures, e, whatsappService); }
  }
  return {
    status: statusFor(sent, failed),
    error: whatsAppFailureDetails(failures),
    summary: countLine(`${sent} sent`, [
      [noPhone, 'skipped (no number)'], [optedOut, 'skipped (opted out)'], [reviewed, 'skipped (already reviewed)'],
      [switchedOff, 'skipped (message switched off)'], [failed, 'failed'],
    ]),
  };
}

// ── Win-back Campaign ─────────────────────────────────────────────────────
// One message per customer per brand: those whose LAST non-cancelled order
// with that brand was placed 30–31 days ago (the daily window slides, so each
// customer is picked up exactly once). The coupon is the one win-back code for
// all stores (WhatsApp → Abandoned carts → rules, default CART10) and is only
// offered when that code exists and is active as this store's coupon —
// otherwise the store is skipped, so customers never get a code that fails.
async function winback() {
  const { sequelize: db } = require('../config/db.js');
  const { User } = require('../model/userModel.js');
  const whatsappService = require('../services/whatsappService.js');

  // orders is underscored → created_at (MAX(createdAt) threw every run).
  // Window bounds computed in JS (stored times are UTC; NOW() is server TZ).
  const [rows] = await db.query(
    `SELECT user_id, brand_id, MAX(created_at) AS last_at
       FROM orders
      WHERE user_id IS NOT NULL
        AND status NOT IN ('cancelled', 'order cancelled')
      GROUP BY user_id, brand_id
     HAVING last_at >= :from AND last_at < :to`,
    { replacements: { from: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000), to: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } }
  );
  if (!rows.length) return 'No customers due for a win-back message';

  const code = await require('../services/cartRecoveryService.js').getWinbackCode();
  const couponByBrand = new Map();
  const blockedBrands = new Map(); // brandId -> coupon code that isn't active
  const couponFor = async (brandId) => {
    if (couponByBrand.has(brandId)) return couponByBrand.get(brandId);
    // Any live coupon with this code that works on this store (every-store
    // coupons included) — the same rule checkout applies.
    const { status } = await require('../services/couponAdminService.js').couponForStore(code, brandId);
    const usable = status === 'live' ? code : null;
    if (!usable) blockedBrands.set(brandId, code);
    couponByBrand.set(brandId, usable);
    return usable;
  };

  let sent = 0; let noCoupon = 0; let noPhone = 0; let optedOut = 0; let switchedOff = 0; let failed = 0;
  for (const row of rows) {
    const brandId = row.brand_id || 1;
    const couponCode = await couponFor(brandId);
    if (!couponCode) { noCoupon++; continue; }
    const user = await User.findByPk(row.user_id, { attributes: ['id', 'username', 'phone', 'deleted_at'] });
    if (!user?.phone || user.deleted_at) { noPhone++; continue; }
    if (await whatsappService.isPhoneOptedOut(user.phone)) { optedOut++; continue; }
    try {
      const r = await whatsappService.sendWinBack(user.phone, { customerName: user.username, couponCode }, brandId);
      if (r && r.skipped) switchedOff++; else sent++;
    } catch (e) { failed++; console.warn('Win-back WA failed:', e.message); }
  }

  // Name the brands skipped for a missing coupon — the one thing staff must fix.
  let blockedNote = '';
  if (blockedBrands.size) {
    const Brand = require('../model/brandModel.js');
    const names = [];
    for (const [id, code] of blockedBrands) {
      const b = await Brand.findByPk(id, { attributes: ['name', 'display_name'] }).catch(() => null);
      names.push(`${b?.display_name || b?.name || `brand ${id}`} — coupon ${code} not active on this store`);
    }
    blockedNote = `Skipped ${names.join('; ')}`;
  }
  const summary = [countLine(`${sent} sent of ${rows.length} due`, [
    [noPhone, 'skipped (no number)'], [optedOut, 'skipped (opted out)'], [switchedOff, 'skipped (message switched off)'], [failed, 'failed'],
  ]), blockedNote].filter(Boolean).join(' · ');
  const status = noCoupon === rows.length ? 'skipped' : statusFor(sent, failed);
  return { status, summary };
}

// ── Post-purchase Upsell ──────────────────────────────────────────────────
// Targets orders delivered exactly 1 day ago.
async function upsell() {
  const { sequelize: upsellDb } = require('../config/db.js');
  const { Order } = require('../model/orderModel.js');
  const { OrderItem } = require('../model/orderItemModel.js');
  const { Product } = require('../model/productModel.js');
  const { User } = require('../model/userModel.js');
  const { Op } = require('sequelize');
  const whatsappService = require('../services/whatsappService.js');

  const oneDayAgo  = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000);
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

  const deliveredOrders = await Order.findAll({
    where: {
      status: 'delivered', updatedAt: { [Op.between]: [twoDaysAgo, oneDayAgo] }, user_id: { [Op.ne]: null },
      [Op.and]: [upsellDb.literal('`Order`.`upsell_sent_at` IS NULL')],
    },
    include: [
      { model: User, attributes: ['id', 'username', 'phone'] },
      { model: OrderItem, as: 'OrderItems', include: [{ model: Product, as: 'Product', attributes: ['id', 'name', 'slug'] }] },
    ],
  });
  if (!deliveredOrders.length) return 'No delivered orders to follow up';

  let sent = 0; let noPhone = 0; let optedOut = 0; let nothingToSuggest = 0; let switchedOff = 0; let failed = 0;
  for (const order of deliveredOrders) {
    const phone = order.User?.phone;
    if (!phone) { noPhone++; continue; }

    if (await whatsappService.isPhoneOptedOut(phone)) { optedOut++; continue; }

    const purchasedProduct = order.OrderItems[0]?.Product;
    if (!purchasedProduct) continue;

    // Suggest the newest active product of the SAME brand that isn't in
    // this order (the link is built on that brand's domain).
    const boughtIds = order.OrderItems.map((i) => i.Product?.id).filter(Boolean);
    const suggestedProduct = await Product.findOne({
      where: { id: { [Op.notIn]: boughtIds }, status: 'active', brand_id: order.brand_id || 1 },
      order: [['createdAt', 'DESC']],
    });
    if (!suggestedProduct) { nothingToSuggest++; continue; }

    try {
      const r = await whatsappService.sendPostPurchaseUpsell(phone, {
        customerName: order.User?.username,
        purchasedProduct: purchasedProduct.name,
        suggestedProduct: suggestedProduct.name,
        suggestedSlug: suggestedProduct.slug,
      }, order.brand_id || 1);
      if (r?.skipped) { switchedOff++; continue; }
      await upsellDb.query('UPDATE orders SET upsell_sent_at = ? WHERE id = ?', { replacements: [new Date(), order.id] });
      sent++;
    } catch (e) { failed++; console.warn('Upsell WA failed:', e.message); }
  }
  return {
    status: statusFor(sent, failed),
    summary: countLine(`${sent} sent`, [
      [noPhone, 'skipped (no number)'], [optedOut, 'skipped (opted out)'], [nothingToSuggest, 'skipped (nothing to suggest)'],
      [switchedOff, 'skipped (message switched off)'], [failed, 'failed'],
    ]),
  };
}

// Starts scheduled broadcasts when due and resumes ones paused at 20:00 IST
// (they only send 10:00–20:00 IST). The runner claims each broadcast
// atomically, so the API's "send now" kick and this tick never double-send.
async function waBroadcasts() {
  const r = await require('../services/whatsappService.js').runDueBroadcasts();
  if (!r.ran) return 'No broadcasts due';
  return {
    status: statusFor(r.sent, r.failed + r.campaignErrors),
    summary: countLine(`${plural(r.ran, 'broadcast', 'broadcasts')} processed`, [
      [r.sent, 'sent'], [r.failed, r.failed === 1 ? 'failed send' : 'failed sends'],
      [r.campaignErrors, r.campaignErrors === 1 ? 'campaign error' : 'campaign errors'],
    ]),
    error: r.errors.join('\n') || null,
  };
}

// WhatsApp customers who wishlisted a product or still have it in their cart
// when it comes back in stock or drops in price. Changes made at night are
// picked up by the first run of the morning, so nobody is messaged while
// asleep. See services/productAlertService.js.
async function productAlerts() {
  const { runProductAlerts, inSendingHours } = require('../services/productAlertService.js');
  if (!inSendingHours()) return { status: 'skipped', summary: 'Product alerts send between 9 am and 9 pm IST' };
  const r = await runProductAlerts();
  if (!r.events) return 'No stock or price changes';
  return `${plural(r.sent, 'alert', 'alerts')} sent · ${plural(r.events, 'change', 'changes')} found`;
}

// Cancels prepaid orders where payment_status is still 'pending' or 'failed'
// after 30 minutes (customer abandoned or payment failed).
async function staleCleanup() {
  const { Order, OrderItem, ProductVariation } = require('../model/associations.js');
  const { OrderStatusHistory } = require('../model/orderStatusHistoryModel.js');
  const { Op } = require('sequelize');
  const { sequelize } = require('../config/db.js');

  const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000);

  // Find prepaid orders older than 30 min that are still pending/failed
  const staleOrders = await Order.findAll({
    where: {
      payment_type: { [Op.notIn]: ['cod'] },
      payment_status: { [Op.in]: ['pending', 'failed'] },
      status: { [Op.notIn]: ['cancelled', 'order cancelled'] },
      createdAt: { [Op.lt]: thirtyMinAgo },
    },
    include: [
      { model: OrderItem, as: 'OrderItems', attributes: ['id', 'product_id', 'variation_id', 'quantity'] },
    ],
  });

  if (staleOrders.length === 0) return 'No unpaid orders to cancel';

  let cancelled = 0;
  const errors = [];
  for (const order of staleOrders) {
    const transaction = await sequelize.transaction();
    try {
      // Recheck under the same order lock used by the capture handler.
      const current = await Order.findByPk(order.id, { transaction, lock: true });
      if (!current || !['pending', 'failed'].includes(current.payment_status) ||
          ['cancelled', 'order cancelled'].includes(current.status)) {
        await transaction.rollback();
        continue;
      }
      await current.update({
        status: 'cancelled',
        payment_status: current.payment_status === 'failed' ? 'failed' : 'cancelled',
      }, { transaction });

      // Restore stock for each item
      for (const item of order.OrderItems) {
        const deducted = Number(item.stock_deducted_quantity ?? item.quantity);
        if (item.variation_id && deducted > 0) {
          await ProductVariation.increment('stock', {
            by: deducted,
            where: { id: item.variation_id },
            transaction,
          });
        }
      }

      // Give the coupon use back — only if a usage row existed, never below zero.
      await require('../services/couponRulesService.js').releaseCouponUse(order, transaction);

      // Log status change
      await OrderStatusHistory.create({
        order_id: order.id,
        status: 'cancelled',
        updated_by: null,
        notes: 'Auto-cancelled: prepaid payment not completed within 30 minutes',
      }, { transaction });

      await transaction.commit();
      cancelled++;
      console.log(`  ✓ Cancelled stale order #${order.order_number} (id=${order.id})`);
    } catch (err) {
      await transaction.rollback();
      errors.push(`#${order.order_number}: ${err.message}`);
      console.error(`  ✗ Failed to cancel order ${order.id}:`, err.message);
    }
  }
  return {
    status: statusFor(cancelled, errors.length),
    summary: countLine(`${plural(cancelled, 'unpaid order', 'unpaid orders')} cancelled`, [[errors.length, "couldn't be cancelled"]]),
    error: errors.length ? errors.slice(0, 10).join('\n') : null,
  };
}

// ── Registry ───────────────────────────────────────────────────────────────
// messagesCustomers: "Run now" warns that it sends WhatsApp messages.
// oncePerDay: scheduled and manual runs share the same India-date limit.
const JOBS = [
  { key: 'shipping-status-refresh', name: 'Courier status refresh', schedule: '6 am & 6 pm',
    cron: '0 6,18 * * *', tz: IST, mode: 'queue', queue: 'retry', lockMinutes: 60, run: shippingStatusRefresh },
  { key: 'pickup-batch', name: 'Courier booking batch', schedule: '11 am, retry 3 pm',
    requirements: 'Pickup hold due and no waybill assigned',
    cron: '0 11,15 * * *', tz: IST, mode: 'inline', run: releaseHeldPickups },
  { key: 'abandoned-checkout', name: 'Abandoned cart and checkout messages', schedule: 'Checkout every 5 min · saved carts hourly', messagesCustomers: true,
    requirements: 'Abandoned cart automation enabled and Cart Rules met', automations: ['abandoned_cart'],
    cron: '*/5 * * * *', tz: IST, mode: 'queue', queue: 'once', run: cartRecovery },
  { key: 'payment-reconciliation', name: 'Payment reconciliation', schedule: 'Daily 3 am',
    cron: '0 3 * * *', tz: IST, mode: 'inline', run: paymentReconciliation },
  { key: 'shiprocket-refunds', name: 'Payment gateway refund confirmation', schedule: 'Every 5 min',
    cron: '*/5 * * * *', tz: IST, mode: 'inline', run: () => require('../services/refundService.js').reconcilePendingRefunds() },
  { key: 'prepaid-recovery', name: 'Missing prepaid order recovery', schedule: 'Every minute', messagesCustomers: true,
    requirements: 'A verified capture and matching checkout details',
    cron: '* * * * *', tz: IST, mode: 'inline', lockMinutes: 10, run: () => require('../services/prepaidOrderRecovery.js').run() },
  { key: 'prepaid-confirmation', name: 'Prepaid WhatsApp confirmation', schedule: 'Every minute', messagesCustomers: true,
    cron: '* * * * *', tz: IST, mode: 'inline', run: () => require('../services/prepaidConfirmationService.js').run() },
  { key: 'stale-cleanup', name: 'Unpaid online order cleanup', schedule: 'Every 30 min (:10 and :40)',
    requirements: 'Online payment pending or failed for an order older than 30 minutes',
    cron: '10,40 * * * *', tz: null, mode: 'queue', queue: 'once', run: staleCleanup },
  { key: 'product-alerts', name: 'Back in stock / price drop', schedule: 'Every 30 min, 9 am–9 pm', messagesCustomers: true,
    requirements: 'Back in stock or price drop automation enabled', automations: ['back_in_stock', 'price_drop'],
    cron: '20,50 9-20 * * *', tz: IST, mode: 'queue', queue: 'once', run: productAlerts },
  { key: 'wa-broadcasts', name: 'WhatsApp broadcasts', schedule: 'Every 5 min, 10 am–8 pm', messagesCustomers: true,
    requirements: 'Scheduled or paused broadcast due, or an interrupted broadcast to resume',
    cron: '*/5 10-19 * * *', tz: IST, mode: 'queue', queue: 'once', run: waBroadcasts },
  { key: 'winback', name: 'Win-back offers', schedule: 'Daily 11 am', messagesCustomers: true, oncePerDay: true,
    requirements: 'Win-back automation enabled and a live coupon for the store', automations: ['win_back'],
    cron: '0 11 * * *', tz: IST, mode: 'queue', queue: 'once', run: winback },
  { key: 'review-request', name: 'Review requests', schedule: 'Daily 10 am', messagesCustomers: true,
    requirements: 'Review request automation enabled and order delivered 3 days ago', automations: ['review_request'],
    cron: '0 10 * * *', tz: IST, mode: 'queue', queue: 'once', run: reviewRequest },
  { key: 'upsell', name: 'After-delivery suggestions', schedule: 'Daily 3 pm', messagesCustomers: true,
    requirements: 'Upsell automation enabled and order delivered 1 day ago', automations: ['upsell'],
    cron: '0 15 * * *', tz: IST, mode: 'queue', queue: 'once', run: upsell },
  { key: 'loyalty-expiry', name: 'Loyalty points expiry', schedule: 'Daily 2 am',
    requirements: 'Unused points past their expiry date',
    cron: '0 2 * * *', tz: IST, mode: 'queue', queue: 'retry', run: loyaltyExpiry },
  { key: 'badge-refresh', name: 'Product badges refresh', schedule: 'Daily 2:30 am',
    cron: '30 2 * * *', tz: IST, mode: 'inline', run: badgeRefresh },
  { key: 'reservation-cleanup', name: 'Stuck stock-hold cleanup', schedule: 'Every 5 min',
    cron: '*/5 * * * *', tz: null, mode: 'inline', run: reservationCleanup },
  { key: 'data-retention', name: 'Old data cleanup (privacy)', schedule: 'Daily 4 am',
    cron: '0 4 * * *', tz: IST, mode: 'inline', run: dataRetention },
  { key: 'meta-ads-sync', name: 'Meta ad spend sync', schedule: 'Every 3 hours (:25)',
    requirements: 'Connected Meta token and at least one linked ad account',
    cron: '25 */3 * * *', tz: IST, mode: 'inline', lockMinutes: 30, run: metaAdsSync },
  { key: 'server-watch', name: 'Server Watch alerts', schedule: 'Every 10 min',
    cron: '*/10 * * * *', tz: IST, mode: 'inline', lockMinutes: 8, run: () => require('../services/serverWatchService.js').watch() },
  { key: 'server-watch-daily', name: 'Server daily summary', schedule: 'Daily 9 am', oncePerDay: true,
    requirements: 'Daily summary enabled in Server Logs',
    cron: '0 9 * * *', tz: IST, mode: 'inline', lockMinutes: 20, run: () => require('../services/serverWatchService.js').dailySummary() },
];

const getJob = (key) => JOBS.find((j) => j.key === key) || null;
const queueName = (job) => `cron:${job.key}`;

async function runJob(job) {
  const { ranSince, istDayStart } = require('../services/jobRunService.js');
  if (job.oncePerDay && await ranSince(job.key, istDayStart())) {
    return { status: 'skipped', summary: 'Already ran today' };
  }
  if (job.automations) {
    const { isAutomationEnabled } = require('../services/whatsappService.js');
    const enabled = await Promise.all(job.automations.map(isAutomationEnabled));
    if (!enabled.some(Boolean)) return { status: 'skipped', summary: 'WhatsApp automation is turned off' };
  }
  return job.run();
}

/** Run a job now, logged, with its lock (used by the cron tick and "Run now"). */
function runJobLogged(job, opts = {}) {
  const { runLogged } = require('../services/jobRunService.js');
  return runLogged(job.key, () => runJob(job), { lockMinutes: job.lockMinutes || 30, ...opts });
}

/**
 * Initialize all cron jobs.
 */
function initializeCronJobs() {
  console.log('🕐 Initializing cron jobs (Bull-backed)...');

  const { enqueue, registerProcessor } = require('../services/integrationQueue.js');
  // Drain messages queued under the retired key through the same recovery lock.
  registerProcessor('cron:abandoned-cart', 1, () => runJobLogged(getJob('abandoned-checkout')));

  for (const job of JOBS) {
    const opts = job.tz ? { timezone: job.tz } : undefined;

    if (job.mode === 'inline') {
      cron.schedule(job.cron, () => { runJobLogged(job).catch(() => {}); }, opts);
      continue;
    }

    // Queue job: the worker runs it, logged. 'retry' jobs re-throw so Bull
    // keeps retrying a failed run (each attempt is logged).
    const retry = job.queue === 'retry';
    registerProcessor(queueName(job), 1, async () => { await runJobLogged(job, { rethrow: retry }); });
    cron.schedule(job.cron, () => {
      const enqueueOpts = retry ? {} : {
        attempts: 1,
        // jobId per minute-slot: with several app instances each firing the same
        // cron tick, Bull keeps ONE job for that slot (no duplicate customer sends).
        jobId: `${queueName(job)}:${Math.floor(Date.now() / 60000)}`,
        removeOnComplete: true,
      };
      enqueue(queueName(job), {}, enqueueOpts)
        .then(() => console.log(`✅ [CRON] enqueued ${queueName(job)}`))
        .catch((e) => console.error(`❌ [CRON] enqueue ${queueName(job)} failed:`, e.message));
    }, opts);
  }

  console.log(`✅ Cron jobs initialized: ${JOBS.length} jobs (see the dashboard's System health page)`);
}

module.exports = { initializeCronJobs, JOBS, getJob, runJob, runJobLogged };
