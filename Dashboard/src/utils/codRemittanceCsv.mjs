import { parse } from 'csv-parse/browser/esm/sync';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function isoDate(date) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  const parts = date.toLowerCase().match(/^(\d{1,2})\s+([a-z]{3})\s+(\d{4})$/);
  if (!parts) return null;
  const [, day, month, year] = parts;
  const monthNumber = MONTHS.indexOf(month) + 1;
  return monthNumber ? `${year}-${String(monthNumber).padStart(2, '0')}-${day.padStart(2, '0')}` : null;
}

export function remittanceShipments(text, date) {
  let records;
  try {
    records = parse(text, { bom: true, trim: true, skip_empty_lines: true });
  } catch {
    throw new Error('This CSV could not be read. Download the remittance details CSV from iThink and try again.');
  }
  const [header = [], ...rows] = records;
  const names = header.map((name) => name.toLowerCase());
  const columns = ['awb no.', 'order no.', 'price', 'remittance date'].map((name) => names.indexOf(name));
  if (columns.includes(-1)) throw new Error('Use the iThink export with AWB No., Order No., Price, and Remittance Date columns.');
  const [awb, orderNumber, price, remittanceDate] = columns;
  const shipments = rows.filter((row) => isoDate(row[remittanceDate]) === date)
    .map((row) => ({ awb: row[awb], orderNumber: row[orderNumber], price: row[price] }));
  if (!shipments.length) throw new Error('The CSV has no shipments for the selected remittance date.');
  return shipments;
}
