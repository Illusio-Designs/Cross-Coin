const mockCommit = jest.fn(work => work({}));
jest.mock('../../config/db.js', () => ({ sequelize: { transaction: (...args) => mockCommit(...args) } }));
jest.mock('../../config/logging.js', () => ({ logger: { warn: jest.fn() } }));
jest.mock('../../services/prepaidRecoveryStore.js', () => ({ ensureSchema: jest.fn() }));
jest.mock('../../services/prepaidConfirmationService.js', () => ({ enqueue: jest.fn(), sendSoon: jest.fn() }));
jest.mock('../../model/orderModel.js', () => ({ Order: { findByPk: jest.fn() } }));
jest.mock('../../model/paymentModel.js', () => ({ Payment: { findByPk: jest.fn() } }));
jest.mock('../../model/orderStatusHistoryModel.js', () => ({ OrderStatusHistory: { create: jest.fn() } }));
jest.mock('../../services/orderPurchaseService.js', () => ({ sendLinkedOrderPurchase: jest.fn() }));
jest.mock('../../services/orderCreationService.js', () => ({ handlePaymentSuccess: jest.fn() }));

const { completeNativeCapture } = require('../../services/razorpayCaptureService.js');
const { Order } = require('../../model/orderModel.js');
const { Payment } = require('../../model/paymentModel.js');
const { OrderStatusHistory } = require('../../model/orderStatusHistoryModel.js');
const { enqueue } = require('../../services/prepaidConfirmationService.js');
const { handlePaymentSuccess } = require('../../services/orderCreationService.js');

const captured = { id: 'pay_checkout123', order_id: 'order_checkout123', status: 'captured', currency: 'INR', amount: 49900 };
let row;
let order;
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(global, 'setImmediate').mockImplementation(() => {});
  row = { id: 4, order_id: 3, brand_id: 9, razorpay_order_id: captured.order_id, status: 'pending' };
  row.update = jest.fn(async patch => Object.assign(row, patch));
  order = { id: 3, order_number: 'TEST-1', brand_id: 9, final_amount: 499, status: 'pending', payment_status: 'pending' };
  order.update = jest.fn(async patch => Object.assign(order, patch));
  Order.findByPk.mockResolvedValue(order);
  Payment.findByPk.mockResolvedValue(row);
});
afterEach(() => jest.restoreAllMocks());

test('webhook-first capture enqueues one confirmation and one Purchase when the browser retries', async () => {
  await completeNativeCapture(captured, { record: row, source: 'webhook' });
  await completeNativeCapture(captured, { record: row, source: 'verify' });

  expect(order).toMatchObject({ payment_status: 'paid', status: 'confirmed' });
  expect(row).toMatchObject({ status: 'successful', transaction_id: captured.id });
  expect(Order.findByPk).toHaveBeenCalledWith(3, { transaction: {}, lock: true });
  expect(Payment.findByPk).toHaveBeenCalledWith(4, { transaction: {}, lock: true });
  expect(OrderStatusHistory.create).toHaveBeenCalledTimes(1);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(setImmediate).toHaveBeenCalledTimes(2);
  const purchase = setImmediate.mock.calls[1][0];
  await purchase();
  expect(require('../../services/orderPurchaseService.js').sendLinkedOrderPurchase).toHaveBeenCalledWith(order, undefined);
});

test('a capture repairs the legacy ledger when the order already says paid', async () => {
  Object.assign(order, { status: 'booked', payment_status: 'paid' });
  await expect(completeNativeCapture(captured, { record: row })).resolves.toMatchObject({ changed: false });
  expect(row.status).toBe('successful');
  expect(order.update).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
});

test('a late capture cannot reopen a cancelled order', async () => {
  order.status = 'cancelled';
  await expect(completeNativeCapture(captured, { record: row })).rejects.toThrow('closed');
  expect(row.update).not.toHaveBeenCalled();
  expect(order.update).not.toHaveBeenCalled();
});

test('a saved checkout is created only for an exact captured INR amount', async () => {
  const session = { brand_id: 9, totals: { final: 499 } };
  for (const result of [{ status: 'authorized' }, { amount: 49899 }, { currency: 'USD' }, { amount_refunded: 1 }]) {
    await expect(completeNativeCapture({ ...captured, ...result }, { session })).rejects.toThrow('does not match');
  }
  expect(handlePaymentSuccess).not.toHaveBeenCalled();
  handlePaymentSuccess.mockResolvedValueOnce({ order, created: true });
  await expect(completeNativeCapture(captured, { session })).resolves.toMatchObject({ order, changed: true });
});
