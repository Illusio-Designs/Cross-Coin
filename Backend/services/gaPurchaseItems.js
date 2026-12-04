function colorFromVariation(variation) {
  let attrs = variation?.attributes;
  if (typeof attrs === 'string') {
    try { attrs = JSON.parse(attrs); } catch { return undefined; }
  }
  const entry = Object.entries(attrs || {}).find(([name]) => /^(color|colour)$/i.test(name.trim()));
  const value = Array.isArray(entry?.[1]) ? entry[1][0] : entry?.[1];
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

async function gaPurchaseItems(lines) {
  const productIds = [...new Set(lines.filter((line) => !line.name?.trim()).map((line) => line.product_id).filter(Boolean))];
  const variationIds = [...new Set(lines.map((line) => line.variation_id).filter(Boolean))];
  const [products, variants] = await Promise.all([
    productIds.length ? require('../model/productModel.js').Product.findAll({ where: { id: productIds }, attributes: ['id', 'name'] }) : [],
    variationIds.length ? require('../model/productVariationModel.js').ProductVariation.findAll({
      where: { id: variationIds }, attributes: ['id', 'productId', 'attributes'],
    }) : [],
  ]);
  const names = new Map(products.map((product) => [String(product.id), product.name]));
  const colors = new Map(variants.map((variant) => [`${variant.productId}/${variant.id}`, colorFromVariation(variant)]));
  return lines.flatMap((line) => {
    const id = String(line.product_id ?? line.item_id ?? '').trim();
    if (!id) return [];
    const variant = colors.get(`${id}/${line.variation_id}`);
    const price = Number(line.price ?? line.unit_price);
    const quantity = Number(line.quantity);
    return [{
      item_id: id,
      item_name: line.name?.trim() || names.get(id) || line.item_name?.trim() || `Product ${id}`,
      price: Number.isFinite(price) && price >= 0 ? price : 0,
      quantity: Number.isInteger(quantity) && quantity > 0 ? quantity : 1,
      ...(variant ? { item_variant: variant } : {}),
    }];
  });
}

module.exports = { gaPurchaseItems, colorFromVariation };
