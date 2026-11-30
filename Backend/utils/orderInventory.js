const INVENTORY_HOLD_NOTE = 'Inventory shortage — review before shipping';

function hasInventoryHold(order) {
  return order.status === 'exception' && String(order.notes || '').includes(INVENTORY_HOLD_NOTE);
}

// Take only units we actually have. The exact deduction is kept on each line
// so a later cancellation cannot restore units that were never reserved.
async function deductOrderStock(lines, ProductVariation, transaction) {
  const byVariation = new Map();
  for (const line of lines) {
    const id = Number(line.variation_id);
    if (!byVariation.has(id)) byVariation.set(id, []);
    byVariation.get(id).push(line);
  }
  let shortage = false;
  for (const id of [...byVariation.keys()].sort((a, b) => a - b)) {
    const variation = id && await ProductVariation.findByPk(id, { transaction, lock: true });
    const originalStock = Number(variation?.stock) || 0;
    let remaining = Math.max(0, originalStock);
    for (const line of byVariation.get(id)) {
      const deducted = Math.min(remaining, line.quantity);
      line.stock_deducted_quantity = deducted;
      remaining -= deducted;
      if (deducted < line.quantity) shortage = true;
    }
    if (remaining !== originalStock) await variation.update({ stock: remaining }, { transaction });
  }
  return shortage;
}

module.exports = { INVENTORY_HOLD_NOTE, hasInventoryHold, deductOrderStock };
