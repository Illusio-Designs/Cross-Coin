'use strict';

/**
 * Ghost AWB Audit Service
 *
 * Parses an iThink CSV export, matches each row against the orders table,
 * and returns a report with four categories:
 *
 *   matched_ok     — AWB in CSV matches what we have in DB (order status agrees)
 *   ghost_awb      — AWB in CSV for this order but DB has a different AWB
 *                    (the CSV AWB is a "ghost" we never saved)
 *   not_in_system  — Order number in CSV not found in our DB at all
 *   missing_awb    — Order found in DB but has no AWB (never booked in iThink)
 */

const { sequelize } = require('../config/db.js');
const { QueryTypes } = require('sequelize');

// ── CSV parser ─────────────────────────────────────────────────────────────
// Handles quoted fields (commas and newlines inside quotes), BOM, Windows CRLF.
function parseCsvRow(line) {
  const fields = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === '"') {
      let field = '';
      i++; // skip opening quote
      while (i < line.length) {
        if (line[i] === '"' && line[i + 1] === '"') { field += '"'; i += 2; }
        else if (line[i] === '"') { i++; break; }
        else { field += line[i++]; }
      }
      fields.push(field);
      if (line[i] === ',') i++;
    } else {
      const end = line.indexOf(',', i);
      if (end === -1) { fields.push(line.slice(i)); break; }
      fields.push(line.slice(i, end));
      i = end + 1;
    }
  }
  return fields;
}

function parseCsv(buffer) {
  // Strip UTF-8 BOM, normalise line endings
  let text = buffer.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = text.split('\n');
  if (!lines.length) return [];

  const headers = parseCsvRow(lines[0]).map((h) => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const values = parseCsvRow(line);
    const row = {};
    headers.forEach((h, idx) => { row[h] = (values[idx] || '').trim(); });
    rows.push(row);
  }
  return rows;
}

// ── Main audit function ─────────────────────────────────────────────────────
/**
 * @param {Buffer} csvBuffer - raw iThink CSV file buffer
 * @returns {object} { summary, rows }
 */
async function auditGhostAwbs(csvBuffer) {
  const csvRows = parseCsv(csvBuffer);

  // Group CSV rows by order number. The CSV has one row per SKU for multi-item
  // orders — we only need the first row (which has the AWB and status).
  const csvByOrderNumber = new Map();
  for (const row of csvRows) {
    const orderNum = row['Order Number'];
    if (!orderNum) continue;
    if (!csvByOrderNumber.has(orderNum)) {
      csvByOrderNumber.set(orderNum, {
        order_number:   orderNum,
        awb:            row['AWB No'],
        courier:        row['Courier Company'],
        status:         row['Order Status'],
        order_date:     row['Order Date'],
        customer_name:  row['Customer Name'],
        customer_phone: row['Customer Mobile No'],
        payment_method: row['Payment Method'],
        total:          row['Order Total'],
        delivered_date: row['Order Delivered Date'],
        rto_date:       row['RTO Delivered Date'],
        rto_reason:     row['RTO Reason'],
      });
    }
  }

  const orderNumbers = [...csvByOrderNumber.keys()];
  if (!orderNumbers.empty && orderNumbers.length === 0) {
    return { summary: { total: 0, matched_ok: 0, ghost_awb: 0, not_in_system: 0, missing_awb: 0 }, rows: [] };
  }

  // Fetch matching orders from DB in one query
  const placeholders = orderNumbers.map(() => '?').join(',');
  const dbOrders = await sequelize.query(
    `SELECT o.id, o.order_number, o.status, o.payment_status,
            o.shipping_waybill, o.shipping_sync_status, o.shipping_sync_error,
            o.final_amount, o.payment_type,
            os.waybill AS shipment_waybill, os.courier_name, os.courier_service
     FROM orders o
     LEFT JOIN order_shipments os ON os.order_id = o.id
     WHERE o.order_number IN (${placeholders})`,
    { replacements: orderNumbers, type: QueryTypes.SELECT }
  );

  const dbByOrderNumber = new Map(dbOrders.map((r) => [r.order_number, r]));

  const result = [];
  const summary = { total: orderNumbers.length, matched_ok: 0, ghost_awb: 0, not_in_system: 0, missing_awb: 0 };

  for (const [orderNum, csv] of csvByOrderNumber) {
    const db = dbByOrderNumber.get(orderNum);
    const csvAwb = (csv.awb || '').trim();

    if (!db) {
      // Order number exists in iThink but not in our system
      summary.not_in_system++;
      result.push({
        category:       'not_in_system',
        order_number:   orderNum,
        csv_awb:        csvAwb,
        csv_courier:    csv.courier,
        csv_status:     csv.status,
        db_awb:         '',
        db_status:      '',
        db_sync_status: '',
        order_date:     csv.order_date,
        customer_name:  csv.customer_name,
        customer_phone: csv.customer_phone,
        payment_method: csv.payment_method,
        order_total:    csv.total,
        delivered_date: csv.delivered_date,
        rto_date:       csv.rto_date,
        rto_reason:     csv.rto_reason,
        action_needed:  'Order not in DB — may be a Shiprocket-era or other-system order',
      });
      continue;
    }

    const dbAwb = (db.shipment_waybill || db.shipping_waybill || '').trim();

    if (!dbAwb) {
      // We have the order but no AWB saved — iThink has an AWB we never persisted
      summary.ghost_awb++;
      result.push({
        category:       'ghost_awb',
        order_number:   orderNum,
        csv_awb:        csvAwb,
        csv_courier:    csv.courier,
        csv_status:     csv.status,
        db_awb:         '',
        db_status:      db.status,
        db_sync_status: db.shipping_sync_status || '',
        order_date:     csv.order_date,
        customer_name:  csv.customer_name,
        customer_phone: csv.customer_phone,
        payment_method: csv.payment_method,
        order_total:    csv.total,
        delivered_date: csv.delivered_date,
        rto_date:       csv.rto_date,
        rto_reason:     csv.rto_reason,
        action_needed:  csvAwb
          ? `iThink has AWB ${csvAwb} but DB has none — save it via "Check iThink for AWB" on the order`
          : 'DB has no AWB and iThink CSV shows no AWB either — rebook the order',
      });
      continue;
    }

    if (csvAwb && dbAwb && csvAwb !== dbAwb) {
      // iThink has a different AWB than what we saved — ghost AWB on iThink side
      summary.ghost_awb++;
      result.push({
        category:       'ghost_awb',
        order_number:   orderNum,
        csv_awb:        csvAwb,
        csv_courier:    csv.courier,
        csv_status:     csv.status,
        db_awb:         dbAwb,
        db_status:      db.status,
        db_sync_status: db.shipping_sync_status || '',
        order_date:     csv.order_date,
        customer_name:  csv.customer_name,
        customer_phone: csv.customer_phone,
        payment_method: csv.payment_method,
        order_total:    csv.total,
        delivered_date: csv.delivered_date,
        rto_date:       csv.rto_date,
        rto_reason:     csv.rto_reason,
        action_needed:  `AWB mismatch — iThink has ${csvAwb} (${csv.courier}), DB has ${dbAwb}. Cancel the iThink ghost AWB.`,
      });
      continue;
    }

    // AWB matches
    summary.matched_ok++;
    result.push({
      category:       'matched_ok',
      order_number:   orderNum,
      csv_awb:        csvAwb,
      csv_courier:    csv.courier,
      csv_status:     csv.status,
      db_awb:         dbAwb,
      db_status:      db.status,
      db_sync_status: db.shipping_sync_status || '',
      order_date:     csv.order_date,
      customer_name:  csv.customer_name,
      customer_phone: csv.customer_phone,
      payment_method: csv.payment_method,
      order_total:    csv.total,
      delivered_date: csv.delivered_date,
      rto_date:       csv.rto_date,
      rto_reason:     csv.rto_reason,
      action_needed:  '',
    });
  }

  // Sort: ghost first, then not_in_system, then matched
  const ORDER = { ghost_awb: 0, not_in_system: 1, missing_awb: 2, matched_ok: 3 };
  result.sort((a, b) => (ORDER[a.category] ?? 9) - (ORDER[b.category] ?? 9));

  return { summary, rows: result };
}

// ── CSV export ──────────────────────────────────────────────────────────────
const CSV_HEADERS = [
  'Category', 'Order Number', 'CSV AWB', 'CSV Courier', 'CSV Status',
  'DB AWB', 'DB Order Status', 'DB Sync Status',
  'Order Date', 'Customer Name', 'Customer Phone',
  'Payment Method', 'Order Total', 'Delivered Date', 'RTO Date', 'RTO Reason',
  'Action Needed',
];

function escapeCell(value) {
  const s = String(value ?? '');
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
      r.action_needed,
    ].map(escapeCell).join(','));
  }
  return lines.join('\r\n');
}

module.exports = { auditGhostAwbs, rowsToCsv };
