import { useEffect, useRef, useState } from 'react';
import { watchCheckoutConfirmation } from '../lib/buyingFlow';
import Head from 'next/head';
import Link from 'next/link';
import { useRouter } from 'next/router';
import PageHero from '../components/common/PageHero';
import { useCart } from '../context/CartContext';
import { confirmShiprocketOrder, SR_SOURCE_KEY } from '../services/shiprocketCheckout';
import { fbPurchase } from '../utils/pixel';
import { takePurchaseForThankYou, hasConfirmedPurchase } from '../lib/thankYou';

const readSession = (k) => { try { return sessionStorage.getItem(k); } catch { return null; } };
const dropSession = (k) => { try { sessionStorage.removeItem(k); } catch { /* blocked */ } };

/* The thank-you page after every order:
     our own checkout      → ?order=<order number>
     Shiprocket Checkout   → ?oid=<Shiprocket order>&ost=<status>
   The Purchase fires here, once, with the event id Purchase_<order number> —
   the same id the server's Conversions API event uses, so Meta counts the
   sale once.
   - Our own checkout: the order is already saved; its details come from
     sessionStorage (lib/thankYou.js).
   - Shiprocket: on SUCCESS our backend confirms the order with Shiprocket and
     answers with our order number; any other status means the payment didn't
     complete. A checkout started from the cart empties the cart once the
     order is confirmed; a single Buy now leaves the cart alone.
   Not indexed (noindex here, /order-confirmation disallowed in robots.txt). */
export default function OrderConfirmation() {
  const router = useRouter();
  // The query is only known once the router is ready (static page).
  if (!router.isReady) return <ThankYou order="" oid="" waiting />;
  const q = router.query;
  const order = String(q.order || '').slice(0, 64);
  const oid = String(q.oid || '').slice(0, 64);
  return <ThankYou key={order || oid} order={order} oid={oid} />;
}

function ThankYou({ order, oid, waiting = false }) {
  const { clearCart, hydrated } = useCart();
  const [state, setState] = useState(() => {
    if (waiting) return { phase: 'loading' };
    if (order) return { phase: 'loading' };
    if (!oid) return { phase: 'none' };
    return { phase: 'loading' };
  });
  const done = useRef(false);
  const clearPending = useRef(false);

  useEffect(() => {
    if (waiting || done.current) return;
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
          dropSession(SR_SOURCE_KEY);
          clearPending.current = fromCart;
          setState({ phase: 'done', orderNumber: o.order_number });
          if (o.conversion_ready === false) return;
          const contents = o.items || [];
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
  }, [waiting, order, oid]);

  // Empty the cart only once it has loaded, so the load can't put it back.
  useEffect(() => {
    if (state.phase !== 'done' || !hydrated || !clearPending.current) return;
    clearPending.current = false;
    clearCart();
  }, [state.phase, hydrated, clearCart]);

  const { phase } = state;
  let hero;
  if (phase === 'none') {
    hero = { eyebrow: 'Orders', title: 'No order', accent: 'to show.', intro: 'Your orders are listed in your account.' };
  } else if (phase === 'done') {
    hero = { eyebrow: 'Thank you', title: 'Order', accent: 'placed.', intro: <>Order <b className="text-ink">#{state.orderNumber}</b> is confirmed. We&rsquo;ll send updates to you on WhatsApp.</> };
  } else if (phase === 'pending') {
    hero = { eyebrow: 'Thank you', title: 'Confirmation', accent: 'pending.', intro: 'We’re still checking your payment. If you were charged, please don’t pay again. Revisit this page to check for your order number.' };
  } else {
    hero = { eyebrow: 'Thank you', title: 'Confirming', accent: 'your order…', intro: 'This takes a moment.' };
  }

  return (
    <>
      <Head>
        <title>Thank you | Gripzus</title>
        <meta name="robots" content="noindex, nofollow" />
      </Head>
      <main className="bg-paper">
        <PageHero eyebrow={hero.eyebrow} title={hero.title} accent={hero.accent} intro={hero.intro} />
        <div className="wrap section-y">
          <div className="flex flex-wrap gap-3">
            {phase === 'done' && (
              <Link href={`/track-order?order=${encodeURIComponent(state.orderNumber)}`} className="btn">Track your order</Link>
            )}
            {phase === 'pending' && oid && (
              <button type="button" className="btn" onClick={() => window.location.reload()}>Check order status</button>
            )}
            <Link href="/account" className="btn-outline">My orders</Link>
            <Link href="/products" className="btn-outline">Continue shopping</Link>
          </div>
        </div>
      </main>
    </>
  );
}
