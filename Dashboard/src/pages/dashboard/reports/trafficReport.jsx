import { useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { brandService, trafficReportService } from '../../../services';
import { DateRangePicker, ErrorState, FilterChips, Select, SkeletonKpis, Button } from '../../../components/ui';
import { PageHeader } from '../../../components/Dashboard/primitives';
import { istDate, useReportState } from '../../../lib/reportFilters';
import { ChartCard, Donut, Empty, HBars, KpiTile, VBars } from '../../../components/reports/TrafficCharts';
import styles from './adsReport.module.css';

const CHANNELS = [
  { value: 'meta', label: 'Meta' },
  { value: 'google', label: 'Google Ads' },
  { value: 'organic', label: 'Organic' },
];
const COLORS = {
  Facebook: 'var(--tr2-s1)', Google: 'var(--tr2-s2)', Instagram: 'var(--tr2-s5)',
  WhatsApp: 'var(--tr2-s6)', 'AI chatbot': 'var(--tr2-s7)', Email: 'var(--tr2-s4)', SMS: 'var(--tr2-s8)',
};
const DEVICE_NAMES = { mobile: 'Mobile', desktop: 'Desktop', tablet: 'Tablet', unknown: 'Unknown' };
const PLATFORM_COLORS = { WhatsApp: 'var(--tr2-s1)', Facebook: 'var(--tr2-s2)', Instagram: 'var(--tr2-s3)', 'Audience Network': 'var(--tr2-s4)', Messenger: 'var(--tr2-s5)', Threads: 'var(--tr2-s7)' };
const CHANNEL_HINT = {
  meta: 'Visits with paid Meta tracking tags.',
  google: 'Visits identified as paid Google traffic.',
  organic: 'Non-paid search, social, email and referrals.',
};
const num = (value) => (Number(value) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const inr = (value) => `₹${num(value)}`;
const rate = (orders, visits) => visits > 0 ? `${(orders / visits * 100).toFixed(2)}%` : '—';
const dayLabel = (day) => new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short' }).format(new Date(`${day}T00:00:00Z`));
const dateOffset = (day, offset) => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
};

function reportDays(daily, from, to) {
  const byDate = new Map(daily.map(day => [day.day, day]));
  const days = [];
  for (let day = from; day <= to && days.length < 400; day = dateOffset(day, 1)) {
    days.push(byDate.get(day) || { day, sessions: 0, orders: 0, revenue: 0 });
  }
  return days;
}

function downloadSources(label, from, to, rows) {
  const csvCell = (value) => {
    const text = typeof value === 'string' && /^\s*[=+@-]/.test(value) ? `'${value}` : String(value ?? '');
    return `"${text.replace(/"/g, '""')}"`;
  };
  const header = ['Source', 'Visits', 'Attributed orders', 'Conversion rate', 'Revenue booked'];
  const lines = rows.map(row => [row.name, row.sessions, row.orders, rate(row.orders, row.sessions), row.revenue]);
  const csv = [header, ...lines].map(line => line.map(csvCell).join(',')).join('\n');
  const url = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8;' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `traffic_${label}_${from}_to_${to}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

function MetaPlacements({ placements }) {
  const source = placements.some(row => row.fromMeta);
  const label = source ? 'landing page views' : 'visits';
  const rows = placements.map(row => ({
    name: `${row.platform} · ${row.placement}`, platform: row.platform,
    value: source ? row.landingPageViews : row.visits,
    tip: [
      source ? `${num(row.linkClicks)} link clicks · ${inr(row.spend)} spent` : null,
      row.visits ? `${num(row.visits)} store visits · ${num(row.orders)} orders` : null,
    ].filter(Boolean),
    color: PLATFORM_COLORS[row.platform],
  })).filter(row => row.value > 0);
  const platforms = [...rows.reduce((totals, row) => totals.set(row.platform, (totals.get(row.platform) || 0) + row.value), new Map())]
    .map(([name, value]) => ({ name, value, color: PLATFORM_COLORS[name] }))
    .sort((a, b) => b.value - a.value);
  return <>
    <ChartCard span={8} title="Meta ad placements" hint={label}>
      {rows.length ? <HBars data={rows} unit={label} /> : <Empty>No Meta placement data in this period.</Empty>}
    </ChartCard>
    <ChartCard span={4} title="Meta platforms">
      {platforms.length ? <Donut data={platforms} sub={label} unit={label} /> : <Empty>No Meta platform data in this period.</Empty>}
    </ChartCard>
  </>;
}

export default function TrafficReport() {
  const [from, setFrom] = useReportState('from', dateOffset(istDate(), -29));
  const [to, setTo] = useReportState('to', istDate());
  const [brandId, setBrandId] = useReportState('brandId', '');
  const [channel, setChannel] = useState('meta');
  const label = CHANNELS.find(item => item.value === channel)?.label;
  const hasRange = Boolean(from && to && from <= to);

  const brands = useQuery({ queryKey: ['ads-report-brands'], queryFn: () => brandService.getAllBrands(true), staleTime: 60000 });
  const brandList = brands.data?.success ? brands.data.data || [] : [];
  const traffic = useQuery({
    queryKey: ['reports', 'brand-traffic', from, to, brandId],
    queryFn: async () => {
      const result = await trafficReportService.getBrandTraffic(from, to, brandId || undefined);
      if (!result?.success) throw new Error(result?.message || 'Could not load traffic');
      return result;
    },
    enabled: hasRange, placeholderData: keepPreviousData, staleTime: 60000,
  });
  const report = traffic.data?.acquisition?.[channel];
  const earliest = traffic.data?.dataFrom ? istDate(new Date(traffic.data.dataFrom)) : '';
  const start = earliest && from < earliest ? earliest : from;
  const daily = useMemo(() => report && hasRange ? reportDays(report.daily, start, to) : [], [report, hasRange, start, to]);
  const total = report?.totals || {};
  const funnel = report ? [
    { name: 'Visited the store', value: report.funnel.visits },
    { name: 'Viewed a product', value: report.funnel.views },
    { name: 'Added to cart / Buy now', value: report.funnel.carts },
    { name: 'Opened checkout', value: report.funnel.checkouts },
    { name: 'Ordered', value: report.funnel.ordered },
  ] : [];
  const sources = (report?.sources || []).filter(source => source.sessions > 0).slice(0, 8)
    .map(source => ({ name: source.name, value: source.sessions, color: COLORS[source.name] }));
  const campaigns = (report?.campaigns || []).filter(item => item.sessions > 0).slice(0, 10)
    .map(item => ({ name: `${item.name} · ${item.source}`, value: item.sessions, color: COLORS[item.source],
      tip: `${num(item.orders)} orders · ${inr(item.revenue)}` }));
  const devices = (report?.devices || []).map(device => ({ name: DEVICE_NAMES[device.name] || device.name, value: device.sessions }));
  const pages = (report?.landingPages || []).slice(0, 8)
    .map(page => ({ name: page.name === '/' ? 'Home' : page.name, value: page.sessions }));
  const oneDay = start === to;
  const visitsByHour = new Map((report?.hourly || []).map(row => [row.hour, row.sessions]));
  const trend = oneDay
    ? Array.from({ length: 24 }, (_, hour) => ({ label: `${hour % 12 || 12}${hour < 12 ? 'a' : 'p'}`, value: visitsByHour.get(hour) || 0 }))
    : daily.map(day => ({ label: dayLabel(day.day), value: day.sessions, extra: `${num(day.orders)} orders · ${inr(day.revenue)}` }));

  return (
    <div className={`dashboard-sections obz-rep ${styles.page}`}>
      <PageHeader title="Traffic & Conversion" />
      <div className={styles.toolbar}>
        <div className={styles.filters}>
          <Select label="Brand" value={brandId || ''} onChange={(value) => setBrandId(String(value || ''))}
            options={[{ value: '', label: 'All brands' }, ...brandList.map(brand => ({ value: String(brand.id), label: brand.display_name || brand.name }))]} />
          <DateRangePicker label="Date range" inline showIcon={false} className={styles.dateFilter} startDate={from} endDate={to} onStartChange={setFrom} onEndChange={setTo} maxDate={istDate()} />
        </div>
        <div className={styles.actions}>
          <Button variant="secondary" onClick={() => traffic.refetch()} disabled={!hasRange || traffic.isFetching}>Refresh</Button>
          <Button variant="secondary" disabled={!hasRange || traffic.isFetching || !report?.sources.length}
            onClick={() => downloadSources(channel, from, to, report.sources)}>Export CSV</Button>
        </div>
      </div>
      <FilterChips ariaLabel="Traffic channels" items={CHANNELS} value={channel} onChange={setChannel} controls="traffic-channel-report" className={styles.trafficTabs} />
      <div id="traffic-channel-report" className={`${styles.section} ${styles.trafficPanel}`} role="tabpanel" aria-label={label} aria-busy={traffic.isFetching || undefined}>
        {!hasRange ? <Empty>Choose a start and end date.</Empty> : traffic.isLoading ? <SkeletonKpis count={4} label="Loading traffic…" />
          : traffic.error ? <ErrorState message={traffic.error.response?.data?.message || traffic.error.message} onRetry={() => traffic.refetch()} />
          : !report ? <Empty>Traffic breakdown is unavailable.</Empty> : <>
            <p className={styles.notice}>{CHANNEL_HINT[channel]}</p>
            <div className={`tr2-kpis ${styles.trafficKpis}`}>
              <KpiTile label="Tracked visits" value={num(total.sessions)} series={daily.map(day => day.sessions)} />
              <KpiTile label="Attributed orders" value={num(total.orders)} series={daily.map(day => day.orders)} color="var(--tr2-s3)" />
              <KpiTile label="Conversion" value={rate(total.orders, total.sessions)} series={daily.map(day => day.sessions > 0 ? day.orders / day.sessions * 100 : 0)} color="var(--tr2-s7)" />
              <KpiTile label="Revenue booked" value={inr(total.revenue)} series={daily.map(day => day.revenue)} color="var(--tr2-s2)" />
            </div>
            <div className="tr2-grid">
              <ChartCard span={8} title={oneDay ? "Visits by hour" : "Visits by day"} hint="India time">
                {trend.some(day => day.value > 0) ? <VBars data={trend} labelEvery={Math.max(1, Math.ceil(trend.length / 12))} /> : <Empty>No tracked visits in this period.</Empty>}
              </ChartCard>
              <ChartCard span={4} title="Traffic sources">
                {sources.length ? <Donut data={sources} sub="visits" /> : <Empty>No traffic sources in this period.</Empty>}
              </ChartCard>
              <ChartCard span={6} title="Conversion funnel" hint="Tracked visits that reached each step">
                {report.funnel.visits ? <HBars data={funnel} max={report.funnel.visits} /> : <Empty>No tracked visits in this period.</Empty>}
              </ChartCard>
              <ChartCard span={6} title={channel === 'organic' ? 'Tagged campaigns' : 'Campaign visits'} hint="Visits by campaign tag">
                {campaigns.length ? <HBars data={campaigns} /> : <Empty>No campaign tags in this period.</Empty>}
              </ChartCard>
              <ChartCard span={4} title="Devices">
                {devices.length ? <Donut data={devices} sub="visits" /> : <Empty>No device data in this period.</Empty>}
              </ChartCard>
              <ChartCard span={8} title="Top landing pages">
                {pages.length ? <HBars data={pages} /> : <Empty>No landing page data in this period.</Empty>}
              </ChartCard>
              {channel === 'meta' ? <MetaPlacements placements={traffic.data?.visitCheck?.placements || []} /> : null}
            </div>
          </>}
      </div>
    </div>
  );
}
