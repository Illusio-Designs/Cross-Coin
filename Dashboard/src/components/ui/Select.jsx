import { useId } from 'react';
import { Button as BoardButton } from '../base/buttons/button';
import { ComboBox, ComboBoxItem } from '../base/combobox/combobox';
import BoardChoice, { optionKey } from './BoardChoice';

export default function Select({
  options = [], value, onChange, placeholder = 'Select an option',
  multiple = false, searchable = false, disabled = false, error = false,
  size = 'md', className, label, required = false, helperText, clearable = false,
  id, ref, ariaLabel,
}) {
  const generatedId = useId();
  const inputId = id || generatedId;
  const descriptionId = error || helperText ? `${inputId}-hint` : undefined;
  const useSearch = searchable || multiple;
  const values = multiple ? (Array.isArray(value) ? value : []) : [value];
  const selected = options.filter((item) => values.includes(item.value));
  const common = { label, placeholder };
  const clear = clearable && selected.length > 0 && !disabled ? (
    <BoardButton variant="ghost" size="small" onClick={() => onChange?.(multiple ? [] : null)}>Clear</BoardButton>
  ) : null;

  return (
    <div className="sel-container" data-boardui-component="">
      <div className={clear ? 'boardui-select-clearable' : undefined}>
        {useSearch ? (
          <ComboBox
            {...common}
            inputId={inputId}
            inputRef={ref}
            aria-label={!label ? ariaLabel || placeholder : undefined}
            aria-describedby={descriptionId}
            defaultItems={options}
            selectionMode={multiple ? 'multiple' : 'single'}
            value={multiple ? selected.map((item) => optionKey(item.value)) : selected.length ? optionKey(selected[0].value) : null}
            onChange={(keys) => {
              if (multiple) onChange?.(keys.map((key) => options.find((option) => optionKey(option.value) === key)?.value));
              else onChange?.(options.find((option) => optionKey(option.value) === keys)?.value ?? null);
            }}
            menuTrigger="focus"
            isDisabled={disabled}
            isRequired={required}
            isInvalid={!!error}
            validationBehavior="aria"
            size={size === 'sm' ? 'small' : 'medium'}
            className={className}
          >
            {(option) => (
              <ComboBoxItem id={optionKey(option.value)} isDisabled={option.disabled}
                textValue={typeof option.label === 'string' ? option.label : String(option.value)}>
                {option.label}
              </ComboBoxItem>
            )}
          </ComboBox>
        ) : (
          <BoardChoice
            {...common}
            options={options}
            value={value}
            onChange={onChange}
            ariaLabel={ariaLabel}
            disabled={disabled}
            required={required}
            error={error}
            size={size}
            id={inputId}
            triggerRef={ref}
            descriptionId={descriptionId}
            triggerClassName={['boardui-choice-trigger', size === 'lg' && 'boardui-choice-large', className].filter(Boolean).join(' ')}
          />
        )}
        {clear}
      </div>
      {descriptionId && <div id={descriptionId} className={error ? 'sel-error-text' : 'sel-helper-text'}>{error || helperText}</div>}
    </div>
  );
}
