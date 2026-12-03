jest.mock('../../config/db.js', () => ({ sequelize: { transaction: jest.fn() } }));
jest.mock('../../config/logging.js', () => ({ logger: { info: jest.fn(), error: jest.fn() } }));
jest.mock('../../model/orderModel.js', () => ({ Order: { findByPk: jest.fn() } }));
jest.mock('../../model/paymentModel.js', () => ({ Payment: { findOne: jest.fn() } }));
jest.mock('../../services/razorpayService.js', () => ({ getPayment: jest.fn() }));
jest.mock('../../services/razorpayCaptureService.js', () => ({ completeNativeCapture: jest.fn() }));
jest.mock('../../services/orderService.js', () => ({ auditLog: jest.fn() }));

const { sequelize } = require('../../config/db.js');
const { Order } = require('../../model/orderModel.js');
const { Payment } = require('../../model/paymentModel.js');
const razorpay = require('../../services/razorpayService.js');
const { completeNativeCapture } = require('../../services/razorpayCaptureService.js');
const { auditLog } = require('../../services/orderService.js');
const { reconcileOrderPayment } = require('../../services/paymentReconciliationService.js');

const order = { id: 2, brand_id: 4, order_number: 'ORDER-2', payment_type: 'razorpay', payment_status: 'pending', status: 'awaiting_confirmation' };
const payment = { id: 7, order_id: 2, status: 'pending', razorpay_order_id: 'order_fixture', transaction_id: 'pay_fixture' };
const capture = { id: 'pay_fixture', order_id: 'order_fixture', status: 'captured', amount: 49900, currency: 'INR' };

beforeEach(() => {
  jest.resetAllMocks();
  Order.findByPk.mockResolvedValue(order);
  Payment.findOne.mockResolvedValue(payment);
  razorpay.getPayment.mockResolvedValue(capture);
});

test('reconciliation of a captured pending order delegates to the common capture service', async () => {
  const actor = { id: 13, role: 'admin' };
  completeNativeCapture.mockResolvedValue({
    changed: true, order: { ...order, status: 'confirmed', payment_status: 'paid' },
  });

  await expect(reconcileOrderPayment(2, { actor })).resolves.toMatchObject({
    success: true, corrected: true, orderAction: 'confirmed',
  });
  expect(completeNativeCapture).toHaveBeenCalledWith(capture, { record: payment, source: 'reconciliation', actor });
  expect(auditLog).toHaveBeenCalledWith(2, 'payment_reconciled', 13, 'admin', expect.objectContaining({ order_action: 'confirmed' }));
  expect(sequelize.transaction).not.toHaveBeenCalled();
  expect(Order.findByPk).toHaveBeenCalledTimes(1);
});

test('a capture rejected by common validation cannot fall back to the legacy write', async () => {
  completeNativeCapture.mockRejectedValueOnce(new Error('The capture amount does not match.'));
  await expect(reconcileOrderPayment(2)).resolves.toEqual({ success: false, error: 'The capture amount does not match.' });
  expect(sequelize.transaction).not.toHaveBeenCalled();
  expect(auditLog).not.toHaveBeenCalled();
});
