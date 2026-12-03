jest.mock('../../config/db.js', () => ({ sequelize: { query: jest.fn(), transaction: jest.fn() } }));
jest.mock('../../services/ndrService.js', () => ({ ensureTable: jest.fn() }));
jest.mock('../../services/imagekitService.js', () => ({ getOptimizedUrl: (path) => path }));
jest.mock('../../model/associations.js', () => ({ Order: { findByPk: jest.fn() }, OrderStatusHistory: { create: jest.fn() } }));
jest.mock('../../model/returnModel.js', () => ({ Return: { findByPk: jest.fn() } }));

const { sequelize } = require('../../config/db.js');
const { Order, OrderStatusHistory } = require('../../model/associations.js');
const { Return } = require('../../model/returnModel.js');
const { clearRefundCase } = require('../../services/exceptionsService.js');

test('a pending gateway attempt prevents clearing the return with a manual payout proof', async () => {
  const order = { id: 12, brand_id: 3, payment_status: 'refund_pending', update: jest.fn() };
  const returned = { id: 8, order_id: 12, status: 'received', update: jest.fn() };
  const transaction = {};
  Order.findByPk.mockResolvedValue(order);
  Return.findByPk.mockResolvedValue(returned);
  sequelize.transaction.mockImplementation(work => work(transaction));
  sequelize.query.mockImplementation(async sql => sql.includes('AS pending_paise')
    ? [{ pending_paise: 24000, pending_ref: 'pending-fixture', refunded_paise: 0 }]
    : []);

  await expect(clearRefundCase('return', 8, { message: 'Manual payout', proofPath: 'proof.png' }))
    .rejects.toMatchObject({ status: 409, message: expect.stringContaining('awaiting') });
  expect(Order.findByPk).toHaveBeenCalledWith(12, { transaction, lock: true });
  expect(order.update).not.toHaveBeenCalled();
  expect(returned.update).not.toHaveBeenCalled();
  expect(OrderStatusHistory.create).not.toHaveBeenCalled();
});
