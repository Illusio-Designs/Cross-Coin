import { useEffect } from 'react';
import { Drawer, DrawerBody, DrawerFooter, DrawerHeader } from '../base/drawer/drawer';

const WIDTHS = { sm: 420, md: 560, lg: 760, xl: 980, full: '100vw' };

function FocusOnOpen({ target }) {
  useEffect(() => { target.current?.focus(); }, [target]);
  return null;
}

export default function Modal({
  isOpen = false, onClose, title, description, children, size = 'md', className,
  showCloseButton = true, closeOnOverlayClick = true, closeOnEscape = true,
  closeLabel = 'Close modal', initialFocus, footer, maxHeight, width,
  'aria-label': ariaLabel,
}) {
  return (
    <Drawer
      isOpen={isOpen}
      onOpenChange={(open) => { if (!open) onClose?.(); }}
      isDismissable={!!onClose && closeOnOverlayClick}
      isKeyboardDismissDisabled={!onClose || !closeOnEscape}
      aria-label={ariaLabel ?? (title ? undefined : closeLabel)}
      className={className}
      overlayClassName="boardui-admin-drawer"
      panelStyle={{ maxWidth: width ?? WIDTHS[size] ?? WIDTHS.md, maxHeight }}
    >
      {(title || showCloseButton) && (
        <DrawerHeader title={title} description={description} closeLabel={closeLabel} showCloseButton={showCloseButton && !!onClose} />
      )}
      <DrawerBody>
        {initialFocus && <FocusOnOpen target={initialFocus} />}
        {children}
      </DrawerBody>
      {footer && <DrawerFooter>{footer}</DrawerFooter>}
    </Drawer>
  );
}
