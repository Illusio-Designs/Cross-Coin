const { QueryTypes } = require('sequelize');
const { sequelize } = require('../config/db.js');
const { getShippingProvider } = require('./shippingProviderFactory.js');

function parseRupees(value) {
  const amount = String(value ?? '').trim();
  const rupeeFormat = /^-?(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d{1,2}0*)?$/;
  if (!rupeeFormat.test(amount)) return null;
  const paise = Math.round(Number(amount.replace(/,/g, '')) * 100);
  return Number.isSafeInteger(paise) ? paise : null;
}

const awbOf = (value) => String(value ?? '').trim().toUpperCase();
const orderNumberOf = (value) => String(value ?? '').trim().replace(/^#/, '').toUpperCase();
const REVIEWABLE = new Set(['amount_mismatch', 'courier_amount_unavailable', 'order_amount_unavailable']);
let adjustmentSchema;

function ensureAdjustmentSchema() {
  adjustmentSchema ||= sequelize.query(`CREATE TABLE IF NOT EXISTS cod_remittance_adjustments (
    payout_date DATE NOT NULL, awb VARCHAR(100) NOT NULL, order_number VARCHAR(100) NOT NULL,
    reason VARCHAR(500) NOT NULL, reviewed_by INT NOT NULL, reviewed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (payout_date, awb, order_number)
  ) ENGINE=InnoDB`).catch(error => { adjustmentSchema = null; throw error; });
  return adjustmentSchema;
}

async function readAdjustments(date) {
  try {
    return await sequelize.query(`SELECT awb, order_number, reason, reviewed_at FROM cod_remittance_adjustments
      WHERE payout_date = :date`, { replacements: { date }, type: QueryTypes.SELECT });
  } catch (error) {
    if (error.original?.code === 'ER_NO_SUCH_TABLE') return [];
    throw error;
  }
}

function csvAmountsByAwb(rows) {
  const bad = (message) => { throw Object.assign(new Error(message), { status: 400 }); };
  if (!Array.isArray(rows) || !rows.length || rows.length > 20000) {
    bad('The iThink export must contain 1 to 20,000 rows for this date.');
  }
  const byAwb = new Map();
  for (const row of rows) {
    if (![row?.awb, row?.orderNumber, row?.price].every((value) => typeof value === 'string')) {
      bad('An export row has an invalid AWB, order number, or price.');
    }
    const awb = awbOf(row.awb);
    const orderNumber = orderNumberOf(row.orderNumber);
    const amountPaise = parseRupees(row.price);
    if (!/^[A-Z0-9_-]{1,100}$/.test(awb) || !/^[A-Z0-9_-]{1,100}$/.test(orderNumber) || amountPaise == null || amountPaise < 0) {
      bad('An export row has an invalid AWB, order number, or price.');
    }
    const previous = byAwb.get(awb);
    if (previous && (previous.orderNumber !== orderNumber || previous.amountPaise !== amountPaise)) {
      bad('The export contains conflicting rows for the same AWB.');
    }
    byAwb.set(awb, { orderNumber, amountPaise });
  }
  return byAwb;
}

async function configuredAccounts() {
  const Brand = require('../model/brandModel.js');
  const brands = await Brand.findAll({ where: { status: 'active' }, attributes: ['id'] });
  const providers = await Promise.allSettled(brands.map(async ({ id }) => {
    const provider = await getShippingProvider(id);
    await provider.initialize();
    return provider;
  }));
  const accounts = new Map();
  for (const result of providers) {
    if (result.status !== 'fulfilled') continue;
    const provider = result.value;
    if (provider.accessToken && provider.secretKey &&
        (process.env.NODE_ENV !== 'production' || provider.env === 'production')) {
      // Brand settings can resolve to the same shared courier account.
      accounts.set(JSON.stringify([provider.env, provider.accessToken, provider.secretKey]), provider);
    }
  }
  return { accounts: [...accounts.values()], setupFailed: providers.some((result) => result.status === 'rejected') };
}

async function reconcileCod(date, csvRows) {
  const csvByAwb = csvRows === undefined ? null : csvAmountsByAwb(csvRows);
  const { accounts, setupFailed } = await configuredAccounts();
  if (!accounts.length) return setupFailed
    ? { status: 'unavailable', rows: [], issues: ['account_setup_failed'] }
    : { status: 'not_configured', rows: [] };
  const checks = await Promise.allSettled(accounts.map(async (provider) => provider.getCodRemittance(date)));
  const reports = checks.flatMap((check) => check.status === 'fulfilled' ? [check.value] : []);
  const issues = new Set(reports.flatMap((report) => report.issues || []));
  if (setupFailed) issues.add('account_setup_failed');
  if (reports.length !== accounts.length) issues.add('provider_error');
  const summariesComplete = !setupFailed && reports.length === accounts.length && reports.every((report) => Array.isArray(report.summary));
  const shipmentsComplete = !setupFailed && reports.length === accounts.length && reports.every((report) => Array.isArray(report.shipments));
  const shipmentsAvailable = reports.some((report) => Array.isArray(report.shipments));
  if (!shipmentsAvailable && !reports.some((report) => Array.isArray(report.summary))) {
    return { status: 'unavailable', rows: [], ...(issues.size ? { issues: [...issues] } : {}) };
  }

  const byAwb = new Map();
  for (const entry of reports.flatMap((report) => report.shipments || [])) {
    const awb = awbOf(entry?.airway_bill_no);
    if (!/^[A-Z0-9_-]{1,100}$/.test(awb)) continue;
    const amountPaise = parseRupees(entry.price);
    const saved = byAwb.get(awb);
    if (!saved) {
      byAwb.set(awb, { awb, amountPaise });
    } else if (saved.amountPaise == null) {
      saved.amountPaise = amountPaise;
    } else if (amountPaise != null && saved.amountPaise !== amountPaise) {
      saved.conflict = true;
    }
  }

  const matches = new Map();
  const keys = [...byAwb.keys()];
  for (let offset = 0; offset < keys.length; offset += 300) {
    const orders = await sequelize.query(`SELECT s.waybill, s.tracking_number, o.shipping_waybill,
        o.tracking_number AS order_tracking_number, o.order_number, o.final_amount, o.payment_type,
        (o.status = 'delivered' OR EXISTS (
          SELECT 1 FROM order_status_history h WHERE h.order_id = o.id AND h.status = 'delivered'
        )) AS delivery_confirmed
      FROM orders o LEFT JOIN order_shipments s ON s.order_id = o.id
      WHERE (s.id IS NULL OR LOWER(s.provider) = 'ithink')
        AND (s.waybill IN (:awb) OR s.tracking_number IN (:awb)
          OR o.shipping_waybill IN (:awb) OR o.tracking_number IN (:awb))`,
    { replacements: { awb: keys.slice(offset, offset + 300) }, type: QueryTypes.SELECT });
    for (const order of orders) {
      const waybills = [order.waybill, order.tracking_number, order.shipping_waybill, order.order_tracking_number];
      for (const key of new Set(waybills.filter(Boolean).map((awb) => String(awb).trim().toUpperCase()))) {
        if (!byAwb.has(key)) continue;
        if (!matches.has(key)) matches.set(key, new Map());
        matches.get(key).set(order.order_number, order);
      }
    }
  }

  const rows = [...byAwb.values()].map(({ awb, amountPaise: apiAmount, conflict }) => {
    const orders = matches.get(awb);
    const order = orders?.size === 1 ? orders.values().next().value : null;
    const expectedPaise = order ? parseRupees(order.final_amount) : null;
    const exported = csvByAwb?.get(awb);
    // The courier API must report the AWB for this payout date. A CSV can
    // supply the missing amount only for the same unambiguous website order.
    const fromCsv = apiAmount == null && !conflict && order &&
      exported && exported.orderNumber === orderNumberOf(order.order_number);
    const amountPaise = fromCsv ? exported.amountPaise : apiAmount;
    const status = conflict || orders?.size > 1 ? 'conflict' : !order ? 'missing'
      : String(order.payment_type).toLowerCase() !== 'cod' ? 'not_cod'
      : amountPaise == null ? 'courier_amount_unavailable'
      : expectedPaise == null ? 'order_amount_unavailable'
      : !Number(order.delivery_confirmed) ? 'delivery_not_confirmed'
      : amountPaise === expectedPaise ? 'matched' : 'amount_mismatch';
    return { awb, amountPaise, status, orderNumber: order?.order_number || null, expectedPaise,
      reviewable: REVIEWABLE.has(status) && Boolean(Number(order?.delivery_confirmed)),
      ...(fromCsv ? { amountSource: 'csv' } : {}) };
  });
  if (rows.some((row) => row.reviewable)) {
    const adjustments = new Map((await readAdjustments(date)).map((row) =>
      [`${row.awb}:${orderNumberOf(row.order_number)}`, row]));
    for (const row of rows) {
      const adjustment = row.reviewable && adjustments.get(`${row.awb}:${orderNumberOf(row.orderNumber)}`);
      if (adjustment) {
        row.status = 'manual_adjustment';
        row.adjustment = { reason: adjustment.reason, reviewedAt: adjustment.reviewed_at };
        row.reviewable = false;
      }
    }
  }
  const amounts = reports.flatMap((report) => (report.summary || []).map((entry) => parseRupees(entry?.cod_remitted)));
  const payoutUnknown = reports.some((report) => Array.isArray(report.summary) && !report.summary.length && report.shipments?.length)
    || amounts.some((value) => value == null);
  if (payoutUnknown) issues.add('payout_unavailable');
  const complete = summariesComplete && shipmentsComplete && !payoutUnknown;
  const netRemittedPaise = summariesComplete && !payoutUnknown && (amounts.length || (shipmentsComplete && !rows.length))
    ? amounts.reduce((sum, value) => sum + value, 0) : null;
  return { status: complete ? 'ok' : 'partial', netRemittedPaise, rows, shipmentsAvailable,
    ...(issues.size ? { issues: [...issues] } : {}),
    matched: rows.filter((row) => row.status === 'matched').length,
    ...(csvByAwb ? { csvApplied: rows.filter((row) => row.amountSource === 'csv').length } : {}) };
}

async function recordCodAdjustment(date, input, staffId) {
  const awb = awbOf(input.awb);
  const orderNumber = orderNumberOf(input.orderNumber);
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!/^[A-Z0-9_-]{1,100}$/.test(awb) || !/^[A-Z0-9_-]{1,100}$/.test(orderNumber) ||
      !reason || reason.length > 500 || !staffId) {
    throw Object.assign(new Error('Provide a shipment, its order number, and a review note of up to 500 characters.'), { status: 400 });
  }

  const report = await reconcileCod(date);
  const row = report.rows.find((item) => item.awb === awb && orderNumberOf(item.orderNumber) === orderNumber);
  if (row?.adjustment) return row.adjustment;
  if (!row?.reviewable) {
    throw Object.assign(new Error('This shipment is no longer eligible for manual adjustment. Check the remittance again.'), { status: 409 });
  }

  await ensureAdjustmentSchema();
  await sequelize.query(`INSERT INTO cod_remittance_adjustments (payout_date, awb, order_number, reason, reviewed_by)
    VALUES (:date, :awb, :orderNumber, :reason, :staffId)
    ON DUPLICATE KEY UPDATE payout_date = payout_date`,
  { replacements: { date, awb, orderNumber, reason, staffId } });
  const recorded = (await readAdjustments(date)).find((item) => item.awb === awb && item.order_number === orderNumber);
  return { reason: recorded.reason, reviewedAt: recorded.reviewed_at };
}

module.exports = { reconcileCod, parseRupees, recordCodAdjustment };
