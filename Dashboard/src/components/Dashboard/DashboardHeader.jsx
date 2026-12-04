import { useAuth } from "../../context/AuthContext";
import { getPageTitle } from "../../utils/dashboardRouting";
import { findInMenu } from "../Sidebar/menu";
import NotificationBell from "./NotificationBell";
import ProfileMenu from "./ProfileMenu";
import GlobalSearch from "./GlobalSearch";
import { IconButton } from "../base/buttons/icon-button";
import { Breadcrumb, BreadcrumbItem } from "../base/breadcrumb/breadcrumb";
import { HugeiconsIcon } from '@hugeicons/react';
import { Menu01Icon, Sun03Icon, Moon02Icon, ComputerIcon } from '@hugeicons/core-free-icons';

const headerIcon = (icon) => function HeaderIcon(props) {
  return <HugeiconsIcon icon={icon} size={18} strokeWidth={2} {...props} />;
};
const MenuIcon = headerIcon(Menu01Icon);

const THEME = {
  auto:  { icon: headerIcon(ComputerIcon), label: (eff) => `Theme: automatic (dark at night, now ${eff}). Switch to light` },
  light: { icon: headerIcon(Sun03Icon),    label: () => 'Theme: light. Switch to dark' },
  dark:  { icon: headerIcon(Moon02Icon),   label: () => 'Theme: dark. Switch to automatic' },
};

// Top bar: where you are (menu group + page name), search, notifications,
// light/dark and your profile. On phones: ☰ opens the menu and the actions
// are icons only.
function DashboardHeader({ menu, currentView, isMobile, isMobileMenuOpen, onMobileMenuToggle, theme, themeMode, onToggleTheme }) {
  const { canAccessView } = useAuth();
  const orderAlerts = canAccessView('orders');
  const whatsappAlerts = canAccessView('whatsapp-chat');
  const place = currentView ? findInMenu(currentView, menu) : null;
  const t = THEME[themeMode] || THEME.auto;

  return (
    <header className="dh" data-boardui-component="">
      <div className="dh-left">
        {isMobile && (
          <IconButton icon={MenuIcon}
            className="dh-hamburger"
            onClick={onMobileMenuToggle}
            aria-label="Open the menu"
            aria-controls="dashboard-menu"
            aria-expanded={!!isMobileMenuOpen}
          />
        )}
        <div className="dh-heading">
          {place && (
            <Breadcrumb className="dh-crumb" aria-label="Dashboard location">
              <BreadcrumbItem>{place.group.label}</BreadcrumbItem>
              {place.child && <BreadcrumbItem>{place.item.label}</BreadcrumbItem>}
            </Breadcrumb>
          )}
          <span className="dh-title">{currentView ? getPageTitle(currentView) : 'Dashboard'}</span>
        </div>
      </div>
      <div className="dh-right">
        {(orderAlerts || whatsappAlerts) && (
          <>
            <GlobalSearch compact={isMobile} />
            <NotificationBell key={`${orderAlerts}-${whatsappAlerts}`} orderAlerts={orderAlerts} whatsappAlerts={whatsappAlerts} />
          </>
        )}
        {onToggleTheme && (
          <IconButton icon={t.icon} className="dh-action" onClick={onToggleTheme} aria-label={t.label(theme)} title={t.label(theme)} />
        )}
        <span className="dh-divider" aria-hidden="true" />
        <ProfileMenu />
      </div>
    </header>
  );
}

export default DashboardHeader;
