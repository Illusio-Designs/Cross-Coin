import Head from 'next/head';
import { R } from '@/components/test/routes';
import { useEffect, useMemo, useRef, useState } from 'react';
import { watchCheckoutConfirmation } from '../../lib/buyingFlow';
import { useRouter } from 'next/router';
import TestLayout from '../../components/test/TestLayout';
import { I } from '../../components/test/ui';
import { clearCart } from '../../components/test/store';
import { fbPurchase } from '@/utils/fbqTrack';
import { confirmShiprocketOrder, SR_SOURCE_KEY } from '../../lib/shiprocketCheckout';
import { takePurchaseForThankYou, completePurchaseForThankYou, hasConfirmedPurchase } from '../../lib/thankYou';
import { rememberBuyer } from '../../utils/fbAdvancedMatching';

const readSession = (k) => { try { return sessionStorage.getItem(k); } catch (_) { return null; } };
const dropSession = (k) => { try { sessionStorage.removeItem(k); } catch (_) { /* blocked */ } };

/* The thank-you page after every order (/thank-you and /order-confirmation):
     our own checkout      → ?order=<order number>  (older links: ?order_number=)
     Shiprocket Checkout   → ?oid=<Shiprocket order>&ost=<status>
   The Purchase fires here, once, with the event id Purchase_<order number> —
   the same id the server's Conversions API event uses, so Meta counts the
   sale once.
   - Our own checkout: the order is already saved; its Purchase details come
     from sessionStorage and are kept until the browser pixel is ready.
   - Shiprocket: on SUCCESS our backend confirms the order with Shiprocket and
     answers with our order number; any other status means the payment didn't
     complete. A checkout started from the cart empties the cart once the
     order is confirmed; a single Buy now leaves the cart alone. */
export default function TestThankYou() {
  const router = useRouter();
  const q = router.query;
  const order = String(q.order_number || q.order || '').slice(0, 64);
  const oid = String(q.oid || '').slice(0, 64);
  const key = `${order}|${oid}`;
  // Shiprocket confirmation result for `key`: { key, phase: 'done' | 'pending', orderNumber }.
  const [sr, setSr] = useState({ key: '' });
  const handled = useRef('');
  const eta = useMemo(() => {
    const d = new Date(); d.setDate(d.getDate() + 5);
    try { return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }); } catch (_) { return ''; }
  }, []);

  useEffect(() => {
    if (!router.isReady) return;
    if (handled.current === key) return;
    handled.current = key;

    if (order) {
      const data = takePurchaseForThankYou(order);
      setSr({ key, phase: hasConfirmedPurchase(order) ? 'done' : 'pending', orderNumber: order });
      if (data) {
        try { fbPurchase(order, data).then((sent) => { if (sent) completePurchaseForThankYou(order); }); } catch (_) { /* analytics never blocks the page */ }
      }
      return;
    }
    if (!oid) return;

    const fromCart = readSession(SR_SOURCE_KEY) === 'cart';
    let confirmed = false;
    const stopConfirmation = watchCheckoutConfirmation(() => confirmShiprocketOrder(oid), {
      onPending: () => setSr({ key, phase: 'pending' }),
      onConfirmed: (o) => {
        confirmed = true;
        try {
          setSr({ key, phase: 'done', orderNumber: o.order_number });
          dropSession(SR_SOURCE_KEY);
          if (fromCart) clearCart();
          if (o.conversion_ready === false) return;
          const contents = o.items || [];
          // The buyer's hashed email / phone (from our server): the browser
          // Purchase then matches as well as the server's, and so do their
          // later visits.
          if (o.am) rememberBuyer(o.am);
          try {
            fbPurchase(o.order_number, {
              content_ids: contents.map((i) => String(i.id)), content_type: 'product',
              contents,
              num_items: contents.reduce((s, i) => s + (i.quantity || 1), 0),
              value: Number(o.value || 0), currency: 'INR',
            });
          } catch (_) { /* analytics never blocks the page */ }
        } catch (_) { /* A saved order stays confirmed if optional browser effects fail. */ }
      },
    });
    return () => {
      stopConfirmation();
      if (!confirmed && handled.current === key) handled.current = '';
    };
  }, [router.isReady, key, order, oid]);

  const phase = !router.isReady ? 'loading' : order ? (sr.key === key ? sr.phase : 'loading') : !oid ? 'none' : sr.key === key ? sr.phase : 'loading';
  const orderNo = order || (sr.key === key ? sr.orderNumber || '' : '');

  return (
    <TestLayout>
      <Head><title>{phase === 'none' ? 'Orders — CrossCoin' : 'Order confirmation — CrossCoin'}</title><meta name="robots" content="noindex, nofollow" /></Head>
      <div className="wrap" style={{ maxWidth: 560, paddingBlock: '48px 70px', textAlign: 'center' }}>
        {phase === 'none' ? (<>
          <h1 style={{ margin: '20px 0 8px' }}>No order to show</h1>
          <p style={{ color: 'var(--ink-soft)' }}>There is no order reference in this link. Check your order message or contact support.</p>
          <button className="btn btn--crimson" onClick={() => router.push(R.shop)}>Continue shopping</button>
        </>) : (<>
          <div className="tyseal">{I.check(34)}</div>
          <h1 style={{ fontFamily: 'Fraunces,serif', fontSize: 'clamp(26px,5vw,40px)', margin: '20px 0 8px' }}>{phase === 'loading' ? 'Confirming your order…' : phase === 'pending' ? 'Order confirmation pending' : 'Order placed'}</h1>
          {phase === 'loading'
            ? <p className="mono" style={{ fontSize: 14, color: 'var(--ink-soft)' }}>This takes a moment.</p>
            : phase === 'pending'
              ? <p className="mono" style={{ fontSize: 14, color: 'var(--ink-soft)' }}>We&rsquo;re still checking your payment. If you were charged, please don&rsquo;t pay again. Revisit this page to check for your order number.</p>
              : orderNo
                ? <p className="mono" style={{ fontSize: 14, color: 'var(--ink-soft)' }}>Order <b style={{ color: 'var(--crimson-text)' }}>{orderNo}</b> is confirmed.</p>
                : <p className="mono" style={{ fontSize: 14, color: 'var(--ink-soft)' }}>Your order is confirmed.</p>}
          {phase === 'done' && (
            <p style={{ color: 'var(--ink-soft)', fontSize: 14.5, lineHeight: 1.6, marginTop: 10 }}>
              We&rsquo;ll keep you updated as your order ships. Estimated delivery by <b>{eta}</b>.
            </p>
          )}
          <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap', marginTop: 26 }}>
            <button className="btn btn--crimson btn--lg" onClick={() => router.push(R.shop)}>Continue shopping</button>
            {phase === 'pending' && oid && <button type="button" className="btn btn--lg" onClick={() => window.location.reload()}>Check order status</button>}
            {phase === 'done' && orderNo && <button className="btn btn--lg" onClick={() => router.push(`${R.track}?order=${encodeURIComponent(orderNo)}`)}>Track your order</button>}
          </div>
        </>)}
      </div>
    </TestLayout>
  );
}
