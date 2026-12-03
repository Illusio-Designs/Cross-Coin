'use client';

import { useEffect, useRef, useState } from 'react';
import { watchCheckoutConfirmation } from '../../lib/buyingFlow';
import Link from 'next/link';
import { useStore } from '@/lib/store';
import { confirmCheckoutReturn } from '@/lib/api/orders';
import { SR_SOURCE_KEY } from '@/lib/api/shiprocketCheckout';
import { fbPurchase, rememberBuyer } from '@/utils/pixel';
import { takePurchaseForThankYou, hasConfirmedPurchase } from '@/lib/thankYou';

const readSession = (k) => { try { return sessionStorage.getItem(k); } catch { return null; } };
const dropSession = (k) => { try { sessionStorage.removeItem(k); } catch { /* blocked */ } };

/* The thank-you page's client side.
   own:     our own checkout placed the order; fires the browser Purchase
            with the details the bag handed over (lib/thankYou.js), once.
   success: landing from Shiprocket Checkout's redirect. A checkout started
            from the bag empties the bag (a single Buy now leaves it alone),
            and our backend confirms the order (sending this browser's ids +
            cookie choice). It answers with our own order number, so the
            browser Purchase (only with marketing consent) and the server one
            share the event id Purchase_<order number> and Meta counts the
            sale once.
 */
export default function CheckoutReturn({ mode, orderId, orderNumber, children }) {
  const { cartHydrated, clearCart } = useStore();
  const done = useRef(false);
  const clearPending = useRef(false);
  const [state, setState] = useState({ phase: 'loading' });

  useEffect(() => {
    if (mode !== 'own' || done.current || !orderNumber) return;
    done.current = true;
    const data = takePurchaseForThankYou(orderNumber);
    setState(hasConfirmedPurchase(orderNumber) ? { phase: 'done', orderNumber } : { phase: 'pending' });
    if (data) { try { fbPurchase(orderNumber, data); } catch (_) { /* optional tracking */ } }
  }, [mode, orderNumber]);

  useEffect(() => {
    if (mode !== 'success' || done.current || !orderId) return undefined;
    let stopConfirmation;
    let confirmed = false;
    // Wait a tick for the saved bag to hydrate from localStorage.
    const t = setTimeout(() => {
      if (done.current) return;
      done.current = true;
      const fromBag = readSession(SR_SOURCE_KEY) === 'cart';

      stopConfirmation = watchCheckoutConfirmation(() => confirmCheckoutReturn(orderId), {
        onPending: () => setState({ phase: 'pending' }),
        onConfirmed: (o) => {
          confirmed = true;
          try {
            if (!o?.order_number) { setState({ phase: 'pending' }); return; }
            clearPending.current = fromBag;
            dropSession(SR_SOURCE_KEY);
            setState({ phase: 'done', orderNumber: o.order_number });
            if (o.conversion_ready === false) return;
            const contents = o.items || [];
            // The buyer's hashed email / phone (from our server): the browser
            // Purchase then matches as well as the server's, and so do their
            // later visits.
            if (o.am) rememberBuyer(o.am);
            fbPurchase(o.order_number, {
              content_ids: contents.map((i) => i.id),
              content_type: 'product',
              contents,
              num_items: contents.reduce((s, i) => s + (i.quantity || 1), 0),
              value: Number(o.value || 0),
              currency: 'INR',
              order_id: o.order_number,
            });
          } catch (_) { /* A saved order stays confirmed if optional browser effects fail. */ }
        },
      });
    }, 0);
    return () => {
      clearTimeout(t);
      if (stopConfirmation) {
        stopConfirmation();
        if (!confirmed) done.current = false;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, orderId]);

  useEffect(() => {
    if (state.phase !== 'done' || !clearPending.current || !cartHydrated) return;
    clearPending.current = false; clearCart(true);
  }, [state.phase, cartHydrated, clearCart]);

  if (state.phase !== 'done') return (
    <>
      <h1>{state.phase === 'pending' ? 'Order confirmation pending' : 'Confirming your order…'}</h1>
      <p className="m-oc__lede">{state.phase === 'pending' ? 'We’re still checking your payment. If you were charged, please don’t pay again. Revisit this page to check for your order number.' : 'We are verifying your order. This takes a moment.'}</p>
      {state.phase === 'pending' && orderId && (
        <button type="button" className="m-btn m-btn--fill" onClick={() => window.location.reload()}>Check order status</button>
      )}
      <Link className="m-btn" href="/contact">Contact support</Link>
    </>
  );
  return <><p className="m-oc__lede">Order <b>#{state.orderNumber}</b></p>{orderId && <Link className="m-btn m-btn--fill" href={`/track-order?order=${encodeURIComponent(state.orderNumber)}`}>Track your order</Link>}{children}</>;
}
