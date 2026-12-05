import React, { useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  ArrowLeft01Icon, ArrowRight01Icon, ArrowDown01Icon, Cancel01Icon, CustomerSupportIcon, Sun03Icon, Moon02Icon, ComputerIcon,
} from '@hugeicons/core-free-icons';
import { useAuth, ROLE_LABELS, STAFF_ROLES } from '../../context/AuthContext';
import ObzusLogo from '../common/ObzusLogo';
import { Drawer } from '../base/drawer/drawer';
import { IconButton } from '../base/buttons/icon-button';
import GlobalSearch from '../Dashboard/GlobalSearch';
import NotificationBell from '../Dashboard/NotificationBell';
import ProfileMenu from '../Dashboard/ProfileMenu';
import { useNotifications } from '../../hooks/useNotifications';
import { findInMenu, itemMatches } from './menu';
import useNavCounts from './useNavCounts';

const Icon = ({ icon, size = 18, ...props }) => <HugeiconsIcon icon={icon} size={size} strokeWidth={1.8} aria-hidden="true" {...props} />;
const CloseIcon = (props) => <Icon {...props} icon={Cancel01Icon} size={16} />;
const ExpandIcon = (props) => <Icon {...props} icon={ArrowRight01Icon} size={16} />;
const CollapseIcon = (props) => <Icon {...props} icon={ArrowLeft01Icon} size={16} />;
const themeIcons = {
  auto: (props) => <Icon {...props} icon={ComputerIcon} />,
  light: (props) => <Icon {...props} icon={Sun03Icon} />,
  dark: (props) => <Icon {...props} icon={Moon02Icon} />,
};
const cx = (...a) => a.filter(Boolean).join(' ');
const HELP_URL = 'https://wa.me/917600046416?text=' + encodeURIComponent('Hi, I need help with CrossCoin Admin Panel.');

// Badge for an item from the nav counts: null when there's nothing waiting.
function badgeFor(item, counts) {
  if (!item.count) return null;
  const n = Number(counts[item.count]) || 0;
  if (n <= 0) return null;
  if (item.alert) {
    return { text: '!', alert: true, spoken: `${n} ${n === 1 ? 'job' : 'jobs'} failed in the last 24 hours` };
  }
  return { text: n > 99 ? '99+' : String(n), alert: false, spoken: `${n} ${item.countText}` };
}

/**
 * Dashboard menu. Desktop: full menu (248px) or an icon rail (72px) — the
 * choice is remembered by the page (index.jsx). Phones: a drawer opened from
 * ☰ in the header. The layout supplies the permitted groups and destinations.
 */
export default function Sidebar({
  menu, collapsed, isMobile, isMobileMenuOpen, onMobileMenuToggle, onToggleCollapse, onViewChange, currentView,
  theme, themeMode, onToggleTheme,
}) {
  const { roles, canAccessView } = useAuth();
  const orderAlerts = canAccessView('orders');
  const whatsappAlerts = canAccessView('whatsapp-chat');
  const showActivity = orderAlerts || whatsappAlerts;
  const notifications = useNotifications({ orderAlerts, whatsappAlerts });
  const roleLabel = roles.filter((role) => STAFF_ROLES.includes(role)).map((role) => ROLE_LABELS[role]).join(' · ');
  const counts = useNavCounts({ enabled: menu.some((group) => group.items.some((item) => item.count)), refreshKey: currentView });
  const rail = !!collapsed && !isMobile;
  const drawerOpen = isMobile && isMobileMenuOpen;
  const [searchOnOpen, setSearchOnOpen] = useState(false);
  const themeLabel = themeMode === 'light' ? 'Theme: light. Switch to dark'
    : themeMode === 'dark' ? 'Theme: dark. Switch to automatic'
      : `Theme: automatic (now ${theme}). Switch to light`;

  useEffect(() => {
    if (!drawerOpen) setSearchOnOpen(false);
    if (!isMobile || drawerOpen || !showActivity) return;
    const openSearch = (event) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      setSearchOnOpen(true);
      onMobileMenuToggle();
    };
    window.addEventListener('keydown', openSearch);
    return () => window.removeEventListener('keydown', openSearch);
  }, [drawerOpen, isMobile, onMobileMenuToggle, showActivity]);

  // Orders and Problems open the same view, so remember which one was
  // clicked; any navigation that isn't to that item's view forgets it.
  const [picked, setPicked] = useState(null);
  const pickedItem = picked ? menu.flatMap((g) => g.items).find((i) => i.key === picked) : null;
  const pickedLive = pickedItem && itemMatches(pickedItem, currentView);
  useEffect(() => { if (picked && !pickedLive) setPicked(null); }, [currentView]); // eslint-disable-line react-hooks/exhaustive-deps
  const place = findInMenu(currentView, menu);
  const activeKey = pickedLive ? picked : place?.item.key;
  const activeChildKey = activeKey === place?.item.key ? place?.child?.key : null;

  // Sub-lists (Reports, Shipping) open in the full menu; the one holding the
  // current page opens by itself.
  const [openKeys, setOpenKeys] = useState(() => new Set());
  useEffect(() => {
    const k = place?.child ? place.item.key : null;
    if (k) setOpenKeys((s) => (s.has(k) ? s : new Set(s).add(k)));
  }, [place?.item.key, place?.child?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggleOpen = (k) => setOpenKeys((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });

  // Icon rail: a name tooltip on hover/focus, and a small pop-out list for
  // items with sub-items.
  const [tip, setTip] = useState(null);       // { text, top }
  const [flyout, setFlyout] = useState(null); // { key, top }
  const flyRef = useRef(null);
  const btnRefs = useRef({});
  useEffect(() => { setTip(null); setFlyout(null); }, [rail, currentView]);
  const tipProps = (text) => (rail ? {
    onMouseEnter: (e) => { const r = e.currentTarget.getBoundingClientRect(); setTip({ text, top: r.top + r.height / 2 }); },
    onMouseLeave: () => setTip(null),
    onFocus: (e) => { const r = e.currentTarget.getBoundingClientRect(); setTip({ text, top: r.top + r.height / 2 }); },
    onBlur: () => setTip(null),
  } : {});

  useEffect(() => {
    if (!flyout) return undefined;
    flyRef.current?.querySelector('button')?.focus();
    const onDown = (e) => {
      if (flyRef.current?.contains(e.target) || btnRefs.current[flyout.key]?.contains(e.target)) return;
      setFlyout(null);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [flyout?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  const closeFlyout = () => { const k = flyout?.key; setFlyout(null); if (k) btnRefs.current[k]?.focus(); };
  const onFlyKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeFlyout(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const els = [...flyRef.current.querySelectorAll('button')];
    const i = els.indexOf(document.activeElement);
    els[(i + (e.key === 'ArrowDown' ? 1 : -1) + els.length) % els.length]?.focus();
  };

  const go = (target, itemKey = null) => {
    if (target.hint) { try { sessionStorage.setItem('obz-orders-status', target.hint); } catch { /* storage blocked */ } }
    setPicked(itemKey);
    setTip(null);
    setFlyout(null);
    onViewChange(target.view);
  };

  const renderItem = (item) => {
    const active = activeKey === item.key;
    const badge = badgeFor(item, counts);
    const name = badge ? `${item.label}, ${badge.spoken}` : item.label;

    if (item.children) {
      const open = rail ? flyout?.key === item.key : openKeys.has(item.key);
      const subId = `sb-sub-${item.key}`;
      return (
        <li key={item.key} className="sb-li">
          <button
            type="button"
            ref={(el) => { btnRefs.current[item.key] = el; }}
            className={cx('sb-link', active && 'is-active')}
            aria-expanded={open}
            aria-controls={open ? subId : undefined}
            aria-label={rail || badge ? name : undefined}
            onClick={(e) => {
              if (!rail) { toggleOpen(item.key); return; }
              const r = e.currentTarget.getBoundingClientRect();
              setTip(null);
              setFlyout(open ? null : { key: item.key, top: r.top });
            }}
            {...tipProps(item.label)}
          >
            <span className="sb-ico"><Icon icon={item.icon} />
              {rail && badge && <span className={cx('sb-dot', badge.alert && 'is-alert')} aria-hidden="true" />}
            </span>
            {!rail && <span className="sb-label">{item.label}</span>}
            {!rail && badge && <span className={cx('sb-count', badge.alert && 'is-alert')} aria-hidden="true">{badge.text}</span>}
            {!rail && <span className={cx('sb-chev', open && 'is-open')}><Icon icon={ArrowDown01Icon} size={15} /></span>}
          </button>
          {!rail && open && (
            <ul className="sb-sub" id={subId}>
              {item.children.map((c) => (
                <li key={c.key}>
                  <button
                    type="button"
                    className={cx('sb-sublink', activeChildKey === c.key && 'is-active')}
                    aria-current={activeChildKey === c.key ? 'page' : undefined}
                    onClick={() => go(c)}
                  >
                    {c.label}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {rail && open && (
            <div
              ref={flyRef}
              id={subId}
              className="sb-fly"
              style={{ top: flyout.top }}
              role="group"
              aria-label={item.label}
              onKeyDown={onFlyKey}
            >
              <div className="sb-fly-title" aria-hidden="true">{item.label}</div>
              {item.children.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  className={cx('sb-fly-link', activeChildKey === c.key && 'is-active')}
                  aria-current={activeChildKey === c.key ? 'page' : undefined}
                  onClick={() => go(c)}
                >
                  {c.label}
                </button>
              ))}
            </div>
          )}
        </li>
      );
    }

    return (
      <li key={item.key} className="sb-li">
        <button
          type="button"
          className={cx('sb-link', active && 'is-active')}
          aria-current={active ? 'page' : undefined}
          aria-label={rail || badge ? name : undefined}
          onClick={() => go(item, item.key)}
          {...tipProps(badge && !badge.alert ? `${item.label} · ${badge.text}` : item.label)}
        >
          <span className="sb-ico">
            <Icon icon={item.icon} />
            {rail && badge && <span className={cx('sb-dot', badge.alert && 'is-alert')} aria-hidden="true" />}
          </span>
          {!rail && <span className="sb-label">{item.label}</span>}
          {!rail && badge && <span className={cx('sb-count', badge.alert && 'is-alert')} aria-hidden="true">{badge.text}</span>}
        </button>
      </li>
    );
  };

  const sidebar = (
      <aside id="dashboard-menu" className={cx('sb', 'sb-chat', rail && 'sb--rail')} aria-label="Dashboard menu" data-boardui-component="">
        <div className="sb-head">
          {rail ? (
            <span className="sb-mark" role="img" aria-label={`Obzus · ${roleLabel}`}>O</span>
          ) : (
            <span className="sb-brand">
              <ObzusLogo className="sb-wordmark" height={20} />
              <span className="sb-brand-sub">{roleLabel}</span>
            </span>
          )}
          {isMobile ? (
            <IconButton icon={CloseIcon} size="small" className="sb-toggle" autoFocus={!searchOnOpen}
              onClick={onMobileMenuToggle} aria-label="Close the menu" />
          ) : (
            <IconButton icon={rail ? ExpandIcon : CollapseIcon} size="small"
              className="sb-toggle" onClick={onToggleCollapse}
              aria-label={rail ? 'Show the menu' : 'Shrink the menu to icons'}
              aria-expanded={!rail}
              aria-controls="sb-nav"
              title={rail ? 'Show the menu' : 'Shrink the menu to icons'}
            />
          )}
        </div>

        {showActivity && (
          <div className="sb-search">
            <GlobalSearch compact={rail} initiallyOpen={searchOnOpen} onNavigate={isMobile ? onMobileMenuToggle : undefined} />
          </div>
        )}

        <nav className="sb-nav" id="sb-nav" aria-label="Pages">
          {menu.map((g, gi) => (
            <div key={g.key} className="sb-group">
              {rail
                ? gi > 0 && <hr className="sb-sep" aria-hidden="true" />
                : <div className="sb-group-title" id={`sb-g-${g.key}`}>{g.label}</div>}
              <ul
                className="sb-list"
                aria-labelledby={rail ? undefined : `sb-g-${g.key}`}
                aria-label={rail ? g.label : undefined}
              >
                {g.items.map(renderItem)}
              </ul>
            </div>
          ))}
        </nav>

        <div className="sb-foot">
          <div className="sb-utilities" role="group" aria-label="Workspace controls">
            {showActivity && (
              <NotificationBell orderAlerts={orderAlerts} notificationState={notifications}
                placement={rail ? 'right bottom' : 'top start'} onNavigate={isMobile ? onMobileMenuToggle : undefined} />
            )}
            <IconButton icon={themeIcons[themeMode] || themeIcons.auto} size="small"
              onClick={onToggleTheme} aria-label={themeLabel} title={themeLabel} />
            <a className="sb-help" href={HELP_URL} target="_blank" rel="noopener noreferrer"
              aria-label="Need help? Chat with us on WhatsApp" title="Need help?"
              {...tipProps('Need help?')}>
              <Icon icon={CustomerSupportIcon} />
            </a>
          </div>
          <ProfileMenu compact={rail} placement={rail ? 'right bottom' : 'top start'} />
        </div>

        {rail && tip && <div className="sb-tip" style={{ top: tip.top }} aria-hidden="true">{tip.text}</div>}
      </aside>
  );

  if (!isMobile) return sidebar;
  return (
    <Drawer isOpen={drawerOpen} placement="start" size="sm" aria-label="Dashboard navigation"
      onOpenChange={(open) => { if (!open && drawerOpen) onMobileMenuToggle(); }}
      overlayClassName="boardui-sidebar-overlay" className="boardui-sidebar-drawer">
      {sidebar}
    </Drawer>
  );
}
