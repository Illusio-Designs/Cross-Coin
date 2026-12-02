import { useEffect, useState } from 'react';
import Button from '../ui/Button';

const CURRENT_RELEASE = process.env.NEXT_PUBLIC_OBZUS_RELEASE;

export default function PwaUpdates() {
  const [available, setAvailable] = useState(null);

  useEffect(() => {
    const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    if (!standalone) return;
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});
    }
    if (!CURRENT_RELEASE) return;

    let busy = false;
    const controller = new AbortController();

    async function check() {
      if (busy || document.visibilityState !== 'visible') return;
      busy = true;
      try {
        const response = await fetch('/api/app-version', { cache: 'no-store', signal: controller.signal });
        if (!response.ok) return;
        const { version } = await response.json();
        if (!version || version === CURRENT_RELEASE || controller.signal.aborted || document.visibilityState !== 'visible') return;
        // Never reload immediately after login or while a staff member works.
        // A reload forces another /users/me request on mobile connections.
        setAvailable(version);
      } catch { /* Retry when the app is active again. */ }
      finally { busy = false; }
    }

    document.addEventListener('visibilitychange', check);
    window.addEventListener('pageshow', check);
    window.addEventListener('online', check);
    const timer = window.setInterval(check, 5 * 60 * 1000);
    check();
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pageshow', check);
      window.removeEventListener('online', check);
      window.clearInterval(timer);
    };
  }, []);

  return available ? (
    <aside className="dl-pwa-update" aria-label="Dashboard update available">
      <span>Dashboard update available</span>
      <Button size="sm" onClick={() => {
        window.location.reload();
      }}>Update now</Button>
    </aside>
  ) : null;
}
