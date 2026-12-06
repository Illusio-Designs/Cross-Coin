import { useEffect, useRef, useCallback, useState } from 'react';
import { notifyEvent } from '../lib/adminToast';
import { hasActiveOrderPush } from '../utils/pushNotifications';
import { getAuthToken } from '../utils/authToken';
import { clearPendingNotificationSound, notificationSoundReady, playNotificationSound, resumeNotificationSound, unlockNotificationSound } from '../utils/notificationSound';

const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'https://api.crosscoin.in';
const MAX_NOTIFICATIONS = 50;

// While the tab is in the background: show "(2) New order" in the tab title and,
// a desktop pop-up for browsers that are using the dashboard fallback.
let hiddenCount = 0;
let baseTitle = null;
function flagHidden(type, data, showPopup = true) {
  if (typeof document === 'undefined' || !document.hidden) return;
  if (baseTitle === null) baseTitle = document.title;
  hiddenCount += 1;
  document.title = `(${hiddenCount}) ${type === 'order' ? 'New order' : 'New WhatsApp'} · ${baseTitle}`;
  try {
    if (showPopup && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      const isOrder = type === 'order';
      const amount = data.amount != null ? ` · ₹${Math.round(Number(data.amount) || 0).toLocaleString('en-IN')}` : '';
      const n = new Notification(isOrder ? `New order ${data.orderNumber || ''}`.trim() : 'New WhatsApp message', {
        body: isOrder ? `${String(data.paymentType || '').toUpperCase()}${amount}`.replace(/^ · /, '') : (data.message || data.phone || ''),
        tag: isOrder ? `order-${data.orderNumber}` : `wa-${data.id}`,
        icon: '/favicon.ico',
      });
      n.onclick = () => { try { window.focus(); n.close(); } catch (_) {} };
      return true;
    }
  } catch (_) { /* pop-ups are best-effort */ }
}
function clearHiddenFlag() {
  if (baseTitle !== null) { document.title = baseTitle; baseTitle = null; }
  hiddenCount = 0;
}

export function useNotifications({ orderAlerts, whatsappAlerts }) {
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  // True until the one-time 24h seed below has answered (the bell shows
  // skeleton rows instead of "No notifications yet" meanwhile).
  const [seeding, setSeeding] = useState(true);
  const seenIds = useRef({ orders: new Set(), whatsapp: new Set() });

  const addNotification = useCallback(async (type, data) => {
    const item = { id: `${type}-${data.id || Date.now()}`, type, data, read: false, time: new Date() };
    setNotifications(prev => [item, ...prev].slice(0, MAX_NOTIFICATIONS));
    setUnreadCount(c => c + 1);
    if (type === 'order') {
      // A push subscription doesn't guarantee an audible system notification.
      // Play the dashboard chime while visible, even when push is enabled.
      const visible = !document.hidden;
      if (visible) playNotificationSound(type);
      if (await hasActiveOrderPush()) {
        flagHidden(type, data, false);
        return;
      }
      // A native fallback popup already plays the device's notification sound.
      if (flagHidden(type, data)) return;
      if (!visible) playNotificationSound(type);
    } else {
      flagHidden(type, data);
      playNotificationSound(type);
    }
    notifyEvent(type, data); // gooey toast with a "View" action
  }, []);

  useEffect(() => {
    if (!orderAlerts && !whatsappAlerts) return;
    let alive = true;
    let controller = null;
    let backoffTimer = null;
    const sessionStartedAt = new Date();
    const sinceRef = { current: sessionStartedAt.toISOString() };

    const process = (data) => {
      for (const order of (orderAlerts ? data.orders || [] : [])) {
        if (new Date(order.createdAt) < sessionStartedAt) continue;
        if (!seenIds.current.orders.has(order.id)) {
          seenIds.current.orders.add(order.id);
          window.dispatchEvent(new CustomEvent('dashboard-order-created', { detail: { brandId: order.brand_id } }));
          addNotification('order', {
            id: order.id,
            orderNumber: order.order_number,
            amount: order.final_amount,
            paymentType: order.payment_type,
          });
        }
      }
      // New WhatsApp messages — only inbound (customer messages). Dedup by the
      // inbound message's createdAt so outbound replies never re-trigger.
      for (const conv of (whatsappAlerts ? data.whatsapp || [] : [])) {
        const inboundMsg = conv.Messages?.[0];
        if (!inboundMsg) continue;
        if (new Date(inboundMsg.createdAt || conv.last_message_at) < sessionStartedAt) continue;
        const key = `${conv.id}-${inboundMsg.createdAt || conv.last_message_at}`;
        if (!seenIds.current.whatsapp.has(key)) {
          seenIds.current.whatsapp.add(key);
          addNotification('whatsapp', {
            id: conv.id,
            phone: conv.customer_phone,
            message: conv.last_message,
          });
        }
      }
    };

    // Delivery has two modes so a BACKGROUND tab still gets alerts instead of
    // depending only on Web Push (which may not land):
    //   • VISIBLE tab → long-poll: the server HOLDS the request up to ~25s and
    //     returns the instant an event fires → near-instant delivery.
    //   • HIDDEN tab  → a quick check (wait=0, nothing held on the server) every
    //     ~60s, so a missed push still surfaces within a minute instead of only
    //     when the tab is refocused. Nothing is held in the background, so idle
    //     background tabs still cost 0 Passenger workers.
    let running = false;
    const schedule = (ms) => { clearTimeout(backoffTimer); backoffTimer = setTimeout(loop, ms); };
    const loop = async () => {
      if (!alive) { running = false; return; }
      const token = getAuthToken();
      if (!token) { running = false; schedule(5000); return; } // wait for login

      running = true;
      const hidden = typeof document !== 'undefined' && document.hidden;
      controller = new AbortController();
      try {
        const url = `${API_BASE}/api/notifications/poll?since=${encodeURIComponent(sinceRef.current)}${hidden ? '&wait=0' : ''}`;
        const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal });
        running = false;
        if (res.status === 401) return; // stop on auth failure (page reload restarts)
        if (res.ok) {
          const data = await res.json();
          if (!alive) return;
          if (data.serverTime) sinceRef.current = data.serverTime;
          process(data);
        }
        // Visible: reconnect immediately (re-hold). Hidden: check again in ~60s.
        schedule(document.hidden ? 60000 : 0);
      } catch (e) {
        running = false;
        if (!alive) return;
        if (e.name === 'AbortError') { schedule(document.hidden ? 60000 : 0); return; }
        schedule(document.hidden ? 60000 : 5000); // network error — back off
      }
    };

    // One-time seed: the bell is otherwise empty until a live event arrives while
    // the page is open (and resets on every reload) — which reads as "notifications
    // don't show". Pull the last 24h of activity once (wait=0 → immediate, no hold)
    // and add it as READ + SILENT: it appears in the list, but plays no sound and
    // never inflates the unread badge. The live loop below still fires sound +
    // unread for genuinely new events (deduped via seenIds).
    const seed = async () => {
      const token = getAuthToken();
      if (!token) { setSeeding(false); return; }
      try {
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const res = await fetch(
          `${API_BASE}/api/notifications/poll?since=${encodeURIComponent(since)}&wait=0`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (!alive || !res.ok) return;
        const data = await res.json();
        const items = [];
        for (const order of (orderAlerts ? data.orders || [] : [])) {
          if (new Date(order.createdAt) >= sessionStartedAt) continue;
          if (seenIds.current.orders.has(order.id)) continue;
          seenIds.current.orders.add(order.id);
          items.push({
            id: `order-${order.id}`, type: 'order', read: true,
            time: order.createdAt ? new Date(order.createdAt) : new Date(),
            data: { id: order.id, orderNumber: order.order_number, amount: order.final_amount, paymentType: order.payment_type },
          });
        }
        for (const conv of (whatsappAlerts ? data.whatsapp || [] : [])) {
          const inboundMsg = conv.Messages?.[0];
          if (new Date(inboundMsg?.createdAt || conv.last_message_at) >= sessionStartedAt) continue;
          const key = `${conv.id}-${inboundMsg?.createdAt || conv.last_message_at}`;
          if (seenIds.current.whatsapp.has(key)) continue;
          seenIds.current.whatsapp.add(key);
          items.push({
            id: `whatsapp-${conv.id}`, type: 'whatsapp', read: true,
            time: conv.last_message_at ? new Date(conv.last_message_at) : new Date(),
            data: { id: conv.id, phone: conv.customer_phone, message: conv.last_message },
          });
        }
        if (alive && items.length) {
          items.sort((a, b) => new Date(b.time) - new Date(a.time));
          setNotifications(prev => [...items, ...prev].slice(0, MAX_NOTIFICATIONS));
        }
      } catch (_) { /* seeding is best-effort */ }
      finally { if (alive) setSeeding(false); }
    };
    seed();

    schedule(2000);

    // On any visibility change, abort the in-flight request and re-run in the
    // right mode straight away: hold when visible (instant), quick+60s when
    // hidden. The `since` timestamp means the resume poll returns everything
    // missed while the tab was in the background, so nothing is lost.
    const onVisible = () => {
      if (!alive) return;
      if (!document.hidden) {
        clearHiddenFlag();
        resumeNotificationSound();
      }
      if (controller) { try { controller.abort(); } catch (_) {} }
      if (!running) schedule(document.hidden ? 60000 : 0);
    };
    document.addEventListener('visibilitychange', onVisible);

    // An installed app can lose audio when backgrounded or interrupted.
    // Keep listening for gestures so the next tap can restore it.
    const evts = ['pointerup', 'touchend', 'keydown', 'click'];
    const onGesture = () => { if (!notificationSoundReady()) unlockNotificationSound(); };
    evts.forEach((e) => window.addEventListener(e, onGesture, { passive: true }));
    window.addEventListener('pageshow', resumeNotificationSound);
    window.addEventListener('focus', resumeNotificationSound);

    return () => {
      alive = false;
      clearPendingNotificationSound();
      clearTimeout(backoffTimer);
      if (controller) { try { controller.abort(); } catch (_) {} }
      document.removeEventListener('visibilitychange', onVisible);
      evts.forEach((e) => window.removeEventListener(e, onGesture));
      window.removeEventListener('pageshow', resumeNotificationSound);
      window.removeEventListener('focus', resumeNotificationSound);
    };
  }, [addNotification, orderAlerts, whatsappAlerts]);

  const markAllRead = useCallback(() => {
    setNotifications(prev => prev.map(n => ({ ...n, read: true })));
    setUnreadCount(0);
  }, []);

  const clearAll = useCallback(() => {
    setNotifications([]);
    setUnreadCount(0);
  }, []);

  return { notifications, unreadCount, markAllRead, clearAll, seeding };
}
