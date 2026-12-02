const { createHash } = require('node:crypto');
const { createBrandPriceResolver } = require('../utils/brandPrice.js');
  /**
   * ┌────────────────────────────────────────────────────────────────┐
   * │ DOMAIN MAP — this file is being split incrementally.           │
   * │                                                                │
   * │ Functions here are grouped by domain in controller/orders/:    │
   * │   create.*    : createOrder, createGuestOrder,                 │
   * │                 checkAddressQuality                            │
   * │   tracking.*  : trackOrderByAWB, trackOrderByOrderNumber,      │
   * │                 getOrder, getUserOrders                        │
   * │   lifecycle.* : confirmOrder, cancelOrder,                     │
   * │                 adminCancelOrder, initiateReturn,              │
   * │                 updateAwbNumber                                │
   * │   admin.*     : getAllOrders                                   │
   * │                                                                │
   * │ Route files can import from controller/orders/<domain> today;  │
   * │ they'll get the right function. When you touch one, MOVE it    │
   * │ out of this file and point the shim at the new home.           │
   * └────────────────────────────────────────────────────────────────┘
   */

  const { Order } = require("../model/orderModel.js");
  const { verifyManualPrepaidPayment } = require("../services/manualPrepaidPayment.js");
  const { toSmallestUnit } = require("../utils/amountConverter.js");
  const { OrderItem } = require("../model/orderItemModel.js");
  const { OrderStatusHistory } = require("../model/orderStatusHistoryModel.js");
  const { Product } = require("../model/productModel.js");
  const { ProductVariation } = require("../model/productVariationModel.js");
  const { ProductBrand } = require("../model/productBrandModel.js");
  const { ShippingAddress } = require("../model/shippingAddressModel.js");
  const { ShippingFee } = require("../model/shippingFeeModel.js");
  const { Payment } = require("../model/paymentModel.js");
  const { User } = require("../model/userModel.js");
  const { GuestUser } = require("../model/guestUserModel.js");
  const { verifyOrderCoupon } = require("../services/couponRulesService.js");
  const { ProductImage } = require("../model/productImageModel.js");
  const Brand = require("../model/brandModel.js");
  const ShippingLabelDownload = require("../model/shippingLabelDownloadModel.js");
  const UTMTracking = require("../model/utmModel.js");
  const { Op, Transaction } = require("sequelize");
  const XLSX = require("xlsx");
  const { OrderShipment } = require("../model/orderShipmentModel.js");
  const { sequelize } = require("../config/db.js");
  const axios = require('axios');
  const { logger } = require("../config/logging.js");
  const shippingProviderFactory = require("../services/shippingProviderFactory.js");
  const { generateOrderNumber, generateUniqueOrderNumber } = require("../services/orderCreationService.js");
  const { setImmediate } = require("timers");
  const { sendFacebookEvent } = require("../integration/facebookPixel.js");
  const { sendGAEvent } = require("../integration/googleAnalytics.js");
  const settingsHelper = require("../services/settingsHelper");
  const { calculateAddressQuality, getAddressHash } = require("../services/addressQualityService.js");
  const { AddressQualityScore } = require("../model/addressQualityScoreModel.js");

  // ── Dual-write helper: sync shipment data to order_shipments table ──────
  async function upsertShipment(orderId, data, transaction = null) {
    try {
      const opts = transaction ? { transaction } : {};
      const existing = await OrderShipment.findOne({ where: { order_id: orderId }, ...opts });
      const payload = {
        order_id: orderId,
        provider: data.provider || 'fship',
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
  // Import batch fetch utilities for performance optimization
  const { batchFetchProducts, batchFetchVariations, batchFetchVariationsByProductIds } = require("../utils/batchFetch.js");
  // Import batch insert utility for efficient bulk operations
  const { batchInsert } = require("../utils/batchInsert.js");
  const loyaltyService = require("../services/loyaltyService.js");

  // ─── Validation helpers ───────────────────────────────────────────────────
  const PHONE_REGEX = /^[6-9]\d{9}$/;
  const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const DISPATCHED_STATUSES = [
    'booked', 'pickup initiated', 'manifested', 'in transit',
    'shipped', 'out for delivery', 'delivered', 'return_initiated', 'returned_rto'
  ];

  /**
   * Get count of RTO orders for a phone number in the last 6 months.
   */
  // RTO statuses a real return actually lands on. The courier webhook maps
  // returns to 'rto' / 'rto delivered' (see iThinkService.mapStatusToCrossCoin);
  // 'returned_rto' is only set by one legacy path. Counting ONLY 'returned_rto'
  // (the old bug) meant real RTOs never raised the risk score.
  const RTO_STATUSES = ['rto', 'rto delivered', 'returned_rto'];

  async function getRtoCount(phone, userId) {
    if (!userId) return 0;
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
    return Order.count({
      where: {
        user_id: userId,
        status: { [Op.in]: RTO_STATUSES },
        createdAt: { [Op.gte]: sixMonthsAgo },
      },
    });
  }

  // Calculate shipping fee based on payment type
  // Delegates to the shared shipping service so the checkout and the public
  // shipping-fees API agree: prepaid ships free; COD carries its fee unless the
  // cart subtotal reaches the brand's free-shipping threshold (then COD is free).
  const calculateShippingFee = async (paymentType, subtotal = 0, brandId = 1) => {
    return require('../services/shippingService.js').computeShippingFee({
      orderType: paymentType,
      subtotal,
      brandId,
    });
  };

  // Helper function to calculate shipment dimensions - FIXED VALUES
  const calculateShipmentDimensions = (orderItems) => {
    // FIXED DIMENSIONS FOR ALL ORDERS
    // As per business requirement: 14cm x 3cm x 10cm, 70g per item

    let totalQuantity = 0;

    // Calculate total quantity of all items
    orderItems.forEach(item => {
      totalQuantity += item.quantity;
    });

    // Fixed dimensions per item (in cm)
    const FIXED_LENGTH = 14;
    const FIXED_WIDTH = 3;
    const FIXED_HEIGHT = 10;
    const FIXED_WEIGHT_PER_ITEM = 0.07; // 70g = 0.07kg

    // For multiple items, we stack them (increase height)
    const finalWeight = FIXED_WEIGHT_PER_ITEM * totalQuantity;
    const finalLength = FIXED_LENGTH;
    const finalWidth = FIXED_WIDTH;
    const finalHeight = FIXED_HEIGHT * totalQuantity; // Stack items vertically

    logger.debug(`📦 Calculated FIXED dimensions for ${totalQuantity} items:`);
    logger.debug(`   Weight: ${finalWeight}kg (${finalWeight * 1000}g)`);
    logger.debug(`   Dimensions: ${finalLength}cm × ${finalWidth}cm × ${finalHeight}cm`);

    return {
      weight: finalWeight,
      length: finalLength,
      width: finalWidth,
      height: finalHeight
    };
  };

  // checkAddressQuality has been MIGRATED to controller/orders/createController.js.
  // The export is re-shimmed at the bottom of this file for backwards
  // compatibility — any existing `require('./orderController').checkAddressQuality`
  // still works.

  module.exports.createOrder = (req, res) => createCodOrder(req, res);
  module.exports.quoteManualOrder = (req, res) => createCodOrder(req, res, { quote: true });
  module.exports.createManualOrder = (req, res) => createCodOrder(req, res, { quote: false });

  async function createCodOrder(req, res, manual = null) {
    logger.debug("createOrder: Starting order creation...");
    let transaction = null;
    const brandId = req.brand?.id || 1;
    const actorId = req.user.id;
    const prepaid = manual && req.body.payment_type === 'prepaid';
    const paymentRef = prepaid ? req.body.razorpay_payment_id : null;
    let idempotencyKey = req.headers['x-idempotency-key'] || req.body.idempotency_key;
    if (manual) {
      // Payment IDs are case-sensitive. Hash before storing in the order key.
      const retryKey = prepaid ? `razorpay:${createHash('sha256').update(paymentRef).digest('hex')}` : `${actorId}:${req.body.request_id}`;
      idempotencyKey = manual.quote ? null : `manual:${retryKey}`;
    }

    if (manual && !req.brand) return res.status(400).json({ message: 'Choose an active store.' });
    if (!manual && typeof idempotencyKey === 'string' && idempotencyKey.startsWith('manual:')) {
      return res.status(400).json({ message: 'Invalid checkout retry key.' });
    }

    try {
      // Start transaction with READ_COMMITTED isolation level
      transaction = await sequelize.transaction({
        isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED
      });
      logger.debug("✅ Transaction started for order creation");

      const { items, notes, coupon_id, discount_amount } = req.body;
      const payment_type = manual ? (prepaid ? 'razorpay' : 'cod') : req.body.payment_type;
      let shipping_address_id = req.body.shipping_address_id;
      let userId = manual ? null : actorId;
      logger.debug("createOrder: Request data:", {
        shipping_address_id,
        items,
        payment_type,
        notes,
        coupon_id,
        discount_amount,
      });
      logger.debug("createOrder: User ID:", userId);

      if ((!manual && !shipping_address_id) || !items || !payment_type) {
        await transaction.rollback();
        logger.debug("❌ Validation failed: Missing required fields");
        return res.status(400).json({
          message: "Shipping address, items, and payment type are required",
        });
      }

      // Storefront prepaid orders are created by payment verification.
      if (!manual && payment_type !== 'cod') {
        await transaction.rollback();
        return res.status(400).json({ message: "Online payments must use the checkout flow. Please retry from your cart." });
      }

      logger.debug("createOrder: Validating shipping address...");
      // Resolve a manual retry before creating a customer or checking stock.
      if (manual && idempotencyKey) {
        const existingOrder = await Order.findOne({ where: { idempotency_key: idempotencyKey }, transaction });
        if (existingOrder) {
          await transaction.rollback();
          if (Number(existingOrder.brand_id) !== Number(brandId)) return res.status(409).json({ message: 'This request was already used for another store.' });
          return res.json({ message: 'Order already created', order: existingOrder });
        }
      }

      // Lock any existing payment before stock, matching storefront verification.
      const verifiedPayment = prepaid
        ? await verifyManualPrepaidPayment(paymentRef, brandId, transaction, { lock: !manual.quote })
        : null;
      if (verifiedPayment?.error) {
        await transaction.rollback();
        return res.status(verifiedPayment.status).json({ message: verifiedPayment.error });
      }

      let shippingAddress;
      if (manual) {
        const { customer, address } = req.body;
        const matches = await User.findAll({
          where: { source_brand_id: brandId, [Op.or]: [{ email: customer.email }, { phone: customer.phone }] },
          transaction,
        });
        if (matches.length > 1 || matches.some((user) =>
          user.role !== 'consumer' || user.roles?.length || user.deleted_at ||
          user.email.toLowerCase() !== customer.email || (user.phone && user.phone !== customer.phone))) {
          await transaction.rollback();
          return res.status(409).json({ message: 'The email and phone do not match a single customer in this store. Check the customer details.' });
        }
        userId = matches[0]?.id || null;
        shippingAddress = { ...address, full_name: customer.full_name, phone: customer.phone, country: 'India' };
      } else {
        shippingAddress = await ShippingAddress.findOne({
          where: { id: shipping_address_id, user_id: userId },
          transaction,
        });
      }

      if (!shippingAddress) {
        await transaction.rollback();
        logger.debug("❌ Validation failed: Shipping address not found");
        return res.status(404).json({ message: "Shipping address not found" });
      }
      logger.debug("createOrder: Shipping address validated");

      // ── Comprehensive shipping address validation ─────────────────────────
      const { validateShippingAddress } = require('../services/shippingValidationService');
      const addrValidation = validateShippingAddress({
        full_name: shippingAddress.full_name,
        address: shippingAddress.address,
        city: shippingAddress.city,
        state: shippingAddress.state,
        pincode: shippingAddress.pincode,
        phone: shippingAddress.phone,
      });

      if (!addrValidation.valid) {
        await transaction.rollback();
        return res.status(400).json({
          message: 'Shipping address has issues that will cause delivery failure',
          errors: addrValidation.errors,
          warnings: addrValidation.warnings,
        });
      }

      // Validate pincode serviceability before proceeding
      if (shippingAddress.pincode && !manual?.quote) {
        try {
          const provider = await shippingProviderFactory.getShippingProvider(1); // always iThink
          const warehousePincode = await settingsHelper.getSetting(1, 'ITHINK_WAREHOUSE_PINCODE',
            await settingsHelper.getSetting(1, 'DEFAULT_WAREHOUSE_PINCODE', '363641'));
          const raw = await provider.checkServiceability(warehousePincode, shippingAddress.pincode.trim());
          const { extractIThinkCouriers } = require('../utils/serviceability.js');
          if (extractIThinkCouriers(raw).length === 0) {
            await transaction.rollback();
            return res.status(400).json({ message: 'Sorry, delivery is not available for this pincode. Please use a different address.' });
          }
        } catch (svcErr) {
          logger.warn('Pincode serviceability check failed (allowing order):', svcErr.message);
          // Allow order to proceed if serviceability API is down — Shipping sync will catch it later
        }
      }

      // ── Idempotency key dedup — DB-based (survives Redis downtime) ────────
      if (idempotencyKey && !manual) {
        const existingOrder = await Order.findOne({
          where: { idempotency_key: idempotencyKey },
          transaction,
        });
        if (existingOrder) {
          await transaction.rollback();
          if (String(existingOrder.user_id) !== String(userId) ||
              String(existingOrder.brand_id) !== String(req.brandId || req.brand?.id || 1)) {
            return res.status(409).json({ message: "Order retry key belongs to another checkout" });
          }
          return res.status(200).json({ message: "Order already created", order: existingOrder });
        }
      }

      // Calculate total amount and validate items
      let totalAmount = 0;
      const validatedItems = [];

      logger.debug(
        "createOrder: Starting item validation for",
        items.length,
        "items"
      );

      // BATCH FETCH: Extract all product and variation IDs upfront
      const productIds = items.map((item) => item.product_id);
      const variationIds = items
        .filter((item) => item.variation_id)
        .map((item) => item.variation_id);

      // Fetch all products and variations in parallel (2 queries instead of N+1)
      logger.debug("createOrder: Batch fetching", productIds.length, "products and", variationIds.length, "variations...");
      let productMap, variationMap, variationsByProductMap;
      if (manual) {
        const assignments = await ProductBrand.findAll({
          attributes: ['product_id'],
          where: { brand_id: brandId, product_id: productIds, status: 'active' },
          transaction,
        });
        const availableIds = assignments.map((row) => row.product_id);
        const products = await Product.findAll({ where: { id: availableIds, status: 'active' }, transaction });
        productMap = new Map(products.map((product) => [product.id, product]));
        const variations = await ProductVariation.findAll({
          where: { id: variationIds, productId: availableIds, status: 'active' },
          order: [['id', 'ASC']],
          transaction,
          ...(manual.quote ? {} : { lock: transaction.LOCK.UPDATE }),
        });
        variationMap = new Map(variations.map((variation) => [variation.id, variation]));
      } else {
        [productMap, variationMap, variationsByProductMap] = await Promise.all([
          batchFetchProducts(productIds),
          batchFetchVariations(variationIds),
          batchFetchVariationsByProductIds(productIds),
        ]);
      }
      logger.debug("✅ createOrder: Batch fetch complete - reduced N+1 queries");

      // Pack-aware bundle pricing: a mixed-colour pack is sent as several lines
      // sharing a pack_id. Price each pack line by the pack group's TOTAL
      // quantity (summed server-side here, never trusted from the client) so a
      // mixed pack still gets the pack rate and a lone line can't fake it. Loose
      // lines (no pack_id) keep their own quantity, exactly as before.
      const packQtyById = {};
      for (const it of items) { if (it.pack_id) packQtyById[it.pack_id] = (packQtyById[it.pack_id] || 0) + (Number(it.quantity) || 0); }
      const pricingQty = (it) => (it.pack_id && packQtyById[it.pack_id]) ? packQtyById[it.pack_id] : it.quantity;

      // "Build Your Pack" (cross-product mix): lines sharing a `pack_group` get
      // the store-wide % off for the group's TOTAL item count — the same rule
      // prepaid checkout (checkoutController) applies, so COD charges the
      // amount the cart showed.
      const _bundleCtrl = require('./bundleController.js');
      const mixQtyByGroup = {};
      for (const it of items) { if (it.pack_group) mixQtyByGroup[it.pack_group] = (mixQtyByGroup[it.pack_group] || 0) + (Number(it.quantity) || 0); }
      const mixPctByGroup = {};
      for (const g of Object.keys(mixQtyByGroup)) { mixPctByGroup[g] = await _bundleCtrl.packDiscountPercent(req.brand?.id || 1, mixQtyByGroup[g]); }
      const sitePrice = createBrandPriceResolver(req.brand?.id || req.brandId);
      const linePrice = async (item, product_id, basePrice) => {
        basePrice = await sitePrice(product_id, basePrice);
        if (item.pack_group && mixPctByGroup[item.pack_group] > 0) {
          return Math.round(parseFloat(basePrice) * (1 - mixPctByGroup[item.pack_group] / 100) * 100) / 100;
        }
        const _bu = await _bundleCtrl.bundlePerUnit(req.brand?.id || 1, product_id, pricingQty(item));
        return _bu != null ? _bu : basePrice;
      };

      // Validate items using pre-fetched data
      for (const item of items) {
        const { product_id, quantity } = item;
        let { variation_id } = item;

        if (!product_id || !quantity) {
          await transaction.rollback();
          return res.status(400).json({
            message: "Product ID and quantity are required for each item",
          });
        }

        // Task 4: qty >= 1 guard
        if (quantity < 1) {
          await transaction.rollback();
          return res.status(400).json({ message: "Quantity must be at least 1 for each item." });
        }

        // Get product from map (O(1) lookup instead of database query)
        const product = productMap.get(product_id);
        if (!product) {
          await transaction.rollback();
          return res
            .status(404)
            .json({ message: `Product with ID ${product_id} not found` });
        }
        logger.debug("createOrder: Product validated:", product.name);

        let price;
        let stockAvailable;
        let variation;

        if (variation_id) {
          // Get variation from map (O(1) lookup instead of database query)
          variation = variationMap.get(variation_id);
          if (!variation || variation.productId !== product_id) {
            await transaction.rollback();
            return res
              .status(404)
              .json({ message: `Invalid variation for product ${product_id}` });
          }
          price = await linePrice(item, product_id, variation.price);
          stockAvailable = variation.stock;
          logger.debug(
            "createOrder: Variation validated, price:",
            price,
            "stock:",
            stockAvailable
          );
        } else {
          // Get variations for this product from map (already fetched in batch)
          const variations = variationsByProductMap.get(product_id) || [];
          if (variations.length > 0) {
            // Default to the first variation
            variation = variations[0];
            variation_id = variation.id;
            price = await linePrice(item, product_id, variation.price);
            stockAvailable = variation.stock;
          } else {
            // No variations exist
            await transaction.rollback();
            return res.status(400).json({
              message: `Product ${product_id} has no variations defined. Please contact support.`,
            });
          }

          if (!price || price <= 0) {
            await transaction.rollback();
            return res
              .status(400)
              .json({ message: `No price found for product ${product_id}` });
          }
        }

        // STOCK CHECK — account for Redis reservations (prepaid checkouts in progress)
        const stockReservationService = require('../services/stockReservationService.js');
        const reservedQty = await stockReservationService.getReservedQty(variation_id);
        const effectiveStock = (typeof stockAvailable === 'number' ? stockAvailable : 0) - reservedQty;
        logger.debug(
          "createOrder: Stock check - dbStock:",
          stockAvailable,
          "reserved:",
          reservedQty,
          "effective:",
          effectiveStock,
          "requested:",
          quantity
        );
        if (effectiveStock < quantity) {
          await transaction.rollback();
          return res.status(400).json({
            message: `Product is out of stock or insufficient quantity for product ${product_id}`,
          });
        }
        logger.debug("createOrder: Stock check passed");

        // Apply discount if exists (simplified version)
        let discount = 0;
        // You would add discount calculation logic here

        const subtotal = price * quantity - discount;
        totalAmount += subtotal;

        validatedItems.push({
          product_id,
          variation_id: variation_id || null,
          quantity,
          price,
          discount,
          subtotal,
          _variation: variation, // Pass the variation instance for later stock decrement
        });
      }

      const subTotal = Number(totalAmount);
      const appliedDiscount = discount_amount ? Number(discount_amount) : 0;
      const shippingFee = Number(await calculateShippingFee(payment_type, subTotal, req.brand?.id || 1));
      const total = subTotal - appliedDiscount + shippingFee;
      const finalAmount = prepaid ? toSmallestUnit(total, 'INR') / 100 : Math.round(total);
      if (prepaid && verifiedPayment.amount !== toSmallestUnit(finalAmount, 'INR')) {
        await transaction.rollback();
        const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
        return res.status(409).json({
          code: 'PAYMENT_TOTAL_MISMATCH',
          message: `Razorpay captured ${money.format(verifiedPayment.amount / 100)}, but the order total is ${money.format(finalAmount)}. Check the items and payment ID.`,
        });
      }
      logger.debug("subTotal:", subTotal);
      logger.debug("appliedDiscount:", appliedDiscount);
      logger.debug("shippingFee:", shippingFee);
      logger.debug("finalAmount:", finalAmount);

      // ── Server-side discount verification ─────────────────────────────────
      // A discount without a coupon is never valid on a COD order.
      if (appliedDiscount > 1 && !coupon_id) {
        await transaction.rollback();
        return res.status(400).json({ message: "Invalid discount amount." });
      }
      // One rule set (services/couponRulesService.js): dates, store, payment
      // mode, total + per-customer limits, first order, works-on lines, minimum,
      // amount on the eligible lines. The client's discount must match. Coupon
      // and the ₹50 prepaid instant discount DON'T stack, so the expected
      // discount is the coupon's alone. A coupon with no discount isn't attached.
      const couponCheck = await verifyOrderCoupon({
        couponId: coupon_id, appliedDiscount, items: validatedItems, subtotal: subTotal,
        userId, paymentType: payment_type, brandId: req.brand?.id || null, transaction,
      });
      if (!couponCheck.ok) {
        await transaction.rollback();
        return res.status(couponCheck.status).json({ message: couponCheck.message });
      }
      const orderCouponId = couponCheck.couponId;

      // ── Task 6: RTO risk scoring for ALL payment types ────────────────────
      let rtoRiskScore = 0;
      const rtoCount = await getRtoCount(shippingAddress.phone, userId);
      if (rtoCount >= 1) rtoRiskScore += 20;
      if (String(shippingAddress.address || '').trim().length < 30) rtoRiskScore += 10;

      // ── Address quality scoring (separate from per-user RTO history) ─────
      // Reads / writes address_quality_scores table via the existing
      // service in services/addressQualityService.js. Score is a 0-100
      // signal driven by pincode validity, phone validity, completeness
      // and historical delivery success at this exact address.
      let addressQuality = null;
      try {
        addressQuality = await calculateAddressQuality({
          line1: shippingAddress.address,
          line2: shippingAddress.landmark || '',
          landmark: shippingAddress.landmark || '',
          city: shippingAddress.city,
          state: shippingAddress.state,
          pincode: shippingAddress.pincode,
          phone: shippingAddress.phone,
        });

        // Prefer the hash already persisted on shipping_addresses (computed
        // by the model's beforeSave hook). Falls back to on-the-fly hash if
        // the row predates the migration and the backfill hasn't run.
        const hash = shippingAddress.address_hash || getAddressHash({
          line1: shippingAddress.address,
          line2: shippingAddress.landmark || '',
          city: shippingAddress.city,
          state: shippingAddress.state,
          pincode: shippingAddress.pincode,
        });

        // Upsert the freshly-computed score so future address-quality
        // lookups (and the delivery_success/failure counters updated
        // downstream in orderShippingController) have a row to work on.
        if (!manual?.quote) await AddressQualityScore.upsert({
          address_hash: hash,
          pincode: shippingAddress.pincode,
          quality_score: addressQuality.score,
        }, { transaction });
      } catch (qErr) {
        // Quality scoring is advisory — never block the order on a DB hiccup.
        logger.warn(`Address quality calc skipped for order: ${qErr.message}`);
      }

      if (payment_type === 'cod') {
        const codMax = parseFloat(await settingsHelper.getSetting(req.brand?.id || 1, 'COD_MAX_ORDER_VALUE', '1500'));
        if (finalAmount > codMax) {
          await transaction.rollback();
          return res.status(400).json({ message: `COD is not available for orders above ₹${codMax}. Please pay online.` });
        }
        if (rtoCount >= 2) {
          await transaction.rollback();
          return res.status(400).json({ message: "COD is not available for your account. Please pay online." });
        }
        // New: block COD when the calculated address quality score is below
        // the configured threshold (default 60 — matches the recommendation
        // tiers documented in addressQualityService). Admins can soften this
        // by setting COD_MIN_ADDRESS_QUALITY=0 in brand_settings while
        // tuning the heuristic.
        if (addressQuality) {
          const minQuality = parseInt(
            await settingsHelper.getSetting(req.brand?.id || 1, 'COD_MIN_ADDRESS_QUALITY', '60'),
            10,
          );
          if (Number.isFinite(minQuality) && addressQuality.score < minQuality) {
            await transaction.rollback();
            return res.status(400).json({
              success: false,
              message: `COD isn't available for this address (quality score ${addressQuality.score}/100). Please choose prepaid.`,
              addressQuality,
            });
          }
        }
      }
      if (manual?.quote) {
        await transaction.rollback();
        return res.json({
          quote: {
            subtotal: subTotal, shipping_fee: shippingFee, total: finalAmount,
            items: validatedItems.map(({ product_id, variation_id, quantity, price, subtotal }) =>
              ({ product_id, variation_id, quantity, price, subtotal })),
          },
        });
      }
      if (manual) {
        if (req.body.expected_total !== finalAmount) {
          await transaction.rollback();
          return res.status(409).json({ message: 'The order total changed. Review the updated quote before creating it.', code: 'TOTAL_CHANGED' });
        }
        if (!userId) {
          const { customer } = req.body;
          const user = await User.create({
            username: customer.full_name, email: customer.email, phone: customer.phone,
            role: 'consumer', source_brand_id: brandId,
          }, { transaction });
          userId = user.id;
        }
        const address = await ShippingAddress.create({
          ...shippingAddress, user_id: userId, is_default: false,
        }, { transaction });
        shipping_address_id = address.id;
      }
      // Handle UTM tracking
      const UTMTracking = require("../model/utmModel.js");
      let utmTrackingId = null;

      logger.debug('🍪 createOrder - Cookies received:', req.cookies);
      logger.debug('📦 createOrder - Request body utm_session_id:', req.body.utm_session_id);

      // Try to get session_id from request body first, then cookies
      const sessionId = manual ? null : req.body.utm_session_id || req.cookies?.session_id;
      logger.debug('🔑 createOrder - Session ID (body or cookie):', sessionId);

      if (sessionId) {
        try {
          logger.debug('🔍 createOrder - Looking for UTM record with session_id:', sessionId);

          const utmRecord = await UTMTracking.findOne({
            where: { session_id: sessionId },
            order: [['created_at', 'DESC']]
          });

          if (utmRecord) {
            utmTrackingId = utmRecord.id;
            logger.debug("✅ createOrder: Associated with UTM tracking ID:", utmTrackingId);
            logger.debug("📊 createOrder: UTM Campaign:", utmRecord.utm_campaign);
          } else {
            logger.debug("❌ createOrder: No UTM record found for session_id:", sessionId);
          }
        } catch (utmError) {
          logger.error("❌ createOrder: Error fetching UTM data:", utmError);
          // Continue with order creation even if UTM fails
        }
      } else {
        logger.debug("⚠️ createOrder: No session_id provided in body or cookies");
      }

      const initialStatus = prepaid ? 'confirmed' : 'awaiting_confirmation';

      // Create order
      const order = await Order.create(
        {
          order_number: await generateUniqueOrderNumber(transaction, req.brand ? req.brand.id : 1),
          user_id: userId,
          shipping_address_id: shipping_address_id,
          total_amount: subTotal,
          discount_amount: appliedDiscount,
          coupon_id: orderCouponId,
          shipping_fee: shippingFee,
          final_amount: finalAmount,
          payment_type,
          payment_status: prepaid ? 'paid' : 'pending',
          status: initialStatus,
          notes: notes || null,
          utm_tracking_id: utmTrackingId,
          brand_id: req.brand ? req.brand.id : 1,
          rto_risk_score: rtoRiskScore,
          idempotency_key: idempotencyKey || null,
        },
        { transaction }
      );
      logger.debug("createOrder: Order created with ID:", order.id);

      if (prepaid) {
        const payment = {
          order_id: order.id,
          user_id: userId,
          guest_user_id: null,
          payment_type: 'razorpay',
          transaction_id: paymentRef,
          razorpay_order_id: verifiedPayment.razorpayOrderId,
          amount_paid: verifiedPayment.amount,
          status: 'successful',
          payment_gateway: 'Razorpay',
          brand_id: brandId,
        };
        if (verifiedPayment.existing) await verifiedPayment.existing.update(payment, { transaction });
        else await Payment.create(payment, { transaction });
      }

      // Audit trail: record the order creation event with the inputs
      // that drove eligibility decisions (RTO score, address quality,
      // payment type). The auditLog helper lives in services/orderService.js.
      try {
        const { auditLog } = require('../services/orderService.js');
        await auditLog(order.id, 'create', manual ? actorId : userId || null, manual ? 'admin' : userId ? 'user' : 'guest', {
          ...(manual ? { source: 'manual', customer_id: userId } : {}),
          ...(prepaid ? { razorpay_payment_id: paymentRef } : {}),
          payment_type,
          final_amount: finalAmount,
          rto_risk_score: rtoRiskScore,
          address_quality_score: addressQuality?.score ?? null,
          item_count: validatedItems.length,
          coupon_id: orderCouponId,
          utm_tracking_id: utmTrackingId,
        }, transaction);
      } catch (auditErr) {
        logger.warn(`Audit log skipped for new order ${order.order_number}: ${auditErr.message}`);
      }

      // BATCH INSERT: Create all order items in a single bulk operation
      logger.debug("createOrder: Batch inserting", validatedItems.length, "order items...");
      const orderItemsData = validatedItems.map(item => ({
        order_id: order.id,
        product_id: item.product_id,
        variation_id: item.variation_id,
        quantity: item.quantity,
        price: item.price,
        discount: item.discount,
        subtotal: item.subtotal,
      }));

      await batchInsert(OrderItem, orderItemsData, { transaction });
      logger.debug("✅ createOrder: Batch insert complete - reduced N individual inserts to 1 query");

      // DECREMENT STOCK for all items
      logger.debug("createOrder: Decrementing stock for", validatedItems.length, "items...");
      for (const item of validatedItems) {
        if (item._variation) {
          item._variation.stock -= item.quantity;
          await item._variation.save({ transaction });
        } else {
          // This shouldn't happen in this system as all products should have variations
          // Log error but don't fail the order
          logger.error(`Warning: Order item ${item.product_id} has no variation for stock management`);
        }
      }
      logger.debug("✅ createOrder: Stock decremented for all items");

      // Create initial status history
      await OrderStatusHistory.create(
        {
          order_id: order.id,
          status: manual ? initialStatus : "pending",
          updated_by: manual ? actorId : userId,
        },
        { transaction }
      );

      logger.debug("createOrder: Committing transaction...");

      // Record coupon usage atomically
      if (orderCouponId) {
        const { Coupon, CouponUsage } = require('../model/associations.js');
        const coupon = await Coupon.findByPk(orderCouponId, { transaction });
        if (coupon) {
          await CouponUsage.create({
            couponId: orderCouponId,
            userId: userId,
            guestUserId: null,
            orderId: order.id,
            discountAmount: appliedDiscount
          }, { transaction });
          await coupon.increment('usageCount', { by: 1, transaction });
        }
      }

      await transaction.commit();
      logger.debug("createOrder: Transaction committed successfully");

      // COD orders stay at awaiting_confirmation — admin reviews RTO score and confirms manually
      // Prepaid orders get confirmed automatically after payment verification in paymentController

      // Idempotency is now DB-based (idempotency_key column on orders table)


      // Fetch the created order with its items
      logger.debug("createOrder: Fetching created order with details...");
      const createdOrder = manual ? order : await Order.findByPk(order.id, {
        include: [
          {
            model: OrderItem,
            as: 'OrderItems', // ✅ Use the alias defined in associations
            include: [
              { model: Product, as: "Product" },
              { model: ProductVariation, as: "ProductVariation" }
            ]
          },
          { model: User, attributes: ["id", "username", "email"] },
          {
            model: OrderStatusHistory,
            as: 'OrderStatusHistories', // ✅ Use the alias
            order: [["updated_at", "DESC"]]
          },
        ],
      });
      logger.debug("createOrder: Order fetched successfully");

      // Emit order.created event (SSE notification + logging)
      const orderEmitter = require('../services/orderEvents.js');
      setImmediate(() => {
        try {
          createdOrder._itemCount = validatedItems.length;
          orderEmitter.emit('order.created', createdOrder);
        } catch (e) {
          logger.warn('order.created emit failed:', e.message);
        }
      });

      logger.debug("createOrder: Sending success response...");
      res.status(201).json({
        message: "Order created successfully",
        order: createdOrder,
      });
      logger.debug("createOrder: Response sent successfully");
      // Manual orders don't send storefront address-confirmation or purchase events.
      if (manual) return;

      // Send WhatsApp order confirmation (fire-and-forget)
      setImmediate(async () => {
        try {
          const whatsappService = require('../services/whatsappService.js');
          const addr = await ShippingAddress.findByPk(shipping_address_id);
          if (addr && addr.phone) {
            if (payment_type === 'cod') {
              // COD: send address confirmation request (customer must reply YES)
              const fullAddress = [addr.full_name, addr.address, addr.city, addr.state, addr.pincode].filter(Boolean).join(', ');
              await whatsappService.sendCodConfirmation(addr.phone, {
                name: (addr.full_name || '').split(' ')[0] || 'there',
                orderNumber: createdOrder.order_number,
                amount: parseFloat(createdOrder.final_amount).toFixed(2),
                fullAddress,
              }, createdOrder.brand_id || 1);
              // Mark order as awaiting address confirmation
              await Order.update(
                { cod_address_confirmed: false },
                { where: { id: createdOrder.id } }
              );
              // COD is a committed order → stop any abandoned-cart recovery for
              // this phone+brand (prepaid is marked recovered only on payment success).
              try { await require('./abandonedCartController.js').markRecovered(createdOrder.brand_id || 1, addr.phone); } catch (_) {}
              logger.debug(`createOrder: COD address confirmation WhatsApp sent for ${createdOrder.order_number}`);
            } else {
              // Prepaid: do NOT send a confirmation here. At creation the order is
              // still unpaid (awaiting_confirmation), so "Order Confirmed" would be
              // premature — and it also DUPLICATED the message the order.confirmed
              // event sends after payment succeeds. The event is now the single
              // source of the prepaid confirmation. (See orderEvents.js.)
            }
          }
        } catch (waErr) {
          logger.warn('WhatsApp order confirmation failed:', waErr.message);
        }
      });

      // Checkout-step events (add_shipping_info / add_payment_info, Meta
      // AddPaymentInfo) come from the storefront when Place order is pressed —
      // browser + its CAPI relay, one event ID — the way Shopify's apps send
      // them. The server no longer sends its own copies (they double-counted).

      // Fire Purchase analytics ONLY for COD orders — prepaid fires in updateOrderPayment after payment confirmation
      if (payment_type === 'cod') {
        setImmediate(async () => {
          try {
            // Fetch user + address for enriched user_data
            const [orderUser, orderAddress] = await Promise.all([
              User.findByPk(userId, { attributes: ['email', 'username'] }),
              ShippingAddress.findByPk(shipping_address_id),
            ]);
            const nameParts = (orderUser?.username || '').trim().split(/\s+/);
            const eventPayload = {
              brand_id: createdOrder.brand_id || 1,
              external_id: userId || null,
              order_number: createdOrder.order_number,
              total_amount: parseFloat(createdOrder.final_amount),
              final_amount: parseFloat(createdOrder.final_amount),
              currency: "INR",
              ip_address: req.ip || null,
              user_agent: req.headers["user-agent"] || null,
              email: orderUser?.email || null,
              phone: orderAddress?.phone || null,
              first_name: nameParts[0] || null,
              last_name: nameParts.slice(1).join(' ') || null,
              zip_code: orderAddress?.pincode || null,
              city: orderAddress?.city || null,
              state: orderAddress?.state || null,
              country: 'in',
              fbc: req.body?.fbc || req.cookies?._fbc || null,
              fbp: req.body?.fbp || req.cookies?._fbp || null,
              // The shopper's GA4 client id (from the _ga cookie) so the
              // server-side purchase keeps its traffic source in GA4.
              ga_client_id: req.body?.ga_client_id || null,
              // Meta gets the Purchase only with marketing consent (as Shopify).
              marketing_consent: req.body?.marketing_consent,
              consent_session_id: req.cookies?.session_id || null,
              items: createdOrder.OrderItems.map(i => ({
                product_id: i.product_id,
                quantity: i.quantity,
                price: parseFloat(i.price || 0),
                name: i.Product?.name || '',
              })),
            };
            await Promise.allSettled([
              Promise.resolve().then(() => sendFacebookEvent('Purchase', eventPayload)),
              Promise.resolve().then(() => sendGAEvent('purchase', eventPayload)),
            ]).then((results) => {
              const failed = results.find((result) => result.status === 'rejected');
              if (failed) throw failed.reason;
            });
          } catch (fbErr) {
            logger.error("createOrder: analytics event error:", fbErr.message);
          }
        });
      }


      // Note: Full sync removed - cron job handles periodic syncing
      // Individual order is already synced above via createOrUpdateForwardOrder
    } catch (error) {
      logger.error("createOrder: Error caught:", error.message);
      logger.error("createOrder: Error stack:", error.stack);

      // Ensure transaction is rolled back on any error
      if (transaction && !transaction.finished) {
        try {
          await transaction.rollback();
          logger.debug("✅ Transaction rolled back due to error");
        } catch (rollbackError) {
          logger.error("❌ Error rolling back transaction:", rollbackError.message);
        }
      }

      if (manual && error.name === 'SequelizeUniqueConstraintError') {
        const existingOrder = idempotencyKey && await Order.findOne({ where: { idempotency_key: idempotencyKey, brand_id: brandId } }).catch(() => null);
        if (existingOrder) return res.json({ message: 'Order already created', order: existingOrder });
        return res.status(409).json({ message: 'Customer details changed while the order was being saved. Check the details and retry.' });
      }
      logger.error("Error creating order:", error);
      res
        .status(500)
        .json({ message: "Failed to create order", error: error.message });
    }
  }

  // Create order — auto-creates a consumer account if not authenticated
  // Replaces the old guest checkout flow. Guest info (phone, email, name) is used
  // to find-or-create a user, then the order is placed under that user.
  module.exports.createGuestOrder = async (req, res) => {
    logger.debug("createGuestOrder: Auto-user order creation...");
    try {
      const { guest_info, shipping_address, items, payment_type, notes, coupon_id, discount_amount, session_id, idempotency_key } = req.body;

      if (!guest_info || !shipping_address || !items || !payment_type) {
        return res.status(400).json({ success: false, message: "Guest info, shipping address, items, and payment type are required" });
      }

      const { email, firstName, lastName, phone } = guest_info;
      if (!email || !firstName || !phone) {
        return res.status(400).json({ success: false, message: "Email, first name, and phone are required" });
      }

      const digits = String(phone).replace(/\D/g, '').slice(-10);
      if (!PHONE_REGEX.test(digits)) {
        return res.status(400).json({ success: false, message: "Please enter a valid 10-digit mobile number." });
      }
      if (!EMAIL_REGEX.test(String(email).trim())) {
        return res.status(400).json({ success: false, message: "Please enter a valid email address." });
      }

      const bcrypt = require('bcrypt');
      const jwt = require('jsonwebtoken');

      // Find or create user by phone (primary) or email (fallback), scoped to
      // THIS brand so each storefront keeps its own consumer namespace.
      const brandId = req.brandId || (req.brand && req.brand.id) || null;
      let user = await User.findOne({ where: { phone: digits, source_brand_id: brandId } });
      if (!user) {
        user = await User.findOne({ where: { email: email.toLowerCase(), source_brand_id: brandId } });
      }
      if (!user) {
        const tempPassword = await bcrypt.hash(Math.random().toString(36).slice(-10), 10);
        const fullName = `${firstName} ${lastName || ''}`.trim() || 'Guest';
        try {
          user = await User.create({
            username: fullName,
            email: email.toLowerCase(),
            phone: digits,
            password: tempPassword,
            role: 'consumer',
            source_brand_id: brandId,
          });
          logger.debug(`createGuestOrder: Created new consumer user ${user.id} for ${email} on brand ${brandId}`);
        } catch (createErr) {
          // Pre-isolation schema (global unique) → reuse existing account.
          logger.warn(`createGuestOrder: create fell back to existing account: ${createErr.message}`);
          user = await User.findOne({ where: { phone: digits } }) || await User.findOne({ where: { email: email.toLowerCase() } });
          if (!user) throw createErr;
          if (brandId && !user.source_brand_id) await user.update({ source_brand_id: brandId });
        }
      } else {
        // Update name if user has a generated username
        if (user.username && user.username.startsWith('user_')) {
          const fullName = `${firstName} ${lastName || ''}`.trim();
          await user.update({ username: fullName });
        }
        logger.debug(`createGuestOrder: Found existing user ${user.id} for ${email}`);
      }

      // Create shipping address under this user
      const newAddress = await ShippingAddress.create({
        user_id: user.id,
        full_name: shipping_address.fullName,
        address: shipping_address.address,
        city: shipping_address.city,
        state: shipping_address.state,
        pincode: shipping_address.pincode,
        phone: shipping_address.phone || digits,
        country: shipping_address.country || 'India',
        is_default: false,
      });

      // ── Validate the shipping address before proceeding ─────────────────
      const { validateShippingAddress } = require('../services/shippingValidationService');
      const addrValidation = validateShippingAddress({
        full_name: shipping_address.fullName,
        address: shipping_address.address,
        city: shipping_address.city,
        state: shipping_address.state,
        pincode: shipping_address.pincode,
        phone: shipping_address.phone || digits,
      });

      if (!addrValidation.valid) {
        // Clean up the address we just created
        await newAddress.destroy().catch(() => {});
        return res.status(400).json({
          success: false,
          message: 'Shipping address has issues that will cause delivery failure',
          errors: addrValidation.errors,
          warnings: addrValidation.warnings,
        });
      }

      // Issue a short-lived token so the order can be placed as this user
      const token = jwt.sign(
        { id: user.id, email: user.email, role: user.role },
        process.env.JWT_SECRET,
        { expiresIn: '1h' }
      );

      // Inject user into req and call createOrder internally
      req.user = user;
      req.body = {
        shipping_address_id: newAddress.id,
        items,
        payment_type,
        notes,
        coupon_id,
        discount_amount,
        idempotency_key,
        utm_session_id: req.body.utm_session_id,
        // Browser ids for the server-side Purchase (Meta match + GA4 source).
        fbp: req.body.fbp, fbc: req.body.fbc, ga_client_id: req.body.ga_client_id,
        marketing_consent: req.body.marketing_consent,
      };

      // Add token to response header so frontend can store it
      res.setHeader('X-Auth-Token', token);
      res.setHeader('X-User-Id', user.id);

      // Call createOrder directly
      return module.exports.createOrder(req, res);
    } catch (error) {
      logger.error("createGuestOrder error:", error.message);
      res.status(500).json({ success: false, message: "Failed to create order", error: error.message });
    }
  };


  // Track order by AWB number (works for both registered and guest orders)
  module.exports.trackOrderByAWB = async (req, res) => {
    try {
      // The route schema validates the query param as `awb`, but this handler
      // historically read `awb_number` — so tracking by AWB always 400'd
      // ("AWB number is required"). Accept both names.
      const awb_number = req.query.awb || req.query.awb_number;

      if (!awb_number) {
        return res.status(400).json({
          success: false,
          message: "AWB number is required",
        });
      }

      // Find order by AWB — the waybill can be stored in any of these columns
      // depending on the provider/booking path, so match all of them.
      const order = await Order.findOne({
        where: {
          [Op.or]: [
            { tracking_number: awb_number },
            { shipping_waybill: awb_number },
            { shipping_tracking_number: awb_number },
          ],
        },
        include: [
          {
            model: User,
            as: "User",
            attributes: ["id", "email", "username"],
            required: false,
          },
          {
            model: GuestUser,
            as: "GuestUser",
            attributes: ["id", "email", "firstName", "lastName", "phone"],
            required: false,
          },
          {
            model: ShippingAddress,
            as: "ShippingAddress",
            attributes: [
              "id",
              "full_name",
              "address",
              "city",
              "state",
              "pincode",
              "phone",
            ],
          },
          {
            model: OrderItem,
            as: "OrderItems",
            include: [
              {
                model: Product,
                as: "Product",
                attributes: ["id", "name", "slug"],
                include: [
                  {
                    model: ProductImage,
                    as: "ProductImages",
                    attributes: ["image_url"],
                    separate: true,
                  },
                ],
              },
              {
                model: ProductVariation,
                as: "ProductVariation",
                attributes: ["id", "sku", "price", "attributes"],
                required: false,
                include: [
                  {
                    model: ProductImage,
                    as: "VariationImages",
                    attributes: ["image_url"],
                    separate: true,
                  },
                ],
              },
            ],
          },
          {
            model: OrderStatusHistory,
            as: "OrderStatusHistories",
            order: [["created_at", "DESC"]],
            required: false,
          },
        ],
      });

      if (!order) {
        return res.status(404).json({
          success: false,
          message: "Order not found with this AWB number",
        });
      }

      // Determine if it's a guest order or registered user order
      const isGuestOrder = !!order.guest_user_id;
      const customerInfo = isGuestOrder ? order.GuestUser : order.User;

      res.json({
        success: true,
        data: {
          order: {
            id: order.id,
            order_number: order.order_number,
            total_amount: order.total_amount,
            shipping_fee: order.shipping_fee,
            discount_amount: order.discount_amount,
            final_amount: order.final_amount,
            payment_type: order.payment_type,
            status: order.status,
            payment_status: order.payment_status,
            tracking_number: order.tracking_number,
            courier_name: order.courier_name,
            tracking_url: order.tracking_url,
            created_at: order.created_at,
            updated_at: order.updated_at,
          },
          customer: {
            type: isGuestOrder ? "guest" : "registered",
            info: customerInfo,
          },
          shipping_address: order.ShippingAddress,
          items: order.OrderItems.map((item) => ({
            id: item.id,
            product: {
              id: item.Product.id,
              name: item.Product.name,
              slug: item.Product.slug,
              image: item.ProductVariation?.VariationImages?.[0]?.image_url || item.Product.ProductImages?.[0]?.image_url || null,
            },
            variation: item.ProductVariation
              ? {
                  id: item.ProductVariation.id,
                  sku: item.ProductVariation.sku,
                  price: item.ProductVariation.price,
                  attributes: item.ProductVariation.attributes,
                }
              : null,
            quantity: item.quantity,
            price: item.price,
            total_price: item.subtotal,
          })),
          status_history: order.OrderStatusHistories.map((history) => ({
            id: history.id,
            status: history.status,
            notes: history.notes,
            created_at: history.created_at,
            created_by: history.created_by,
          })),
        },
      });
    } catch (error) {
      logger.error("Error tracking order by AWB:", error);
      res.status(500).json({
        success: false,
        message: "Failed to track order",
        error: error.message,
      });
    }
  };

  // Get all orders (admin)
  // Order Desk work queues → Sequelize where. Returns a fresh object each time.
  const { fulfillmentStageSql, pickedUpStatus } = require('../services/orderFulfillmentStages.js');
  const { receiptSql, verifyRtoReceipt } = require('../services/rtoReceiptService.js');
  const fulfillment = fulfillmentStageSql('Order');
  const orderAlias = '`Order`';
  const rtoReceipt = receiptSql(orderAlias);
  const fulfillmentStage = (sql) => ({ [Op.and]: [sequelize.literal(sql)] });
  const DESK_STAGES = {
    // COD orders the team still has to call / the customer has to confirm.
    to_confirm: () => ({ status: { [Op.in]: ['awaiting_confirmation', 'pending'] }, payment_type: { [Op.in]: ['cod', 'COD'] } }),
    to_ship: () => fulfillmentStage(fulfillment.toShip),
    booked: () => fulfillmentStage(fulfillment.booked),
    picked_up: () => ({ status: pickedUpStatus }),
    in_transit: () => ({ status: { [Op.in]: ['shipped', 'in transit'] } }),
    out_for_delivery: () => ({ status: 'out for delivery' }),
    undelivered: () => ({ status: 'undelivered' }),
    // Courier could not deliver / shipment stuck.
    problems: () => ({ status: { [Op.in]: ['undelivered', 'exception'] } }),
    delivered: () => ({ status: 'delivered' }),
    returns: () => ({ status: { [Op.in]: ['return_initiated', 'returned_rto'] } }),
    cancelled: () => ({ status: { [Op.in]: ['cancelled', 'order cancelled'] } }),
    rto: () => fulfillmentStage(rtoReceipt.all),
    rto_to_verify: () => fulfillmentStage(rtoReceipt.pending),
    rto_verified: () => fulfillmentStage(rtoReceipt.verified),
    cancelled_rto: () => fulfillmentStage(`(${orderAlias}.status IN ('cancelled','order cancelled') OR ${rtoReceipt.all})`),
    // Prepaid money still owed to the customer (and no open return — those
    // are refunded from Returns after the parcel arrives).
    refund_due: () => ({
      status: { [Op.in]: ['cancelled', 'order cancelled', 'returned_rto', 'rto delivered'] },
      payment_status: { [Op.in]: ['paid', 'refund_pending', 'partial_refund'] },
      payment_type: { [Op.notIn]: ['cod', 'COD'] },
    }),
  };

  // For a page of orders: the customer's latest WhatsApp message, the open
  // failed-delivery case and the open return — so the Orders table can show
  // what needs attention without opening each order. Batched (3 queries).
  async function orderDeskExtras(rows) {
    const out = new Map();
    if (!rows.length) return out;
    const { sequelize: db } = require('../config/db.js');
    const ids = rows.map((o) => o.id);
    const phoneOf = (o) => String(o.ShippingAddress?.phone || o.GuestUser?.phone || '').replace(/\D/g, '').slice(-10);
    const phones = [...new Set(rows.map(phoneOf).filter((p) => p.length === 10))];
    try {
      if (phones.length) {
        const convs = await db.query(
          `SELECT c.id, RIGHT(c.customer_phone, 10) AS p10, c.unread_count, m.direction, m.body, m.type,
                  COALESCE(m.sent_at, m.createdAt) AS at
             FROM whatsapp_conversations c
             JOIN whatsapp_messages m ON m.id = (SELECT MAX(id) FROM whatsapp_messages WHERE conversation_id = c.id)
            WHERE RIGHT(c.customer_phone, 10) IN (:phones)`,
          { replacements: { phones }, type: db.QueryTypes.SELECT }
        );
        const byPhone = new Map();
        for (const c of convs) {
          const prev = byPhone.get(c.p10);
          if (!prev || new Date(c.at) > new Date(prev.at)) byPhone.set(c.p10, c);
        }
        for (const o of rows) {
          const c = byPhone.get(phoneOf(o));
          if (c) {
            let text = c.body || '';
            if (/^\s*\{/.test(text)) { try { text = JSON.parse(text).text || `[${c.type}]`; } catch { /* keep */ } }
            out.set(o.id, { last_whatsapp: { direction: c.direction, text: String(text).slice(0, 160), type: c.type, at: c.at, unread: Number(c.unread_count) || 0, conversation_id: c.id } });
          }
        }
      }
      const ndr = await db.query(
        `SELECT order_id, id, status, attempts, reason, customer_action, new_address, reattempt_date
           FROM ndr_cases WHERE order_id IN (:ids) AND status <> 'closed'`,
        { replacements: { ids }, type: db.QueryTypes.SELECT }
      ).catch(() => []);
      for (const c of ndr) out.set(c.order_id, { ...(out.get(c.order_id) || {}), ndr_case: c });
      const rets = await db.query(
        `SELECT order_id, id, return_number, status, is_cod, requested_amount, refund_amount
           FROM returns WHERE order_id IN (:ids) AND status NOT IN ('refunded','rejected')`,
        { replacements: { ids }, type: db.QueryTypes.SELECT }
      ).catch(() => []);
      for (const r of rets) out.set(r.order_id, { ...(out.get(r.order_id) || {}), open_return: r });
      const refunds = await db.query(
        `SELECT order_id, SUM(CASE WHEN status = 'refunded' THEN -amount_paid ELSE 0 END) / 100 AS settled,
                MAX(status = 'refund_pending') AS awaiting_provider
           FROM payments WHERE order_id IN (:ids) AND amount_paid < 0 GROUP BY order_id`,
        { replacements: { ids }, type: db.QueryTypes.SELECT }
      ).catch(() => []);
      for (const r of refunds) out.set(r.order_id, { ...(out.get(r.order_id) || {}),
        refunded_amount: Number(r.settled), refund_awaiting_provider: !!Number(r.awaiting_provider),
      });
      const { latestDeliveryCalls } = require('../services/deliveryCallService.js');
      const calls = await latestDeliveryCalls(rows.filter((o) => o.status === 'out for delivery').map((o) => o.id));
      for (const call of calls) out.set(call.order_id, { ...(out.get(call.order_id) || {}), latest_delivery_call: call });
    } catch (e) {
      logger.warn('orderDeskExtras skipped: ' + e.message);
    }
    return out;
  }

  // GET /api/orders/desk/counts — live counts for the Order Desk tabs.
  module.exports.getDeskCounts = async (req, res) => {
    try {
      const base = {};
      if (req.query.brand_id && req.query.brand_id !== 'all') base.brand_id = parseInt(req.query.brand_id, 10);
      const keys = [
        'to_confirm', 'to_ship', 'booked', 'picked_up', 'in_transit', 'out_for_delivery',
        'undelivered', 'delivered', 'cancelled', 'rto', 'rto_to_verify', 'rto_verified', 'problems', 'refund_due',
      ];
      const countFilters = keys.map((key) => [key, DESK_STAGES[key]()]);
      countFilters.push(['all', {}]);
      const counts = Object.fromEntries(await Promise.all(countFilters.map(async ([key, filters]) => [
        key, await Order.count({ where: { ...base, ...filters } }),
      ])));
      counts.cancelled_rto = counts.cancelled + counts.rto;
      // COD orders waiting > 24h for a call / confirmation.
      counts.to_confirm_overdue = await Order.count({
        where: { ...base, ...DESK_STAGES.to_confirm(), createdAt: { [Op.lt]: new Date(Date.now() - 24 * 3600 * 1000) } },
      });
      const { sequelize: db } = require('../config/db.js');
      const brandSql = base.brand_id ? ' AND brand_id = :b' : '';
      const [[ret]] = await db.query(
        `SELECT SUM(status IN ('requested','under_review')) AS to_review,
                SUM(status IN ('approved','pickup_scheduled','picked_up')) AS in_pickup,
                SUM(status = 'received') AS to_refund
           FROM returns WHERE 1=1${brandSql}`,
        { replacements: { b: base.brand_id } }
      ).catch(() => [[{}]]);
      const [[ndr]] = await db.query(
        `SELECT SUM(status <> 'closed') AS open_cases,
                SUM(status IN ('needs_action','address_updated','cancel_requested','reattempt_requested')) AS needs_action
           FROM ndr_cases WHERE 1=1${brandSql}`,
        { replacements: { b: base.brand_id } }
      ).catch(() => [[{}]]);
      counts.returns_to_review = Number(ret?.to_review) || 0;
      counts.returns_in_pickup = Number(ret?.in_pickup) || 0;
      counts.returns_to_refund = Number(ret?.to_refund) || 0;
      counts.ndr_open = Number(ndr?.open_cases) || 0;
      counts.ndr_needs_action = Number(ndr?.needs_action) || 0;
      res.json({ success: true, counts });
    } catch (error) {
      logger.error('getDeskCounts error:', error);
      res.status(500).json({ success: false, message: 'Failed to load counts' });
    }
  };

  module.exports.verifyRtoReceipt = async (req, res) => {
    const orderId = Number(req.params.id);
    if (!Number.isSafeInteger(orderId) || orderId < 1) return res.status(400).json({ success: false, message: 'Invalid order ID.' });
    try {
      const result = await verifyRtoReceipt(orderId, req.user.id);
      if (result.status === 'missing') return res.status(404).json({ success: false, message: 'Order not found.' });
      if (result.status === 'ineligible') return res.status(409).json({ success: false, message: 'The courier has not marked this RTO delivered back.' });
      return res.json({ success: true, verifiedAt: result.verifiedAt });
    } catch (error) {
      logger.error('verifyRtoReceipt error:', error);
      return res.status(500).json({ success: false, message: 'Could not verify warehouse receipt. Try again.' });
    }
  };

  // GET /api/orders/:id/desk — everything about one order for the side panel:
  // status history, all payment rows (incl. refunds), returns, failed-delivery
  // cases and the audit log.
  module.exports.getOrderDesk = async (req, res) => {
    try {
      const { Payment } = require('../model/paymentModel.js');
      const { Return } = require('../model/returnModel.js');
      const { sequelize: db } = require('../config/db.js');
      const order = await Order.findByPk(req.params.id, { attributes: ['id', 'order_number'] });
      if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
      const { deliveryCallHistory } = require('../services/deliveryCallService.js');
      const [history, payments, returns, ndrCases, audit, deliveryCalls] = await Promise.all([
        OrderStatusHistory.findAll({ where: { order_id: order.id }, order: [['createdAt', 'ASC']], limit: 200 }),
        Payment.findAll({ where: { order_id: order.id }, order: [['createdAt', 'ASC']] }),
        Return.findAll({ where: { order_id: order.id }, order: [['created_at', 'DESC']] }),
        db.query(`SELECT * FROM ndr_cases WHERE order_id = ? ORDER BY id DESC`, { replacements: [order.id], type: db.QueryTypes.SELECT }).catch(() => []),
        db.query(`SELECT * FROM order_audit_logs WHERE order_id = ? ORDER BY id ASC LIMIT 200`, { replacements: [order.id], type: db.QueryTypes.SELECT }).catch(() => []),
        deliveryCallHistory(order.id).catch((error) => {
          logger.warn('Could not load delivery calls: ' + error.message);
          return [];
        }),
      ]);
      res.json({
        success: true,
        history,
        payments: payments.map((p) => {
          const j = p.toJSON();
          const raw = parseFloat(j.amount_paid) || 0;
          const localCod = p.payment_type === 'cod' && p.payment_gateway !== 'CustomCheckout';
          return { ...j, amount: localCod ? raw : raw / 100, is_refund: raw < 0 };
        }),
        returns,
        ndr: ndrCases,
        audit,
        delivery_calls: deliveryCalls,
      });
    } catch (error) {
      logger.error('getOrderDesk error:', error);
      res.status(500).json({ success: false, message: 'Failed to load order details' });
    }
  };

  module.exports.getAllOrders = async (req, res) => {
    try {
      const {
        status,
        payment_status,
        payment_type,
        brand_id,
        start_date,
        end_date,
        page = 1,
        limit = 20,
        search,
        sort = "createdAt",
        order = "DESC"
      } = req.query;

      const safeLimit = Math.min(parseInt(limit) || 20, 100);

      logger.debug("=== GET ALL ORDERS DEBUG ===");
      logger.debug("Query parameters:", {
        status,
        payment_status,
        payment_type,
        brand_id,
        start_date,
        end_date,
        page,
        limit,
        search,
        sort,
        order
      });

      // Build filter based on query parameters
      const filter = {};

      // Brand filter
      if (brand_id && brand_id !== 'all') {
        filter.brand_id = parseInt(brand_id);
      }

      // Status filter.
      // The dashboard's status tabs (Pending / Processing / Shipped / Delivered /
      // Cancelled / RTO) are *buckets*, but orders are stored under granular raw
      // statuses (every order starts as 'awaiting_confirmation', not 'pending';
      // "processing" is stored as 'confirmed'/'processing'; a shipped order may be
      // 'booked'/'in transit'/'out for delivery'/…). An exact `status = <tab>` match
      // therefore returned almost nothing for Pending/Processing/Shipped/RTO. Expand
      // each tab into its raw statuses (same mapping the stats revenueBreakdown uses)
      // so the tab shows every order that belongs in it.
      if (status && status !== 'all') {
        const STATUS_BUCKETS = {
          pending: ['pending', 'awaiting_confirmation'],
          processing: ['processing', 'confirmed'],
          shipped: ['shipped', 'in transit', 'out for delivery', 'booked', 'pickup initiated', 'manifested'],
          delivered: ['delivered'],
          cancelled: ['cancelled', 'order cancelled'],
          rto: ['rto', 'rto delivered', 'returned_rto', 'return_initiated'],
        };
        const bucket = STATUS_BUCKETS[String(status).toLowerCase()];
        filter.status = bucket ? { [Op.in]: bucket } : status;
      }

      // Order Desk stages (work queues). Overrides the status / payment-type
      // tabs above. Keep in sync with getDeskCounts below.
      const stage = String(req.query.stage || '').toLowerCase();
      const refundDue = ['1', 'true', 'yes'].includes(String(req.query.refund_due || '').toLowerCase());
      const rtoStage = ['rto', 'rto_to_verify', 'rto_verified'].includes(stage);
      if ((!refundDue || rtoStage) && Object.hasOwn(DESK_STAGES, stage)) {
        delete filter.status;
        Object.assign(filter, DESK_STAGES[stage]());
      }

      // Payment status filter
      if (payment_status && payment_status !== 'all') {
        filter.payment_status = payment_status;
      }

      // Payment type filter
      if (payment_type && payment_type !== 'all') {
        if (payment_type === 'prepaid') {
          // Prepaid = anything that ISN'T COD. The old allow-list of specific
          // methods (razorpay/upi/…) silently dropped prepaid orders stored under
          // any other payment_type value (online, prepaid, phonepe, netbanking…).
          filter.payment_type = { [Op.notIn]: ['cod', 'COD'] };
        } else if (payment_type === 'cod') {
          filter.payment_type = { [Op.in]: ['cod', 'COD'] };
        } else {
          filter.payment_type = payment_type;
        }
      }

      // Quick filter: cancelled/returned PREPAID orders that still owe a refund
      // (payment is paid or refund_pending, not yet refunded). Finds orders that
      // need to be refunded — including any cancelled before the refund fix.
      // Overrides the status / payment filters above.
      if (refundDue) {
        filter.status = { [Op.in]: ['cancelled', 'order cancelled', 'return_initiated', 'returned_rto', 'rto delivered'] };
        filter.payment_status = { [Op.in]: ['paid', 'refund_pending', 'partial_refund'] };
        filter.payment_type = { [Op.notIn]: ['cod', 'COD'] };
      }

      // Date range filter — supports partial ranges (start only, end only, or both).
      // end_date is normalised to 23:59:59.999 of the chosen day so orders placed
      // later that day are included (otherwise Op.between to YYYY-MM-DD 00:00:00
      // would cut off everything after midnight on the end date).
      // Date range filter — via the shared helper so the Symbol-key gotcha
      // (Object.keys ignores Op.gte/Op.lte → always 0) can't silently disable
      // it again. See utils/dateRange.js.
      {
        const { buildCreatedAtRange } = require('../utils/dateRange.js');
        const { range, hasRange } = buildCreatedAtRange(start_date, end_date);
        if (hasRange) filter.createdAt = range;
      }

      // Search functionality
      const searchConditions = [];
      if (search && search.trim()) {
        const searchTerm = search.trim();
        if (/^(?:pay|order)_[a-zA-Z0-9]{6,64}$/.test(searchTerm)) {
          const linkedPayments = await Payment.findAll({
            attributes: ['order_id'],
            where: { order_id: { [Op.ne]: null }, [Op.or]: [
              { transaction_id: searchTerm }, { razorpay_payment_id: searchTerm }, { razorpay_order_id: searchTerm },
            ] },
          });
          if (linkedPayments.length) searchConditions.push({ id: { [Op.in]: linkedPayments.map((payment) => payment.order_id) } });
        }

        // Search in order fields
        searchConditions.push(
          { order_number: { [Op.like]: `%${searchTerm}%` } },
          { tracking_number: { [Op.like]: `%${searchTerm}%` } },
          { courier_name: { [Op.like]: `%${searchTerm}%` } },
          { shipping_waybill: { [Op.like]: `%${searchTerm}%` } }
        );

        // Search in final amount
        if (!isNaN(searchTerm)) {
          searchConditions.push({
            final_amount: { [Op.like]: `%${searchTerm}%` }
          });
        }

        // Search in associated User
        searchConditions.push(
          { '$User.username$': { [Op.like]: `%${searchTerm}%` } },
          { '$User.email$': { [Op.like]: `%${searchTerm}%` } }
        );

        // Search in associated GuestUser. NOTE: use the real DB column names
        // (first_name / last_name) — the GuestUser model maps firstName→first_name
        // via `field`, but Sequelize does NOT apply that mapping inside a nested
        // `$GuestUser.firstName$` where-clause, so it emitted a non-existent
        // `GuestUser.firstName` column and every order search 500'd.
        searchConditions.push(
          { '$GuestUser.email$': { [Op.like]: `%${searchTerm}%` } },
          { '$GuestUser.first_name$': { [Op.like]: `%${searchTerm}%` } },
          { '$GuestUser.last_name$': { [Op.like]: `%${searchTerm}%` } },
          { '$GuestUser.phone$': { [Op.like]: `%${searchTerm}%` } }
        );

        // Search in associated ShippingAddress
        searchConditions.push(
          { '$ShippingAddress.full_name$': { [Op.like]: `%${searchTerm}%` } },
          { '$ShippingAddress.phone$': { [Op.like]: `%${searchTerm}%` } },
          { '$ShippingAddress.address$': { [Op.like]: `%${searchTerm}%` } },
          { '$ShippingAddress.city$': { [Op.like]: `%${searchTerm}%` } },
          { '$ShippingAddress.pincode$': { [Op.like]: `%${searchTerm}%` } }
        );
      }

      // Pagination
      const offset = (page - 1) * safeLimit;

      // Build order clause
      // Whitelist sortable columns ('total' is the Dashboard's label for the
      // final amount); anything else falls back to newest first.
      const SORTABLE = { createdAt: 'createdAt', created_at: 'createdAt', total: 'final_amount', final_amount: 'final_amount', status: 'status', payment_status: 'payment_status', order_number: 'order_number' };
      const sortCol = SORTABLE[String(sort)] || 'createdAt';
      const sortDir = String(order).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
      const orderClause = [[sortCol, sortDir]];

      // Build the main query
      const hasSearch = searchConditions.length > 0;
      const queryOptions = {
        where: filter,
        attributes: { include: [
          [sequelize.literal(rtoReceipt.delivered), 'rto_receipt_eligible'],
          [sequelize.literal(`CASE WHEN ${rtoReceipt.delivered} THEN ${rtoReceipt.verifiedAt} END`), 'rto_receipt_verified_at'],
        ] },
        distinct: true,
        col: "id",
        ...(hasSearch ? { subQuery: false } : {}),
        include: [
          {
            model: Brand,
            as: "Brand",
            attributes: ["id", "name", "display_name", "primary_color"],
            required: false,
          },
          {
            model: User,
            as: "User",
            attributes: ["id", "username", "email"],
            required: false,
          },
          {
            model: GuestUser,
            as: "GuestUser",
            attributes: ["id", "email", "firstName", "lastName", "phone"],
            required: false,
          },
          {
            model: ShippingAddress,
            as: "ShippingAddress",
            attributes: [
              "id",
              "full_name",
              "phone",
              "address",
              "city",
              "state",
              "pincode",
              "country",
            ],
            required: false,
          },
          {
            model: require("../model/orderShipmentModel.js").OrderShipment,
            as: "Shipment",
            required: false,
            attributes: [
              "provider", "provider_order_id", "waybill", "tracking_number",
              "tracking_url", "courier_name", "label_url", "sync_status",
              "sync_error", "last_synced_at",
            ],
          },
          {
            model: OrderItem,
            as: "OrderItems",
            include: [
              {
                model: Product,
                as: "Product",
                include: [
                  { model: ProductImage, as: "ProductImages", separate: true },
                  {
                    model: Brand,
                    as: "Brands",
                    through: { attributes: ['status'] }
                  }
                ],
              },
              {
                model: ProductVariation,
                as: "ProductVariation",
                attributes: ["id", "sku", "price", "attributes"],
                include: [
                  {
                    model: ProductImage,
                    as: "VariationImages",
                    attributes: ["id", "image_url", "alt_text", "is_primary"]
                  }
                ],
                required: false,
              },
            ],
          },
        ],
        order: orderClause,
        limit: safeLimit,
        offset: parseInt(offset),
      };

      // Add search conditions to main where clause if any
      if (searchConditions.length > 0) {
        if (Object.keys(filter).length > 0) {
          queryOptions.where = {
            [Op.and]: [
              filter,
              {
                [Op.or]: searchConditions
              }
            ]
          };
        } else {
          queryOptions.where = {
            [Op.or]: searchConditions
          };
        }
      }

      const orders = await Order.findAndCountAll(queryOptions);

      const totalPages = Math.ceil(orders.count / safeLimit);

      logger.debug("Query results:", {
        totalCount: orders.count,
        returnedRows: orders.rows.length,
        limit: safeLimit,
        page: parseInt(page),
        totalPages,
        searchTerm: search || 'none',
        filtersApplied: {
          status: status || 'all',
          payment_status: payment_status || 'all',
          hasDateRange: !!(start_date && end_date)
        }
      });

      const { getRtoRiskLevel } = require('../services/orderService.js');
      const extras = await orderDeskExtras(orders.rows);

      res.json({
        orders: orders.rows.map(o => ({
          ...o.toJSON(),
          rto_risk_level: getRtoRiskLevel(o.rto_risk_score || 0),
          ...(extras.get(o.id) || {}),
        })),
        total: orders.count,
        totalPages: totalPages,
        pagination: {
          total: orders.count,
          page: parseInt(page),
          limit: safeLimit,
          totalPages,
        },
        filters: {
          status: status || 'all',
          payment_status: payment_status || 'all',
          search: search || '',
          sort,
          order
        }
      });
    } catch (error) {
      logger.error("Error getting orders:", error);
      res
        .status(500)
        .json({ message: "Failed to get orders", error: error.message });
    }
  };

  // Get user's orders
  module.exports.getUserOrders = async (req, res) => {
    try {
      const userId = req.user.id;
      const { status, page = 1, limit = 10 } = req.query;

      // Build filter
      const filter = { user_id: userId };
      if (status) filter.status = status;

      // Pagination
      const offset = (page - 1) * limit;

      const orders = await Order.findAndCountAll({
        where: filter,
        include: [
          {
            model: OrderItem,
            as: "OrderItems",
            include: [
              {
                model: Product,
                as: "Product",
                include: [{ model: ProductImage, as: "ProductImages" }],
              },
              {
                model: ProductVariation,
                as: "ProductVariation",
                attributes: ["id", "sku", "price", "attributes"],
                include: [
                  {
                    model: ProductImage,
                    as: "VariationImages",
                    attributes: ["id", "image_url", "alt_text", "is_primary"]
                  }
                ],
                required: false,
              },
            ],
          },
        ],
        order: [["createdAt", "DESC"]],
        limit: parseInt(limit),
        offset: parseInt(offset),
      });

      const totalPages = Math.ceil(orders.count / limit);
      const { getRtoRiskLevel } = require('../services/orderService.js');
      const imagekitService = require('../services/imagekitService');

      const transformImageUrl = (url) => {
        if (!url) return null;
        if (url.startsWith('http')) return url;
        try { return imagekitService.getOptimizedUrl(url, 'medium'); } catch { return url; }
      };

      res.json({
        orders: orders.rows.map(o => {
          const order = o.toJSON();
          order.OrderItems = (order.OrderItems || []).map(item => ({
            ...item,
            Product: item.Product ? {
              ...item.Product,
              ProductImages: (item.Product.ProductImages || []).map(img => ({
                ...img,
                image_url: transformImageUrl(img.image_url),
              })),
            } : null,
            ProductVariation: item.ProductVariation ? {
              ...item.ProductVariation,
              VariationImages: (item.ProductVariation.VariationImages || []).map(img => ({
                ...img,
                image_url: transformImageUrl(img.image_url),
              })),
            } : null,
          }));
          const { publicInvoiceUrl } = require('../services/invoiceService.js');
          return {
            ...order,
            rto_risk_level: getRtoRiskLevel(o.rto_risk_score || 0),
            invoice_url: publicInvoiceUrl(order.order_number),
          };
        }),
        pagination: {
          total: orders.count,
          page: parseInt(page),
          limit: parseInt(limit),
          totalPages,
        },
      });
    } catch (error) {
      logger.error("Error getting user orders:", error);
      res
        .status(500)
        .json({ message: "Failed to get orders", error: error.message });
    }
  };

  // Get Order by ID
  module.exports.getOrder = async (req, res) => {
    try {
      const { id } = req.params; // Assuming the order ID is passed as a URL parameter

      const order = await Order.findByPk(id, {
        include: [
          {
            model: OrderItem,
            as: "OrderItems",
            include: [
              {
                model: Product,
                as: "Product",
                include: [{ model: ProductImage, as: "ProductImages" }],
              },
              {
                model: ProductVariation,
                as: "ProductVariation",
                attributes: ["id", "sku", "price", "attributes"],
                include: [
                  {
                    model: ProductImage,
                    as: "VariationImages",
                    attributes: ["id", "image_url", "alt_text", "is_primary"]
                  }
                ],
                required: false,
              },
            ],
          },
          {
            model: User,
            as: "User",
            attributes: ["id", "username", "email"],
            required: false,
          },
          {
            model: GuestUser,
            as: "GuestUser",
            attributes: ["id", "email", "firstName", "lastName", "phone"],
            required: false,
          },
          {
            model: ShippingAddress,
            as: "ShippingAddress",
            attributes: [
              "id",
              "full_name",
              "phone",
              "address",
              "city",
              "state",
              "pincode",
              "country",
            ],
            required: false,
          },
        ],
      });

      if (!order) {
        return res.status(404).json({ message: "Order not found" });
      }

      // Shoppers may only read their own orders; staff may read any. Order IDs
      // are sequential, so without this check any logged-in user could read
      // another customer's name, phone and address.
      const { hasAnyRole, STAFF_ROLES } = require("../middleware/authMiddleware.js");
      if (!hasAnyRole(req.user, STAFF_ROLES) && order.user_id !== req.user.id) {
        return res.status(403).json({ message: "Access denied" });
      }

      const { publicInvoiceUrl } = require("../services/invoiceService.js");
      const payload = order.toJSON();
      payload.invoice_url = publicInvoiceUrl(payload.order_number);
      res.json(payload);
    } catch (error) {
      logger.error("Error fetching order:", error);
      res
        .status(500)
        .json({ message: "Failed to fetch order", error: error.message });
    }
  };

  // Cancel order (by user) — delegates to orderService
  module.exports.cancelOrder = async (req, res) => {
    try {
      const { reason } = req.body;
      if (!reason || !reason.trim()) {
        return res.status(400).json({ message: 'Cancellation reason is required' });
      }
      // Verify ownership BEFORE cancelling — IDs are sequential, so checking
      // after the fact let any logged-in user cancel someone else's order.
      const { hasAnyRole, STAFF_ROLES } = require('../middleware/authMiddleware.js');
      const found = await Order.findByPk(req.params.id);
      if (!found) return res.status(404).json({ message: 'Order not found' });
      if (!hasAnyRole(req.user, STAFF_ROLES) && found.user_id !== req.user.id) {
        return res.status(403).json({ message: 'Access denied' });
      }
      const orderService = require('../services/orderService.js');
      const order = await orderService.cancelOrder(req.params.id, {
        reason,
        cancelledBy: req.user.id,
        isAdmin: false,
      });
      res.json({ success: true, message: 'Order cancelled successfully', order });
    } catch (error) {
      const status = error.message.includes('Cannot cancel') ? 400 : 500;
      res.status(status).json({ message: error.message });
    }
  };


  // Initiate return (Task 11) — transitions delivered → return_initiated
  module.exports.initiateReturn = async (req, res) => {
    try {
      const orderId = req.params.id;
      const userId = req.user.id;
      const { reason } = req.body;

      const order = await Order.findByPk(orderId);
      if (!order) return res.status(404).json({ message: "Order not found" });
      if (order.user_id !== userId) return res.status(403).json({ message: "Access denied" });
      if (order.status !== 'delivered') {
        return res.status(400).json({ message: "Returns can only be initiated for delivered orders." });
      }

      await order.update({ status: 'return_initiated' });
      await OrderStatusHistory.create({
        order_id: order.id,
        status: 'return_initiated',
        updated_by: userId,
        notes: reason || 'Return initiated by customer',
      });

      // Audit trail.
      try {
        const { auditLog } = require('../services/orderService.js');
        await auditLog(order.id, 'return_initiated', userId, 'user', { reason: reason || null });
      } catch (e) { logger.warn(`Audit log skipped for return ${order.order_number}: ${e.message}`); }

      res.json({ success: true, message: "Return initiated successfully.", order });
    } catch (error) {
      logger.error("Error initiating return:", error);
      res.status(500).json({ message: "Failed to initiate return", error: error.message });
    }
  };


  // Admin: edit an order's shipping address — mainly to correct a wrong/invalid
  // pincode (or phone/city/state) that blocks courier booking. Updates the
  // ShippingAddress row linked to the order. After saving, the admin re-runs the
  // per-order Sync, which re-checks pincode serviceability with the courier.
  module.exports.updateOrderAddress = async (req, res) => {
    try {
      const { id } = req.params;
      const order = await Order.findByPk(id, { include: [{ model: ShippingAddress, as: 'ShippingAddress' }] });
      if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
      if (!order.ShippingAddress) {
        return res.status(400).json({ success: false, message: 'This order has no shipping address to edit' });
      }

      const allowed = ['full_name', 'phone', 'address', 'landmark', 'city', 'state', 'pincode', 'country'];
      const patch = {};
      for (const k of allowed) {
        if (req.body[k] !== undefined && req.body[k] !== null) patch[k] = String(req.body[k]).trim();
      }
      if (Object.keys(patch).length === 0) {
        return res.status(400).json({ success: false, message: 'No address fields provided' });
      }
      // Basic pincode sanity (India = 6 digits) so we don't re-save an obviously
      // broken value; the real serviceability check happens on the next Sync.
      if (patch.pincode !== undefined && !/^\d{6}$/.test(patch.pincode)) {
        return res.status(400).json({ success: false, message: 'Pincode must be 6 digits' });
      }

      await order.ShippingAddress.update(patch);
      logger.info(`Order ${order.order_number || id} shipping address updated by admin (fields: ${Object.keys(patch).join(', ')})`);

      return res.json({
        success: true,
        message: 'Shipping address updated. Re-sync the order to re-check courier serviceability.',
        address: order.ShippingAddress,
      });
    } catch (error) {
      logger.error('Error updating order address:', error);
      return res.status(500).json({ success: false, message: error.message || 'Failed to update address' });
    }
  };

  // Admin DELETE order — permanently removes the order and its child rows.
  // Destructive and irreversible; admin/order-manager only. Deletes children
  // explicitly in a transaction so it works whether or not the DB enforces the
  // ON DELETE CASCADE the associations declare.
  module.exports.adminDeleteOrder = async (req, res) => {
    const { id } = req.params;
    let t;
    try {
      t = await sequelize.transaction();
      const order = await Order.findByPk(id, { transaction: t });
      if (!order) {
        await t.rollback();
        return res.status(404).json({ success: false, message: 'Order not found' });
      }
      const orderNumber = order.order_number;

      // Remove child rows first (ignore ones whose table/column may not exist).
      const delChild = async (Model, where) => {
        try { await Model.destroy({ where, transaction: t }); } catch (e) { logger.warn(`[DeleteOrder] child cleanup skipped: ${e.message}`); }
      };
      await delChild(OrderItem, { order_id: id });
      await delChild(OrderStatusHistory, { order_id: id });
      await delChild(Payment, { order_id: id });
      await delChild(OrderShipment, { order_id: id });
      try {
        const { ShippingLabelDownload } = require('../model/shippingLabelDownloadModel.js');
        if (ShippingLabelDownload) await delChild(ShippingLabelDownload, { order_id: id });
      } catch (_) { /* model optional */ }

      await order.destroy({ transaction: t });
      await t.commit();
      logger.info(`[DeleteOrder] Order ${orderNumber} (id=${id}) permanently deleted by user ${req.user?.id || 'unknown'}`);
      return res.json({ success: true, message: `Order ${orderNumber} deleted` });
    } catch (error) {
      if (t) await t.rollback().catch(() => {});
      logger.error(`[DeleteOrder] failed for order ${id}: ${error.message}`);
      return res.status(500).json({ success: false, message: `Failed to delete order: ${error.message}` });
    }
  };

  // Admin cancel order — delegates to orderService
  module.exports.adminCancelOrder = async (req, res) => {
    try {
      const { reason } = req.body;
      if (!reason || !reason.trim()) {
        return res.status(400).json({ message: 'Cancellation reason is required' });
      }
      const orderService = require('../services/orderService.js');
      const order = await orderService.cancelOrder(req.params.id, {
        reason,
        cancelledBy: req.user.id,
        isAdmin: true,
      });
      res.json({ success: true, message: 'Order cancelled successfully', order });
    } catch (error) {
      const status = error.message.includes('Cannot cancel') ? 400 : 500;
      res.status(status).json({ success: false, message: error.message });
    }
  };

  // Admin manual refund — refund a prepaid order's original payment (full by
  // default). Used by the row "Refund" action, including to RETRY a refund that
  // is stuck at refund_pending. Guards (payment must be paid/refund_pending, the
  // order must be cancelled/returned) live in refundService.processRefund.
  module.exports.adminRefundOrder = async (req, res) => {
    try {
      // A customer return is refunded from the Returns page, only after the
      // parcel is received — never straight from the order.
      const { Return } = require('../model/returnModel.js');
      const openReturn = await Return.findOne({
        where: { order_id: req.params.id, status: ['requested', 'under_review', 'approved', 'pickup_scheduled', 'picked_up', 'received'] },
      });
      if (openReturn) {
        return res.status(400).json({
          success: false,
          message: `This order has return ${openReturn.return_number} in progress — refund it from the Returns page once the parcel is received.`,
        });
      }
      const { Payment } = require('../model/paymentModel.js');
      const payment = await Payment.findOne({
        where: { order_id: req.params.id, status: ['successful', 'completed', 'refund_pending', 'partial_refund'], amount_paid: { [Op.gt]: 0 } },
        order: [['createdAt', 'DESC']],
      });
      if (!payment) {
        return res.status(400).json({ success: false, message: 'No refundable payment found for this order.' });
      }
      const { processRefund } = require('../services/refundService.js');
      const result = await processRefund({
        paymentId: payment.id,
        amount: req.body && req.body.amount != null ? req.body.amount : null, // validate raw input in refundService
        reason: (req.body && req.body.reason ? String(req.body.reason) : 'Refund issued by admin'),
        adminId: req.user.id,
        brandId: req.brand?.id || req.brandId || payment.brand_id || 1,
      });
      res.json({ success: true, message: result.refund.completed
        ? 'Refund processed successfully' : 'Refund requested. Awaiting payment provider confirmation.', refund: result });
    } catch (error) {
      res.status(400).json({ success: false, message: error.message });
    }
  };

  // Confirm order (admin) — triggers Shipping sync
  module.exports.confirmOrder = async (req, res) => {
    try {
      const orderService = require('../services/orderService.js');
      const order = await orderService.confirmOrder(req.params.id, req.user.id);
      res.json({ success: true, message: 'Order confirmed', order });
    } catch (error) {
      const status = error.status || (error.message.includes('Cannot transition') ? 400 : 500);
      res.status(status).json({ success: false, message: error.message });
    }
  };

  // Update AWB number manually
  module.exports.updateAwbNumber = async (req, res) => {
    try {
      const orderId = req.params.id;
      // The route's zod schema validates awb_number / courier_name (and
      // replaces req.body with the parsed fields); accept camelCase too.
      const awbNumber = req.body.awb_number ?? req.body.awbNumber;
      const courierName = req.body.courier_name ?? req.body.courierName;

      if (!awbNumber || !String(awbNumber).trim()) {
        return res.status(400).json({
          success: false,
          message: "AWB number is required"
        });
      }

      const order = await Order.findByPk(orderId);
      if (!order) {
        return res.status(404).json({
          success: false,
          message: "Order not found"
        });
      }

      // Update AWB and courier information
      order.shipping_waybill = String(awbNumber).trim();
      if (courierName && String(courierName).trim()) {
        order.courier_name = String(courierName).trim();
      }
      order.tracking_number = String(awbNumber).trim(); // Also update tracking number

      await order.save();

      // Create status history entry
      await OrderStatusHistory.create({
        order_id: order.id,
        status: order.status,
        updated_by: req.user?.id || null,
        notes: `AWB number manually updated to: ${awbNumber.trim()}${courierName ? ` (Courier: ${courierName.trim()})` : ''}`,
        created_by: "admin"
      });

      logger.debug(`✅ AWB updated for order ${order.order_number}: ${awbNumber.trim()}`);

      // Audit trail.
      try {
        const { auditLog } = require('../services/orderService.js');
        await auditLog(order.id, 'awb_update', req.user?.id || null, 'admin', {
          awb: awbNumber.trim(),
          courier_name: courierName?.trim() || null,
        });
      } catch (e) { logger.warn(`Audit log skipped for AWB update on ${order.order_number}: ${e.message}`); }

      res.status(200).json({
        success: true,
        message: "AWB number updated successfully",
        data: {
          order: {
            id: order.id,
            order_number: order.order_number,
            shipping_waybill: order.shipping_waybill,
            courier_name: order.courier_name,
            tracking_number: order.tracking_number
          }
        }
      });
    } catch (error) {
      logger.error("Error updating AWB number:", error);
      res.status(500).json({
        success: false,
        message: "Failed to update AWB number",
        error: error.message
      });
    }
  };

  // Track order by order number (works for both registered and guest orders)
  module.exports.trackOrderByOrderNumber = async (req, res) => {
    try {
      const { order_number } = req.params;

      if (!order_number) {
        return res.status(400).json({
          success: false,
          message: "Order number is required",
        });
      }

      logger.debug(`Tracking order by order number: ${order_number}`);

      // Find order by order number
      const order = await Order.findOne({
        where: { order_number: order_number },
        include: [
          {
            model: User,
            as: "User",
            attributes: ["id", "email", "username"],
            required: false,
          },
          {
            model: GuestUser,
            as: "GuestUser",
            attributes: ["id", "email", "firstName", "lastName", "phone"],
            required: false,
          },
          {
            model: ShippingAddress,
            as: "ShippingAddress",
            attributes: [
              "id",
              "full_name",
              "address",
              "city",
              "state",
              "pincode",
              "phone",
            ],
          },
          {
            model: OrderItem,
            as: "OrderItems",
            include: [
              {
                model: Product,
                as: "Product",
                attributes: ["id", "name", "slug"],
                include: [
                  {
                    model: ProductImage,
                    as: "ProductImages",
                    attributes: ["image_url"],
                    separate: true,
                  },
                ],
              },
              {
                model: ProductVariation,
                as: "ProductVariation",
                attributes: ["id", "sku", "price", "attributes"],
                required: false,
                include: [
                  {
                    model: ProductImage,
                    as: "VariationImages",
                    attributes: ["image_url"],
                    separate: true,
                  },
                ],
              },
            ],
          },
          {
            model: OrderStatusHistory,
            as: "OrderStatusHistories",
            order: [["created_at", "DESC"]],
            required: false,
          },
        ],
      });

      if (!order) {
        return res.status(404).json({
          success: false,
          message: "Order not found with this order number",
        });
      }

      // Determine if it's a guest order or registered user order
      const isGuestOrder = !!order.guest_user_id;
      const customerInfo = isGuestOrder ? order.GuestUser : order.User;

      const orderJson = order.toJSON ? order.toJSON() : order;
      const orderCreatedAt = orderJson.created_at || orderJson.createdAt || null;
      const orderUpdatedAt = orderJson.updated_at || orderJson.updatedAt || null;

      res.json({
        success: true,
        data: {
          order: {
            id: order.id,
            order_number: order.order_number,
            total_amount: order.total_amount,
            shipping_fee: order.shipping_fee,
            discount_amount: order.discount_amount,
            final_amount: order.final_amount,
            payment_type: order.payment_type,
            status: order.status,
            payment_status: order.payment_status,
            tracking_number: order.tracking_number,
            courier_name: order.courier_name,
            tracking_url: order.tracking_url,
            shipping_waybill: order.shipping_waybill,
            created_at: orderCreatedAt,
            createdAt: orderCreatedAt,
            updated_at: orderUpdatedAt,
            updatedAt: orderUpdatedAt,
          },
          customer: {
            type: isGuestOrder ? "guest" : "registered",
            info: customerInfo,
          },
          shipping_address: order.ShippingAddress,
          items: order.OrderItems.map((item) => ({
            id: item.id,
            product: {
              id: item.Product.id,
              name: item.Product.name,
              slug: item.Product.slug,
              image: item.ProductVariation?.VariationImages?.[0]?.image_url || item.Product.ProductImages?.[0]?.image_url || null,
            },
            variation: item.ProductVariation
              ? {
                  id: item.ProductVariation.id,
                  sku: item.ProductVariation.sku,
                  price: item.ProductVariation.price,
                  attributes: item.ProductVariation.attributes,
                }
              : null,
            quantity: item.quantity,
            price: item.price,
            total_price: item.subtotal,
          })),
          status_history: order.OrderStatusHistories.map((history) => ({
            id: history.id,
            status: history.status,
            notes: history.notes,
            created_at: history.created_at,
            created_by: history.created_by,
          })),
        },
      });
    } catch (error) {
      logger.error("Error tracking order by order number:", error);
      res.status(500).json({
        success: false,
        message: "Failed to track order",
        error: error.message,
      });
    }
  };


  // Backward-compatibility re-shim for functions migrated OUT of this file.
  // When a function moves to controller/orders/<domain>Controller.js, add a
  // line here so existing `require("./orderController").<fn>` keeps working.
