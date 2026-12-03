import { RiArrowGoBackLine, RiBankCardLine, RiCoinsLine, RiShoppingBag3Line, RiWallet3Line } from '@remixicon/react';
import { StatCards } from '../application/dashboard/stat-cards';
import { Skeleton } from '../ui/Skeleton';

const count = new Intl.NumberFormat('en-IN');
const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const trend = (value, suffix, inverse = false) => {
  if (value == null) return {};
  return {
    delta: `${value > 0 ? '+' : ''}${value}${suffix}`,
    deltaColor: value === 0 ? 'neutral' : (value > 0) !== inverse ? 'lime' : 'rose',
  };
};

function PaymentMix({ mix }) {
  if (!mix) return <span className="hm-mix-status">Payment split unavailable.</span>;
  const total = mix.cod + mix.prepaid;
  if (!total) return <span className="hm-mix-status">No orders placed today.</span>;
  const codTenths = Math.round(1000 * mix.cod / total);
  return (
    <div>
      <dl className="hm-payment-mix">
        <div><dt>COD</dt><dd><strong>{codTenths / 10}%</strong><span>{count.format(mix.cod)} orders</span></dd></div>
        <div><dt>Prepaid</dt><dd><strong>{(1000 - codTenths) / 10}%</strong><span>{count.format(mix.prepaid)} orders</span></dd></div>
      </dl>
      <div className="hm-payment-mix-bar" aria-hidden="true"><span style={{ width: `${codTenths / 10}%` }} /></div>
    </div>
  );
}

export default function TodayMetrics({ metrics: k, loading }) {
  const rtoDelta = k.rto30 != null && k.rto30Prev != null ? Math.round((k.rto30 - k.rto30Prev) * 10) / 10 : null;
  const cards = [
    { icon: RiShoppingBag3Line, tone: 'blue', label: 'Orders today', value: count.format(k.ordersToday || 0), caption: 'vs same time yesterday', ...trend(k.ordersDelta, '%') },
    { icon: RiWallet3Line, tone: 'emerald', label: 'Booked today', value: money.format(k.bookedToday || 0), caption: `Avg order ${money.format(k.aovToday || 0)}`, ...trend(k.bookedDelta, '%') },
    { icon: RiCoinsLine, tone: 'purple', label: 'Net sales · this month', value: money.format(k.netSalesMonth || 0), caption: `Delivered minus ${money.format(k.refundsMonth || 0)} refunds` },
    { icon: RiArrowGoBackLine, tone: 'orange', label: 'RTO rate · 30 days', value: `${k.rto30 ?? 0}%`, caption: `COD ${k.codRto30 ?? 0}% · Prepaid ${k.prepaidRto30 ?? 0}%`, ...trend(rtoDelta, ' pts', true) },
    { icon: RiBankCardLine, tone: 'sky', label: 'COD vs prepaid · today', value: <PaymentMix mix={k.paymentMixToday} />, caption: 'Share of orders placed today' },
  ];

  return (
    <section className="hm-board-metrics" aria-label="Numbers" aria-busy={loading}>
      {loading && <span className="ds-sr-only" role="status">Loading figures…</span>}
      <StatCards variant="footer" className="hm-board-stat-grid" stats={loading ? cards.map(({ icon, label, tone }) => ({
        icon, label, tone, value: <Skeleton w="64%" h={30} />, caption: ' ',
      })) : cards} />
    </section>
  );
}
