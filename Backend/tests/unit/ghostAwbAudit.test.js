jest.mock('../../config/db.js', () => ({ sequelize: { query: jest.fn() } }));

const { sequelize } = require('../../config/db.js');
const { auditGhostAwbs, rowsToCsv } = require('../../services/ghostAwbAuditService.js');

beforeEach(() => sequelize.query.mockReset());

test('matches the CSV directly to stored AWBs and preserves extra AWBs for duplicate review', async () => {
  sequelize.query.mockResolvedValue([
    { order_number: 'MX-1', shipment_waybill: '000123', tracking_number: '000123' },
    { order_number: 'MX-2', shipping_waybill: 'ABC789' },
    { order_number: 'MX-3' },
  ]);
  const csv = Buffer.from([
    'Order Number,AWB No,Courier Company,Customer Name,RTO Reason',
    'mx-1,000123,Delhivery,"Doe, Jane","First line\r\nSecond line"',
    'MX-1,000123,Delhivery,Same order another SKU,',
    'MX-1,ZX456,Xpressbees,Jane,',
    'MX-1,,Delhivery,Jane,',
    'MX-2,,Delhivery,Arun,',
    'MX-3,CDE543,DTDC,Riya,',
    'MX-4,CHK560,DTDC,Sam,',
  ].join('\r\n'));

  const result = await auditGhostAwbs(csv);

  expect(sequelize.query).toHaveBeenCalledTimes(1);
  expect(sequelize.query).toHaveBeenCalledWith(expect.stringContaining('LEFT JOIN order_shipments'),
    expect.objectContaining({ replacements: { orderNumbers: ['MX-1', 'MX-2', 'MX-3', 'MX-4'] } }));
  expect(result.summary).toEqual({
    orders: 4, total: 5, duplicate_orders: 1, matched_ok: 1, ghost_awb: 2, not_in_system: 1, missing_awb: 1,
  });
  expect(result.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ order_number: 'MX-1', csv_awb: '000123', category: 'matched_ok', duplicate_booking: true, customer_name: 'Doe, Jane', rto_reason: 'First line\nSecond line' }),
    expect.objectContaining({ order_number: 'MX-1', csv_awb: 'ZX456', db_awb: '000123', category: 'ghost_awb', duplicate_booking: true }),
    expect.objectContaining({ order_number: 'MX-2', category: 'missing_awb', db_awb: 'ABC789' }),
    expect.objectContaining({ order_number: 'MX-3', category: 'ghost_awb', db_awb: '' }),
  ]));
});

test('flags conflicting stored AWBs without treating mirrored fields as multiple shipments', async () => {
  sequelize.query.mockResolvedValue([
    { order_number: 'MX-1', shipment_waybill: '00123', shipping_waybill: '00123', shipment_tracking: '00123' },
    { order_number: 'MX-2', shipment_waybill: '00124', shipping_waybill: '00125' },
  ]);
  const { summary, rows } = await auditGhostAwbs(Buffer.from('Order Number,AWB No\nMX-1,00123\nMX-2,00124'));
  expect(summary.duplicate_orders).toBe(1);
  expect(rows[0].duplicate_booking).toBe(false);
  expect(rows[1]).toMatchObject({ duplicate_booking: true, db_awb: '00124, 00125' });
});

test('validates the CSV before querying the database', async () => {
  await expect(auditGhostAwbs(Buffer.from('No,SKU\n1,2'))).rejects.toThrow('Order Number and AWB No');
  expect(sequelize.query).not.toHaveBeenCalled();
});

test('escapes formulas in values copied to the CSV download', () => {
  expect(rowsToCsv([{ customer_name: '=1+1' }])).toContain("'=1+1");
});
