'use client';

import { useEffect, useRef, useState } from 'react';
import { watchCheckoutConfirmation } from '../../lib/buyingFlow';
import Link from 'next/link';
import { CheckCircle, Clock, Truck } from 'lucide-react';
import { useCartContext } from '@/context/CartContext';
import { confirmShiprocketOrder, SR_SOURCE_KEY } from '@/lib/api/shiprocketCheckout';
import { fbPurchase, rememberBuyer } from '@/utils/pixel';
import { takePurchaseForThankYou, hasConfirmedPurchase } from '@/lib/thankYou';

const readSession = (k) => { try { return sessionStorage.getItem(k); } catch { return null; } };
const dropSession = (k) => { try { sessionStorage.removeItem(k); } catch { /* blocked */ } };

const BTN_PRIMARY = 'inline-flex items-center justify-center gap-2 rounded-full bg-sage px-8 py-3.5 text-sm font-medium uppercase tracking-wider text-white transition-colors duration-150 hover:bg-sage-dark focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-sage';
const BTN_LINK = 'text-sm text-brand-black underline underline-offset-4 hover:text-sage focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-sage';

/* The thank-you page. The Purchase fires here, once, with the event id
   Purchase_<order number> — the same id the server's Conversions API event
   uses, so Meta counts the sale once.
   - Our own checkout (cart drawer): the order is already saved; its details
     come from sessionStorage.
   - Shiprocket: on SUCCESS our backend confirms the order with Shiprocket and
     answers with our order number; any other status means the payment didn't
     complete. A checkout started from the cart empties the cart once the
     order is confirmed; a single Buy now leaves the cart alone. */
export default function OrderConfirmationClient({ order, oid }) {
  const { clearCart, cartReady } = useCartContext();
  const [state, setState] = useState(() => {
    if (order) return { phase: 'loading' };
    if (!oid) return { phase: 'none' };
    return { phase: 'loading' };
  });
  // Empty the cart only once it has loaded, so a late load can't refill it.
  const clearPending = useRef(false);
  const done = useRef(false);

  useEffect(() => {
    if (done.current) return;
    done.current = true;

    if (order) {
      const data = takePurchaseForThankYou(order);
      setState(hasConfirmedPurchase(order) ? { phase: 'done', orderNumber: order } : { phase: 'pending' });
      if (data) { try { fbPurchase(order, data); } catch (_) { /* optional tracking */ } }
      return;
    }
    if (!oid) return;

    const fromCart = readSession(SR_SOURCE_KEY) === 'cart';
    let confirmed = false;
    const stopConfirmation = watchCheckoutConfirmation(() => confirmShiprocketOrder(oid), {
      onPending: () => setState({ phase: 'pending' }),
      onConfirmed: (o) => {
        confirmed = true;
        try {
          clearPending.current = fromCart;
          setState({ phase: 'done', orderNumber: o.order_number });
          dropSession(SR_SOURCE_KEY);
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
    return () => {
      stopConfirmation();
      if (!confirmed) done.current = false;
    };
  }, [order, oid]);

  const { phase } = state;
  useEffect(() => {
    if (!clearPending.current || !cartReady || phase !== 'done') return;
    clearPending.current = false;
    clearCart();
  }, [phase, cartReady, clearCart]);

  const Mark = phase === 'loading' || phase === 'pending' ? Clock : CheckCircle;
  return (
    <section className="bg-white">
      <div className="flex min-h-[60vh] flex-col items-center justify-center gap-6 px-6 py-16 text-center">
        {phase !== 'none' && (
          <Mark size={48} strokeWidth={1.5} className={phase === 'done' ? 'text-success' : 'text-gray-400'} />
        )}
        {phase === 'none' ? (
          <>
            <p className="text-xs font-semibold uppercase tracking-widest text-gray-500">Orders</p>
            <h1 className="font-display text-3xl font-normal text-brand-black">No order to show</h1>
            <p className="max-w-md text-base leading-relaxed text-gray-600">Your orders are listed in your account.</p>
          </>
        ) : (
          <>
            <p className="text-xs font-semibold uppercase tracking-widest text-gray-500">Thank you</p>
            <h1 className="font-display text-3xl font-normal text-brand-black">
              {phase === 'loading' ? 'Confirming your order…' : phase === 'pending' ? 'Order confirmation pending' : 'Order placed!'}
            </h1>
            <p className="max-w-md text-base leading-relaxed text-gray-600">
              {phase === 'done' ? <>Order <b className="text-brand-black">#{state.orderNumber}</b> is confirmed. We&apos;ll send updates to you on WhatsApp.</> : null}
              {phase === 'pending' ? <>We&rsquo;re still checking your payment. If you were charged, please don&rsquo;t pay again. Revisit this page to check for your order number.</> : null}
              {phase === 'loading' ? <>This takes a moment.</> : null}
            </p>
          </>
        )}
        <div className="flex flex-wrap items-center justify-center gap-4">
          {phase === 'done' ? (
            <Link href={`/track-order?order=${encodeURIComponent(state.orderNumber)}`} className={BTN_PRIMARY}>
              <Truck size={16} /> Track your order
            </Link>
          ) : null}
          {phase === 'pending' && oid && (
            <button type="button" className={BTN_PRIMARY} onClick={() => window.location.reload()}>Check order status</button>
          )}
          <Link href="/account" className={BTN_LINK}>My orders</Link>
          <Link href="/collections/all" className={BTN_LINK}>Continue shopping</Link>
        </div>
      </div>
    </section>
  );
}
