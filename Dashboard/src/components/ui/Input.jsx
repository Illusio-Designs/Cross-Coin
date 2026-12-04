import React, { useId, forwardRef } from 'react';
import Select from './Select';
import { Label } from '../base/input/label';
import { inputElementClassName, inputFieldClassName } from '../base/input/input';
import { Button as BoardButton } from '../base/buttons/button';

const Input = forwardRef(({
  label,
  value,
  onChange,
  placeholder,
  type = 'text',
  size = 'md',
  variant = 'default',
  disabled = false,
  required = false,
  error = false,
  helperText,
  leftIcon,
  rightIcon,
  multiline = false,
  rows = 4,
  accept,
  className = '',
  name,
  id,
  options = [],
  ariaLabel = null,
  ariaDescribedBy = null,
  ...props
}, ref) => {
  const generatedId = useId();
  const fieldId = id || name || generatedId;
  const errorId = error ? `${fieldId}-error` : null;
  const helperId = helperText ? `${fieldId}-helper` : null;
  const describedById = [ariaDescribedBy, errorId, helperId].filter(Boolean).join(' ') || undefined;
  const fieldCls = [
    'input-field',
    inputElementClassName,
    `input-${size}`,
    variant !== 'default' && `input-${variant}`,
    error && 'input-error',
    disabled && 'input-disabled',
    leftIcon && 'input-with-left-icon',
    rightIcon && 'input-with-right-icon',
    className
  ].filter(Boolean).join(' ');

  const containerCls = ['input-container', disabled && 'input-container-disabled'].filter(Boolean).join(' ');

  const fieldSurface = inputFieldClassName({
    isFocusWithin: false, isHovered: false, isDisabled: disabled, isInvalid: !!error,
  }, size === 'sm' ? 'small' : 'medium');
  const labelNode = label && <Label className="input-label" htmlFor={fieldId} isRequired={required}>{label}</Label>;

  if (type === 'file') {
    return (
      <div className={containerCls} data-boardui-component="">
        {labelNode}
        <div className="input-file-container">
          <div className="input-file-wrapper">
            <input
              ref={ref}
              id={fieldId}
              type="file"
              onChange={onChange}
              accept={accept}
              required={required}
              className="input-file-input"
              name={name}
              disabled={disabled}
              aria-label={ariaLabel || label}
              aria-invalid={!!error}
              aria-describedby={describedById}
              aria-required={required}
              multiple
              {...props}
            />
            <div className="input-file-placeholder" aria-live="polite">
              {Array.isArray(value) && value.length > 0
                ? value.map((f, i) => f.name || (f.url && f.url.split('/').pop()) || `File ${i + 1}`).join(', ')
                : (value && value.name) || placeholder || 'Choose a file'}
            </div>
            <BoardButton variant="secondary" className="input-file-button" disabled={disabled} aria-label="Browse files">Browse</BoardButton>
          </div>
          {Array.isArray(value) && value.length > 0 && (
            <div className="input-file-preview-grid" role="region" aria-label="File previews">
              {value.map((f, i) => (
                <img
                  key={i}
                  src={f instanceof File ? URL.createObjectURL(f) : (f.url || f)}
                  alt={`Preview of ${f.name || f.url?.split('/').pop() || 'file'}`}
                  className="input-file-preview-image"
                />
              ))}
            </div>
          )}
        </div>
        {error && <div id={errorId} className="input-error-text" role="alert">{error}</div>}
        {helperText && <div id={helperId} className="input-helper-text">{helperText}</div>}
      </div>
    );
  }

  if (type === 'select') {
    return (
      <div className={containerCls} data-boardui-component="">
        {labelNode}
        <div className="input-wrapper">
          {leftIcon && <span className="input-left-icon" aria-hidden="true">{leftIcon}</span>}
          {/* The admin's own picker; onChange still receives { target: { name, value } }
              so existing `(e) => set(e.target.value)` handlers keep working. */}
          <Select
            ref={ref}
            id={fieldId}
            ariaLabel={ariaLabel || label}
            placeholder={placeholder}
            value={value}
            onChange={(v) => onChange?.({ target: { name, value: v ?? '' }, currentTarget: { name, value: v ?? '' } })}
            required={required}
            disabled={disabled}
            error={!!error}
            options={options || []}
          />
          {rightIcon && <span className="input-right-icon" aria-hidden="true">{rightIcon}</span>}
        </div>
        {error && <div id={errorId} className="input-error-text" role="alert">{error}</div>}
        {helperText && <div id={helperId} className="input-helper-text">{helperText}</div>}
      </div>
    );
  }

  if (multiline) {
    return (
      <div className={containerCls} data-boardui-component="">
        {labelNode}
        <div className={`input-wrapper boardui-field-surface ${fieldSurface}`}>
          <textarea
            ref={ref}
            id={fieldId}
            value={value}
            onChange={onChange}
            placeholder={placeholder}
            required={required}
            disabled={disabled}
            className={fieldCls}
            rows={rows}
            name={name}
            aria-label={ariaLabel || label}
            aria-invalid={!!error}
            aria-describedby={describedById}
            aria-required={required}
            {...props}
          />
        </div>
        {error && <div id={errorId} className="input-error-text" role="alert">{error}</div>}
        {helperText && <div id={helperId} className="input-helper-text">{helperText}</div>}
      </div>
    );
  }

  return (
    <div className={containerCls} data-boardui-component="">
      {labelNode}
      <div className={`input-wrapper boardui-field-surface ${fieldSurface}`}>
        {leftIcon && <span className="input-left-icon" aria-hidden="true">{leftIcon}</span>}
        <input
          ref={ref}
          id={fieldId}
          type={type}
          value={value}
          onChange={onChange}
          placeholder={placeholder}
          required={required}
          disabled={disabled}
          className={fieldCls}
          name={name}
          aria-label={ariaLabel || label}
          aria-invalid={!!error}
          aria-describedby={describedById}
          aria-required={required}
          {...props}
        />
        {rightIcon && <span className="input-right-icon" aria-hidden="true">{rightIcon}</span>}
      </div>
      {error && <div id={errorId} className="input-error-text" role="alert">{error}</div>}
      {helperText && <div id={helperId} className="input-helper-text">{helperText}</div>}
    </div>
  );
});

Input.displayName = 'Input';
export default Input;
