// @generated — DO NOT EDIT. Source: shared/frontend/ecommerceTracking.js
// Edit that file then run: node scripts/sync-frontend-shared.mjs
// Shared GA4 item shape across the storefront catalog and cart.
export function ga4Product(product, price = product.price, quantity = 1, color = product.color) {
  const id = String(product.productId ?? product.product_id ?? product.id ?? '').trim();
  const variant = typeof color === 'string' ? color.trim() : '';
  return {
    item_id: id,
    item_name: String(product.name ?? product.title ?? '').trim() || `Product ${id}`,
    price: Number(price) || 0,
    quantity: Number(quantity) || 1,
    ...(variant ? { item_variant: variant } : {}),
  };
}

export function catalogItemAttributes(product, price = product?.price) {
  return {
    'data-ga-product': product?.productId ?? product?.id,
    'data-ga-name': product?.name ?? product?.title,
    'data-ga-price': price,
  };
}

export function trackCartRemoval(send, ...lines) {
  const items = lines.flatMap((line) => {
    const id = line.productId ?? line.product_id ?? line.id;
    if (id == null) return [];
    const variant = line.variationId ?? line.vid;
    return [{
      item_id: String(id),
      item_name: line.name ?? line.title,
      ...(variant ? { item_variant: String(variant) } : {}),
      price: Number(line.price ?? line.unit) || 0,
      quantity: Number(line.quantity ?? line.qty) || 1,
    }];
  });
  if (!items.length) return;
  send('remove_from_cart', {
    currency: 'INR',
    value: items.reduce((total, item) => total + item.price * item.quantity, 0),
    items,
  });
}

const CARD = '[data-ga-product]';
const PRODUCT_PATH = /^\/(?:products|product)\/[^/]+/;

function catalogItem(card, listId) {
  return {
    item_id: card.dataset.gaProduct,
    item_name: card.dataset.gaName,
    price: Number(card.dataset.gaPrice) || 0,
    item_list_id: listId,
  };
}

function listIdFor(card) {
  const section = card.closest('section[id]');
  return section ? `${window.location.pathname}#${section.id}` : window.location.pathname;
}

export function observeCatalog(send) {
  const seen = new WeakMap();
  const onClick = (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const card = target?.closest(CARD);
    if (!card || target.closest('button, input, select, [role="button"]')) return;
    const link = target.closest('a[href]');
    if (link ? !PRODUCT_PATH.test(link.pathname) : !target.closest('[data-ga-card-navigation]')) return;
    const listId = listIdFor(card);
    send('select_item', { item_list_id: listId, items: [catalogItem(card, listId)] });
  };
  document.addEventListener('click', onClick, true);

  const views = new IntersectionObserver((entries) => {
    const batches = new Map();
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting || !target.isConnected || !target.matches(CARD)) continue;
      const listId = listIdFor(target);
      const item = catalogItem(target, listId);
      const key = JSON.stringify([listId, item.item_id, item.item_name, item.price]);
      if (seen.get(target) === key) continue;
      seen.set(target, key);
      if (!batches.has(listId)) batches.set(listId, []);
      batches.get(listId).push(item);
    }
    for (const [listId, items] of batches) {
      for (let offset = 0; offset < items.length; offset += 200) {
        send('view_item_list', { item_list_id: listId, items: items.slice(offset, offset + 200) });
      }
    }
  });

  const forCards = (node, callback) => {
    if (!(node instanceof Element)) return;
    if (node.matches(CARD)) callback(node);
    node.querySelectorAll(CARD).forEach(callback);
  };
  const observe = (card) => views.observe(card);
  const mutations = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes') {
        views.unobserve(record.target);
        if (record.target.matches(CARD)) observe(record.target);
      }
      record.removedNodes.forEach((node) => forCards(node, (card) => views.unobserve(card)));
      record.addedNodes.forEach((node) => forCards(node, observe));
    }
  });
  mutations.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-ga-product'] });
  document.querySelectorAll(CARD).forEach(observe);

  return () => {
    document.removeEventListener('click', onClick, true);
    mutations.disconnect();
    views.disconnect();
  };
}
