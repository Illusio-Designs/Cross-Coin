import { useState, useRef } from 'react';
import { PageHeader } from '../../../components/Dashboard/primitives';
import FileChooser from '../../../components/ui/FileChooser';
import { Button } from '../../../components/base/buttons/button';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'https://api.crosscoin.in';

const CATEGORY_LABEL = {
  ghost_awb:     '👻 Ghost AWB',
  not_in_system: '❓ Not in System',
  missing_awb:   '📭 Missing AWB',
  matched_ok:    '✅ Matched',
};

const CATEGORY_COLOR = {
  ghost_awb:     '#7f1d1d',
  not_in_system: '#78350f',
  missing_awb:   '#1e3a5f',
  matched_ok:    '#14532d',
};

const CATEGORY_TEXT = {
  ghost_awb:     '#fca5a5',
  not_in_system: '#fde68a',
  missing_awb:   '#93c5fd',
  matched_ok:    '#86efac',
};

export default function GhostAwbAudit() {
  const [file, setFile]       = useState(null);
  const [loading, setLoading] = useState(false);
  const [result, setResult]   = useState(null);
  const [error, setError]     = useState('');
  const [filter, setFilter]   = useState('all');

  const token = typeof window !== 'undefined' ? localStorage.getItem('token') : '';

  async function runAudit() {
    if (!file) return;
    setLoading(true);
    setError('');
    setResult(null);
    try {
      const form = new FormData();
      form.append('file', file);
      const res = await fetch(`${API_URL}/api/admin/ghost-awb/audit`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || 'Audit failed');
      setResult(data);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  async function downloadCsv() {
    if (!file) return;
    setLoading(true);
    setError('');
    try {
      const form = new FormData();
      form.append('file', file);
      const res = await fetch(`${API_URL}/api/admin/ghost-awb/export`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form,
      });
      if (!res.ok) throw new Error('Export failed');
      const blob = await res.blob();
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement('a');
      a.href     = url;
      a.download = `ghost-awb-audit-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  const rows = result
    ? (filter === 'all' ? result.rows : result.rows.filter(r => r.category === filter))
    : [];

  return (
    <div style={{ padding: '24px', maxWidth: '1400px', margin: '0 auto' }}>
      <PageHeader
        title="Ghost AWB Audit"
        description="Upload an iThink order report CSV. The tool matches each AWB against your orders and finds ghost bookings, mismatches, and missing AWBs."
      />

      {/* Upload card */}
      <div style={{
        background: 'var(--bg-secondary, #1e293b)',
        borderRadius: '12px',
        padding: '20px 24px',
        marginBottom: '24px',
        display: 'flex',
        alignItems: 'center',
        gap: '16px',
        flexWrap: 'wrap',
      }}>
        <div style={{ flex: 1, minWidth: '200px' }}>
          <div style={{ fontSize: '13px', fontWeight: 600, marginBottom: '6px' }}>
            iThink Order Report CSV
          </div>
          <div style={{ fontSize: '12px', opacity: 0.6 }}>
            {file ? `📄 ${file.name} (${(file.size / 1024).toFixed(1)} KB)` : 'No file chosen'}
          </div>
        </div>

        <FileChooser
          accept=".csv,text/csv,application/csv"
          onFiles={(files) => { setFile(files[0] || null); setResult(null); setError(''); }}
          disabled={loading}
        >
          Choose CSV
        </FileChooser>

        <Button
          onClick={runAudit}
          disabled={!file || loading}
          busy={loading}
        >
          {loading ? 'Analysing…' : 'Run Audit'}
        </Button>

        {result && (
          <Button
            onClick={downloadCsv}
            disabled={loading}
            variant="secondary"
          >
            ⬇ Download CSV
          </Button>
        )}
      </div>

      {error && (
        <div style={{
          background: '#7f1d1d', color: '#fca5a5', borderRadius: '8px',
          padding: '12px 16px', marginBottom: '20px', fontSize: '13px',
        }}>
          {error}
        </div>
      )}

      {/* Summary tiles */}
      {result && (
        <>
          <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '20px' }}>
            {[
              { key: 'all',           label: 'Total Orders',     count: result.summary.total,         bg: '#1e293b', fg: '#e2e8f0' },
              { key: 'ghost_awb',     label: '👻 Ghost AWB',     count: result.summary.ghost_awb,     bg: CATEGORY_COLOR.ghost_awb,     fg: CATEGORY_TEXT.ghost_awb },
              { key: 'not_in_system', label: '❓ Not in System', count: result.summary.not_in_system, bg: CATEGORY_COLOR.not_in_system, fg: CATEGORY_TEXT.not_in_system },
              { key: 'matched_ok',    label: '✅ Matched OK',    count: result.summary.matched_ok,    bg: CATEGORY_COLOR.matched_ok,    fg: CATEGORY_TEXT.matched_ok },
            ].map(({ key, label, count, bg, fg }) => (
              <button
                key={key}
                onClick={() => setFilter(key)}
                style={{
                  background:    bg,
                  color:         fg,
                  border:        filter === key ? `2px solid ${fg}` : '2px solid transparent',
                  borderRadius:  '10px',
                  padding:       '12px 20px',
                  cursor:        'pointer',
                  textAlign:     'left',
                  minWidth:      '140px',
                }}
              >
                <div style={{ fontSize: '24px', fontWeight: 700 }}>{count}</div>
                <div style={{ fontSize: '11px', opacity: 0.85, marginTop: '2px' }}>{label}</div>
              </button>
            ))}
          </div>

          {/* Results table */}
          <div style={{ overflowX: 'auto', borderRadius: '10px', border: '1px solid rgba(255,255,255,0.08)' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
              <thead>
                <tr style={{ background: 'rgba(255,255,255,0.05)', textAlign: 'left' }}>
                  {['Category','Order Number','CSV AWB','CSV Courier','CSV Status','DB AWB','DB Status','Customer','Phone','Total','Action Needed'].map(h => (
                    <th key={h} style={{ padding: '10px 12px', fontWeight: 600, opacity: 0.6, whiteSpace: 'nowrap', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={11} style={{ padding: '32px', textAlign: 'center', opacity: 0.5 }}>
                      No rows in this category
                    </td>
                  </tr>
                )}
                {rows.map((r, i) => (
                  <tr key={i} style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                    <td style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>
                      <span style={{
                        display: 'inline-block',
                        padding: '2px 8px',
                        borderRadius: '999px',
                        fontSize: '10px',
                        fontWeight: 600,
                        background: CATEGORY_COLOR[r.category] || '#1e293b',
                        color:      CATEGORY_TEXT[r.category]  || '#e2e8f0',
                      }}>
                        {CATEGORY_LABEL[r.category] || r.category}
                      </span>
                    </td>
                    <td style={{ padding: '8px 12px', fontFamily: 'monospace', whiteSpace: 'nowrap' }}>{r.order_number}</td>
                    <td style={{ padding: '8px 12px', fontFamily: 'monospace', whiteSpace: 'nowrap', opacity: r.csv_awb ? 1 : 0.4 }}>
                      {r.csv_awb || '—'}
                    </td>
                    <td style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>{r.csv_courier || '—'}</td>
                    <td style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>{r.csv_status || '—'}</td>
                    <td style={{ padding: '8px 12px', fontFamily: 'monospace', whiteSpace: 'nowrap', opacity: r.db_awb ? 1 : 0.4 }}>
                      {r.db_awb || '—'}
                    </td>
                    <td style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>{r.db_status || '—'}</td>
                    <td style={{ padding: '8px 12px' }}>{r.customer_name || '—'}</td>
                    <td style={{ padding: '8px 12px', fontFamily: 'monospace', whiteSpace: 'nowrap' }}>{r.customer_phone || '—'}</td>
                    <td style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>₹{r.order_total || '—'}</td>
                    <td style={{ padding: '8px 12px', maxWidth: '320px', fontSize: '11px', opacity: 0.8 }}>
                      {r.action_needed || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div style={{ marginTop: '12px', fontSize: '11px', opacity: 0.4 }}>
            Showing {rows.length} of {result.rows.length} rows
            {filter !== 'all' && ` (filtered: ${CATEGORY_LABEL[filter] || filter})`}
          </div>
        </>
      )}
    </div>
  );
}
