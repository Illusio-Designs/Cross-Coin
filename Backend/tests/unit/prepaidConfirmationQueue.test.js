jest.mock('../../config/logging.js', () => ({ logger: { warn: jest.fn() } }));
jest.mock('../../services/prepaidRecoveryStore.js', () => ({ ensureSchema: jest.fn(), query: jest.fn(), rows: jest.fn() }));
jest.mock('../../model/orderModel.js', () => ({ Order: { findByPk: jest.fn() } }));
jest.mock('../../model/shippingAddressModel.js', () => ({ ShippingAddress: { findByPk: jest.fn() } }));
jest.mock('../../services/whatsappService.js', () => ({ sendOrderConfirmation: jest.fn() }));

const queue = require('../../services/prepaidConfirmationService.js');
const store = require('../../services/prepaidRecoveryStore.js');
const { Order } = require('../../model/orderModel.js');
const { ShippingAddress } = require('../../model/shippingAddressModel.js');
const whatsapp = require('../../services/whatsappService.js');

const order = { id: 12, status: 'confirmed', payment_status: 'paid', shipping_address_id: 2,
  order_number: 'CC-12', brand_id: 4, final_amount: '499.00' };

beforeEach(() => {
  jest.resetAllMocks();
  store.rows.mockResolvedValue([]).mockResolvedValueOnce([{ order_id: 12, attempts: 0 }]);
  Order.findByPk.mockResolvedValue(order);
  ShippingAddress.findByPk.mockResolvedValue({ phone: '9000000001', full_name: 'Test Customer' });
});

test('enqueue saves one order reference in the order transaction without sending', async () => {
  const transaction = {};
  await queue.enqueue({ ...order }, transaction);
  expect(store.query).toHaveBeenCalledWith(expect.stringContaining('INSERT IGNORE'), { orderId: 12 }, { transaction });
  expect(whatsapp.sendOrderConfirmation).not.toHaveBeenCalled();
});

test('the same queued confirmation retries after a temporary WhatsApp failure', async () => {
  whatsapp.sendOrderConfirmation.mockRejectedValueOnce(new Error('provider unavailable'));
  await expect(queue.run()).resolves.toMatchObject({ summary: '0 sent · 1 checked' });
  expect(store.query).toHaveBeenCalledWith(expect.stringContaining('attempts = attempts + 1'),
    expect.objectContaining({ id: 12, state: 'pending', minutes: 1 }));

  store.rows.mockResolvedValueOnce([{ order_id: 12, attempts: 1 }]);
  whatsapp.sendOrderConfirmation.mockResolvedValueOnce({ messages: [{ id: 'fixture-message' }] });
  await expect(queue.run()).resolves.toMatchObject({ summary: '1 sent · 1 checked' });
  expect(whatsapp.sendOrderConfirmation).toHaveBeenLastCalledWith('9000000001',
    { name: 'Test', orderNumber: 'CC-12', total: '499.00' }, 4);
  expect(store.query).toHaveBeenCalledWith(expect.stringContaining('attempts = attempts + 1'),
    expect.objectContaining({ id: 12, state: 'sent' }));
});
