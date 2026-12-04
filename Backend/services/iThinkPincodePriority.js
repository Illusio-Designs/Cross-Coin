const { sequelize } = require('../config/db.js');
const { logger } = require('../config/logging.js');

const DEFAULT_MONTH = '2026-11';
const DEFAULT_PRIORITIES = require('../config/ithink-pincode-priority-2026-11.json');
const BUNDLED = { month: DEFAULT_MONTH, priorities: DEFAULT_PRIORITIES, source: 'bundled' };
const COURIERS = new Set(['delhivery', 'bluedart', 'shadowfax', 'xpressbees', 'ekart', 'dtdc', 'pikndel', 'amazon']);
const MAX_ROWS = 40000;
const CACHE_LIFETIME = 60_000;
let cache;
let loading;

function invalid(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function parsePriorityWorkbook(buffer) {
  if (!buffer || buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) throw invalid('Choose an .xlsx courier priority workbook.');
  const XLSX = require('xlsx');
  let book;
  try {
    book = XLSX.read(buffer, { type: 'buffer', sheetRows: MAX_ROWS + 3, sheets: 0 });
  } catch {
    throw invalid('Could not read this .xlsx workbook.');
  }
  const sheet = book.Sheets[book.SheetNames[0]];
  const rows = sheet ? XLSX.utils.sheet_to_json(sheet, { header: 1, blankrows: true }) : [];
  const norm = (value) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const headers = rows[0]?.map(norm) || [];
  const pinColumn = headers.indexOf('pincode');
  const courierColumn = headers.indexOf('best delivery courier');
  if (pinColumn < 0 || courierColumn < 0) throw invalid('The first sheet must have Pincode and Best delivery courier columns.');
  if (rows.length >= MAX_ROWS + 3) throw invalid('Use a workbook with at most 40,000 pincodes.');
  const priorities = {};
  for (let i = 1; i < rows.length; i += 1) {
    const [pin, courier] = [norm(rows[i][pinColumn]), norm(rows[i][courierColumn]).replace(/\s/g, '')];
    if (i === 1 && !pin && courier === 'courier') continue;
    if (!pin && !courier && !rows[i].some((value) => norm(value))) continue;
    if (!/^[1-9]\d{5}$/.test(pin)) throw invalid(`Row ${i + 1} needs a six-digit pincode.`);
    if (!COURIERS.has(courier)) throw invalid(`Row ${i + 1} has an unsupported or missing courier.`);
    if (Object.hasOwn(priorities, pin)) throw invalid(`Row ${i + 1} repeats pincode ${pin}.`);
    priorities[pin] = courier;
  }
  if (!Object.keys(priorities).length) throw invalid('The workbook contains no pincodes.');
  return priorities;
}

async function ensureTable() {
  await sequelize.query(`CREATE TABLE IF NOT EXISTS ithink_pincode_priority (
    id TINYINT PRIMARY KEY,
    priority_month CHAR(7) NOT NULL,
    priorities MEDIUMTEXT NOT NULL,
    updated_at DATETIME NOT NULL
  ) ENGINE=InnoDB`);
}

async function readSnapshot() {
  const [[record]] = await sequelize.query(
    'SELECT priority_month, priorities, updated_at FROM ithink_pincode_priority WHERE id = 1'
  );
  return record && record.priority_month >= DEFAULT_MONTH
    ? { month: record.priority_month, priorities: JSON.parse(record.priorities), updatedAt: record.updated_at, source: 'upload' }
    : BUNDLED;
}

async function getSnapshot() {
  if (cache && cache.expiresAt > Date.now()) return cache.snapshot;
  if (!loading) {
    loading = readSnapshot().then((snapshot) => {
      cache = { snapshot, expiresAt: Date.now() + CACHE_LIFETIME };
      return snapshot;
    }).finally(() => { loading = undefined; });
  }
  return loading;
}

async function getCourierPriority(pin) {
  try {
    return (await getSnapshot()).priorities[pin] || null;
  } catch (error) {
    if (cache?.expiresAt <= Date.now() || !cache) {
      logger.warn(`iThink pincode priorities unavailable. Using last known rules: ${error.message}`);
      cache = { snapshot: cache?.snapshot || BUNDLED, expiresAt: Date.now() + CACHE_LIFETIME };
    }
    return cache.snapshot.priorities[pin] || null;
  }
}

function summary({ month, priorities, updatedAt, source }) {
  return { month, count: Object.keys(priorities).length, updatedAt, source };
}

async function importWorkbook(buffer, month) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month < DEFAULT_MONTH) {
    throw invalid('Choose a valid month from November 2026 onwards.');
  }
  const priorities = parsePriorityWorkbook(buffer);
  await sequelize.query(`INSERT INTO ithink_pincode_priority (id, priority_month, priorities, updated_at)
    VALUES (1, :month, :priorities, NOW())
    ON DUPLICATE KEY UPDATE
      priorities = IF(priority_month <= :month, :priorities, priorities),
      updated_at = IF(priority_month <= :month, NOW(), updated_at),
      priority_month = GREATEST(priority_month, :month)`, {
    replacements: { month, priorities: JSON.stringify(priorities) },
  });
  const snapshot = await readSnapshot();
  cache = { snapshot, expiresAt: Date.now() + CACHE_LIFETIME };
  if (snapshot.month > month) throw invalid(`The ${snapshot.month} workbook is already active. Upload the same or a later month.`);
  return summary(snapshot);
}

module.exports = { ensureTable, getCourierPriority, getSummary: async () => summary(await readSnapshot()), importWorkbook, parsePriorityWorkbook };
