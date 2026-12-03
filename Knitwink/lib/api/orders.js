import { runNativeOrder, waitForNativePayment } from '../buyingFlow';
import { trackingIds } from '@/utils/pixel'

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'https://api.crosscoin.in'
const BRAND = 'knitwink'

function headers(token) {
  const h = { 'Content-Type': 'application/json', 'X-Brand-Name': BRAND }
  if (token) h.Authorization = `Bearer ${token}`
  return h
}

function getToken() {
  if (typeof window === 'undefined') return null
  return localStorage.getItem('token')
}

// Get user's orders
export async function getUserOrders(params = {}) {
  const token = getToken()
  const qp = new URLSearchParams()
  if (params.status) qp.append('status', params.status)
  if (params.page) qp.append('page', params.page)
  if (params.limit) qp.append('limit', params.limit)
  const res = await fetch(`${API_URL}/api/orders/my-orders?${qp.toString()}`, { headers: headers(token) })
  if (!res.ok) throw new Error('Failed to fetch orders')
  return res.json()
}

// Create order (logged-in user)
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
  const token = getToken()
  const res = await fetch(`${API_URL}/api/orders`, {
    method: 'POST',
    headers: headers(token),
    body: JSON.stringify(withTracking(orderData)),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.message || 'Order creation failed')
  return data

  });
}

// Create guest order
export async function createGuestOrder(orderData) {
  return runNativeOrder(BRAND, orderData, async () => {
  const res = await fetch(`${API_URL}/api/orders/guest-checkout`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(withTracking(orderData)),
  })
  const data = await res.json()
  // Store auto-created user token
  const newToken = res.headers.get('x-auth-token')
  if (newToken) {
    localStorage.setItem('token', newToken)
    window.dispatchEvent(new Event('storage'))
  }
  if (!res.ok) throw new Error(data.message || 'Order creation failed')
  return data

  });
}

// Track order by order number (public)
export async function trackOrder(orderNumber) {
  const res = await fetch(`${API_URL}/api/orders/track/${encodeURIComponent(orderNumber)}`, {
    headers: headers(getToken()),
  })
  if (!res.ok) throw new Error('Order not found')
  return res.json()
}

// Cancel order
export async function cancelOrder(orderId, reason = '') {
  const token = getToken()
  const res = await fetch(`${API_URL}/api/orders/${orderId}/cancel`, {
    method: 'PUT',
    headers: headers(token),
    body: JSON.stringify({ reason }),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.message || 'Cancellation failed')
  return data
}

// Initiate checkout (prepaid, logged-in)
export async function initiateCheckout(checkoutData) {
  const token = getToken()
  const res = await fetch(`${API_URL}/api/checkout/initiate`, {
    method: 'POST',
    headers: headers(token),
    body: JSON.stringify(withTracking(checkoutData)),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.message || 'Checkout failed')
  return data
}

// Initiate guest checkout (prepaid, no auth)
export async function initiateGuestCheckout(checkoutData) {
  const res = await fetch(`${API_URL}/api/checkout/guest/initiate`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(withTracking(checkoutData)),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.message || 'Checkout failed')
  return data
}

// Create Razorpay order
export async function createRazorpayOrder({ amount, currency = 'INR', receipt, isGuest = false }) {
  const endpoint = isGuest ? '/api/payments/guest/razorpay/order' : '/api/payments/razorpay/order'
  const token = getToken()
  const res = await fetch(`${API_URL}${endpoint}`, {
    method: 'POST',
    headers: isGuest ? headers() : headers(token),
    body: JSON.stringify({ amount, currency, receipt }),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.message || 'Payment order failed')
  return data.order
}

// Verify Razorpay payment
export function verifyPayment({ orderId, razorpayPaymentId, razorpayOrderId, razorpaySignature, reservation_id }) {
  return waitForNativePayment(async () => {
    const response = await fetch(`${API_URL}/api/payments/razorpay/verify`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ orderId, razorpayPaymentId, razorpayOrderId, razorpaySignature, reservation_id }),
    });
    return { status: response.status, data: await response.json().catch(() => ({})) };
  });
}

// Get shipping fees
export async function getShippingFees() {
  const token = getToken()
  const res = await fetch(`${API_URL}/api/shipping-fees`, {
    headers: token ? headers(token) : { 'X-Brand-Name': BRAND },
  })
  if (!res.ok) return []
  return res.json()
}

// Shipping addresses
export async function getUserAddresses() {
  const token = getToken()
  const res = await fetch(`${API_URL}/api/shipping-addresses`, { headers: headers(token) })
  if (!res.ok) return []
  const data = await res.json()
  return Array.isArray(data) ? data : data?.shippingAddresses || data?.addresses || []
}

export async function createAddress(data) {
  const token = getToken()
  const res = await fetch(`${API_URL}/api/shipping-addresses`, {
    method: 'POST',
    headers: headers(token),
    body: JSON.stringify(data),
  })
  return res.json()
}

function normaliseAddr(data) {
  return {
    full_name: data.full_name || data.fullName || '',
    address: data.address || '',
    city: data.city || '',
    state: data.state || '',
    postal_code: data.postal_code || data.postalCode || data.pincode || '',
    country: data.country || 'India',
    phone_number: data.phone_number || data.phoneNumber || data.phone || '',
    is_default: data.is_default ?? data.isDefault ?? false,
  }
}

// Create shipping address (camelCase format used by CartDrawer)
export async function createShippingAddress(data) {
  const token = getToken()
  const res = await fetch(`${API_URL}/api/shipping-addresses`, {
    method: 'POST',
    headers: headers(token),
    body: JSON.stringify(normaliseAddr(data)),
  })
  const result = await res.json()
  if (!res.ok) throw new Error(result.message || result.error?.message || 'Failed to create address')
  return result.shippingAddress || result
}

// Update shipping address (camelCase format used by CartDrawer)
export async function updateShippingAddress(id, data) {
  const token = getToken()
  const res = await fetch(`${API_URL}/api/shipping-addresses/${id}`, {
    method: 'PUT',
    headers: headers(token),
    body: JSON.stringify(normaliseAddr(data)),
  })
  const result = await res.json()
  if (!res.ok) throw new Error(result.message || result.error?.message || 'Failed to update address')
  return result.shippingAddress || result
}

// Retry checkout — extends stock reservation & gets new Razorpay order
export async function retryCheckout(reservationId) {
  const token = getToken()
  const res = await fetch(`${API_URL}/api/checkout/retry`, {
    method: 'POST',
    headers: headers(token),
    body: JSON.stringify({ reservation_id: reservationId }),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.message || 'Retry failed')
  return data
}

// Check if a pincode is serviceable
export async function checkPincodeServiceability(pincode) {
  const res = await fetch(`${API_URL}/api/serviceability/${pincode}`, {
    headers: { 'X-Brand-Name': BRAND },
  })
  if (!res.ok) return { serviceable: true, cod_allowed: true, city: null, state: null }
  const data = await res.json()
  return {
    serviceable: data.serviceable !== false,
    cod_allowed: data.cod_allowed !== false || data.cod_available !== false,
    estimated_delivery_days: data.estimated_delivery_days || 5,
    city: data.city ?? null,
    state: data.state ?? null,
  }
}

// Validate a coupon code
export async function validateCoupon({ code, cartTotal, paymentMode, cartItems }) {
  const res = await fetch(`${API_URL}/api/coupons/validate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Brand-Name': BRAND },
    body: JSON.stringify({ code, cartTotal, paymentMode, cartItems }),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.message || 'Invalid coupon')
  return data
}

// Public list of active coupons for the current brand — used to surface
// tap-to-apply offers in the cart drawer. Uses the SAME base URL + brand
// header as validateCoupon. Returns [] on any failure so the UI can render
// nothing without extra guarding.
export async function getPublicCoupons() {
  try {
    const res = await fetch(`${API_URL}/api/coupons/listing`, {
      headers: { 'Content-Type': 'application/json', 'X-Brand-Name': BRAND },
    })
    if (!res.ok) return []
    const data = await res.json().catch(() => ({}))
    return Array.isArray(data?.coupons) ? data.coupons : []
  } catch {
    return []
  }
}

// Alias for CartDrawer compatibility
export { verifyPayment as updateOrderPayment }

// Aliases for backward compatibility
export const getOrders = getUserOrders
export const getOrder = async (id) => {
  const token = typeof window !== 'undefined' ? localStorage.getItem('token') : null
  const res = await fetch(`${API_URL}/api/orders/${id}`, {
    headers: { 'Content-Type': 'application/json', 'X-Brand-Name': BRAND, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  })
  if (!res.ok) throw new Error('Order not found')
  return res.json()
}

// ── Returns & refunds ──────────────────────────────────────────────────────
export async function createReturn(formData) {
  const token = getToken()
  const h = { 'X-Brand-Name': BRAND }
  if (token) h.Authorization = `Bearer ${token}`
  const res = await fetch(`${API_URL}/api/returns`, { method: 'POST', headers: h, body: formData })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.message || 'Return request failed')
  return data
}

export async function getMyReturns() {
  const res = await fetch(`${API_URL}/api/returns/my`, { headers: headers(getToken()) })
  if (!res.ok) throw new Error('Failed to fetch returns')
  return res.json()
}

// ── Abandoned-cart capture (WhatsApp recovery) ───────────────────────────────
// Record the shopper's in-progress checkout (phone + cart summary) so the
// backend can message them if they don't complete. Best-effort + keepalive so
// it still lands if they close the tab. Brand comes from the X-Brand-Name
// header (resolved server-side); headers() also attaches auth when present.
export async function captureAbandonedCart(payload) {
  try {
    await fetch(`${API_URL}/api/abandoned-cart`, {
      method: 'POST',
      headers: headers(getToken()),
      body: JSON.stringify(payload),
      keepalive: true,
    })
  } catch (_) { /* best-effort, never block checkout */ }
}
