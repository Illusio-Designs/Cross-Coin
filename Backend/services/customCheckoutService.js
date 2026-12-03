const { INVENTORY_HOLD_NOTE, deductOrderStock } = require('../utils/orderInventory.js');
const { assertCatalogPushAccepted } = require('../utils/checkoutCatalog.js');
/**
 * Custom Checkout catalog service (Shiprocket-Checkout-compatible).
 *
 * "Custom checkout" exposes the catalog in the Shopify-like shape the checkout
 * provider consumes:
 *   • pull: seller URLs served by customCheckoutController (products,
 *     collections, collection products)
 *   • push: product create/update webhooks POSTed to the checkout provider
 *     with X-Api-Key + X-Api-HMAC-SHA256 (HMAC of the raw JSON body).
 *
 * Per-brand settings (Dashboard → Settings):
 *   CUSTOM_CHECKOUT_API_KEY      — the key the provider issued
 *   CUSTOM_CHECKOUT_HMAC_SECRET  — shared secret for the HMAC signature
 * Push is silently skipped for brands that haven't configured them.
 */
const { validOverride, createBrandPriceResolver } = require('../utils/brandPrice.js');
const { PACK_QUOTE_ATTRIBUTE, signPackQuote, readPackQuote } = require('../utils/shiprocketPackPricing.js');
const PRICE_QUOTE_ATTRIBUTE = 'cc_checkout_quote';
const crypto = require('crypto');
const { phoneHash } = require('../utils/encryption.js');
const axios = require('axios');
const {
  Product, ProductVariation, ProductImage, Category, Brand,
  Order, OrderItem, Payment, GuestUser, ShippingAddress,
} = require('../model/associations.js');
const { sequelize } = require('../config/db.js');
const { QueryTypes } = require('sequelize');
const settingsHelper = require('./settingsHelper.js');
const { logger } = require('../config/logging.js');

const API_BASE = (process.env.API_URL || 'https://api.crosscoin.in').replace(/\/+$/, '');
const PUSH_PRODUCT_URL = 'https://checkout-api.shiprocket.com/wh/v1/custom/product';
const PUSH_COLLECTION_URL = 'https://checkout-api.shiprocket.com/wh/v1/custom/collection';
const CHECKOUT_TOKEN_URL = 'https://checkout-api.shiprocket.com/api/v1/access-token/checkout';

const absUrl = (u) => {
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u;
  return u.startsWith('/') ? `${API_BASE}${u}` : `${API_BASE}/uploads/products/${u}`;
};

const iso = (d) => { try { return new Date(d).toISOString(); } catch { return new Date().toISOString(); } };
const money = (n) => (Number(n) || 0).toFixed(2);
const cap = (s) => String(s || '').replace(/\b\w/g, (c) => c.toUpperCase());

const parseAttrs = (a) => {
  if (!a) return {};
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { return {}; } }
  if (Array.isArray(a)) {
    return Object.fromEntries(a.filter((entry) => typeof entry?.key === 'string').map(({ key, value }) => [key, value]));
  }
  return a && typeof a === 'object' ? a : {};
};

// ── Shared product mapper ────────────────────────────────────────────────────
// Maps one Product row (with ProductVariations, ProductImages, Category
// includes) to the checkout provider's product shape.
function mapProduct(p, { vendor = '' } = {}) {
  // productIncludes scopes Brands to one site before catalog mapping.
  const sitePrice = p.Brands?.length === 1 ? validOverride(p.Brands[0].ProductBrand?.price_override) : null;
  const images = p.ProductImages || [];
  const primary = images.find((i) => i.is_primary) || images[0] || null;
  const imgSrcFor = (variationId) => {
    const vi = images.find((i) => String(i.variationId) === String(variationId));
    return absUrl((vi || primary)?.image_url || '');
  };

  // Aggregate option names/values across variations (Size, Color, …).
  const optionMap = new Map();
  const variants = (p.ProductVariations || []).map((v) => {
    const attrs = parseAttrs(v.attributes);
    const optionValues = {};
    for (const [k, val] of Object.entries(attrs)) {
      if (String(k).startsWith('_')) continue;
      const vals = (Array.isArray(val) ? val : [val]).map((x) => String(x).trim()).filter(Boolean);
      if (!vals.length) continue;
      const key = cap(k);
      // Only short, selector-ish attributes become options (size/color style);
      // long merchandising attributes stay out of the checkout option grid.
      if (!['Size', 'Color', 'Colour', 'Volume'].includes(key)) continue;
      optionValues[key] = vals[0];
      const set = optionMap.get(key) || new Set();
      vals.forEach((x) => set.add(x));
      optionMap.set(key, set);
    }
    if (!Object.keys(optionValues).length) {
      optionValues.Title = v.sku || 'Default';
      const set = optionMap.get('Title') || new Set();
      set.add(optionValues.Title);
      optionMap.set('Title', set);
    }
    return {
      id: Number(v.id),
      title: Object.values(optionValues).join(' / ') || v.sku || 'Default',
      price: money(sitePrice ?? v.price),
      compare_at_price: v.comparePrice != null && Number(v.comparePrice) > 0 ? money(v.comparePrice) : null,
      sku: v.sku || '',
      created_at: iso(v.createdAt),
      updated_at: iso(v.updatedAt),
      taxable: true,
      quantity: Math.max(0, Number(v.stock) || 0),
      grams: 0,
      weight: 0,
      weight_unit: 'kg',
      image: { src: imgSrcFor(v.id) },
      option_values: optionValues,
    };
  });

  return {
    id: Number(p.id),
    title: p.name || '',
    body_html: p.description || '',
    vendor,
    product_type: p.Category?.name || '',
    created_at: iso(p.createdAt),
    handle: p.slug || String(p.id),
    updated_at: iso(p.updatedAt),
    tags: '',
    status: String(p.status || 'active') === 'active' ? 'active' : 'draft',
    variants,
    options: [...optionMap.entries()].map(([name, values]) => ({ name, values: [...values] })),
    image: { src: absUrl(primary?.image_url || '') },
  };
}

// Product-list pull (GET /products): EXACTLY the keys and order of Shiprocket
// Checkout's sample response — nothing extra. Dates in India time with the
// offset written out (2026-10-21T14:16:03+05:30), like their sample.
const isoIst = (d) => {
  const t = new Date(d);
  if (Number.isNaN(t.getTime())) return isoIst(new Date());
  return new Date(t.getTime() + 330 * 60000).toISOString().slice(0, 19) + '+05:30';
};
function mapProductStrict(p, opts = {}) {
  const full = mapProduct(p, opts);
  const src = new Map((p.ProductVariations || []).map((v) => [Number(v.id), v]));
  return {
    id: full.id,
    title: full.title,
    body_html: full.body_html,
    vendor: full.vendor,
    product_type: full.product_type,
    created_at: isoIst(p.createdAt),
    handle: full.handle,
    updated_at: isoIst(p.updatedAt),
    tags: full.tags,
    status: full.status,
    variants: full.variants.map((v) => {
      const row = src.get(Number(v.id)) || {};
      return {
        id: v.id,
        title: v.title,
        price: v.price,
        sku: v.sku,
        created_at: isoIst(row.createdAt),
        updated_at: isoIst(row.updatedAt),
        taxable: v.taxable,
        grams: v.grams,
        image: { src: v.image.src },
        weight: v.weight,
        weight_unit: v.weight_unit,
      };
    }),
    image: { src: full.image.src },
  };
}

// Exactly the keys and order of Shiprocket Checkout's collections sample.
function mapCollection(c) {
  return {
    id: Number(c.id),
    updated_at: isoIst(c.updatedAt),
    body_html: c.description || '',
    handle: c.slug || String(c.id),
    image: { src: absUrl(c.image || '') },
    title: c.name || '',
    created_at: isoIst(c.createdAt),
  };
}

// Standard includes for a checkout product query, scoped to one brand.
const productIncludes = (brandId) => [
  { model: Brand, as: 'Brands', attributes: ['id', 'name'], through: { attributes: ['price_override'] }, required: true, where: { id: brandId } },
  { model: ProductVariation, as: 'ProductVariations', required: false },
  { model: ProductImage, as: 'ProductImages', required: false },
  { model: Category, required: false },
];

// ── Push webhook ────────────────────────────────────────────────────────────
// Is the checkout provider set up for this store (API key + secret saved)?
async function isConfigured(brandId) {
  return !!(await getPushConfig(brandId));
}

async function getPushConfig(brandId) {
  const [apiKey, secret] = await Promise.all([
    settingsHelper.getSetting(brandId, 'CUSTOM_CHECKOUT_API_KEY'),
    settingsHelper.getSetting(brandId, 'CUSTOM_CHECKOUT_HMAC_SECRET'),
  ]);
  if (!apiKey || !secret) return null;
  return { apiKey, secret };
}

// Fire-and-forget push of one product to the checkout provider. Never throws —
// catalog pushes must not break product saves.
// The product exactly as Shiprocket receives it (JSON), or null if not found.
async function productBody(productId, brandId) {
  const p = await Product.findByPk(productId, { include: productIncludes(brandId) });
  if (!p) return null;
  const vendor = p.Brands?.[0]?.name || '';
  return JSON.stringify(mapProduct(p, { vendor }));
}
// Older cache entries did not validate HTTP-200 business rejections. Recheck
// each product once under the acknowledgement-aware catalog contract.
const hashOf = (body) => crypto.createHash('sha1').update(`catalog-ack-v2:${body}`).digest('hex');
// What a checkout depends on: title, status, and per variant its price,
// compare-at price and the exact stock available for each variant.
function checkoutKeyOf(body) {
  try {
    const p = JSON.parse(body);
    return hashOf(JSON.stringify([p.title, p.status, (p.variants || []).map((v) => [v.id, v.price, v.compare_at_price, v.quantity])]));
  } catch { return hashOf(body); }
}
// What Shiprocket last accepted, per brand:product — { full, key } hashes.
// Kept in the database (custom_checkout_pushes), not just in memory: the app
// is restarted by the host after idle time and on every deploy, and with only
// a memory copy each restart made the next tap on every product wait for a
// full upload again.
const pushedHash = new Map();
let pushTableReady = null;
function ensurePushTable() {
  if (!pushTableReady) {
    pushTableReady = sequelize.query(
      `CREATE TABLE IF NOT EXISTS custom_checkout_pushes (
         brand_id INT NOT NULL,
         product_id INT NOT NULL,
         full_hash CHAR(40) NOT NULL,
         key_hash CHAR(40) NOT NULL,
         pushed_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
         PRIMARY KEY (brand_id, product_id)
       ) ENGINE=InnoDB`
    ).catch((e) => { pushTableReady = null; throw e; });
  }
  return pushTableReady;
}
const loadedBrands = new Set();
async function loadPushed(brandId) {
  if (loadedBrands.has(brandId)) return;
  try {
    await ensurePushTable();
    const rows = await sequelize.query('SELECT product_id, full_hash, key_hash FROM custom_checkout_pushes WHERE brand_id = :b',
      { replacements: { b: brandId }, type: QueryTypes.SELECT });
    for (const r of rows) {
      const k = `${brandId}:${r.product_id}`;
      if (!pushedHash.has(k)) pushedHash.set(k, { full: r.full_hash, key: r.key_hash });
    }
    loadedBrands.add(brandId);
  } catch (e) {
    logger.warn('[custom-checkout] push memory load failed: ' + e.message);
  }
}
function rememberPush(brandId, productId, body) {
  const rec = { full: hashOf(body), key: checkoutKeyOf(body) };
  pushedHash.set(`${brandId}:${productId}`, rec);
  ensurePushTable()
    .then(() => sequelize.query(
      `INSERT INTO custom_checkout_pushes (brand_id, product_id, full_hash, key_hash) VALUES (:b, :p, :f, :k)
       ON DUPLICATE KEY UPDATE full_hash = VALUES(full_hash), key_hash = VALUES(key_hash)`,
      { replacements: { b: brandId, p: productId, f: rec.full, k: rec.key }, type: QueryTypes.INSERT }))
    .catch((e) => logger.warn('[custom-checkout] push memory save failed: ' + e.message));
}

async function pushProduct(productId, brandId = 1) {
  try {
    const cfg = await getPushConfig(brandId);
    if (!cfg) return { skipped: 'not_configured' };
    const body = await productBody(productId, brandId);
    if (!body) return { skipped: 'not_found' };
    const hmac = crypto.createHmac('sha256', cfg.secret).update(body, 'utf8').digest('base64');
    const response = await axios.post(PUSH_PRODUCT_URL, body, {
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': cfg.apiKey,
        'X-Api-HMAC-SHA256': hmac,
      },
      timeout: 15000,
    });
    assertCatalogPushAccepted(response.data);
    rememberPush(brandId, productId, body);
    logger.info(`[custom-checkout] pushed product ${productId} (brand ${brandId})`);
    return { pushed: true };
  } catch (err) {
    logger.warn(`[custom-checkout] product push failed (${productId}, brand ${brandId}): ${err?.response?.status || ''} ${err.message}`);
    return { error: err.message, code: err.code, status: err.status || err?.response?.status, provider: err?.response?.data };
  }
}

// Make sure Shiprocket has the current copy of the products in this cart
// before a checkout opens (it prices each pair from its own catalog, and the
// order is rejected later if its prices differ from ours). Reading our copy is
// a quick database read; the shopper's tap waits for the slow call to
// Shiprocket only when the checkout price or inventory changed, or when the
// product was never pushed.
async function ensureProductsPushed(brandId, items) {
  await loadPushed(brandId);
  const quantities = new Map();
  for (const item of items) {
    const id = Number(item.variant_id);
    quantities.set(id, (quantities.get(id) || 0) + Number(item.quantity));
  }
  const requested = [...quantities.keys()];
  if (!requested.length || requested.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    const error = new Error('Invalid product options for checkout'); error.status = 400; throw error;
  }
  const vars = await ProductVariation.findAll({ where: { id: requested, status: 'active' }, attributes: ['id', 'productId', 'stock'] });
  if (vars.length !== requested.length) {
    const error = new Error('Some product options are no longer available'); error.status = 409; throw error;
  }
  if (vars.some((variant) => Number(variant.stock) < quantities.get(Number(variant.id)))) {
    throw Object.assign(new Error('One or more items are out of stock in the requested quantity. Update your cart and try again.'), {
      status: 409, code: 'CHECKOUT_OUT_OF_STOCK',
    });
  }
  const ids = [...new Set(vars.map((v) => v.productId))];
  const results = await Promise.all(ids.map(async (pid) => {
    const body = await productBody(pid, brandId);
    const variants = body ? JSON.parse(body).variants : [];
    const lines = variants.filter((variant) => quantities.has(Number(variant.id))).map((variant) => ({
      variant_id: variant.id, quantity: quantities.get(Number(variant.id)), catalog_data: { price: Number(variant.price) },
    }));
    if (lines.length !== vars.filter((variant) => variant.productId === pid).length) {
      throw Object.assign(new Error('Some product options are no longer available on this store.'), { status: 409, code: 'CHECKOUT_INVALID_ITEMS' });
    }
    if (variants.some((variant) => quantities.has(Number(variant.id)) && Number(variant.quantity) < quantities.get(Number(variant.id)))) {
      throw Object.assign(new Error('One or more items are out of stock in the requested quantity.'), { status: 409, code: 'CHECKOUT_OUT_OF_STOCK' });
    }
    const last = pushedHash.get(`${brandId}:${pid}`);
    if (body && last && last.full === hashOf(body)) return { productId: pid, pushed: 'unchanged', quoteLines: lines };
    if (body && last && last.key === checkoutKeyOf(body)) {
      pushProduct(pid, brandId).catch(() => {}); // stock / edit time only: refresh in the background
      return { productId: pid, pushed: 'background', quoteLines: lines };
    }
    return { productId: pid, ...(await pushProduct(pid, brandId)), quoteLines: lines };
  }));
  if (results.some((r) => r.pushed !== 'unchanged' && r.pushed !== 'background')) {
    noteProviderCall(brandId, { ok: results.every((r) => r.pushed), push: true, method: 'PUSH', path: 'product push',
      results: results.map(({ quoteLines, ...result }) => result) });
  }
  return results;
}

// Push every product of every store that uses Shiprocket Checkout, a few at a
// time, so checkout taps after a restart or deploy don't wait for the push.
async function warmCatalog() {
  try {
    const brands = await Brand.findAll({ attributes: ['id'] });
    for (const b of brands) {
      if (!(await getPushConfig(b.id))) continue;
      const products = await Product.findAll({
        attributes: ['id'],
        include: [{ model: Brand, as: 'Brands', attributes: [], where: { id: b.id }, through: { attributes: [] } }],
      });
      await loadPushed(b.id);
      const queue = products.map((p) => p.id);
      let ok = 0;
      let same = 0;
      const worker = async () => {
        while (queue.length) {
          const pid = queue.shift();
          // Unchanged since the last push (remembered across restarts): skip.
          const body = await productBody(pid, b.id);
          if (body && pushedHash.get(`${b.id}:${pid}`)?.full === hashOf(body)) { same += 1; continue; }
          const r = await pushProduct(pid, b.id);
          if (r.pushed) ok += 1;
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      logger.info(`[custom-checkout] catalog warm-up: ${ok} pushed, ${same} unchanged of ${products.length} (brand ${b.id})`);
    }
  } catch (e) {
    logger.warn('[custom-checkout] catalog warm-up failed: ' + e.message);
  }
}

// Signed POST to the checkout provider: X-Api-Key + base64 HMAC-SHA256 of the
// raw JSON body with the brand's shared secret.
async function signedPost(url, bodyObj, cfg, timeout = 15000) {
  const body = JSON.stringify(bodyObj);
  const hmac = crypto.createHmac('sha256', cfg.secret).update(body, 'utf8').digest('base64');
  return axios.post(url, body, {
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': cfg.apiKey, 'X-Api-HMAC-SHA256': hmac },
    timeout,
  });
}

// Fire-and-forget push of one collection (category) to the checkout provider.
async function pushCollection(categoryId, brandId = 1) {
  try {
    const cfg = await getPushConfig(brandId);
    if (!cfg) return { skipped: 'not_configured' };
    const c = await Category.findByPk(categoryId);
    if (!c) return { skipped: 'not_found' };
    await signedPost(PUSH_COLLECTION_URL, mapCollection(c), cfg);
    logger.info(`[custom-checkout] pushed collection ${categoryId} (brand ${brandId})`);
    return { pushed: true };
  } catch (err) {
    logger.warn(`[custom-checkout] collection push failed (${categoryId}, brand ${brandId}): ${err?.response?.status || ''} ${err.message}`);
    return { error: err.message };
  }
}

// Create a checkout access token for the shopper's cart. The storefront calls
// our endpoint (the HMAC secret never reaches the browser); we sign and
// forward to the provider and hand its response back.
async function createCheckoutToken(brandId, cartData, redirectUrl, { pack = false, quoteLines = [] } = {}) {
  const cfg = await getPushConfig(brandId);
  if (!cfg) { const e = new Error('Custom checkout is not configured for this store'); e.status = 400; throw e; }
  const payload = {
    cart_data: pack || quoteLines.length ? {
      ...cartData,
      custom_attributes: {
        ...cartData.custom_attributes,
        [pack ? PACK_QUOTE_ATTRIBUTE : PRICE_QUOTE_ATTRIBUTE]: signPackQuote(pack ? cartData.items : quoteLines, brandId, cfg.secret),
      },
    } : cartData,
    redirect_url: redirectUrl,
    timestamp: new Date().toISOString(),
  };
  const res = await signedPost(CHECKOUT_TOKEN_URL, payload, cfg, 20000);
  return res.data;
}

// ── Order pull (after checkout) ─────────────────────────────────────────────
const ORDER_DETAILS_URL = 'https://checkout-api.shiprocket.com/api/v1/custom-platform-order/details';
const ORDER_LIST_URL = 'https://checkout-api.shiprocket.com/api/v1/custom-platform-order/details/list';

async function fetchCheckoutOrder(brandId, orderId) {
  const cfg = await getPushConfig(brandId);
  if (!cfg) { const e = new Error('Custom checkout is not configured for this store'); e.status = 400; throw e; }
  const res = await signedPost(ORDER_DETAILS_URL, { order_id: String(orderId), timestamp: new Date().toISOString() }, cfg, 20000);
  return res.data;
}

async function listCheckoutOrders(brandId, { page = 0, limit = 250 } = {}) {
  const cfg = await getPushConfig(brandId);
  if (!cfg) { const e = new Error('Custom checkout is not configured for this store'); e.status = 400; throw e; }
  const res = await signedPost(ORDER_LIST_URL, { page: Number(page) || 0, limit: Number(limit) || 250 }, cfg, 20000);
  return res.data;
}

// ── Refunds ─────────────────────────────────────────────────────────────────
const REFUND_INITIATE_URL = 'https://checkout-api.shiprocket.com/api/v1/external/refund/initiate';
const REFUND_REPORTS_URL = 'https://checkout-api.shiprocket.com/api/v1/external/refund/reports';

// Submit an attempt already reserved in the refund ledger.
async function initiateRefund(brandId, payload = {}) {
  const cfg = await getPushConfig(brandId);
  if (!cfg) throw Object.assign(new Error('Custom checkout is not configured for this store'), { refundNotSubmitted: true });
  const res = await signedPost(REFUND_INITIATE_URL, payload, cfg, 20000);
  return res.data;
}

async function refundReports(brandId, payload = {}) {
  const cfg = await getPushConfig(brandId);
  if (!cfg) { const e = new Error('Custom checkout is not configured for this store'); e.status = 400; throw e; }
  const res = await signedPost(REFUND_REPORTS_URL, payload, cfg, 20000);
  return res.data;
}

// ── Auto-push on catalog saves (fire-and-forget, config-gated per brand) ───
async function pushProductAllBrands(productId) {
  try {
    const p = await Product.findByPk(productId, { include: [{ model: Brand, as: 'Brands', attributes: ['id'], through: { attributes: [] } }] });
    await Promise.all((p?.Brands || []).map((brand) => pushProduct(productId, brand.id)));
  } catch (e) { logger.warn('[custom-checkout] pushProductAllBrands: ' + e.message); }
}
async function pushCollectionAllBrands(categoryId) {
  try {
    const c = await Category.findByPk(categoryId, { include: [{ model: Brand, as: 'Brands', attributes: ['id'], through: { attributes: [] } }] });
    (c?.Brands || []).forEach((b) => { pushCollection(categoryId, b.id); });
  } catch (e) { logger.warn('[custom-checkout] pushCollectionAllBrands: ' + e.message); }
}
Product.addHook('afterSave', 'customCheckoutPush', (p) => { if (p?.id) setImmediate(() => pushProductAllBrands(p.id)); });
Category.addHook('afterSave', 'customCheckoutPush', (c) => { if (c?.id) setImmediate(() => pushCollectionAllBrands(c.id)); });

// Tracking the store can pass in cart_data.custom_attributes at token time
// (fbp, fbc, ga_client_id, marketing_consent, plus the shopper's IP + browser
// the token endpoint adds), read back from the order.
function trackingFromAttributes(p) {
  const ca = p?.cart_data?.custom_attributes || p?.custom_attributes || {};
  const out = {};
  if (ca.client_ip) out.ip_address = String(ca.client_ip);
  if (ca.user_agent) out.user_agent = String(ca.user_agent);
  if (ca.fbp) out.fbp = String(ca.fbp);
  if (ca.fbc) out.fbc = String(ca.fbc);
  if (ca.ga_client_id) out.ga_client_id = String(ca.ga_client_id);
  if (/^\d{6,20}$/.test(String(ca.ga_session_id || ''))) out.ga_session_id = String(ca.ga_session_id);
  if (/^\d{1,6}$/.test(String(ca.ga_session_number || ''))) out.ga_session_number = String(ca.ga_session_number);
  if (ca.visitor_id) out.visitor_id = String(ca.visitor_id).slice(0, 64);
  if (ca.marketing_consent === true || ca.marketing_consent === 'true') out.marketing_consent = true;
  return out;
}

// The tracked visit (traffic report) the shopper came from: the store passes
// its visit id (utm_session_id) at token time, as our own checkout does with
// the order, so the order counts for its channel instead of "No tracked visit".
async function visitIdFor(p) {
  const ca = p?.cart_data?.custom_attributes || p?.custom_attributes || {};
  const sid = String(ca.utm_session_id || '').trim();
  if (!sid || sid.length > 128) return null;
  try {
    const UTMTracking = require('../model/utmModel.js');
    const row = await UTMTracking.findOne({ where: { session_id: sid }, order: [['created_at', 'DESC']], attributes: ['id'] });
    return row ? row.id : null;
  } catch (_) { return null; }
}

// The store account with this email, if the shopper has one: its id is the
// external_id the store's browser pixel sends for logged-in shoppers, so the
// server Purchase links to the same person. Checkout orders come in as guests.
async function customerIdFor(brandId, email) {
  if (!email) return null;
  try {
    const { User } = require('../model/userModel.js');
    const u = await User.findOne({ where: { email: String(email).trim().toLowerCase(), source_brand_id: brandId }, attributes: ['id'] });
    return u ? u.id : null;
  } catch (_) { return null; }
}

async function findSavedCheckout(brandId, checkoutId) {
  const order = await Order.findOne({
    where: { brand_id: brandId, idempotency_key: `cco:${checkoutId}` },
    attributes: ['order_number', 'payment_type', 'payment_status'],
  });
  if (order && (order.payment_type === 'cod' || order.payment_status === 'paid')) {
    return { created: false, order_number: order.order_number };
  }
  return null;
}

// Purchase payload for an already-saved checkout order (Meta CAPI fields).
async function purchasePayload(brandId, orderNumber) {
  const order = await Order.findOne({
    where: { order_number: orderNumber, brand_id: brandId },
    include: [{ model: OrderItem, as: 'OrderItems' }],
  });
  if (!order) return null;
  const pids = [...new Set((order.OrderItems || []).map((i) => i.product_id).filter(Boolean))];
  const [guest, addr, prods] = await Promise.all([
    order.guest_user_id ? GuestUser.findByPk(order.guest_user_id) : null,
    order.shipping_address_id ? ShippingAddress.findByPk(order.shipping_address_id) : null,
    pids.length ? Product.findAll({ where: { id: pids }, attributes: ['id', 'name'] }) : [],
  ]);
  const amount = Number(order.final_amount) || 0;
  const email = guest?.email && !/@guest\.invalid$/i.test(guest.email) ? guest.email : null;
  // Product names, so GA4's product reports show real names, not "(not set)".
  const nameOf = new Map(prods.map((p) => [p.id, p.name]));
  return {
    brand_id: brandId, order_number: order.order_number,
    external_id: order.user_id || await customerIdFor(brandId, email),
    total_amount: amount, final_amount: amount, currency: 'INR',
    email, phone: addr?.phone || guest?.phone || null,
    first_name: guest?.firstName || null, last_name: guest?.lastName || null,
    zip_code: addr?.pincode || null, city: addr?.city || null, state: addr?.state || null, country: 'in',
    items: (order.OrderItems || []).map((i) => ({ product_id: i.product_id, quantity: i.quantity, price: Number(i.price) || 0, name: nameOf.get(i.product_id) || '' })),
  };
}

// ── Inbound order webhook → local order ─────────────────────────────────────
// The provider POSTs the full order to our registered webhook once checkout
// completes. Map it into a real Order (+ items, address, guest, payment) so
// it shows in the Dashboard like any other order. Idempotent by
// platform_order_id via the orders.idempotency_key column.
async function readOrderPackQuote(brandId, order) {
  const cart = parseAttrs(order.cart_data?.custom_attributes);
  const attrs = parseAttrs(order.custom_attributes);
  const raw = cart[PACK_QUOTE_ATTRIBUTE] ?? attrs[PACK_QUOTE_ATTRIBUTE] ?? cart[PRICE_QUOTE_ATTRIBUTE] ?? attrs[PRICE_QUOTE_ATTRIBUTE];
  if (raw == null) return null;
  const cfg = await getPushConfig(brandId);
  if (!cfg) throw Object.assign(new Error('Could not verify the pack quote for this store.'), { status: 422 });
  return readPackQuote(raw, order.cart_data.items, brandId, cfg.secret);
}

function originalItemPrice(item) {
  const original = item.catalog_data?.price ?? item.price;
  const price = Number(original);
  if (original == null || original === '' || !Number.isFinite(price) || price < 0 ||
      Math.abs(price * 100 - Math.round(price * 100)) > 1e-6) {
    throw Object.assign(new Error('The verified checkout is missing an original item price.'), { status: 422, retryable: true });
  }
  return price;
}

async function verifyRecoveryPrices(brandId, order, payment) {
  const quote = await readOrderPackQuote(brandId, order);
  const subtotal = quote ? [...quote.values()].reduce((sum, line) => sum + (line.subtotalPaise ?? line.paise * line.quantity), 0)
    : order.cart_data.items.reduce((sum, item) => sum + Math.round(originalItemPrice(item) * 100) * Number(item.quantity), 0);
  const discount = Math.round(Math.max(0, Number(order.total_discount) || 0) * 100);
  const shipping = Math.round(Math.max(0, Number(order.shipping_charges) || 0) * 100);
  if (discount > subtotal || subtotal - discount + shipping !== Number(payment.amount)) {
    throw Object.assign(new Error('The original checkout prices do not add up to the exact captured amount.'), { status: 422 });
  }
  return quote;
}

async function ingestCheckoutOrder(brandId, p, verifiedRazorpayPayment, { recovery = false } = {}) {
  const status = String(p?.status || '').toUpperCase();
  const { razorpayPaymentReferences, razorpayOrderReferences, canImportCapturedCheckout, isSuccessfulPaymentStatus, isCompletedCheckout } = require('../utils/shiprocketPaymentRecovery.js');
  if (recovery && !verifiedRazorpayPayment) throw Object.assign(new Error('A verified Razorpay capture is required.'), { status: 422 });
  if (!canImportCapturedCheckout(p)) return { skipped: `status_${status}` };
  const platformId = String(p?.platform_order_id || p?.order_id || '').trim();
  const items = p?.cart_data?.items || [];
  if (!platformId || !items.length) { const e = new Error('platform_order_id and cart_data.items are required'); e.status = 400; throw e; }

  const payments = Array.isArray(p.payments) ? p.payments : [];
  const successfulPayments = payments.filter((payment) => isSuccessfulPaymentStatus(payment?.status || payment?.payment_status));
  const pay = (successfulPayments.length === 1 ? successfulPayments[0] : payments[0]) || {};
  const isCod = isCodOrder(p, pay);
  const paid = !isCod && (recovery || ((!status || isCompletedCheckout(status)) && isSuccessfulPaymentStatus(p.payment_status)));
  const providerTransactionId = pay.txn_id || pay.pg_transaction_id || pay.transaction_id || p.txn_id || p.pg_transaction_id || p.transaction_id
    || razorpayPaymentReferences(pay)[0] || razorpayPaymentReferences(p)[0] || null;
  const paymentMethod = [verifiedRazorpayPayment?.method, pay.payment_method, pay.method, p.payment_method]
    .map((value) => typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, '_') : '')
    .find((value) => /^[a-z][a-z0-9_-]{0,29}$/.test(value));
  const references = paid && (recovery || payments.length <= 1 || successfulPayments.length === 1) ? {
    razorpay_payment_id: verifiedRazorpayPayment?.id ?? razorpayPaymentReferences(pay)[0] ?? razorpayPaymentReferences(p)[0],
    razorpay_order_id: verifiedRazorpayPayment?.order_id ?? razorpayOrderReferences(pay)[0] ?? razorpayOrderReferences(p)[0],
  } : {};
  const paymentRefs = [references.razorpay_payment_id, references.razorpay_order_id].filter(Boolean);
  const recoveryStore = paymentRefs.length ? require('./prepaidRecoveryStore.js') : null;
  if (recoveryStore) await recoveryStore.ensureSchema();
  const idemKey = `cco:${platformId}`.slice(0, 100);
  const already = await Order.findOne({ where: { idempotency_key: idemKey } });
  if (already) {
    if (Number(already.brand_id) !== Number(brandId)) {
      const error = new Error('Checkout order belongs to a different store'); error.status = 409; throw error;
    }
    // A verified duplicate delivery can fill references on a legacy order.
    // Match the original Shiprocket ledger row and only fill empty fields.
    if (recoveryStore) {
      await sequelize.transaction(async (transaction) => {
        const claim = await recoveryStore.claimOrder(paymentRefs, transaction);
        if (claim.orderId && Number(claim.orderId) !== Number(already.id)) {
          throw Object.assign(new Error('This checkout references a Razorpay payment saved on a different order.'), { status: 409 });
        }
        if (providerTransactionId) {
          for (const [field, value] of Object.entries(references)) {
            if (value) await Payment.update({ [field]: value }, { transaction, where: {
              order_id: already.id, brand_id: brandId, payment_gateway: 'CustomCheckout',
              transaction_id: providerTransactionId, [field]: null,
            } });
          }
        }
        await recoveryStore.bindOrder(claim.refs, already.id, transaction);
      });
    }
    return { created: false, order_number: already.order_number };
  }

  if (status && !isCompletedCheckout(status) && !recovery) return { skipped: `status_${status}` };
  // The SDK return alone does not confirm a prepaid payment.
  if (!isCod && !paid) return { skipped: 'awaiting_payment' };
  if (paid && !recoveryStore) await require('./prepaidRecoveryStore.js').ensureSchema();

  const packQuote = recovery ? await verifyRecoveryPrices(brandId, p, verifiedRazorpayPayment) : await readOrderPackQuote(brandId, p);

  const { generateUniqueOrderNumber } = require('./orderCreationService.js');
  const { toSmallestUnit } = require('../utils/amountConverter.js');
  const ship = p.shipping_address || {};
  const phone = String(p.phone || ship.phone || '').replace(/\D/g, '').slice(-10);
  const firstName = ship.first_name || 'Customer';
  const lastName = ship.last_name || '';
  const checkoutCreated = recovery ? Date.parse(p.created_at || p.createdAt || p.order_date || '') : NaN;

  const utmTrackingId = await visitIdFor(p);
  return sequelize.transaction(async (t) => {
    const claim = recoveryStore ? await recoveryStore.claimOrder(paymentRefs, t) : null;
    if (claim?.orderId) {
      const previous = await Order.findByPk(claim.orderId, { transaction: t });
      if (!previous || Number(previous.brand_id) !== Number(brandId)) {
        throw Object.assign(new Error('This Razorpay payment already belongs to another order or store.'), { status: 409 });
      }
      await recoveryStore.bindOrder(claim.refs, previous.id, t);
      return { created: false, order_id: previous.id, order_number: previous.order_number };
    }
    // Guest identity (custom-checkout shoppers have no local account).
    const hash = phoneHash(phone);
    let guest = phone ? await GuestUser.findOne({ where: hash ? { phoneHashValue: hash } : { phone }, transaction: t }) : null;
    if (!guest) {
      // The guest schema requires an email even when hosted checkout collects
      // only a phone. This internal identity is excluded from checkout buyer matching.
      const guestEmail = p.email || ship.email || `checkout-${crypto.createHash('sha256').update(`${brandId}:${phone || platformId}`).digest('hex').slice(0, 24)}@guest.invalid`;
      guest = await GuestUser.create({ firstName, lastName, email: guestEmail, phone: phone || null }, { transaction: t });
    }

    const address = await ShippingAddress.create({
      user_id: null,
      guest_user_id: guest.id,
      full_name: `${firstName} ${lastName}`.trim(),
      phone: phone || String(ship.phone || ''),
      address: [ship.line1, ship.line2, ship.landmark].filter(Boolean).join(', '),
      city: ship.city || '',
      state: ship.state || '',
      pincode: String(ship.pincode || ''),
      country: ship.country || 'India',
    }, { transaction: t });

    // Resolve cart lines against real variations.
    const lines = [];
    const sitePrice = createBrandPriceResolver(brandId);
    const checkoutLines = packQuote
      ? [...packQuote].map(([variant_id, { quantity }]) => ({ variant_id, quantity }))
      : items;
    for (const it of checkoutLines) {
      const v = await ProductVariation.findByPk(it.variant_id, { transaction: t });
      if (!v) { const e = new Error(`Unknown variant_id ${it.variant_id}`); e.status = 400; throw e; }
      const qty = Math.max(1, parseInt(it.quantity, 10) || 1);
      const base = { product_id: v.productId, variation_id: v.id, discount: 0 };
      if (packQuote) {
        // Order item prices have two decimal places. Allocate the signed total
        // across units so every stored line still adds up exactly.
        const { paise, subtotalPaise = paise * qty } = packQuote.get(String(it.variant_id));
        const unitPaise = Math.floor(subtotalPaise / qty);
        const extra = subtotalPaise % qty;
        lines.push({ ...base, quantity: qty - extra, price: unitPaise / 100, subtotal: unitPaise * (qty - extra) / 100 });
        if (extra) lines.push({ ...base, quantity: extra, price: (unitPaise + 1) / 100, subtotal: (unitPaise + 1) * extra / 100 });
      } else {
        const price = recovery ? originalItemPrice(it) : await sitePrice(v.productId, v.price);
        lines.push({ ...base, quantity: qty, price, subtotal: price * qty });
      }
    }

    // Line prices come from OUR brand/variation prices; provider totals must agree
    // with them (small tolerance for rounding) or the order is not ingested.
    const subtotal = packQuote
      ? lines.reduce((sum, line) => sum + Math.round(line.subtotal * 100), 0) / 100
      : lines.reduce((sum, line) => sum + line.subtotal, 0);
    const discount = Math.max(0, Number(p.total_discount) || 0);
    const shippingFee = Math.max(0, Number(p.shipping_charges) || 0);
    const expected = Math.max(0, Math.round((subtotal - discount + shippingFee) * 100) / 100);
    const claimed = Number(p.total_amount_payable);
    const mismatched = packQuote
      ? p.total_amount_payable == null || p.total_amount_payable === '' || !Number.isFinite(claimed) || Math.round(claimed * 100) !== Math.round(expected * 100)
      : Number.isFinite(claimed) && Math.abs(claimed - expected) > 2;
    if (mismatched) {
      const e = new Error(`Amount mismatch for ${platformId}: provider says ₹${claimed}, items come to ₹${expected}`);
      e.status = 422; throw e;
    }
    if (recovery && (!verifiedRazorpayPayment || Math.round(expected * 100) !== Number(verifiedRazorpayPayment.amount))) {
      throw Object.assign(new Error('The original checkout prices do not add up to the exact captured amount.'), { status: 422 });
    }
    if (discount > subtotal) { const e = new Error(`Discount larger than the order for ${platformId}`); e.status = 422; throw e; }
    const finalAmount = expected;

    // Checkouts may already be paid before inventory reaches this transaction.
    // Keep the genuine order and hold it for staff when stock has run out.
    const stockShortage = await deductOrderStock(lines, ProductVariation, t);

    const order = await Order.create({
      order_number: await generateUniqueOrderNumber(t, brandId),
      user_id: null,
      guest_user_id: guest.id,
      total_amount: subtotal,
      discount_amount: discount,
      coupon_id: null,
      shipping_fee: shippingFee,
      final_amount: finalAmount,
      payment_type: isCod ? 'cod' : 'razorpay', // orders ENUM has no 'prepaid'
      payment_status: paid ? 'paid' : (isCod ? 'pending' : 'pending'),
      // COD waits for the customer's WhatsApp address confirmation, like a
      // COD order from our own checkout; prepaid is confirmed straight away.
      status: stockShortage ? 'exception' : isCod ? 'awaiting_confirmation' : 'confirmed',
      ...(isCod ? { cod_address_confirmed: false } : {}),
      notes: `Custom checkout order ${platformId}${p.fastrr_order_id ? ` / fastrr ${p.fastrr_order_id}` : ''}${(p.coupon_codes || []).length ? ` / coupon ${(p.coupon_codes || []).join(',')}` : ''}${Number.isFinite(checkoutCreated) ? ` / original checkout ${new Date(checkoutCreated).toISOString()}` : ''}${stockShortage ? ` / ${INVENTORY_HOLD_NOTE}` : ''}`,
      shipping_address_id: address.id,
      brand_id: brandId,
      idempotency_key: idemKey,
      utm_tracking_id: utmTrackingId,
    }, { transaction: t });

    await OrderItem.bulkCreate(lines.map((l) => ({ ...l, order_id: order.id })), { transaction: t });

    // Save the payment ledger in the same transaction as the order and stock.
    // A ledger failure must be retried, not silently produce a partial order.
    await Payment.create({
      order_id: order.id,
      user_id: null,
      guest_user_id: guest.id,
      payment_type: isCod ? 'cod' : 'razorpay',
      transaction_id: providerTransactionId,
      ...references,
      amount_paid: recovery ? Number(verifiedRazorpayPayment.amount) : toSmallestUnit(finalAmount, 'INR'),
      status: paid ? 'successful' : 'pending',
      // Gateway marks the refund route: these payments refund via the
      // checkout provider's refund API, never our own Razorpay keys.
      payment_gateway: 'CustomCheckout',
      notes: `Custom checkout: platform ${platformId}, cart_id ${p.cart_id || '-'}, type ${p.payment_type || '-'}, gateway ${pay.gateway || '-'}, method ${paymentMethod || '-'}`,
      brand_id: brandId,
    }, { transaction: t });
    if (claim) await recoveryStore.bindOrder(claim.refs, order.id, t);
    if (paid && !stockShortage) await require('./prepaidConfirmationService.js').enqueue(order, t);

    logger.info(`[custom-checkout] ingested order ${order.order_number} (platform ${platformId}, brand ${brandId})`);
    const track = {
      brand_id: brandId, order_number: order.order_number,
      total_amount: finalAmount, final_amount: finalAmount, currency: 'INR',
      email: p.email || ship.email || null, phone: phone || null,
      first_name: firstName || null, last_name: lastName || null,
      zip_code: String(ship.pincode || '') || null, city: ship.city || null, state: ship.state || null, country: 'in',
      items: lines.map((l) => ({ product_id: l.product_id, quantity: l.quantity, price: l.price, name: '' })),
      // Browser ids + cookie choice, if the store put them in the cart's
      // custom_attributes when it asked for the checkout token.
      ...trackingFromAttributes(p),
    };
    return { created: true, order_number: order.order_number, order_id: order.id, _order: order, _track: track,
      _affectedProducts: [...new Set(lines.map((line) => line.product_id))] };
  }).then((result) => {
    // After commit: fire the same lifecycle events a native order gets — a
    // prepaid order is confirmed now (WhatsApp confirmation, abandoned-cart
    // recovery stops, pickup_hold_until stamped for the booking batch); a COD
    // order first gets the address-confirmation WhatsApp, like our checkout's.
    if (result?._order) {
      const orderEmitter = require('./orderEvents.js');
      const o = result._order;
      const track = result._track;
      const resultProducts = result._affectedProducts;
      setImmediate(async () => {
        const cache = require('./cacheManager.js');
        await Promise.allSettled([
          cache.invalidate('products:*'), cache.invalidate('product:*'),
          ...resultProducts.map((id) => pushProductAllBrands(id)),
        ]);
      });
      setImmediate(async () => {
        try { orderEmitter.emit('order.created', o); } catch (e) { logger.warn('[custom-checkout] order.created emit failed: ' + e.message); }
        if (o.status === 'exception') {
          try { if (track.phone) await require('../controller/abandonedCartController.js').markRecovered(brandId, track.phone); } catch (error) {
            logger.warn('[custom-checkout] cart recovery could not be closed: ' + error.message);
          }
          return;
        }
        if (o.payment_type !== 'cod') {
          require('./prepaidConfirmationService.js').sendSoon(o.id);
          try { orderEmitter.emit('order.confirmed', o); } catch (e) { logger.warn('[custom-checkout] order.confirmed emit failed: ' + e.message); }
          return;
        }
        // COD: ask the customer to confirm the address on WhatsApp (as our own
        // checkout does); their YES / Confirm tap confirms the order and fires
        // order.confirmed. Abandoned-cart recovery stops now — it's an order.
        try {
          const addr = await ShippingAddress.findByPk(o.shipping_address_id);
          if (addr?.phone) {
            await require('./whatsappService.js').sendCodConfirmation(addr.phone, {
              name: (addr.full_name || '').split(' ')[0] || 'there',
              orderNumber: o.order_number,
              amount: parseFloat(o.final_amount).toFixed(2),
              fullAddress: [addr.full_name, addr.address, addr.city, addr.state, addr.pincode].filter(Boolean).join(', '),
            }, o.brand_id || 1);
            try { await require('../controller/abandonedCartController.js').markRecovered(o.brand_id || 1, addr.phone); } catch (_) { /* best-effort */ }
          }
        } catch (e) { logger.warn('[custom-checkout] COD confirmation WhatsApp failed: ' + e.message); }
      });
      // Server-side Purchase (Meta CAPI + GA4), event id Purchase_<our order
      // number> — the checkout provider's page can't send a matching browser one.
      if (track) {
        setImmediate(async () => {
          try {
            const { sendFacebookEvent } = require('../integration/facebookPixel.js');
            const { sendGAEvent } = require('../integration/googleAnalytics.js');
            track.external_id = await customerIdFor(brandId, track.email);
            await Promise.allSettled([
              Promise.resolve().then(() => sendFacebookEvent('Purchase', track)),
              Promise.resolve().then(() => sendGAEvent('purchase', track)),
            ]).then((results) => {
              const failed = results.find((result) => result.status === 'rejected');
              if (failed) throw failed.reason;
            });
          } catch (e) { logger.warn('[custom-checkout] Purchase analytics failed: ' + e.message); }
        });
      }
      delete result._order;
      delete result._track;
      delete result._affectedProducts;
    }
    return result;
  }).catch(async (error) => {
    // The webhook and browser return may race. The unique order key wins;
    // the losing transaction rolls back, then acknowledges the saved order.
    if (error.name === 'SequelizeUniqueConstraintError') {
      const existing = await Order.findOne({ where: { idempotency_key: idemKey, brand_id: brandId } });
      if (existing) return { created: false, order_number: existing.order_number };
    }
    throw error;
  });
}

// Shiprocket names COD several ways ("COD", "CASH_ON_DELIVERY", "cash") and
// may put it on the order or on its payment line.
function isCodOrder(p, pay) {
  const fields = [p?.payment_type, p?.payment_method, p?.payment_mode, pay?.payment_type, pay?.payment_method, pay?.payment_mode, pay?.gateway, pay?.mode];
  return fields.some((f) => /^(cod|cash[\s_-]*on[\s_-]*delivery|cash)$/i.test(String(f || '').trim()));
}

// Last catalog / webhook calls from Shiprocket, per store (in memory, for the
// staff test page): when, which path, accepted or why not, and the header
// NAMES it sent — never values.
const providerCalls = new Map();
function noteProviderCall(brandId, entry) {
  const k = brandId || 'unknown';
  const cur = providerCalls.get(k) || {};
  const slot = entry.abandoned ? 'lastAbandoned' : entry.push ? 'lastPush' : entry.ok ? 'lastAccepted' : 'lastRejected';
  cur[slot] = { at: new Date().toISOString(), ...entry };
  providerCalls.set(k, cur);
}
function providerCallsFor(brandId) {
  return { ...(providerCalls.get(brandId) || {}), unknownStore: providerCalls.get('unknown')?.lastRejected };
}

module.exports = {
  noteProviderCall, providerCallsFor, ensureProductsPushed, warmCatalog, isCodOrder,
  mapProduct, mapProductStrict, mapCollection, productIncludes,
  pushProduct, pushCollection, pushProductAllBrands, pushCollectionAllBrands, PRICE_QUOTE_ATTRIBUTE,
  createCheckoutToken, fetchCheckoutOrder, listCheckoutOrders,
  initiateRefund, refundReports, ingestCheckoutOrder, purchasePayload, findSavedCheckout, isConfigured, verifyRecoveryPrices,
  trackingFromAttributes, visitIdFor, customerIdFor, parseAttrs,
  getPushConfig,
};
