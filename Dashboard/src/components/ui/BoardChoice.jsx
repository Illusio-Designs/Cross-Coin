import { Select, SelectItem } from '../base/select/select';

export const optionKey = (value) => `${typeof value}:${String(value)}`;

export default function BoardChoice({
  options = [], value, onChange, placeholder = 'Select an option',
  label, ariaLabel, disabled, required, error, size, className, triggerClassName,
  triggerRef, id, descriptionId, coerceValue = false,
}) {
  const selected = options.find((option) => (
    option.value === value ||
    (coerceValue && option.value != null && value != null && String(option.value) === String(value))
  ));

  return (
    <Select
      label={label}
      aria-label={!label ? ariaLabel || placeholder : undefined}
      placeholder={placeholder}
      value={selected ? optionKey(selected.value) : null}
      onChange={(key) => {
        const option = options.find((item) => optionKey(item.value) === key);
        if (option) onChange?.(option.value);
      }}
      isDisabled={disabled}
      isRequired={required}
      isInvalid={!!error}
      validationBehavior="aria"
      size={size === 'sm' ? 'sm' : 'md'}
      className={className}
      triggerClassName={triggerClassName}
      buttonRef={triggerRef}
      buttonId={id}
      descriptionId={descriptionId}
    >
      {options.map((option) => (
        <SelectItem key={optionKey(option.value)} id={optionKey(option.value)}
          textValue={typeof option.label === 'string' ? option.label : String(option.value)}
          isDisabled={option.disabled}>
          {option.label}
        </SelectItem>
      ))}
    </Select>
  );
}
