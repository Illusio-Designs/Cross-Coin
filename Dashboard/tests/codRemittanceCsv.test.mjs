import assert from 'node:assert/strict';
import { test } from 'node:test';
import { remittanceShipments } from '../src/utils/codRemittanceCsv.mjs';

const header = 'AWB NO.,Order No.,Customer,Price,Remittance Date,Remittance UTR';
const file = '\uFEFF' + header + '\r\n' +
  '00123,MX-1,"Private, Customer","1,049.01",03 Nov 2026,private-ref\r\n' +
  '00456,MX-2,Other customer,499.00,2026-11-04,other-ref\r\n';

test('selects the payout date and sends only the fields needed for reconciliation', () => {
  assert.deepEqual(remittanceShipments(file, '2026-11-03'), [
    { awb: '00123', orderNumber: 'MX-1', price: '1,049.01' },
  ]);
  assert.equal(remittanceShipments(file, '2026-11-04')[0].awb, '00456');
  assert.throws(() => remittanceShipments(file, '2026-11-01'), /no shipments/);
});

test('rejects exports without the required columns', () => {
  assert.throws(() => remittanceShipments('Price,Date\n499,03 Nov 2026', '2026-11-03'), /columns/);
});
