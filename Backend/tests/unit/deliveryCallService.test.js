jest.mock('../../config/db.js', () => ({ sequelize: { query: jest.fn(), transaction: jest.fn() } }));
jest.mock('../../model/orderModel.js', () => ({ Order: { findByPk: jest.fn() } }));
jest.mock('../../services/orderService.js', () => ({ auditLog: jest.fn() }));

const { sequelize } = require('../../config/db.js');
const { Order } = require('../../model/orderModel.js');
const { auditLog } = require('../../services/orderService.js');
const { deliveryCallHistory, latestDeliveryCalls, recordDeliveryCall } = require('../../services/deliveryCallService.js');

const details = {
  orderId: 17,
  actorId: 4,
  role: 'order_manager',
  reason: 'Customer requested delivery after 5 pm.',
  requestId: '550e8400-e29b-41d4-a716-446655440000',
};
const transaction = {};
const call = { id: 31, order_id: 17, staff_id: 4, staff_name: 'Staff', reason: details.reason };

beforeEach(() => {
  jest.resetAllMocks();
  sequelize.transaction.mockImplementation((work) => work(transaction));
  Order.findByPk.mockResolvedValue({ id: 17, status: 'out for delivery' });
});

test('saves the full reason and staff attribution under the locked order', async () => {
  sequelize.query.mockResolvedValueOnce([]).mockResolvedValueOnce([call]);

  await expect(recordDeliveryCall(details)).resolves.toEqual({ status: 'saved', call });
  expect(Order.findByPk).toHaveBeenCalledWith(17, expect.objectContaining({ lock: true, transaction }));
  expect(auditLog).toHaveBeenCalledWith(17, 'delivery_call_logged', 4, 'order_manager',
    { reason: details.reason, request_id: details.requestId }, transaction);
});

test('an identical request can be retried after delivery without writing the call again', async () => {
  Order.findByPk.mockResolvedValue({ id: 17, status: 'delivered' });
  sequelize.query.mockResolvedValue([call]);

  await expect(recordDeliveryCall(details)).resolves.toEqual({ status: 'saved', call });
  expect(auditLog).not.toHaveBeenCalled();
});

test('a new call is rejected if the order has already moved out of the queue', async () => {
  Order.findByPk.mockResolvedValue({ id: 17, status: 'delivered' });
  sequelize.query.mockResolvedValue([]);

  await expect(recordDeliveryCall(details)).resolves.toEqual({ status: 'ineligible' });
  expect(auditLog).not.toHaveBeenCalled();
});

test('loads call history and limits the order list to the latest call for each order', async () => {
  sequelize.query.mockResolvedValue([call]);

  await expect(deliveryCallHistory(17)).resolves.toEqual([call]);
  await expect(latestDeliveryCalls([17])).resolves.toEqual([call]);
  await expect(latestDeliveryCalls([])).resolves.toEqual([]);
  expect(sequelize.query).toHaveBeenCalledTimes(2);
  expect(sequelize.query).toHaveBeenNthCalledWith(1, expect.stringContaining('ORDER BY a.id DESC'),
    expect.objectContaining({ replacements: { orderId: 17, action: 'delivery_call_logged' } }));
  expect(sequelize.query).toHaveBeenNthCalledWith(2, expect.stringContaining('MAX(id)'),
    expect.objectContaining({ replacements: { orderIds: [17], action: 'delivery_call_logged' } }));
});


test('a call cannot report success when its saved reason cannot be read back', async () => {
  sequelize.query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...call, reason: null }]);
  await expect(recordDeliveryCall(details)).rejects.toThrow('Saved delivery call could not be read back.');
});
