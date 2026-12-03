import { runNativeOrder } from '../../lib/buyingFlow';
import axios from "axios";
import { API_URL, BRAND_NAME, addBrandHeader, attachFbTracking } from "./config";
import { trackingIds } from "../../utils/fbqTrack";

export const getUserOrders = async (params = {}) => {
  try {
    const token = localStorage.getItem("token");
    const queryParams = new URLSearchParams();
    if (params.status) queryParams.append("status", params.status);
    if (params.page) queryParams.append("page", params.page);
    if (params.limit) queryParams.append("limit", params.limit);
    const response = await axios.get(`${API_URL}/api/orders/my-orders?${queryParams.toString()}`, {
      headers: { Authorization: `Bearer ${token}`, "X-Brand-Name": "crosscoin" },
    });
    return response.data;
  } catch (error) { throw error.response?.data || error.message; }
};

export const createOrder = async (orderData) => {
  return runNativeOrder(BRAND_NAME, orderData, async () => {
  try {
    const token = localStorage.getItem("token");
    const utmSessionId = localStorage.getItem('utm_session_id');
    if (utmSessionId) orderData.utm_session_id = utmSessionId;
    Object.assign(orderData, trackingIds()); // fbp / fbc / ga_client_id for server-side attribution
    attachFbTracking(orderData);
    const response = await axios.post(`${API_URL}/api/orders`, orderData, {
      headers: { Authorization: `Bearer ${token}`, "X-Brand-Name": "crosscoin" },
      withCredentials: true, timeout: 30000,
    });
    return response.data;
  } catch (error) { throw error.response?.data || error.message; }

  });
};

export const createGuestOrder = async (orderData) => {
  return runNativeOrder(BRAND_NAME, orderData, async () => {
  try {
    const utmSessionId = localStorage.getItem('utm_session_id');
    if (utmSessionId) orderData.utm_session_id = utmSessionId;
    Object.assign(orderData, trackingIds()); // fbp / fbc / ga_client_id for server-side attribution
    attachFbTracking(orderData);
    const response = await axios.post(`${API_URL}/api/orders/guest-checkout`, orderData, {
      headers: { "X-Brand-Name": "crosscoin" }, withCredentials: true,
    });
    const newToken = response.headers['x-auth-token'];
    if (newToken) {
      localStorage.setItem('token', newToken);
      window.dispatchEvent(new Event('storage'));
    }
    return response.data;
  } catch (error) { throw error.response?.data || error.message; }

  });
};

function trackingHeaders() {
  const token = typeof window === 'undefined' ? null : localStorage.getItem('token');
  return addBrandHeader(token ? { headers: { Authorization: `Bearer ${token}` } } : {});
}

export const trackOrderByOrderNumber = async (orderNumber) => {
  try {
    const response = await axios.get(`${API_URL}/api/orders/track/${encodeURIComponent(orderNumber)}`, trackingHeaders());
    return response.data;
  } catch (error) { throw error.response?.data || error.message; }
};

export const trackOrderByAWB = async (awbNumber) => {
  try {
    const response = await axios.get(`${API_URL}/api/orders/track/awb?awb_number=${encodeURIComponent(awbNumber)}`, trackingHeaders());
    return response.data;
  } catch (error) { throw error.response?.data || error.message; }
};

export const cancelOrder = async (orderId, reason = '') => {
  try {
    const token = localStorage.getItem("token");
    const response = await axios.put(`${API_URL}/api/orders/${orderId}/cancel`, { reason }, {
      headers: { Authorization: `Bearer ${token}`, "X-Brand-Name": BRAND_NAME },
    });
    return response.data;
  } catch (error) { throw error.response?.data || error.message; }
};

export const initiateReturn = async (orderId, reason = '') => {
  try {
    const token = localStorage.getItem("token");
    const response = await axios.post(`${API_URL}/api/orders/${orderId}/return`, { reason }, {
      headers: { Authorization: `Bearer ${token}`, "X-Brand-Name": BRAND_NAME },
    });
    return response.data;
  } catch (error) { throw error.response?.data || error.message; }
};

// ── Returns & refunds ───────────────────────────────────────────────────────
// createReturn posts a FormData: order_id, reason (damaged | defective | wrong |
// notdesc | changed | other), note, images (up to 4 files; required for damaged /
// defective / wrong / notdesc) and, for COD orders only, upi_id + payout_phone
// (the 10-digit mobile linked to that UPI). The server decides the refund route
// (prepaid → original payment method, COD → UPI); there is no resolution field.
// axios sets the multipart boundary when body is FormData.
// getMyReturns → { success, returns: [{ return_number, status, reason,
// requested_amount, refund_amount, charges_deducted, resolution, upi_id,
// payout_phone, is_cod, admin_note, payout_proof, created_at, Order: {...} }] }.
export const createReturn = async (formData) => {
  try {
    const token = localStorage.getItem("token");
    const response = await axios.post(`${API_URL}/api/returns`, formData, {
      headers: { Authorization: `Bearer ${token}`, "X-Brand-Name": BRAND_NAME },
    });
    return response.data;
  } catch (error) { throw error.response?.data || error.message; }
};

export const getMyReturns = async () => {
  try {
    const token = localStorage.getItem("token");
    const response = await axios.get(`${API_URL}/api/returns/my`, {
      headers: { Authorization: `Bearer ${token}`, "X-Brand-Name": BRAND_NAME },
    });
    return response.data;
  } catch (error) { throw error.response?.data || error.message; }
};

// ── Abandoned-cart capture (WhatsApp recovery) ───────────────────────────────
// Record the shopper's in-progress checkout (phone + cart summary) so the
// backend can message them if they don't complete. Best-effort + keepalive so
// it still lands if they close the tab — uses fetch (axios has no keepalive).
// Brand is resolved server-side from the X-Brand-Name header.
// payload: { phone (10 digits REQUIRED), name, cartSummary (<=250), itemCount, cartValue }
export const captureAbandonedCart = async (payload) => {
  try {
    await fetch(`${API_URL}/api/abandoned-cart`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Brand-Name": BRAND_NAME },
      body: JSON.stringify(payload),
      keepalive: true,
    });
  } catch (_) { /* best-effort, never block checkout */ }
};
