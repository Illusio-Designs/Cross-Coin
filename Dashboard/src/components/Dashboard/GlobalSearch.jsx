// "Search everything" — the Dashboard command palette (Ctrl/Cmd+K).
//
// Staff type an order number, phone, AWB, customer name/email or return
// number and get grouped results (Customers · Orders · WhatsApp · Returns).
// Rules from the owner:
//   - search fires automatically once 5 characters are typed (300 ms debounce)
//   - Enter searches immediately, even with fewer characters
//   - ↑/↓ move the highlight, Enter opens it, Esc closes
// Opening a result navigates the same way the home cards do
// (history.pushState + popstate) after leaving a sessionStorage hint that the
// target page reads on mount.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Search01Icon } from '@hugeicons/core-free-icons';
import { useAuth } from '../../context/AuthContext';
import { searchService } from '../../services/searchService';
import { Avatar } from '../base/avatar/avatar';
import { Button } from '../base/buttons/button';
import { IconButton } from '../base/buttons/icon-button';
import { CommandPalette, CommandPaletteItem, CommandPaletteSection } from '../base/command-palette/command-palette';
import { Kbd } from '../base/kbd/kbd';
import { FilterChips, SkeletonList } from '../ui';
import { Spinner } from '../base/spinner/spinner';
import { getViewFromPath } from '../../utils/dashboardRouting';

const AUTO_MIN = 5;      // characters before search fires on its own
const ENTER_MIN = 2;     // shortest query Enter will send (backend ignores < 2)
const DEBOUNCE_MS = 300;
const SearchIcon = (props) => <HugeiconsIcon icon={Search01Icon} size={17} strokeWidth={2} {...props} />;

const GROUPS = [
  { key: 'customers', label: 'Customers' },
  { key: 'orders', label: 'Orders' },
  { key: 'chats', label: 'WhatsApp' },
  { key: 'returns', label: 'Returns' },
];

const EMPTY = { customers: [], orders: [], chats: [], returns: [] };

const STAGE_TONE = {
  to_confirm: 'warn', pending: 'warn', to_ship: 'info', in_transit: 'info',
  problems: 'danger', delivered: 'success', returns: 'accent', cancelled: 'neutral', rto: 'accent',
};
const RETURN_TONE = {
  requested: 'warn', under_review: 'warn', approved: 'info', pickup_scheduled: 'info',
  picked_up: 'info', received: 'accent', refunded: 'success', rejected: 'danger',
};

const inr = (n) => (n === null || n === undefined || Number.isNaN(Number(n))
  ? null
  : `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`);
const shortDate = (d) => {
  if (!d) return null;
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? null : t.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
};
const initials = (name, fallback = '?') => {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return fallback;
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
};
const join = (...xs) => xs.filter(Boolean).join(' · ');

// Same pattern as goToView in Card.jsx. If we're already on the target view
// the page component wouldn't remount (and so wouldn't read the hint), so
// bounce through the home view first — replaceState keeps history clean.
function goToView(view) {
  const url = view === 'main' ? '/dashboard' : `/dashboard/${view}`;
  if (getViewFromPath() === view) {
    window.history.replaceState({}, '', '/dashboard');
    window.dispatchEvent(new PopStateEvent('popstate'));
    setTimeout(() => {
      window.history.replaceState({}, '', url);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, 30);
    return;
  }
  window.history.pushState({}, '', url);
  window.dispatchEvent(new PopStateEvent('popstate'));
}
const stash = (key, value) => { try { sessionStorage.setItem(key, value); } catch { /* storage blocked */ } };

function openResult(item) {
  switch (item.type) {
    case 'orders':
      stash('obz-orders-search', item.data.order_number);
      return goToView('orders');
    case 'chats':
      stash('obz-wa-open', String(item.data.conversation_id));
      return goToView('whatsapp-chat');
    case 'returns':
      stash('obz-orders-status', 'returns');
      return goToView('orders');
    case 'customers':
      stash('obz-customer', JSON.stringify({ kind: item.data.kind, id: item.data.id }));
      return goToView('customer');
    default:
      return undefined;
  }
}

// One row's display fields per group.
function describe(type, d) {
  if (type === 'customers') {
    const orders = Number(d.orders) || 0;
    return {
      badge: initials(d.name, '#'),
      title: d.name || d.phone || d.email || `Customer #${d.id}`,
      detail: join(d.phone, d.email, d.kind === 'guest' ? 'Guest' : null, orders ? `Spent ${inr(d.total_spent)}` : null),
      pill: orders === 1 ? '1 order' : `${orders} orders`,
      tone: orders ? 'info' : 'neutral',
    };
  }
  if (type === 'orders') {
    const prepaid = d.payment_type && !/^cod$/i.test(d.payment_type);
    return {
      badge: '#',
      title: d.order_number,
      detail: join(d.customer_name, inr(d.final_amount), d.payment_type ? (prepaid ? 'Prepaid' : 'COD') : null,
        d.brand, d.awb ? `AWB ${d.awb}` : null, shortDate(d.created_at)),
      pill: d.stageLabel || d.status,
      tone: STAGE_TONE[d.stage] || 'neutral',
    };
  }
  if (type === 'chats') {
    const unread = Number(d.unread) || 0;
    return {
      badge: initials(d.name, 'WA'),
      title: d.name || d.phone,
      detail: join(d.name ? d.phone : null, d.last_message || 'No messages yet'),
      pill: unread ? `${unread} unread` : (d.status === 'resolved' ? 'Resolved' : 'Open'),
      tone: unread ? 'success' : 'neutral',
    };
  }
  // returns
  return {
    badge: 'R',
    title: d.return_number,
    detail: join(d.order_number ? `Order ${d.order_number}` : null, inr(d.amount), shortDate(d.created_at)),
    pill: d.statusLabel || d.status,
    tone: RETURN_TONE[d.status] || 'neutral',
  };
}

function itemKey(type, d) {
  if (type === 'customers') return `${d.kind}-${d.id}`;
  if (type === 'chats') return String(d.conversation_id);
  return String(d.id);
}

export default function GlobalSearch({ compact = false, initiallyOpen = false, onNavigate }) {
  const { canAccessView, roles } = useAuth();
  const rolesKey = (roles || []).join(',');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [groups, setGroups] = useState(EMPTY);
  const [searchedQ, setSearchedQ] = useState(''); // the query `groups` answers
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [isMac, setIsMac] = useState(false);

  const inputRef = useRef(null);
  const reqRef = useRef(0);
  const abortRef = useRef(null);
  const lastSentRef = useRef(''); // last query sent, so Enter + debounce don't double-fire

  // Groups this staff member may open (the API also filters server-side).
  const allowed = useMemo(() => ({
    customers: rolesKey.split(',').some((r) => r === 'admin' || r === 'order_manager'),
    orders: canAccessView ? canAccessView('orders') : false,
    chats: canAccessView ? canAccessView('whatsapp-chat') : false,
    returns: canAccessView ? canAccessView('orders') : false,
  }), [canAccessView, rolesKey]);
  const visibleGroups = useMemo(() => GROUPS.filter((g) => allowed[g.key]), [allowed]);

  useEffect(() => {
    if (typeof navigator !== 'undefined') setIsMac(/Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || ''));
  }, []);

  const openDialog = useCallback(() => {
    setOpen(true);
  }, []);
  const closeDialog = useCallback(() => {
    setOpen(false);
    reqRef.current += 1; // drop any in-flight response
    abortRef.current?.abort();
    lastSentRef.current = '';
    setLoading(false);
  }, []);

  // Let the mobile drawer establish its focus scope before opening the palette.
  useEffect(() => {
    if (!initiallyOpen) return;
    const frame = requestAnimationFrame(openDialog);
    return () => cancelAnimationFrame(frame);
  }, [initiallyOpen, openDialog]);

  useEffect(() => () => abortRef.current?.abort(), []);

  function changeQuery(next) {
    setQuery(next);
    if (next.trim() === query.trim()) return;
    reqRef.current += 1;
    abortRef.current?.abort();
    lastSentRef.current = '';
    setLoading(false);
    setError('');
    setFilter('all');
  }

  // Ctrl/Cmd+K anywhere in the dashboard (only that combo is intercepted).
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && String(e.key).toLowerCase() === 'k') {
        e.preventDefault();
        if (open) inputRef.current?.focus();
        else openDialog();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, openDialog]);

  const runSearch = useCallback(async (raw) => {
    const q = raw.trim();
    if (q.length < ENTER_MIN) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    lastSentRef.current = q;
    const id = ++reqRef.current;
    setLoading(true);
    setError('');
    try {
      const res = await searchService.searchEverything(q, { signal: controller.signal });
      if (id !== reqRef.current) return;
      setGroups({ ...EMPTY, ...(res?.groups || {}) });
      setSearchedQ(q);
    } catch (e) {
      if (id !== reqRef.current) return;
      setError(e?.response?.data?.message || e?.message || 'Search failed');
      setGroups(EMPTY);
      setSearchedQ(q);
    } finally {
      if (id === reqRef.current) setLoading(false);
    }
  }, []);

  // Auto-search once AUTO_MIN characters are typed (debounced).
  useEffect(() => {
    if (!open) return undefined;
    const q = query.trim();
    if (q.length < AUTO_MIN || q === searchedQ) return undefined;
    const t = setTimeout(() => { if (lastSentRef.current !== q) runSearch(q); }, DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [query, open]); // eslint-disable-line react-hooks/exhaustive-deps

  const q = query.trim();
  const hasResults = Boolean(q && q === searchedQ);
  const currentGroups = hasResults ? groups : EMPTY;
  const results = visibleGroups
    .filter((group) => filter === 'all' || filter === group.key)
    .map((group) => ({
      ...group,
      rows: (currentGroups[group.key] || []).map((data) => ({
        type: group.key,
        data,
        key: `${group.key}-${itemKey(group.key, data)}`,
        display: describe(group.key, data),
      })),
    }))
    .filter((group) => group.rows.length > 0);

  const counts = Object.fromEntries(visibleGroups.map(({ key }) => [key, currentGroups[key]?.length || 0]));
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);

  function choose(item) {
    if (!item) return;
    closeDialog();
    openResult(item);
    onNavigate?.();
  }

  function submitSearch(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeDialog();
    }
    if (event.key !== 'Enter' || event.nativeEvent?.isComposing) return;
    if (q !== searchedQ || loading || error) {
      event.preventDefault();
      event.stopPropagation();
      if (!loading || lastSentRef.current !== q) runSearch(q);
      return;
    }
    if (!event.currentTarget.getAttribute('aria-activedescendant') && results[0]) {
      event.preventDefault();
      event.stopPropagation();
      choose(results[0].rows[0]);
    }
  }

  let emptyState = 'Search by order number, phone, AWB, customer name, email or return number.';
  if (loading) emptyState = <SkeletonList rows={3} avatar label="Searching…" />;
  else if (error) emptyState = <span role="alert">{error}</span>;
  else if (q && !hasResults && q.length < AUTO_MIN) emptyState = `Type ${AUTO_MIN} characters to search automatically, or press Enter after ${ENTER_MIN}.`;
  else if (hasResults && !results.length) emptyState = filter === 'all' ? `No matches for “${searchedQ}”` : 'No matches in this group. Choose All to see the other results.';

  return (
    <>
      {compact ? (
        <IconButton icon={SearchIcon} size="small" className="dh-action" onClick={openDialog}
          aria-haspopup="dialog" aria-label="Search everything" />
      ) : (
        <Button variant="secondary" size="small" wrapLabel={false}
          className="gs-trigger" onClick={openDialog} aria-haspopup="dialog"
          aria-keyshortcuts="Control+K Meta+K" aria-label="Search everything"
          title={`Search everything (${isMac ? '⌘K' : 'Ctrl+K'})`}>
          <span className="gs-trigger-icon" aria-hidden="true"><SearchIcon /></span>
          <span className="gs-trigger-text" aria-hidden="true">Search</span>
          <Kbd className="gs-trigger-kbd" aria-hidden="true">{isMac ? '⌘ K' : 'Ctrl K'}</Kbd>
        </Button>
      )}
      <CommandPalette
        aria-label="Search everything" placeholder="Order no., phone, AWB, name, email or return no."
        className="gs-board-palette" isOpen={open} onOpenChange={(next) => (next ? openDialog() : closeDialog())}
        shortcut={false} inputRef={inputRef} onInputKeyDownCapture={submitSearch}
        inputValue={query} onInputChange={changeQuery} filter={null}
        header={visibleGroups.length > 1 && (
          <div className="gs-board-filters">
            <FilterChips ariaLabel="Filter results" value={filter} onChange={setFilter}
              items={[{ value: 'all', label: 'All', count: hasResults ? total : undefined }, ...visibleGroups.map(({ key, label }) => ({
                value: key, label, count: hasResults ? counts[key] : undefined,
              }))]} />
          </div>
        )}
        status={loading && hasResults && <div className="gs-board-status" role="status"><Spinner aria-hidden="true" size="xs" /> Searching…</div>}
        emptyState={emptyState}
        onAction={(key) => choose(results.flatMap((group) => group.rows).find((row) => row.key === key))}
      >
        {results.map((group) => (
          <CommandPaletteSection key={group.key} title={group.label}>
            {group.rows.map(({ key, display }) => (
              <CommandPaletteItem key={key} id={key} textValue={display.title}
                className="gs-board-result" description={display.pill && <span className={`gs-pill tone-${display.tone}`}>{display.pill}</span>}>
                <Avatar size="sm" initials={display.badge} aria-hidden="true" />
                <span className="gs-main">
                  <span className="gs-title">{display.title}</span>
                  {display.detail && <span className="gs-detail">{display.detail}</span>}
                </span>
              </CommandPaletteItem>
            ))}
          </CommandPaletteSection>
        ))}
      </CommandPalette>
    </>
  );
}
