import ProtectedRoute from "../../components/common/ProtectedRoute";
import Sidebar from "../../components/Sidebar/Sidebar.jsx";
import { menuForAccess } from "../../components/Sidebar/menu";
import DashboardHeader from '../../components/Dashboard/DashboardHeader';
import { useState, useEffect, useMemo, useCallback, Fragment } from "react";
import dynamic from "next/dynamic";
import { useAuth } from "../../context/AuthContext";
import { useAdminTheme } from "../../context/AdminThemeContext";
import { SkeletonPage } from "../../components/ui/Skeleton";
import { handleViewChange, getViewFromPath } from "../../utils/dashboardRouting";

const page = (importer) => dynamic(importer, { loading: () => <SkeletonPage kpis={0} rows={7} cols={5} label="Loading page…" /> });
const CardGrid = page(() => import('../../components/Dashboard/Card'));
const Products = page(() => import("./products/products"));
const Categories = page(() => import("./products/categories"));
const Attributes = page(() => import("./products/attributes"));
const PackPricing = page(() => import("./products/pack-pricing"));
const Orders = page(() => import("./orders/orders"));
const Consumers = page(() => import("./consumers/consumers"));
const Leads = page(() => import("./consumers/leads"));
const CustomerProfile = page(() => import("./consumers/customer"));
const Payments = page(() => import("./payments/payments"));
const Loyalty = page(() => import("./loyalty/loyalty"));
const ShippingFees = page(() => import("./shipping/shippingFees"));
const GhostAwbAudit = page(() => import("./shipping/GhostAwbAudit"));
const Coupons = page(() => import("./coupon/coupons"));
const Reviews = page(() => import("./reviews/reviews"));
const SeoHub = page(() => import("./seo/hub"));
const Slider = page(() => import("./slider/slider"));
const MediaGallery = page(() => import("./media/gallery"));
const Policies = page(() => import("./policies").then((module) => module.Policies));
const BrandManager = page(() => import("./brands").then((module) => module.BrandManager));
const Blogs = page(() => import("./blogs").then((module) => module.Blogs));
const WhatsAppManager = page(() => import("./whatsapp").then((module) => module.WhatsAppManager));
const StaffUsers = page(() => import("./staff-users/staffUsers"));
const ReportHub = page(() => import("./reports/ReportHub"));
const SystemHealth = page(() => import("./system/systemHealth"));
const ServerLogs = page(() => import("./system/serverLogs"));
const AuditLog = page(() => import("./system/auditLog"));
const ComponentPreview = page(() => import("../../components/Dashboard/ComponentPreview"));

const LEGACY_REPORT_VIEWS = {
  reports: { group: 'sales', tab: 'overview' },
  'revenue-profit': { group: 'sales', tab: 'profit' },
  'report-products': { group: 'sales', tab: 'products' },
  'report-inventory': { group: 'sales', tab: 'inventory' },
  'report-location': { group: 'sales', tab: 'location' },
  'traffic-report': { group: 'marketing', tab: 'traffic' },
  'report-ads': { group: 'marketing', tab: 'ads' },
  'report-marketing-orders': { group: 'marketing', tab: 'marketing-orders' },
  'report-coupons': { group: 'marketing', tab: 'coupons' },
  'report-customers': { group: 'marketing', tab: 'customers' },
};
import { HugeiconsIcon } from '@hugeicons/react';
import { UnavailableIcon } from '@hugeicons/core-free-icons';

const SB_EXPANDED = 248;
const SB_COLLAPSED = 72;

// Unauthorized placeholder with accessibility
function NoAccess() {
  return (
    <section
      role="region"
      aria-label="Access denied"
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        height: '60vh',
        gap: 12,
        color: 'var(--ds-color-text-muted)'
      }}
    >
      <HugeiconsIcon icon={UnavailableIcon} size={48} strokeWidth={1.5} aria-hidden="true" />
      <h2 style={{ fontSize: 18, fontWeight: 600, color: 'var(--ds-color-text-muted)', margin: 0 }}>
        Access Denied
      </h2>
      <p style={{ fontSize: 14, margin: 0 }}>
        You don't have permission to view this page.
      </p>
    </section>
  );
}

// Shown while auth/role is still resolving, so we never flash "Access Denied"
// before the role API has responded (e.g. on a dashboard reload). A page-shaped
// skeleton in the content area — the menu and header are already on screen.
function LoadingAccess() {
  return <SkeletonPage kpis={4} rows={7} cols={5} label="Loading your dashboard…" />;
}

export default function Dashboard() {
  const { canAccessView, loading } = useAuth();
  const menu = useMemo(() => menuForAccess(canAccessView), [canAccessView]);
  const [currentView, setCurrentView] = useState('main');
  // Bumped on every menu click so picking the page you're already on opens it
  // fresh (e.g. Orders → Problems reads its tab hint on mount).
  const [visit, setVisit] = useState(0);
  const [isMobile, setIsMobile] = useState(false);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  // Desktop only: full menu or icon rail, remembered in localStorage. Phones
  // always get the full menu as a drawer.
  const [isCollapsed, setIsCollapsed] = useState(false);
  const { theme, themeMode, toggleTheme: handleToggleTheme } = useAdminTheme();

  useEffect(() => {
    try { setIsCollapsed(localStorage.getItem('sidebarCollapsed') === 'true'); } catch { /* storage blocked */ }
    const check = () => {
      const mobile = window.innerWidth <= 900;
      setIsMobile(mobile);
      if (!mobile) setIsMobileMenuOpen(false);
    };
    check();
    window.addEventListener('resize', check);
    return () => window.removeEventListener('resize', check);
  }, []);

  const handleToggleCollapse = () => {
    setIsCollapsed((prev) => {
      try { localStorage.setItem('sidebarCollapsed', String(!prev)); } catch { /* storage blocked */ }
      return !prev;
    });
  };

  useEffect(() => { setCurrentView(getViewFromPath()); }, []);

  useEffect(() => {
    const onPop = () => setCurrentView(getViewFromPath());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const sbw = isMobile ? 0 : (isCollapsed ? SB_COLLAPSED : SB_EXPANDED);
  useEffect(() => {
    document.documentElement.style.setProperty('--sb-w', `${sbw}px`);
  }, [sbw]);

  const onViewChange = (v) => {
    if (!canAccessView(v)) return;
    handleViewChange(v, setCurrentView);
    setVisit((n) => n + 1);
    if (isMobile) setIsMobileMenuOpen(false);
  };

  const handleMobileMenuToggle = useCallback(() => setIsMobileMenuOpen(p => !p), []);

  const renderContent = () => {
    switch (currentView) {
      case 'products':        return <Products />;
      case 'categories':      return <Categories />;
      case 'attributes':      return <Attributes />;
      case 'pack-pricing':    return <PackPricing />;
      case 'orders':          return <Orders key="orders" />;
      case 'consumers':       return <Consumers />;
      case 'customer':        return <CustomerProfile />;
      // Returns and failed deliveries live inside Orders as tabs now; the old
      // views open Orders on that tab so bookmarks and notifications still work.
      case 'returns':         return <Orders key="returns" initialTab="returns" />;
      case 'payments':        return <Payments />;
      case 'ndr':             return <Orders key="ndr" initialTab="problems" />;
      case 'shippingFees':    return <ShippingFees />;
      case 'webhook-events':  return <ShippingFees focus="log" />;
      case 'ghost-awb':       return <GhostAwbAudit />;
      case 'coupons':         return <Coupons />;
      case 'reviews':         return <Reviews />;
      // SEO page. Older seo-* views open the matching tab so bookmarks work.
      case 'seo':             return <SeoHub />;
      case 'seo-global':      return <SeoHub initialTab="settings" />;
      case 'seo-health':      return <SeoHub initialTab="overview" />;
      case 'seo-bulk':        return <SeoHub initialTab="overview" />;
      case 'seo-pages':       return <SeoHub initialTab="pages" />;
      case 'faqs':            return <SeoHub initialTab="faqs" />;
      case 'policies':        return <Policies />;
      case 'blogs':           return <Blogs />;
      case 'whatsapp':        return <WhatsAppManager />;
      case 'whatsapp-chat':   return <WhatsAppManager />;
      // Brands and settings are now one combined page — both menu items open it.
      case 'brands':          return <BrandManager />;
      case 'brand-settings':  return <BrandManager />;
      case 'slider':          return <Slider />;
      case 'media-gallery':   return <MediaGallery />;
      // Reports: two tabbed pages. The old single-report views (bookmarks,
      // links) open the page and tab that now hold them.
      case 'reports-sales':     return <ReportHub key="sales" group="sales" />;
      case 'reports-marketing': return <ReportHub key="marketing" group="marketing" />;
      case 'reports': case 'traffic-report': case 'revenue-profit': case 'report-location':
      case 'report-products': case 'report-customers': case 'report-inventory': case 'report-coupons':
      case 'report-marketing-orders':
      case 'report-ads':
        return <ReportHub key={currentView} group={LEGACY_REPORT_VIEWS[currentView].group} initialTab={LEGACY_REPORT_VIEWS[currentView].tab} />;
      case 'leads':           return <Leads />;
      case 'loyalty':         return <Loyalty />;
      case 'staff-users':     return <StaffUsers />;
      // Scheduled jobs, queue, webhooks and errors (admin only — no other
      // role lists it in ROLE_VIEWS).
      case 'system-health':   return <SystemHealth />;
      case 'server-logs':     return <ServerLogs />;
      case 'audit-log':       return <AuditLog />;
      case 'component-preview': return <ComponentPreview />;
      default:                return <CardGrid />;
    }
  };

  return (
    <ProtectedRoute>
      <div className="dl boardui-workspace">
        <Sidebar
          menu={menu}
          collapsed={isCollapsed}
          isMobile={isMobile}
          onToggleCollapse={handleToggleCollapse}
          onViewChange={onViewChange}
          currentView={currentView}
          isMobileMenuOpen={isMobileMenuOpen}
          onMobileMenuToggle={handleMobileMenuToggle}
          theme={theme}
          themeMode={themeMode}
          onToggleTheme={handleToggleTheme}
        />
        <DashboardHeader
          menu={menu}
          currentView={canAccessView(currentView) ? currentView : null}
          isMobile={isMobile}
          isMobileMenuOpen={isMobileMenuOpen}
          onMobileMenuToggle={handleMobileMenuToggle}
        />
        <div className="dl-main">
          <main className="dl-content" aria-label="Page content">
            <div className="boardui-workspace-page">
              {loading ? (
                <LoadingAccess />
              ) : !canAccessView(currentView) ? (
                <NoAccess />
              ) : (
                <Fragment key={visit}>{renderContent()}</Fragment>
              )}
            </div>
          </main>
        </div>
      </div>
    </ProtectedRoute>
  );
}
