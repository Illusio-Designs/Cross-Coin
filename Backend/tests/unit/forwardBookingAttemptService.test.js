jest.mock('../../config/db.js', () => ({ sequelize: { query: jest.fn() } }));
jest.mock('../../config/logging.js', () => ({ logger: { warn: jest.fn(), error: jest.fn() } }));

const { sequelize } = require('../../config/db.js');
const { bookForwardShipment } = require('../../services/forwardBookingAttemptService.js');

const order = { id: 42, order_number: 'MX-BOOKING-42' };
const payload = { logistics: 'delhivery' };
const booked = { success: true, waybill: '21025866222655', orderId: order.order_number };
const ambiguous = { success: false, requiresReview: true };
let row;
let provider;

beforeEach(() => {
  row = undefined;
  provider = {
    createOrUpdateForwardOrder: jest.fn().mockResolvedValue(booked),
    findBookedShipment: jest.fn().mockResolvedValue(null),
  };
  sequelize.query.mockReset().mockImplementation(async (sql, { replacements, transaction }) => {
    expect(transaction).toBeNull();
    if (sql.startsWith('CREATE TABLE')) return;
    if (sql.startsWith('SELECT')) return row ? [{ ...row }] : [];
    if (sql.startsWith('INSERT')) {
      const [, token, booking_date] = replacements;
      row ||= { token, booking_date, state: 'submitting', active: 1 };
    } else if (sql.includes("state = 'booked'")) {
      const [result_json, , token] = replacements;
      if (row?.token === token) Object.assign(row, { state: 'booked', result_json });
    } else if (sql.includes("state = 'uncertain'")) {
      if (row?.token === replacements[1]) row.state = 'uncertain';
    } else if (sql.startsWith('DELETE')) {
      if (row?.token === replacements[1]) row = undefined;
    } else {
      throw new Error(`Unexpected query ${sql}`);
    }
  });
});

test('concurrent booking and a repeat after local rollback reuse one provider submission', async () => {
  let finish;
  let called;
  const started = new Promise(resolve => { called = resolve; });
  provider.createOrUpdateForwardOrder.mockImplementationOnce(() => {
    called();
    return new Promise(resolve => { finish = resolve; });
  });
  const first = bookForwardShipment(order, provider, payload);
  await started;
  await expect(bookForwardShipment(order, provider, payload)).resolves.toMatchObject({ requiresReview: true });
  finish(booked);
  await expect(first).resolves.toEqual(booked);
  await expect(bookForwardShipment(order, provider, payload)).resolves.toEqual(booked);
  expect(provider.createOrUpdateForwardOrder).toHaveBeenCalledTimes(1);
});

test('a timeout is checked by order number and booking date, and later adoption does not submit', async () => {
  provider.createOrUpdateForwardOrder.mockRejectedValueOnce(new Error('Provider timeout'));
  await expect(bookForwardShipment(order, provider, payload)).resolves.toMatchObject({ requiresReview: true });
  const date = provider.createOrUpdateForwardOrder.mock.calls[0][0].bookingDate;
  expect(provider.findBookedShipment).toHaveBeenCalledWith(order.order_number, date);
  await expect(bookForwardShipment(order, provider, payload)).resolves.toMatchObject({ requiresReview: true });

  provider.findBookedShipment.mockResolvedValueOnce(booked);
  await expect(bookForwardShipment(order, provider, null, { checkOnly: true })).resolves.toEqual(booked);
  await expect(bookForwardShipment(order, provider, payload)).resolves.toEqual(booked);
  expect(provider.createOrUpdateForwardOrder).toHaveBeenCalledTimes(1);
});

test('a definite route rejection releases the attempt for the next eligible courier', async () => {
  const rejection = { success: false, requiresReview: false, courierRejected: true };
  provider.createOrUpdateForwardOrder.mockResolvedValueOnce(rejection);
  await expect(bookForwardShipment(order, provider, payload)).resolves.toEqual(rejection);
  await expect(bookForwardShipment(order, provider, { logistics: 'xpressbees' })).resolves.toEqual(booked);
  expect(provider.createOrUpdateForwardOrder.mock.calls.map(([input]) => input.logistics)).toEqual(['delhivery', 'xpressbees']);
});

test('a reviewed retry checks for an existing AWB first', async () => {
  provider.createOrUpdateForwardOrder.mockResolvedValueOnce(ambiguous);
  await bookForwardShipment(order, provider, payload);
  provider.findBookedShipment.mockResolvedValueOnce(booked);
  await expect(bookForwardShipment(order, provider, payload, { reviewed: true })).resolves.toEqual(booked);
  expect(provider.createOrUpdateForwardOrder).toHaveBeenCalledTimes(1);
});

test('an older review warning permits lookup only without an explicit reviewed retry', async () => {
  await expect(bookForwardShipment(order, provider, null, { priorWarning: true })).resolves.toMatchObject({ requiresReview: true });
  expect(provider.createOrUpdateForwardOrder).not.toHaveBeenCalled();
  await expect(bookForwardShipment(order, provider, payload, { priorWarning: true, reviewed: true })).resolves.toEqual(booked);
  expect(provider.createOrUpdateForwardOrder).toHaveBeenCalledTimes(1);
});

test('a crashed worker leaves an attempt that can be checked once it is stale', async () => {
  row = { state: 'submitting', active: 0, token: 'earlier', booking_date: '02-12-2026' };
  provider.findBookedShipment.mockResolvedValue(booked);
  await expect(bookForwardShipment(order, provider, null, { checkOnly: true })).resolves.toEqual(booked);
  expect(provider.findBookedShipment).toHaveBeenCalledWith(order.order_number, '02-12-2026');
  expect(provider.createOrUpdateForwardOrder).not.toHaveBeenCalled();
});
