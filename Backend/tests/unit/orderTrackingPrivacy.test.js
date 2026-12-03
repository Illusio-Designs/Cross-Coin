jest.mock('../../config/logging.js', () => ({ logger: { error: jest.fn() } }));
jest.mock('../../model/orderModel.js', () => ({ Order: { findOne: jest.fn() } }));
jest.mock('../../model/orderStatusHistoryModel.js', () => ({ OrderStatusHistory: { findAll: jest.fn() } }));
jest.mock('../../model/orderItemModel.js', () => ({ OrderItem: {} }));
jest.mock('../../model/productModel.js', () => ({ Product: {} }));
jest.mock('../../model/productImageModel.js', () => ({ ProductImage: {} }));
jest.mock('../../model/productVariationModel.js', () => ({ ProductVariation: {} }));
jest.mock('../../model/shippingAddressModel.js', () => ({ ShippingAddress: {} }));
jest.mock('../../model/userModel.js', () => ({ User: {} }));

const { Op } = require('sequelize');
const { Order } = require('../../model/orderModel.js');
const { OrderStatusHistory } = require('../../model/orderStatusHistoryModel.js');
const { trackOrderByAWB, trackOrderByOrderNumber } = require('../../controller/orders/trackingController.js');

const date = new Date('2026-12-02T08:00:00Z');
const order = { id: 40, brand_id: 3, user_id: 15, order_number: 'MX-ORD-123', status: 'in transit', courier_name: 'iThink', createdAt: date };

function response() {
  const res = { set: jest.fn(), status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
}

function request(overrides) {
  return { params: { order_number: order.order_number }, query: {}, headers: {}, brandId: 3, ...overrides };
}

beforeEach(() => {
  Order.findOne.mockReset().mockResolvedValue(order);
  OrderStatusHistory.findAll.mockReset().mockResolvedValue([
    { status: 'in transit', createdAt: date, notes: 'Staff-only note', created_by: 'employee' },
  ]);
});

test.each([
  ['order number', trackOrderByOrderNumber, {}, { order_number: order.order_number }],
  ['AWB', trackOrderByAWB, { query: { awb_number: '1234567890' } }, {
    [Op.or]: ['tracking_number', 'shipping_waybill', 'shipping_tracking_number'].map((field) => ({ [field]: '1234567890' })),
  }],
])('public %s tracking returns only shipment milestones', async (_label, track, overrides, lookup) => {
  const res = response();
  await track(request(overrides), res);

  expect(Order.findOne).toHaveBeenCalledTimes(1);
  expect(Order.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { ...lookup, brand_id: 3 } }));
  expect(OrderStatusHistory.findAll).toHaveBeenCalledWith(expect.objectContaining({ attributes: ['status', 'createdAt'] }));
  expect(res.set).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  expect(res.json).toHaveBeenCalledWith({
    success: true,
    data: {
      order: { order_number: order.order_number, status: 'in transit', courier_name: 'iThink', created_at: date },
      status_history: [{ status: 'in transit', created_at: date }],
      verified: false,
    },
  });
});

test('a signed-in non-owner receives the public view', async () => {
  const res = response();
  await trackOrderByOrderNumber(request({ user: { id: 99 } }), res);

  expect(Order.findOne).toHaveBeenCalledTimes(1);
  expect(res.json.mock.calls[0][0].data).toMatchObject({ verified: false });
  expect(res.json.mock.calls[0][0].data).not.toHaveProperty('shipping_address');
});

test('the owner receives address, items, and payment details without staff history', async () => {
  const res = response();
  const privateOrder = {
    id: 40,
    final_amount: '499.00',
    User: { email: 'customer@example.test', username: 'Customer' },
    ShippingAddress: { address: 'Customer street', phone: '9000000001' },
    OrderItems: [{ id: 7, Product: { id: 4, name: 'Socks', ProductImages: [] }, quantity: 1 }],
  };
  Order.findOne.mockResolvedValueOnce(order).mockResolvedValueOnce({ get: () => privateOrder });

  await trackOrderByOrderNumber(request({ user: { id: 15 } }), res);
  expect(Order.findOne).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: 40, brand_id: 3, user_id: 15 } }));
  const { data } = res.json.mock.calls[0][0];
  expect(data).toMatchObject({
    verified: true,
    order: { final_amount: '499.00' },
    customer: { info: { email: 'customer@example.test' } },
    shipping_address: { address: 'Customer street' },
    items: [{ product: { name: 'Socks' }, quantity: 1 }],
    status_history: [{ status: 'in transit', created_at: date }],
  });
  expect(data.status_history[0]).not.toHaveProperty('notes');
  expect(data.status_history[0]).not.toHaveProperty('created_by');
});

test('an unknown requested brand cannot fall back to an all-store lookup', async () => {
  const res = response();
  await trackOrderByOrderNumber(request({ brandId: undefined, headers: { 'x-brand-name': 'unknown' } }), res);

  expect(Order.findOne).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(404);
});

test('ownership is rechecked by the private query', async () => {
  const res = response();
  Order.findOne.mockResolvedValueOnce(order).mockResolvedValueOnce(null);
  await trackOrderByOrderNumber(request({ user: { id: 15 } }), res);

  expect(res.json.mock.calls[0][0].data.verified).toBe(false);
  expect(res.json.mock.calls[0][0].data).not.toHaveProperty('customer');
});
