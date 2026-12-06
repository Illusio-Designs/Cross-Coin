import { Button as BoardButton } from '../base/buttons/button';
import { Popover, PopoverTrigger } from '../base/popover/popover';
import { RiCalendarLine, RiCloseLine } from '@remixicon/react';
import { useState, useEffect, useId } from 'react';
import { parseDate, startOfMonth, endOfMonth, today } from '@internationalized/date';
import { DateCalendar, DateRangeCalendar } from '../base/date-picker/date-calendar';
import { popoverClassName, triggerButtonClassName } from '../base/date-picker/shared';

const TIME_ZONE = 'Asia/Kolkata';

function calendarDate(value) {
  if (!value) return undefined;
  try {
    return parseDate(value);
  } catch {
    return undefined;
  }
}

const dayLabel = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: TIME_ZONE,
});

function formatDisplay(date) {
  return date ? dayLabel.format(date.toDate(TIME_ZONE)) : '';
}

const PRESETS = [
  ['Today', (now) => ({ start: now, end: now })],
  ['Yesterday', (now) => {
    const yesterday = now.subtract({ days: 1 });
    return { start: yesterday, end: yesterday };
  }],
  ['Last 7 Days', (now) => ({ start: now.subtract({ days: 6 }), end: now })],
  ['Last 30 Days', (now) => ({ start: now.subtract({ days: 29 }), end: now })],
  ['This Month', (now) => ({ start: startOfMonth(now), end: now })],
  ['Last Month', (now) => {
    const previous = now.subtract({ months: 1 });
    return { start: startOfMonth(previous), end: endOfMonth(previous) };
  }],
];

function constrain(date, min, max) {
  if (min && date.compare(min) < 0) return min;
  if (max && date.compare(max) > 0) return max;
  return date;
}

/**
 * BoardUI calendar adapter for dashboard forms and IST date filters.
 */
const DateRangePicker = ({
  startDate = '',
  endDate = '',
  onStartChange,
  onEndChange,
  onClear,
  onApply,
  label = 'Date Range',
  showIcon = true,
  inline = false,
  field = false,
  id,
  invalid = false,
  single = false, // single-date mode: one click picks a date and closes
  minDate = '',   // 'YYYY-MM-DD' — dates before this are disabled
  maxDate = '',   // 'YYYY-MM-DD' — dates after this are disabled
  disabled = false,
  className = '',
}) => {
  const [open, setOpen] = useState(false);
  const labelId = useId();
  const valueId = useId();
  const start = calendarDate(startDate);
  const end = calendarDate(endDate);
  const min = calendarDate(minDate);
  const max = calendarDate(maxDate);
  const hasValue = start || end;

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  function commitRange(range) {
    onStartChange?.(range.start.toString());
    onEndChange?.(range.end.toString());
    if (!onApply) setOpen(false);
  }

  function boundedPreset(getRange) {
    const range = getRange(today(TIME_ZONE));
    return {
      start: constrain(range.start, min, max),
      end: constrain(range.end, min, max),
    };
  }

  const handleApply = () => {
    onApply?.();
    setOpen(false);
  };

  const handleClear = () => {
    onClear?.();
    setOpen(false);
  };

  const calendarProps = {
    className: 'drp-board-calendar',
    bare: true,
    autoFocus: true,
    'aria-label': label || (single ? 'Choose date' : 'Choose date range'),
    minValue: min,
    maxValue: max,
    defaultFocusedValue: constrain(start || end || today(TIME_ZONE), min, max),
  };

  return (
    <div
      data-boardui-component=""
      className={['drp', (inline || field) && 'drp--inline', field && 'drp--field', className].filter(Boolean).join(' ')}
    >
      {label && (
        <div className="drp-label" id={labelId}>
          <span>{label}</span>
        </div>
      )}

      <div className="drp-trigger-row">
        <PopoverTrigger isOpen={open && !disabled} onOpenChange={(next) => setOpen(next && !disabled)}>
          <BoardButton variant="secondary" size="small" wrapLabel={false} className={`drp-trigger ${triggerButtonClassName}`} leadingIcon={showIcon ? RiCalendarLine : undefined}
            id={id} aria-invalid={invalid || undefined} disabled={disabled}
            aria-labelledby={label ? `${labelId} ${valueId}` : undefined}>
            <span className="drp-trigger-text" id={valueId}>
              {single
                ? (start ? formatDisplay(start) : 'Select date')
                : start && end
                  ? `${formatDisplay(start)}  —  ${formatDisplay(end)}`
                  : start
                    ? `${formatDisplay(start)}  —  Select end`
                    : 'Select dates'}
            </span>
          </BoardButton>
          <Popover placement="bottom start" containerPadding={10}
            aria-label={label || (single ? 'Choose date' : 'Choose date range')}
            className={`${popoverClassName} drp-board-popover${single ? '' : ' drp-board-popover--range'}`}
            dialogClassName="drp-board-content">
            {!single && (
              <div className="drp-presets" role="group" aria-label="Date presets">
                {PRESETS.map(([name, getRange]) => {
                  const range = boundedPreset(getRange);
                  const selected = Boolean(start?.compare(range.start) === 0 && end?.compare(range.end) === 0);
                  return (
                    <BoardButton variant={selected ? 'secondary' : 'ghost'} size="small" key={name}
                      aria-pressed={selected} className="drp-preset-btn" onClick={() => commitRange(range)}>
                      {name}
                    </BoardButton>
                  );
                })}
              </div>
            )}

            <div className="drp-cal-wrap">
              {single ? (
                <DateCalendar
                  {...calendarProps}
                  value={start ?? null}
                  onChange={(date) => {
                    onStartChange?.(date.toString());
                    if (!onApply) setOpen(false);
                  }}
                />
              ) : (
                <DateRangeCalendar
                  {...calendarProps}
                  visibleMonths={1}
                  value={start && end ? { start, end } : null}
                  onChange={commitRange}
                />
              )}
            </div>
          </Popover>
        </PopoverTrigger>
        {onClear && hasValue && (
          <BoardButton variant="secondary" size="small" leadingIcon={RiCloseLine} onClick={handleClear} disabled={disabled}>Clear</BoardButton>
        )}
        {onApply && (
          <BoardButton variant="primary" size="small" onClick={handleApply} disabled={disabled}>Apply</BoardButton>
        )}
      </div>
    </div>
  );
};

export default DateRangePicker;
