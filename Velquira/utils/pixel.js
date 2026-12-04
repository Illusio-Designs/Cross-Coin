// @generated — DO NOT EDIT. Source: shared/frontend/pixel.js
// Edit that file then run: node scripts/sync-frontend-shared.mjs
import { getConsent } from '../lib/consent';
import { ensurePurchasePixel } from './purchasePixel';
import { completePurchaseForThankYou } from '../lib/thankYou';
// Guarded Meta Pixel event helper + Conversions API relay.
//
// Fires the browser pixel with a shared eventID and mirrors the funnel events to
// the shared backend CAPI endpoint (/api/facebook-pixel/track) so Meta
// deduplicates browser + server and coverage improves. Brand is sent via the
// X-Brand-Name header so each storefront's own Pixel/CAPI is used.
//
// SAFE BY DESIGN: every path is wrapped so analytics can never break checkout.
// Purchase is intentionally NOT relayed here — the backend already sends it
// server-side at order time.

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'https://api.crosscoin.in';
const BRAND = process.env.NEXT_PUBLIC_BRAND_NAME || 'velquira';
// PageView: every page (metaPageView) and the cart drawer (cartPageView).
const RELAY_EVENTS = new Set(['ViewContent', 'AddToCart', 'InitiateCheckout', 'Search', 'AddPaymentInfo', 'AddToWishlist', 'PageView']);

// Meta event names map to Google ecommerce events. Purchase is sent separately
// with the order number as transaction_id for reconciliation.
const GA4_EVENT = {
  ViewContent: 'view_item',
  AddToCart: 'add_to_cart',
  InitiateCheckout: 'begin_checkout',
  Search: 'search',
  AddToWishlist: 'add_to_wishlist',
};

function readCookie(name) {
  if (typeof document === 'undefined') return undefined;
  const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : undefined;
}

// Meta click id: the _fbc cookie (set by the store's edge on the ad-click
// landing, or by the pixel), else built from the ad click's fbclid — in this
// page's address or saved by VisitTracker — in the pixel's own format.
function readFbc() {
  const c = readCookie('_fbc');
  if (c) return c;
  try {
    const clid = new URLSearchParams(window.location.search).get('fbclid') || localStorage.getItem('fbclid');
    if (clid) return `fb.1.${Date.now()}.${clid}`;
  } catch (_) { /* blocked storage */ }
  return undefined;
}

// Anonymous visitor id (_mvid, set by the store's edge): Meta external_id for
// shoppers who aren't logged in, the same value from browser and server.
function visitorId() {
  const v = readCookie('_mvid');
  return v && /^[a-f0-9]{64}$/.test(v) ? v : undefined;
}

// A buyer's email / phone, SHA-256-hashed by our server, kept in this browser
// after an order so their later visits match Meta as well as the order did.
const AM_KEY = 'fb_am';
function rememberedBuyer() {
  try {
    const r = JSON.parse(localStorage.getItem(AM_KEY) || 'null');
    if (!r) return {};
    const out = {};
    if (/^[a-f0-9]{64}$/.test(r.em || '')) out.em = r.em;
    if (/^[a-f0-9]{64}$/.test(r.ph || '')) out.ph = r.ph;
    return out;
  } catch (_) { return {}; }
}

// Thank-you page: remember the buyer ({ em, ph } hashed, from the order) and
// re-initialise the pixel with them, so the browser Purchase that follows
// carries the same match keys as the server's.
export function rememberBuyer(keys = {}) {
  if (typeof window === 'undefined') return;
  const am = {};
  if (/^[a-f0-9]{64}$/.test(keys.em || '')) am.em = keys.em;
  if (/^[a-f0-9]{64}$/.test(keys.ph || '')) am.ph = keys.ph;
  if (!am.em && !am.ph) return;
  try { localStorage.setItem(AM_KEY, JSON.stringify(am)); } catch (_) { /* blocked */ }
  window.__fbUser = { ...am, ...(window.__fbUser || {}) };
  const init = () => {
    try {
      const vid = visitorId();
      window.fbq('init', window._fbqId, { ...am, ...(vid ? { external_id: vid } : {}) });
    } catch (_) { /* never throw */ }
  };
  if (window.fbq && window._fbqId) init();
  else window.addEventListener('brand-fbq-ready', init, { once: true });
}

// Map the Meta custom_data shape to GA4's items[] (item_id/quantity/name).
function ga4Items(params) {
  const contents = Array.isArray(params.contents) ? params.contents : null;
  const rows = contents && contents.length
    ? contents.map((c) => ({ item_id: String(c.id), quantity: c.quantity || 1 }))
    : (Array.isArray(params.content_ids) ? params.content_ids : []).map((id) => ({ item_id: String(id), quantity: 1 }));
  // Single-item events carry a name — attach it so GA4 shows a real product.
  if (rows.length === 1) {
    const item = rows[0];
    if (params.content_name) item.item_name = params.content_name;
    if (params.value != null && Number.isFinite(Number(params.value))) item.price = Number(params.value) / item.quantity;
  }
  return rows;
}

// First-party funnel relay — records view/cart/checkout into our own DB
// (/api/i/e — a neutral path ad blockers don't match) so the admin Traffic &
// Conversion report can build a full funnel independent of Meta/Google (and of
// ad blockers that drop pixels). Keyed to the session_id cookie when the browser
// sends it, else to the first-party copy of the visit id (utm_session_id, saved
// by VisitTracker) — the api cookie is third-party on brand domains, so Safari
// and other cookie-blocking browsers never send it. Brand via header.
const FP_EVENT = { ViewContent: 'view_item', AddToCart: 'add_to_cart', InitiateCheckout: 'begin_checkout', AddToWishlist: 'add_to_wishlist', Search: 'search', ViewCart: 'view_cart', AddShippingInfo: 'add_shipping_info', AddPaymentInfo: 'add_payment_info' };
function fpSessionId() {
  try { return localStorage.getItem('utm_session_id') || undefined; } catch (_) { return undefined; }
}
// The visit ping may still be in flight when the first event fires (landing
// straight on a product page), so wait briefly for it; after ~3s send anyway.
function fpVisitReady() {
  try { return !!sessionStorage.getItem('visit_tracked'); } catch (_) { return true; }
}
// Product id for view/cart events (content_ids carry the catalogue product id).
function fpProductId(name, params) {
  if (name !== 'view_item' && name !== 'add_to_cart') return undefined;
  const ids = Array.isArray(params.content_ids) ? params.content_ids : [];
  const first = ids.length ? ids[0] : (Array.isArray(params.contents) && params.contents[0] ? params.contents[0].id : undefined);
  return /^[1-9]\d{0,9}$/.test(String(first)) ? Number(first) : undefined;
}
function fpTrack(event, params, tries = 0) {
  if (typeof window === 'undefined') return;
  const name = FP_EVENT[event];
  if (!name) return;
  try {
    if (tries < 6 && !fpVisitReady()) { setTimeout(() => fpTrack(event, params, tries + 1), 500); return; }
    fetch(`${API_URL}/api/i/e`, {
      method: 'POST',
      keepalive: true,
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-Brand-Name': BRAND },
      body: JSON.stringify({ event: name, value: Number(params.value || 0), session_id: fpSessionId(), product_id: fpProductId(name, params) }),
    }).catch(() => {});
  } catch (_) { /* never throw */ }
}

// Buffer early interactions until the brand's direct GA4 config is queued.
const pendingGoogleEvents = [];
let googleReadyListenerAdded = false;
export function googleEvent(name, params) {
  if (typeof window === 'undefined') return;
  if (!window.gtag || !window.__brandGa4Ready) {
    if (pendingGoogleEvents.length < 100) pendingGoogleEvents.push([name, params]);
    if (!googleReadyListenerAdded) {
      googleReadyListenerAdded = true;
      window.addEventListener('brand-ga4-ready', () => {
        if (!window.gtag || !window.__brandGa4Ready) return;
        for (const [event, data] of pendingGoogleEvents.splice(0)) googleEvent(event, data);
      });
    }
    return;
  }
  try { window.gtag('event', name, params); } catch (_) {}
}
let lastGooglePage = null;
export function trackPageView(pagePath) {
  if (typeof window === 'undefined' || !pagePath || lastGooglePage === pagePath) return;
  lastGooglePage = pagePath;
  googleEvent('page_view', { page_path: pagePath });
}

// Mirror a funnel event to GA4. Safe/no-op if gtag isn't present.
function ga4Track(event, params, gaItems) {
  if (typeof window === 'undefined') return;
  const name = GA4_EVENT[event];
  if (!name) return;
  try {
    googleEvent(name, name === 'search'
      ? { search_term: params.search_string || '' }
      : { currency: params.currency || 'INR', value: Number(params.value || 0), items: gaItems ?? ga4Items(params) });
  } catch (_) { /* never throw */ }
}

export function fbTrack(event, params = {}, { gaItems } = {}) {
  if (typeof window === 'undefined') return;

  // GA4 (Google) — mirror the funnel so Google sees shopping behaviour, not just
  // pageviews. Independent of the Meta pixel below (either may be absent).
  ga4Track(event, params, gaItems);

  // First-party funnel event → our own DB (fires regardless of Meta/GA presence).
  fpTrack(event, params);

  // Meta: the pixel loads after the tracking config, cookie consent and page
  // load — later than an event fired on mount (ViewContent on a product page
  // someone lands on). Hold such events and send them once fbq exists, instead
  // of dropping them (and their CAPI copy). Without marketing consent fbq never
  // appears, so held events are never sent.
  if (!window.fbq) { holdMeta(event, params); return; }
  sendMeta(event, params, window.location.href);
}

// Meta pixel + CAPI relay only (no GA4 / first-party copy) — held until the
// pixel exists, like fbTrack.
function metaTrack(event, params) {
  if (typeof window === 'undefined') return;
  if (!window.fbq) { holdMeta(event, params); return; }
  sendMeta(event, params, window.location.href);
}

const pendingMeta = [];
let metaWaiting = false;
function flushMeta() {
  if (!window.fbq) return false;
  metaWaiting = false;
  const cutoff = Date.now() - 10 * 60 * 1000; // older than 10 min: stale, drop
  for (const [ev, p, url, at] of pendingMeta.splice(0)) if (at >= cutoff) sendMeta(ev, p, url);
  return true;
}
function holdMeta(event, params) {
  if (pendingMeta.length < 50) pendingMeta.push([event, params, window.location.href, Date.now()]);
  if (metaWaiting) return;
  metaWaiting = true;
  // Analytics dispatches 'brand-fbq-ready' right after fbq('init'); the poll is
  // a fallback (consent given later, or the event missed), for up to 10 min.
  window.addEventListener('brand-fbq-ready', flushMeta, { once: true });
  let tries = 0;
  const tick = () => { if (flushMeta() || ++tries > 600) return; setTimeout(tick, 1000); };
  setTimeout(tick, 500);
}

function sendMeta(event, params, url) {
  const eventID = `${event}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  try {
    window.fbq('track', event, params, { eventID });
  } catch (_) { /* never throw */ }

  if (!RELAY_EVENTS.has(event)) return;
  try {
    const u = { ...rememberedBuyer(), ...(window.__fbUser || {}) };
    fetch(`${API_URL}/api/facebook-pixel/track`, {
      method: 'POST',
      keepalive: true,
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json', 'X-Brand-Name': BRAND },
      body: JSON.stringify({
        event_name: event,
        event_id: eventID,
        event_source_url: url || window.location.href,
        custom_data: params,
        user_data: { em: u.em, ph: u.ph, fn: u.fn, ln: u.ln, external_id: u.external_id, visitor_id: visitorId() },
        fbp: readCookie('_fbp'),
        fbc: readFbc(),
      }),
    }).catch(() => {});
  } catch (_) { /* never throw */ }
}

// GA4 view_cart — fired when the cart drawer/page opens with items in it. This
// is GA4-ONLY: Meta has no standard ViewCart event, so the pixel is
// intentionally not touched here. Pass the same {content_ids, contents, value,
// currency} shape used for the other funnel events. Safe/no-op without gtag and
// fully wrapped, so it can never break the cart UI.
export function viewCart(params = {}) {
  if (typeof window === 'undefined') return;
  try {
    googleEvent('view_cart', {
      currency: params.currency || 'INR',
      value: Number(params.value || 0),
      items: ga4Items(params),
    });
  } catch (_) { /* never throw */ }
}

// GA4 add_shipping_info — fired when the shopper commits a valid shipping
// address + delivery method (just before the order is placed). GA4-ONLY, like
// view_cart; pass {contents, value, currency, shipping_tier}. Wrapped + no-op
// without gtag so it can never break checkout.
export function addShippingInfo(params = {}) {
  if (typeof window === 'undefined') return;
  try {
    googleEvent('add_shipping_info', {
      currency: params.currency || 'INR',
      value: Number(params.value || 0),
      shipping_tier: params.shipping_tier || undefined,
      items: ga4Items(params),
    });
  } catch (_) { /* never throw */ }
  fpTrack('AddShippingInfo', params); // our own funnel events
}

// GA4 add_payment_info — fired when the payment method is chosen (cod/prepaid),
// just before the order is placed. GA4-ONLY; pass {contents, value, currency,
// payment_type}. Wrapped + no-op without gtag.
export function addPaymentInfo(params = {}) {
  if (typeof window === 'undefined') return;
  try {
    googleEvent('add_payment_info', {
      currency: params.currency || 'INR',
      value: Number(params.value || 0),
      payment_type: params.payment_type || undefined,
      items: ga4Items(params),
    });
  } catch (_) { /* never throw */ }
  fpTrack('AddPaymentInfo', params); // our own funnel events
  // Meta AddPaymentInfo (pixel + CAPI, one event id) for COD and prepaid —
  // as Shopify's Meta app sends it when payment details are submitted.
  try {
    metaTrack('AddPaymentInfo', {
      content_ids: params.content_ids, contents: params.contents, content_type: 'product',
      value: Number(params.value || 0), currency: params.currency || 'INR',
    });
  } catch (_) { /* never throw */ }
}

// Meta PageView for every page, first load included: browser pixel + its
// Conversions API copy under one event id, like Shopify's Meta app. Held
// until the pixel loads (which needs marketing consent); each path once.
let lastMetaPath = null;
export function metaPageView(path) {
  if (typeof window === 'undefined' || !path || path === lastMetaPath) return;
  lastMetaPath = path;
  try { metaTrack('PageView', {}); } catch (_) { /* never throw */ }
}

// The cart drawer counts as a page: one page view each time it opens, at a
// virtual /cart address, even with an empty bag. GA4 page_view; Meta PageView
// in the browser + its Conversions API copy (one event id, only with marketing
// consent: held until the pixel loads, which needs consent); and a view_cart
// row in our own funnel events.
export function cartPageView() {
  if (typeof window === 'undefined') return;
  try {
    googleEvent('page_view', {
      page_location: window.location.origin + '/cart',
      page_path: '/cart',
      page_title: 'Cart',
    });
  } catch (_) { /* never throw */ }
  try { metaTrack('PageView', {}); } catch (_) { /* never throw */ }
  try { fpTrack('ViewCart', {}); } catch (_) { /* never throw */ }
}

// Search results shown for a query (Meta Search + CAPI, GA4 search with the
// term, first-party search). Call once per submitted query.
export function trackSearch(term) {
  const q = String(term || '').trim();
  if (!q) return;
  fbTrack('Search', { search_string: q.slice(0, 100), content_type: 'product' });
}

// Product saved to the wishlist (Meta AddToWishlist + CAPI, GA4
// add_to_wishlist, first-party add_to_wishlist).
export function trackWishlist(product = {}) {
  if (!product || product.id == null) return;
  fbTrack('AddToWishlist', {
    content_ids: [String(product.id)], content_type: 'product', content_name: product.name || undefined,
    value: Number(product.price || 0), currency: 'INR', contents: [{ id: String(product.id), quantity: 1 }],
  });
}

// Browser ids to send with an order / checkout request, so the server-side
// Purchase matches this shopper: Meta _fbp/_fbc and the GA4 client id. Also
// whether the shopper allowed marketing cookies: the Meta pixel only loads
// with that consent, so fbq existing means yes. The server sends Meta a
// Purchase only when this is true, as Shopify does. Stores without a cookie
// banner track every visitor, so for them it is always yes — also when the
// shopper checks out before the pixel has started.
const TRACKS_EVERYONE = new Set(['morbix', 'soxbae', 'crosscoin']);
export function trackingIds() {
  if (typeof window === 'undefined') return {};
  const out = { marketing_consent: TRACKS_EVERYONE.has(String(BRAND).toLowerCase()) || !!window.fbq };
  const fbp = readCookie('_fbp'); if (fbp) out.fbp = fbp;
  const fbc = readFbc(); if (fbc) out.fbc = fbc;
  // The visit (traffic report): our own checkout sends it as utm_session_id;
  // this carries it through Shiprocket Checkout so its orders link to it too.
  const sid = fpSessionId(); if (sid) out.utm_session_id = sid;
  const vid = visitorId(); if (vid) out.visitor_id = vid;
  // GA4 session (cookie _ga_<stream>: "GS1.1.<session id>.<number>…" or the
  // newer "GS2.1.s<session id>$o<number>…"), so the server's purchase is
  // credited to this visit and its source, not to "(not set)".
  try {
    const m = document.cookie.match(/(?:^|; )_ga_[A-Z0-9]+=([^;]*)/);
    const v = m ? decodeURIComponent(m[1]) : '';
    const g1 = v.match(/^GS1\.\d+\.(\d+)\.(\d+)/);
    const g2 = v.match(/^GS2\.\d+\.s(\d+)\$o(\d+)/);
    const sess = g1 || g2;
    if (sess) { out.ga_session_id = sess[1]; out.ga_session_number = sess[2]; }
  } catch (_) { /* never throw */ }
  const ga = readCookie('_ga'); // GA1.1.<client id>
  const m = ga && ga.match(/^GA\d\.\d\.(.+)$/);
  if (m) out.ga_client_id = m[1];
  return out;
}

// Purchase — fired browser-side on the order-confirmation (thank-you) view.
//
// The eventID is DETERMINISTIC (`Purchase_<order_number>`) and matches the
// backend's server-side Purchase event id exactly, so Meta deduplicates the
// two into one conversion instead of double-counting. Because the server
// already sends Purchase via the Conversions API, this is intentionally NOT
// relayed again here — the browser pixel is the second, deduped leg.
const pendingPurchases = new Map();
export function fbPurchase(orderNumber, params = {}) {
  if (typeof window === 'undefined' || !orderNumber || orderNumber === '—') return Promise.resolve(false);
  const order = String(orderNumber);
  const key = `velquira-purchase-fired-v2:${order}`;
  try { if (sessionStorage.getItem(key) === '1') return Promise.resolve(true); } catch (_) { /* optional storage */ }
  if (pendingPurchases.has(order)) return pendingPurchases.get(order);
  const prepare = () => { try { ensurePurchasePixel().catch(() => {}); } catch (_) { /* optional tracking */ } };
  prepare();
  const send = new Promise((resolve) => {
    let tries = 0;
    const attempt = () => {
      if (tries && tries % 10 === 0) prepare();
      if (typeof window.fbq?.callMethod === 'function' && getConsent().marketing) {
        try {
          window.fbq('track', 'Purchase', { ...params, order_id: order }, { eventID: `Purchase_${order}` });
          try { sessionStorage.setItem(key, '1'); } catch (_) { /* optional storage */ }
          completePurchaseForThankYou(order);
          resolve(true); return;
        } catch (_) { /* retry while the pixel is unavailable */ }
      }
      if (++tries >= 120) { resolve(false); return; }
      setTimeout(attempt, 1000);
    };
    setTimeout(attempt, 0);
  });
  pendingPurchases.set(order, send);
  send.then((sent) => { if (!sent) pendingPurchases.delete(order); });
  return send;
}
