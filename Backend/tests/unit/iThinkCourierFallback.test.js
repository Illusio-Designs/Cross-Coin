jest.mock('../../services/iThinkPincodePriority.js', () => ({ getCourierPriority: jest.fn().mockResolvedValue(null) }));
jest.mock('../../services/settingsHelper.js', () => ({
  getSetting: jest.fn(async (_brand, key, fallback) => ({
    ITHINK_WAREHOUSE_PINCODE: '363641',
    ITHINK_PICKUP_ADDRESS_ID: '42',
    COURIER_EXCLUDE: 'dtdc',
  }[key] ?? fallback)),
  clearCache: jest.fn(),
}));
jest.mock('../../config/logging.js', () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../services/integrationQueue.js', () => ({ registerProcessor: jest.fn(), enqueue: jest.fn() }));
jest.mock('../../services/jobRunService.js', () => ({ acquireLock: jest.fn(async () => ({})), releaseLock: jest.fn() }));
jest.mock('../../services/pickupScheduleService.js', () => ({ shouldHoldForPickup: jest.fn(async () => null) }));

const shipping = require('../../controller/orderShippingController.js');
const { IThinkService } = require('../../services/iThinkService.js');
const order = {
  id: 101,
  order_number: 'ORDER-TEST',
  payment_type: 'cod',
  final_amount: 499,
  OrderItems: [{ quantity: 1 }],
  ShippingAddress: { pincode: '422010' },
};
const rejected = { success: false, courierRejected: true, error: 'Route rejected by carrier' };
const amazonNoService = 'Amazon Logistics Error : No shipping services available for recipient address. Please verify address or contact support. (A-306)';
const matrix = {
  data: {
    422010: {
      Xpressbees: { mode: 'Surface', pickup: 'Y', cod: 'Y', prepaid: 'Y' },
      Delhivery: {
        Surface: { cod: 'Y', prepaid: 'Y', pickup: 'N' },
        Air: { cod: 'Y', prepaid: 'Y' },
      },
      BlueDart: { mode: 'Surface', cod: 'N', prepaid: 'Y' },
      DTDC: { mode: 'Surface', cod: 'Y', prepaid: 'Y' },
    },
  },
};

const pickupMatrix = {
  data: {
    363641: {
      Delhivery: { pickup: 'Y' },
      BlueDart: { pickup: 'N' },
      Xpressbees: { pickup: 'Y' },
    },
  },
};

function providerWith(rates = [], reply = matrix, pickup = pickupMatrix) {
  return {
    getAvailableCouriers: jest.fn().mockResolvedValue(rates),
    checkServiceability: jest.fn(async (_source, pin) => pin === '363641' ? pickup : reply),
  };
}

afterEach(() => jest.restoreAllMocks());

test('checks the route before keeping a serviceable manual selection', async () => {
  const provider = providerWith();
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder').mockResolvedValue({
    success: true, courier: 'iThink assigned courier', waybill: 'AWB1',
  });
  await expect(shipping.autoSelectCourierWithFallback(order, provider, null, {
    logistics: 'Delhivery', s_type: 'Surface',
  })).resolves.toMatchObject({ success: true, courier: 'iThink assigned courier' });
  expect(book).toHaveBeenCalledWith(order, null, provider, 'ithink', 'delhivery', 'surface');
  expect(provider.getAvailableCouriers).toHaveBeenCalledTimes(1);
  expect(provider.checkServiceability).toHaveBeenCalledTimes(2);
});

test('checks both pincodes and books a matrix courier when the selected courier is rejected', async () => {
  const provider = providerWith([{ logistics: 'Xpressbees', service_type: 'Surface', cod: 'Y', rate: 81 }]);
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder')
    .mockResolvedValueOnce(rejected)
    .mockResolvedValueOnce(rejected)
    .mockResolvedValueOnce({ success: true, courier: 'Delhivery Air', waybill: 'AWB2' });
  const result = await shipping.autoSelectCourierWithFallback(order, provider, null, {
    logistics: 'Xpressbees', s_type: 'Surface',
  });
  expect(provider.getAvailableCouriers).toHaveBeenCalledWith(expect.objectContaining({
    sourcePincode: '363641', destinationPincode: '422010', paymentMode: 'COD',
  }));
  expect(provider.checkServiceability).toHaveBeenCalledWith('363641', '422010');
  expect(provider.checkServiceability).toHaveBeenCalledWith('363641', '363641');
  expect(book.mock.calls.map((call) => call.slice(-2))).toEqual([
    ['xpressbees', 'surface'], ['delhivery', 'surface'], ['delhivery', 'air'],
  ]);
  expect(result).toMatchObject({ success: true, courier: 'Delhivery Air', result: { waybill: 'AWB2' } });
});

test('uses the next eligible courier when a selected Amazon service rejects a prepaid address with A-306', async () => {
  const delivery = { data: { 422010: {
    Amazon: { mode: 'Surface', prepaid: 'Y' },
    Xpressbees: { mode: 'Surface', prepaid: 'Y' },
  } } };
  const pickup = { data: { 363641: { Amazon: { pickup: 'Y' }, Xpressbees: { pickup: 'Y' } } } };
  const provider = Object.assign(new IThinkService(), providerWith([], delivery, pickup));
  jest.spyOn(provider, 'initialize').mockResolvedValue(undefined);
  jest.spyOn(provider, 'validateOrderData').mockImplementation(() => {});
  jest.spyOn(provider, 'formatOrderDataForIThink').mockReturnValue({ data: { shipments: [{ pin: '422010' }] } });
  jest.spyOn(console, 'error').mockImplementation(() => {});
  provider.axiosInstance = { post: jest.fn()
    .mockResolvedValueOnce({ status: 200, data: { status: 'error', data: { 1: { status: 'error', remark: amazonNoService } } } })
    .mockResolvedValueOnce({ status: 200, data: { status: 'success', data: { 1: { status: 'success', waybill: '1234567890' } } } }) };
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder').mockImplementation(
    (candidate, _transaction, service, _providerName, logistics, s_type) => service.createForwardOrder({
      orderId: candidate.order_number, customer_PinCode: candidate.ShippingAddress.pincode, logistics, s_type,
    }),
  );

  const result = await shipping.autoSelectCourierWithFallback({ ...order, payment_type: 'prepaid' }, provider, null, { logistics: 'amazon' });

  expect(result).toMatchObject({ success: true, result: { waybill: '1234567890' }, selection: { courier: 'xpressbees/surface' } });
  expect(book.mock.calls.map((call) => call.slice(-2))).toEqual([['amazon', 'surface'], ['xpressbees', 'surface']]);
});

test('checks the matrix when the rate endpoint lists carriers that cannot carry this payment mode', async () => {
  const provider = providerWith([{ logistics: 'BlueDart', service_type: 'Surface', cod: 'N', prepaid: 'Y', rate: 81 }]);
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder').mockResolvedValue({ success: true, waybill: 'AWB3' });
  await expect(shipping.autoSelectCourierWithFallback(order, provider)).resolves.toMatchObject({ success: true });
  expect(book).toHaveBeenCalledTimes(1);
  expect(book).toHaveBeenCalledWith(order, null, provider, 'ithink', 'delhivery', 'surface');
});

test('tries eligible Delhivery before a cheaper courier in automatic booking', async () => {
  const provider = providerWith([
    { logistics: 'Delhivery', service_type: 'Surface', cod: 'Y', rate: 108 },
    { logistics: 'Xpressbees', service_type: 'Surface', cod: 'Y', rate: 79 },
  ]);
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder').mockResolvedValue({ success: true, waybill: 'AWB-CHEAP' });
  const result = await shipping.autoSelectCourierWithFallback(order, provider);
  expect(book).toHaveBeenCalledTimes(1);
  expect(book).toHaveBeenCalledWith(order, null, provider, 'ithink', 'delhivery', 'surface');
  expect(result.selection).toMatchObject({ courier: 'delhivery/surface', paymentMode: 'COD', deliveryPincode: '422010' });
});

test('never books a COD order when delivery couriers only support prepaid', async () => {
  const provider = providerWith([
    { logistics: 'Delhivery', service_type: 'Surface', cod: 'N', prepaid: 'Y', rate: 60 },
  ], { data: { 422010: { Delhivery: { cod: 'N', prepaid: 'Y' } } } });
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder');
  const result = await shipping.autoSelectCourierWithFallback(order, provider);
  expect(result).toMatchObject({ success: false, permanent: true, notServiceable: true });
  expect(book).not.toHaveBeenCalled();
});

test('uses prepaid availability for a prepaid order', async () => {
  const provider = providerWith([], { data: { 422010: {
    Delhivery: { mode: 'Surface', cod: 'Y', prepaid: 'N' },
    Xpressbees: { mode: 'Surface', cod: 'N', prepaid: 'Y' },
  } } });
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder').mockResolvedValue({ success: true, waybill: 'AWB-PAID' });
  const result = await shipping.autoSelectCourierWithFallback({ ...order, payment_type: 'prepaid' }, provider);
  expect(book).toHaveBeenCalledWith(expect.objectContaining({ payment_type: 'prepaid' }), null, provider, 'ithink', 'xpressbees', 'surface');
  expect(result.selection.paymentMode).toBe('Prepaid');
});

test('stops on an uncertain booking rather than asking another courier to create a second shipment', async () => {
  const provider = providerWith();
  const result = { success: false, requiresReview: true, error: 'AWB unconfirmed' };
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder').mockResolvedValue(result);
  await expect(shipping.autoSelectCourierWithFallback(order, provider, null, { logistics: 'Xpressbees' })).resolves.toEqual(result);
  expect(book).toHaveBeenCalledTimes(1);
  expect(provider.getAvailableCouriers).toHaveBeenCalledTimes(1);
  expect(provider.checkServiceability).toHaveBeenCalledTimes(2);
});

test('prechecks both carriers and tries Shadowfax only after Delhivery rejects the route', async () => {
  const provider = providerWith([
    { logistics: 'Shadowfax', service_type: 'Surface', cod: 'Y', rate: 66 },
  ]);
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder')
    .mockImplementationOnce(async () => {
      expect(provider.getAvailableCouriers).toHaveBeenCalledTimes(1);
      expect(provider.checkServiceability).toHaveBeenCalledTimes(2);
      return rejected;
    })
    .mockResolvedValueOnce({ success: true, waybill: 'AWB-SHADOWFAX1' });
  await expect(shipping.autoSelectCourierWithFallback(order, provider))
    .resolves.toMatchObject({ success: true, selection: { courier: 'shadowfax/surface' }, result: { waybill: 'AWB-SHADOWFAX1' } });
  expect(book.mock.calls.map(call => call.slice(4, 6))).toEqual([
    ['delhivery', 'surface'], ['shadowfax', 'surface'],
  ]);
});

test('an unavailable matrix is retryable and names both ends of the route', async () => {
  await expect(shipping.autoSelectCourierWithFallback(order, providerWith([], { message: 'Temporarily unavailable' })))
    .resolves.toMatchObject({ success: false, permanent: false, error: expect.stringContaining('pickup 363641 → delivery 422010 (COD)') });
});

test('a booking rejection containing the pickup pincode labels the destination correctly', async () => {
  const provider = new IThinkService();
  jest.spyOn(provider, 'initialize').mockResolvedValue(undefined);
  jest.spyOn(provider, 'validateOrderData').mockImplementation(() => {});
  jest.spyOn(provider, 'formatOrderDataForIThink').mockReturnValue({ data: { shipments: [{ pin: '422010' }] } });
  jest.spyOn(console, 'error').mockImplementation(() => {});
  provider.axiosInstance = { post: jest.fn().mockResolvedValue({
    status: 200,
    data: { status: 'error', data: { 1: { status: 'error', remark: 'Pincode 363641 not serviceable' } } },
  }) };
  await expect(provider.createForwardOrder({ orderId: 'ORDER-TEST', logistics: 'xpressbees', customer_PinCode: '422010' }))
    .resolves.toMatchObject({ success: false, courierRejected: true, message: 'Delivery pincode 422010 is not serviceable by xpressbees.' });
});

test('a definite Delhivery 3 pincode rejection names the courier service and delivery pincode', async () => {
  const provider = new IThinkService();
  jest.spyOn(provider, 'initialize').mockResolvedValue(undefined);
  jest.spyOn(provider, 'validateOrderData').mockImplementation(() => {});
  jest.spyOn(provider, 'formatOrderDataForIThink').mockReturnValue({ data: { shipments: [{ pin: '313027' }] } });
  jest.spyOn(console, 'error').mockImplementation(() => {});
  provider.axiosInstance = { post: jest.fn().mockResolvedValue({
    status: 200,
    data: { status: 'error', data: { 1: { status: 'error', remark: '313027 is non serviceable pincode' } } },
  }) };
  await expect(provider.createForwardOrder({ orderId: 'ORDER-TEST', logistics: 'Delhivery', s_type: '3', customer_PinCode: '313027' }))
    .resolves.toMatchObject({ success: false, courierRejected: true, requiresReview: false,
      message: 'Delivery pincode 313027 is not serviceable by Delhivery 3.' });
});

test('an accepted response without an AWB is flagged for review', async () => {
  const provider = new IThinkService();
  jest.spyOn(provider, 'initialize').mockResolvedValue(undefined);
  jest.spyOn(provider, 'validateOrderData').mockImplementation(() => {});
  jest.spyOn(provider, 'formatOrderDataForIThink').mockReturnValue({ data: { shipments: [{ pin: '422010' }] } });
  jest.spyOn(console, 'error').mockImplementation(() => {});
  provider.axiosInstance = { post: jest.fn().mockResolvedValue({
    status: 200,
    data: { status: 'success', data: { 1: { status: 'success' } } },
  }) };
  await expect(provider.createForwardOrder({ orderId: 'ORDER-TEST', logistics: 'xpressbees', customer_PinCode: '422010' }))
    .resolves.toMatchObject({ success: false, courierRejected: false, requiresReview: true });
});

test.each([
  { shipment: { order: 'ORDER-TEST', awb_no: '1234567890', latest_courier_status: 'Manifested' }, confirmed: true },
  { shipment: { order: 'OTHER-ORDER', awb_no: '1234567890', latest_courier_status: 'Manifested' }, confirmed: false },
  { shipment: { order: 'ORDER-TEST', awb_no: '1234567890', latest_courier_status: 'Cancelled' }, confirmed: false },
  { shipment: null, confirmed: false },
])('looks up an unconfirmed booking by its exact order number ($confirmed)', async ({ shipment, confirmed }) => {
  const provider = new IThinkService();
  jest.spyOn(provider, 'initialize').mockResolvedValue(undefined);
  jest.spyOn(provider, 'validateOrderData').mockImplementation(() => {});
  jest.spyOn(provider, 'formatOrderDataForIThink').mockReturnValue({ data: { shipments: [{ order_date: '01-12-2026 15:00:00' }] } });
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const post = jest.fn().mockResolvedValueOnce({
    status: 200,
    data: { status: 'error', data: { 1: { status: 'error', remark: 'Pincode not serviceable. Shipment might have been partially saved.' } } },
  }).mockResolvedValueOnce({ data: { status: 'success', data: shipment ? { 1234567890: shipment } : {} } });
  provider.axiosInstance = { post };

  const result = await provider.createForwardOrder({ orderId: 'ORDER-TEST', logistics: 'delhivery' });
  expect(post).toHaveBeenNthCalledWith(2, '/api_v3/order/get_details.json', {
    data: expect.objectContaining({ order_no: 'ORDER-TEST', awb_number_list: '', start_date: '2026-12-01', end_date: '2026-12-01' }),
  }, { timeout: 8000 });
  expect(result).toMatchObject(confirmed
    ? { success: true, waybill: '1234567890' }
    : { success: false, requiresReview: true, courierRejected: false });
});

test('the queue checks and attempts the exact custom service without switching couriers', async () => {
  const { Order } = require('../../model/orderModel.js');
  const { registerProcessor } = require('../../services/integrationQueue.js');
  const { releaseLock } = require('../../services/jobRunService.js');
  const { registerWorkers } = require('../../services/integrationQueueWorkers.js');
  const provider = providerWith();
  jest.spyOn(Order, 'findByPk').mockResolvedValue(order);
  jest.spyOn(Order, 'update').mockResolvedValue([1]);
  jest.spyOn(shipping, 'resolveProviderForOrder').mockResolvedValue({ name: 'ithink', service: provider });
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder').mockResolvedValue(rejected);
  registerWorkers();
  const processor = registerProcessor.mock.calls.find(([name]) => name === 'shipping:sync-order')[2];
  await expect(processor({ data: { orderId: order.id, logistics: 'xpressbees', serviceType: 'surface' } }))
    .resolves.toMatchObject({ success: false, courierRejected: true });
  expect(book).toHaveBeenCalledTimes(1);
  expect(book.mock.calls[0].slice(4, 6)).toEqual(['xpressbees', 'surface']);
  expect(releaseLock).toHaveBeenCalledTimes(1);
});

test('custom availability only lists services for the destination pincode, pickup and payment mode', async () => {
  const { getIThinkRoute, getCustomIThinkCouriers } = require('../../services/iThinkCourierRouting.js');
  const delivery = { data: {
    422010: {
      Delhivery: { Air: { cod: 'Y' }, Surface: { cod: 'N', prepaid: 'Y' } },
      Xpressbees: { Surface: { cod: 'Y' } },
      Amazon: { Air: { cod: 'Y' } },
      Shadowfax: { cod: 'Y' },
    },
    422011: { BlueDart: { Air: { cod: 'Y' } } },
  } };
  const pickup = { data: { 363641: {
    Delhivery: { Air: { pickup: 'Y' } },
    Xpressbees: { Surface: { pickup: 'Y' } },
    BlueDart: { Air: { pickup: 'Y' } },
    Shadowfax: { pickup: 'Y' },
  } } };
  const provider = providerWith([], delivery, pickup);
  const route = await getIThinkRoute(order);

  await expect(getCustomIThinkCouriers(provider, route)).resolves.toEqual([
    { logistics: 'delhivery', s_type: 'air' },
    { logistics: 'xpressbees', s_type: 'surface' },
  ]);
  expect(provider.checkServiceability).toHaveBeenCalledWith('363641', '422010');
  expect(provider.getAvailableCouriers).not.toHaveBeenCalled();

  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder');
  await expect(shipping.autoSelectCourierWithFallback(order, provider, null, {
    logistics: 'bluedart', s_type: 'air',
  }, null, { exactSelection: true })).resolves.toMatchObject({ success: false, permanent: true });
  expect(book).not.toHaveBeenCalled();
});

test('sync-with-courier requires an explicit Air or Surface service for a custom courier', async () => {
  const { enqueue } = require('../../services/integrationQueue.js');
  enqueue.mockClear();
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  await shipping.syncWithCourier({ params: { id: order.id }, body: { logistics: 'delhivery' } }, res);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(enqueue).not.toHaveBeenCalled();
});

test.each([
  { remark: '422010 is non-serviceable pincode', expected: { courierRejected: true, requiresReview: false } },
  { remark: '422010 is non serviceable pincode', expected: { courierRejected: true, requiresReview: false } },
  { remark: `${amazonNoService} Shipment might have been partially saved.`, expected: { courierRejected: false, requiresReview: true } },
  {
    remark: "Delhivery Logistics Error : Crashing while saving package due to exception '422010 is non serviceable pincode'. Package might have been partially saved.",
    expected: { courierRejected: false, requiresReview: true },
  },
])('classifies iThink reply: $remark', async ({ remark, expected }) => {
  const provider = new IThinkService();
  jest.spyOn(provider, 'initialize').mockResolvedValue(undefined);
  jest.spyOn(provider, 'validateOrderData').mockImplementation(() => {});
  jest.spyOn(provider, 'formatOrderDataForIThink').mockReturnValue({ data: { shipments: [{ pin: '422010' }] } });
  jest.spyOn(console, 'error').mockImplementation(() => {});
  provider.axiosInstance = { post: jest.fn().mockResolvedValue({
    status: 200,
    data: { status: 'error', data: { 1: { status: 'error', remark } } },
  }) };
  await expect(provider.createForwardOrder({ orderId: 'ORDER-TEST', logistics: 'delhivery', customer_PinCode: '422010' }))
    .resolves.toMatchObject({ success: false, ...expected });
});

test('a malformed iThink booking reply requires AWB review', async () => {
  const provider = new IThinkService();
  jest.spyOn(provider, 'initialize').mockResolvedValue(undefined);
  jest.spyOn(provider, 'validateOrderData').mockImplementation(() => {});
  jest.spyOn(provider, 'formatOrderDataForIThink').mockReturnValue({ data: { shipments: [{ pin: '422010' }] } });
  jest.spyOn(console, 'error').mockImplementation(() => {});
  provider.axiosInstance = { post: jest.fn().mockResolvedValue({
    status: 200, request: { response: '<html>Gateway response</html>' },
  }) };
  await expect(provider.createForwardOrder({ orderId: 'ORDER-TEST', logistics: 'delhivery' }))
    .resolves.toMatchObject({ success: false, requiresReview: true });
});

test('the worker holds an already queued retry when the saved reply says the package might exist', async () => {
  const { Order } = require('../../model/orderModel.js');
  const { registerProcessor } = require('../../services/integrationQueue.js');
  const { registerWorkers } = require('../../services/integrationQueueWorkers.js');
  const previousError = '422010 is non serviceable pincode. Package might have been partially saved.';
  const update = jest.spyOn(Order, 'update').mockResolvedValue([1]);
  jest.spyOn(Order, 'findByPk').mockResolvedValue({ ...order, shipping_sync_error: previousError });
  const resolve = jest.spyOn(shipping, 'resolveProviderForOrder');
  const check = jest.spyOn(shipping, 'checkExistingIThinkBooking').mockResolvedValue({ success: false, requiresReview: true });
  registerWorkers();
  const processor = registerProcessor.mock.calls.find(([name]) => name === 'shipping:sync-order')[2];
  await expect(processor({ data: { orderId: order.id } })).resolves.toMatchObject({ requiresReview: true });
  expect(check).toHaveBeenCalledWith(expect.objectContaining({ order_number: order.order_number }));
  expect(update).toHaveBeenCalledWith(
    expect.objectContaining({ shipping_sync_status: 'failed', pickup_hold_until: null }),
    { where: { id: order.id, shipping_waybill: null, shipping_sync_error: previousError } },
  );
  expect(resolve).not.toHaveBeenCalled();
});

test('preserves air service only when rate and both pincode checks allow it', async () => {
  const provider = providerWith([
    { logistic_name: 'BlueDart', logistic_service_type: 'Air', cod: 'Y', prepaid: 'Y', rate: 90 },
  ], { data: { 422010: { BlueDart: { Air: { cod: 'Y', prepaid: 'Y' } } } } },
  { data: { 363641: { BlueDart: { Air: { pickup: 'Y' } } } } });
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder').mockResolvedValue({ success: true, waybill: 'AWB-AIR' });
  await expect(shipping.autoSelectCourierWithFallback(order, provider)).resolves.toMatchObject({ success: true });
  expect(book).toHaveBeenCalledWith(order, null, provider, 'ithink', 'bluedart', 'air');
  expect(provider.checkServiceability).toHaveBeenCalledTimes(2);
});

test('matches pickup and delivery before trying an eligible service when the rate is missing', async () => {
  const provider = providerWith([], {
    data: { 422010: {
      BlueDart: { cod: 'Y' },
      Delhivery: { cod: 'Y', pickup: 'N' },
    } },
  }, {
    data: { 363641: {
      BlueDart: { pickup: 'N' },
      Delhivery: { Air: { pickup: 'Y' }, Surface: { pickup: 'N' } },
    } },
  });
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder').mockResolvedValue({ success: true, waybill: 'AWB-AIR' });
  await expect(shipping.autoSelectCourierWithFallback(order, provider)).resolves.toMatchObject({ success: true });
  expect(book).toHaveBeenCalledTimes(1);
  expect(book).toHaveBeenCalledWith(order, null, provider, 'ithink', 'delhivery', 'air');
});

test('sends the same weight, dimensions and COD mode to rate check and booking', async () => {
  const { getIThinkRoute } = require('../../services/iThinkCourierRouting.js');
  const orderWithAddress = {
    ...order, payment_type: 'COD', OrderItems: [{ quantity: '2' }, { quantity: '1' }],
    ShippingAddress: { pincode: ' 422010 ', phone: '9876543210' },
  };
  const route = await getIThinkRoute(orderWithAddress);
  const orderData = await shipping.prepareShippingOrderData(orderWithAddress, 'ithink', 'delhivery', 'air');
  const provider = new IThinkService();
  jest.spyOn(provider, 'initialize').mockResolvedValue(undefined);
  provider.axiosInstance = { post: jest.fn().mockResolvedValue({ data: [] }) };
  const { discoverIThinkCouriers } = require('../../services/iThinkCourierRouting.js');
  await discoverIThinkCouriers(provider, route);
  expect(provider.axiosInstance.post).toHaveBeenCalledWith('/api_v3/rate/check.json', {
    data: expect.objectContaining({
      from_pincode: '363641', to_pincode: '422010', payment_method: 'COD',
      shipping_weight_kg: '0.21', shipping_height_cms: '30',
    }),
  });
  const { data } = provider.formatOrderDataForIThink(orderData);
  expect(data.s_type).toBe('air');
  expect(data.shipments[0]).toMatchObject({
    pin: route.to, payment_mode: route.paymentMode, pickup_address_id: '42',
    weight: '0.21', shipment_length: String(route.length), shipment_width: String(route.width),
    shipment_height: '30',
  });
  expect(route).toMatchObject({ from: '363641', weight: 0.21, height: 30, paymentMode: 'COD' });
});

test('the manual booking endpoint preserves a partial booking for AWB review', async () => {
  const { Order } = require('../../model/orderModel.js');
  jest.spyOn(Order, 'findByPk').mockResolvedValue({
    ...order, shipping_sync_status: 'failed', shipping_sync_error: 'Package might have been partially saved.',
  });
  const update = jest.spyOn(Order, 'update').mockResolvedValue([1]);
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  await shipping.syncSingleOrderWithShipping({ params: { id: order.id } }, res);
  expect(res.status).toHaveBeenCalledWith(409);
  expect(update).not.toHaveBeenCalled();
});

const reviewedError = 'iThink did not confirm an AWB. delhivery surface reported a pincode serviceability error while booking delivery to 400078 and may have saved part of the shipment. Check the order in iThink before booking again.';

test('a reviewed retry tries quoted alternatives before the previously rejected service', async () => {
  const provider = providerWith([
    { logistics: 'Delhivery', service_type: 'Surface', cod: 'Y', rate: 50 },
    { logistics: 'Xpressbees', service_type: 'Surface', cod: 'Y', rate: 75 },
  ]);
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder').mockResolvedValue({ success: true, waybill: 'AWB-NEW' });
  await expect(shipping.autoSelectCourierWithFallback(order, provider, null, null, {
    bookingError: reviewedError, skipCourier: 'delhivery/surface',
  })).resolves.toMatchObject({ success: true, selection: { courier: 'xpressbees/surface' } });
  expect(book).toHaveBeenCalledTimes(1);
  expect(book).toHaveBeenCalledWith(order, null, provider, 'ithink', 'xpressbees', 'surface', reviewedError);
});

test('a reviewed retry uses a quoted forward service omitted by the PIN matrix', async () => {
  const retryOrder = { ...order, ShippingAddress: { pincode: '313027' } };
  const provider = new IThinkService();
  jest.spyOn(provider, 'initialize').mockResolvedValue(undefined);
  provider.axiosInstance = { post: jest.fn().mockResolvedValue({ data: { status: 'success', data: [
    { logistic_name: 'Delhivery', logistic_service_type: 'Surface', cod: 'Y', rate: 102 },
    { logistic_name: 'Delhivery', logistic_service_type: 'Air', cod: 'Y', rate: 110 },
    { logistic_name: 'Shadowfax', logistic_service_type: 'Surface', cod: 'Y', rate: 66 },
  ] } }) };
  jest.spyOn(provider, 'checkServiceability')
    .mockResolvedValueOnce({ data: { 313027: { Shadowfax: { Surface: { cod: 'Y' } } } } })
    .mockResolvedValueOnce({ data: { 363641: { Shadowfax: { Surface: { pickup: 'Y' } } } } });
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder').mockResolvedValue({ success: true, waybill: 'AWB-NEW' });
  await expect(shipping.autoSelectCourierWithFallback(retryOrder, provider, null, null, {
    bookingError: reviewedError, skipCourier: 'delhivery/surface',
  })).resolves.toMatchObject({ success: true, selection: { courier: 'delhivery/air', source: 'forward shipment quote' } });
  expect(book).toHaveBeenCalledTimes(1);
  expect(book).toHaveBeenCalledWith(retryOrder, null, provider, 'ithink', 'delhivery', 'air', reviewedError);
});

test.each([
  { rate: { service_type: 'Surface', cod: 'Y', rate: 102 }, triesPreviouslyRejected: true },
  { rate: { cod: 'Y', rate: 102 }, triesPreviouslyRejected: false },
  { rate: { service_type: 'Surface', cod: 'N', rate: 102 }, triesPreviouslyRejected: false },
  { rate: { service_type: 'Surface', cod: 'Y', pickup: 'N', rate: 102 }, triesPreviouslyRejected: false },
  { rate: { service_type: 'Surface', cod: 'Y', rate: 0 }, triesPreviouslyRejected: false },
])('a reviewed retry reuses the previously rejected service only with a usable quote ($rate)', async ({ rate, triesPreviouslyRejected }) => {
  const provider = providerWith([{ logistics: 'Delhivery', ...rate }]);
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder').mockImplementation(async (_order, _transaction, _provider, _name, logistics, serviceType) =>
    logistics === 'delhivery' && serviceType === 'surface'
      ? { success: true, waybill: 'AWB-NEW' }
      : rejected);
  const result = await shipping.autoSelectCourierWithFallback(order, provider, null, null, {
    bookingError: reviewedError, skipCourier: 'delhivery/surface',
  });

  const tried = book.mock.calls.map(call => call.slice(4, 6).join('/'));
  expect(tried).toEqual(triesPreviouslyRejected
    ? ['delhivery/air', 'xpressbees/surface', 'delhivery/surface']
    : ['delhivery/air', 'xpressbees/surface']);
  expect(result.success).toBe(triesPreviouslyRejected);
});

test('a reviewed retry stops when a quoted alternative has an uncertain booking outcome', async () => {
  const provider = providerWith([
    { logistics: 'Delhivery', service_type: 'Surface', cod: 'Y', rate: 102 },
    { logistics: 'Xpressbees', service_type: 'Surface', cod: 'Y', rate: 80 },
  ]);
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder')
    .mockResolvedValue({ success: false, requiresReview: true, error: 'iThink did not confirm an AWB.' });

  await expect(shipping.autoSelectCourierWithFallback(order, provider, null, null, {
    bookingError: reviewedError, skipCourier: 'delhivery/surface',
  })).resolves.toMatchObject({ success: false, requiresReview: true });
  expect(book).toHaveBeenCalledTimes(1);
  expect(book).toHaveBeenCalledWith(order, null, provider, 'ithink', 'xpressbees', 'surface', reviewedError);
});

test('the recovery endpoint requires confirmation for the current failed booking', async () => {
  const { Order } = require('../../model/orderModel.js');
  const { enqueue } = require('../../services/integrationQueue.js');
  enqueue.mockClear();
  const current = { ...order, status: 'confirmed', shipping_sync_status: 'failed', shipping_sync_error: reviewedError };
  jest.spyOn(Order, 'findByPk').mockResolvedValue(current);
  const update = jest.spyOn(Order, 'update').mockResolvedValue([1]);
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const req = { params: { id: order.id }, user: { id: 7 } };
  await shipping.recoverIThinkBooking({ ...req, body: { confirmedNoShipment: false } }, res);
  expect(res.status).toHaveBeenLastCalledWith(400);
  await shipping.recoverIThinkBooking({ ...req, body: { confirmedNoShipment: true, reviewedError: 'stale' } }, res);
  expect(res.status).toHaveBeenLastCalledWith(409);
  expect(enqueue).not.toHaveBeenCalled();
  await shipping.recoverIThinkBooking({ ...req, body: { confirmedNoShipment: true, reviewedError } }, res);
  expect(res.status).toHaveBeenLastCalledWith(202);
  const queuedError = update.mock.calls[0][0].shipping_sync_error;
  expect(queuedError).toMatch(/^iThink booking retry queued at .*Skipped service: delhivery\/surface\./);
  expect(update.mock.invocationCallOrder[0]).toBeLessThan(enqueue.mock.invocationCallOrder[0]);
  expect(enqueue).toHaveBeenCalledWith('shipping:sync-order', {
    orderId: order.id, auto: false, surfaceOnly: true, recovery: { reviewedError: queuedError, reviewedBy: 7 },
  }, expect.objectContaining({ requireProcessor: true }));
  current.shipping_sync_error = queuedError;
  await shipping.recoverIThinkBooking({ ...req, body: { confirmedNoShipment: true, reviewedError: queuedError } }, res);
  expect(res.status).toHaveBeenLastCalledWith(409);
  current.shipping_sync_error = 'iThink issued AWB 12345 but the booking could not be saved.';
  await shipping.recoverIThinkBooking({ ...req, body: { confirmedNoShipment: true, reviewedError: current.shipping_sync_error } }, res);
  expect(res.status).toHaveBeenLastCalledWith(409);
  expect(enqueue).toHaveBeenCalledTimes(1);
});

test.each([
  { success: false, requiresReview: true, error: reviewedError },
  { success: false, permanent: true, error: 'No eligible iThink courier accepted 363641 to 400078. Tried: xpressbees/surface.' },
])('the worker persists a failed reviewed retry and rejects replayed confirmations ($error)', async (outcome) => {
  const { Order } = require('../../model/orderModel.js');
  const { registerProcessor } = require('../../services/integrationQueue.js');
  const { registerWorkers } = require('../../services/integrationQueueWorkers.js');
  const { isUnconfirmedIThinkBooking, makeRecoveryStatus, reviewedCourierKey } = require('../../services/iThinkCourierRouting.js');
  const queuedError = makeRecoveryStatus('queued', reviewedError, 'Waiting for a booking worker.');
  const state = { ...order, status: 'confirmed', shipping_sync_status: 'failed', shipping_sync_error: queuedError };
  jest.spyOn(Order, 'findByPk').mockImplementation(async () => ({ ...state }));
  const provider = {};
  jest.spyOn(shipping, 'resolveProviderForOrder').mockResolvedValue({ service: provider, name: 'ithink' });
  jest.spyOn(Order, 'update').mockImplementation(async (values, { where }) => {
    if (where.shipping_sync_error !== state.shipping_sync_error) return [0];
    Object.assign(state, values);
    return [1];
  });
  const book = jest.spyOn(shipping, 'autoSelectCourierWithFallback')
    .mockImplementation(async (workingOrder) => {
      // Sequelize can retain values in memory after the attempted booking rolls back.
      workingOrder.shipping_sync_error = 'Changed within the booking transaction';
      return outcome;
    });
  registerWorkers();
  const processor = registerProcessor.mock.calls.find(([name]) => name === 'shipping:sync-order')[2];
  const job = { data: { orderId: order.id, recovery: { reviewedError: queuedError, reviewedBy: 7 } }, opts: { attempts: 1 } };
  await expect(processor(job)).resolves.toMatchObject(outcome);
  expect(book).toHaveBeenCalledWith(expect.objectContaining({ id: order.id }), provider, null, null, {
    bookingError: expect.stringContaining('iThink booking retry running at'), skipCourier: 'delhivery/surface',
  });
  expect(state.shipping_sync_error).toMatch(/^iThink booking retry failed at /);
  expect(state.shipping_sync_error).toContain(outcome.error);
  expect(isUnconfirmedIThinkBooking(state.shipping_sync_error)).toBe(true);
  expect(reviewedCourierKey(state.shipping_sync_error)).toBe('delhivery/surface');
  await expect(processor(job)).resolves.toEqual({ skipped: true });
  expect(book).toHaveBeenCalledTimes(1);
});

test('a reviewed retry never books when a shipment AWB exists only in the shipment record', async () => {
  const { OrderShipment } = require('../../model/orderShipmentModel.js');
  const shipment = jest.spyOn(OrderShipment, 'findOne').mockResolvedValue({ waybill: 'AWB-EXISTING' });
  const bookingOrder = {
    ...order, status: 'confirmed', shipping_sync_error: reviewedError,
    reload: jest.fn().mockResolvedValue(undefined),
  };
  const provider = { createOrUpdateForwardOrder: jest.fn() };
  const transaction = {};
  await expect(shipping.createOrderInShipping(bookingOrder, transaction, provider, 'ithink', 'xpressbees', 'surface', reviewedError))
    .resolves.toMatchObject({ success: false, action: 'skipped' });
  expect(bookingOrder.reload).toHaveBeenCalledWith({ transaction, lock: true });
  expect(shipment).toHaveBeenCalledWith(expect.objectContaining({ where: { order_id: order.id }, transaction }));
  expect(provider.createOrUpdateForwardOrder).not.toHaveBeenCalled();
});

test('a transport timeout reads the existing shipment before returning the booking result', async () => {
  const provider = new IThinkService();
  jest.spyOn(provider, 'initialize').mockResolvedValue(undefined);
  jest.spyOn(provider, 'validateOrderData').mockImplementation(() => {});
  jest.spyOn(provider, 'formatOrderDataForIThink').mockReturnValue({
    data: { shipments: [{ order_date: '02-12-2026 15:00:00' }] },
  });
  jest.spyOn(console, 'error').mockImplementation(() => {});
  const timeout = Object.assign(new Error('Request timed out'), { code: 'ECONNABORTED', request: {} });
  const post = jest.fn().mockRejectedValueOnce(timeout).mockResolvedValueOnce({
    data: { status: 'success', data: [{ order: 'ORDER-TEST', awb_no: '1234567890', latest_courier_status: 'Booked' }] },
  });
  provider.axiosInstance = { post };

  await expect(provider.createForwardOrder({ orderId: 'ORDER-TEST', logistics: 'delhivery' }))
    .resolves.toMatchObject({ success: true, waybill: '1234567890' });
  expect(post.mock.calls.map(([path]) => path)).toEqual(['/api_v3/order/add.json', '/api_v3/order/get_details.json']);
  expect(post.mock.calls[1][1].data).toMatchObject({ order_no: 'ORDER-TEST', start_date: '2026-12-02' });
});

test('an order cancelled before the locked booking read cannot submit to iThink', async () => {
  const { OrderShipment } = require('../../model/orderShipmentModel.js');
  jest.spyOn(OrderShipment, 'findOne').mockResolvedValue(null);
  const bookingOrder = { ...order, status: 'confirmed' };
  bookingOrder.reload = jest.fn(async () => { bookingOrder.status = 'cancelled'; });
  const provider = { createOrUpdateForwardOrder: jest.fn() };

  await expect(shipping.createOrderInShipping(bookingOrder, {}, provider, 'ithink', 'xpressbees', 'surface'))
    .resolves.toMatchObject({ success: false, action: 'skipped' });
  expect(provider.createOrUpdateForwardOrder).not.toHaveBeenCalled();
});

test('the uploaded pincode preference is tried first, then an eligible fallback on definitive rejection', async () => {
  const { getCourierPriority } = require('../../services/iThinkPincodePriority.js');
  getCourierPriority.mockResolvedValueOnce('xpressbees');
  const choice = jest.spyOn(shipping, 'enhancedSyncSingleOrder')
    .mockResolvedValueOnce(rejected)
    .mockResolvedValueOnce({ success: true, waybill: 'TRACKED' });
  const result = await shipping.autoSelectCourierWithFallback(order, providerWith());
  expect(result.success).toBe(true);
  expect(choice.mock.calls.map((call) => call[4])).toEqual(['xpressbees', 'delhivery']);
});

test('Book now queues the surface-only policy', async () => {
  const { Order } = require('../../model/orderModel.js');
  const { enqueue } = require('../../services/integrationQueue.js');
  enqueue.mockClear();
  jest.spyOn(Order, 'findByPk').mockResolvedValue({ ...order, status: 'confirmed', shipping_sync_status: 'pending' });
  jest.spyOn(Order, 'update').mockResolvedValue([1]);
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };

  await shipping.syncSingleOrderWithShipping({ params: { id: order.id } }, res);

  expect(enqueue).toHaveBeenCalledWith('shipping:sync-order', {
    orderId: order.id, auto: false, surfaceOnly: true,
  }, expect.objectContaining({ requireProcessor: true }));
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ queued: true }));
});

test('surface-only booking awaits each response and only falls back to the three allowed services', async () => {
  const { getSetting } = require('../../services/settingsHelper.js');
  getSetting.mockResolvedValueOnce('363641').mockResolvedValueOnce('amazon').mockResolvedValueOnce('');
  const rates = [
    ['Amazon', 'Surface'], ['Delhivery', 'Air'], ['Shadowfax', 'Surface'],
    ['Delhivery', 'Surface'], ['Xpressbees', 'Surface'], ['DTDC', 'Surface'],
  ].map(([logistics, service_type]) => ({ logistics, service_type, cod: 'Y', rate: 80 }));
  const provider = providerWith(rates);
  let finish;
  let start;
  const firstStarted = new Promise(resolve => { start = resolve; });
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder')
    .mockImplementationOnce(() => {
      start();
      return new Promise(resolve => { finish = resolve; });
    })
    .mockResolvedValueOnce(rejected)
    .mockResolvedValueOnce({ success: true, waybill: '1234567890' });

  const booking = shipping.autoSelectCourierWithFallback(order, provider, null, null, null, { surfaceOnly: true });
  await firstStarted;
  expect(book).toHaveBeenCalledTimes(1);
  finish(rejected);
  await expect(booking).resolves.toMatchObject({ success: true, result: { waybill: '1234567890' } });
  expect(book.mock.calls.map(call => call.slice(4, 6))).toEqual([
    ['delhivery', 'surface'], ['xpressbees', 'surface'], ['dtdc', 'surface'],
  ]);
});

test('Book now keeps an unconfirmed response pending and a repeated job only checks for an AWB', async () => {
  const { Order } = require('../../model/orderModel.js');
  const { registerProcessor } = require('../../services/integrationQueue.js');
  const { registerWorkers } = require('../../services/integrationQueueWorkers.js');
  const provider = providerWith();
  const state = { ...order, status: 'confirmed', shipping_sync_status: 'pending', shipping_sync_error: null };
  jest.spyOn(Order, 'findByPk').mockImplementation(async () => ({ ...state }));
  jest.spyOn(Order, 'update').mockImplementation(async (values) => {
    Object.assign(state, values);
    return [1];
  });
  jest.spyOn(shipping, 'resolveProviderForOrder').mockResolvedValue({ name: 'ithink', service: provider });
  const lookup = jest.spyOn(shipping, 'checkExistingIThinkBooking').mockResolvedValue({ success: false });
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder').mockResolvedValue({
    success: false, requiresReview: true, error: 'Provider timeout',
  });
  registerWorkers();
  const processor = registerProcessor.mock.calls.find(([name]) => name === 'shipping:sync-order')[2];
  const job = { data: { orderId: order.id, surfaceOnly: true } };

  await expect(processor(job)).resolves.toMatchObject({ success: false, requiresReview: true });
  expect(state).toMatchObject({
    status: 'confirmed',
    shipping_sync_status: 'pending',
    shipping_sync_error: expect.stringContaining('iThink did not confirm an AWB'),
    pickup_hold_until: null,
  });
  await expect(processor(job)).resolves.toMatchObject({ success: false, requiresReview: true });
  expect(state.shipping_sync_status).toBe('pending');
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(book).toHaveBeenCalledTimes(1);
});

test('an air-only pincode returns no eligible surface service without submitting a booking', async () => {
  const provider = providerWith(
    [{ logistics: 'Delhivery', service_type: 'Air', cod: 'Y', rate: 72 }],
    { data: { 422010: { Delhivery: { Air: { cod: 'Y' } } } } },
    { data: { 363641: { Delhivery: { Air: { pickup: 'Y' } } } } },
  );
  const book = jest.spyOn(shipping, 'enhancedSyncSingleOrder');
  await expect(shipping.autoSelectCourierWithFallback(order, provider, null, null, null, { surfaceOnly: true }))
    .resolves.toMatchObject({
      success: false, permanent: true, notServiceable: true,
      error: expect.stringContaining('No eligible surface service'),
    });
  expect(book).not.toHaveBeenCalled();
});
