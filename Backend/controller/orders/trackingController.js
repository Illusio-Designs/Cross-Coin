const { Op } = require('sequelize');
const { logger } = require('../../config/logging.js');
const { Order } = require('../../model/orderModel.js');
const { OrderItem } = require('../../model/orderItemModel.js');
const { OrderStatusHistory } = require('../../model/orderStatusHistoryModel.js');
const { Product } = require('../../model/productModel.js');
const { ProductImage } = require('../../model/productImageModel.js');
const { ProductVariation } = require('../../model/productVariationModel.js');
const { ShippingAddress } = require('../../model/shippingAddressModel.js');
const { User } = require('../../model/userModel.js');

const MILESTONES = [
  'pending', 'awaiting_confirmation', 'confirmed', 'processing', 'booked',
  'pickup initiated', 'manifested', 'shipped', 'in transit', 'out for delivery',
  'delivered', 'undelivered', 'exception', 'rto', 'rto delivered', 'returned_rto',
  'return_initiated', 'cancelled', 'order cancelled',
];

async function getCustomerDetails(order, userId) {
  const details = await Order.findOne({
    where: { id: order.id, brand_id: order.brand_id, user_id: userId },
    attributes: [
      'id', 'total_amount', 'shipping_fee', 'discount_amount', 'final_amount',
      'payment_type', 'payment_status', 'tracking_number', 'shipping_waybill', 'tracking_url',
    ],
    include: [
      { model: User, as: 'User', attributes: ['email', 'username'], required: false },
      {
        model: ShippingAddress, as: 'ShippingAddress',
        attributes: ['full_name', 'address', 'city', 'state', 'pincode', 'phone'],
        required: false,
      },
      {
        model: OrderItem, as: 'OrderItems',
        attributes: ['id', 'quantity', 'price', 'subtotal'],
        include: [
          {
            model: Product, as: 'Product', attributes: ['id', 'name', 'slug'],
            include: [{ model: ProductImage, as: 'ProductImages', attributes: ['image_url'], separate: true }],
          },
          {
            model: ProductVariation, as: 'ProductVariation', attributes: ['id', 'sku', 'price', 'attributes'],
            required: false,
            include: [{ model: ProductImage, as: 'VariationImages', attributes: ['image_url'], separate: true }],
          },
        ],
      },
    ],
  });
  if (!details) return null;

  const {
    User: customer, ShippingAddress: address, OrderItems: items, ...fields
  } = details.get({ plain: true });
  return {
    fields,
    customer: { type: 'registered', info: customer },
    shipping_address: address,
    items: items.map((item) => {
      const { Product: product, ProductVariation: variation } = item;
      return {
        id: item.id,
        product: product ? {
          id: product.id, name: product.name, slug: product.slug,
          image: variation?.VariationImages?.[0]?.image_url || product.ProductImages?.[0]?.image_url || null,
        } : null,
        variation: variation ? { id: variation.id, sku: variation.sku, price: variation.price, attributes: variation.attributes } : null,
        quantity: item.quantity,
        price: item.price,
        total_price: item.subtotal,
      };
    }),
  };
}

async function track(req, res, reference, conditions) {
  res.set('Cache-Control', 'private, no-store');
  if (!reference || reference.length > 100) {
    return res.status(400).json({ success: false, message: 'Enter a valid order or tracking number' });
  }

  const notFound = () => res.status(404).json({ success: false, message: 'Order not found' });
  if ((req.headers['x-brand-name'] || req.query.brand) && !req.brandId) return notFound();

  try {
    const order = await Order.findOne({
      where: { ...conditions, ...(req.brandId ? { brand_id: req.brandId } : {}) },
      attributes: ['id', 'brand_id', 'user_id', 'order_number', 'status', 'courier_name', 'createdAt'],
    });
    if (!order) return notFound();

    const status_history = await OrderStatusHistory.findAll({
      where: { order_id: order.id, status: { [Op.in]: MILESTONES } },
      attributes: ['status', 'createdAt'],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
      limit: 50,
      raw: true,
    });
    const data = {
      order: {
        order_number: order.order_number,
        status: order.status,
        courier_name: order.courier_name,
        created_at: order.createdAt,
      },
      status_history: status_history.map(({ status, createdAt }) => ({ status, created_at: createdAt })),
      verified: false,
    };

    if (req.user?.id && String(req.user.id) === String(order.user_id)) {
      const details = await getCustomerDetails(order, req.user.id);
      if (details) {
        const { fields, ...privateDetails } = details;
        Object.assign(data.order, fields);
        Object.assign(data, privateDetails, { verified: true });
      }
    }

    return res.json({ success: true, data });
  } catch (err) {
    logger.error('Order tracking lookup failed:', err);
    return res.status(500).json({ success: false, message: 'Failed to track order' });
  }
}

module.exports.trackOrderByOrderNumber = (req, res) => {
  const reference = req.params.order_number?.trim();
  return track(req, res, reference, { order_number: reference });
};

module.exports.trackOrderByAWB = (req, res) => {
  const reference = (req.query.awb || req.query.awb_number)?.trim();
  return track(req, res, reference, {
    [Op.or]: ['tracking_number', 'shipping_waybill', 'shipping_tracking_number']
      .map((field) => ({ [field]: reference })),
  });
};
