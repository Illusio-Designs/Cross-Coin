import { Announcement } from '../base/announcement/announcement';
import { IconButton } from '../base/buttons/icon-button';
import { useState, useRef, useEffect, useSyncExternalStore } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Notification01Icon, Package01Icon, WhatsappIcon, Tick02Icon } from '@hugeicons/core-free-icons';
import { useNotifications } from '../../hooks/useNotifications';
import { SkeletonList } from '../ui/Skeleton';
import { enablePush, sendTestPush, pushSupported, pushPermission } from '../../utils/pushNotifications';
import { showError, showSuccess } from '../../utils/toastNotification';
import { notificationSoundReady, previewNotificationSound, subscribeToNotificationSound } from '../../utils/notificationSound';

function timeAgo(date) {
  const s = Math.floor((Date.now() - new Date(date)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

const BellIcon = (props) => <HugeiconsIcon icon={Notification01Icon} size={18} strokeWidth={2} {...props} />;

const ICONS = {
  order: <HugeiconsIcon icon={Package01Icon} size={18} strokeWidth={2} />,
  whatsapp: <HugeiconsIcon icon={WhatsappIcon} size={18} strokeWidth={2} />,
};

export default function NotificationBell({ orderAlerts, whatsappAlerts }) {
  const { notifications, unreadCount, markAllRead, clearAll, seeding } = useNotifications({ orderAlerts, whatsappAlerts });
  const soundReady = useSyncExternalStore(subscribeToNotificationSound, notificationSoundReady, () => false);
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  // Web Push: "on" once granted + subscribed. Re-subscribes silently on load so
  // an already-opted-in browser stays registered after a redeploy.
  const [pushOn, setPushOn] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  useEffect(() => {
    if (orderAlerts && pushSupported() && pushPermission() === 'granted') {
      enablePush().then(r => setPushOn(!!r.ok)).catch(() => {});
    }
  }, [orderAlerts]);
  // Push a test alert to this device, so staff see right away that alerts
  // arrive (and, if not, why the push service refused it).
  const runTest = async (endpoint) => {
    if (!endpoint) return;
    const t = await sendTestPush(endpoint);
    if (t.ok) showSuccess('notifyTest', 'Test alert sent. It should appear in a few seconds.');
    else showError('notifyFailed', t.message || 'The test alert could not be sent.');
  };
  const handleEnablePush = async () => {
    setPushBusy(true);
    try {
      const r = await enablePush();
      if (r.ok) { setPushOn(true); runTest(r.endpoint); }
      else if (r.reason === 'denied') showError('notifyFailed', 'Notifications are blocked. Enable them for this site in your browser settings.');
      else if (r.reason === 'disabled') showError('notifyFailed', 'Push is not configured on the server yet (VAPID keys missing).');
      else if (r.reason === 'unsupported') showError('notifyFailed', 'This browser does not support push notifications.');
      else showError('notifyFailed', 'Could not enable notifications. Please try again.');
    } catch {
      showError('notifyFailed', 'Could not enable notifications. Please try again.');
    } finally { setPushBusy(false); }
  };

  // Close on outside click
  useEffect(() => {
    const handler = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const toggle = () => {
    setOpen(p => {
      if (!p) markAllRead();
      return !p;
    });
  };

  // Dashboard pages switch via the URL path (see utils/dashboardRouting +
  // the shell's popstate listener). Pushing the path and firing a popstate
  // lets the shell swap the view without any prop threading.
  const goTo = (view) => {
    const url = view === 'main' ? '/dashboard' : `/dashboard/${view}`;
    window.history.pushState({}, '', url);
    window.dispatchEvent(new PopStateEvent('popstate'));
    setOpen(false);
  };
  const openNotification = (n) => goTo(n.type === 'order' ? 'orders' : 'whatsapp');

  // On iPhone/iPad, web-push only works once the site is added to the Home
  // Screen as a standalone app. When it isn't, show a hint instead of an
  // "Enable alerts" button that would just fail.
  const iosNeedsInstall = orderAlerts && typeof window !== 'undefined'
    && /iphone|ipad|ipod/i.test(window.navigator.userAgent || '')
    && !(window.navigator.standalone === true
      || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches))
    && !pushSupported();

  return (
    <div ref={ref} style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <IconButton
        icon={BellIcon}
        className="dh-action dh-bell"
        onClick={toggle}
        aria-label={unreadCount > 0 ? `Notifications, ${unreadCount} new` : 'Notifications'}
        aria-expanded={open}
        title="Notifications"
        indicator={unreadCount > 0 && (
          <span className="dh-bell-count" aria-hidden="true">{unreadCount > 99 ? '99+' : unreadCount}</span>
        )}
      />

      {open && (
        <div className="notif-panel">
          <div className="notif-head">
            <div className="notif-h-title">
              Notifications
              {unreadCount > 0 && <span className="notif-count">{unreadCount > 99 ? '99+' : unreadCount}</span>}
            </div>
            <div className="notif-h-actions">
              {orderAlerts && pushSupported() && (
                pushOn ? (
                  <span className="notif-alerts"><HugeiconsIcon icon={Tick02Icon} size={12} strokeWidth={3} /> Alerts on</span>
                ) : (
                  <button className="notif-enable" onClick={handleEnablePush} disabled={pushBusy}>
                    {pushBusy ? 'Enabling…' : 'Enable alerts'}
                  </button>
                )
              )}
              {notifications.length > 0 && (
                <button className="notif-clear" onClick={clearAll}>Clear all</button>
              )}
            </div>
          </div>

          <div className="notif-sound-setup">
            <span>Sound while the app is open</span>
            <button type="button" className="notif-enable" onClick={previewNotificationSound}>
              {soundReady ? 'Preview sound' : 'Enable sound'}
            </button>
          </div>

          {iosNeedsInstall && (
            <Announcement
              title="Order alerts on iPhone"
              description="Tap Share → Add to Home Screen. Open Obzus from that icon and enable alerts here."
              className="boardui-notification-announcement"
            />
          )}

          {notifications.length === 0 && seeding ? (
            <SkeletonList rows={4} label="Loading notifications…" />
          ) : notifications.length === 0 ? (
            <div className="notif-empty">No notifications yet</div>
          ) : (
            <div className="notif-list">
              {notifications.map(n => (
                <button key={n.id} type="button"
                  className={`notif-card notif-card--${n.type}${n.read ? ' is-read' : ''}`}
                  onClick={() => openNotification(n)}>
                  <span className="notif-chip">{ICONS[n.type]}</span>
                  <span className="notif-c-body">
                    <span className="notif-c-top">
                      <span className="notif-c-title">
                        {n.type === 'order' ? `New order · #${n.data.orderNumber}` : 'New WhatsApp message'}
                      </span>
                      {!n.read && <span className="notif-live" aria-hidden="true" />}
                    </span>
                    <span className="notif-c-desc">
                      {n.type === 'order'
                        ? <><span className="notif-amt">₹{Number(n.data.amount).toFixed(2)}</span> · {n.data.paymentType?.toUpperCase()}</>
                        : n.data.message}
                    </span>
                    <span className="notif-c-time">{timeAgo(n.time)}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
