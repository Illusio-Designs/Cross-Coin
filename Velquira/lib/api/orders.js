import { runNativeOrder, waitForNativePayment } from '../buyingFlow';
/* Orders / checkout / payments API — mirrors Knitwink/lib/api/orders.js.
 *
 * Covers the full purchase flow against the Cross-Coin backend:
 *   - COD orders:      POST /api/orders            (auth)
 *                      POST /api/orders/guest-checkout (guest)
 *   - Prepaid:         POST /api/checkout/initiate       (auth)
 *                      POST /api/checkout/guest/initiate (guest)
 *                      POST /api/checkout/retry
 *                      POST /api/payments/razorpay/verify
 *   - Order history:   GET  /api/orders/my-orders, /api/orders/:id
 *   - Tracking:        GET  /api/orders/track/:orderNumber (public)
 *   - Cancellation:    PUT  /api/orders/:id/cancel
 *   - Shipping fees:   GET  /api/shipping-fees
 *   - Serviceability:  GET  /api/serviceability/:pincode
 *   - Coupons:         POST /api/coupons/validate
 */
import { API_URL, BRAND, authHeaders, getToken, setToken } from './client';
import { trackingIds } from '@/utils/pixel';

// ── Order history ──────────────────────────────────────────────────────────
export async function getUserOrders(params = {}) {
  const qp = new URLSearchParams();
  if (params.status) qp.append('status', params.status);
  if (params.page) qp.append('page', params.page);
  if (params.limit) qp.append('limit', params.limit);
  const res = await fetch(`${API_URL}/api/orders/my-orders?${qp.toString()}`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to fetch orders');
  return res.json();
}

export async function getOrder(id) {
  const res = await fetch(`${API_URL}/api/orders/${id}`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Order not found');
  return res.json();
}

// ── COD orders ─────────────────────────────────────────────────────────────
// Read a first-party cookie by name (set on this storefront's own domain).
function readCookie(name) {
  try {
    const m = document.cookie.match('(?:^|; )' + name.replace(/([.$?*|{}()\[\]\\/+^])/g, '\\$1') + '=([^;]*)');
    return m ? decodeURIComponent(m[1]) : null;
  } catch { return null; }
}

// Attach first-party tracking ids to an order/checkout payload so the backend
// can (a) link the order to the visit's traffic source via utm_session_id and
// (b) improve Meta match quality with the Facebook browser id (_fbp) and click
// id (_fbc), plus the GA4 client id (ga_client_id). _fbc is reconstructed from
// a stored fbclid when the cookie is absent. All best-effort — never blocks checkout.
function withTracking(data) {
  const out = { ...(data || {}) };
  try {
    if (typeof window !== 'undefined') {
      const sid = localStorage.getItem('utm_session_id');
      if (sid && !out.utm_session_id) out.utm_session_id = sid;
      const fbp = readCookie('_fbp');
      if (fbp && !out.fbp) out.fbp = fbp;
      let fbc = readCookie('_fbc');
      if (!fbc) {
        const clid = localStorage.getItem('fbclid');
        if (clid) fbc = 'fb.1.' + Date.now() + '.' + clid;
      }
      if (fbc && !out.fbc) out.fbc = fbc;
      // Also the cookie ids the pixel helper reads (adds the GA4 client id).
      const ids = trackingIds();
      for (const k of Object.keys(ids)) if (ids[k] && !out[k]) out[k] = ids[k];
    }
  } catch { /* ignore */ }
  return out;
}

export async function createOrder(orderData) {
  return runNativeOrder(BRAND, orderData, async () => {
  const res = await fetch(`${API_URL}/api/orders`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(withTracking(orderData)),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || 'Order creation failed');
  return data;

  });
}

export async function createGuestOrder(orderData) {
  return runNativeOrder(BRAND, orderData, async () => {
  const res = await fetch(`${API_URL}/api/orders/guest-checkout`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(withTracking(orderData)),
  });
  const data = await res.json().catch(() => ({}));
  // Guest checkout auto-creates a user and returns a session token.
  const newToken = res.headers.get('x-auth-token');
  if (newToken) setToken(newToken);
  if (!res.ok) throw new Error(data.message || 'Order creation failed');
  return data;

  });
}

// ── Order tracking (public) ────────────────────────────────────────────────
export async function trackOrder(orderNumber) {
  const res = await fetch(`${API_URL}/api/orders/track/${encodeURIComponent(orderNumber)}`, {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Order not found');
  return res.json();
}

// ── Cancellation ───────────────────────────────────────────────────────────
export async function cancelOrder(orderId, reason = '') {
  const res = await fetch(`${API_URL}/api/orders/${orderId}/cancel`, {
    method: 'PUT',
    headers: authHeaders(),
    body: JSON.stringify({ reason }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || 'Cancellation failed');
  return data;
}

// ── Prepaid checkout initiation ────────────────────────────────────────────
export async function initiateCheckout(checkoutData) {
  const res = await fetch(`${API_URL}/api/checkout/initiate`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(withTracking(checkoutData)),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || 'Checkout failed');
  return data;
}

export async function initiateGuestCheckout(checkoutData) {
  const res = await fetch(`${API_URL}/api/checkout/guest/initiate`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(withTracking(checkoutData)),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || 'Checkout failed');
  return data;
}

// Retry checkout — extends stock reservation & returns a fresh Razorpay order.
export async function retryCheckout(reservationId) {
  const res = await fetch(`${API_URL}/api/checkout/retry`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ reservation_id: reservationId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || 'Retry failed');
  return data;
}

// ── Razorpay ───────────────────────────────────────────────────────────────
export async function createRazorpayOrder({ amount, currency = 'INR', receipt, isGuest = false }) {
  const endpoint = isGuest ? '/api/payments/guest/razorpay/order' : '/api/payments/razorpay/order';
  const res = await fetch(`${API_URL}${endpoint}`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ amount, currency, receipt }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || 'Payment order failed');
  return data.order;
}

export function verifyPayment({ orderId, razorpayPaymentId, razorpayOrderId, razorpaySignature, reservation_id }) {
  return waitForNativePayment(async () => {
    const response = await fetch(`${API_URL}/api/payments/razorpay/verify`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ orderId, razorpayPaymentId, razorpayOrderId, razorpaySignature, reservation_id }),
    });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  });
}

// ── Shipping fees ──────────────────────────────────────────────────────────
export async function getShippingFees() {
  const res = await fetch(`${API_URL}/api/shipping-fees`, {
    headers: getToken() ? authHeaders() : { 'X-Brand-Name': BRAND },
  });
  if (!res.ok) return [];
  return res.json();
}

// ── Serviceability ─────────────────────────────────────────────────────────
export async function checkPincodeServiceability(pincode) {
  try {
    const res = await fetch(`${API_URL}/api/serviceability/${pincode}`, {
      headers: { 'X-Brand-Name': BRAND },
    });
    if (!res.ok) return { serviceable: true, cod_allowed: true, city: null, state: null };
    const data = await res.json();
    return {
      serviceable: data.serviceable !== false,
      cod_allowed: data.cod_allowed !== false && data.cod_available !== false,
      estimated_delivery_days: data.estimated_delivery_days || 5,
      city: data.city || null,
      state: data.state || null,
    };
  } catch {
    return { serviceable: true, cod_allowed: true, city: null, state: null };
  }
}

// ── Coupons ────────────────────────────────────────────────────────────────
// Public list of coupons the current brand is currently offering — the
// "available offers" a customer can tap to auto-apply in the cart. Uses the
// same brand-scoped client/headers as validateCoupon; returns [] on failure.
export async function getPublicCoupons() {
  try {
    const res = await fetch(`${API_URL}/api/coupons/listing`, { headers: authHeaders() });
    if (!res.ok) return [];
    const data = await res.json().catch(() => ({}));
    return Array.isArray(data) ? data : data?.coupons || [];
  } catch {
    return [];
  }
}

export async function validateCoupon({ code, cartTotal, paymentMode, cartItems }) {
  const res = await fetch(`${API_URL}/api/coupons/validate`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ code, cartTotal, paymentMode, cartItems }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || 'Invalid coupon');
  return data;
}

// ── Abandoned-cart capture (WhatsApp recovery) ───────────────────────────────
// Record the shopper's in-progress checkout (phone + cart summary) so the
// backend can message them on WhatsApp if they don't complete. Best-effort +
// keepalive so it still lands if they close the tab. The brand comes from the
// X-Brand-Name header that authHeaders() sets (same as every other call here).
// Backend contract: { phone (10 digits, required), name, cartSummary (≤250),
// itemCount, cartValue }; it responds 400 if the phone is invalid.
export async function captureAbandonedCart(payload) {
  try {
    await fetch(`${API_URL}/api/abandoned-cart`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(payload),
      keepalive: true,
    });
  } catch { /* best-effort, never block checkout */ }
}

// Aliases for backward-compat with Knitwink naming.
export const getOrders = getUserOrders;
export const updateOrderPayment = verifyPayment;

// ── Returns & refunds ──────────────────────────────────────────────────────
// createReturn takes a FormData (order_id, reason, note, resolution, upi_id,
// items JSON, images[]) — do NOT set Content-Type so the browser adds the
// multipart boundary; we still attach the bearer token + brand header.
export async function createReturn(formData) {
  const headers = { 'X-Brand-Name': BRAND };
  const t = getToken();
  if (t) headers.Authorization = `Bearer ${t}`;
  const res = await fetch(`${API_URL}/api/returns`, { method: 'POST', headers, body: formData });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || 'Return request failed');
  return data;
}

export async function getMyReturns() {
  const res = await fetch(`${API_URL}/api/returns/my`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to fetch returns');
  return res.json();
}
