import { ProgressBar } from '../base/progress/progress';

export function uploadPercent({ loaded, total }) {
  return total > 0 ? Math.min(100, Math.round(100 * loaded / total)) : null;
}

export default function UploadProgress({ percent, label = 'File upload' }) {
  const processing = percent === 100;
  return <ProgressBar data-boardui-component="" className="boardui-upload-progress" label={label}
    value={percent ?? 0} isIndeterminate={percent == null || processing}
    description={processing ? 'Processing on the server…' : undefined} />;
}
