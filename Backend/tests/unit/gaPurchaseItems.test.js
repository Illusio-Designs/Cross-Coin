jest.mock('../../model/productModel.js', () => ({ Product: { findAll: jest.fn() } }));
jest.mock('../../model/productVariationModel.js', () => ({ ProductVariation: { findAll: jest.fn() } }));

const { Product } = require('../../model/productModel.js');
const { ProductVariation } = require('../../model/productVariationModel.js');
const { gaPurchaseItems } = require('../../services/gaPurchaseItems.js');

test('a hosted checkout uses catalog names, final unit prices and color variants for GA4 purchases', async () => {
  Product.findAll.mockResolvedValue([{ id: 12, name: 'Everyday Socks' }]);
  ProductVariation.findAll.mockResolvedValue([
    { id: 21, productId: 12, attributes: { color: ['Baby Pink'], size: 'Free size' } },
    { id: 22, productId: 12, attributes: '{"Colour":"Black"}' },
  ]);
  const items = await gaPurchaseItems([
    { product_id: 12, name: '', variation_id: 21, price: '199.50', quantity: 2 },
    { product_id: 12, name: '', variation_id: 22, price: '199.51', quantity: 1 },
  ]);
  expect(items).toEqual([
    { item_id: '12', item_name: 'Everyday Socks', item_variant: 'Baby Pink', price: 199.5, quantity: 2 },
    { item_id: '12', item_name: 'Everyday Socks', item_variant: 'Black', price: 199.51, quantity: 1 },
  ]);
  expect(Product.findAll).toHaveBeenCalledWith({ where: { id: [12] }, attributes: ['id', 'name'] });
});
