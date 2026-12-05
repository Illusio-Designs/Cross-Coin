import { FileUpload } from '../base/file-upload/file-upload';
import { Button as BoardAction } from '../base/buttons/button';
import { Input } from '../base/input/input';
import { uploadPercent } from '../ui/UploadProgress';
import { productService } from '../../services';

export default function ProductDetailImageField({ image, onChange, onUploadingChange, disabled }) {
  const upload = async (file, reportProgress) => {
    if (file.type && !['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      throw new Error('Choose a JPG, PNG or WebP image.');
    }
    onUploadingChange(true);
    try {
      const result = await productService.uploadImages([file], event => reportProgress(uploadPercent(event)));
      const uploaded = result.uploadedImages?.[0];
      if (!uploaded?.url) throw new Error('The image could not be uploaded.');
      onChange({ url: uploaded.url, alt: image?.alt || '' });
    } finally {
      onUploadingChange(false);
    }
  };
  return <section className="pst-panel pst-sec">
    <h2>Product section image</h2>
    <p className="pst-help">Add an image after the benefits section on the product page. Save the product to publish your changes.</p>
    <FileUpload label={image ? 'Replace section image' : 'Upload section image'} disabled={disabled}
      allowedExtensions={['jpg', 'jpeg', 'png', 'webp']} maxBytes={5 * 1024 * 1024} upload={upload} />
    {image && <div className="pst-detail-image" data-boardui-component="">
      <img src={image.url} alt={image.alt || 'Product section image preview'} />
      <Input label="Image description" className="pst-board-field" size="small" value={image.alt || ''} maxLength={300}
        isDisabled={disabled} onChange={(alt) => onChange({ ...image, alt })} />
      <BoardAction variant="danger" size="small" wrapLabel={false} type="button" className="pst-btn pst-btn--sm pst-btn--danger" disabled={disabled} onClick={() => onChange(null)}>Remove section image</BoardAction>
    </div>}
  </section>;
}
