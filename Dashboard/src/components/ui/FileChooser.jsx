import { useRef } from 'react';
import { RiUpload2Line } from '@remixicon/react';
import { Button } from '../base/buttons/button';

/** Opens the browser picker and passes actual files to the page's upload flow. */
export default function FileChooser({
  id, accept, multiple, disabled, busy, onFiles, children = 'Choose file', className, ...buttonProps
}) {
  const inputRef = useRef(null);
  return (
    <span data-boardui-component="" style={{ display: 'contents' }}>
      <input ref={inputRef} type="file" accept={accept} multiple={multiple} disabled={disabled || busy} hidden
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files || []);
          event.currentTarget.value = '';
          if (files.length) onFiles(files);
        }} />
      <Button id={id} type="button" variant="secondary" size="small" leadingIcon={RiUpload2Line}
        {...buttonProps} disabled={disabled || busy} aria-busy={busy || undefined} className={className}
        onClick={() => inputRef.current?.click()}>
        {children}
      </Button>
    </span>
  );
}
