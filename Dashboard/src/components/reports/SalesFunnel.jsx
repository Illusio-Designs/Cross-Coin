const countFormat = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
const shareFormat = new Intl.NumberFormat('en-IN', { style: 'percent', maximumFractionDigits: 1 });

export default function SalesFunnel({ stages, label = 'Conversion stages', emptyMessage = 'No tracked visits in this period.' }) {
  const counts = stages.map(({ value }) => {
    const count = Number(value);
    return Number.isFinite(count) ? Math.max(0, count) : 0;
  });
  const peak = Math.max(0, ...counts);
  const baseline = counts[0];
  if (!peak) return <p className="tr2-empty">{emptyMessage}</p>;

  const width = (count) => count > 0 ? Math.max(3, count / peak * 100) : 0;

  return (
    <ol className="boardui-funnel" aria-label={label} role="list">
      {stages.map(({ name }, index) => {
        const count = counts[index];
        const share = baseline > 0 ? shareFormat.format(count / baseline) : '—';
        const topInset = (100 - width(count)) / 2;
        const next = counts[index + 1];
        // Later counts can rise when reports measure different events. Keep
        // their actual width and taper only towards a smaller next stage.
        const bottomInset = next == null ? topInset : Math.max(topInset, (100 - width(next)) / 2);
        return (
          <li key={name} className="boardui-funnel-stage">
            <div className="boardui-funnel-shape" aria-hidden="true" style={{
              '--funnel-top': `${topInset}%`,
              '--funnel-bottom': `${bottomInset}%`,
            }} />
            <div className="boardui-funnel-label">
              <span>{name}</span>
              <strong>{countFormat.format(count)}</strong>
              <span className="boardui-funnel-share" aria-label={baseline ? `${share} of the first stage` : 'Share unavailable'}>{share}</span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
