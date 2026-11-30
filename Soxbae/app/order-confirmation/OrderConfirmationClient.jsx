'use client';

import { useEffect, useRef, useState } from 'react';
import { watchCheckoutConfirmation } from '../../lib/buyingFlow';
import Link from 'next/link';
import Icon from '@/components/Icon';
import { useCart } from '@/context/CartContext';
import { confirmShiprocketOrder, SR_SOURCE_KEY } from '@/lib/api/shiprocketCheckout';
import { fbPurchase, rememberBuyer } from '@/utils/pixel';
import { takePurchaseForThankYou, hasConfirmedPurchase } from '@/lib/thankYou';

const readSession = (k) => { try { return sessionStorage.getItem(k); } catch { return null; } };
const dropSession = (k) => { try { sessionStorage.removeItem(k); } catch { /* blocked */ } };

/* The thank-you page. The Purchase fires here, once, with the event id
   Purchase_<order number> — the same id the server's Conversions API event
   uses, so Meta counts the sale once.
   - Our own checkout: the order is already saved; its details come from
     sessionStorage.
   - Shiprocket: on SUCCESS our backend confirms the order with Shiprocket and
     answers with our order number; any other status means the payment didn't
     complete. A checkout started from the cart empties the cart once the
     order is confirmed; a single Buy now leaves the cart alone. */
export default function OrderConfirmationClient({ order, id, oid, ost }) {
  const { clear, openCart } = useCart();
  const [state, setState] = useState(() => {
    if (order) return { phase: 'loading' };
    if (!oid) return { phase: 'none' };
    return ost === 'SUCCESS' ? { phase: 'loading' } : { phase: 'failed', ost };
  });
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
    if (!oid || ost !== 'SUCCESS') return;

    const fromCart = readSession(SR_SOURCE_KEY) === 'cart';
    let confirmed = false;
    const stopConfirmation = watchCheckoutConfirmation(() => confirmShiprocketOrder(oid), {
      onPending: () => setState({ phase: 'pending' }),
      onConfirmed: (o) => {
        confirmed = true;
        try {
          setState({ phase: 'done', orderNumber: o.order_number });
          dropSession(SR_SOURCE_KEY);
          if (fromCart) clear();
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
  }, [order, oid, ost, clear]);

  const { phase } = state;
  return (
    <div className="container" style={{ paddingTop: 34, paddingBottom: 50 }}>
      <div className="page-hero">
        {phase === 'failed' ? (
          <>
            <span className="eyebrow">Payment not completed</span>
            <h1>Your order isn&rsquo;t placed yet</h1>
            <p>The checkout didn&rsquo;t go through{state.ost ? ` (${state.ost.toLowerCase()})` : ''}, so we couldn’t confirm the order. Check your payment status before trying again. You can try again whenever you&rsquo;re ready.</p>
          </>
        ) : phase === 'none' ? (
          <>
            <span className="eyebrow">Orders</span>
            <h1>No order to show</h1>
            <p>Your orders are listed in your account.</p>
          </>
        ) : (
          <>
            <span className="eyebrow">Thank you</span>
            <h1>{phase === 'loading' ? 'Confirming your order…' : phase === 'pending' ? 'Order confirmation pending' : 'Order placed!'}</h1>
            <p>
              {phase === 'done' ? <>Order <b>#{state.orderNumber}</b> is confirmed. We&rsquo;ll keep you posted as it ships.</> : null}
              {phase === 'pending' ? <>We haven&rsquo;t confirmed this order in our system yet. Keep your checkout reference and contact support before paying again.</> : null}
              {phase === 'loading' ? <>This takes a moment.</> : null}
            </p>
          </>
        )}
      </div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 24 }}>
        {phase === 'done' ? (
          <Link href={`/track-order?order=${encodeURIComponent(state.orderNumber)}`} className="btn btn-primary">
            <Icon name="Truck" size={16} /> Track your order
          </Link>
        ) : null}
        {phase === 'failed' ? <button type="button" className="btn btn-primary" onClick={openCart}>Open my cart</button> : null}
        <Link href={id ? `/account/orders/${id}` : '/account/orders'} className="btn btn-ghost">My orders</Link>
        <Link href="/products" className="btn btn-ghost">Continue shopping</Link>
      </div>
    </div>
  );
}
