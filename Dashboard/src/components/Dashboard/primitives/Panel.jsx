/**
 * Panel — consistent card-shaped container.
 *
 * Named "Panel" instead of "Card" to avoid colliding with the legacy
 * Dashboard/Card.jsx (which is the home-page stat-card grid, kept
 * around until the home page is migrated to the design system).
 *
 *   <Panel title="Recent Orders" subtitle="Last 24h" actions={...}>
 *     ...
 *   </Panel>
 *
 * Variants:
 *   flush      — no internal padding (table rows handle their own)
 */

import clsx from './_clsx';
import InfoPopover from '../../ui/InfoPopover';

export default function Panel({
  title,
  subtitle,
  info,
  actions,
  children,
  flush = false,
  className,
  ...rest
}) {
  return (
    <section
      className={clsx('ds-card', flush && 'ds-card--flush', className)}
      {...rest}
    >
      {(title || actions || info) && (
        <header
          className="ds-card__header"
        >
          <div>
            <div className="boardui-heading-with-info">
              {title && <h2 className="ds-card__title">{title}</h2>}
              <InfoPopover label={typeof title === 'string' ? `About ${title}` : 'About this section'}>{info}</InfoPopover>
            </div>
            {subtitle && <div className="ds-card__subtitle">{subtitle}</div>}
          </div>
          {actions && <div className="ds-card__actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}
