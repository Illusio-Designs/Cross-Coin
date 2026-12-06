import { RiInformationLine } from '@remixicon/react';
import { IconButton } from '../base/buttons/icon-button';
import { Popover, PopoverTrigger } from '../base/popover/popover';

export default function InfoPopover({ label = 'About this section', children }) {
  if (!children) return null;

  return (
    <PopoverTrigger>
      <IconButton data-boardui-component="" icon={RiInformationLine} size="small" aria-label={label} className="boardui-info-trigger" />
      <Popover aria-label={label} placement="bottom start" showArrow dialogClassName="boardui-info-content">
        {children}
      </Popover>
    </PopoverTrigger>
  );
}
