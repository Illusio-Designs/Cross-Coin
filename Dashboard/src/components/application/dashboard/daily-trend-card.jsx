import { useId } from 'react';
import {
  Area, AreaChart, Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts';
import { Skeleton } from '../../ui/Skeleton';

const numbers = new Intl.NumberFormat('en-IN');
const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const axisNumbers = new Intl.NumberFormat('en-IN', { notation: 'compact', maximumFractionDigits: 1 });
const weekday = new Intl.DateTimeFormat('en-IN', { weekday: 'short', timeZone: 'UTC' });
const shortDate = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });

export default function DailyTrendCard({ title, days, loading, unavailable, currency = false }) {
  const id = useId();
  const series = days ?? [];
  const dateFor = (day) => new Date(day + 'T00:00:00Z');
  const format = currency ? rupees.format : numbers.format;
  const total = series.reduce((sum, point) => sum + point.value, 0);
  const Chart = currency ? AreaChart : BarChart;
  const color = currency ? 'var(--color-chart-7-active)' : 'var(--color-chart-6-active)';

  return (
    <section data-boardui-component="" className="hm-trend-card min-w-0 rounded-2xl bg-background-secondary-default p-4" aria-labelledby={id} aria-busy={loading}>
      <h3 id={id} className="text-body-medium text-text-secondary">{title}</h3>
      {loading ? (
        <div role="status">
          <span className="ds-sr-only">Loading chart…</span>
          <Skeleton w="35%" h={28} />
          <Skeleton w="100%" h={168} className="hm-trend-loading" />
        </div>
      ) : series.length === 0 ? (
        <p className="text-body-regular text-text-secondary">{unavailable}</p>
      ) : (
        <>
          <p className="text-title-1-medium text-text-primary tabular-nums">{format(total)}</p>
          <div className="hm-trend-chart">
            <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 320, height: 176 }}>
              <Chart data={series} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
                <CartesianGrid stroke="var(--ds-color-border)" vertical={false} strokeDasharray="3 3" />
                <XAxis dataKey="day" tickFormatter={(day) => weekday.format(dateFor(day))} tickLine={false} axisLine={false} />
                <YAxis width={44} tickFormatter={(n) => `${currency ? '₹' : ''}${axisNumbers.format(n)}`} tickLine={false} axisLine={false} allowDecimals={false} />
                <Tooltip
                  labelFormatter={(day, items) => {
                    const orders = items[0]?.payload?.orders;
                    const date = shortDate.format(dateFor(day));
                    return currency && orders != null ? `${date} · ${numbers.format(orders)} orders` : date;
                  }}
                  formatter={(value) => [format(value), currency ? 'Booked value' : 'Delivered orders']}
                  cursor={{ fill: 'var(--ds-color-border)', opacity: 0.4 }}
                  contentStyle={{ background: 'var(--ds-color-surface)', border: '1px solid var(--ds-color-border)', borderRadius: 10 }}
                  itemStyle={{ color: 'var(--ds-color-text)' }}
                />
                {currency ? (
                  <Area dataKey="value" type="monotone" stroke={color} fill={color} fillOpacity={0.15} strokeWidth={2} isAnimationActive={false} />
                ) : (
                  <Bar dataKey="value" fill={color} radius={[5, 5, 0, 0]} maxBarSize={38} isAnimationActive={false} />
                )}
              </Chart>
            </ResponsiveContainer>
          </div>
        </>
      )}
    </section>
  );
}
