import { RiBankCardLine } from '@remixicon/react';

const count = new Intl.NumberFormat('en-IN');
const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });

function PaymentMix({ mix, revenue, emptyMessage }) {
  if (!Number.isFinite(mix?.cod) || !Number.isFinite(mix?.prepaid)) {
    return <span className="hm-mix-status">Payment split unavailable.</span>;
  }

  const total = mix.cod + mix.prepaid;
  if (!total) return <span className="hm-mix-status">{emptyMessage}</span>;

  const codTenths = Math.round(1000 * mix.cod / total);
  const gross = revenue ? revenue.cod + revenue.prepaid : 0;
  return (
    <div>
      <dl className="hm-payment-mix">
        {[
          { key: 'cod', label: 'COD', share: codTenths / 10 },
          { key: 'prepaid', label: 'Prepaid', share: (1000 - codTenths) / 10 },
        ].map(({ key, label, share }) => (
          <div key={key}>
            <dt>{label}</dt>
            <dd>
              <strong>{share}%</strong>
              <span>{count.format(mix[key])} {mix[key] === 1 ? 'order' : 'orders'}</span>
              {Number.isFinite(revenue?.[key]) && (
                <span>{money.format(revenue[key])}{gross > 0 ? ` · ${(100 * revenue[key] / gross).toFixed(1)}% of gross` : ''}</span>
              )}
            </dd>
          </div>
        ))}
      </dl>
      <div className="hm-payment-mix-bar" aria-hidden="true"><span style={{ width: `${codTenths / 10}%` }} /></div>
    </div>
  );
}

export function paymentMixStat({ mix, revenue, label = 'COD vs prepaid', caption, emptyMessage, hint }) {
  return {
    icon: RiBankCardLine,
    tone: 'sky',
    label,
    value: <PaymentMix mix={mix} revenue={revenue} emptyMessage={emptyMessage} />,
    caption,
    hint,
  };
}
