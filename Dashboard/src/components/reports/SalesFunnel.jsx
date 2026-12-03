const countFormat = new Intl.NumberFormat('en-IN');
const shareFormat = new Intl.NumberFormat('en-IN', { style: 'percent', maximumFractionDigits: 1 });

export default function SalesFunnel({ stages }) {
  const visits = stages[0]?.value ?? 0;
  if (!visits) return <p className="tr2-empty">No tracked visits in this period.</p>;

  return (
    <ol className="boardui-funnel">
      {stages.map(({ name, value }) => {
        const count = Math.max(0, Number(value) || 0);
        const share = count / visits;
        return (
          <li key={name}>
            <div className="boardui-funnel-label">
              <span>{name}</span>
              <strong>{countFormat.format(count)}</strong>
              <span className="boardui-funnel-share">{shareFormat.format(share)}</span>
            </div>
            <div className="boardui-funnel-track" aria-hidden="true">
              <span style={{ width: `${Math.min(share, 1) * 100}%` }} />
            </div>
          </li>
        );
      })}
    </ol>
  );
}
