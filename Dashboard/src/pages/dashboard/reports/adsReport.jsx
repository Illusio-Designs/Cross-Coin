import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { reportPagesService, brandService, metaAdsService, googleAdsReportService } from '../../../services';
import { Button, DateRangePicker, ErrorState, FilterChips, Input, Select, Table, SkeletonKpis, Skeleton, StatusPill } from '../../../components/ui';
import { PageHeader, Panel, StatGrid, StatTile } from '../../../components/Dashboard/primitives';
import { useReportState } from '../../../lib/reportFilters';
import styles from './adsReport.module.css';

/* ──────────────────────────────────────────────────────────────
   Ads — Meta ad spend against the orders it actually brought in.
   GET /api/reports/ads (services/reports/adsReport.js), admin only.

   Spend comes from Meta (synced every 3 hours into ad_spend_daily by
   services/metaAdsService.js). Our orders are matched to it by NAME:
   the ads carry utm_campaign={{campaign.name}}, utm_term={{adset.name}},
   utm_content={{ad.name}}, and the visit an order came from is compared
   with Meta's names (case, spaces and URL-encoding ignored), in the same
   store. ROAS = delivered net sales ÷ spend, so RTO and refunds count.

   The connection section (/api/admin/meta-ads/connection) holds the
   one Meta token for all stores and which ad account belongs to which store.
   ────────────────────────────────────────────────────────────── */

const num = (v) => (Number(v) || 0).toLocaleString('en-IN');
const inr = (v) => `₹${(Math.round(Number(v) || 0)).toLocaleString('en-IN')}`;
const inr2 = (v) => (v == null ? '—' : `₹${(Number(v) || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`);
const pc = (v) => (v == null ? '—' : `${(Number(v) || 0).toLocaleString('en-IN', { minimumFractionDigits: 1, maximumFractionDigits: 1 })}%`);
const xr = (v) => (v == null ? '—' : `${(Number(v) || 0).toFixed(2)}×`);
const adMoney = (value, currency, decimals = false) => {
  if (value == null) return '—';
  if (currency && currency !== 'INR') {
    return `${currency} ${Number(value).toLocaleString('en-IN', { maximumFractionDigits: decimals ? 2 : 0 })}`;
  }
  return decimals ? inr2(value) : inr(value);
};

const istDate = (d = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
// Invalid / empty day (e.g. a half-picked date range) is returned as-is.
const shiftDay = (s, n) => { const d = new Date(s + 'T00:00:00Z'); if (Number.isNaN(d.getTime())) return s; d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const when = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : null);

function exportCsv(filename, columns, rows) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = columns.map((c) => esc(c.label)).join(',');
  const body = rows.map((r) => columns.map((c) => esc(c.value(r))).join(',')).join('\n');
  const blob = new Blob(['﻿' + head + '\n' + body], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

// ROAS colour: under 1 loses money on ads, 1–2 is thin, over 2 is healthy.
const roasTone = (v) => (v == null ? 'neutral' : v < 1 ? 'problem' : v <= 2 ? 'needs' : 'done');
const muted = { color: 'var(--ds-color-text-muted)' };
const faint = { color: 'var(--ds-color-text-faint)' };
const tabular = { fontVariantNumeric: 'tabular-nums' };
const URL_PARAMS = 'utm_source=facebook&utm_medium=paid_social&utm_campaign={{campaign.name}}&utm_term={{adset.name}}&utm_content={{ad.name}}&placement={{placement}}';
const LEVEL_TXT = { campaign: 'Campaign', adset: 'Ad set', ad: 'Ad' };
const SECTIONS = [
  { value: 'overview', label: 'Overview' },
  { value: 'campaigns', label: 'Campaigns' },
  { value: 'tracking', label: 'Tracking' },
  { value: 'connection', label: 'Connection' },
];
const GAP_REASON = {
  no_spend: 'No spend on Meta under this name in this period — renamed, or run from an ad account that isn’t linked.',
  no_account: 'This store has no ad account linked in Connection.',
  macro: 'The link still says {{campaign.name}} — the URL parameters weren’t filled in by Meta (check the spelling of the parameters).',
  no_campaign: 'The visit came from Meta without a campaign name.',
};

/* ── Meta connection panel ── */
function ConnectionPanel({ onSynced }) {
  const qc = useQueryClient();
  const connQ = useQuery({ queryKey: ['meta-ads', 'connection'], queryFn: () => metaAdsService.getConnection(false), staleTime: 60 * 1000 });
  const conn = connQ.data;
  const [open, setOpen] = useState(null); // null = decide from the state
  const [replacing, setReplacing] = useState(false);
  const [token, setToken] = useState('');
  const [links, setLinks] = useState({}); // accountId -> '' | brandId string (edits)
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null); // { ok, text }

  const accounts = useMemo(() => conn?.accounts || [], [conn]);
  const linkedCount = accounts.filter((a) => a.storeBrandId != null).length;
  const errored = accounts.filter((a) => a.storeBrandId != null && a.lastError);
  const connected = !!conn?.tokenSet && linkedCount > 0;
  const isOpen = open === null ? (!connQ.isLoading && !connected) : open;
  const lastSynced = accounts.map((a) => a.lastSyncedAt).filter(Boolean).sort().pop() || null;
  const storeOptions = [{ value: '', label: 'Not linked' }, ...(conn?.brands || []).map((b) => ({ value: String(b.id), label: b.name }))];
  const linkOf = (a) => (a.id in links ? links[a.id] : (a.storeBrandId != null ? String(a.storeBrandId) : ''));
  const dirty = accounts.some((a) => a.id in links && links[a.id] !== (a.storeBrandId != null ? String(a.storeBrandId) : ''));

  const refreshAll = (data) => {
    if (data) qc.setQueryData(['meta-ads', 'connection'], data);
    else qc.invalidateQueries({ queryKey: ['meta-ads', 'connection'] });
  };
  const run = async (what, fn) => {
    setBusy(what); setMsg(null);
    try { await fn(); } catch (e) { setMsg({ ok: false, text: e.message || 'Something went wrong — try again.' }); }
    finally { setBusy(''); }
  };
  const find = () => run('find', async () => {
    const data = await metaAdsService.getConnection(true);
    refreshAll(data);
    setMsg(data.accountsError
      ? { ok: false, text: `Meta didn’t list the ad accounts: ${data.accountsError}` }
      : { ok: true, text: `Found ${data.accounts.filter((a) => a.visible).length} ad account(s) this token can read.` });
  });
  const saveToken = () => run('token', async () => {
    const r = await metaAdsService.saveConnection({ token: token.trim() });
    if (!r?.success) { setMsg({ ok: false, text: r?.message || 'Meta didn’t accept the token.' }); return; }
    setToken(''); setReplacing(false); refreshAll(r);
    setMsg({ ok: true, text: r.token?.message || 'Token saved.' });
  });
  const saveLinks = () => run('links', async () => {
    const mapping = accounts.filter((a) => a.id in links).map((a) => ({ accountId: a.id, brandId: links[a.id] ? Number(links[a.id]) : null }));
    const r = await metaAdsService.saveConnection({ mapping });
    if (!r?.success) { setMsg({ ok: false, text: r?.message || 'Couldn’t save the links.' }); return; }
    setLinks({}); refreshAll(r);
    setMsg({ ok: true, text: r.mapping?.changed ? `Saved — ${r.mapping.changed} store(s) updated. Press “Sync now” to fetch their spend.` : 'Nothing changed.' });
  });
  const syncNow = () => run('sync', async () => {
    const r = await metaAdsService.syncNow();
    setMsg({ ok: r?.status === 'ok' || r?.status === 'skipped', text: r?.summary || r?.message || 'Sync finished.' });
    refreshAll(); onSynced?.();
  });

  const accountCols = [
    {
      header: 'Ad account', accessor: 'name', align: 'left',
      cell: (a) => (
        <div style={{ minWidth: 180 }}>
          <b style={{ fontSize: 13 }}>{a.name || 'Unknown account'}</b>
          <span style={{ display: 'block', fontSize: 11.5, ...faint, fontFamily: 'var(--ds-font-mono, ui-monospace, monospace)' }}>
            act_{a.id}{a.currency ? ` · ${a.currency}` : ''}{a.status ? ` · ${a.status}` : ''}
          </span>
          {!a.visible ? <span style={{ display: 'block', fontSize: 11.5, color: 'var(--ds-color-danger-text, #b42318)' }}>The token can’t see this account.</span> : null}
        </div>
      ),
    },
    {
      header: 'Store', accessor: 'storeBrandId', align: 'left',
      cell: (a) => (
        <div style={{ minWidth: 170 }}>
          <Select size="sm" options={storeOptions} value={linkOf(a)} onChange={(v) => setLinks((m) => ({ ...m, [a.id]: String(v ?? '') }))} placeholder="Not linked" />
        </div>
      ),
    },
    {
      header: 'Last sync', accessor: 'lastSyncedAt', align: 'left',
      cell: (a) => (a.lastError
        ? <span style={{ fontSize: 12, color: 'var(--ds-color-danger-text, #b42318)' }}>{a.lastError}</span>
        : <span style={{ fontSize: 12, ...muted }}>{a.lastSyncedAt ? `${when(a.lastSyncedAt)}${a.lastRows != null ? ` · ${num(a.lastRows)} rows` : ''}` : '—'}</span>),
    },
  ];

  const statusLine = connQ.isLoading ? 'Checking the Meta connection…'
    : connQ.error ? `Couldn’t load the Meta connection: ${connQ.error.message}`
      : !conn?.tokenSet ? 'Not connected — paste a Meta token below to read ad spend.'
        : `Using ${conn.tokenSourceLabel} (${conn.tokenHint}) · ${linkedCount} ad account${linkedCount === 1 ? '' : 's'} linked`
          + `${lastSynced ? ` · last sync ${when(lastSynced)}` : ' · not synced yet'} · ${conn.schedule ? conn.schedule.toLowerCase() : 'every 3 hours'}`;

  return (
    <Panel
      title="Meta connection"
      className={styles.connection}
      subtitle={<span>{statusLine}{errored.length ? <span style={{ color: 'var(--ds-color-danger-text, #b42318)' }}> · {errored.length} account{errored.length === 1 ? '' : 's'} failed last time</span> : null}</span>}
      actions={
        <>
          {conn?.tokenSet && linkedCount ? <Button variant="secondary" size="sm" onClick={syncNow} disabled={!!busy}>{busy === 'sync' ? 'Syncing…' : 'Sync now'}</Button> : null}
          <Button variant="secondary" size="sm" onClick={() => setOpen(!isOpen)} aria-expanded={isOpen}>{isOpen ? 'Hide' : 'Manage'}</Button>
        </>
      }
    >
      {msg ? <div role="status" style={{ fontSize: 13, marginBottom: isOpen ? 12 : 0, color: msg.ok ? 'var(--ds-color-success-text, #067647)' : 'var(--ds-color-danger-text, #b42318)' }}>{msg.text}</div> : null}
      {conn?.lastRun && isOpen ? (
        <div style={{ fontSize: 12.5, marginBottom: 12, ...muted }}>
          Last run {when(conn.lastRun.startedAt)} — {conn.lastRun.summary || conn.lastRun.status} (also on Settings → System health).
        </div>
      ) : null}
      {isOpen ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <b style={{ fontSize: 13 }}>Token (one for all stores)</b>
            <span style={{ fontSize: 13, ...muted }}>
              {conn?.tokenSet
                ? <>Reading ad spend with <b>{conn.tokenSourceLabel}</b> ({conn.tokenHint}). One token reads every ad account it has access to.</>
                : 'No token can read your ad accounts yet. A Conversions API token often works; otherwise make a read-only one.'}
            </span>
            {replacing || !conn?.tokenSet ? (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                <div style={{ flex: '1 1 320px', maxWidth: 520 }}>
                  <Input label="Paste a Meta token" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder="EAA…" />
                </div>
                <Button onClick={saveToken} disabled={!token.trim() || !!busy}>{busy === 'token' ? 'Testing…' : 'Test & save'}</Button>
                {conn?.tokenSet ? <Button variant="secondary" onClick={() => { setReplacing(false); setToken(''); }}>Cancel</Button> : null}
              </div>
            ) : (
              <div><Button variant="secondary" size="sm" onClick={() => setReplacing(true)}>Replace token</Button></div>
            )}
            <span style={{ fontSize: 12, ...faint }}>
              Make one in Meta Business Settings → Users → System users → your system user → Generate new token → tick <b>ads_read</b>. Give that user your ad accounts under Assign assets (View performance). The token is tested before it is saved and never shown again.
            </span>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
              <b style={{ fontSize: 13 }}>Ad accounts → stores</b>
              <div style={{ display: 'flex', gap: 8 }}>
                <Button variant="secondary" size="sm" onClick={find} disabled={!conn?.tokenSet || !!busy}>{busy === 'find' ? 'Asking Meta…' : 'Find my ad accounts'}</Button>
                <Button size="sm" onClick={saveLinks} disabled={!dirty || !!busy}>{busy === 'links' ? 'Saving…' : 'Save'}</Button>
              </div>
            </div>
            {conn?.accountsError ? <span style={{ fontSize: 12.5, color: 'var(--ds-color-danger-text, #b42318)' }}>Meta didn’t list the ad accounts: {conn.accountsError}</span> : null}
            <Table
              columns={accountCols}
              data={accounts}
              loading={connQ.isLoading}
              cardOnMobile
              sortable={false}
              emptyMessage={conn?.tokenSet ? 'Press “Find my ad accounts” to list the accounts this token can read.' : 'Save a token first.'}
            />
            <span style={{ fontSize: 12, ...faint }}>One ad account per store. Spend already synced moves with its account when you change a link.</span>
          </div>
        </div>
      ) : null}
    </Panel>
  );
}

/* ── Spend vs delivered sales, per day (SVG bars) ── */
function DailyBars({ daily }) {
  const series = daily || [];
  if (!series.length || series.every((d) => !d.spend && !d.deliveredNet)) {
    return <span style={{ fontSize: 13, ...muted }}>No spend or sales in this period yet.</span>;
  }
  const W = 720, H = 170, PAD = 6;
  const max = Math.max(1, ...series.map((d) => Math.max(d.spend, d.deliveredNet)));
  const slot = W / series.length;
  const bw = Math.max(1, slot * 0.36);
  const y = (v) => H - PAD - (v / max) * (H - PAD * 2);
  const totalSpend = series.reduce((s, d) => s + d.spend, 0);
  const totalNet = series.reduce((s, d) => s + d.deliveredNet, 0);
  return (
    <>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height="170" preserveAspectRatio="none" role="img" aria-label="Ad spend and delivered sales per day">
        <line x1="0" y1={H - PAD} x2={W} y2={H - PAD} stroke="var(--ds-color-border)" vectorEffect="non-scaling-stroke" />
        {series.map((d, i) => (
          <g key={d.day}>
            <title>{`${d.day}: spend ${inr(d.spend)} · delivered sales ${inr(d.deliveredNet)}`}</title>
            <rect x={i * slot + slot * 0.12} y={y(d.spend)} width={bw} height={H - PAD - y(d.spend)} fill="var(--ds-color-warn, #f59e0b)" rx="1" />
            <rect x={i * slot + slot * 0.12 + bw} y={y(d.deliveredNet)} width={bw} height={H - PAD - y(d.deliveredNet)} fill="var(--ds-color-success, #12b76a)" rx="1" />
          </g>
        ))}
      </svg>
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12.5, marginTop: 8, ...muted }}>
        <span><span aria-hidden="true" style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: 'var(--ds-color-warn, #f59e0b)', marginRight: 6 }} />Ad spend · {inr(totalSpend)}</span>
        <span><span aria-hidden="true" style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 2, background: 'var(--ds-color-success, #12b76a)', marginRight: 6 }} />Delivered sales from these ads · {inr(totalNet)}</span>
        <span>{series[0].day} → {series[series.length - 1].day}</span>
      </div>
    </>
  );
}

// ── "Why don't orders match?" — per store, each link of the chain counted ──
const STEP_TONE = { ok: 'done', account: 'needs', sync: 'problem', spend: 'needs', orders: 'needs', linked: 'problem', meta: 'needs', tags: 'needs', names: 'needs' };
function Chain({ d, showSpend }) {
  const steps = [
    { label: 'Ad account', value: d.accountLinked ? 'linked' : 'not linked', ok: d.accountLinked },
    { label: 'Synced', value: d.lastSyncedAt ? when(d.lastSyncedAt) : 'never', ok: !!d.lastSyncedAt && !d.lastError },
    ...(showSpend ? [{ label: 'Meta spend', value: inr(d.spend), ok: d.spend > 0 }] : []),
    { label: 'Orders', value: num(d.orders), ok: d.orders > 0 },
    { label: 'Linked to a visit', value: num(d.ordersLinked), ok: d.ordersLinked > 0 },
    { label: 'From Meta', value: num(d.ordersMeta), ok: d.ordersMeta > 0 },
    { label: 'With campaign tag', value: num(d.ordersMetaTagged), ok: d.ordersMetaTagged > 0 },
    { label: 'Matched to spend', value: num(d.ordersMatched), ok: d.ordersMatched > 0 },
  ];
  return (
    <ol style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
      {steps.map((st, i) => (
        <li key={st.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {i ? <span aria-hidden="true" style={faint}>→</span> : null}
          <span style={{ display: 'inline-flex', flexDirection: 'column', padding: '5px 9px', borderRadius: 8, border: '1px solid var(--ds-color-border)', background: st.ok ? 'transparent' : 'var(--ds-color-surface-soft)' }}>
            <span style={{ fontSize: 10.5, letterSpacing: '.04em', textTransform: 'uppercase', ...faint }}>{st.label}</span>
            <b style={{ fontSize: 13, color: st.ok ? 'var(--ds-color-text)' : 'var(--ds-color-warn-text, #b54708)' }}>{st.value}</b>
          </span>
        </li>
      ))}
    </ol>
  );
}
function NameList({ title, items, render }) {
  return (
    <div style={{ flex: '1 1 260px', minWidth: 0 }}>
      <b style={{ fontSize: 12.5 }}>{title}</b>
      {items.length ? (
        <ul style={{ margin: '4px 0 0', paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12.5 }}>
          {items.map((it) => <li key={it.name} style={{ overflowWrap: 'anywhere' }}>{render(it)}</li>)}
        </ul>
      ) : <span style={{ display: 'block', fontSize: 12.5, ...faint }}>None in this period.</span>}
    </div>
  );
}
function DiagnosisPanel({ diagnosis, showSpend }) {
  const [open, setOpen] = useState(null);
  if (!diagnosis || !diagnosis.length) return null;
  const allOk = diagnosis.every((d) => d.step === 'ok');
  return (
    <Panel title={allOk ? 'Orders match their ads' : 'Why orders don’t match'} subtitle="For each store: every step an order needs to be matched to Meta spend, counted on this period. The first step that shows 0 is what to fix.">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {diagnosis.map((d) => (
          <div key={d.brandId} style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingBottom: 12, borderBottom: '1px solid var(--ds-color-border)' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              <b style={{ fontSize: 14 }}>{d.brand}</b>
              <StatusPill tone={STEP_TONE[d.step] || 'needs'} size="sm">{d.step === 'ok' ? 'Matching' : 'Needs a fix'}</StatusPill>
            </div>
            <span style={{ fontSize: 13, overflowWrap: 'anywhere' }}>{d.message}</span>
            <Chain d={d} showSpend={showSpend} />
            {d.orders >= 10 && d.ordersLinked / d.orders < 0.5 ? (
              <span style={{ fontSize: 12.5, color: 'var(--ds-color-warn-text, #b54708)' }}>Only {num(d.ordersLinked)} of {num(d.orders)} orders are linked to the visit they came from — the rest have no known source and can’t be matched to any ad.</span>
            ) : null}
            {d.visitsFbclidUntagged > 0 ? (
              <span style={{ fontSize: 12.5, ...muted }}>{num(d.visitsFbclidUntagged)} visit{d.visitsFbclidUntagged === 1 ? '' : 's'} in this period came from a Meta ad click with no campaign tag — those ads still need the URL parameters.</span>
            ) : null}
            {(d.ourCampaigns.length || d.metaCampaigns.length) ? (
              <div>
                <button type="button" onClick={() => setOpen(open === d.brandId ? null : d.brandId)} aria-expanded={open === d.brandId}
                  style={{ border: 0, background: 'none', padding: 0, cursor: 'pointer', font: 'inherit', fontSize: 12.5, color: 'var(--ds-color-text-muted)', textDecoration: 'underline' }}>
                  {open === d.brandId ? 'Hide campaign names' : 'Compare campaign names'}
                </button>
                {open === d.brandId ? (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, marginTop: 8 }}>
                    <NameList title="In your order links (utm_campaign)" items={d.ourCampaigns}
                      render={(it) => <><b>{it.name}</b> <span style={muted}>· {num(it.orders)} order{it.orders === 1 ? '' : 's'}{it.matched ? ' · matched' : ' · no match'}</span></>} />
                    <NameList title="In Meta (campaigns with spend)" items={d.metaCampaigns}
                      render={(it) => <><b>{it.name}</b> <span style={muted}>{showSpend ? `· ${inr(it.spend)}` : ''}{it.matched ? ' · matched' : ' · no orders'}</span></>} />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </Panel>
  );
}

function GoogleCampaigns({ accounts, from, to, showStore, purchaseOnly }) {
  const [search, setSearch] = useState('');
  const rows = accounts.flatMap(({ account, brandId, campaigns }) =>
    campaigns.map(row => ({ ...row, id: `${brandId}:${row.id}`, store: account.name, currency: account.currency })))
    .sort((a, b) => a.currency.localeCompare(b.currency) || b.spend - a.spend);
  const term = search.trim().toLowerCase();
  const visible = rows.filter(row => [row.name, row.store].some(value => String(value || '').toLowerCase().includes(term)));
  const roas = (row) => row.spend > 0 ? row.conversionValue / row.spend : null;
  const columns = [
    { header: 'Campaign', accessor: 'name', cell: (row) => <b>{row.name}</b> },
    ...(showStore ? [{ header: 'Account', accessor: 'store' }] : []),
    { header: 'Status', accessor: 'status', cell: (row) => row.status?.toLowerCase() || '—' },
    { header: 'Spend', accessor: 'spend', align: 'right', cell: (row) => adMoney(row.spend, row.currency, true) },
    { header: 'Impressions', accessor: 'impressions', align: 'right', cell: (row) => num(row.impressions) },
    { header: 'Clicks', accessor: 'clicks', align: 'right', cell: (row) => num(row.clicks) },
    { header: purchaseOnly ? 'GA4 purchases' : 'Conversions', accessor: 'conversions', align: 'right', cell: (row) => num(row.conversions) },
    { header: 'Conversion value', accessor: 'conversionValue', align: 'right', cell: (row) => adMoney(row.conversionValue, row.currency, true) },
    { header: 'Google ROAS', accessor: 'roas', align: 'right', cell: (row) => xr(roas(row)) },
  ];
  const exportCampaigns = () => exportCsv(`ads_google_${from}_to_${to}.csv`, [
    { label: 'Account', value: (row) => row.store },
    ...columns.filter(column => column.accessor !== 'store').map(column => ({
      label: column.header, value: (row) => column.accessor === 'roas' ? roas(row) : row[column.accessor],
    })),
    { label: 'Currency', value: (row) => row.currency },
  ], visible);

  return <Panel title="Google Ads campaigns" subtitle={purchaseOnly ? "Purchases and ROAS use the Primary GA4 purchase action." : "Conversions and ROAS use the actions configured in Google Ads."} className={styles.campaigns}>
    <div className={styles.tableControls}>
      <div className={styles.search}>
        <Input label="Search Google Ads campaigns" type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
      </div>
      <Button variant="secondary" onClick={exportCampaigns} disabled={!visible.length}>Export CSV</Button>
    </div>
    <Table columns={columns} data={visible} cardOnMobile size="sm"
      emptyMessage={term ? 'No results for this search.' : 'No Google Ads campaigns in this period.'} />
  </Panel>;
}

export default function AdsReport() {
  const qc = useQueryClient();
  const [from, setFrom] = useReportState('from', shiftDay(istDate(), -29));
  const [to, setTo] = useReportState('to', istDate());
  const [brandId, setBrandId] = useReportState('brandId', '');
  const [path, setPath] = useState([]); // [{ campaign, brandId }, { adset }]
  const [section, setSection] = useState('overview');
  const [platform, setPlatform] = useState('all');
  const [googleMode, setGoogleMode] = useState('all');
  const purchaseOnly = googleMode === 'ga4-purchase';
  const showMeta = platform !== 'google';
  const showGoogle = platform !== 'meta';
  const [metrics, setMetrics] = useState('sales');
  const [search, setSearch] = useState('');
  const { data: brands } = useQuery({
    queryKey: ['ads-report-brands'],
    queryFn: () => brandService.getAllBrands(true),
    staleTime: 60 * 1000,
  });
  const brandList = brands?.success ? brands.data || [] : [];
  const scope = section === 'campaigns' ? path : [];
  const level = scope.length === 0 ? 'campaign' : scope.length === 1 ? 'adset' : 'ad';
  const hasRange = !!(from && to && from <= to);
  const params = {
    startDate: from, endDate: to, brandId: brandId || undefined, level,
    campaign: scope[0]?.campaign, scopeBrandId: scope[0]?.brandId, adset: scope[1]?.adset,
  };
  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ['reports', 'ads', params],
    queryFn: () => reportPagesService.get('ads', params),
    enabled: hasRange && showMeta && section !== 'connection',
    staleTime: 60 * 1000,
  });

  const google = useQuery({
    queryKey: ['reports', 'google-ads', brandId, from, to, googleMode],
    queryFn: () => googleAdsReportService.get(brandId || undefined, from, to, googleMode),
    enabled: hasRange && showGoogle && ['overview', 'campaigns'].includes(section),
    staleTime: 60 * 1000,
    retry: false,
  });
  const googleAccounts = google.data?.accounts || (google.data?.account ? [{ ...google.data, brandId }] : []);
  const googleTotals = googleAccounts.reduce((total, item) => {
    for (const key of Object.keys(total)) total[key] += Number(item.totals[key]) || 0;
    return total;
  }, { spend: 0, impressions: 0, clicks: 0, conversions: 0, conversionValue: 0 });
  const googleCurrencies = [...new Set(googleAccounts.map(({ account }) => account.currency))];
  const googleAvailable = googleAccounts.length > 0;
  const googleSpend = googleCurrencies.length === 1 ? adMoney(googleTotals.spend, googleCurrencies[0], true) : '—';

  const rows = useMemo(() => (data?.rows || []).map((r) => ({ ...r, id: r.key })), [data]);
  const term = search.trim().toLowerCase();
  const visibleRows = term ? rows.filter((row) => [row.name, row.brand].some((value) => String(value || '').toLowerCase().includes(term))) : rows;
  const k = data?.kpis || {};
  const canSeeCost = !!data?.canSeeCost;
  const allStores = !brandId;
  const first = isLoading && !data;
  const selectedBrand = brandList.find((brand) => String(brand.id) === String(brandId));
  const brandName = selectedBrand?.display_name || selectedBrand?.name || (brandId ? 'Store' : 'All brands');
  const foreign = (data?.currencies || []).filter((c) => c !== 'INR');
  const comparable = foreign.length === 0;
  const formatSpend = (value) => data?.currencies?.length > 1 ? '—' : adMoney(value, foreign[0]);

  const goTo = (nextPath) => { setPath(nextPath); setSearch(''); };
  const drill = (r) => {
    if (level === 'campaign') goTo([{ campaign: r.campaign, brandId: r.brandId, label: r.campaign }]);
    else if (level === 'adset') goTo([scope[0], { adset: r.adset ?? '', label: r.adset || '(no ad set name)' }]);
  };

  const nameColumn = {
      header: LEVEL_TXT[level], accessor: 'name', align: 'left',
      cell: (r) => (
        <div className={styles.rowName}>
          {level === 'ad' ? <b>{r.name || '(no name)'}</b>
            : <button type="button" className={styles.drill} onClick={() => drill(r)}
                aria-label={`Open ${r.name || LEVEL_TXT[level]} ${level === 'campaign' ? 'ad sets' : 'ads'}`}>
                {r.name || '(no name)'} <span aria-hidden="true">›</span>
              </button>}
          <span style={{ display: 'block', fontSize: 11.5, ...faint }}>
            {[allStores ? r.brand : null, level === 'ad' ? null : `${num(r.ads)} ad${r.ads === 1 ? '' : 's'}`].filter(Boolean).join(' · ')}
          </span>
          {level === 'campaign' && !r.tracked && r.spend > 0
            ? <StatusPill tone="needs" size="sm" style={{ marginTop: 4 }}>No tracking tags</StatusPill> : null}
        </div>
      ),
  };
  const spendColumn = { header: 'Spend', accessor: 'spend', align: 'right', cell: (r) => <span style={tabular}>{adMoney(r.spend, r.currency)}</span> };
  const salesColumns = [
    nameColumn,
    spendColumn,
    { header: 'Our orders', accessor: 'orders', align: 'right', cell: (r) => <span style={tabular}>{num(r.orders)}</span> },
    { header: 'Cost / order', accessor: 'costPerOrder', align: 'right', cell: (r) => <span style={tabular}>{adMoney(r.costPerOrder, r.currency)}</span> },
    { header: 'Delivered sales', accessor: 'deliveredNet', align: 'right', cell: (r) => <span style={tabular} title={`${num(r.delivered)} delivered orders`}>{inr(r.deliveredNet)}</span> },
    {
      header: 'ROAS', accessor: 'roas', align: 'right',
      cell: (r) => (r.roas == null || (r.currency && r.currency !== 'INR') ? <span style={faint}>—</span>
        : <StatusPill tone={roasTone(r.roas)} size="sm" style={{ whiteSpace: 'nowrap' }} title={`Meta says ${xr(r.metaRoas)}`}>{xr(r.roas)}</StatusPill>),
    },
    { header: 'RTO', accessor: 'rtoPct', align: 'right', cell: (r) => <span style={tabular}>{pc(r.rtoPct)}</span> },
  ];
  const trafficColumns = [
    nameColumn,
    spendColumn,
    { header: 'Impressions', accessor: 'impressions', align: 'right', cell: (r) => <span style={tabular}>{num(r.impressions)}</span> },
    { header: 'Link clicks', accessor: 'clicks', align: 'right', cell: (r) => <span style={tabular}>{num(r.clicks)}</span> },
    { header: 'CTR', accessor: 'ctr', align: 'right', cell: (r) => <span style={tabular}>{pc(r.ctr)}</span> },
    { header: 'CPC', accessor: 'cpc', align: 'right', cell: (r) => <span style={tabular}>{adMoney(r.cpc, r.currency, true)}</span> },
    { header: 'Meta purchases', accessor: 'metaPurchases', align: 'right', cell: (r) => <span style={tabular}>{num(Math.round(r.metaPurchases))}</span> },
  ];

  const doExport = () => exportCsv(`ads_${level}_${brandName.replace(/\W+/g, '-').toLowerCase()}_${from}_to_${to}.csv`, [
    { label: 'Store', value: (r) => r.brand },
    { label: 'Campaign', value: (r) => r.campaign },
    ...(level !== 'campaign' ? [{ label: 'Ad set', value: (r) => r.adset }] : []),
    ...(level === 'ad' ? [{ label: 'Ad', value: (r) => r.ad }] : []),
    { label: 'Spend', value: (r) => r.spend },
    { label: 'Spend currency', value: (r) => r.currency || 'INR' },
    { label: 'Impressions', value: (r) => r.impressions },
    { label: 'Link clicks', value: (r) => r.clicks },
    { label: 'CTR %', value: (r) => r.ctr ?? '' },
    { label: 'CPC', value: (r) => r.cpc ?? '' },
    { label: 'Our orders', value: (r) => r.orders },
    { label: 'Cost per order', value: (r) => r.costPerOrder ?? '' },
    { label: 'Delivered orders', value: (r) => r.delivered },
    { label: 'Delivered net sales', value: (r) => r.deliveredNet },
    { label: 'ROAS (delivered net / spend)', value: (r) => !r.currency || r.currency === 'INR' ? r.roas ?? '' : '' },
    { label: 'RTO %', value: (r) => r.rtoPct ?? '' },
    { label: 'Return %', value: (r) => r.returnPct ?? '' },
    { label: 'Meta purchases', value: (r) => r.metaPurchases },
    { label: 'Meta purchase value', value: (r) => r.metaPurchaseValue },
    { label: 'Meta ROAS', value: (r) => r.metaRoas ?? '' },
    ...(canSeeCost ? [
      { label: 'Cost of goods kept', value: (r) => r.cogs },
      { label: 'Profit after ads (before GST, shipping, fees)', value: (r) => !r.currency || r.currency === 'INR' ? r.profitAfterAds : '' },
    ] : []),
    { label: 'From', value: () => from },
    { label: 'To', value: () => to },
  ], visibleRows);

  const untagged = data?.gaps?.untagged || [];
  const noSpend = data?.gaps?.noSpend || [];
  const crumbs = [{ label: 'All campaigns' }, ...scope];

  const emptyMessage = !data?.hasSpendData
    ? 'No Meta spend in this period. Use Connection to check accounts and sync.'
    : term ? 'No results for this search.' : 'No activity in this period.';
  const trackingCount = untagged.length + noSpend.length;
  const purchaseDifference = k.metaOverCountPct == null ? 'No matched orders to compare'
    : k.metaOverCountPct === 0 ? 'Same purchase count'
    : `Meta counts ${pc(Math.abs(k.metaOverCountPct))} ${k.metaOverCountPct > 0 ? 'more' : 'fewer'}`;
  const summary = first ? <SkeletonKpis count={5} label="Loading ad spend…" /> : data ? (
    <div className={styles.summary} aria-busy={isFetching || undefined}>
      <StatGrid>
        <StatTile label="Ad spend" value={formatSpend(k.spend)} sub={`${num(k.impressions)} impressions · ${num(k.clicks)} link clicks`} />
        <StatTile label="Our orders" value={num(k.orders)} sub={k.costPerOrder == null ? 'No matched orders' : `${formatSpend(k.costPerOrder)} per order`} />
        <StatTile label="Delivered ROAS" value={comparable ? xr(k.roas) : '—'} tone={comparable ? roasTone(k.roas) : undefined}
          sub={`${inr(k.deliveredNet)} delivered sales · Meta ${data.currencies?.length > 1 ? '—' : xr(k.metaRoas)}`} />
        <StatTile label="Meta purchases vs ours" value={`${num(Math.round(k.metaPurchases || 0))} vs ${num(k.orders)}`} sub={purchaseDifference} />
        <StatTile label="Spend with no orders" value={formatSpend(k.spendNoOrders)} tone={k.spendNoOrders > 0 ? 'needs' : undefined}
          sub={`${num(k.rowsNoOrders)} ${LEVEL_TXT[level].toLowerCase()}${k.rowsNoOrders === 1 ? '' : 's'} with spend and no order`} />
        {canSeeCost ? <StatTile label="Profit after ads" value={comparable ? inr(k.profitAfterAds) : '—'}
          tone={comparable ? ((k.profitAfterAds || 0) < 0 ? 'problem' : 'done') : undefined} sub="Delivered sales − cost of goods − spend" /> : null}
      </StatGrid>
    </div>
  ) : null;
  const chart = first ? <Skeleton w="100%" h={170} r={10} /> : comparable
    ? <DailyBars daily={data?.daily} />
    : <p className={styles.notice}>Available when the selected accounts report spend in INR.</p>;

  return (
    <div className={`dashboard-sections obz-rep ${styles.page}`}>
      <PageHeader title="Ads" subtitle={`Advertising performance · ${brandName}`} />

      <div className={styles.toolbar}>
        <div className={styles.filters}>
          <Select label="Brand" value={brandId || ''} onChange={(value) => { setBrandId(String(value)); goTo([]); }}
            options={[{ value: '', label: 'All brands' }, ...brandList.map((b) => ({ value: String(b.id), label: b.display_name || b.name }))]} />
          <DateRangePicker label="Date range" inline showIcon={false} className={styles.dateFilter} startDate={from} endDate={to}
            onStartChange={setFrom} onEndChange={setTo} maxDate={istDate()} />
          <Select label="Platform" value={platform} onChange={(value) => {
            setPlatform(value);
            goTo([]);
            if (value === 'google' && section === 'tracking') setSection('overview');
          }} options={[
            { value: 'all', label: 'All platforms' }, { value: 'meta', label: 'Meta' }, { value: 'google', label: 'Google Ads' },
          ]} />
        </div>
        {showMeta && data?.sync?.lastSyncedAt && section !== 'connection'
          ? <span className={styles.sync}>Last Meta sync {when(data.sync.lastSyncedAt)} IST</span> : null}
      </div>

      <FilterChips ariaLabel="Ads report sections" value={section} onChange={setSection} controls="ads-report-section"
        items={SECTIONS.filter((item) => showMeta || item.value !== 'tracking').map((item) => item.value === 'tracking' && trackingCount > 0 ? { ...item, count: trackingCount } : item)} />

      <div id="ads-report-section" role="tabpanel" aria-label={SECTIONS.find((item) => item.value === section)?.label} className={styles.section}>
        {section === 'connection' ? <>
          {showMeta ? <ConnectionPanel onSynced={() => qc.invalidateQueries({ queryKey: ['reports', 'ads'] })} /> : null}
          {showGoogle ? <Panel title="Google Ads connection">
            <p className={styles.notice}>Manage the shared service account in Brands → General · all stores. Set and check each advertiser’s Customer ID in its Tracking tab.</p>
          </Panel> : null}
        </> : !hasRange ? <Panel title="Select a date range" subtitle="Choose a start date and an end date to load the report." /> : <>
          {platform === 'all' && section === 'overview' ? <Panel title="Platform performance">
            <Table size="sm" cardOnMobile sortable={false} columns={[
              { header: 'Platform', accessor: 'name' },
              { header: 'Spend', accessor: 'spend', align: 'right' },
              { header: 'Impressions', accessor: 'impressions', align: 'right' },
              { header: 'Clicks', accessor: 'clicks', align: 'right' },
            ]} data={[
              { id: 'meta', name: 'Meta', spend: data ? formatSpend(k.spend) : '—',
                impressions: data ? num(k.impressions) : '—', clicks: data ? num(k.clicks) : '—' },
              { id: 'google', name: 'Google Ads', spend: googleSpend,
                impressions: googleAvailable ? num(googleTotals.impressions) : '—', clicks: googleAvailable ? num(googleTotals.clicks) : '—' },
            ]} loading={!data && !google.data && (first || google.isLoading)} />
          </Panel> : null}
          {showMeta && error ? <Panel title="Meta report unavailable"><ErrorState message={error.response?.data?.message || error.message || 'Could not load Meta ads'} onRetry={() => refetch()} /></Panel> : null}
          {showMeta && !error ? <>
            {foreign.length ? <p className={styles.notice} role="note">Spend includes {foreign.join(', ')}. Totals across currencies and comparisons with INR sales are unavailable.</p> : null}

            {section === 'overview' ? <>
              {platform === 'all' ? <h2 className={styles.platformHeading}>Meta</h2> : null}
              {summary}
              <Panel title="Spend and delivered sales" subtitle="Spend by Meta reporting day. Sales by the date the order was placed.">
                {chart}
              </Panel>
              <details className="rep-notes">
                <summary>How Ads figures are calculated</summary>
                <ul style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, ...muted }}>
                  <li><b>Spend</b>, impressions, link clicks and <b>Meta purchases</b> come from Meta, by the day in your ad account’s time zone. They are synced every 3 hours; Meta keeps revising the last few days.</li>
                  <li><b>Our orders</b> are orders placed in this period (cancelled left out) whose visit came from a Meta link carrying this campaign / ad set / ad name, in the same store. Names are matched ignoring capital letters, extra spaces and link encoding.</li>
                  <li><b>ROAS after RTO</b> = delivered sales ÷ spend. Delivered sales are what reached the customer, minus refunds — orders the courier brought back (RTO) bring in nothing, so this is usually lower than Meta’s own ROAS, which counts every purchase the pixel saw.</li>
                  <li><b>ROAS colours</b>: red under 1× (the ads cost more than they brought in), amber 1–2×, green over 2×. <b>RTO</b> = RTO ÷ (delivered + RTO), same rule as the Overview.</li>
                  <li><b>Meta purchases vs ours</b>: Meta also counts purchases after a view or a click days earlier, and cancelled or undelivered ones, so it usually reports more.</li>
                  {canSeeCost ? <li><b>Profit after ads</b> = delivered sales − cost price of the goods kept − spend. It is before GST, shipping and payment fees; Revenue &amp; Profit has the full picture and now uses this real spend.</li> : null}
                  <li>Orders from ads that don’t carry the URL parameters can’t be matched — they are listed under <b>Needs tracking tags</b>.</li>
                </ul>
              </details>
            </> : null}

            {section === 'campaigns' ? <>
              {scope.length ? summary : null}
              <Panel title={level === 'campaign' ? 'Meta campaign performance' : level === 'adset' ? 'Meta ad set performance' : 'Meta ad performance'} className={styles.campaigns}>
                <nav aria-label="Campaign breakdown" className={styles.breadcrumbs}>
                  {crumbs.map((crumb, index) => (
                    <span key={index}>
                      {index ? <span aria-hidden="true">›</span> : null}
                      {index < crumbs.length - 1
                        ? <button type="button" className={styles.drill} onClick={() => goTo(scope.slice(0, index))}>{crumb.label}</button>
                        : <span aria-current="page">{crumb.label}</span>}
                    </span>
                  ))}
                </nav>
                <div className={styles.tableControls}>
                  <div className={styles.search}>
                    <Input label={`Search ${LEVEL_TXT[level].toLowerCase()}s`} type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
                  </div>
                  <Select label="Metrics" value={metrics} onChange={setMetrics}
                    options={[{ value: 'sales', label: 'Sales' }, { value: 'traffic', label: 'Traffic' }]} />
                  <Button variant="secondary" onClick={doExport} disabled={!visibleRows.length || first}>Export CSV</Button>
                </div>
                <Table
                  columns={metrics === 'sales' ? salesColumns : trafficColumns}
                  data={visibleRows}
                  loading={first}
                  cardOnMobile
                  size="sm"
                  emptyMessage={emptyMessage}
                />
              </Panel>
              {scope.length ? <Panel title="Spend and delivered sales" subtitle={scope.map((item) => item.label).join(' › ')}>
                {chart}
              </Panel> : null}
            </> : null}

            {section === 'tracking' ? <>
              <Panel title="Needs tracking tags" subtitle="Spend and orders that can’t be joined up yet.">
                {first ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}><Skeleton w="70%" h={12} /><Skeleton w="90%" h={12} /><Skeleton w="60%" h={12} /></div>
                ) : !untagged.length && !noSpend.length ? (
                  <span style={{ fontSize: 13, color: 'var(--ds-color-success-text, #067647)' }}>{data?.hasSpendData ? 'No unmatched campaigns or orders in this period.' : 'Sync Meta spend to check campaign tracking.'}</span>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                    {untagged.length ? (
                      <div>
                        <b style={{ fontSize: 13 }}>Ads without tracking tags — add the URL parameters</b>
                        <ul style={{ margin: '6px 0 0', paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
                          {untagged.slice(0, 12).map((g) => (
                            <li key={`${g.brandId}:${g.campaign}`}><b>{g.campaign}</b> <span style={muted}>· {g.brand}{comparable ? ` · ${inr(g.spend)} spent` : ''} · No visits with this campaign name</span></li>
                          ))}
                        </ul>
                        <div style={{ marginTop: 8, fontSize: 12.5, ...muted }}>
                          In Ads Manager → each ad → Tracking → URL parameters, paste:
                          <code style={{ display: 'block', marginTop: 4, padding: '6px 8px', borderRadius: 8, background: 'var(--ds-color-surface-soft)', fontSize: 11.5, overflowWrap: 'anywhere', color: 'var(--ds-color-text)' }}>{URL_PARAMS}</code>
                        </div>
                      </div>
                    ) : null}
                    {noSpend.length ? (
                      <div>
                        <b style={{ fontSize: 13 }}>Meta orders with no spend under that name</b>
                        <ul style={{ margin: '6px 0 0', paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
                          {noSpend.slice(0, 12).map((g) => (
                            <li key={`${g.brandId}:${g.campaign}`}>
                              <b>{g.campaign || '(no campaign)'}</b> <span style={muted}>· {g.brand} · {num(g.orders)} order{g.orders === 1 ? '' : 's'}, {inr(g.deliveredNet)} delivered</span>
                              <span style={{ display: 'block', fontSize: 12, ...faint }}>{GAP_REASON[g.reason] || ''}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>
                )}
              </Panel>
              {data?.diagnosis ? <DiagnosisPanel diagnosis={data.diagnosis} showSpend={comparable} /> : null}
            </> : null}
          </> : null}
          {showGoogle && ['overview', 'campaigns'].includes(section) ? <>
            <Select label="Google conversion metric" value={googleMode} onChange={setGoogleMode} options={[
              { value: 'all', label: 'Configured conversions' }, { value: 'ga4-purchase', label: 'GA4 purchases' },
            ]} />
            {google.data?.deliveredOrders != null && <StatTile label="Orders placed in this range and since delivered (all channels)" value={num(google.data.deliveredOrders)} />}
            {google.isLoading ? <SkeletonKpis count={4} label="Loading Google Ads…" /> : null}
            {google.error ? <Panel title="Google Ads report unavailable"><ErrorState message={google.error.response?.data?.message || google.error.message} onRetry={() => google.refetch()} /></Panel> : null}
            {google.data?.unavailable?.length ? <Panel title="Some Google Ads accounts are unavailable" actions={<Button variant="secondary" size="sm" disabled={google.isFetching} onClick={() => google.refetch()}>Retry</Button>}>
              <ul className={styles.notice}>{google.data.unavailable.map(({ brandId: id, error: message }) => {
                const brand = brandList.find((item) => String(item.id) === String(id));
                return <li key={id}><b>{brand?.display_name || brand?.name || `Store ${id}`}</b> · {message}</li>;
              })}</ul>
            </Panel> : null}
            {google.data && !googleAvailable && !google.data.unavailable?.length ? <Panel title="No Google Ads accounts configured" subtitle="Add the advertiser’s Customer ID in Brands → Tracking." /> : null}
            {googleAvailable && section === 'overview' ? <Panel title="Google Ads" subtitle={googleCurrencies.length > 1 ? 'Spend and ROAS are shown by currency in Campaigns.' : 'Conversion value and ROAS are reported by Google Ads.'}>
              <StatGrid>
                <StatTile label="Ad spend" value={googleSpend} />
                <StatTile label="Impressions" value={num(googleTotals.impressions)} />
                <StatTile label="Clicks" value={num(googleTotals.clicks)} />
                <StatTile label={purchaseOnly ? "GA4 purchases" : "Conversions"} value={num(googleTotals.conversions)} />
                <StatTile label="Google ROAS" value={googleCurrencies.length === 1 && googleTotals.spend > 0 ? xr(googleTotals.conversionValue / googleTotals.spend) : '—'} />
              </StatGrid>
            </Panel> : null}
            {googleAvailable && section === 'campaigns' ? <GoogleCampaigns accounts={googleAccounts} from={from} to={to} showStore={allStores} purchaseOnly={purchaseOnly} /> : null}
          </> : null}
        </>}
      </div>
    </div>
  );
}
