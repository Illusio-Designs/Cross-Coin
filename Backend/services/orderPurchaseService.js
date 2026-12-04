'use strict';

async function sendOrderPurchase(payload, { metaOnly = false } = {}) {
  const { sendFacebookEvent } = require('../integration/facebookPixel.js');
  const events = [Promise.resolve().then(() => sendFacebookEvent('Purchase', payload))];
  if (!metaOnly) {
    const { sendGAEvent } = require('../integration/googleAnalytics.js');
    events.push(Promise.resolve().then(() => sendGAEvent('purchase', payload)));
  }
  const results = await Promise.allSettled(events);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}

// Native captures for an already-saved order may arrive without a browser.
async function sendLinkedOrderPurchase(order, req) {
  const { OrderItem } = require('../model/orderItemModel.js');
  const { Product } = require('../model/productModel.js');
  const { User } = require('../model/userModel.js');
  const { GuestUser } = require('../model/guestUserModel.js');
  const { ShippingAddress } = require('../model/shippingAddressModel.js');
  const [items, user, guest, address] = await Promise.all([
    OrderItem.findAll({
      where: { order_id: order.id },
      include: [{ model: Product, as: 'Product', attributes: ['id', 'name'] }],
    }),
    order.user_id ? User.findByPk(order.user_id, { attributes: ['email', 'username'] }) : null,
    order.guest_user_id ? GuestUser.findByPk(order.guest_user_id, { attributes: ['email', 'firstName', 'lastName', 'phone'] }) : null,
    order.shipping_address_id ? ShippingAddress.findByPk(order.shipping_address_id) : null,
  ]);
  const [firstName, ...lastNameParts] = (user?.username || '').trim().split(/\s+/);
  const amount = Number(order.final_amount);
  await sendOrderPurchase({
    brand_id: order.brand_id,
    external_id: order.user_id || null,
    order_number: order.order_number,
    total_amount: amount,
    final_amount: amount,
    currency: 'INR',
    email: user?.email || guest?.email || null,
    phone: address?.phone || guest?.phone || null,
    first_name: firstName || guest?.firstName || null,
    last_name: lastNameParts.join(' ') || guest?.lastName || null,
    zip_code: address?.pincode || null,
    city: address?.city || null,
    state: address?.state || null,
    country: 'in',
    ip_address: req?.ip || null,
    user_agent: req?.headers?.['user-agent'] || null,
    fbc: req?.body?.fbc || req?.cookies?._fbc || null,
    fbp: req?.body?.fbp || req?.cookies?._fbp || null,
    ga_client_id: req?.body?.ga_client_id || null,
    ga_session_id: req?.body?.ga_session_id || null,
    ga_session_number: req?.body?.ga_session_number || null,
    marketing_consent: req?.body?.marketing_consent,
    consent_session_id: req?.cookies?.session_id || null,
    items: items.map((item) => ({
      product_id: item.product_id, variation_id: item.variation_id, quantity: item.quantity, price: Number(item.price) || 0, name: item.Product?.name || '',
    })),
  });
}

module.exports = { sendOrderPurchase, sendLinkedOrderPurchase };
