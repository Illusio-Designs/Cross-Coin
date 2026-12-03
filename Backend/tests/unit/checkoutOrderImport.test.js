jest.mock('../../services/prepaidConfirmationService.js', () => ({ enqueue: jest.fn(), sendSoon: jest.fn() }));
jest.mock('../../services/prepaidRecoveryStore.js', () => ({
  ensureSchema: jest.fn(), claimOrder: jest.fn(async (refs) => ({ refs })), bindOrder: jest.fn(),
}));
jest.mock('../../utils/encryption.js', () => ({ phoneHash: jest.fn(() => 'fixture-phone-hash') }));
jest.mock('axios', () => ({ post: jest.fn() }), { virtual: true });
jest.mock('sequelize', () => ({ QueryTypes: {} }), { virtual: true });
jest.mock('../../config/db.js', () => ({ sequelize: { transaction: jest.fn(async (fn) => fn({})) } }));
jest.mock('../../model/associations.js', () => ({
  Product: { addHook: jest.fn() }, Category: { addHook: jest.fn() },
  ProductVariation: { findByPk: jest.fn(), decrement: jest.fn() },
  Order: { findOne: jest.fn(), findByPk: jest.fn(), create: jest.fn() }, OrderItem: { bulkCreate: jest.fn() },
  GuestUser: { findOne: jest.fn(), create: jest.fn() }, ShippingAddress: { create: jest.fn() }, Payment: { create: jest.fn(), update: jest.fn() },
}));
jest.mock('../../model/productBrandModel.js', () => ({ ProductBrand: { findOne: jest.fn() } }));
jest.mock('../../services/settingsHelper.js', () => ({ getSetting: async () => 'fixture-secret' }));
jest.mock('../../config/logging.js', () => ({ logger: { info: jest.fn(), warn: jest.fn() } }));
jest.mock('../../services/orderCreationService.js', () => ({ generateUniqueOrderNumber: jest.fn().mockResolvedValue('CC-TEST-1') }));
jest.mock('../../services/orderEvents.js', () => ({ emit: jest.fn() }));
jest.mock('../../services/cacheManager.js', () => ({ invalidate: jest.fn() }));
jest.mock('../../integration/facebookPixel.js', () => ({ sendFacebookEvent: jest.fn() }));
jest.mock('../../integration/googleAnalytics.js', () => ({ sendGAEvent: jest.fn() }));
const models = require('../../model/associations');
const { ProductBrand } = require('../../model/productBrandModel');
const { ingestCheckoutOrder, createCheckoutToken } = require('../../services/customCheckoutService');
const { signPackQuote, readPackQuote } = require('../../utils/shiprocketPackPricing');
const axios = require('axios');
const { sendFacebookEvent } = require('../../integration/facebookPixel');
const { sendGAEvent } = require('../../integration/googleAnalytics');
let scheduled, immediate;
beforeEach(() => {
  jest.clearAllMocks(); scheduled = [];
  immediate = jest.spyOn(global, 'setImmediate').mockImplementation((fn) => { scheduled.push(fn); });
  models.Order.findOne.mockResolvedValue(null);
  models.GuestUser.findOne.mockResolvedValue({ id: 9 });
  models.ShippingAddress.create.mockResolvedValue({ id: 10 });
  models.ProductVariation.findByPk.mockResolvedValue({ id: 12, productId: 4, price: '899', stock: 10, update: jest.fn() });
  ProductBrand.findOne.mockResolvedValue({ price_override: '799' });
  models.Order.create.mockImplementation(async (data) => ({ id: 1, ...data }));
});
afterEach(() => immediate.mockRestore());
const provider = (overrides = {}) => ({ status: 'SUCCESS', platform_order_id: 'provider-test-1', payment_type: 'PREPAID', payment_status: 'success',
  phone: '9999999999', shipping_address: { first_name: 'Test', last_name: 'Buyer', line1: 'Test address', city: 'Test city', state: 'Test state', pincode: '400001' },
  cart_data: { items: [{ variant_id: 12, quantity: 1 }], custom_attributes: { marketing_consent: 'true', fbp: 'test-browser', ga_client_id: 'test-client' } },
  total_amount_payable: 799, ...overrides });
test('799 site price imports against 899 base variation and schedules correctly branded purchase analytics', async () => {
  const result = await ingestCheckoutOrder(1, provider());
  expect(result.order_number).toBe('CC-TEST-1');
  expect(models.Order.create).toHaveBeenCalledWith(expect.objectContaining({ brand_id: 1, final_amount: 799, total_amount: 799 }), expect.anything());
  expect(models.OrderItem.bulkCreate).toHaveBeenCalledWith([expect.objectContaining({ price: 799, subtotal: 799 })], expect.anything());
  await Promise.all(scheduled.map((fn) => fn()));
  expect(sendFacebookEvent).toHaveBeenCalledWith('Purchase', expect.objectContaining({ brand_id: 1, final_amount: 799, fbp: 'test-browser' }));
  expect(sendGAEvent).toHaveBeenCalledWith('purchase', expect.objectContaining({ brand_id: 1, final_amount: 799, ga_client_id: 'test-client' }));
});
test('Shiprocket records the captured Razorpay references alongside the original refund reference', async () => {
  await ingestCheckoutOrder(1, provider({ payments: [
    { status: 'failed', pg_transaction_id: 'pay_failed123', amount: 799 },
    { status: 'captured', txn_id: 'shiprocket-fixture-1', pg_transaction_id: 'pay_captured123', pg_order_id: 'order_fixture123', amount: 799 },
  ] }));
  expect(models.Payment.create).toHaveBeenCalledWith(expect.objectContaining({
    transaction_id: 'shiprocket-fixture-1', razorpay_payment_id: 'pay_captured123',
    razorpay_order_id: 'order_fixture123', amount_paid: 79900,
  }), expect.anything());
});

test.each([undefined, 'pay_captured123'])('preserves the gateway order ID with verified payment %s', async (paymentId) => {
  const orderId = 'order_fixture123';
  const details = provider({ payments: [{ txn_id: 'shiprocket-fixture-1', gateway_order_id: orderId, amount: 799 }] });
  const verifiedPayment = paymentId ? { id: paymentId, order_id: orderId } : undefined;
  await ingestCheckoutOrder(1, details, verifiedPayment);

  expect(models.Payment.create).toHaveBeenCalledWith(expect.objectContaining({
    transaction_id: 'shiprocket-fixture-1', razorpay_payment_id: paymentId, razorpay_order_id: orderId,
  }), expect.anything());
});

test('a verified repeat can restore missing references on a legacy Shiprocket order', async () => {
  models.Order.findOne.mockResolvedValue({ id: 42, brand_id: 1, order_number: 'CC-TEST-42' });
  await ingestCheckoutOrder(1, provider({ payments: [
    { txn_id: 'shiprocket-fixture-1', pg_transaction_id: 'pay_captured123', pg_order_id: 'order_fixture123' },
  ] }));
  expect(models.Payment.update).toHaveBeenCalledWith({ razorpay_payment_id: 'pay_captured123' }, { transaction: expect.anything(), where: {
    order_id: 42, brand_id: 1, payment_gateway: 'CustomCheckout',
    transaction_id: 'shiprocket-fixture-1', razorpay_payment_id: null,
  } });
  expect(models.Order.create).not.toHaveBeenCalled();
  expect(models.Payment.create).not.toHaveBeenCalled();
});

test('without a site override the variation price still applies', async () => {
  ProductBrand.findOne.mockResolvedValue(null);
  await ingestCheckoutOrder(2, provider({ total_amount_payable: 899 }));
  expect(models.Order.create).toHaveBeenCalledWith(expect.objectContaining({ brand_id: 2, final_amount: 899 }), expect.anything());
});
test('signed pack prices are used for import and matched to the exact charged amount', async () => {
  const items = [{ variant_id: 12, quantity: 2, catalog_data: { price: 640.25 } }];
  const cart_data = { items, custom_attributes: { cc_pack_quote: signPackQuote(items, 1, 'fixture-secret') } };
  const body = { cart_data, shipping_charges: 50, total_discount: 20, total_amount_payable: 1310.5 };
  await expect(ingestCheckoutOrder(1, provider({ ...body, total_amount_payable: 1310.51 }))).rejects.toThrow('Amount mismatch');
  expect(models.Order.create).not.toHaveBeenCalled();
  await ingestCheckoutOrder(1, provider(body));
  expect(models.Order.create).toHaveBeenCalledWith(expect.objectContaining({ final_amount: 1310.5, total_amount: 1280.5 }), expect.anything());
  expect(models.OrderItem.bulkCreate).toHaveBeenCalledWith([expect.objectContaining({ price: 640.25, subtotal: 1280.5 })], expect.anything());
});
test('pack token signs the authoritative quote and sends the same price to Shiprocket', async () => {
  axios.post.mockResolvedValue({ data: { token: 'fixture-pack' } });
  const items = [{ variant_id: '12', quantity: 2, catalog_data: { price: 640.25 } }];
  await createCheckoutToken(1, { items, custom_attributes: { store: 'crosscoin' } }, 'https://crosscoin.in/order-confirmation', { pack: true });
  const [url, raw, options] = axios.post.mock.calls[0];
  const payload = JSON.parse(raw).cart_data;
  expect(url).toMatch(/\/access-token\/checkout$/);
  expect(options.headers['X-Api-HMAC-SHA256']).toBeTruthy();
  expect(payload.items).toEqual(items);
  expect(readPackQuote(payload.custom_attributes.cc_pack_quote, items, 1, 'fixture-secret').get('12').paise).toBe(64025);
});
test('fractional unit pack price survives token creation and imports against the exact subtotal', async () => {
  axios.post.mockResolvedValue({ data: { token: 'fixture-pack' } });
  const items = [{ variant_id: '12', quantity: 3, catalog_data: { price: 499 / 3 } }];
  await createCheckoutToken(1, { items }, 'https://crosscoin.in/order-confirmation', { pack: true });
  const { cart_data } = JSON.parse(axios.post.mock.calls[0][1]);
  expect(cart_data.items[0].catalog_data.price).toBe(499 / 3);
  await expect(ingestCheckoutOrder(1, provider({ cart_data, total_amount_payable: 498.99 }))).rejects.toThrow('Amount mismatch');
  expect(models.Order.create).not.toHaveBeenCalled();
  await ingestCheckoutOrder(1, provider({ cart_data, total_amount_payable: 499 }));
  expect(models.Order.create).toHaveBeenCalledWith(expect.objectContaining({ final_amount: 499, total_amount: 499 }), expect.anything());
  expect(models.OrderItem.bulkCreate).toHaveBeenCalledWith([
    expect.objectContaining({ quantity: 2, price: 166.33, subtotal: 332.66 }),
    expect.objectContaining({ quantity: 1, price: 166.34, subtotal: 166.34 }),
  ], expect.anything());
});
test('incorrect provider total is rejected and never saved or tracked', async () => {
  await expect(ingestCheckoutOrder(1, provider({ total_amount_payable: 499 }))).rejects.toThrow('Amount mismatch');
  expect(models.Order.create).not.toHaveBeenCalled(); expect(scheduled).toHaveLength(0);
});
test('duplicate confirmation returns existing order without duplicating items, stock or Purchase', async () => {
  models.Order.findOne.mockResolvedValue({ order_number: 'CC-EXISTING', brand_id: 1 });
  expect(await ingestCheckoutOrder(1, provider())).toEqual({ created: false, order_number: 'CC-EXISTING' });
  expect(models.Order.create).not.toHaveBeenCalled(); expect(models.ProductVariation.decrement).not.toHaveBeenCalled(); expect(scheduled).toHaveLength(0);
});

test('unpaid prepaid return does not create an order, change stock or send Purchase', async () => {
  expect(await ingestCheckoutOrder(1, provider({ payment_status: 'pending' }))).toEqual({ skipped: 'awaiting_payment' });
  expect(models.Order.create).not.toHaveBeenCalled(); expect(models.ProductVariation.decrement).not.toHaveBeenCalled(); expect(scheduled).toHaveLength(0);
});
test('phone-only buyer uses encrypted lookup hash and an internal valid email', async () => {
  models.GuestUser.findOne.mockResolvedValue(null); models.GuestUser.create.mockResolvedValue({ id: 9 });
  await ingestCheckoutOrder(1, provider());
  expect(models.GuestUser.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { phoneHashValue: 'fixture-phone-hash' } }));
  expect(models.GuestUser.create).toHaveBeenCalledWith(expect.objectContaining({ email: expect.stringMatching(/^checkout-[a-f0-9]+@guest\.invalid$/) }), expect.anything());
  expect(models.Payment.create).toHaveBeenCalledWith(expect.objectContaining({ status: 'successful', brand_id: 1 }), expect.anything());
});
test('payment ledger failure rejects the transaction and schedules no success events', async () => {
  models.Payment.create.mockRejectedValueOnce(new Error('ledger unavailable'));
  await expect(ingestCheckoutOrder(1, provider())).rejects.toThrow('ledger unavailable');
  expect(scheduled).toHaveLength(0);
});
test('racing callback acknowledges winner after unique-key rollback', async () => {
  models.Order.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce({ order_number: 'CC-WINNER', brand_id: 1 });
  models.Order.create.mockRejectedValueOnce(Object.assign(new Error('duplicate'), { name: 'SequelizeUniqueConstraintError' }));
  expect(await ingestCheckoutOrder(1, provider())).toEqual({ created: false, order_number: 'CC-WINNER' });
  expect(scheduled).toHaveLength(0);
});
test('existing provider ID from another store never leaks an order number', async () => {
  models.Order.findOne.mockResolvedValue({ order_number: 'OTHER-ORDER', brand_id: 2 });
  await expect(ingestCheckoutOrder(1, provider())).rejects.toThrow('different store');
  expect(models.Order.create).not.toHaveBeenCalled();
});
test('Meta failure cannot suppress the GA4 Purchase', async () => {
  sendFacebookEvent.mockRejectedValueOnce(new Error('Meta unavailable'));
  await ingestCheckoutOrder(1, provider());
  for (const run of scheduled) await run();
  expect(sendGAEvent).toHaveBeenCalledWith('purchase', expect.objectContaining({ order_number: 'CC-TEST-1', brand_id: 1 }));
});
test('COD saves an unpaid order awaiting address confirmation, with linked payment ledger', async () => {
  await ingestCheckoutOrder(1, provider({payment_type:'COD',payment_status:'pending'}));
  expect(models.Order.create).toHaveBeenCalledWith(expect.objectContaining({payment_type:'cod',payment_status:'pending',status:'awaiting_confirmation',cod_address_confirmed:false}),expect.anything());
  expect(models.Payment.create).toHaveBeenCalledWith(expect.objectContaining({guest_user_id:9,payment_type:'cod',status:'pending'}),expect.anything());
});

test('a paid order with insufficient stock reaches the admin without negative inventory', async () => {
  const variation = { id: 12, productId: 4, price: '899', stock: 1, update: jest.fn() };
  models.ProductVariation.findByPk.mockResolvedValue(variation);
  const checkout = provider({ total_amount_payable: 1598 });
  checkout.cart_data.items[0].quantity = 2;
  await ingestCheckoutOrder(1, checkout);
  expect(variation.update).toHaveBeenCalledWith({ stock: 0 }, expect.anything());
  expect(models.Order.create).toHaveBeenCalledWith(expect.objectContaining({ status: 'exception', payment_status: 'paid' }), expect.anything());
  expect(models.OrderItem.bulkCreate).toHaveBeenCalledWith(
    [expect.objectContaining({ quantity: 2, stock_deducted_quantity: 1 })], expect.anything(),
  );
});

test('a standard checkout keeps the signed start price when the price changes before import', async () => {
  const checkout = provider();
  checkout.cart_data.custom_attributes.cc_checkout_quote = signPackQuote(
    [{ variant_id: '12', quantity: 1, catalog_data: { price: 799 } }], 1, 'fixture-secret',
  );
  ProductBrand.findOne.mockResolvedValue({ price_override: '999' });
  await ingestCheckoutOrder(1, checkout);
  expect(models.Order.create).toHaveBeenCalledWith(expect.objectContaining({ final_amount: 799, payment_status: 'paid' }), expect.anything());
});

test('a different checkout reference for the same captured payment returns the existing order without side effects', async () => {
  const store = require('../../services/prepaidRecoveryStore.js');
  store.claimOrder.mockResolvedValueOnce({ refs: ['pay_captured123'], orderId: 42 });
  models.Order.findByPk.mockResolvedValueOnce({ id: 42, brand_id: 1, order_number: 'CC-TEST-42' });
  const result = await ingestCheckoutOrder(1, provider({ payments: [{ pg_transaction_id: 'pay_captured123' }] }));
  expect(result).toEqual({ created: false, order_id: 42, order_number: 'CC-TEST-42' });
  expect(store.claimOrder).toHaveBeenCalledWith(['pay_captured123'], expect.anything());
  expect(models.Order.create).not.toHaveBeenCalled();
  expect(models.Payment.create).not.toHaveBeenCalled();
  expect(scheduled).toHaveLength(0);
});

test.each(['upi', 'card'])('recovery preserves original prices and the verified %s payment method', async (method) => {
  const payment = { id: 'pay_captured123', order_id: 'order_fixture123', amount: 69910, method };
  const item = { variant_id: 12, quantity: 1, catalog_data: { price: 699.10 } };
  await ingestCheckoutOrder(1, provider({ status: 'PENDING', payment_status: 'pending',
    cart_data: { items: [item] }, total_amount_payable: 699.10,
    payments: [{ payment_method: 'online' }] }), payment, { recovery: true });
  expect(models.OrderItem.bulkCreate).toHaveBeenCalledWith([expect.objectContaining({ price: 699.1 })], expect.anything());
  expect(models.Order.create).toHaveBeenCalledWith(expect.objectContaining({ payment_status: 'paid', status: 'confirmed' }), expect.anything());
  expect(models.Payment.create).toHaveBeenCalledWith(expect.objectContaining({ amount_paid: 69910, status: 'successful',
    razorpay_payment_id: payment.id, razorpay_order_id: payment.order_id,
    notes: expect.stringContaining(`method ${method}`) }), expect.anything());
  await Promise.all(scheduled.map((fn) => fn()));
  expect(sendFacebookEvent).toHaveBeenCalledTimes(1);
});

test('a pending confirmation can return the order already created by Razorpay', async () => {
  models.Order.findOne.mockResolvedValue({ order_number: 'CC-EXISTING', brand_id: 1 });
  const result = await ingestCheckoutOrder(1, provider({ status: 'PENDING', payment_status: 'pending' }));
  expect(result).toEqual({ created: false, order_number: 'CC-EXISTING' });
  expect(models.Order.create).not.toHaveBeenCalled();
  expect(scheduled).toHaveLength(0);
});

test('recovery never substitutes the current catalogue price for a missing original price', async () => {
  await expect(ingestCheckoutOrder(1, provider(), { id: 'pay_captured123', amount: 79900 }, { recovery: true }))
    .rejects.toThrow('missing an original item price');
  expect(models.Order.create).not.toHaveBeenCalled();
});
