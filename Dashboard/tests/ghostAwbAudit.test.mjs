import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditGhostAwbs, rowsToCsv } from '../src/utils/ghostAwbAudit.mjs';

test('audits a CSV through existing order searches and preserves later AWBs', async () => {
  const calls = [];
  const report = await auditGhostAwbs(
    '\ufeffOrder No.,AWB No.,Courier Company\nMX-123,000129,DTDC\nMX-123,000129,DTDC\nMX-123,000130,Xpressbees\nMX-987,000135,Delhivery',
    async params => {
      calls.push(params.search);
      return params.search === 'MX-123'
        ? { orders: [{ order_number: 'MX-123', Shipment: { waybill: '000129' } }], total: 1 }
        : { orders: [{ order_number: 'MX-9875' }], total: 1 };
    },
  );
  assert.deepEqual(calls, ['MX-123', 'MX-987']);
  assert.deepEqual(report.summary, { total: 3, orders: 2, duplicate_orders: 1, matched_ok: 1, ghost_awb: 1, not_in_system: 1, missing_awb: 0 });
  assert.equal(report.rows.find(row => row.category === 'ghost_awb').db_awb, '000129');
  assert.match(rowsToCsv(report.rows), /000130,Xpressbees/);
});

test('reads more than one Orders page before classifying a missing reference', async () => {
  const references = Array.from({ length: 21 }, (_, index) => `MX-${100 + index},100006`);
  const pages = [];
  const report = await auditGhostAwbs(['Order Number,AWB No', ...references].join('\n'), async ({ page }) => {
    pages.push(page);
    const orders = page === 1
      ? [{ order_number: 'MX-100', shipping_waybill: '100006' }]
      : [{ order_number: 'MX-101', tracking_number: '100006' }];
    return { orders, pagination: { totalPages: 2 } };
  });
  assert.deepEqual(pages, [1, 2]);
  assert.equal(report.summary.matched_ok, 2);
  assert.equal(report.summary.not_in_system, 19);
});

test('does not publish missing-order findings if the Orders API request fails', async () => {
  await assert.rejects(
    auditGhostAwbs('Order Number,AWB No\nMX-123,100001', async () => { throw new Error('API unavailable'); }),
    /API unavailable/,
  );
});
