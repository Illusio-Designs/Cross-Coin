jest.mock('../../services/prepaidRecoveryStore.js', () => ({ rememberCheckout: jest.fn(), validPaymentId: (id) => /^pay_/.test(id || '') }));
jest.mock('../../services/prepaidOrderRecovery.js', () => ({
  ...jest.requireActual('../../services/prepaidOrderRecovery.js'), resumeCaptureForCheckout: jest.fn(),
}));
jest.mock('../../model/associations.js', () => ({ Product: {}, Category: {}, Brand: {} }));
jest.mock('../../services/settingsHelper.js', () => ({}));
jest.mock('../../config/logging.js', () => ({ logger: { error: jest.fn(), warn: jest.fn() } }));
jest.mock('../../services/customCheckoutService.js', () => ({ findSavedCheckout: jest.fn(), fetchCheckoutOrder: jest.fn(), ingestCheckoutOrder: jest.fn(), purchasePayload: jest.fn(), parseAttrs: (attrs) => attrs || {}, isCodOrder: (order) => order.payment_method === 'COD' }));
jest.mock('../../integration/facebookPixel.js', () => ({ buyerMatchKeys: jest.fn(() => ({})), sendFacebookEvent: jest.fn() }));
const svc = require('../../services/customCheckoutService');
const { confirmReturn, confirmCheckout, verifyAndIngest, orderWebhook } = require('../../controller/customCheckoutController');
let immediate;
let browserCheckout = 0;
beforeEach(() => {
  browserCheckout++;
  jest.clearAllMocks(); immediate = jest.spyOn(global, 'setImmediate').mockImplementation(() => {});
  svc.findSavedCheckout.mockReset().mockResolvedValue(null);
  svc.fetchCheckoutOrder.mockResolvedValue({ result: { status:'SUCCESS', cart_data: { items:[{variant_id:12,quantity:1}] } } });
  svc.ingestCheckoutOrder.mockResolvedValue({order_number:'ORDER-1'});
  svc.purchasePayload.mockResolvedValue({ final_amount:799,items:[{product_id:4,quantity:1}],brand_id:1 });
});
afterEach(()=>immediate.mockRestore());
const req=(oid = `browser-fixture-${browserCheckout}`)=>({brandId:1,body:{oid},headers:{}});
const res=()=>{const r={json:jest.fn(),status:jest.fn()};r.status.mockReturnValue(r);return r;};
test('valid confirmation returns saved internal order and contents',async()=>{
 const r=res();await confirmReturn(req(),r);expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ok:true,order_number:'ORDER-1',value:799,items:[{id:'4',quantity:1}]}));
});
test('unpaid checkout remains pending and is not reported as an order',async()=>{
 svc.ingestCheckoutOrder.mockResolvedValue({skipped:'awaiting_payment'});const r=res();await confirmReturn(req(),r);expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ok:false,skipped:'awaiting_payment'}));expect(svc.purchasePayload).not.toHaveBeenCalled();
});
test('a committed order still confirms when optional conversion metadata is unavailable',async()=>{
 svc.purchasePayload.mockResolvedValue(null);
 const r=res();await confirmReturn(req(),r);
 expect(r.json).toHaveBeenCalledWith({ok:true,order_number:'ORDER-1',conversion_ready:false});
});

test('a saved order confirms after a restart without asking Shiprocket for it again', async () => {
  svc.findSavedCheckout.mockResolvedValueOnce({ order_number: 'SAVED-ORDER', created: false });
  const response = res();
  const request = req();
  await confirmReturn(request, response);
  expect(svc.fetchCheckoutOrder).not.toHaveBeenCalled();
  expect(require('../../services/prepaidRecoveryStore.js').rememberCheckout)
    .toHaveBeenCalledWith(1, request.body.oid, undefined, true);
  expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ ok: true, order_number: 'SAVED-ORDER' }));
});

test('a saved checkout confirms while closing the inbox entry is still pending', async () => {
  const { rememberCheckout } = require('../../services/prepaidRecoveryStore.js');
  let closeInbox;
  rememberCheckout.mockImplementationOnce(() => new Promise(resolve => { closeInbox = resolve; }));
  svc.findSavedCheckout.mockResolvedValueOnce({ order_number: 'SAVED-ORDER', created: false });
  const response = res();
  try {
    await confirmReturn(req(), response);
    expect(rememberCheckout).toHaveBeenCalled();
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ ok: true, order_number: 'SAVED-ORDER' }));
    expect(svc.fetchCheckoutOrder).not.toHaveBeenCalled();
  } finally {
    closeInbox?.();
  }
});

test('provider verification failure never imports or returns a success',async()=>{
 svc.fetchCheckoutOrder.mockRejectedValue(Error('unavailable'));const r=res();await confirmReturn(req(),r);expect(svc.ingestCheckoutOrder).not.toHaveBeenCalled();expect(r.status).toHaveBeenCalledWith(401);expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ok:false}));
});

test.each([{ payment_status: 'pending' }, { payment_status: 'success', payment_method: 'COD' }])(
  'scheduled recovery skips an order whose details do not confirm a prepaid payment',
  async (payment) => {
    svc.fetchCheckoutOrder.mockResolvedValue({ result: { platform_order_id: 'provider-1', ...payment } });
    await expect(verifyAndIngest(1, 'provider-1', null, { prepaidOnly: true })).resolves.toEqual({ skipped: 'not_confirmed_prepaid' });
    expect(svc.ingestCheckoutOrder).not.toHaveBeenCalled();
  },
);

test('scheduled recovery rejects details for a different order ID', async () => {
  svc.fetchCheckoutOrder.mockResolvedValue({ result: { platform_order_id: 'provider-2', payment_status: 'success' } });
  await expect(verifyAndIngest(1, 'provider-1', null, { prepaidOnly: true })).rejects.toThrow('different order reference');
  expect(svc.ingestCheckoutOrder).not.toHaveBeenCalled();
});

test('an authenticated callback saves the checkout reference before a provider outage is returned', async () => {
  const { rememberCheckout } = require('../../services/prepaidRecoveryStore.js');
  svc.fetchCheckoutOrder.mockRejectedValue(Error('unavailable'));
  const response = res();
  await orderWebhook({ brandId: 1, body: { order_id: 'provider-1' } }, response);

  expect(rememberCheckout).toHaveBeenCalledWith(1, 'provider-1', { paymentId: null, gatewayOrderId: null });
  expect(rememberCheckout.mock.invocationCallOrder[0]).toBeLessThan(svc.fetchCheckoutOrder.mock.invocationCallOrder[0]);
  expect(response.status).toHaveBeenCalledWith(401);
});

test('a checkout callback supplies original details to an earlier Razorpay capture', async () => {
  const { resumeCaptureForCheckout } = require('../../services/prepaidOrderRecovery.js');
  const details = { platform_order_id: 'provider-1', payment_status: 'pending', status: 'PENDING',
    pg_order_id: 'order_fixture123', cart_data: { items: [{ variant_id: 12, quantity: 1 }] } };
  svc.fetchCheckoutOrder.mockResolvedValue({ result: details });
  resumeCaptureForCheckout.mockResolvedValueOnce({ state: 'recovered', order: { order_number: 'ORDER-1', brand_id: 1 } });
  const response = res();
  svc.ingestCheckoutOrder.mockResolvedValue({ skipped: 'awaiting_payment' });
  await confirmReturn(req('provider-1'), response);
  expect(resumeCaptureForCheckout).toHaveBeenCalledWith(1, 'provider-1', details,
    { paymentId: null, gatewayOrderId: 'order_fixture123' });
  expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ ok: true, order_number: 'ORDER-1' }));
  expect(svc.ingestCheckoutOrder).toHaveBeenCalledTimes(1);
});

test('a signed successful checkout imports directly even if the recovery worker holds the capture', async () => {
  const { resumeCaptureForCheckout } = require('../../services/prepaidOrderRecovery.js');
  const { rememberCheckout } = require('../../services/prepaidRecoveryStore.js');
  svc.fetchCheckoutOrder.mockResolvedValue({ result: {
    platform_order_id: 'provider-paid-confirmed', status: 'SUCCESS', payment_status: 'success',
    pg_transaction_id: 'pay_fixture123', cart_data: { items: [{ variant_id: 12, quantity: 1 }] },
  } });
  await expect(confirmCheckout(1, 'provider-paid-confirmed')).resolves.toEqual({ order_number: 'ORDER-1' });
  expect(resumeCaptureForCheckout).not.toHaveBeenCalled();
  expect(rememberCheckout).toHaveBeenNthCalledWith(1, 1, 'provider-paid-confirmed', {
    paymentId: 'pay_fixture123', gatewayOrderId: null,
  });
  expect(rememberCheckout).toHaveBeenLastCalledWith(1, 'provider-paid-confirmed', undefined, true);
});

test('the Shiprocket webhook saves a paid order without any storefront confirmation request', async () => {
  const details = { platform_order_id: 'provider-webhook', status: 'SUCCESS', payment_status: 'success',
    cart_data: { items: [{ variant_id: 12, quantity: 1 }] } };
  svc.fetchCheckoutOrder.mockResolvedValue({ result: details });
  svc.ingestCheckoutOrder.mockResolvedValue({ created: true, order_number: 'ORDER-1' });
  const response = res();

  await orderWebhook({ brandId: 1, body: { platform_order_id: 'provider-webhook' } }, response);

  expect(svc.ingestCheckoutOrder).toHaveBeenCalledWith(1, details, undefined, { recovery: false });
  expect(response.json).toHaveBeenCalledWith({ ok: true, created: true, order_number: 'ORDER-1' });
  expect(svc.purchasePayload).not.toHaveBeenCalled();

  const browser = res();
  await confirmReturn(req('provider-webhook'), browser);
  expect(browser.json).toHaveBeenCalledWith(expect.objectContaining({ ok: true, order_number: 'ORDER-1' }));
  expect(svc.fetchCheckoutOrder).toHaveBeenCalledTimes(1);
});

test('a slow provider returns pending promptly and an overlapping retry shares the original check', async () => {
  jest.useFakeTimers({ doNotFake: ['setImmediate'] });
  try {
    let finishProvider;
    svc.fetchCheckoutOrder.mockImplementationOnce(() => new Promise((resolve) => { finishProvider = resolve; }));
    const request = req();
    const firstResponse = res();
    const slow = confirmReturn(request, firstResponse);
    await jest.advanceTimersByTimeAsync(2500);
    await slow;
    expect(firstResponse.status).toHaveBeenCalledWith(202);
    expect(firstResponse.json).toHaveBeenCalledWith(expect.objectContaining({ ok: false, code: 'CHECKOUT_CONFIRMATION_PENDING' }));
    expect(svc.ingestCheckoutOrder).not.toHaveBeenCalled();

    const retry = res();
    const waiting = confirmReturn(request, retry);
    finishProvider({ result: { status: 'SUCCESS', cart_data: { items: [{ variant_id: 12, quantity: 1 }] } } });
    await waiting;
    expect(svc.fetchCheckoutOrder).toHaveBeenCalledTimes(1);
    expect(svc.ingestCheckoutOrder).toHaveBeenCalledTimes(1);
    expect(retry.json).toHaveBeenCalledWith(expect.objectContaining({ ok: true, order_number: 'ORDER-1' }));
  } finally {
    jest.useRealTimers();
  }
});

test('a COD callback stays queued when Shiprocket details are temporarily unavailable', async () => {
  const { rememberCheckout } = require('../../services/prepaidRecoveryStore.js');
  svc.fetchCheckoutOrder.mockRejectedValueOnce(new Error('temporarily unavailable'));
  const response = res();
  await orderWebhook({ brandId: 1, body: { platform_order_id: 'cod-unavailable', payment_method: 'COD' } }, response);
  expect(rememberCheckout).toHaveBeenCalledWith(1, 'cod-unavailable', undefined);
  expect(rememberCheckout.mock.invocationCallOrder[0]).toBeLessThan(svc.fetchCheckoutOrder.mock.invocationCallOrder[0]);
  expect(svc.ingestCheckoutOrder).not.toHaveBeenCalled();
});

test('verified pending COD is recoverable and does not invoke Razorpay', async () => {
  const { rememberCheckout } = require('../../services/prepaidRecoveryStore.js');
  const { resumeCaptureForCheckout } = require('../../services/prepaidOrderRecovery.js');
  svc.fetchCheckoutOrder.mockResolvedValue({ result: {
    platform_order_id: 'pending-cod', status: 'PENDING', payment_method: 'COD',
    cart_data: { items: [{ variant_id: 12, quantity: 1 }] },
  } });
  svc.ingestCheckoutOrder.mockResolvedValue({ skipped: 'status_PENDING' });
  const response = res();
  await confirmReturn(req('pending-cod'), response);
  expect(response.status).toHaveBeenCalledWith(202);
  expect(rememberCheckout).toHaveBeenCalledTimes(1);
  expect(rememberCheckout).toHaveBeenCalledWith(1, 'pending-cod', undefined);
  expect(resumeCaptureForCheckout).not.toHaveBeenCalled();
});
