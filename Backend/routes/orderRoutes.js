const express = require('express');
const shiprocketCheckoutOnly = require('../middleware/shiprocketCheckoutOnly.js');
const {
    getAllOrders, getUserOrders, getOrder,
    createOrder, createGuestOrder, quoteManualOrder, createManualOrder,
    cancelOrder, adminCancelOrder, adminRefundOrder, adminDeleteOrder, confirmOrder,
    updateAwbNumber, initiateReturn,
    updateOrderAddress,
} = require('../controller/orderController.js');
// checkAddressQuality has been migrated to the domain-grouped file.
const { checkAddressQuality } = require('../controller/orders/createController.js');
const { addDeliveryCall } = require('../controller/orders/deliveryCallController.js');
const { trackOrderByAWB, trackOrderByOrderNumber } = require('../controller/orders/trackingController.js');
const {
    cancelOrdersInShipping,
    getShippingTrackingForOrder, getShippingLabelForOrder, getShippingCouriers,
    handleShippingWebhook, syncSingleOrderWithShipping, getShippingWebhookEvents,
    getAvailableCouriers, syncWithCourier, recoverIThinkBooking, checkIThinkBooking,
    generateLabelForOrder,
} = require('../controller/orderShippingController.js');
const {
    exportDeliveredOrders, exportDeliveredGSTReport,
    markLabelDownloaded, downloadLabel, bulkDownloadLabels,
    getPendingLabels, getLabelDownloadStats,
} = require('../controller/orderLabelController.js');
const { isAuthenticated, isOrderManager, optionalAuth } = require('../middleware/authMiddleware.js');
const { validateBody, schemas } = require('../utils/validate.js');
const { validateBody: zValidateBody, validateQuery: zValidateQuery, z, schemas: zSchemas } = require('../middleware/validate.js');
const { verifyWebhookSignature } = require('../middleware/webhookSignature.js');

const router = express.Router();

// ── Zod schemas for newer endpoints (legacy uses utils/validate.js) ─
const checkAddressQualitySchema = z.object({
  line1: z.string().trim().min(5, 'Address line 1 is too short').max(500),
  line2: z.string().trim().max(255).optional(),
  landmark: z.string().trim().max(255).optional(),
  city: z.string().trim().min(2).max(100).optional(),
  state: z.string().trim().min(2).max(100).optional(),
  pincode: zSchemas.indianPincode,
  phone: zSchemas.indianPhone.optional(),
});

const returnOrderSchema = z.object({
  reason: z.string().trim().min(5, 'Return reason must be at least 5 characters').max(500),
});

const updateAwbSchema = z.object({
  awb_number: z.string().trim().min(5, 'AWB looks too short').max(50),
  courier_name: z.string().trim().max(100).optional(),
});

const deliveryCallSchema = z.object({
  reason: z.string().trim().min(1, 'Enter the reason for this call.').max(500),
  request_id: z.string().uuid(),
});

const manualOrderSchema = z.object({
  customer: z.object({
    full_name: z.string().trim().min(2).max(100),
    email: z.string().trim().email().max(255).transform((email) => email.toLowerCase()),
    phone: z.string().trim().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile number.'),
  }),
  address: z.object({
    address: z.string().trim().min(5).max(500),
    landmark: z.string().trim().max(255).optional(),
    city: z.string().trim().min(2).max(100),
    state: z.string().trim().min(2).max(100),
    pincode: zSchemas.indianPincode,
  }),
  items: z.array(z.object({
    product_id: z.number().int().positive(),
    variation_id: z.number().int().positive(),
    quantity: z.number().int().min(1).max(100),
  })).min(1).max(25).refine((items) => new Set(items.map((item) => item.variation_id)).size === items.length, {
    message: 'Use one line per product variation.',
  }),
  notes: z.string().trim().max(500).optional(),
  payment_type: z.enum(['cod', 'prepaid']).default('cod'),
  razorpay_payment_id: z.string().trim().regex(/^pay_[a-zA-Z0-9]{6,64}$/, 'Enter a valid Razorpay payment ID starting with pay_.').optional(),
});
const requireManualPaymentId = (schema) => schema.refine(
  (order) => order.payment_type !== 'prepaid' || !!order.razorpay_payment_id,
  { path: ['razorpay_payment_id'], message: 'Enter the existing Razorpay payment ID for this prepaid order.' },
);

// Accept the AWB under either query name — the storefront sends `awb_number`,
// while the docs/curl use `awb`. Require at least one.
const trackByAwbSchema = z.object({
  awb: z.string().trim().min(5).max(50).optional(),
  awb_number: z.string().trim().min(5).max(50).optional(),
  brand: z.string().optional(),
}).refine((d) => !!(d.awb || d.awb_number), { message: 'awb (or awb_number) is required' });

// ── Admin / Order Manager ─────────────────────────────────────────────────
router.get('/',                          isAuthenticated, isOrderManager, getAllOrders);
router.post('/manual/quote',             isAuthenticated, isOrderManager, zValidateBody(requireManualPaymentId(manualOrderSchema)), quoteManualOrder);
router.post('/manual',                   isAuthenticated, isOrderManager, zValidateBody(requireManualPaymentId(manualOrderSchema.extend({
  request_id: z.string().uuid(),
  expected_total: z.number().nonnegative(),
}))), createManualOrder);
router.get('/desk/counts',               isAuthenticated, isOrderManager, require('../controller/orderController.js').getDeskCounts);
router.get('/export/delivered',          isAuthenticated, isOrderManager, exportDeliveredOrders);
router.get('/export/gst-report',         isAuthenticated, isOrderManager, exportDeliveredGSTReport);
// ── Shipping (provider-agnostic, dispatches via SHIPPING_PROVIDER setting) ───
router.post('/shipping/cancel',         isAuthenticated, isOrderManager, cancelOrdersInShipping);
router.get('/shipping/couriers',        isAuthenticated, isOrderManager, getShippingCouriers);
router.get('/shipping/webhook-events',  isAuthenticated, isOrderManager, getShippingWebhookEvents);
router.post('/shipping/webhook-events/:id/replay', isAuthenticated, isOrderManager, require('../controller/orderShippingController.js').replayShippingWebhookEvent);
router.get('/:id/labels/generate',      isAuthenticated, isOrderManager, generateLabelForOrder);
router.post('/:id/labels/generate',     isAuthenticated, isOrderManager, generateLabelForOrder);
router.get('/labels/pending',           isAuthenticated, isOrderManager, getPendingLabels);
router.get('/labels/stats',             isAuthenticated, isOrderManager, getLabelDownloadStats);
router.post('/labels/bulk-download',    isAuthenticated, isOrderManager, bulkDownloadLabels);
router.post('/labels/:orderId/downloaded', isAuthenticated, isOrderManager, markLabelDownloaded);
router.get('/labels/:orderId/download', isAuthenticated, isOrderManager, downloadLabel);
router.put('/:id/shipping/sync',       isAuthenticated, isOrderManager, syncSingleOrderWithShipping);
// A separate write URL lets a newer dashboard fail safely if it reaches a
// worker version that still falls back to Air on the legacy booking routes.
router.post('/:id/shipping/book', isAuthenticated, isOrderManager, (req, res) => {
    switch (req.body?.action) {
        case 'surface': return syncSingleOrderWithShipping(req, res);
        case 'custom':
            if (typeof req.body.logistics === 'string' && req.body.logistics.trim() && !req.body.auto) {
                return syncWithCourier(req, res);
            }
            break;
        case 'reviewed': return recoverIThinkBooking(req, res);
    }
    return res.status(400).json({ success: false, message: 'Choose a valid booking action.' });
});
router.post('/:id/shipping/check-booking', isAuthenticated, isOrderManager, checkIThinkBooking);
router.post('/:id/shipping/recover',    isAuthenticated, isOrderManager, recoverIThinkBooking);
router.get('/:id/shipping/couriers',   isAuthenticated, isOrderManager, getAvailableCouriers);
router.post('/:id/sync-with-courier',  isAuthenticated, isOrderManager, syncWithCourier);
router.put('/:id/confirm',             isAuthenticated, isOrderManager, confirmOrder);
router.put('/:id/rto-receipt',         isAuthenticated, isOrderManager, require('../controller/orderController.js').verifyRtoReceipt);
router.post('/:id/delivery-calls',     isAuthenticated, isOrderManager, zValidateBody(deliveryCallSchema), addDeliveryCall);
router.put('/:id/admin-cancel',        isAuthenticated, isOrderManager, validateBody(schemas.cancelOrder), adminCancelOrder);
router.put('/:id/refund',              isAuthenticated, isOrderManager, adminRefundOrder);
router.delete('/:id',                  isAuthenticated, isOrderManager, adminDeleteOrder);
router.put('/:id/awb',                 isAuthenticated, isOrderManager, zValidateBody(updateAwbSchema), updateAwbNumber);
router.put('/:id/address',             isAuthenticated, isOrderManager, updateOrderAddress);

// ── Public ────────────────────────────────────────────────────────────────
router.post('/guest-checkout',          shiprocketCheckoutOnly, validateBody(schemas.checkout), createGuestOrder);
router.get('/track/awb',                zValidateQuery(trackByAwbSchema), optionalAuth, trackOrderByAWB);
router.get('/track/:order_number',      optionalAuth, trackOrderByOrderNumber);
// Pre-checkout: client sends a typed address and gets back the COD
// recommendation BEFORE picking a payment method (so we don't bail
// the user out at submit time).
router.post('/check-address-quality',   zValidateBody(checkAddressQualitySchema), checkAddressQuality);
// Shipping webhook (provider-agnostic). Uses the 'shipping' source which
// tries iThink + Shipping secrets in order and accepts whichever matches —
// so the brand can toggle SHIPPING_PROVIDER without re-routing webhooks.
// Both /shipping/webhook and /fship/webhook (legacy) hit the same handler.
// GET answers courier panels that validate the URL with a plain request
// before enabling deliveries (a 404 makes them refuse the webhook).
router.get('/shipping/webhook', (req, res) => res.json({ success: true, message: 'Webhook endpoint reachable. Deliveries must be POSTed.' }));
router.post('/shipping/webhook',        verifyWebhookSignature('shipping'), handleShippingWebhook);
router.post('/fship/webhook',           verifyWebhookSignature('fship'),    handleShippingWebhook);  // legacy alias

// ── Authenticated user ────────────────────────────────────────────────────
router.post('/',                        isAuthenticated, shiprocketCheckoutOnly, createOrder);
router.get('/my-orders',                isAuthenticated, getUserOrders);
router.get('/:id/desk',                 isAuthenticated, isOrderManager, require('../controller/orderController.js').getOrderDesk);
router.get('/:id',                      isAuthenticated, getOrder);
router.get('/:id/invoice',             isAuthenticated, require('../controller/invoiceController.js').getOrderInvoice);
router.put('/:id/cancel',              isAuthenticated, validateBody(schemas.cancelOrder), cancelOrder);
router.post('/:id/return',             isAuthenticated, zValidateBody(returnOrderSchema), initiateReturn);
router.get('/:id/shipping/tracking',   isAuthenticated, getShippingTrackingForOrder);
router.post('/:id/shipping/refresh-tracking', isAuthenticated, isOrderManager, require('../controller/orderShippingController.js').refreshOrderTracking);
router.get('/:id/shipping/label',      isAuthenticated, getShippingLabelForOrder);

module.exports = router;
