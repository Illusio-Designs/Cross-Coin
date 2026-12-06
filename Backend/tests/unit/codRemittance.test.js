jest.mock('../../config/db.js', () => ({ sequelize: { query: jest.fn() } }));
jest.mock('../../model/brandModel.js', () => ({ findAll: jest.fn() }));
jest.mock('../../services/shippingProviderFactory.js', () => ({ getShippingProvider: jest.fn() }));

const { sequelize } = require('../../config/db.js');
const Brand = require('../../model/brandModel.js');
const { getShippingProvider } = require('../../services/shippingProviderFactory.js');
const { reconcileCod, recordCodAdjustment } = require('../../services/codRemittanceService.js');

test('reconciles remittance AWBs across brands and reads a shared iThink account only once', async () => {
  Brand.findAll.mockResolvedValue([{ id: 1 }, { id: 2 }]);
  const getCodRemittance = jest.fn().mockResolvedValue({
    summary: [{ cod_remitted: '400.00', wallet_amount: '25.00' }],
    shipments: [
      { airway_bill_no: 'AWB1', price: '449.10' },
      { airway_bill_no: 'AWB2', price: '499.00' },
      { airway_bill_no: 'AWB3', price: '699.00' },
    ],
  });
  getShippingProvider.mockResolvedValue({ initialize: async () => {}, env: 'production',
    accessToken: 'fixture', secretKey: 'fixture', getCodRemittance });
  sequelize.query.mockResolvedValue([
    { waybill: 'AWB1', order_number: 'MX-1', payment_type: 'cod', delivery_confirmed: 1, final_amount: '449.10' },
    { tracking_number: 'AWB2', order_number: 'SB-1', payment_type: 'cod', delivery_confirmed: 1, final_amount: '489.00' },
  ]);
  const result = await reconcileCod('2026-11-25');
  expect(getCodRemittance).toHaveBeenCalledTimes(1);
  expect(getCodRemittance).toHaveBeenCalledWith('2026-11-25');
  expect(result).toMatchObject({ status: 'ok', matched: 1, netRemittedPaise: 40000 });
  expect(result.rows.map(({ status }) => status)).toEqual(['matched', 'amount_mismatch', 'missing']);
  expect(sequelize.query).toHaveBeenCalledTimes(2);
});

test('keeps a provider failure separate from an empty remittance report', async () => {
  getShippingProvider.mockResolvedValue({ initialize: async () => {}, env: 'production',
    accessToken: 'fixture', secretKey: 'fixture', getCodRemittance: async () => { throw new Error('fixture timeout'); } });
  await expect(reconcileCod('2026-11-25')).resolves.toEqual({ status: 'unavailable', rows: [], issues: ['provider_error'] });
});

test('keeps the net payout available when shipment details fail', async () => {
  Brand.findAll.mockResolvedValue([{ id: 1 }]);
  getShippingProvider.mockResolvedValue({ initialize: async () => {}, env: 'production',
    accessToken: 'fixture', secretKey: 'fixture', getCodRemittance: async () => ({
      summary: [{ cod_remitted: '400.00' }], shipments: null, issues: ['timeout'],
    }) });
  await expect(reconcileCod('2026-11-25')).resolves.toMatchObject({
    status: 'partial', netRemittedPaise: 40000, rows: [], shipmentsAvailable: false, issues: ['timeout'],
  });
});

test('reconciles shipment details while leaving the unavailable net remittance blank', async () => {
  Brand.findAll.mockResolvedValue([{ id: 1 }]);
  getShippingProvider.mockResolvedValue({ initialize: async () => {}, env: 'production',
    accessToken: 'fixture', secretKey: 'fixture', getCodRemittance: async () => ({
      summary: null, shipments: [{ airway_bill_no: 'AWB1', price: '449.10' }], issues: ['timeout'],
    }) });
  sequelize.query.mockResolvedValue([{ waybill: 'AWB1', order_number: 'MX-1', payment_type: 'cod', delivery_confirmed: 1, final_amount: '449.10' }]);
  await expect(reconcileCod('2026-11-25')).resolves.toMatchObject({
    status: 'partial', netRemittedPaise: null, matched: 1, rows: [{ awb: 'AWB1', status: 'matched' }],
  });
});

test('distinguishes missing amounts from mismatches and only matches delivery-confirmed shipments', async () => {
  Brand.findAll.mockResolvedValue([{ id: 1 }]);
  const getCodRemittance = jest.fn().mockResolvedValue({
    summary: [],
    shipments: [
      { airway_bill_no: 'AWB1' },
      { airway_bill_no: 'AWB2', price: '1,449.1000' },
      { airway_bill_no: 'AWB3', price: '499.00' },
      { airway_bill_no: 'AWB4', price: '499.00' },
      { airway_bill_no: 'AWB4', price: '' },
      { airway_bill_no: 'AWB5', price: '0.00' },
    ],
  });
  getShippingProvider.mockResolvedValue({ initialize: async () => {}, env: 'production',
    accessToken: 'fixture', secretKey: 'fixture', getCodRemittance });
  sequelize.query.mockResolvedValue([
    { waybill: 'AWB1', order_number: 'MX-1', payment_type: 'cod', delivery_confirmed: 1, final_amount: '499.00' },
    { waybill: 'AWB2', order_number: 'MX-2', payment_type: 'cod', delivery_confirmed: 1, final_amount: '1449.10' },
    { waybill: 'AWB3', order_number: 'MX-3', payment_type: 'cod', delivery_confirmed: 0, final_amount: '499.00' },
    { waybill: 'AWB4', order_number: 'MX-4', payment_type: 'cod', delivery_confirmed: 1, final_amount: null },
    { waybill: 'AWB5', order_number: 'MX-5', payment_type: 'cod', delivery_confirmed: 1, final_amount: '499.00' },
  ]);
  const result = await reconcileCod('2026-11-25');
  expect(result.matched).toBe(1);
  expect(result.rows.map(({ status, amountPaise }) => [status, amountPaise])).toEqual([
    ['courier_amount_unavailable', null], ['matched', 144910], ['delivery_not_confirmed', 49900],
    ['order_amount_unavailable', 49900], ['amount_mismatch', 0],
  ]);
  expect(sequelize.query).toHaveBeenCalledWith(
    expect.stringContaining("h.order_id = o.id AND h.status = 'delivered'"), expect.anything(),
  );
});

test('reconciles manually saved order AWBs and excludes shipments assigned to another provider', async () => {
  const { Sequelize } = require('sequelize');
  const db = new Sequelize('sqlite::memory:', { logging: false });
  try {
    await db.query('CREATE TABLE orders (id INTEGER, order_number TEXT, final_amount TEXT, payment_type TEXT, status TEXT, shipping_waybill TEXT, tracking_number TEXT)');
    await db.query('CREATE TABLE order_shipments (id INTEGER, order_id INTEGER, provider TEXT, waybill TEXT, tracking_number TEXT)');
    await db.query('CREATE TABLE order_status_history (order_id INTEGER, status TEXT)');
    await db.query(`INSERT INTO orders VALUES
      (1, 'CC-1', '449.10', 'cod', 'delivered', 'MANUAL-1', NULL),
      (2, 'CC-2', '449.10', 'cod', 'delivered', NULL, 'MANUAL-2'),
      (3, 'CC-3', '449.10', 'cod', 'delivered', 'OTHER-1', NULL),
      (4, 'CC-4', '449.10', 'cod', 'return_initiated', 'CORRECTED-1', NULL)`);
    await db.query("INSERT INTO order_shipments VALUES (13, 3, 'fship', 'OTHER-1', NULL), (14, 4, 'iThink', 'OLD-1', NULL)");
    await db.query("INSERT INTO order_status_history VALUES (4, 'delivered')");
    sequelize.query.mockImplementationOnce((sql, options) => db.query(sql, options));
    Brand.findAll.mockResolvedValue([{ id: 1 }]);
    getShippingProvider.mockResolvedValue({ initialize: async () => {}, env: 'production',
      accessToken: 'fixture', secretKey: 'fixture', getCodRemittance: async () => ({
        summary: [{ cod_remitted: '1000.00' }],
        shipments: ['MANUAL-1', 'MANUAL-2', 'OTHER-1', 'CORRECTED-1'].map((awb) => ({ airway_bill_no: awb, price: '449.10' })),
      }) });
    const result = await reconcileCod('2026-11-25');
    expect(result.rows.map(({ status, orderNumber }) => [status, orderNumber])).toEqual([
      ['matched', 'CC-1'], ['matched', 'CC-2'], ['missing', null], ['matched', 'CC-4'],
    ]);
  } finally {
    await db.close();
  }
});

test('preserves available shipment results if another account cannot initialize', async () => {
  Brand.findAll.mockResolvedValue([{ id: 1 }, { id: 2 }]);
  getShippingProvider.mockResolvedValueOnce({ initialize: async () => {}, env: 'production',
    accessToken: 'fixture', secretKey: 'fixture', getCodRemittance: async () => ({
      summary: [{ cod_remitted: '400.00' }], shipments: [{ airway_bill_no: 'AWB1', price: '449.10' }],
    }) }).mockRejectedValueOnce(new Error('fixture account setup failure'));
  sequelize.query.mockResolvedValueOnce([{ waybill: 'AWB1', order_number: 'CC-1', payment_type: 'cod', delivery_confirmed: 1, final_amount: '449.10' }]);
  await expect(reconcileCod('2026-11-25')).resolves.toMatchObject({
    status: 'partial', matched: 1, netRemittedPaise: null, issues: ['account_setup_failed'],
  });
});

test('fills missing courier amounts only for an exact live AWB and website order', async () => {
  Brand.findAll.mockResolvedValue([{ id: 1 }]);
  getShippingProvider.mockResolvedValue({
    initialize: async () => {}, env: 'production', accessToken: 'fixture', secretKey: 'fixture',
    getCodRemittance: async () => ({
      summary: [{ cod_remitted: '10.00' }],
      shipments: [
        { airway_bill_no: 'AWB1' },
        { airway_bill_no: 'AWB2', price: '2.00' },
        { airway_bill_no: 'AWB3' },
        { airway_bill_no: 'AWB4' },
      ],
    }),
  });
  sequelize.query.mockResolvedValue([1, 2, 3, 4].map((n) => ({
    waybill: `AWB${n}`, order_number: `MX-${n}`, payment_type: 'cod', final_amount: '2.00',
    delivery_confirmed: n === 4 ? 0 : 1,
  })));
  const result = await reconcileCod('2026-11-03', [
    { awb: 'awb1', orderNumber: '#MX-1', price: '2.00' },
    { awb: 'AWB2', orderNumber: 'MX-2', price: '7.00' },
    { awb: 'AWB3', orderNumber: 'Wrong-order', price: '2.00' },
    { awb: 'AWB4', orderNumber: 'MX-4', price: '2.00' },
    { awb: 'AWB5', orderNumber: 'MX-5', price: '2.00' },
  ]);
  expect(result).toMatchObject({ netRemittedPaise: 1000, matched: 2, csvApplied: 2 });
  expect(result.rows.map(({ awb, amountPaise, amountSource, status }) => [awb, amountPaise, amountSource, status]))
    .toEqual([
      ['AWB1', 200, 'csv', 'matched'],
      ['AWB2', 200, undefined, 'matched'],
      ['AWB3', null, undefined, 'courier_amount_unavailable'],
      ['AWB4', 200, 'csv', 'delivery_not_confirmed'],
    ]);
});

test('rejects conflicting amounts in the same export before contacting iThink', async () => {
  await expect(reconcileCod('2026-11-03', [
    { awb: 'AWB1', orderNumber: 'MX-1', price: '2.00' },
    { awb: ' awb1 ', orderNumber: 'MX-1', price: '3.00' },
  ])).rejects.toMatchObject({ status: 400, message: expect.stringContaining('conflicting') });
});

test('records a reviewed COD difference separately from a matched payout', async () => {
  Brand.findAll.mockResolvedValue([{ id: 1 }]);
  getShippingProvider.mockResolvedValue({
    initialize: async () => {}, env: 'production', accessToken: 'fixture', secretKey: 'fixture',
    getCodRemittance: async () => ({
      summary: [{ cod_remitted: '450.00' }], shipments: [{ airway_bill_no: 'AWB1', price: '450.00' }],
    }),
  });
  const date = '2026-11-03';
  const details = { awb: 'AWB1', orderNumber: 'MX-1', reason: 'Confirmed courier deduction' };
  const fixture = { waybill: 'AWB1', order_number: 'MX-1', payment_type: 'cod', delivery_confirmed: 1, final_amount: '499.00' };
  const reviewedAt = new Date();
  let adjustment;
  sequelize.query.mockImplementation(async (sql) => {
    if (sql.includes('FROM orders')) return [fixture];
    if (sql.includes('INSERT INTO')) adjustment = { awb: 'AWB1', order_number: 'MX-1', reason: details.reason, reviewed_at: reviewedAt };
    if (sql.includes('FROM cod_remittance_adjustments')) return adjustment ? [adjustment] : [];
    return [];
  });
  await expect(recordCodAdjustment(date, { ...details, orderNumber: 'MX-2' }, 20)).rejects.toMatchObject({ status: 409 });
  await expect(recordCodAdjustment(date, details, 20)).resolves.toEqual({ reason: details.reason, reviewedAt });
  await expect(reconcileCod(date)).resolves.toMatchObject({ matched: 0, netRemittedPaise: 45000,
    rows: [{ awb: 'AWB1', status: 'manual_adjustment', reviewable: false, adjustment: { reason: details.reason } }] });
  await expect(recordCodAdjustment(date, { ...details, reason: 'Second attempt' }, 30)).resolves.toEqual({ reason: details.reason, reviewedAt });
  expect(sequelize.query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO cod_remittance_adjustments'))).toHaveLength(1);
});
