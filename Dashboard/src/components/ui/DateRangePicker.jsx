import { Button as BoardButton } from '../base/buttons/button';
import { useState, useRef, useEffect, useId } from 'react';
import { parseDate, startOfMonth, endOfMonth, today } from '@internationalized/date';
import { DateCalendar, DateRangeCalendar } from '../base/date-picker/date-calendar';

/* ── Icons ── */
const CalendarIcon = () => (
  <svg width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
    <rect x="3" y="4" width="18" height="18" rx="2" /><path d="M16 2v4M8 2v4M3 10h18" />
  </svg>
);
const ClearIcon = () => (
  <svg width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
  </svg>
);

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
  field = false, // expand within a form so scroll containers cannot clip the calendar
  id,
  invalid = false,
  single = false, // single-date mode: one click picks a date and closes
  minDate = '',   // 'YYYY-MM-DD' — dates before this are disabled
  maxDate = '',   // 'YYYY-MM-DD' — dates after this are disabled
  disabled = false,
  className = '',
}) => {
  const [open, setOpen] = useState(false);
  const [alignRight, setAlignRight] = useState(false);
  const ref = useRef(null);
  const triggerRef = useRef(null);
  const calendarId = useId();
  const start = calendarDate(startDate);
  const end = calendarDate(endDate);
  const min = calendarDate(minDate);
  const max = calendarDate(maxDate);
  const hasValue = start || end;

  function closeAndFocus() {
    setOpen(false);
    triggerRef.current?.focus();
  }

  // Approx. dropdown width (presets sidebar + calendar). Used to decide which
  // way to open so the calendar half never gets clipped off-screen.
  const DROPDOWN_WIDTH = 480;

  // Close on outside click
  useEffect(() => {
    if (disabled) { setOpen(false); return; }
    if (!open) return;
    const handler = (event) => { if (!ref.current?.contains(event.target)) setOpen(false); };
    document.addEventListener('pointerdown', handler);
    return () => document.removeEventListener('pointerdown', handler);
  }, [disabled, open]);

  const handleToggle = () => {
    if (!open) {
      // If a left-anchored dropdown would spill past the right edge (e.g. the
      // trigger sits at the top-right of the dashboard), open it rightward so
      // the whole presets + calendar panel stays on-screen.
      if (typeof window !== 'undefined' && ref.current) {
        const rect = ref.current.getBoundingClientRect();
        setAlignRight(rect.left + DROPDOWN_WIDTH > window.innerWidth);
      }
    }
    setOpen(!open);
  };

  function commitRange(range) {
    onStartChange?.(range.start.toString());
    onEndChange?.(range.end.toString());
    if (!onApply) closeAndFocus();
  }

  function handlePreset(getRange) {
    const range = getRange(today(TIME_ZONE));
    commitRange({
      start: constrain(range.start, min, max),
      end: constrain(range.end, min, max),
    });
  }

  const handleApply = () => {
    onApply?.();
    closeAndFocus();
  };

  const handleClear = () => {
    onClear?.();
    closeAndFocus();
  };

  const calendarProps = {
    className: 'drp-board-calendar',
    'aria-label': label || (single ? 'Choose date' : 'Choose date range'),
    minValue: min,
    maxValue: max,
    defaultFocusedValue: constrain(start || end || today(TIME_ZONE), min, max),
  };

  return (
    <div
      data-boardui-component=""
      ref={ref}
      className={['drp', (inline || field) && 'drp--inline', field && 'drp--field', className].filter(Boolean).join(' ')}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.stopPropagation();
        closeAndFocus();
      }}
    >
      {label && (
        <div className="drp-label">
          {showIcon && <CalendarIcon />}
          <span>{label}</span>
        </div>
      )}

      <div className="drp-trigger-row">
        <BoardButton variant="secondary" wrapLabel={false} type="button" className={`drp-trigger ${open ? 'drp-trigger--active' : ''}`} onClick={handleToggle}
          id={id} ref={triggerRef} aria-invalid={invalid || undefined}
          aria-controls={open && !disabled ? calendarId : undefined}
          disabled={disabled} aria-expanded={open && !disabled}
          aria-label={single && label ? `${label} ${start ? formatDisplay(start) : 'Select date'}` : undefined}>
          <CalendarIcon />
          <span className="drp-trigger-text">
            {single
              ? (start ? formatDisplay(start) : 'Select date')
              : start && end
                ? `${formatDisplay(start)}  —  ${formatDisplay(end)}`
                : start
                  ? `${formatDisplay(start)}  —  Select end`
                  : 'Select dates'}
          </span>
        </BoardButton>

        {onClear && hasValue && (
          <BoardButton variant="secondary" wrapLabel={false} type="button" className="drp-clear-btn" onClick={handleClear} disabled={disabled}>
            <ClearIcon /> Clear
          </BoardButton>
        )}

        {onApply && (
          <BoardButton variant="primary" wrapLabel={false} type="button" className="drp-apply-btn" onClick={handleApply} disabled={disabled}>
            Apply
          </BoardButton>
        )}
      </div>

      {open && !disabled && (
        <div className={`drp-dropdown${alignRight ? ' drp-dropdown--right' : ''}`} id={calendarId}>
          <div className="drp-dropdown-body">
            {/* Presets — range mode only */}
            {!single && (
              <div className="drp-presets">
                <span className="drp-presets-title">Quick Select</span>
                {PRESETS.map(([name, getRange]) => (
                  <BoardButton variant="secondary" wrapLabel={false} key={name} type="button" className="drp-preset-btn" onClick={() => handlePreset(getRange)}>
                    {name}
                  </BoardButton>
                ))}
              </div>
            )}

            <div className="drp-cal-wrap">
              {single ? (
                <DateCalendar
                  {...calendarProps}
                  value={start ?? null}
                  onChange={(date) => {
                    onStartChange?.(date.toString());
                    if (!onApply) closeAndFocus();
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
          </div>
        </div>
      )}
    </div>
  );
};

export default DateRangePicker;
