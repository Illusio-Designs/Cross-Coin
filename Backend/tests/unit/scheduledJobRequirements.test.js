jest.mock('../../services/jobRunService.js', () => ({
  ranSince: jest.fn(),
  istDayStart: () => new Date('2026-11-25T18:30:00.000Z'),
  runLogged: jest.fn(),
}));
jest.mock('../../services/whatsappService.js', () => ({
  isAutomationEnabled: jest.fn(),
  isPhoneOptedOut: jest.fn(),
  sendAbandonedCart: jest.fn(),
  sendFailureReason: jest.fn((error) => error.message),
  runDueBroadcasts: jest.fn(),
}));
jest.mock('../../services/cartRecoveryService.js', () => ({
  getCartRules: jest.fn(),
  cronWindow: jest.fn(() => ({ from: new Date(), to: new Date() })),
  checkBeforeSend: jest.fn(),
  ensureToken: jest.fn(),
  markMessaged: jest.fn(),
}));
jest.mock('../../model/abandonedCartModel.js', () => ({ AbandonedCart: { findAll: jest.fn() } }));
jest.mock('../../model/associations.js', () => ({ Cart: { findAll: jest.fn() } }));

const { getJob, runJob, runJobLogged } = require('../../config/cronJobs.js');
const { ranSince, runLogged } = require('../../services/jobRunService.js');
const { isAutomationEnabled } = require('../../services/whatsappService.js');
const whatsapp = require('../../services/whatsappService.js');
const recovery = require('../../services/cartRecoveryService.js');
const { Cart } = require('../../model/associations.js');
const { AbandonedCart } = require('../../model/abandonedCartModel.js');

beforeEach(() => {
  jest.clearAllMocks();
  isAutomationEnabled.mockResolvedValue(true);
  ranSince.mockResolvedValue(false);
  AbandonedCart.findAll.mockResolvedValue([]);
  Cart.findAll.mockResolvedValue([]);
  runLogged.mockImplementation(async (_, fn) => {
    const result = await fn();
    return typeof result === 'string' ? { status: 'ok', summary: result } : result;
  });
});

test('the merged recovery job checks both sources while the old schedule is retired', async () => {
  expect(getJob('abandoned-cart')).toBeNull();
  expect(getJob('shiprocket-order-reconciliation')).toBeNull();
  const result = await runJobLogged(getJob('abandoned-checkout'));
  expect(result).toMatchObject({ status: 'ok', summary: expect.stringContaining('Saved carts') });
  expect(AbandonedCart.findAll.mock.invocationCallOrder[0]).toBeLessThan(Cart.findAll.mock.invocationCallOrder[0]);
  expect(runLogged).toHaveBeenCalledWith('abandoned-cart', expect.any(Function), { reportFailure: false });
});

test('the five-minute checkout sweep does not rescan saved carts within the hour', async () => {
  ranSince.mockResolvedValue(true);
  await runJob(getJob('abandoned-checkout'));
  expect(ranSince).toHaveBeenCalledWith('abandoned-cart', expect.any(Date));
  expect(AbandonedCart.findAll).toHaveBeenCalledTimes(1);
  expect(Cart.findAll).not.toHaveBeenCalled();
});

test('a disabled automation skips eligibility checks for scheduled and manual runs', async () => {
  isAutomationEnabled.mockResolvedValue(false);
  expect(await runJobLogged(getJob('abandoned-checkout'))).toMatchObject({ status: 'skipped' });
  expect(await runJob(getJob('abandoned-checkout'))).toMatchObject({ status: 'skipped' });
  expect(AbandonedCart.findAll).not.toHaveBeenCalled();
  expect(Cart.findAll).not.toHaveBeenCalled();
});

test('a daily job already run in India today does no further work', async () => {
  ranSince.mockResolvedValue(true);
  const job = { ...getJob('winback'), run: jest.fn() };
  expect(await runJobLogged(job)).toMatchObject({ status: 'skipped', summary: 'Already ran today' });
  expect(ranSince).toHaveBeenCalledWith('winback', new Date('2026-11-25T18:30:00.000Z'));
  expect(job.run).not.toHaveBeenCalled();
});

test('checkout recovery records a rejection and still sends to the next eligible recipient', async () => {
  ranSince.mockResolvedValue(true);
  recovery.checkBeforeSend.mockResolvedValue({ ok: true });
  const rejected = { phone: '0000000001', brandId: 1 };
  const accepted = { phone: '0000000002', brandId: 1 };
  AbandonedCart.findAll.mockResolvedValue([rejected, accepted]);
  whatsapp.sendAbandonedCart
    .mockRejectedValueOnce(new Error('Meta 132001: template unavailable'))
    .mockResolvedValueOnce({ messages: [{ id: 'wamid.accepted' }] });

  expect(await runJobLogged(getJob('abandoned-checkout'))).toMatchObject({
    status: 'partial',
    summary: '1 sent · 1 failed',
    error: '1 × Meta 132001: template unavailable',
  });
  expect(recovery.markMessaged).toHaveBeenCalledTimes(1);
  expect(recovery.markMessaged).toHaveBeenCalledWith(accepted, 'wamid.accepted');
});

test('a broadcast with failed sends is reported as partial with the provider reason', async () => {
  whatsapp.runDueBroadcasts.mockResolvedValue({
    ran: 1, sent: 2, failed: 1, campaignErrors: 0, errors: ['Meta 132001: template unavailable'],
  });

  expect(await runJobLogged(getJob('wa-broadcasts'))).toMatchObject({
    status: 'partial',
    summary: '1 broadcast processed · 2 sent · 1 failed send',
    error: 'Meta 132001: template unavailable',
  });
});
