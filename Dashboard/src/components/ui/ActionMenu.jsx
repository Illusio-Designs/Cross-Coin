import { useMemo, useRef, useState } from 'react';
import { Popover, Menu, MenuItem } from 'react-aria-components';
import { RiMoreFill } from '@remixicon/react';
import { IconButton } from '../base/buttons/icon-button';
import { Drawer } from '../base/drawer/drawer';
import { ContextMenu, ContextMenuItem, ContextMenuTrigger } from '../base/context-menu/context-menu';
import { MENU_POPOVER_SURFACE, MENU_POPOVER_COMPACT, MENU_ITEM, MENU_ITEM_COMPACT, MENU_ITEM_INTERACTIVE } from '../base/dropdown/menu-styles';
import { useDismissOnOutsidePress } from '../../utils/use-dismiss-on-outside-press';

export default function ActionMenu({ label, menuLabel = label, items, className, contextMenu = false }) {
  const [open, setOpen] = useState(false);
  const [autoFocus, setAutoFocus] = useState('first');
  const [isCompact, setIsCompact] = useState(false);
  const triggerRef = useRef(null);
  const popoverRef = useRef(null);
  const refs = useMemo(() => [triggerRef, popoverRef], []);
  useDismissOnOutsidePress(open && !isCompact, () => setOpen(false), refs);

  const actions = items.filter(Boolean);
  if (!actions.length) return null;

  const choose = (key) => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
    actions.find(item => item.label === key)?.onClick();
  };

  const openMenu = (focus) => {
    setIsCompact(window.matchMedia('(max-width: 640px)').matches);
    setAutoFocus(focus);
    setOpen(true);
  };
  const content = (
    <Menu aria-label={menuLabel} autoFocus={autoFocus} onAction={choose}
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }}>
      {actions.map(item => (
        <MenuItem key={item.label} id={item.label} textValue={item.label} isDisabled={item.disabled}
          className={`${MENU_ITEM} ${MENU_ITEM_COMPACT} ${MENU_ITEM_INTERACTIVE}${item.danger ? ' text-text-destructive' : ''}`}>
          {item.icon}{item.label}
        </MenuItem>
      ))}
    </Menu>
  );
  const dropdown = (
    <span data-boardui-component="" onClick={event => event.stopPropagation()}>
      <IconButton ref={triggerRef} icon={RiMoreFill} size="small" className={className} aria-label={label}
        aria-haspopup={isCompact ? 'dialog' : 'menu'} aria-expanded={open}
        onClick={() => { if (open) setOpen(false); else openMenu('first'); }}
        onKeyDown={event => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          openMenu(event.key === 'ArrowUp' ? 'last' : 'first');
        }} />
      {isCompact ? (
        <Drawer placement="bottom" isOpen={open} onOpenChange={setOpen} aria-label={menuLabel}
          className="boardui-table-action-drawer">
          {content}
        </Drawer>
      ) : (
        <Popover triggerRef={triggerRef} ref={popoverRef} isOpen={open} onOpenChange={setOpen} isNonModal
          placement="bottom end" data-boardui-component="" data-boardui-select-popover=""
          className={`${MENU_POPOVER_SURFACE} ${MENU_POPOVER_COMPACT} boardui-table-actions`}>
          {content}
        </Popover>
      )}
    </span>
  );
  if (!contextMenu) return dropdown;
  return (
    <ContextMenuTrigger onOpenChange={isOpen => { if (isOpen) setOpen(false); }}>
      {dropdown}
      <ContextMenu aria-label={menuLabel} onAction={choose}>
        {actions.map(item => (
          <ContextMenuItem key={item.label} id={item.label} textValue={item.label}
            isDisabled={item.disabled} variant={item.danger ? 'danger' : 'default'}>
            {item.label}
          </ContextMenuItem>
        ))}
      </ContextMenu>
    </ContextMenuTrigger>
  );
}
