// @generated — DO NOT EDIT. Source: shared/frontend/buyingFlow.js
// Edit that file then run: node scripts/sync-frontend-shared.mjs
// One in-flight opening per storefront, and one confirmation per provider order.
// These guards deduplicate requests; they do not decide whether payment succeeded.
const openings = new Map();
const confirmations = new Map();

export function runCheckoutOpening(brand, start) {
  if (openings.has(brand)) return openings.get(brand);
  const task = Promise.resolve().then(start).finally(() => openings.delete(brand));
  openings.set(brand, task);
  return task;
}

export function confirmVerifiedOrder(brand, providerId, request) {
  const id = String(providerId || '').trim();
  if (!id) return Promise.reject(new Error('Order reference is required'));
  const key = `${brand}:${id}`;
  if (confirmations.has(key)) return confirmations.get(key);
  const task = Promise.resolve().then(request).then((order) => {
    if (!order?.ok || !String(order.order_number || '').trim() || order.order_number === '—' ||
        (order.conversion_ready !== false && (order.value == null || String(order.value).trim() === '' ||
        !Number.isFinite(Number(order.value)) || Number(order.value) < 0 ||
        !Array.isArray(order.items) || !order.items.length ||
        order.items.some((item) => item?.id == null || !Number.isSafeInteger(Number(item.quantity)) || Number(item.quantity) <= 0)))) {
      const error = new Error('Order confirmation is still pending');
      error.code = 'CHECKOUT_CONFIRMATION_PENDING';
      throw error;
    }
    return order;
  }).finally(() => confirmations.delete(key));
  confirmations.set(key, task);
  return task;
}

export function watchCheckoutConfirmation(check, { onConfirmed, onPending }) {
  const delays = [500, 1500, 5000, 10000, 20000, 30000, 30000, 30000, 30000];
  let stopped = false;
  let showingPending = false;
  let timer;
  async function confirm(attempt) {
    if (stopped) return;
    let order;
    try {
      order = await check();
    } catch (error) {
      if (stopped) return;
      if (!showingPending && (attempt >= 2 || error?.code === 'CHECKOUT_CONFIRMATION_PENDING')) {
        showingPending = true;
        onPending();
      }
      if (attempt < delays.length) timer = setTimeout(() => confirm(attempt + 1), delays[attempt]);
      return;
    }
    if (!stopped) onConfirmed(order);
  }
  confirm(0);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

// Re-check the same signed payment. This never opens a new charge.
export async function waitForNativePayment(request) {
  const delays = [750, 2000, 5000];
  let data;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    let response;
    try { response = await request(); } catch (_) { /* retry a lost response */ }
    const status = response?.status;
    data = response?.data;
    if (data?.success && data.order) return data;
    if (status && status !== 202 && status < 500) throw new Error(data?.message || 'Payment verification failed');
    if (attempt < delays.length) await new Promise(resolve => setTimeout(resolve, delays[attempt]));
  }
  throw new Error(data?.message || 'We are still checking this payment. If you were charged, please do not pay again.');
}

function orderTrackingPath(reference) {
  const order = String(reference || '').trim();
  return /^[a-zA-Z0-9_-]{1,100}$/.test(order) ? `/track-order?order=${encodeURIComponent(order)}` : null;
}

export function orderTrackingAfterLogin(search) {
  return orderTrackingPath(new URLSearchParams(search).get('track_order'));
}

export function normalizeCheckoutLines(lines) {
  if (!Array.isArray(lines) || !lines.length) throw new Error('Choose an available product option');
  const quantities = new Map();
  for (const line of lines) {
    const id = String(line?.variationId ?? '');
    const quantity = Number(line?.quantity ?? 1);
    if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0 || !Number.isSafeInteger(quantity) || quantity <= 0) {
      throw new Error('Some product options or quantities are invalid');
    }
    const total = (quantities.get(id) || 0) + quantity;
    if (!Number.isSafeInteger(total)) throw new Error('Quantity is too large');
    quantities.set(id, total);
  }
  return [...quantities].map(([variationId, quantity]) => ({ variationId, quantity }));
}

export function shiprocketCheckoutItems(lines) {
  const normalized = normalizeCheckoutLines(lines);
  const pack = lines.some((line) => line.packId || line.packGroup || line.packPrice);
  if (!pack) return { pack, items: normalized.map(({ variationId, quantity }) => ({ variant_id: variationId, quantity })) };
  return {
    pack,
    items: lines.map((line, index) => ({
      variant_id: String(line.variationId),
      quantity: Number(line.quantity ?? 1),
      ...(line.packGroup ? { pack_group: line.packGroup }
        : line.packId || line.packPrice ? { pack_id: line.packId || `fixed-${index}` } : {}),
    })),
  };
}

export async function readCheckoutTokenResponse(response) {
  const data = await response.json().catch(() => ({}));
  const token = data?.result?.token || data?.token;
  if (!response.ok || data?.success !== true || typeof token !== 'string' || !token.trim()) {
    throw new Error(data?.message || 'Checkout could not be started');
  }
  return data;
}

export function cleanCheckoutFallbackUrl(href) {
  const url = new URL(href);
  for (const name of [...url.searchParams.keys()]) {
    if (/^attributes\[fastrr_redirect(?:_uuid|_time)?\]$/.test(name)) url.searchParams.delete(name);
  }
  return url.href;
}

// Native COD retries must reuse the key after a lost response. Do not discard
// it until the verified order has been handed to the confirmation screen.
const nativeOrders = new Map();
const nativeAttemptKeys = new Map();
const nativeStorageKeys = new Map();
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}
export function runNativeOrder(brand, body, send) {
  const selection = {};
  for (const name of ['items', 'shipping_address_id', 'shipping_address', 'guest_info', 'payment_type', 'coupon_id', 'discount_amount', 'notes']) selection[name] = body[name];
  const fingerprint = JSON.stringify(canonical(selection));
  const key = `${brand}:${fingerprint}`;
  if (nativeOrders.has(key)) return nativeOrders.get(key);
  const task = Promise.resolve().then(async () => {
    let storageKey;
    try {
      const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(fingerprint));
      storageKey = `${brand}:native-order:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
    } catch (_) { /* memory-only retry protection if Web Crypto is unavailable */ }
    let attemptKey = nativeAttemptKeys.get(key) || body.idempotency_key;
    if (storageKey) {
      try { attemptKey = sessionStorage.getItem(storageKey) || attemptKey; } catch (_) { /* optional storage */ }
      if (!nativeStorageKeys.has(brand)) nativeStorageKeys.set(brand, new Set());
      nativeStorageKeys.get(brand).add(storageKey);
    }
    if (!attemptKey) {
      try { attemptKey = crypto.randomUUID(); } catch (_) { attemptKey = `order-${Date.now()}-${Math.random().toString(36).slice(2)}`; }
    }
    if (storageKey) { try { sessionStorage.setItem(storageKey, attemptKey); } catch (_) { /* optional storage */ } }
    nativeAttemptKeys.set(key, attemptKey);
    body.idempotency_key = attemptKey;
    return send();
  }).catch((error) => { nativeOrders.delete(key); throw error; });
  nativeOrders.set(key, task);
  return task;
}

export function resetNativeOrderAttempts(brand) {
  for (const key of nativeAttemptKeys.keys()) if (key.startsWith(`${brand}:`)) nativeAttemptKeys.delete(key);
  for (const key of nativeOrders.keys()) if (key.startsWith(`${brand}:`)) nativeOrders.delete(key);
  for (const key of nativeStorageKeys.get(brand) || []) { try { sessionStorage.removeItem(key); } catch (_) { /* optional storage */ } }
  nativeStorageKeys.delete(brand);
}
