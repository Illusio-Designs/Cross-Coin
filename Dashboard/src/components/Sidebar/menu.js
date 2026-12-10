// Dashboard navigation shared by the sidebar and header. Access is resolved
// using the same view permission check as the dashboard route.
//
//   view      the dashboard view the item opens (/dashboard/<view>)
//   also      other views that light this item up (old links folded into it)
//   hint      sessionStorage 'obz-orders-status' value set before opening
//             (Problems = the Orders page opened on its Problems tab)
//   count     key in GET /api/admin/nav-counts shown as a badge
//   children  sub-items (shown nested; a group with one visible child
//             collapses into a plain item that opens that child)
//
import {
  Home01Icon, ShoppingBag02Icon, Alert02Icon, CreditCardIcon, WhatsappIcon,
  UserMultiple02Icon, Target02Icon, GiftIcon, Package01Icon, Folder01Icon,
  Tag01Icon, Layers01Icon, Image01Icon, Discount01Icon, StarIcon,
  ChartLineData01Icon, SlidersHorizontalIcon, News01Icon, Search01Icon,
  File01Icon, Store01Icon, DeliveryTruck01Icon, UserCheck01Icon, ServerStack01Icon,
} from '@hugeicons/core-free-icons';

export const MENU = [
  {
    key: 'daily', label: 'Daily work', items: [
      { key: 'today', label: 'Today', view: 'main', icon: Home01Icon },
      { key: 'orders', label: 'Orders', view: 'orders', icon: ShoppingBag02Icon, count: 'orders', countText: 'to confirm' },
      { key: 'problems', label: 'Problems', view: 'orders', hint: 'problems:all', also: ['ndr', 'returns'], icon: Alert02Icon, count: 'problems', countText: 'open' },
      { key: 'payments', label: 'Payments', view: 'payments', icon: CreditCardIcon },
      { key: 'whatsapp', label: 'WhatsApp', view: 'whatsapp', also: ['whatsapp-chat'], icon: WhatsappIcon, count: 'whatsapp', countText: 'unread' },
    ],
  },
  {
    key: 'customers', label: 'Customers', items: [
      { key: 'customers', label: 'Customers', view: 'consumers', also: ['customer'], icon: UserMultiple02Icon },
      { key: 'leads', label: 'Leads', view: 'leads', icon: Target02Icon },
      { key: 'loyalty', label: 'Loyalty', view: 'loyalty', icon: GiftIcon },
    ],
  },
  {
    key: 'catalogue', label: 'Catalogue', items: [
      { key: 'products', label: 'Products & stock', view: 'products', icon: Package01Icon, count: 'products', countText: 'out of stock' },
      { key: 'categories', label: 'Categories', view: 'categories', icon: Folder01Icon },
      { key: 'attributes', label: 'Attributes', view: 'attributes', icon: Tag01Icon },
      { key: 'pack-pricing', label: 'Pack prices', view: 'pack-pricing', icon: Layers01Icon },
      { key: 'photos', label: 'Photos', view: 'media-gallery', icon: Image01Icon },
    ],
  },
  {
    key: 'growth', label: 'Growth', items: [
      { key: 'coupons', label: 'Coupons', view: 'coupons', icon: Discount01Icon },
      { key: 'reviews', label: 'Reviews', view: 'reviews', icon: StarIcon, count: 'reviews', countText: 'waiting' },
      {
        key: 'reports', label: 'Reports', icon: ChartLineData01Icon, children: [
          // Two tabbed pages (pages/dashboard/reports/ReportHub.jsx); the old
          // single-report views open the matching tab.
          { key: 'reports-sales', label: 'Sales', view: 'reports-sales', also: ['reports', 'revenue-profit', 'report-products', 'report-inventory', 'report-location'] },
          { key: 'reports-marketing', label: 'Marketing', view: 'reports-marketing', also: ['traffic-report', 'report-ads', 'report-coupons', 'report-customers', 'report-marketing-orders'] },
        ],
      },
    ],
  },
  {
    key: 'website', label: 'Website', items: [
      { key: 'sliders', label: 'Sliders', view: 'slider', icon: SlidersHorizontalIcon },
      { key: 'blog', label: 'Blog', view: 'blogs', icon: News01Icon },
      { key: 'seo', label: 'SEO', view: 'seo', also: ['seo-global', 'seo-health', 'seo-bulk', 'seo-pages', 'faqs'], icon: Search01Icon },
      { key: 'policies', label: 'Policies', view: 'policies', icon: File01Icon },
    ],
  },
  {
    key: 'settings', label: 'Settings', items: [
      { key: 'brands', label: 'Brands', view: 'brands', also: ['brand-settings'], icon: Store01Icon },
      // Courier updates (the old 'webhook-events' view) live on the Shipping page.
      { key: 'shipping', label: 'Shipping & courier', view: 'shippingFees', also: ['webhook-events'], icon: DeliveryTruck01Icon },
      { key: 'ghost-awb', label: 'Ghost AWB Audit', view: 'ghost-awb', icon: DeliveryTruck01Icon },
      { key: 'staff', label: 'Staff', view: 'staff-users', icon: UserCheck01Icon },
      { key: 'audit-log', label: 'Audit Log', view: 'audit-log', icon: File01Icon },
      { key: 'component-preview', label: 'Component Preview', view: 'component-preview', icon: Layers01Icon },
      { key: 'system', label: 'System', icon: ServerStack01Icon, count: 'health', countText: 'failed job in the last 24 hours', alert: true, children: [
        { key: 'health', label: 'System health', view: 'system-health' },
        { key: 'server-logs', label: 'Server logs', view: 'server-logs' },
      ] },
    ],
  },
];

/** Hide inaccessible destinations and omit groups with no available entries. */
export function menuForAccess(canAccessView) {
  const destination = (item) => canAccessView(item.view)
    ? { ...item, also: item.also?.filter(canAccessView) }
    : null;

  return MENU.flatMap((group) => {
    const items = group.items.flatMap((item) => {
      if (!item.children) {
        const entry = destination(item);
        return entry ? [entry] : [];
      }
      const children = item.children.map(destination).filter(Boolean);
      if (!children.length) return [];
      if (children.length === 1) {
        const [{ view, also }] = children;
        return [{ ...item, children: undefined, view, also }];
      }
      return [{ ...item, children }];
    });
    return items.length ? [{ ...group, items }] : [];
  });
}

/** Does this item (or one of its children) stand for the view? */
export const itemMatches = (it, view) =>
  it.view === view || (it.also || []).includes(view) || (it.children || []).some((c) => itemMatches(c, view));

/**
 * Where a view sits in the menu: { group, item, child } or null.
 * A plain view match wins over an `also` match, and an item without a
 * hand-off hint wins over one with (so 'orders' lights up Orders, not Problems).
 */
export function findInMenu(view, menu) {
  const passes = [
    (it) => !it.hint && (it.view === view || (it.children || []).some((c) => c.view === view)),
    (it) => itemMatches(it, view),
  ];
  for (const pass of passes) {
    for (const group of menu) {
      for (const item of group.items) {
        if (!pass(item)) continue;
        const child = (item.children || []).find((c) => itemMatches(c, view)) || null;
        return { group, item, child };
      }
    }
  }
  return null;
}
