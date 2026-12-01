import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { brandService, googleAdsReportService } from '../../../services';
import { Button, DateRangePicker, Select, Table, SkeletonKpis } from '../../../components/ui';
import { PageHeader, Panel, StatGrid, StatTile } from '../../../components/Dashboard/primitives';
import { useReportState } from '../../../lib/reportFilters';

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const ago = (n) => { const d = new Date(`${today()}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
const count = (n) => (Number(n) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const money = (n, currency) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: currency || 'INR', maximumFractionDigits: 2 }).format(Number(n) || 0);
const ratio = (n, d) => d > 0 ? `${(n / d).toFixed(2)}×` : '—';

export default function GoogleAdsReport() {
  const [brandId, setBrandId] = useReportState('brandId', '');
  const [from, setFrom] = useReportState('from', ago(29));
  const [to, setTo] = useReportState('to', today());
  const [brands, setBrands] = useState([]);
  useEffect(() => {
    let alive = true;
    brandService.getAllBrands(true).then((result) => {
      if (alive && result?.success) setBrands(result.data || []);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const report = useQuery({
    queryKey: ['reports', 'google-ads', brandId, from, to],
    queryFn: () => googleAdsReportService.get(brandId, from, to),
    enabled: !!(brandId && from && to && from <= to), staleTime: 60000, retry: false,
  });
  const data = report.data;
  const currency = data?.account?.currency || 'INR';
  const t = data?.totals || {};
  const columns = [
    { header: 'Campaign', accessor: 'name', cell: (r) => r.name },
    { header: 'Status', accessor: 'status', cell: (r) => r.status?.toLowerCase() || '—' },
    { header: 'Spend', accessor: 'spend', align: 'right', cell: (r) => money(r.spend, currency) },
    { header: 'Impressions', accessor: 'impressions', align: 'right', cell: (r) => count(r.impressions) },
    { header: 'Clicks', accessor: 'clicks', align: 'right', cell: (r) => count(r.clicks) },
    { header: 'Conversions', accessor: 'conversions', align: 'right', cell: (r) => count(r.conversions) },
    { header: 'Conversion value', accessor: 'conversionValue', align: 'right', cell: (r) => money(r.conversionValue, currency) },
    { header: 'Google ROAS', accessor: 'roas', align: 'right', cell: (r) => ratio(r.conversionValue, r.spend) },
  ];
  return <div className="dashboard-sections obz-rep">
    <PageHeader title="Google Ads" subtitle="Campaign performance from the connected advertiser account" />
    <Panel title="Filters" actions={<Button variant="secondary" size="sm" onClick={() => report.refetch()} disabled={!brandId || report.isFetching}>Refresh</Button>}>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <Select label="Store" value={brandId || ''} onChange={(v) => setBrandId(String(v || ''))}
          options={[{ value: '', label: 'Choose a store' }, ...brands.map((b) => ({ value: String(b.id), label: b.display_name || b.name }))]} />
        <DateRangePicker label="Date range" startDate={from} endDate={to} onStartChange={setFrom} onEndChange={setTo} maxDate={today()} />
      </div>
    </Panel>
    {!brandId ? <Panel title="Choose a store" subtitle="Select a store to see the Google Ads account linked in Brands → Tracking." /> : null}
    {report.isLoading ? <SkeletonKpis count={5} label="Loading Google Ads campaigns…" /> : null}
    {report.error ? <Panel title="Google Ads report unavailable"><p role="alert">{report.error.response?.data?.message || report.error.message}</p><p>Check the service account JSON in Brands → General · all stores and the customer ID in the brand’s Tracking tab. Then select “Check Google Ads reporting”.</p></Panel> : null}
    {data ? <>
      <StatGrid>
        <StatTile label="Spend" value={money(t.spend, currency)} sub={data.account.name} />
        <StatTile label="Impressions" value={count(t.impressions)} />
        <StatTile label="Clicks" value={count(t.clicks)} />
        <StatTile label="Google Ads conversions" value={count(t.conversions)} sub="As configured in Google Ads" />
        <StatTile label="Google Ads ROAS" value={ratio(t.conversionValue, t.spend)} sub={`${money(t.conversionValue, currency)} conversion value`} />
      </StatGrid>
      <Panel title="Campaigns" subtitle={`${data.account.name} · ${currency} · ${from} to ${to}`}>
        <Table columns={columns} data={data.campaigns || []} sortable={false} cardOnMobile emptyMessage="No campaign activity in this period." />
      </Panel>
      <Panel title="About these figures"><p>Spend, conversions and conversion value come directly from Google Ads. ROAS uses Google Ads conversion value ÷ spend. Conversion totals depend on which actions are included in your Google Ads account. For store visits and attributed orders, use Marketing → Traffic and Marketing Orders.</p></Panel>
    </> : null}
  </div>;
}
