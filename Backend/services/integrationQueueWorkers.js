/**
 * Integration queue worker registration.
 *
 * Called once on server boot. Wires each job name to its handler so
 * failed shipping/payment integrations are retried automatically
 * instead of being lost in a fire-and-forget setImmediate().
 *
 * Job names:
 *   shipping:sync-order        — retry an order's shipping provider sync
 *   payment:reconcile-order    — reconcile a single Razorpay payment
 */

const { registerProcessor } = require('./integrationQueue.js');
const { logger } = require('../config/logging.js');
const { Op } = require('sequelize');
const { REVIEW_MESSAGE } = require('./forwardBookingAttemptService.js');
const { ITHINK_RECOVERY_ORDER_STATES, canRecoverIThinkBooking, isActiveIThinkRecovery, isUnconfirmedIThinkBooking, makeRecoveryStatus, reviewedCourierKey } = require('./iThinkCourierRouting.js');

function registerWorkers() {
  // ── shipping:sync-order ────────────────────────────────────────────
  const bookQueuedOrder = async (job) => {
    const { orderId, logistics = null, serviceType = null, auto = false, recovery = null, surfaceOnly = false } = job.data;
    if (!orderId) throw new Error('orderId required');
    const exactSelection = Boolean(logistics);

    // Manual booking mode (default): skip only AUTO-origin jobs (the cron bulk
    // sweep enqueues with auto:true) so they don't book or retry. MANUAL jobs —
    // the courier-picker's sync-with-courier — are NOT auto, so they still run.
    // Set SHIPPING_AUTO_SYNC=on to restore automatic booking.
    if (auto && !require('./shippingAutoSync.js').isAutoSyncEnabled()) {
      logger.info(`[queue] shipping:sync-order skipped — manual mode (auto job, order ${orderId})`);
      return { skipped: true, manual: true };
    }

    const { Order } = require('../model/orderModel.js');
    const { OrderItem } = require('../model/orderItemModel.js');
    const { Product } = require('../model/productModel.js');
    const { ProductVariation } = require('../model/productVariationModel.js');
    const { User } = require('../model/userModel.js');
    const { GuestUser } = require('../model/guestUserModel.js');
    const { ShippingAddress } = require('../model/shippingAddressModel.js');

    const fullOrder = await Order.findByPk(orderId, {
      include: [
        { model: OrderItem, as: 'OrderItems', include: [{ model: Product, as: 'Product' }, { model: ProductVariation, as: 'ProductVariation' }] },
        { model: User, as: 'User', attributes: ['id', 'username', 'email'], required: false },
        { model: GuestUser, as: 'GuestUser', attributes: ['id', 'email', 'firstName', 'lastName', 'phone'], required: false },
        { model: ShippingAddress, as: 'ShippingAddress' },
      ],
    });
    if (!fullOrder) throw new Error(`order ${orderId} not found`);
    if (fullOrder.shipping_waybill || fullOrder.shipping_sync_status === 'synced' || ['cancelled', 'order cancelled'].includes(fullOrder.status)) {
      logger.info(`[queue] shipping:sync-order skipped — ${fullOrder.order_number} already booked or cancelled`);
      return { skipped: true };
    }
    const orderShippingController = require('../controller/orderShippingController.js');

    // On the FINAL attempt (or a permanent failure) we flip the order to
    // 'failed' with the reason, so it stops showing "Pending Sync" forever —
    // the admin then sees the error and the manual courier picker takes over.
    const attempts = job.opts?.attempts || 1;
    const isLastAttempt = (job.attemptsMade || 0) >= (attempts - 1);
    let recoveryError = recovery?.reviewedError;
    const unchangedBooking = {
      id: orderId, shipping_waybill: null, status: fullOrder.status,
      shipping_sync_error: fullOrder.shipping_sync_error ?? null,
      shipping_sync_status: fullOrder.shipping_sync_status,
    };
    const recordBookingIssue = (reason, park = false, status = 'failed') => {
      const values = {
        shipping_sync_status: status,
        shipping_sync_error: String(reason || 'sync failed').slice(0, 1000),
        ...(park ? { shipping_sync_attempts: 999, pickup_hold_until: null } : {}),
      };
      if (recovery) return Order.update({
        ...values, shipping_sync_error: makeRecoveryStatus('failed', recovery.reviewedError, reason),
        shipping_sync_attempts: 999, pickup_hold_until: null,
      }, {
        where: { id: orderId, shipping_waybill: null, shipping_sync_error: recoveryError },
      });
      return Order.update(values, { where: unchangedBooking }).catch(() => {});
    };

    if (recovery && (auto || fullOrder.tracking_number || !['pending', 'failed'].includes(fullOrder.shipping_sync_status) ||
        !ITHINK_RECOVERY_ORDER_STATES.includes(fullOrder.status) ||
        !canRecoverIThinkBooking(fullOrder.shipping_sync_error) || recovery.reviewedError !== fullOrder.shipping_sync_error ||
        (/^iThink booking retry queued at /.test(recovery.reviewedError) && !isActiveIThinkRecovery(recovery.reviewedError)))) {
      return { skipped: true };
    }
    if (!recovery && isUnconfirmedIThinkBooking(fullOrder.shipping_sync_error)) {
      const error = fullOrder.shipping_sync_error;
      if (!isActiveIThinkRecovery(error)) {
        const checked = await orderShippingController.checkExistingIThinkBooking(fullOrder);
        if (checked.success) return checked;
        await Order.update({
          shipping_sync_status: fullOrder.shipping_sync_status === 'pending' ? 'pending' : 'failed',
          shipping_sync_attempts: 999, pickup_hold_until: null,
        }, { where: { id: orderId, shipping_waybill: null, shipping_sync_error: error } });
      }
      return { success: false, requiresReview: true, error };
    }

    try {
      // Pickup-schedule HOLD: the auto path below calls autoSelectCourierWithFallback
      // directly (bypassing enhancedSyncSingleOrder's own hold gate), so re-check
      // here. If booking now would make iThink collect on a blocked day, keep the
      // order 'pending' + stamp pickup_hold_until and return WITHOUT throwing, so
      // the job doesn't retry in a tight loop — the daily pickup-hold cron books
      // it a day later. Fail-soft: a schedule error never blocks the booking.
      try {
        const pickupSvc = require('./pickupScheduleService.js');
        const holdUntil = await pickupSvc.shouldHoldForPickup();
        if (holdUntil) {
          if (recovery || exactSelection) {
            const error = `Pickup is blocked on ${holdUntil}. Check courier availability again when pickup is available.`;
            await recordBookingIssue(error, true);
            return { success: false, held: true, holdUntil, error };
          }
          let nextAllowed = null;
          try { nextAllowed = await pickupSvc.getNextPickupDate(); } catch (_) {}
          await Order.update({
            shipping_sync_status: 'pending',
            pickup_hold_until: holdUntil,
            ...(nextAllowed ? { scheduled_pickup_date: nextAllowed } : {}),
          }, { where: unchangedBooking }).catch(() => {});
          logger.info(`[queue] shipping:sync-order held — ${fullOrder.order_number}: pickup ${holdUntil} is a no-pickup day; will book after then.`);
          return { success: false, held: true, holdUntil };
        }
      } catch (e) {
        logger.warn(`[queue] pickup hold check failed for ${fullOrder.order_number}: ${e.message}`);
      }

      const { service, name } = await orderShippingController.resolveProviderForOrder(fullOrder);
      let result;
      if ((recovery || surfaceOnly) && name !== 'ithink') {
        const error = 'This order is no longer assigned to iThink. Review the shipping provider.';
        await recordBookingIssue(error, true);
        return { success: false, error };
      }
      if (name === 'ithink') {
        const selected = logistics ? { logistics, s_type: serviceType } : null;
        const args = [fullOrder, service, null, selected];
        if (recovery) {
          // Claim this confirmation once. Leave a review warning in the
          // database in case the worker stops before it can save an AWB.
          const bookingError = makeRecoveryStatus('running', recovery.reviewedError, 'Checking and booking an eligible courier service.');
          const [claimed] = await Order.update({ shipping_sync_error: bookingError }, {
            where: {
              id: orderId, shipping_waybill: null, [Op.or]: [{ tracking_number: null }, { tracking_number: '' }], shipping_sync_status: fullOrder.shipping_sync_status,
              shipping_sync_error: recovery.reviewedError,
              status: { [Op.in]: ITHINK_RECOVERY_ORDER_STATES },
            },
          });
          if (!claimed) return { skipped: true };
          recoveryError = bookingError;
          fullOrder.shipping_sync_error = bookingError;
          args.push({ bookingError, skipCourier: reviewedCourierKey(recovery.reviewedError) });
          logger.info(`[queue] iThink booking retry for ${fullOrder.order_number} confirmed by user ${recovery.reviewedBy ?? 'unknown'}`);
        }
        if (surfaceOnly || exactSelection) {
          if (!recovery) args.push(null);
          args.push({ surfaceOnly, exactSelection });
        }
        const booking = await orderShippingController.autoSelectCourierWithFallback(...args);
        result = booking.success ? booking.result : booking;
      } else {
        result = await orderShippingController.enhancedSyncSingleOrder(fullOrder, null, service, name, logistics, serviceType);
      }

      if (result.held || result.action === 'skipped') {
        if ((recovery || (exactSelection && result.held)) && result.error) await recordBookingIssue(result.error, true);
        return result;
      }
      if (result.requiresReview) {
        const pending = surfaceOnly || exactSelection;
        const reason = pending && !isUnconfirmedIThinkBooking(result.error)
          ? REVIEW_MESSAGE
          : result.error;
        await recordBookingIssue(reason, true, pending ? 'pending' : 'failed');
        logger.warn(`[queue] shipping:sync-order AWB unconfirmed for ${fullOrder.order_number}: ${result.error}`);
        try { require('./errorReporter.js').notify('📦 Booking needs review', [`Order ${fullOrder.order_number}`, result.error], { dedupeKey: `book-fail:${fullOrder.id}` }); } catch (_) {}
        return result;
      }

      if (!result.success) {
        const err = result.error || 'Booking did not return an AWB.';
        if (recovery || exactSelection) {
          await recordBookingIssue(err, true);
          return { ...result, error: err };
        }
        // Permanent failures (bad address / non-serviceable pincode / no courier)
        // will never succeed on retry. Park the order and return WITHOUT throwing.
        if (result.permanent ?? orderShippingController.isPermanentShippingFailure(err)) {
          await recordBookingIssue(err, true);
          logger.warn(`[queue] shipping:sync-order gave up (permanent) — ${fullOrder.order_number}: ${err}`);
          try { require('./errorReporter.js').notify('📦 Courier booking failed', [`Order ${fullOrder.order_number}`, err, 'Review iThink courier availability or the order address.'], { dedupeKey: `book-fail:${fullOrder.id}` }); } catch (_) {}
          return { success: false, permanent: true, error: err };
        }
        // Transient — retry with backoff, but surface it as failed on the last try.
        if (isLastAttempt) {
          await recordBookingIssue(err);
          logger.warn(`[queue] shipping:sync-order FAILED after ${attempts} attempts — ${fullOrder.order_number}: ${err}`);
          try { require('./errorReporter.js').notify('📦 Courier booking failed', [`Order ${fullOrder.order_number}`, err, `Gave up after ${attempts} attempts.`], { dedupeKey: `book-fail:${fullOrder.id}` }); } catch (_) {}
        }
        throw new Error(err);
      }

      logger.info(`[queue] shipping:sync-order ok — ${fullOrder.order_number} AWB ${result.waybill || 'N/A'}`);
      return result;
    } catch (err) {
      // A thrown exception from the provider call (not a success:false result).
      // Surface it on the final attempt so the order never stays stuck.
      if (recovery) {
        await recordBookingIssue(err.message || err, true);
      } else if (isLastAttempt && fullOrder.shipping_sync_status !== 'failed') {
        await recordBookingIssue(err.message || err);
        logger.warn(`[queue] shipping:sync-order FAILED after ${attempts} attempts — ${fullOrder.order_number}: ${err.message || err}`);
        try { require('./errorReporter.js').notify('📦 Courier booking failed', [`Order ${fullOrder.order_number}`, err.message || String(err), `Gave up after ${attempts} attempts.`], { dedupeKey: `book-fail:${fullOrder.id}` }); } catch (_) {}
      }
      throw err;
    }
  };

  registerProcessor('shipping:sync-order', 2, async (job) => {
    const { orderId } = job.data;
    if (!orderId) throw new Error('orderId required');
    const { acquireLock, releaseLock } = require('./jobRunService.js');
    const lock = await acquireLock(`shipping-booking:${orderId}`);
    if (!lock) {
      if (job.data.recovery) throw new Error('A shipping job is already running for this order.');
      return { skipped: true };
    }
    try {
      return await bookQueuedOrder(job);
    } finally {
      await releaseLock(lock);
    }
  });

  // ── payment:reconcile-order ────────────────────────────────────────
  registerProcessor('payment:reconcile-order', 4, async (job) => {
    const { orderId } = job.data;
    if (!orderId) throw new Error('orderId required');

    const { reconcileOrderPayment } = require('./paymentReconciliationService.js');
    const result = await reconcileOrderPayment(orderId);
    if (!result.success) throw new Error(result.error || 'reconciliation failed');
    return result;
  });

  // (cron:shipping-sync removed — bulk auto-booking is gone; orders are booked
  // per-order from the dashboard via the shipping:sync-order job above.)

  // The scheduled jobs' processors (cron:*) are registered by
  // config/cronJobs.js, which wraps every run in the job-run log.

  logger.info('[integrationQueue] all workers registered');
}

module.exports = { registerWorkers };
