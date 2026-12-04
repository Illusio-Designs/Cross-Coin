import UploadProgress, { uploadPercent } from '../ui/UploadProgress';
import { TextareaBase } from '../base/textarea/textarea';
import FileChooser from '../ui/FileChooser';
import { Button as BoardAction } from '../base/buttons/button';
import { useId, useState } from 'react';
import { productService } from '../../services';
import ExistingProductVideoPicker from './ExistingProductVideoPicker';
import { MAX_PRODUCT_VIDEOS } from './productVideoData';

const MAX_BYTES = 50 * 1024 * 1024;

export default function ProductVideoFields({ productId, videos = [], onChange, onUploadingChange, disabled = false }) {
  const fieldId = useId();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [percent, setPercent] = useState(null);
  const [error, setError] = useState('');
  const update = (index, patch) => onChange(videos.map((video, i) => i === index ? { ...video, ...patch } : video));

  const upload = async (files, index = null) => {
    setError('');
    const isCover = index !== null;
    if (!isCover && videos.length + files.length > MAX_PRODUCT_VIDEOS) { setError(`Add up to ${MAX_PRODUCT_VIDEOS} videos per product.`); return; }
    if (files.some((file) => isCover
      ? !['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024
      : !['video/mp4', 'video/webm'].includes(file.type) || file.size > MAX_BYTES)) {
      setError(isCover ? 'Choose a JPG, PNG or WebP cover up to 5 MB.' : 'Choose MP4 or WebM videos up to 50 MB each.');
      return;
    }
    setPercent(null);
    setBusy(true);
    onUploadingChange(true);
    const onProgress = event => setPercent(uploadPercent(event));
    try {
      const result = isCover ? await productService.uploadImages(files, onProgress) : await productService.uploadVideos(files, onProgress);
      const uploaded = result.uploadedImages || [];
      if (uploaded.length !== files.length || uploaded.some((file) => !file.url)) throw new Error('Upload incomplete. Please try again.');
      if (isCover) update(index, { poster: uploaded[0].url });
      else onChange([...videos, ...uploaded.map((file) => ({ url: file.url, caption: '', poster: '' }))]);
    } catch (err) { setError(err?.message || 'Upload failed. Please try again.'); }
    finally { setBusy(false); onUploadingChange(false); }
  };
  const locked = busy || disabled;

  return (
    <section id="pst-sec-videos" className="pst-panel pst-sec">
      <h2>Product videos</h2>
      <p className="pst-help">Add up to {MAX_PRODUCT_VIDEOS} portrait videos (MP4 or WebM, 50 MB each). They appear on CrossCoin, Morbix and Soxbae product pages. Save the product to publish them.</p>
      <FileChooser accept="video/mp4,video/webm" multiple busy={busy}
        disabled={disabled || videos.length >= MAX_PRODUCT_VIDEOS} onFiles={upload}>
        {busy ? 'Uploading…' : 'Upload videos'}
      </FileChooser>
      <BoardAction variant="secondary" wrapLabel={false} type="button" className="pst-btn" disabled={locked || videos.length >= MAX_PRODUCT_VIDEOS} onClick={() => setPickerOpen(value => !value)}>Choose from another product</BoardAction>
      {pickerOpen && <ExistingProductVideoPicker productId={productId} videos={videos} disabled={locked}
        onClose={() => setPickerOpen(false)}
        onAdd={(selected) => { onChange([...videos, ...selected]); setPickerOpen(false); }} />}
      {busy && <UploadProgress percent={percent} />}
      {error && <p role="alert" className="pst-video-error">{error}</p>}
      {!videos.length && <p className="pst-help">No videos added. The video section stays hidden until you add one.</p>}
      <div className="pst-video-grid">
        {videos.map((video, index) => (
          <div className="pst-video-card" key={`${video.url}-${index}`}>
            <video src={video.url} poster={video.poster || undefined} controls playsInline preload="metadata" aria-label={`Product video ${index + 1}`} />
            <div className="pst-field"><label htmlFor={`${fieldId}-${index}-caption`}>Caption</label>
              <TextareaBase id={`${fieldId}-${index}-caption`} value={video.caption || ''} maxLength={300} rows={3} disabled={locked} onChange={(event) => update(index, { caption: event.target.value })} placeholder="Add a caption beneath this video" />
            </div>
            <FileChooser accept="image/jpeg,image/png,image/webp" disabled={locked}
              onFiles={(files) => upload(files, index)}>
              {video.poster ? 'Replace cover' : 'Upload cover (optional)'}
            </FileChooser>
            {video.poster && <BoardAction variant="ghost" wrapLabel={false} type="button" className="pst-link" disabled={locked} onClick={() => update(index, { poster: '' })}>Remove cover</BoardAction>}
            <div className="pst-video-actions">
              <BoardAction variant="secondary" size="small" wrapLabel={false} type="button" className="pst-btn pst-btn--sm" disabled={locked || index === 0} onClick={() => { const next = [...videos]; [next[index - 1], next[index]] = [next[index], next[index - 1]]; onChange(next); }}>Move earlier</BoardAction>
              <BoardAction variant="danger" size="small" wrapLabel={false} type="button" className="pst-btn pst-btn--sm pst-btn--danger" disabled={locked} onClick={() => onChange(videos.filter((_, i) => i !== index))}>Remove video</BoardAction>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
