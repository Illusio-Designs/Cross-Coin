import { getPageTitle } from "../../utils/dashboardRouting";
import { findInMenu } from "../Sidebar/menu";
import { IconButton } from "../base/buttons/icon-button";
import { Breadcrumb, BreadcrumbItem } from "../base/breadcrumb/breadcrumb";
import { HugeiconsIcon } from '@hugeicons/react';
import { Menu01Icon } from '@hugeicons/core-free-icons';

const headerIcon = (icon) => function HeaderIcon(props) {
  return <HugeiconsIcon icon={icon} size={18} strokeWidth={2} {...props} />;
};
const MenuIcon = headerIcon(Menu01Icon);

function DashboardHeader({ menu, currentView, isMobile, isMobileMenuOpen, onMobileMenuToggle }) {
  const place = currentView ? findInMenu(currentView, menu) : null;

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
    </header>
  );
}

export default DashboardHeader;
