jest.mock('../../services/prepaidRecoveryStore.js', () => ({
  ensureSchema: jest.fn(), query: jest.fn(), rows: jest.fn(), queueCaptures: jest.fn(), readCheckouts: jest.fn(), readRecoveries: jest.fn(),
  findPendingCapture: jest.fn(), enabledBrands: jest.fn(), rememberCheckout: jest.fn(),
  validCheckoutRef: (ref) => typeof ref === 'string' && /^[a-zA-Z0-9_-]+$/.test(ref),
  isCapture: (payment) => payment?.status === 'captured' && !payment.amount_refunded,
}));
jest.mock('../../services/razorpayService.js', () => ({ getPayment: jest.fn(), getOrder: jest.fn(), getInstance: jest.fn() }));
jest.mock('../../services/razorpayOrderMatching.js', () => ({ findRazorpayOrderMatches: jest.fn() }));
jest.mock('../../services/stockReservationService.js', () => ({ getReservationByRazorpayOrder: jest.fn() }));
jest.mock('../../controller/customCheckoutController.js', () => ({ fetchProviderOrder: jest.fn(), ingestVerifiedOrder: jest.fn(), verifyAndIngest: jest.fn() }));
jest.mock('../../services/customCheckoutService.js', () => ({
  parseAttrs: () => ({}), isCodOrder: jest.fn(), verifyRecoveryPrices: jest.fn(),
  isConfigured: jest.fn(), listCheckoutOrders: jest.fn(),
}));
jest.mock('../../services/errorReporter.js', () => ({ notify: jest.fn() }));
jest.mock('../../config/db.js', () => ({ sequelize: { transaction: async (fn) => fn({ fixture: true }) } }));
jest.mock('../../model/orderModel.js', () => ({ Order: { findOne: jest.fn() } }));
jest.mock('../../config/logging.js', () => ({ logger: { warn: jest.fn() } }));
jest.mock('../../services/paymentsAdminService.js', () => ({ scanRazorpayCaptures: jest.fn() }));

const store = require('../../services/prepaidRecoveryStore.js');
const razorpay = require('../../services/razorpayService.js');
const { findRazorpayOrderMatches } = require('../../services/razorpayOrderMatching.js');
const { fetchProviderOrder, ingestVerifiedOrder } = require('../../controller/customCheckoutController.js');
const { notify } = require('../../services/errorReporter.js');
const { Order } = require('../../model/orderModel.js');
const recovery = require('../../services/prepaidOrderRecovery.js');
const shiprocket = require('../../services/customCheckoutService.js');

const payment = { id: 'pay_fixture123', order_id: 'order_fixture123', status: 'captured', currency: 'INR', amount: 44910 };
const details = {
  platform_order_id: 'fixture-checkout', payment_status: 'success', total_amount_payable: 449.1,
  payments: [{ pg_order_id: payment.order_id }],
  shipping_address: { first_name: 'Test', phone: '9876543210', line1: 'Test street', city: 'City', state: 'State', pincode: '400001' },
  cart_data: { items: [{ variant_id: 42, quantity: 1, price: 449.1 }] },
};

let current;
beforeEach(() => {
  jest.resetAllMocks();
  current = { payment_id: payment.id, gateway_order_id: payment.order_id, amount_paise: 44910, state: 'pending', attempts: 0 };
  razorpay.getPayment.mockResolvedValue(payment);
  store.readRecoveries.mockResolvedValue(new Map());
  store.enabledBrands.mockResolvedValue([]);
  razorpay.getOrder.mockResolvedValue({ id: payment.order_id });
  findRazorpayOrderMatches.mockResolvedValue(new Map([[payment.id, {}]]));
  store.readCheckouts.mockResolvedValue([{ brand_id: 8, checkout_ref: details.platform_order_id }]);
  fetchProviderOrder.mockResolvedValue(details);
  ingestVerifiedOrder.mockResolvedValue({ created: true, order_number: 'VQ-42' });
  Order.findOne.mockResolvedValue({ id: 42, order_number: 'VQ-42' });
  store.query.mockImplementation(async (sql, replacements) => {
    if (sql.includes('UPDATE prepaid_recovery SET lease =')) current.lease = replacements.lease;
    if (sql.includes('UPDATE prepaid_recovery SET state =')) {
      current.state = replacements.state;
      current.attempts = replacements.attempt;
    }
  });
  store.rows.mockImplementation(async (sql) => {
    if (sql.includes('FROM prepaid_recovery WHERE')) return [{ ...current }];
    return [];
  });
});

test('an early capture remains retryable and imports as soon as the original checkout details arrive', async () => {
  const early = { ...details, status: 'PENDING', payment_status: 'pending' };
  fetchProviderOrder.mockResolvedValueOnce({ ...early, shipping_address: {} });
  await expect(recovery.handleCapture(payment)).resolves.toMatchObject({ state: 'pending' });
  expect(store.queueCaptures).toHaveBeenCalledWith([payment]);
  expect(ingestVerifiedOrder).not.toHaveBeenCalled();
  store.findPendingCapture.mockResolvedValue(payment.id);
  await expect(recovery.resumeCaptureForCheckout(8, details.platform_order_id, early, { gatewayOrderId: payment.order_id }))
    .resolves.toMatchObject({ state: 'recovered', order: { id: 42 } });
  expect(fetchProviderOrder).toHaveBeenCalledTimes(1);
  expect(ingestVerifiedOrder).toHaveBeenCalledWith(8, details.platform_order_id, early, payment, { prepaidOnly: true, recovery: true });
  expect(store.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO prepaid_recovery_attempts'),
    expect.objectContaining({ state: 'recovered', orderId: 42, checkoutRef: details.platform_order_id }), expect.anything());
});

test('a capture creates the paid order immediately while Shiprocket still shows payment pending', async () => {
  const early = { ...details, status: 'PENDING', payment_status: 'pending' };
  fetchProviderOrder.mockResolvedValue(early);
  await expect(recovery.handleCapture(payment)).resolves.toMatchObject({ state: 'recovered' });
  expect(ingestVerifiedOrder).toHaveBeenCalledWith(8, details.platform_order_id, early, payment, { prepaidOnly: true, recovery: true });
});

test('a Shiprocket callback can create the prepaid order using only the Razorpay order reference', async () => {
  const early = { ...details, status: 'PENDING', payment_status: 'pending' };
  const fetchPayments = jest.fn().mockResolvedValue({ items: [
    { ...payment, id: 'pay_attempt123', status: 'failed' }, payment,
  ] });
  razorpay.getInstance.mockResolvedValue({ orders: { fetchPayments } });
  store.findPendingCapture.mockResolvedValueOnce(null).mockResolvedValueOnce(payment.id);

  await expect(recovery.resumeCaptureForCheckout(8, details.platform_order_id, early, { gatewayOrderId: payment.order_id }))
    .resolves.toMatchObject({ state: 'recovered', order: { id: 42 } });
  expect(fetchPayments).toHaveBeenCalledWith(payment.order_id);
  expect(store.queueCaptures).toHaveBeenCalledWith([payment]);
  expect(ingestVerifiedOrder).toHaveBeenCalledWith(8, details.platform_order_id, early, payment, { prepaidOnly: true, recovery: true });
});

test('ambiguous captures or a mismatched amount cannot create a prepaid order', async () => {
  const early = { ...details, status: 'PENDING', payment_status: 'pending' };
  const fetchPayments = jest.fn()
    .mockResolvedValueOnce({ items: [payment, { ...payment, id: 'pay_ambiguous123' }] })
    .mockResolvedValueOnce({ items: [{ ...payment, amount: 100 }] });
  razorpay.getInstance.mockResolvedValue({ orders: { fetchPayments } });
  store.findPendingCapture.mockResolvedValue(null);

  await recovery.resumeCaptureForCheckout(8, details.platform_order_id, early, { gatewayOrderId: payment.order_id });
  await recovery.resumeCaptureForCheckout(8, details.platform_order_id, early, { gatewayOrderId: payment.order_id });
  expect(store.queueCaptures).not.toHaveBeenCalled();
  expect(ingestVerifiedOrder).not.toHaveBeenCalled();
});

test('Razorpay notes can resolve a capture when the saved checkout reference is stale', async () => {
  store.readCheckouts.mockResolvedValue([{ brand_id: 8, checkout_ref: 'stale-checkout' }]);
  store.enabledBrands.mockResolvedValue([{ id: 8 }]);
  razorpay.getOrder.mockResolvedValue({ id: payment.order_id, notes: { platform_order_id: details.platform_order_id } });
  fetchProviderOrder.mockRejectedValueOnce(new Error('old reference is not usable')).mockResolvedValueOnce(details);
  await expect(recovery.handleCapture(payment)).resolves.toMatchObject({ state: 'recovered' });
  expect(ingestVerifiedOrder).toHaveBeenCalledWith(8, details.platform_order_id, details, payment, { prepaidOnly: true, recovery: true });
});

test('a replayed capture does not create an order if Razorpay already refunded it', async () => {
  razorpay.getPayment.mockResolvedValue({ ...payment, amount_refunded: 44910 });
  await expect(recovery.handleCapture(payment)).resolves.toMatchObject({ state: 'needs_manual_review' });
  expect(ingestVerifiedOrder).not.toHaveBeenCalled();
});
test('exhausted checkout retries leave a review record and alert the administrator', async () => {
  current.attempts = 6;
  store.readCheckouts.mockResolvedValue([]);
  await expect(recovery.manual(payment.id)).resolves.toMatchObject({ state: 'needs_manual_review' });
  expect(ingestVerifiedOrder).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledWith('Prepaid order needs review', expect.arrayContaining([payment.id]),
    { dedupeKey: `prepaid-recovery:${payment.id}` });
});

test('a capture with an active recovery lease leaves order creation to the claimant', async () => {
  store.rows.mockResolvedValue([]);
  store.findPendingCapture.mockResolvedValue(payment.id);
  await expect(recovery.handleCapture(payment)).resolves.toBeUndefined();
  await expect(recovery.resumeCaptureForCheckout(8, details.platform_order_id, details, { paymentId: payment.id }))
    .resolves.toEqual({ state: 'pending' });
  expect(ingestVerifiedOrder).not.toHaveBeenCalled();
});

test('the recovery job finds a recent exact provider reference when both callbacks were missed', async () => {
  store.readCheckouts.mockResolvedValue([]);
  store.enabledBrands.mockResolvedValue([{ id: 8 }]);
  shiprocket.isConfigured.mockResolvedValue(true);
  shiprocket.listCheckoutOrders.mockResolvedValue({ result: { orders: [
    { platform_order_id: 'wrong-same-price', total_amount_payable: 449.1 },
    { platform_order_id: details.platform_order_id, pg_order_id: payment.order_id },
  ] } });
  let claimed = false;
  store.rows.mockImplementation(async (sql) => {
    if (sql.includes('FROM prepaid_recovery_schedule')) return [{ recent_due: 0 }];
    if (sql.includes('FROM prepaid_recovery WHERE lease')) {
      if (claimed) return [];
      claimed = true;
      return [{ ...current }];
    }
    if (sql.includes('FROM prepaid_recovery WHERE payment_id')) return [{ ...current }];
    return [];
  });
  store.query.mockImplementation(async (sql, replacements) => {
    if (sql.includes('UPDATE prepaid_recovery SET lease =') && !claimed) current.lease = replacements.lease;
  });
  await expect(recovery.run()).resolves.toMatchObject({ status: 'ok', summary: 'recovered' });
  expect(fetchProviderOrder).toHaveBeenCalledTimes(1);
  expect(fetchProviderOrder).toHaveBeenCalledWith(8, details.platform_order_id);
  expect(ingestVerifiedOrder).toHaveBeenCalledWith(8, details.platform_order_id, details, payment, { prepaidOnly: true, recovery: true });
});

test('verification rejects missing customer data before creating an order', async () => {
  fetchProviderOrder.mockResolvedValue({ ...details, shipping_address: {} });
  await expect(recovery.manual(payment.id, { verifyOnly: true })).rejects.toThrow('original customer name');
  expect(ingestVerifiedOrder).not.toHaveBeenCalled();
});

test('an on-demand checkout check returns the verified summary without queuing or creating an order', async () => {
  await expect(recovery.manual(payment.id, { verifyOnly: true })).resolves.toMatchObject({
    checkoutRef: details.platform_order_id, brandId: 8, orderBrandId: 8, itemCount: 1,
  });
  expect(store.queueCaptures).not.toHaveBeenCalled();
  expect(ingestVerifiedOrder).not.toHaveBeenCalled();
});

test('a payment already linked to an order returns the order without importing again', async () => {
  findRazorpayOrderMatches.mockResolvedValue(new Map([[payment.id, { linked: { linked_order_id: 42, order_number: 'VQ-42' } }]]));
  await expect(recovery.manual(payment.id)).resolves.toMatchObject({ state: 'matched', order: { id: 42 } });
  expect(ingestVerifiedOrder).not.toHaveBeenCalled();
});

test('a worker without the database schedule lease cannot process another order', async () => {
  await expect(recovery.run()).resolves.toMatchObject({ status: 'skipped' });
  expect(ingestVerifiedOrder).not.toHaveBeenCalled();
});

test('the worker ignores a previously scheduled backfill and only claims current records', async () => {
  const { scanRazorpayCaptures } = require('../../services/paymentsAdminService.js');
  store.rows.mockImplementation(async (sql) => sql.includes('FROM prepaid_recovery_schedule')
    ? [{ scan_period: 30, recent_due: 0 }] : []);
  await expect(recovery.run()).resolves.toMatchObject({ status: 'ok' });
  expect(store.query).toHaveBeenCalledWith(expect.stringContaining("WHERE historical = FALSE AND state = 'pending'"), expect.anything());
  expect(scanRazorpayCaptures).not.toHaveBeenCalled();
  expect(ingestVerifiedOrder).not.toHaveBeenCalled();
});

test('the capture scan saves its cursor only after a page is persisted and resumes a failed page', async () => {
  const { scanRazorpayCaptures } = require('../../services/paymentsAdminService.js');
  const end = Math.floor(Date.now() / 1000) - 100;
  const cursor = { completed_through: end - 100, window_until: end, next_offset: 100 };
  store.rows.mockImplementation(async (sql) => {
    if (sql.includes('FROM prepaid_recovery_schedule')) return [{ recent_due: 1 }];
    if (sql.includes('FROM prepaid_capture_cursor')) return [cursor];
    return [];
  });
  scanRazorpayCaptures.mockResolvedValueOnce({ missing: [payment], nextOffset: 200 })
    .mockRejectedValueOnce(new Error('provider unavailable'))
    .mockResolvedValueOnce({ missing: [], nextOffset: null });
  const update = store.query.getMockImplementation();
  store.query.mockImplementation(async (sql, values) => {
    if (sql.includes('SET next_offset = :offset')) cursor.next_offset = values.offset;
    return update(sql, values);
  });

  await expect(recovery.run()).resolves.toMatchObject({ status: 'partial' });
  expect(cursor.next_offset).toBe(200);
  expect(store.queueCaptures).toHaveBeenCalledWith([payment]);
  await expect(recovery.run()).resolves.toMatchObject({ status: 'ok' });
  expect(scanRazorpayCaptures.mock.calls.map(([page]) => [page.until, page.offset])).toEqual([
    [end, 100], [end, 200], [end, 200],
  ]);
});

test('a fresh exact hit in the shared daily list verifies when the single-payment lookup fails', async () => {
  const at = Date.parse('2025-02-01T18:00:00+05:30') / 1000;
  razorpay.getPayment.mockRejectedValue(Object.assign(new Error('The ID provided does not exist'), { providerStatus: 400 }));
  const list = jest.fn().mockResolvedValue({ items: [{ ...payment, id: 'pay_sameamount', created_at: at }, { ...payment, created_at: at }] });
  razorpay.getInstance.mockResolvedValue({ payments: { all: list } });
  await expect(recovery.manual(payment.id, { date: '2025-02-01', verifyOnly: true }))
    .resolves.toMatchObject({ checkoutRef: details.platform_order_id, itemCount: 1 });
  expect(list).toHaveBeenCalledWith({ from: at - 18 * 3600, to: at + 6 * 3600 - 1, count: 100, skip: 0 });
  expect(ingestVerifiedOrder).not.toHaveBeenCalled();
});

test('the worker retries using the capture date and refuses IDs missing from the shared list', async () => {
  const at = new Date('2025-02-01T22:00:00Z');
  current.source_at = at;
  razorpay.getPayment.mockRejectedValue(Object.assign(new Error('The ID provided does not exist'), { providerStatus: 400 }));
  const list = jest.fn().mockResolvedValue({ items: [{ ...payment, id: 'pay_sameamount', created_at: at.getTime() / 1000 }] });
  razorpay.getInstance.mockResolvedValue({ payments: { all: list } });
  await expect(recovery.handleCapture(payment)).resolves.toMatchObject({ state: 'pending', reason: expect.stringContaining('not found on the selected Razorpay date') });
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ from: Date.parse('2025-02-02T00:00:00+05:30') / 1000 }));
  expect(ingestVerifiedOrder).not.toHaveBeenCalled();
});

test('a gateway metadata outage returns a specific case message', async () => {
  store.readCheckouts.mockResolvedValue([]);
  razorpay.getOrder.mockRejectedValue(new Error('provider unavailable'));
  await expect(recovery.manual(payment.id, { verifyOnly: true }))
    .rejects.toThrow('Razorpay confirmed the payment, but its order details could not be loaded');
});

test('recovers references when the provider puts both identifiers on the checkout itself', () => {
  expect(recovery.referencesOf({
    platform_order_id: details.platform_order_id, order_id: payment.order_id, pg_transaction_id: payment.id,
  })).toEqual({ paymentId: payment.id, gatewayOrderId: payment.order_id });
});

test('the scheduled scan queues recent completed COD orders after a missed callback', async () => {
  const now = Date.now() + 120000;
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
  const created_at = new Date(now - 600000).toISOString();
  const completed = { payment_type: 'COD', status: 'SUCCESS', created_at };
  store.enabledBrands.mockResolvedValue([{ id: 8 }]);
  shiprocket.isConfigured.mockResolvedValue(true);
  shiprocket.isCodOrder.mockImplementation((order) => order.payment_type === 'COD');
  shiprocket.listCheckoutOrders.mockResolvedValue({ result: { orders: [
    { ...completed, platform_order_id: 'unsaved-cod' },
    { ...completed, platform_order_id: 'saved-cod' },
    { ...completed, platform_order_id: 'pending-cod', status: 'PENDING' },
    { ...completed, platform_order_id: 'old-cod', created_at: new Date(now - 7200000).toISOString() },
    { ...completed, platform_order_id: 'prepaid', payment_type: 'PREPAID' },
  ] } });
  const { verifyAndIngest } = require('../../controller/customCheckoutController.js');
  verifyAndIngest.mockResolvedValue({ created: true, order_number: 'CC-1' });
  const { scanRazorpayCaptures } = require('../../services/paymentsAdminService.js');
  scanRazorpayCaptures.mockResolvedValue({ missing: [], nextOffset: null });
  store.rows.mockImplementation(async (sql) => {
    if (sql.includes('FROM prepaid_recovery_schedule')) return [{ recent_due: 1 }];
    if (sql.includes('FROM orders WHERE idempotency_key')) return [{ idempotency_key: 'cco:saved-cod' }];
    if (sql.includes('FROM prepaid_capture_cursor')) return [{ completed_through: Math.floor(now / 1000), next_offset: 0 }];
    if (sql.includes('FROM prepaid_checkout_inbox')) return [{ brand_id: 8, checkout_ref: 'unsaved-cod', attempts: 0 }];
    return [];
  });
  try {
    await expect(recovery.run()).resolves.toMatchObject({ status: 'ok' });
    expect(store.rememberCheckout.mock.calls).toEqual([[8, 'unsaved-cod'], [8, 'unsaved-cod', {}, true]]);
    expect(verifyAndIngest).toHaveBeenCalledWith(8, 'unsaved-cod');
    expect(ingestVerifiedOrder).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});
