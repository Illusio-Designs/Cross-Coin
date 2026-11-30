'use client';

import { useEffect, useId, useState } from 'react';

const MAX_PHOTOS = 5;
const MAX_PHOTO_SIZE = 5 * 1024 * 1024;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

export default function ReviewPhotoPicker({ photos, onChange, disabled }) {
  const id = useId();
  const [error, setError] = useState('');
  const [previews, setPreviews] = useState([]);

  useEffect(() => {
    const urls = photos.map((photo) => URL.createObjectURL(photo));
    setPreviews(urls);
    return () => urls.forEach((url) => URL.revokeObjectURL(url));
  }, [photos]);

  function addPhotos(event) {
    const selected = Array.from(event.currentTarget.files);
    event.currentTarget.value = '';
    if (!selected.length) return;

    if (photos.length + selected.length > MAX_PHOTOS) {
      setError('You can add up to 5 photos.');
      return;
    }
    if (selected.some((photo) => !PHOTO_TYPES.includes(photo.type))) {
      setError('Please choose JPG, PNG or WebP photos.');
      return;
    }
    if (selected.some((photo) => photo.size > MAX_PHOTO_SIZE)) {
      setError('Each photo must be 5 MB or smaller.');
      return;
    }

    onChange([...photos, ...selected]);
    setError('');
  }

  function removePhoto(index) {
    onChange(photos.filter((_, position) => position !== index));
    setError('');
  }

  return (
    <div className="review-photos">
      <label htmlFor={id}>Add photos (optional)</label>
      <input
        id={id}
        type="file"
        accept={PHOTO_TYPES.join(',')}
        multiple
        disabled={disabled || photos.length >= MAX_PHOTOS}
        aria-describedby={`${id}-help`}
        onChange={addPhotos}
      />
      <p id={`${id}-help`}>Up to 5 photos. JPG, PNG or WebP, 5 MB each. Photos appear after your review is approved.</p>
      {error && <p className="review-photos__error" role="alert">{error}</p>}
      {previews.length > 0 && (
        <ul aria-label="Selected photos">
          {previews.map((url, index) => (
            <li key={url}>
              <img src={url} alt={`Selected review photo ${index + 1}`} width={64} height={64} />
              <button type="button" onClick={() => removePhoto(index)} disabled={disabled} aria-label={`Remove photo ${index + 1}`}>×</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
