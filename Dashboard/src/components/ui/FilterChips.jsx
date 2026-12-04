import { useEffect, useRef } from 'react';
import { SegmentedControl, SegmentedControlItem } from '../base/segmented-control/segmented-control';
import clsx from '../Dashboard/primitives/_clsx';

const formatCount = (value) => typeof value === 'number' ? value.toLocaleString('en-IN') : value;

/** Single-select dashboard navigation and filters with optional result counts. */
export default function FilterChips({ items = [], value, onChange, ariaLabel = 'Filter', controls, className }) {
  const listRef = useRef(null);
  const activeIndex = items.findIndex((item) => item.value === value);

  useEffect(() => {
    const list = listRef.current;
    const reveal = () => {
      const active = list?.querySelector('[data-selected]');
      if (!active || list.scrollWidth <= list.clientWidth) return;
      const viewport = list.getBoundingClientRect();
      const button = active.getBoundingClientRect();
      const { paddingLeft, paddingRight } = window.getComputedStyle(list);
      const left = viewport.left + list.clientLeft + parseFloat(paddingLeft);
      const right = viewport.left + list.clientLeft + list.clientWidth - parseFloat(paddingRight);
      if (button.left < left) list.scrollLeft += button.left - left;
      else if (button.right > right) list.scrollLeft += button.right - right;
    };
    reveal();
    window.addEventListener('resize', reveal);
    return () => window.removeEventListener('resize', reveal);
  }, [activeIndex]);

  const select = (keys) => {
    const key = keys.values().next().value;
    const item = items.find((option) => String(option.value) === key);
    if (item && item.value !== value) onChange?.(item.value);
  };

  return (
    <SegmentedControl
      data-boardui-component=""
      ref={listRef}
      className={clsx('ui-chips', 'boardui-filter-segments', className)}
      aria-label={ariaLabel}
      selectedKeys={activeIndex === -1 ? [] : [String(items[activeIndex].value)]}
      onSelectionChange={select}
    >
      {items.map((item) => (
        <SegmentedControlItem
          key={String(item.value)}
          id={String(item.value)}
          aria-controls={controls}
          isDisabled={item.disabled}
          className="ui-chip"
        >
          {item.label}
          {item.count != null && <b className="ui-chip__count">{formatCount(item.count)}</b>}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}
