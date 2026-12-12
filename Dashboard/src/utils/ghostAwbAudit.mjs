import { parse } from 'csv-parse/browser/esm/sync';

const awbKey = (value) => {
  const awb = String(value ?? '').trim().toUpperCase();
  return /^[A-Z0-9-]*[1-9][A-Z0-9-]*$/.test(awb) ? awb : '';
};
const orderKey = (value) => String(value ?? '').trim().toUpperCase();
function readReport(text) {
  let rows;
  try {
    rows = parse(text, { bom: true, trim: true, skip_empty_lines: true, relax_column_count_less: true });
  } catch {
    throw new Error('Could not read the iThink CSV.');
  }
  const [headers = [], ...entries] = rows;
  const fields = headers.map(header => {
    const name = header.toLowerCase().replace(/\.$/, '');
    if (name === 'order no') return 'order number';
    if (name === 'awb number') return 'awb no';
    return name;
  });
  if (!fields.includes('order number') || !fields.includes('awb no')) {
    throw new Error('The iThink CSV must include Order Number and AWB No columns.');
  }

  const byOrder = new Map();
  for (const entry of entries) {
    const row = Object.fromEntries(fields.map((field, index) => [field, String(entry[index] ?? '').trim()]));
    const order = orderKey(row['order number']);
    if (!order) continue;
    if (!byOrder.has(order)) byOrder.set(order, new Map());
    const byAwb = byOrder.get(order);
    const awb = awbKey(row['awb no']);
    if (!byAwb.has(awb)) byAwb.set(awb, row);
  }
  return byOrder;
}

// Reuse the authenticated Orders list so older production API builds work.
// Orders are sorted by the unique order number for consistent pagination.
export async function auditGhostAwbs(text, loadPage, onProgress) {
  const csv = readReport(text);
  const dbByOrder = new Map();

  const pending = new Set(csv.keys());
  // Exact references usually match in one search request. For larger files
  // use the paginated list to avoid an API request for every reference.
  if (pending.size <= 20) {
    for (const reference of pending) {
      if (!/^[A-Z0-9-]{5,64}$/.test(reference)) continue;
      const data = await loadPage({ search: reference, page: 1, limit: 100 });
      if (!Array.isArray(data?.orders)) throw new Error('The Orders API did not return a list.');
      const match = data.orders.find(order => orderKey(order.order_number) === reference);
      if (match) dbByOrder.set(reference, match);
      if (match || Number(data.pagination?.total ?? data.total) === data.orders.length) pending.delete(reference);
      onProgress?.({ matched: dbByOrder.size, total: csv.size });
    }
  }

  for (let page = 1; pending.size; page++) {
    const data = await loadPage({ page, limit: 100, sort: 'order_number', order: 'ASC' });
    const totalPages = Number(data?.pagination?.totalPages ?? data?.totalPages);
    if (!Array.isArray(data?.orders) || !Number.isSafeInteger(totalPages) || totalPages < 0
      || (!data.orders.length && page < totalPages)) {
      throw new Error('The Orders API returned an incomplete result. Run the audit again.');
    }
    for (const order of data.orders) {
      const key = orderKey(order.order_number);
      if (pending.delete(key)) dbByOrder.set(key, order);
    }
    onProgress?.({ matched: dbByOrder.size, total: csv.size });
    if (page >= totalPages) break;
  }

  const rows = [];
  const summary = { total: 0, orders: csv.size, duplicate_orders: 0, matched_ok: 0, ghost_awb: 0, not_in_system: 0, missing_awb: 0 };
  for (const [number, byAwb] of csv) {
    const db = dbByOrder.get(number);
    const savedAwbs = new Set([db?.Shipment?.waybill, db?.shipping_waybill, db?.Shipment?.tracking_number, db?.tracking_number].map(awbKey).filter(Boolean));
    const reportedAwbs = [...byAwb.keys()].filter(Boolean);
    const duplicateBooking = new Set([...savedAwbs, ...reportedAwbs]).size > 1;
    if (duplicateBooking) summary.duplicate_orders++;

    // A blank AWB on a SKU row is not another booking when the report has an
    // actual AWB for the same order.
    for (const [awb, record] of byAwb) {
      if (!awb && reportedAwbs.length) continue;
      let category;
      let action;
      if (!db) {
        category = 'not_in_system';
        action = 'Order reference was not found in OBZUS.';
      } else if (!awb) {
        category = 'missing_awb';
        action = savedAwbs.size
          ? 'The report has no AWB. Compare the saved AWB with iThink.'
          : 'No AWB is recorded. Check iThink before attempting another booking.';
      } else if (!savedAwbs.has(awb)) {
        category = 'ghost_awb';
        action = savedAwbs.size
          ? 'Verify both AWBs in iThink before taking action.'
          : 'Use Check iThink for AWB on the order to verify this booking.';
      } else {
        category = 'matched_ok';
        action = duplicateBooking ? 'Review the other AWBs recorded for this order.' : '';
      }

      summary[category]++;
      rows.push({
        category,
        duplicate_booking: duplicateBooking,
        order_number: db?.order_number || record['order number'],
        csv_awb: awb,
        csv_courier: record['courier company'],
        csv_status: record['order status'],
        db_awb: [...savedAwbs].join(', '),
        db_status: db?.status || '',
        db_sync_status: db?.shipping_sync_status || '',
        order_date: record['order date'],
        customer_name: record['customer name'],
        customer_phone: record['customer mobile no'],
        payment_method: record['payment method'],
        order_total: record['order total'],
        delivered_date: record['order delivered date'],
        rto_date: record['rto delivered date'],
        rto_reason: record['rto reason'],
        action_needed: action,
      });
    }
  }
  const priority = { ghost_awb: 0, not_in_system: 1, missing_awb: 2, matched_ok: 3 };
  rows.sort((a, b) => priority[a.category] - priority[b.category]);
  summary.total = rows.length;
  return { summary, rows };
}

const CSV_HEADERS = [
  'Category', 'Order Number', 'CSV AWB', 'CSV Courier', 'CSV Status',
  'DB AWB', 'DB Order Status', 'DB Sync Status',
  'Order Date', 'Customer Name', 'Customer Phone',
  'Payment Method', 'Order Total', 'Delivered Date', 'RTO Date', 'RTO Reason',
  'Duplicate Booking Review', 'Action Needed',
];

function escapeCell(value) {
  const raw = String(value ?? '');
  const s = /^[\t\r\n]|^\s*[=+@-]/.test(raw) ? "'" + raw : raw;
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function rowsToCsv(rows) {
  const lines = [CSV_HEADERS.join(',')];
  for (const r of rows) {
    lines.push([
      r.category, r.order_number, r.csv_awb, r.csv_courier, r.csv_status,
      r.db_awb, r.db_status, r.db_sync_status,
      r.order_date, r.customer_name, r.customer_phone,
      r.payment_method, r.order_total, r.delivered_date, r.rto_date, r.rto_reason,
      r.duplicate_booking ? 'Yes' : 'No', r.action_needed,
    ].map(escapeCell).join(','));
  }
  return lines.join('\r\n');
}
