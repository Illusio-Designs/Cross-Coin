import { useEffect, useLayoutEffect, useRef, useState } from 'react';

// Apply the theme before the browser paints on the client (so the night-time
// light→dark flip is never briefly visible), while falling back to useEffect
// during SSR to avoid React's layout-effect warning.
const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;
import { useRouter } from 'next/router';
import Link from 'next/link';
import localFont from 'next/font/local';
import { useCart, cartCount, cartSubtotal, changeQty, removeItem, removePack, clearCart, setLinePack, setPackTier, addItem, cartGroups, getCart, restoreCart } from './store';
import { readCartRecovery, clearCartRecoveryParams, fetchRecoveredCart } from '../../utils/cartRecovery';
import { I, Thumb, Sk, SkBusy, ProductPageSkeleton } from './ui';
import { inr } from './data';
import { R } from './routes';
import { validateCouponReal, fetchBundleTiers, fetchCoupons, fetchProducts, fetchShippingFees, fetchSearch, colorToCss, submitPhoneLead, captureCart } from './real';
import { placeCodGuest, placePrepaidGuest } from './realCheckout';
import { fbqTrack, trackCartPageView, trackShippingInfoFp } from '@/utils/fbqTrack';
import { gtagTrack } from '@/utils/gtagTrack';
import { useWishlist, wishCount } from './wishlist';
import { shiprocketEnabled, openShiprocketCheckout, preloadShiprocket } from '../../lib/shiprocketCheckout';
import { savePurchaseForThankYou } from '../../lib/thankYou';
import ShiprocketButton from '../checkout/ShiprocketButton';

// Mint fonts, self-hosted (served from our domain, preloaded, with
// size-matched fallbacks) instead of a render-blocking Google Fonts
// stylesheet. The Mint CSS reads them through --ff-display / --ff-body /
// --ff-mono, set on .cc-test-root below. Basic Latin characters only — the
// same files Google serves for 'latin' (src/fonts). Google's versions also
// define an "extended Latin" file each (Inter 85 KB, Fraunces 59 KB, Space
// Mono 2 × 10 KB) whose range covers the rupee sign, so every page with a
// price downloaded them on the first screen; here ₹ comes from the phone's
// own font instead.
const fraunces = localFont({
  src: '../../fonts/fraunces-latin-var.woff2',
  weight: '100 900',
  style: 'normal',
  display: 'swap',
  variable: '--ff-display',
  preload: false,
  adjustFontFallback: 'Times New Roman',
  declarations: [{ prop: 'unicode-range', value: 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD' }],
});
const inter = localFont({
  src: '../../fonts/inter-latin-var.woff2',
  weight: '100 900',
  style: 'normal',
  display: 'swap',
  variable: '--ff-body',
  declarations: [{ prop: 'unicode-range', value: 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD' }],
});
const spaceMono = localFont({
  src: [
    { path: '../../fonts/spacemono-latin-400.woff2', weight: '400', style: 'normal' },
    { path: '../../fonts/spacemono-latin-700.woff2', weight: '700', style: 'normal' },
  ],
  display: 'swap',
  variable: '--ff-mono',
  preload: false,
  declarations: [{ prop: 'unicode-range', value: 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD' }],
});
const FONT_VARS = `${fraunces.variable} ${inter.variable} ${spaceMono.variable}`;

// Fallbacks used only until the live /api/shipping-fees response arrives.
const FREE_SHIP = 799;
// Instant discount for paying online, matching the live storefront
// (NEXT_PUBLIC_PREPAID_INSTANT_DISCOUNT_INR, default ₹50). Does not stack with a coupon.
const PREPAID_DISC = Math.max(0, Number.parseFloat(process.env.NEXT_PUBLIC_PREPAID_INSTANT_DISCOUNT_INR || '50') || 0);

// Buy More, Save More pair stepper for the primary cart line (Morbix-style).
function CartPairStepper({ item, tiers, onSet }) {
  const base = item.base || item.unit;
  const ms = [{ pairs: 1, total: base }, ...tiers.map((t) => ({ pairs: t.pairs, total: t.price }))];
  const n = ms.length; const q = item.qty; const maxP = ms[n - 1].pairs;
  const savedFor = (pairs, total) => Math.max(0, Math.round(base * pairs - total));
  let reached = 0; for (let k = 0; k < n; k++) { if (q >= ms[k].pairs) reached = k; }
  let frac = reached;
  if (reached < n - 1) { const c = ms[reached].pairs, x = ms[reached + 1].pairs; if (x > c) frac += Math.min(1, (q - c) / (x - c)); }
  const fillPct = n > 1 ? (frac / (n - 1)) * 100 : 0;
  const next = tiers.find((t) => t.pairs > q) || null;
  return (
    <div className="ccps">
      <div className="ccps__msg"><span className="ccps__spark">✦</span>
        <span>{next
          ? <>Add <b>{next.pairs - q} pack{next.pairs - q > 1 ? 's' : ''}</b> → {next.pairs}-pack bundle{savedFor(next.pairs, next.price) > 0 ? <>, <span className="hi">save {inr(savedFor(next.pairs, next.price))}</span></> : ''}</>
          : <span className="hi">🎉 Best value — {maxP}-pack bundle applied!</span>}</span>
      </div>
      <div className="ccps__track">
        <div className="ccps__line"><span style={{ width: `${fillPct}%` }} /></div>
        <div className="ccps__dots">
          {ms.map((m, i) => {
            const on = q >= m.pairs; const sel = q === m.pairs; const sv = m.pairs > 1 ? savedFor(m.pairs, m.total) : 0;
            return (
              <button type="button" key={i} className={`ccps__dot${on ? ' on' : ''}${sel ? ' sel' : ''}`} onClick={() => onSet(m.pairs, m.total)}>
                <span className="d">{on ? I.check(11) : ''}</span>
                <span className="l">{m.pairs} Pack{m.pairs > 1 ? 's' : ''}</span>
                {sv > 0 ? <span className="sv">save {inr(sv)}</span> : null}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// Each ticker item pairs a small icon with its label so the strip reads as
// benefit chips rather than dot-separated text.
const TICKER = [
  [I.shield, 'CROSSCOIN ESSENTIALS'],
  [I.truck, 'FREE SHIP ₹799+'],
  [I.ret, 'RETURNS 7-DAY'],
  [I.card, 'COD AVAILABLE'],
  [I.lock, 'SECURE CHECKOUT'],
];
const LOGO = '/assets/crosscoin_logo.webp';

// Mobile polish, scoped like the rest of the preview.
export default function TestLayout({ children, productPage = false }) {
  const router = useRouter();
  useEffect(() => {
    preloadShiprocket();
    const prepareReturn = () => router.prefetch('/order-confirmation');
    window.addEventListener('pointerdown', prepareReturn, { once: true, passive: true });
    return () => window.removeEventListener('pointerdown', prepareReturn);
  }, [router]);
  const cart = useCart();
  const count = cartCount(cart);
  const wish = useWishlist();
  const wishN = wishCount(wish);
  const [drawer, setDrawer] = useState(false);
  const [drawerMounted, setDrawerMounted] = useState(false);
  useEffect(() => { if (drawer) setDrawerMounted(true); }, [drawer]);
  const [mnav, setMnav] = useState(false);
  const [toastMsg, setToastMsg] = useState('');
  const [productPending, setProductPending] = useState(false);
  // In-drawer checkout (Morbix-style): 'cart' → 'checkout' → 'done'.
  const [step, setStep] = useState('cart');
  const [coupon, setCoupon] = useState(null);
  const [pay, setPay] = useState('cod');
  const [orderNo, setOrderNo] = useState('');
  const [placing, setPlacing] = useState(false);
  const [orderErr, setOrderErr] = useState('');
  const [offers, setOffers] = useState([]);
  const [tiersMap, setTiersMap] = useState({});
  const [suggested, setSuggested] = useState([]);
  const [suggestedDone, setSuggestedDone] = useState(false);
  const [offersOpen, setOffersOpen] = useState(false);
  const [shipCfg, setShipCfg] = useState({ threshold: FREE_SHIP, codFee: 49, prepaidFee: 0 });
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQ, setSearchQ] = useState('');
  const [searchRes, setSearchRes] = useState([]);
  const [searching, setSearching] = useState(false);
  const [exitShow, setExitShow] = useState(false);
  const [lead, setLead] = useState({ open: false, phone: '', busy: false, done: false, msg: '' });
  const abCaptured = useRef(false);
  const tt = useRef();

  const rootRef = useRef(null);
  const formRef = useRef(null);
  const promoRef = useRef(null);

  const openDrawer = () => { setStep('cart'); setDrawer(true); };
  const viewCartSent = useRef(false);

  useEffect(() => {
    let timer;
    let pendingUrl;
    const onStart = (url, { shallow } = {}) => {
      clearTimeout(timer);
      setProductPending(false);
      pendingUrl = url;
      if (shallow || !/^\/products\/[^/?#]+\/?(?:[?#]|$)/.test(url)) return;
      timer = setTimeout(() => {
        window.scrollTo(0, 0);
        setProductPending(true);
      }, 150);
    };
    const onDone = (url) => {
      if (url !== pendingUrl) return;
      clearTimeout(timer);
      setProductPending(false);
    };
    const onError = (_error, url) => onDone(url);
    router.events.on('routeChangeStart', onStart);
    router.events.on('routeChangeComplete', onDone);
    router.events.on('routeChangeError', onError);
    return () => {
      clearTimeout(timer);
      router.events.off('routeChangeStart', onStart);
      router.events.off('routeChangeComplete', onDone);
      router.events.off('routeChangeError', onError);
    };
  }, [router.events]);

  useEffect(() => {
    const onToast = (e) => { setToastMsg(e.detail || ''); clearTimeout(tt.current); tt.current = setTimeout(() => setToastMsg(''), 1800); };
    const onOpen = () => { setStep('cart'); setDrawer(true); };
    window.addEventListener('cc-test-toast', onToast);
    window.addEventListener('cc-test-opencart', onOpen);
    return () => {
      window.removeEventListener('cc-test-toast', onToast);
      window.removeEventListener('cc-test-opencart', onOpen);
      clearTimeout(tt.current);
    };
  }, []);

  // Live coupons → tappable offers in the cart.
  useEffect(() => { let off = false; fetchCoupons().then((c) => { if (!off) setOffers(c); }).catch(() => {}); return () => { off = true; }; }, []);

  // Exit-intent coupon modal — desktop only, once per session, when the pointer
  // leaves the top of the viewport (same trigger as the live store).
  useEffect(() => {
    if (typeof window === 'undefined' || window.matchMedia('(pointer:coarse)').matches) return;
    try { if (sessionStorage.getItem('cc_test_exit') === '1') return; } catch (_) {}
    const onLeave = (e) => {
      if (e.clientY > 0 || drawer) return;
      try { sessionStorage.setItem('cc_test_exit', '1'); } catch (_) {}
      setExitShow(true);
      document.removeEventListener('mouseleave', onLeave);
    };
    document.addEventListener('mouseleave', onLeave);
    return () => document.removeEventListener('mouseleave', onLeave);
  }, [drawer]);

  // Start the lead offer after genuine interaction, not while the first screen
  // is still loading or when the customer is checking out.
  useEffect(() => {
    if (drawer || /\/(?:order-confirmation|thank-you)(?:\?|$)/.test(router.asPath)) return;
    try { if (localStorage.getItem('cc_test_lead') === '1') return; } catch (_) {}
    let timer;
    const events = ['pointerdown', 'keydown', 'wheel'];
    const arm = () => {
      events.forEach((event) => window.removeEventListener(event, arm));
      timer = setTimeout(() => {
        if (document.visibilityState === 'visible') setLead((s) => ({ ...s, open: true }));
      }, 18000);
    };
    events.forEach((event) => window.addEventListener(event, arm, { once: true, passive: true }));
    return () => { clearTimeout(timer); events.forEach((event) => window.removeEventListener(event, arm)); };
  }, [drawer, router.asPath]);

  const submitLead = async (e) => {
    e && e.preventDefault();
    if (lead.busy) return;
    setLead((s) => ({ ...s, busy: true, msg: '' }));
    const res = await submitPhoneLead(lead.phone);
    if (res.ok) {
      try { localStorage.setItem('cc_test_lead', '1'); } catch (_) {}
      setLead((s) => ({ ...s, busy: false, done: true, coupon: res.coupon }));
    } else setLead((s) => ({ ...s, busy: false, msg: res.message || 'Please try again.' }));
  };
  const closeLead = () => { try { localStorage.setItem('cc_test_lead', '1'); } catch (_) {} setLead((s) => ({ ...s, open: false })); };

  // Header typeahead — debounced live search against the real catalogue.
  useEffect(() => {
    if (!searchOpen) return;
    const q = searchQ.trim();
    if (q.length < 2) { setSearchRes([]); setSearching(false); return; }
    let off = false;
    setSearching(true);
    const t = setTimeout(() => { fetchSearch(q).then((r) => { if (!off) setSearchRes((r || []).slice(0, 6)); }).catch(() => {}).finally(() => { if (!off) setSearching(false); }); }, 250);
    return () => { off = true; clearTimeout(t); };
  }, [searchQ, searchOpen]);

  // Live shipping fees + free-shipping threshold (replaces the hard-coded values).
  useEffect(() => {
    let off = false;
    fetchShippingFees().then((s) => {
      if (off || !s) return;
      setShipCfg({
        threshold: s.threshold || FREE_SHIP,
        codFee: s.codFee != null ? s.codFee : 49,
        prepaidFee: s.prepaidFee != null ? s.prepaidFee : 0,
      });
    }).catch(() => {});
    return () => { off = true; };
  }, []);

  // Bundle tiers for EVERY distinct product in the cart → a Buy More, Save More
  // pair stepper on each line (Crosscoin moves every product in pairs).
  const cartIds = cart.map((i) => i.id).filter(Boolean).join(',');
  useEffect(() => {
    if (!drawer || !cartIds) return;
    let off = false;
    const ids = Array.from(new Set(cartIds.split(',')));
    Promise.all(ids.map((id) => fetchBundleTiers(id).then((t) => [id, t]).catch(() => [id, []])))
      .then((entries) => { if (!off) setTiersMap(Object.fromEntries(entries)); });
    return () => { off = true; };
  }, [drawer, cartIds]);

  // "Buy More, Save More" suggestions — products not already in the cart.
  useEffect(() => {
    if (!drawer || suggested.length) return;
    let off = false;
    fetchProducts({ limit: 10 }).then((list) => { if (!off) setSuggested(list); }).catch(() => {}).finally(() => { if (!off) setSuggestedDone(true); });
    return () => { off = true; };
  }, [drawer, suggested.length]);

  // CrossCoin is light-only. (The theme used to flip to dark between 19:00 and
  // 07:00; dark mode has been removed per request.) Pin the wrapper to the
  // light palette so the dark CSS (.cc-test-root[data-theme="dark"]) never
  // applies, regardless of time of day or OS preference.
  useIsoLayoutEffect(() => {
    const el = rootRef.current;
    if (el) el.setAttribute('data-theme', 'light');
  }, []);

  const go = (href) => { setMnav(false); setDrawer(false); router.push(href); };


  const showToast = (m) => { setToastMsg(m); clearTimeout(tt.current); tt.current = setTimeout(() => setToastMsg(''), 1800); };

  // Match Morbix/Soxbae: Shiprocket handles packs too. Matching discounts
  // are configured in Shiprocket rather than passed as client prices.
  const [srBusy, setSrBusy] = useState(false);
  const useShiprocket = cart.length > 0;
  useEffect(() => { if (useShiprocket && coupon) setCoupon(null); }, [useShiprocket, coupon]);

  // Order math (same rules as the live cart): free-shipping threshold + fees come
  // from /api/shipping-fees; coupon discount from live validation; paying online
  // gives the ₹50 instant discount (doesn't stack with a coupon) and ships free.
  const sub = cartSubtotal(cart);
  const disc = coupon ? Math.min(coupon.amount, sub) : 0;
  const prepaidDisc = (pay === 'prepaid' && !coupon) ? Math.min(PREPAID_DISC, sub) : 0;
  const afterDisc = Math.max(0, sub - disc - prepaidDisc);
  const freeShipQualifies = shipCfg.threshold > 0 && afterDisc >= shipCfg.threshold;
  const ship = sub === 0 ? 0 : (pay === 'prepaid' ? shipCfg.prepaidFee : (freeShipQualifies ? 0 : shipCfg.codFee));
  const cod = 0; // COD handling is folded into the shipping fee from the live config
  const total = afterDisc + ship + cod;
  const need = Math.max(0, shipCfg.threshold - afterDisc);
  // Total savings = MRP − price + coupon + prepaid discount.
  const mrp = cart.reduce((s, i) => s + (i.was > i.unit ? i.was : i.unit) * i.qty, 0);
  const youSave = Math.max(0, mrp - sub) + disc + prepaidDisc;

  // ── Funnel analytics (parity with Shopify's Meta & Google apps) ──────────
  // Every call is wrapped: analytics must never throw into the shopping flow.
  const metaCheckoutParams = () => ({
    content_ids: cart.map((i) => String(i.id)), content_type: 'product',
    contents: cart.map((i) => ({ id: String(i.id), quantity: i.qty })),
    num_items: count, value: total, currency: 'INR',
  });
  const ga4CartItems = () => cart.map((i) => ({
    item_id: String(i.id), ...(i.name ? { item_name: String(i.name) } : {}),
    ...(i.color ? { item_variant: String(i.color) } : {}),
    price: Number(i.unit) || 0, quantity: i.qty,
  }));
  const trackInitiateCheckout = () => {
    try { fbqTrack('InitiateCheckout', metaCheckoutParams()); } catch (_) { /* never blocks */ }
  };
  // The cart drawer counts as a page: one page view per open, at a virtual
  // /cart address (GA4 page_view; Meta PageView + CAPI copy with marketing
  // consent; view_cart in our own funnel events).
  useEffect(() => {
    if (!drawer) return;
    try { gtagTrack('page_view', { page_location: window.location.origin + '/cart', page_path: '/cart', page_title: 'Cart' }); } catch (_) { /* never throw */ }
    trackCartPageView();
  }, [drawer]);
  // GA4 view_cart — once per drawer open, when it shows the cart with items.
  useEffect(() => {
    if (!drawer) { viewCartSent.current = false; return; }
    if (viewCartSent.current || step !== 'cart' || !cart.length) return;
    viewCartSent.current = true;
    try { gtagTrack('view_cart', { currency: 'INR', value: Math.max(0, sub - disc), items: ga4CartItems() }); } catch (_) { /* never throw */ }
  }, [drawer, step, cart.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const checkoutShiprocket = async (e) => {
    if (srBusy || !cart.length) return;
    if (cart.some((item) => !item.vid)) {
      showToast('Remove unavailable options from your cart and add them again.');
      return;
    }
    trackInitiateCheckout();
    setSrBusy(true);
    try {
      if ((await shiprocketEnabled()) === false) { showToast('Shiprocket Checkout is not enabled or configured for Cross Coin yet. Please contact support.'); return; }
      await openShiprocketCheckout(e, cart.map((i) => ({
        variationId: i.vid, quantity: i.qty, packId: i.packId,
        packPrice: tiersMap[i.id]?.some((tier) => Number(tier.pairs) === i.qty) || (i.packq > 1 && i.qty === i.packq && i.unit < i.base),
      })), 'cart');
    } catch (_) {
      showToast('Checkout couldn’t open. Please check your connection and try again.');
    } finally {
      setSrBusy(false);
    }
  };

  // Set a line to a pair tier (Buy More, Save More) — qty becomes the pair count.
  const setLinePairs = (key, pairs, total0) => {
    setLinePack(key, { qty: pairs, unit: total0 / pairs, packq: pairs, pack: pairs === 1 ? 'Single' : `${pairs} Packs` });
  };

  const applyPromo = async (codeArg) => {
    const v = (typeof codeArg === 'string' ? codeArg : (promoRef.current?.value || '')).trim().toUpperCase();
    if (!v) return;
    const res = await validateCouponReal(v, sub, pay);
    if (res.ok) { setCoupon({ id: res.id, code: res.code, amount: res.amount }); showToast(`${res.code} applied — ${inr(res.amount)} off`); }
    else { setCoupon(null); showToast(res.message || 'Invalid code'); }
  };

  // ── WhatsApp "Complete Order" cart-recovery link ──────────────────────────
  // The abandoned-cart message's button goes (via the backend /api/cart-recover
  // redirect) to /?recover=1&coupon=CART10&cart=<token>. The link usually opens
  // in WhatsApp's in-app browser, which has no localStorage cart, so an empty
  // cart is rebuilt from the server copy behind the token; then we open the
  // drawer and auto-apply the coupon. A cart still on this device is kept.
  const [recoverCode, setRecoverCode] = useState(null);
  useEffect(() => {
    const rec = readCartRecovery();
    if (!rec) return;
    setStep('cart'); setDrawer(true);
    if (rec.coupon) setRecoverCode(rec.coupon);
    // Clean the URL so a refresh doesn't re-trigger the recovery.
    clearCartRecoveryParams();
    if (rec.cartToken && getCart().length === 0) {
      fetchRecoveredCart(rec.cartToken).then((lines) => { if (lines.length) restoreCart(lines); }).catch(() => {});
    }
  }, []);
  useEffect(() => {
    // Apply once the cart total is known so min-cart coupon rules pass.
    if (recoverCode && !coupon && sub > 0) { applyPromo(recoverCode); setRecoverCode(null); }
  }, [recoverCode, coupon, sub]);
  // Real order placement (guest). COD creates the order directly; prepaid opens
  // real Razorpay and the order is created server-side on successful verify.
  const placeOrder = async () => {
    if (placing) return;
    if (!formRef.current || !formRef.current.reportValidity()) return;
    const fd = new FormData(formRef.current);
    const form = {
      name: (fd.get('name') || '').toString().trim(),
      email: (fd.get('email') || '').toString().trim(),
      phone: (fd.get('phone') || '').toString().trim(),
      addr: (fd.get('addr') || '').toString().trim(),
      city: (fd.get('city') || '').toString().trim(),
      state: (fd.get('state') || '').toString().trim(),
      pin: (fd.get('pin') || '').toString().trim(),
    };
    // Shipping + payment step completed → GA4 add_shipping_info /
    // add_payment_info, Meta AddPaymentInfo (pixel + CAPI relay) and both steps
    // in our own funnel events.
    try {
      const payType = pay === 'prepaid' ? 'prepaid' : 'cod';
      const items = ga4CartItems();
      const base = { currency: 'INR', value: total, items, ...(coupon?.code ? { coupon: coupon.code } : {}) };
      gtagTrack('add_shipping_info', { ...base, shipping_tier: payType === 'prepaid' ? 'Prepaid' : 'COD' });
      trackShippingInfoFp(total);
      gtagTrack('add_payment_info', { ...base, payment_type: payType });
      fbqTrack('AddPaymentInfo', metaCheckoutParams());
    } catch (_) { /* analytics never blocks the order */ }
    setOrderErr(''); setPlacing(true);
    const done = (no) => {
      if (!no || no === '—') { setOrderErr('Order confirmation is pending. Please contact support before paying again.'); setPlacing(false); return; }
      // The thank-you page fires the Meta Pixel + CAPI Purchase (deduped by
      // Purchase_<order>), once. Hand it the cart contents BEFORE clearCart.
      const purchase = {
        content_ids: cart.map((i) => String(i.id)), content_type: 'product',
        contents: cart.map((i) => ({ id: String(i.id), quantity: i.qty })),
        num_items: count, value: total, currency: 'INR',
      };
      clearCart(); setCoupon(null); setPlacing(false);
      if (no) {
        savePurchaseForThankYou(no, purchase);
        setDrawer(false); setStep('cart');
        router.push(`/order-confirmation?order=${encodeURIComponent(no)}`);
        return;
      }
      setOrderNo(no); setStep('done');
    };
    const fail = (msg) => { setOrderErr(msg || 'Something went wrong. Please try again.'); setPlacing(false); };
    try {
      if (pay === 'prepaid') {
        await placePrepaidGuest({
          cart, form, couponId: coupon?.id || null, discount: disc + prepaidDisc,
          onSuccess: (no) => done(no),
          onFail: (msg) => fail(msg),
          onDismiss: () => setPlacing(false),
        });
      } else {
        const r = await placeCodGuest({ cart, form, couponId: coupon?.id || null, discount: disc + prepaidDisc });
        if (r.ok) done(r.orderNo); else fail(r.raw?.message || 'Order could not be placed.');
      }
    } catch (e) {
      fail(e?.message || e?.toString?.() || 'Order could not be placed.');
    }
  };

  const navLinks = (
    <>
      <Link href={R.shop} onClick={() => setMnav(false)}>Shop</Link>
      <Link href={R.collections} onClick={() => setMnav(false)}>Collections</Link>
      <Link href={R.journal} onClick={() => setMnav(false)}>Journal</Link>
      <Link href={R.about} onClick={() => setMnav(false)}>About</Link>
      <Link href={R.contact} onClick={() => setMnav(false)}>Contact</Link>
      <Link href={`${R.home}#faq`} onClick={() => setMnav(false)}>Help</Link>
    </>
  );

  // Floating "back to top" — appears once the viewer scrolls down.
  const [showTop, setShowTop] = useState(false);
  useEffect(() => {
    const onScroll = () => setShowTop(window.scrollY > 500);
    // Skip a synchronous layout read during hydration. A browser that
    // restores a scroll position later will dispatch a scroll event.
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  return (
    <div className={`cc-test-root ${FONT_VARS}${productPage ? " cc-product-layout" : ""}`} ref={rootRef}>
      <div className="ticker">
        <div className="ticker__track">
          {[0, 1].map((copy) => (
            <div key={copy} className="ticker__group" aria-hidden={copy === 1 ? true : undefined}>
              {TICKER.map(([ico, label]) => (
                <span key={label} className="ticker__item"><span className="ticker__ic" aria-hidden="true">{ico(13)}</span>{label}</span>
              ))}
            </div>
          ))}
        </div>
      </div>

      <header className="site">
        <div className="wrap nav">
          <Link href={R.home} className="brand" aria-label="CrossCoin home"><img className="cc-logo" src={LOGO} alt="CrossCoin" /></Link>
          <nav className="nav__links">{navLinks}</nav>
          <div className="nav__act">
            <span className="nav__extra">
              <button className="ibtn" aria-label="Search" onClick={() => setSearchOpen((v) => !v)}>{I.search()}</button>
              <button className="ibtn" aria-label="Wishlist" onClick={() => go(R.wishlist)}>{I.heart(20)}{wishN > 0 && <span className="badge-dot">{wishN}</span>}</button>
              <button className="ibtn" aria-label="Account" onClick={() => go(R.account)}>{I.user()}</button>
            </span>
            <button className="ibtn" aria-label="Cart" onClick={openDrawer}>{I.cart()}{count > 0 && <span className="badge-dot">{count > 99 ? '99+' : count}</span>}</button>
            <button className="ibtn burger" aria-label="Menu" onClick={() => setMnav(true)}>{I.menu()}</button>
          </div>
        </div>
        {/* Header typeahead — live results from the real catalogue */}
        {searchOpen && (
          <div className="hsearch">
            <div className="wrap hsearch__in">
              <form className="hsearch__bar" onSubmit={(e) => { e.preventDefault(); const q = searchQ.trim(); if (q) { setSearchOpen(false); go(`${R.search}?q=${encodeURIComponent(q)}`); } }}>
                {I.search(18)}
                <input autoFocus value={searchQ} onChange={(e) => setSearchQ(e.target.value)} placeholder="Search socks, packs, colours…" aria-label="Search products" />
                <button type="button" className="hsearch__x" aria-label="Close search" onClick={() => { setSearchOpen(false); setSearchQ(''); }}>{I.close(18)}</button>
              </form>
              {searchQ.trim().length >= 2 && (
                <div className={`hsearch__res${searching && searchRes.length > 0 ? ' sk-dim' : ''}`}>
                  {searching && searchRes.length === 0
                    ? (
                      <SkBusy label="Searching…">
                        {[0, 1, 2].map((i) => (
                          <div className="hsearch__row" key={i} aria-hidden="true">
                            <Sk w={44} h={44} />
                            <span className="hsearch__meta sk-stack" style={{ gap: 7, flex: 1 }}><Sk w={['70%', '55%', '62%'][i]} h={13} /><Sk w={60} h={12} /></span>
                          </div>
                        ))}
                      </SkBusy>
                    )
                    : searchRes.length === 0
                    ? <div className="hsearch__empty mono">No matches for “{searchQ.trim()}”.</div>
                    : <>
                        {searchRes.map((r) => (
                          <button key={r.id} className="hsearch__row" onClick={() => { setSearchOpen(false); go(R.product(r.slug || '')); }}>
                            <span className="hsearch__thumb"><Thumb src={r.img} w={200} /></span>
                            <span className="hsearch__meta"><b>{r.name}</b><span>{inr(r.now)}</span></span>
                          </button>
                        ))}
                        <button className="hsearch__all" onClick={() => { setSearchOpen(false); go(`${R.search}?q=${encodeURIComponent(searchQ.trim())}`); }}>View all results →</button>
                      </>}
                </div>
              )}
            </div>
          </div>
        )}
      </header>

      <div className={`mnav${mnav ? ' on' : ''}`}>
        <div className="nav" style={{ height: 'auto', justifyContent: 'space-between' }}>
          <span className="brand"><img className="cc-logo" src={LOGO} alt="CrossCoin" /></span>
          <button className="ibtn" onClick={() => setMnav(false)} aria-label="Close">{I.close()}</button>
        </div>
        {navLinks}
        <div className="mnav__util">
          <button onClick={() => go(R.search)}>{I.search(18)} Search</button>
          <button onClick={() => go(R.wishlist)}>{I.heart(18)} Wishlist{wishN > 0 ? ` (${wishN})` : ''}</button>
          <button onClick={() => go(R.account)}>{I.user(18)} Account</button>
        </div>
      </div>

      {productPending && <ProductPageSkeleton />}
      <div style={{ display: productPending ? 'none' : 'contents' }}>{children}</div>

      <footer className="site">
        <div className="wrap foot">
          <div className="ab">
            <span className="brand"><img className="cc-logo" src={LOGO} alt="CrossCoin" /></span>
            <p style={{ marginTop: 13 }}>Premium quality socks designed for comfort and style. Join our community for exclusive deals.</p>
            <div className="soc">
              <a href="https://www.facebook.com/people/Cross-Coin/61577195743730/" target="_blank" rel="noopener noreferrer" aria-label="Facebook"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M14 9h3V6h-3c-2 0-3 1.3-3 3v2H8v3h3v7h3v-7h3l1-3h-4V9c0-.6.4-1 1-1z"/></svg></a>
              <a href="https://www.instagram.com/crosscoin99/" target="_blank" rel="noopener noreferrer" aria-label="Instagram"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none"/></svg></a>
              <a href="https://wa.me/917434834000" target="_blank" rel="noopener noreferrer" aria-label="WhatsApp"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2a10 10 0 0 0-8.5 15.2L2 22l4.9-1.3A10 10 0 1 0 12 2zm0 18a8 8 0 0 1-4.1-1.1l-.3-.2-2.9.8.8-2.8-.2-.3A8 8 0 1 1 12 20zm4.4-6c-.2-.1-1.4-.7-1.6-.8-.2-.1-.4-.1-.5.1l-.7.9c-.1.2-.3.2-.5.1a6.5 6.5 0 0 1-3.2-2.8c-.2-.4.2-.4.6-1.2.1-.2 0-.3 0-.5l-.8-1.8c-.2-.5-.4-.4-.5-.4h-.5a1 1 0 0 0-.7.3c-.3.3-.9.9-.9 2.1s.9 2.4 1 2.6c.1.2 1.8 2.8 4.4 3.9 1.6.7 2.2.7 3 .6.5-.1 1.4-.6 1.6-1.1.2-.6.2-1 .1-1.1 0-.1-.2-.2-.4-.3z"/></svg></a>
            </div>
          </div>
          <div><h4>Quick Links</h4><a onClick={() => go(R.shop)}>All Products</a><a onClick={() => go(R.collections)}>Collections</a><a onClick={() => go(R.journal)}>Journal</a><a onClick={() => go(R.about)}>About Us</a><a onClick={() => go(R.contact)}>Contact</a></div>
          <div><h4>Account</h4><a onClick={() => go(R.account)}>My Account</a><a onClick={() => go(R.track)}>Track Order</a><a onClick={() => go(R.returns)}>Returns</a><a onClick={() => go(R.wishlist)}>Wishlist</a></div>
          <div><h4>Policies</h4><a onClick={() => go(R.policy('privacy-policy'))}>Privacy Policy</a><a onClick={() => go(R.contact)}>Grievance</a><a onClick={() => go(R.policy('terms-and-conditions'))}>Terms &amp; Conditions</a><a onClick={() => go(R.policy('shipping-policy'))}>Shipping Policy</a><a onClick={() => go(R.policy('cancellation-and-refund'))}>Cancellation &amp; Refund</a></div>
        </div>
        <div className="wrap" style={{ paddingBottom: 18 }}>
          <div style={{ fontFamily: 'var(--ff-mono, "Space Mono"), monospace', fontSize: 12, color: 'var(--ink-soft)' }}>
            Contact: <a href="tel:+919712891700" style={{ color: 'var(--crimson-text)' }}>+91 97128 91700</a> · <a href="mailto:obzusindia@gmail.com" style={{ color: 'var(--crimson-text)' }}>obzusindia@gmail.com</a>
          </div>
        </div>
        <div className="wrap footend">
          <span>© {new Date().getFullYear()} CROSSCOIN. All rights reserved. · MADE IN INDIA 🇮🇳</span>
          <span>Made with ❤ by <a href="https://finvera.solutions" target="_blank" rel="noopener noreferrer" style={{ color: 'var(--crimson-text)' }}>Finvera.solutions</a></span>
        </div>
      </footer>

      {/* cart drawer — full cart + 2-step checkout, Morbix-style */}
      <div className={`scrim${drawer ? ' on' : ''}`} onClick={() => setDrawer(false)} />
      {(drawer || drawerMounted) && <aside className={`drawer${drawer ? ' on' : ''}`} aria-label="Cart">
        <div className="drawer__h">
          <b>{step === 'done' ? 'Order confirmed' : step === 'checkout' ? 'Checkout · delivery & payment' : `Your cart (${count})`}</b>
          <button className="ibtn" onClick={() => setDrawer(false)} aria-label="Close">{I.close()}</button>
        </div>

        {step === 'cart' && (<>
          <div className="drawer__body">
            {cart.length === 0 ? (
              <p className="mono" style={{ color: 'var(--ink-faint)', fontSize: 12.5, padding: '30px 0', textAlign: 'center' }}>Your cart is empty.</p>
            ) : (<>

              {/* ONE pair stepper at the top (group-level), like Morbix */}
              {(() => {
                const topLine = cart.find((i) => tiersMap[i.id] && tiersMap[i.id].length > 0);
                return topLine ? <CartPairStepper item={topLine} tiers={tiersMap[topLine.id]} onSet={(p, t) => setLinePairs(topLine.key, p, t)} /> : null;
              })()}

              <div className="citem-sec-title mono">Items</div>
              {cartGroups(cart).map((g) => {
                // Bundle pack group — several colour lines priced as one pack.
                if (g.type === 'pack') {
                  return (
                    <div className="citem citem--pack" key={g.packId}>
                      <div className="citem__th"><Thumb src={g.img} color={g.lines[0]?.color} w={200} /></div>
                      <div className="citem__main">
                        <div className="citem__top">
                          <span className="citem__nm">{g.name}</span>
                          <button className="citem__rm" onClick={() => { removePack(g.packId); showToast('Pack removed'); }} aria-label="Remove pack">{I.trash(16)}</button>
                        </div>
                        <div className="citem__var"><span className="packchip">{g.packSize}-pack bundle</span>{g.size ? ` · ${g.size}` : ''}</div>
                        <div className="packcolors">{g.lines.map((l) => <span className="packcolors__c" key={l.key}><i style={{ background: colorToCss(l.color) }} />{l.qty}× {l.color || '—'}</span>)}</div>
                        {tiersMap[g.lines[0].id] && tiersMap[g.lines[0].id].length > 0 && (
                          <div className="packstep"><CartPairStepper item={{ base: g.lines[0].base, unit: g.perPair, qty: g.pairs }} tiers={tiersMap[g.lines[0].id]} onSet={(p, t) => setPackTier(g.packId, p, t)} /></div>
                        )}
                        <div className="citem__bot">
                          <div className="citem__pr"><b>{inr(g.total)}</b><span className="citem__per"> · {inr(g.perPair)}/pack</span></div>
                        </div>
                      </div>
                    </div>
                  );
                }
                const i = g.item;
                const hasTiers = !!(tiersMap[i.id] && tiersMap[i.id].length > 0);
                const off = i.was > i.unit ? Math.round((1 - i.unit / i.was) * 100) : 0;
                return (
                  <div className="citem" key={i.key}>
                    <div className="citem__th"><Thumb src={i.img} color={i.color} w={200} /></div>
                    <div className="citem__main">
                      <div className="citem__top">
                        <span className="citem__nm">{i.name}</span>
                        <button className="citem__rm" onClick={() => { removeItem(i.key); showToast('Removed'); }} aria-label="Remove">{I.trash(16)}</button>
                      </div>
                      <div className="citem__var">{i.color || i.brand}{((hasTiers && i.qty > 1) || i.packq > 1) ? <span className="packchip">{(hasTiers ? i.qty : i.packq)}-pack bundle</span> : (i.size ? ` · ${i.size}` : '')}</div>
                      <div className="citem__bot">
                        <div className="citem__pr"><b>{inr(i.unit)}{hasTiers ? <span className="citem__per"> / pack</span> : null}</b>{i.was > i.unit && <s>{inr(i.was)}</s>}{off > 0 && <em>{off}% off</em>}</div>
                        <div className="qty citem__qty">
                          <button onClick={() => changeQty(i.key, -1)} aria-label={hasTiers ? 'One pack fewer' : 'One fewer'}>−</button>
                          <span>{hasTiers ? `${i.qty} pack${i.qty > 1 ? 's' : ''}` : i.qty}</span>
                          <button onClick={() => changeQty(i.key, 1)} aria-label={hasTiers ? 'One more pack' : 'One more'}>+</button>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}

              {/* Buy More, Save More — add another product to build toward a pack */}
              {(() => {
                const inCart = new Set(cart.map((i) => String(i.id)));
                const rows = suggested.filter((p) => !inCart.has(String(p.id))).slice(0, 8);
                if (rows.length === 0 && !suggestedDone) return (
                  <SkBusy className="bms" label="Loading suggestions…">
                    <div className="bms__h mono" aria-hidden="true">✦ Buy more, save more — add one &amp; unlock bundle prices</div>
                    <div className="bms__scroll" aria-hidden="true">
                      {[0, 1].map((i) => (
                        <div className="bms__card" key={i}>
                          <div className="bms__top"><Sk w={52} h={52} /><div className="bms__info sk-stack" style={{ gap: 6 }}><Sk w="85%" h={12} /><Sk w="50%" h={12} /></div></div>
                          <Sk h={37} />
                        </div>
                      ))}
                    </div>
                  </SkBusy>
                );
                if (rows.length === 0) return null;
                return (
                  <div className="bms">
                    <div className="bms__h mono">✦ Buy more, save more — add one &amp; unlock bundle prices</div>
                    <div className="bms__scroll">
                      {rows.map((p) => {
                        const v = (p.variants || []).find((x) => x.pairs === 1) || (p.variants || [])[0] || null;
                        const save = p.was > p.now ? Math.round(p.was - p.now) : 0;
                        return (
                          <div className="bms__card" key={p.id}>
                            <div className="bms__top">
                              <div className="bms__img"><Thumb src={p.img} color={p.colors?.[0]?.name} w={200} /></div>
                              <div className="bms__info">
                                <div className="bms__nm">{p.name}</div>
                                <div className="bms__pr"><b>{inr(p.now)}</b>{p.was > p.now && <s>{inr(p.was)}</s>}</div>
                                {save > 0 && <span className="bms__save">Save {inr(save)}</span>}
                              </div>
                            </div>
                            <button className="bms__add" aria-label={`Add ${p.name}`} onClick={() => { addItem({ sitePriced: !!p.raw?.brandPriceOverride, id: p.id, vid: v?.id || null, name: p.name, brand: p.brand, color: p.colors?.[0]?.name || '', size: v?.size || p.sizes?.[0] || '', pack: v?.label || 'Single', packq: v?.pairs || 1, unit: v?.price || p.now, was: v?.comparePrice || p.was, base: v?.price || p.now, img: p.img }, 1); showToast('Added ✓'); }}>+ Add to cart</button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}

              {useShiprocket ? null : coupon ? (
                <div className="coupon-applied" style={{ marginTop: 14 }}><span>✓ {coupon.code} · −{inr(disc)}</span><button className="x" style={{ background: 'none', border: 'none', color: 'var(--ink-faint)', cursor: 'pointer' }} onClick={() => setCoupon(null)}>✕</button></div>
              ) : (<>
                <div className="couponrow"><input ref={promoRef} placeholder="Coupon code" aria-label="Coupon code" /><button className="couponrow__btn" onClick={() => applyPromo()}>Apply</button></div>
                {offers.length > 0 && (
                  <div className="bestoffer">
                    <span className="bestoffer__ic">✦</span>
                    <div className="bestoffer__t"><b>Apply {offers[0].code} — {offers[0].label}</b><span>Best offer for your cart</span></div>
                    <button className="bestoffer__btn" onClick={() => applyPromo(offers[0].code)}>APPLY</button>
                  </div>
                )}
                {offers.length > 1 && (<>
                  <button className="seeoffers" onClick={() => setOffersOpen((o) => !o)}>See all {offers.length} offers <span>{offersOpen ? '▲' : '▾'}</span></button>
                  {offersOpen && (
                    <div className="offerlist">
                      {offers.slice(1).map((o) => (
                        <div className="offerlist__row" key={o.code}><div><b>{o.code}</b> · {o.label}{o.min ? ` · min ${inr(o.min)}` : ''}</div><button onClick={() => applyPromo(o.code)}>Apply</button></div>
                      ))}
                    </div>
                  )}
                </>)}
              </>)}
            </>)}
          </div>
          <div className="drawer__foot">
            <div className="srow" style={{ padding: '4px 0' }}><span>Subtotal</span><span>{inr(sub)}</span></div>
            {coupon && disc > 0 && <div className="srow" style={{ padding: '4px 0' }}><span>Discount ({coupon.code})</span><span style={{ color: 'var(--crimson-text)' }}>−{inr(disc)}</span></div>}
            {youSave > 0 && <div className="srow" style={{ padding: '4px 0', color: 'var(--crimson-text)', fontWeight: 700 }}><span>You save</span><span>{inr(youSave)}</span></div>}
            <div className="srow total" style={{ marginTop: 4, marginBottom: 12 }}><span>Total</span><span>{inr(total)}</span></div>
            <ShiprocketButton label="BUY NOW" busy={srBusy} disabled={!cart.length} poweredBy={useShiprocket}
              onClick={checkoutShiprocket} />
            <div className="cotrust"><span>{I.shield(14)} Secure</span><span>{I.ret(14)} Easy returns</span><span>{I.cart(14)} Razorpay</span></div>
          </div>
        </>)}

        {step === 'checkout' && (<>
          <div className="drawer__body">
            <button type="button" className="coback" onClick={() => setStep('cart')} style={{ background: 'none', border: 'none', color: 'var(--ink-soft)', fontFamily: 'var(--ff-mono, "Space Mono"),monospace', fontSize: 12, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6, marginBottom: 12 }}>{I.arrow(14)} Back to cart</button>
            <form ref={formRef}>
              <div className="optlabel">Delivery details</div>
              <div className="ffield"><label>Full name</label><input name="name" required placeholder="Aarav Sharma" /></div>
              <div className="frow"><div className="ffield"><label>Email</label><input name="email" required type="email" inputMode="email" placeholder="you@email.com" /></div><div className="ffield"><label>Phone</label><input name="phone" required inputMode="tel" placeholder="9876543210" onBlur={(e) => { const ph = e.target.value.replace(/\D/g, ''); if (ph.length === 10 && !abCaptured.current) { abCaptured.current = true; const nm = formRef.current?.elements?.name?.value || ''; captureCart({ phone: ph, name: nm, cart, total }); } }} /></div></div>
              <div className="ffield"><label>Address</label><input name="addr" required placeholder="Flat, street, area" /></div>
              <div className="frow"><div className="ffield"><label>City</label><input name="city" required placeholder="Mumbai" /></div><div className="ffield"><label>State</label><input name="state" required placeholder="Maharashtra" /></div></div>
              <div className="ffield"><label>Pincode</label><input name="pin" required inputMode="numeric" placeholder="400001" /></div>
              <div className="optlabel">Payment</div>
              <div className="pay">
                <label className={`payopt${pay === 'cod' ? ' on' : ''}`} onClick={() => setPay('cod')}>
                  <span className="radio" /><span className="pi">{I.card(20)}</span>
                  <span><b>Cash on Delivery</b><span className="d">Pay in cash when it arrives</span></span><span className="tag">POPULAR</span>
                </label>
                <label className={`payopt${pay === 'prepaid' ? ' on' : ''}`} onClick={() => setPay('prepaid')}>
                  <span className="radio" /><span className="pi">{I.shield(20)}</span>
                  <span><b>Pay online (UPI / Card)</b><span className="d">GPay, PhonePe, cards &amp; net-banking</span></span>
                  {PREPAID_DISC > 0 && !coupon && <span className="tag" style={{ background: 'var(--teal)', color: '#fff' }}>₹{Math.round(PREPAID_DISC)} OFF</span>}
                </label>
              </div>
            </form>
          </div>
          <div className="drawer__foot">
            <div className="srow" style={{ padding: '3px 0' }}><span>Subtotal</span><span>{inr(sub)}</span></div>
            {coupon && disc > 0 && <div className="srow" style={{ padding: '3px 0' }}><span>Discount ({coupon.code})</span><span style={{ color: 'var(--crimson-text)' }}>−{inr(disc)}</span></div>}
            {prepaidDisc > 0 && <div className="srow" style={{ padding: '3px 0' }}><span>Prepaid discount</span><span style={{ color: 'var(--crimson-text)' }}>−{inr(prepaidDisc)}</span></div>}
            <div className="srow" style={{ padding: '3px 0' }}><span>Shipping</span><span>{ship === 0 ? 'FREE' : inr(ship)}</span></div>
            <div className="srow total" style={{ marginTop: 4, marginBottom: 12 }}><span>Total</span><span>{inr(total)}</span></div>
            {orderErr && <div className="mono" style={{ color: 'var(--crimson-text)', fontSize: 12, marginBottom: 10 }}>{orderErr}</div>}
            <button className="btn btn--crimson btn--block btn--lg" onClick={placeOrder} disabled={placing || !cart.length}>
              {placing ? 'Placing…' : (pay === 'prepaid' ? `Pay ${inr(total)}` : `Place order · ${inr(total)}`)}
            </button>
            <p className="mono" style={{ fontSize: 10.5, color: 'var(--ink-faint)', textAlign: 'center', margin: '9px 0 0' }}>Preview checkout — places a real order (tagged TEST PREVIEW).</p>
          </div>
        </>)}

        {step === 'done' && (
          <div className="drawer__body" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
            <div className="cosuccess">
              <div className="seal">{I.check(40)}</div>
              <h3 style={{ fontSize: 22 }}>Order placed!</h3>
              <p className="muted" style={{ margin: '8px 0 2px' }}>Order <b className="mono">{orderNo}</b> is confirmed.</p>
              <p className="muted mono" style={{ fontSize: 12 }}>{pay === 'cod' ? 'Cash on Delivery · pay when it arrives' : 'Paid online · prepaid'}</p>
              <button className="btn btn--crimson btn--lg" style={{ marginTop: 18 }} onClick={() => setDrawer(false)}>Continue shopping</button>
            </div>
          </div>
        )}
      </aside>}

      <div id="toast" className={toastMsg ? 'on' : ''}>{toastMsg}</div>

      {/* Floating actions — WhatsApp chat + back-to-top. On the product page
          they lift above the sticky buy bar so they never overlap it. */}
      {(() => {
      // The cart is a slide-in drawer with its own sticky checkout bar; the
      // floating buttons overlap it, so hide both while the drawer is open.
      if (drawer) return null;
      const pdp = router.pathname === '/products/[slug]' || router.pathname === '/test/product'; return (<>
      <a className={`ccfab ccfab--wa${pdp ? ' ccfab--pdp' : ''}`} href="https://wa.me/917434834000" target="_blank" rel="noopener noreferrer" aria-label="Chat on WhatsApp">
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2a10 10 0 0 0-8.5 15.2L2 22l4.9-1.3A10 10 0 1 0 12 2zm0 18a8 8 0 0 1-4.1-1.1l-.3-.2-2.9.8.8-2.8-.2-.3A8 8 0 1 1 12 20zm4.4-6c-.2-.1-1.4-.7-1.6-.8-.2-.1-.4-.1-.5.1l-.7.9c-.1.2-.3.2-.5.1a6.5 6.5 0 0 1-3.2-2.8c-.2-.4.2-.4.6-1.2.1-.2 0-.3 0-.5l-.8-1.8c-.2-.5-.4-.4-.5-.4h-.5a1 1 0 0 0-.7.3c-.3.3-.9.9-.9 2.1s.9 2.4 1 2.6c.1.2 1.8 2.8 4.4 3.9 1.6.7 2.2.7 3 .6.5-.1 1.4-.6 1.6-1.1.2-.6.2-1 .1-1.1 0-.1-.2-.2-.4-.3z"/></svg>
      </a>
      <button className={`ccfab ccfab--top${pdp ? ' ccfab--pdp' : ''}${showTop ? ' on' : ''}`} aria-label="Back to top" onClick={() => { try { window.scrollTo({ top: 0, behavior: 'smooth' }); } catch (_) { window.scrollTo(0, 0); } }}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg>
      </button>
      </>); })()}

      {/* Exit-intent coupon modal (desktop, once per session) */}
      {exitShow && (
        <div className="mkmodal" onClick={() => setExitShow(false)}>
          <div className="mkmodal__card" onClick={(e) => e.stopPropagation()}>
            <button className="mkmodal__x" aria-label="Close" onClick={() => setExitShow(false)}>{I.close(20)}</button>
            <span className="eyebrow">Wait — before you go</span>
            <h3 className="mkmodal__h">Here&rsquo;s a code for your cart</h3>
            {offers[0] ? (
              <>
                <p className="mkmodal__d">Use this at checkout to save on your order.</p>
                <div className="mkcode">{offers[0].code}<span>{offers[0].label}</span></div>
                <button className="btn btn--crimson btn--block btn--lg" onClick={() => { try { navigator.clipboard?.writeText(offers[0].code); } catch (_) {} showToast(`Copied ${offers[0].code}`); setExitShow(false); }}>Copy code &amp; continue</button>
              </>
            ) : (
              <>
                <p className="mkmodal__d">Free shipping over ₹799 and 7-day returns on everything.</p>
                <button className="btn btn--crimson btn--block btn--lg" onClick={() => { setExitShow(false); go(R.shop); }}>Keep shopping</button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Phone lead popup (timed, once per visitor) */}
      {lead.open && (
        <div className="mkmodal" onClick={closeLead}>
          <div className="mkmodal__card" onClick={(e) => e.stopPropagation()}>
            <button className="mkmodal__x" aria-label="Close" onClick={closeLead}>{I.close(20)}</button>
            {lead.done ? (
              <>
                <span className="eyebrow">You&rsquo;re in</span>
                <h3 className="mkmodal__h">Check WhatsApp for your code</h3>
                <p className="mkmodal__d">{lead.coupon ? <>Your exclusive code <b style={{ color: 'var(--crimson-text)' }}>{lead.coupon}</b> is on its way.</> : 'Your exclusive offer is on its way to WhatsApp.'}</p>
                <button className="btn btn--crimson btn--block btn--lg" onClick={closeLead}>Start shopping</button>
              </>
            ) : (
              <form onSubmit={submitLead}>
                <span className="eyebrow">Members save more</span>
                <h3 className="mkmodal__h">Get 10% off your first order</h3>
                <p className="mkmodal__d">Drop your mobile number — we&rsquo;ll send an exclusive code on WhatsApp.</p>
                <div className="phoneinput"><span className="phoneinput__cc">+91</span><input inputMode="numeric" maxLength={10} value={lead.phone} onChange={(e) => setLead((s) => ({ ...s, phone: e.target.value.replace(/\D/g, '').slice(0, 10) }))} placeholder="98XXXXXXXX" /></div>
                {lead.msg && <div className="mono" style={{ color: 'var(--crimson-text)', fontSize: 12, marginTop: 8 }}>{lead.msg}</div>}
                <button className="btn btn--crimson btn--block btn--lg" type="submit" style={{ marginTop: 12 }} disabled={lead.busy}>{lead.busy ? 'Sending…' : 'Get my code'}</button>
                <button type="button" className="mklater" onClick={closeLead}>No thanks</button>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
