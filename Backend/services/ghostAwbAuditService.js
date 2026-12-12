'use strict';

const XLSX = require('xlsx');
const { sequelize } = require('../config/db.js');
const { QueryTypes } = require('sequelize');

const awbKey = (value) => {
  const awb = String(value ?? '').trim().toUpperCase();
  return /^[A-Z0-9-]*[1-9][A-Z0-9-]*$/.test(awb) ? awb : '';
};
const orderKey = (value) => String(value ?? '').trim().toUpperCase();
class AuditInputError extends Error {}

function readReport(buffer) {
  let rows;
  try {
    const csv = buffer.toString('utf8').replace(/^\uFEFF/, '');
    const workbook = XLSX.read(csv, { type: 'string', raw: true, FS: ',' });
    rows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], {
      header: 1, defval: '', blankrows: false,
    });
  } catch {
    throw new AuditInputError('Could not read the iThink CSV.');
  }
  const [headers = [], ...entries] = rows;
  const fields = headers.map(header => String(header).trim().toLowerCase());
  if (!fields.includes('order number') || !fields.includes('awb no')) {
    throw new AuditInputError('The iThink CSV must include Order Number and AWB No columns.');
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

async function auditGhostAwbs(csvBuffer) {
  const csv = readReport(csvBuffer);
  const orders = [...csv.keys()];
  const dbByOrder = new Map();

  // Bound each lookup even for large reports. The order number is indexed.
  for (let offset = 0; offset < orders.length; offset += 1000) {
    const batch = orders.slice(offset, offset + 1000);
    const dbOrders = await sequelize.query(
      `SELECT o.order_number, o.status, o.shipping_sync_status,
              o.shipping_waybill, o.tracking_number,
              s.waybill AS shipment_waybill, s.tracking_number AS shipment_tracking
         FROM orders o
         LEFT JOIN order_shipments s ON s.order_id = o.id
        WHERE o.order_number IN (:orderNumbers)`,
      { replacements: { orderNumbers: batch }, type: QueryTypes.SELECT },
    );
    for (const order of dbOrders) dbByOrder.set(orderKey(order.order_number), order);
  }

  const rows = [];
  const summary = { total: 0, orders: orders.length, duplicate_orders: 0, matched_ok: 0, ghost_awb: 0, not_in_system: 0, missing_awb: 0 };
  for (const [number, byAwb] of csv) {
    const db = dbByOrder.get(number);
    const savedAwbs = new Set([db?.shipment_waybill, db?.shipping_waybill, db?.shipment_tracking, db?.tracking_number].map(awbKey).filter(Boolean));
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

// ── CSV export ──────────────────────────────────────────────────────────────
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

function rowsToCsv(rows) {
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

module.exports = { auditGhostAwbs, rowsToCsv, AuditInputError };
