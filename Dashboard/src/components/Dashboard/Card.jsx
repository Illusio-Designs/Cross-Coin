import { NativeTable } from '../base/table/table';
import React, { useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { useQuery } from '@tanstack/react-query';
import { Skeleton, SkeletonList, SkeletonTableRows } from '../ui/Skeleton';
import { ErrorState, FilterChips } from '../ui';
import { useAuth } from '../../context/AuthContext';
import { PageHeader } from './primitives';
import { dashboardService, brandService } from '../../services';
import Dropdown from '../ui/Dropdown';
import ProviderWalletBalances from './ProviderWalletBalances';
import TodayMetrics from './TodayMetrics';
import { Button as BoardButton } from '../base/buttons/button';
import { Chip } from '../base/badges/chip';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  Package01Icon, ArrowRight01Icon, WhatsappIcon, Building01Icon,
  SlidersHorizontalIcon, News01Icon, Search01Icon, File01Icon, DashboardSquare01Icon,
  Alert02Icon, ArrowTurnBackwardIcon, Notification01Icon, Tick02Icon,
} from '@hugeicons/core-free-icons';

const DailyTrendCard = dynamic(() => import('../application/dashboard/daily-trend-card'), {
  loading: () => <Skeleton w="100%" h={230} />,
});
const PRIORITY_COLOR = { urgent: 'rose', today: 'blue', later: 'neutral' };

/* Navigate the dashboard shell to another view (same pattern as the
   notification bell): push the path and fire popstate so index.jsx swaps
   the mounted view without any prop threading. An optional order-status
   hint is stashed in sessionStorage so the Orders page lands pre-filtered. */
function goToView(view, orderStatus, brandId) {
  if (orderStatus) { try { sessionStorage.setItem('obz-orders-status', orderStatus); } catch {} }
  const url = view === 'main' ? '/dashboard' : `/dashboard/${view}${view === 'orders' && brandId ? `?brandId=${encodeURIComponent(brandId)}` : ''}`;
  window.history.pushState({}, '', url);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

const IC = { arrow: <HugeiconsIcon icon={ArrowRight01Icon} size={16} strokeWidth={2} /> };

/* ── Greeting helper ── */
function getGreeting() {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}

const ic = (icon) => <HugeiconsIcon icon={icon} size={20} strokeWidth={2} />;

const ACTIVITY_ICONS = {
  ok: Tick02Icon,
  info: Package01Icon,
  warn: Alert02Icon,
  bad: Alert02Icon,
  return: ArrowTurnBackwardIcon,
  wa: WhatsappIcon,
  mut: Notification01Icon,
};
// Curated primary destinations (sub-tabs like seo-health / whatsapp-chat are
// intentionally omitted). Order here = order shown on the home.
const QUICK_LINKS = [
  { view: 'whatsapp',      label: 'WhatsApp',   hint: 'Reply to customer chats',   tone: 'success', icon: ic(WhatsappIcon) },
  { view: 'products',      label: 'Products',   hint: 'Manage catalog & stock',    tone: 'info',    icon: ic(Package01Icon) },
  { view: 'categories',    label: 'Categories', hint: 'Organize the catalog',      tone: 'info',    icon: ic(DashboardSquare01Icon) },
  { view: 'media-gallery', label: 'Media',      hint: 'Images & brand assets',     tone: 'info',    icon: ic(File01Icon) },
  { view: 'brands',        label: 'Brands',     hint: 'Brand pages & settings',    tone: 'info',    icon: ic(Building01Icon) },
  { view: 'slider',        label: 'Sliders',    hint: 'Homepage banners',          tone: 'info',    icon: ic(SlidersHorizontalIcon) },
  { view: 'blogs',         label: 'Blogs',      hint: 'Articles & content',        tone: 'info',    icon: ic(News01Icon) },
  { view: 'seo',           label: 'SEO',        hint: 'Search optimization',       tone: 'info',    icon: ic(Search01Icon) },
];

function RoleHome() {
  const { user, canAccessView } = useAuth();
  const links = QUICK_LINKS.filter((l) => canAccessView(l.view));
  return (
    <div className="obz-home">
      <PageHeader
        title={`${getGreeting()}, ${user?.username || 'there'}`}
      />
      {links.length > 0 ? (
        <div className="panel">
          <div className="panel-h">
            <h3>Quick access</h3>
          </div>
          <div className="inbox-grid">
            {links.map((l) => (
              <button key={l.view} type="button" className={`inbox-card tone-${l.tone}`} onClick={() => goToView(l.view)}>
                <span className="ic-chip">{l.icon}</span>
                <span className="ic-body">
                  <span className="ic-top"><span className="ic-label">{l.label}</span></span>
                  <span className="ic-hint">{l.hint}</span>
                </span>
                <span className="ic-go" aria-hidden="true">{IC.arrow}</span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="panel"><div className="h-hint">Use the menu on the left to get started.</div></div>
      )}
    </div>
  );
}


/* ══════════════════════════════════════════════════════════════
   TODAY HOME (admin / order managers) — GET /api/dashboard/today
   Work queues first (most urgent on top), then the order pipeline,
   headline numbers, the last 7 days, today by brand and a feed of
   what just happened. Every queue opens the matching Orders tab.
   ══════════════════════════════════════════════════════════════ */
const rupee = (n) => '₹' + Math.round(Number(n) || 0).toLocaleString('en-IN');
const plural = (n, w) => `${Number(n || 0).toLocaleString('en-IN')} ${w}${Number(n) === 1 ? '' : 's'}`;
const PRIORITY_LABEL = { urgent: 'Urgent', today: 'Today', later: 'When free' };

// Card copy for each queue the backend returns.
function queueCard(q) {
  switch (q.key) {
    case 'to_confirm': return {
      title: 'COD orders to confirm', action: 'Call & confirm',
      detail: q.overdue > 0 ? `${q.overdue} waiting over 24 h — oldest ${q.oldestHours} h. Call, then confirm or cancel.` : 'Call the customer, then confirm or cancel.',
    };
    case 'ndr': return {
      title: 'Delivery problems', action: 'Resolve',
      detail: q.replied > 0 ? `${plural(q.replied, 'customer')} replied on WhatsApp — act on their choice.` : 'Courier couldn’t deliver — waiting for the customer’s reply.',
    };
    case 'refund_failed': return { title: 'Refund failed', action: 'Retry refund', detail: `${rupee(q.amount)} still owed — Razorpay refused it. Retry or pay by UPI.` };
    case 'to_ship': return {
      title: 'To ship', action: 'Open orders',
      detail: 'Confirmed orders waiting for a courier booking.',
    };
    case 'shipment_labels': return {
      title: 'Shipping labels', action: 'Download labels',
      detail: `${plural(q.count, 'booked order')} with labels to download.`,
    };
    case 'returns_refund': return { title: 'Returns to refund', action: 'Refund', detail: `Parcels received — ${rupee(q.amount)} owed.${q.toReview ? ` ${q.toReview} more to review.` : ''}` };
    case 'rto_to_verify': return { title: 'RTO parcels to verify', action: 'Verify warehouse receipt', detail: 'Courier marked these parcels delivered back. Check the parcel and AWB at the warehouse.' };
    case 'booking_failed': return { title: 'Booking failed', action: 'Fix', detail: q.sample ? String(q.sample).slice(0, 90) : 'No courier could book these — fix the address or enter the AWB.' };
    case 'whatsapp': return { title: 'Unread WhatsApp', action: 'Open inbox', detail: `${plural(q.messages, 'message')}${q.oldestHours != null ? ` · oldest ${q.oldestHours < 1 ? 'under an hour' : q.oldestHours + ' h'} ago` : ''}` };
    case 'stock': return { title: 'Out of stock', action: 'Restock', detail: q.low ? `${plural(q.low, 'more variant')} below 10 units.` : 'Variants with no stock left.' };
    case 'reviews': return { title: 'Reviews to approve', action: 'Review', detail: 'Waiting before they show on the stores.' };
    default: return { title: q.key, action: 'Open', detail: '' };
  }
}
const openQueue = (q, brandId) => {
  if (q.view === 'whatsapp-chat') return goToView('whatsapp-chat');
  // "Reviews to approve" lands on the Waiting tab, filtered to the brand picked here.
  if (q.key === 'reviews') { try { sessionStorage.setItem('obz-reviews', JSON.stringify({ tab: 'pending', brandId: brandId || '' })); } catch { /* storage blocked */ } }
  // "Out of stock → Restock" lands on the Products page's Out of stock filter.
  if (q.key === 'stock') { try { sessionStorage.setItem('obz-products-filter', 'out'); } catch { /* storage blocked */ } }
  if (q.view) return goToView(q.view);
  // Delivery problems / returns to refund / failed refunds open Orders → Problems on that filter.
  const problems = { ndr: 'problems:ndr', returns_refund: 'problems:refund', refund_failed: 'problems:refund' }[q.key];
  return goToView('orders', problems || q.tab, brandId);
};
const timeAgo = (d) => {
  const m = Math.max(0, Math.floor((Date.now() - new Date(d).getTime()) / 60000));
  if (m < 1) return 'now';
  if (m < 60) return `${m} min`;
  if (m < 24 * 60) return `${Math.floor(m / 60)} h`;
  return `${Math.floor(m / 1440)} d`;
};
function TodayHome() {
  const { user, isAdmin, canAccessView } = useAuth();
  const [brandId, setBrandId] = useState('');
  const [brandList, setBrandList] = useState([]);
  const [tab, setTab] = useState('all');

  useEffect(() => {
    let off = false;
    brandService.getAllBrands(true).then((r) => { if (!off && r?.success) setBrandList(r.data || []); }).catch(() => {});
    return () => { off = true; };
  }, []);

  const { data, isLoading, error, isFetching, refetch } = useQuery({
    queryKey: ['dashboard', 'today', brandId],
    queryFn: () => dashboardService.getToday(brandId || undefined),
    staleTime: 30 * 1000,
    refetchInterval: 60 * 1000,      // the queues should feel live
    refetchOnWindowFocus: true,
  });

  const first = isLoading && !data;
  const num = (v, w = 56, h = 24) => (first ? <Skeleton w={w} h={h} /> : v);

  const queues = (data?.queues || []).filter((q) => q.count > 0 && canAccessView(q.view || 'orders'));
  const feed = (data?.feed || []).filter((event) => !event.conversationId || canAccessView('whatsapp-chat'));
  const counts = { all: queues.length, urgent: 0, today: 0, later: 0 };
  queues.forEach((q) => { counts[q.priority] += 1; });
  const shown = queues.filter((q) => tab === 'all' || q.priority === tab);
  const urgentItems = queues.filter((q) => q.priority === 'urgent').reduce((n, q) => n + q.count, 0);
  const totalItems = queues.reduce((n, q) => n + q.count, 0);
  const p = data?.pipeline || {};
  const k = data?.kpis || {};
  const week = data?.week || [];
  const deliveries = data?.deliveredWeek;

  return (
    <div className="obz-home" data-boardui-component="">
      <div className="hm-head">
        <div>
          <h1>{getGreeting()}{user?.username ? `, ${user.username}` : ''}</h1>
          <p>
            {new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' })}
            {data && (totalItems > 0
              ? ` · ${plural(totalItems, 'item')} to review${urgentItems ? `, ${urgentItems} urgent` : ''}`
              : ' · Nothing waiting')}
          </p>
        </div>
        <div className="hm-tools">
          <Dropdown
            value={brandId || 'all'}
            ariaLabel="Filter by brand"
            onChange={(v) => setBrandId(v === 'all' ? '' : v)}
            options={[{ value: 'all', label: 'All brands' }, ...brandList.map((b) => ({ value: b.id, label: b.display_name || b.name }))]}
            className="bset-brand-select"
          />
        </div>
      </div>

      {error && <ErrorState message={data ? "Couldn’t refresh today’s dashboard." : "Couldn’t load today’s dashboard."} onRetry={() => refetch()} retrying={isFetching} />}
      {(data || !error) && <>

      <TodayMetrics metrics={k} loading={first} />

      <section className="panel hm-board-panel" aria-label="Today's work">
        <div className="panel-h">
          <h3>Today’s work</h3>
          <FilterChips ariaLabel="Filter work" value={tab} onChange={setTab}
            items={['all', 'urgent', 'today', 'later'].map((value) => ({
              value, label: value === 'all' ? 'All' : PRIORITY_LABEL[value], count: first ? undefined : counts[value],
            }))} />
        </div>
        {first ? (
          <div className="hm-cards" role="status" aria-busy="true">
            <span className="ds-sr-only">Loading today’s work…</span>
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="hm-card" aria-hidden="true" style={{ borderColor: 'var(--ds-color-border)' }}>
                <div className="top"><Skeleton w={64} h={18} r={999} /><Skeleton w={40} h={28} /></div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}><Skeleton w="70%" h={14} /><Skeleton w="90%" h={11} /></div>
                <Skeleton w="100%" h={34} r={10} />
              </div>
            ))}
          </div>
        ) : shown.length === 0 ? (
          <div className="hm-empty">{queues.length === 0 ? 'Nothing waiting. Nice work.' : 'Nothing in this group.'}</div>
        ) : (
          <div className="hm-cards">
            {shown.map((q) => {
              const c = queueCard(q);
              return (
                <article key={q.key} className={`hm-card p-${q.priority}`}>
                  <div className="top"><Chip variant="caption" color={PRIORITY_COLOR[q.priority]}>{PRIORITY_LABEL[q.priority]}</Chip><span className="count">{q.count.toLocaleString('en-IN')}</span></div>
                  <div><h3>{c.title}</h3><p>{c.detail}</p></div>
                  <BoardButton variant={q.priority === 'urgent' ? 'primary' : 'secondary'} onClick={() => openQueue(q, brandId)}>{c.action} →</BoardButton>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <div className="hm-operations">
        <section className="panel hm-board-panel" aria-label="Orders right now">
          <div className="panel-h"><h3>Orders right now</h3></div>
          <div className="hm-flow">
            {[
              { l: 'To confirm', v: p.toConfirm, tab: 'to_confirm' },
              { l: 'To ship', v: p.toShip, tab: 'to_ship' },
              { l: 'In transit', v: p.inTransit, tab: 'in_transit' },
              { l: 'Delivered today', v: p.deliveredToday, sub: rupee(p.deliveredTodayValue), tab: 'delivered' },
            ].map((s) => (
              <div className="step" key={s.l}>
                <BoardButton variant="secondary" wrapLabel={false} onClick={() => goToView('orders', s.tab, brandId)}>
                  <span className="l">{s.l}</span>
                  <span className="v">{num(Number(s.v || 0).toLocaleString('en-IN'), 48, 26)}</span>
                  {s.sub && <span className="l">{num(s.sub, 60, 11)}</span>}
                </BoardButton>
              </div>
            ))}
          </div>
          <div className="hm-chips">
            <BoardButton size="small" variant="secondary" wrapLabel={false} className="hm-chip" onClick={() => goToView('orders', 'out_for_delivery', brandId)}>Out for delivery · {num(Number(p.outForDelivery || 0).toLocaleString('en-IN'), 20, 12)}</BoardButton>
            <BoardButton size="small" variant="secondary" wrapLabel={false} className="hm-chip bad" onClick={() => goToView('orders', 'problems', brandId)}>Delivery problems · {first ? '–' : p.problems || 0}</BoardButton>
            <BoardButton size="small" variant="secondary" wrapLabel={false} className="hm-chip ret" onClick={() => goToView('orders', 'returns', brandId)}>Returns open · {first ? '–' : p.returnsOpen || 0}</BoardButton>
            <BoardButton size="small" variant="secondary" wrapLabel={false} className="hm-chip" onClick={() => goToView('orders', 'cancelled', brandId)}>Cancelled today · {first ? '–' : p.cancelledToday || 0}</BoardButton>
            <BoardButton size="small" variant="secondary" wrapLabel={false} className="hm-chip ret" onClick={() => goToView('orders', 'rto', brandId)}>RTO updates today · {first ? '–' : p.rtoToday || 0}</BoardButton>
          </div>
        </section>
        <DailyTrendCard
          title="Delivered orders · last 7 days"
          days={deliveries?.map(({ day, orders }) => ({ day, value: orders }))}
          loading={first}
          unavailable="Delivery history is unavailable."
        />
      </div>

      {isAdmin && <ProviderWalletBalances key={brandId || 'all'} brandId={brandId} />}

      <div className="hm-grid3">
        <DailyTrendCard
          title="Booked value · last 7 days"
          days={week}
          loading={first}
          unavailable="Booking history is unavailable."
          currency
        />

        {!brandId && (
          <section className="panel">
            <div className="panel-h"><h3>Today by brand</h3></div>
            {first ? (
              <div style={{ overflowX: 'auto' }} role="status" aria-busy="true">
                <span className="ds-sr-only">Loading brands…</span>
                <NativeTable withScroll={false} className="hm-table" aria-hidden="true">
                  <thead><tr><th>Brand</th><th className="r">Orders</th><th className="r">Booked</th><th className="r">To confirm</th></tr></thead>
                  <tbody><SkeletonTableRows rows={3} cols={4} /></tbody>
                </NativeTable>
              </div>
            ) : (data?.brands || []).length === 0 ? <div className="h-hint">No orders yet today.</div> : (
              <div style={{ overflowX: 'auto' }}>
                <NativeTable withScroll={false} className="hm-table">
                  <thead><tr><th>Brand</th><th className="r">Orders</th><th className="r">Booked</th><th className="r">To confirm</th></tr></thead>
                  <tbody>
                    {data.brands.map((b) => (
                      <tr key={b.brandId}><td style={{ fontWeight: 600 }}>{b.brand}</td><td className="r">{b.orders}</td><td className="r" style={{ fontWeight: 700 }}>{rupee(b.booked)}</td><td className="r">{b.toConfirm}</td></tr>
                    ))}
                  </tbody>
                </NativeTable>
              </div>
            )}
          </section>
        )}

        <section className="panel hm-board-panel" aria-label="Just happened">
          <div className="panel-h"><h3>Just happened</h3></div>
          {first ? <SkeletonList rows={5} label="Loading recent activity…" />
            : feed.length === 0 ? <div className="h-hint">Nothing in the last 3 days.</div> : (
            <ol className="hm-feed" role="list">
              {feed.map((event, index) => {
                const tone = Object.hasOwn(ACTIVITY_ICONS, event.tone) ? event.tone : 'mut';
                const ActivityCard = event.conversationId ? 'button' : 'div';
                const chatAction = event.conversationId ? {
                  type: 'button',
                  onClick: () => {
                    try { sessionStorage.setItem('obz-wa-open', String(event.conversationId)); } catch { /* storage blocked */ }
                    goToView('whatsapp-chat');
                  },
                } : {};
                return (
                  <li key={index}>
                    <ActivityCard className={`notif-card hm-activity-card hm-activity-${tone}`} {...chatAction}>
                      <span className="notif-chip" aria-hidden="true">{ic(ACTIVITY_ICONS[tone])}</span>
                      <span className="notif-c-body">
                        <span className="notif-c-title">{event.text}</span>
                        <time className="notif-c-time" dateTime={event.at}>{timeAgo(event.at)}</time>
                      </span>
                    </ActivityCard>
                  </li>
                );
              })}
            </ol>
          )}
        </section>
      </div>
      </>}
    </div>
  );
}

/* Admin / order managers get the today home; other roles get quick links. */
function CardGrid() {
  const { roles } = useAuth();
  const canSeeOrders = roles.includes('admin') || roles.includes('order_manager');
  return canSeeOrders ? <TodayHome /> : <RoleHome />;
}

export default CardGrid;
