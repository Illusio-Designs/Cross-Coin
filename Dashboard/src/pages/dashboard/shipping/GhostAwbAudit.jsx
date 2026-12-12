import { useState } from 'react';
import { PageHeader, Panel, ResponsiveTable, StatGrid, StatTile } from '../../../components/Dashboard/primitives';
import FileChooser from '../../../components/ui/FileChooser';
import Pagination from '../../../components/ui/Pagination';
import StatusPill from '../../../components/ui/StatusPill';
import { Button } from '../../../components/base/buttons/button';
import { adminApi } from '../../../services';

const PAGE_SIZE = 50;

const CATEGORIES = {
  ghost_awb: { label: 'Ghost AWB', tone: 'problem' },
  not_in_system: { label: 'Order not found', tone: 'needs' },
  missing_awb: { label: 'Missing AWB', tone: 'needs' },
  matched_ok: { label: 'Matched', tone: 'done' },
};

const COLUMNS = [
  { key: 'order_number', label: 'Order and finding', render: row => (
    <div>
      <strong>{row.order_number}</strong>
      <div><StatusPill tone={CATEGORIES[row.category].tone}>{CATEGORIES[row.category].label}</StatusPill></div>
      {row.duplicate_booking && <StatusPill tone="needs">Possible duplicate</StatusPill>}
    </div>
  ) },
  { key: 'csv_awb', label: 'iThink CSV AWB', render: row => (
    <div>{row.csv_awb || '—'}{row.csv_courier && <div>{row.csv_courier}</div>}</div>
  ) },
  { key: 'db_awb', label: 'Saved AWB', render: row => row.db_awb || '—' },
  { key: 'db_status', label: 'Order status', render: row => row.db_status || '—' },
  { key: 'action_needed', label: 'Review', render: row => row.action_needed || '—' },
];

export default function GhostAwbAudit() {
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(1);

  const selectFilter = value => {
    setFilter(value);
    setPage(1);
  };

  async function run(mode) {
    if (!file || busy) return;
    setBusy(mode);
    setError('');
    if (mode === 'audit') setResult(null);
    try {
      const form = new FormData();
      form.append('file', file);
      const { data } = await adminApi.post(`/api/admin/ghost-awb/${mode}`, form,
        mode === 'export' ? { responseType: 'blob' } : {});
      if (mode === 'audit') {
        selectFilter('all');
        setResult(data);
      } else {
        const url = URL.createObjectURL(data);
        const link = document.createElement('a');
        link.href = url;
        link.download = `ghost-awb-audit-${new Date().toISOString().slice(0, 10)}.csv`;
        link.click();
        URL.revokeObjectURL(url);
      }
    } catch (requestError) {
      setError(requestError.response?.data?.message || (mode === 'audit' ? 'Could not run the audit.' : 'Could not export the audit.'));
    } finally {
      setBusy(null);
    }
  }

  const rows = (result?.rows || []).filter(row => filter === 'all'
    || (filter === 'duplicate_orders' ? row.duplicate_booking : row.category === filter));

  const totalPages = Math.ceil(rows.length / PAGE_SIZE);

  return (
    <>
      <PageHeader
        title="Ghost AWB Audit"
        description="Compare an iThink order report CSV with the AWBs saved in OBZUS."
        info="Repeated product rows count once per order and AWB. Possible duplicates are orders with multiple distinct AWBs in the report or database. Review those AWBs in iThink before cancelling or rebooking."
      />
      <Panel title="iThink order report" subtitle={file?.name || 'Choose a CSV exported from iThink.'}
        actions={
          <>
            <FileChooser accept=".csv,text/csv,application/csv" disabled={!!busy}
              onFiles={files => { setFile(files[0] || null); setResult(null); setError(''); }}>
              Choose CSV
            </FileChooser>
            <Button onClick={() => run('audit')} disabled={!file || !!busy}>
              {busy === 'audit' ? 'Running audit…' : 'Run audit'}
            </Button>
            {result && (
              <Button variant="secondary" onClick={() => run('export')} disabled={!!busy}>
                {busy === 'export' ? 'Preparing CSV…' : 'Download CSV'}
              </Button>
            )}
          </>
        }
      />
      {error && <p role="alert">{error}</p>}
      {result && (
        <>
          <StatGrid>
            <StatTile label="Orders checked" value={result.summary.orders} selected={filter === 'all'} onClick={() => selectFilter('all')} />
            <StatTile label="Possible duplicate orders" value={result.summary.duplicate_orders} tone="needs"
              selected={filter === 'duplicate_orders'} onClick={() => selectFilter('duplicate_orders')} />
            {Object.entries(CATEGORIES).map(([key, { label, tone }]) => (
              <StatTile key={key} label={label} value={result.summary[key]} tone={tone}
                selected={filter === key} onClick={() => selectFilter(key)} />
            ))}
          </StatGrid>
          <Panel title="Audit results" subtitle={`${rows.length} of ${result.summary.total} AWB records`} flush>
            <ResponsiveTable columns={COLUMNS} data={rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)}
              rowKey={row => `${row.order_number}/${row.csv_awb}`}
              emptyMessage="No records match this filter" />
            {totalPages > 1 && <Pagination currentPage={page} totalPages={totalPages} onPageChange={setPage} />}
          </Panel>
        </>
      )}
    </>
  );
}
