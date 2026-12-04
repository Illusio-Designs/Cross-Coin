const normalizeAwb = (value) => String(value ?? '').trim().toUpperCase().replace(/^0+(?=\d+$)/, '');

function findTrackingEntry(data, waybill) {
  if (!data || typeof data !== 'object') return null;
  const expected = normalizeAwb(waybill);
  if (!expected) return null;
  const identity = (row) => row.awb_number ?? row.awb ?? row.waybill ?? row.awb_no ?? row.AWBNumber;
  if (!Array.isArray(data) && normalizeAwb(identity(data)) === expected) return data;
  for (const [key, row] of Object.entries(data)) {
    if (!row || typeof row !== 'object') continue;
    const reported = identity(row);
    if (reported != null ? normalizeAwb(reported) === expected : !Array.isArray(data) && normalizeAwb(key) === expected) return row;
  }
  return null;
}

module.exports = { findTrackingEntry };
