import React, { useState } from 'react';
import { ComboBox, ComboBoxItem } from '../base/combobox/combobox';
import { Button } from '../base/buttons/button';
import { TextareaBase } from '../base/textarea/textarea';
import FileChooser from '../ui/FileChooser';
import { productService } from '../../services';
import { showError } from '../../utils/toastNotification';
import { Skeleton } from '../ui/Skeleton';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'https://api.crosscoin.in';

// Pull the uploaded image URL out of the /api/products/upload-images response —
// the SAME endpoint/response the rich-text Editor and ProductAttributesEditor
// use, so behaviour is identical and no new upload mechanism is introduced.
function extractUploadedUrl(result) {
  const cand = result?.uploadedImages || result?.images || result?.data || result?.urls
    || result?.results || result?.uploaded || result?.files;
  const first = Array.isArray(cand) ? cand[0] : cand;
  if (!first) return null;
  const raw = typeof first === 'string'
    ? first
    : (first.url || first.image_url || first.path || first.src || first.location || null);
  if (!raw) return null;
  if (raw.startsWith('http') || raw.startsWith('data:')) return raw;
  if (raw.startsWith('/uploads/')) return `${API_URL}${raw}`;
  return `${API_URL}/uploads/products/${raw.replace(/^\/+/, '')}`;
}

// Reserved key inside the per-variation `attributes` object that holds a
// value → image URL map, keyed by the (lowercased) attribute name:
//   attributes._images = { "<attrKeyLower>": { "<value>": "<imageUrl>" } }
// It is stored alongside — never instead of — the existing string-array values,
// so storefront parsing of those arrays is unaffected and products with no
// images keep working unchanged.
const IMAGES_KEY = '_images';
const DESCRIPTION_KEY = '_scent_descriptions';
const SCENT_PHASES = [['top', 'First Impression'], ['heart', 'Scent Character'], ['base', 'Lingering Impression']];

const valueKey = (value) => `value:${value}`;

function AttributeValues({ name, values, selected, onChange }) {
  const [query, setQuery] = useState('');
  const custom = query.trim();
  const choices = [...new Set([...values, ...selected])];
  const items = choices.map((value) => ({ id: valueKey(value), value }));
  if (custom && !choices.some((value) => value.toLowerCase() === custom.toLowerCase())) {
    items.push({ id: 'create', value: custom, create: true });
  }

  return (
    <ComboBox
      label={name}
      selectionMode="multiple"
      menuTrigger="focus"
      defaultItems={items}
      value={selected.map(valueKey)}
      inputValue={query}
      onInputChange={setQuery}
      onChange={(keys) => {
        const next = keys.map((key) => key === 'create' ? custom : key.slice('value:'.length));
        onChange([...new Set(next)]);
        setQuery('');
      }}
      placeholder={`Select or create ${name}`}
      emptyMessage="No matching values"
    >
      {(item) => (
        <ComboBoxItem id={item.id} textValue={item.value}>
          {item.create ? `Create “${item.value}”` : item.value}
        </ComboBoxItem>
      )}
    </ComboBox>
  );
}

const AttributeSelector = ({
  variationIndex,
  attributes, // All attribute types (e.g., Size, Color) with their values
  selectedAttributes = {}, // default to empty object
  onChange, // Callback to update parent form data
  loading = false, // attribute list still loading in the parent
}) => {
  // Tracks which value cell is mid-upload, keyed "attrKeyLower::value".
  const [uploading, setUploading] = useState({});

  const emit = (next) => onChange(variationIndex, next);

  const handleAttributeChange = (attributeName, values) => emit((current = {}) => {
    const keyLower = attributeName.toLowerCase();
    const newAttributes = { ...current };
    newAttributes[keyLower] = values;

    // Prune any image entries for values that are no longer selected, so the
    // `_images` map never carries orphaned URLs. The map (and the whole object)
    // is propagated back to the parent intact.
    const prevImages = newAttributes[IMAGES_KEY] || {};
    const groupImages = prevImages[keyLower];
    if (groupImages) {
      const kept = {};
      values.forEach((v) => { if (groupImages[v]) kept[v] = groupImages[v]; });
      const nextImages = { ...prevImages };
      if (Object.keys(kept).length) nextImages[keyLower] = kept;
      else delete nextImages[keyLower];
      if (Object.keys(nextImages).length) newAttributes[IMAGES_KEY] = nextImages;
      else delete newAttributes[IMAGES_KEY];
    }

    return newAttributes;
  });

  const setValueImage = (keyLower, value, url) => emit((current = {}) => {
    if (url && !current[keyLower]?.includes(value)) return current;
    const nextImages = { ...(current[IMAGES_KEY] || {}) };
    const group = { ...(nextImages[keyLower] || {}) };
    if (url) group[value] = url;
    else delete group[value];
    if (Object.keys(group).length) nextImages[keyLower] = group;
    else delete nextImages[keyLower];

    const newAttributes = { ...current };
    if (Object.keys(nextImages).length) newAttributes[IMAGES_KEY] = nextImages;
    else delete newAttributes[IMAGES_KEY];
    return newAttributes;
  });

  const setPhaseDescription = (phase, description) => emit((current = {}) => ({
    ...current, [DESCRIPTION_KEY]: { ...(current[DESCRIPTION_KEY] || {}), [phase]: description },
  }));

  const handleUpload = async (keyLower, value, file) => {
    if (!file) return;
    const cellKey = `${keyLower}::${value}`;
    try {
      setUploading((u) => ({ ...u, [cellKey]: true }));
      const res = await productService.uploadImages([file]);
      const url = extractUploadedUrl(res);
      if (url) {
        setValueImage(keyLower, value, url);
      } else {
        showError('uploadFailed', 'Upload succeeded but no image URL was returned.');
      }
    } catch (err) {
      showError('uploadFailed', 'Image upload failed: ' + (err?.message || 'Unknown error'));
    } finally {
      setUploading((u) => {
        const n = { ...u };
        delete n[cellKey];
        return n;
      });
    }
  };

  // Attribute types not loaded yet: label + select shaped placeholders where
  // the pickers will appear (instead of an empty gap that then jumps).
  if (loading && Object.keys(attributes || {}).length === 0) {
    return (
      <div className="attribute-selector" role="status" aria-busy="true">
        <span className="ds-sr-only">Loading attributes…</span>
        {[0, 1].map((i) => (
          <div key={i} className="attribute-group" aria-hidden="true" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <Skeleton w={i ? 60 : 44} h={10} />
            <Skeleton w="100%" h={38} r={8} />
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="attribute-selector">
      {Object.entries(attributes).map(([attributeName, values]) => {
        // Normalize attributeName to lowercase for consistent access with selectedAttributes
        const normalizedAttributeName = attributeName.toLowerCase();
        const selectedValues = selectedAttributes[normalizedAttributeName] || [];
        const groupImages = selectedAttributes[IMAGES_KEY]?.[normalizedAttributeName] || {};
        const scentKey = normalizedAttributeName.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
        const showScentCopy = ['scent experience', 'the scent experience'].includes(scentKey) &&
          (selectedValues.length > 0 || selectedAttributes[DESCRIPTION_KEY]);

        return (
          <div key={attributeName} className="attribute-group">
            <AttributeValues name={attributeName} values={values} selected={selectedValues}
              onChange={(selected) => handleAttributeChange(attributeName, selected)} />

            {/* Per-value optional image. Lets each selected attribute value
                carry a thumbnail (e.g. a fragrance note picture) stored under
                attributes._images[key][value]; absent images change nothing. */}
            {selectedValues.length > 0 && (
              <div className="attribute-value-images" data-boardui-component="" style={{ marginTop: 8 }}>
                {selectedValues.map((value) => {
                  const cellKey = `${normalizedAttributeName}::${value}`;
                  const img = groupImages[value] || '';
                  return (
                    <div
                      key={value}
                      className="attr-value-row"
                      style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}
                    >
                      <span style={{ flex: 1, fontSize: 13 }}>{value}</span>
                      {img ? (
                        <img
                          src={img}
                          alt={value}
                          className="attr-note-thumb"
                          style={{ width: 36, height: 36, objectFit: 'cover', borderRadius: 6, border: '1px solid var(--ds-color-border)' }}
                        />
                      ) : null}
                      <FileChooser accept="image/*" busy={!!uploading[cellKey]}
                        aria-label={img ? `Replace image for ${value}` : `Upload image for ${value}`}
                        onFiles={([file]) => handleUpload(normalizedAttributeName, value, file)}>
                        {uploading[cellKey] ? 'Uploading…' : (img ? 'Replace' : 'Upload image')}
                      </FileChooser>
                      {img && (
                        <Button type="button" variant="secondary" size="small"
                          aria-label={`Remove image for ${value}`}
                          onClick={() => setValueImage(normalizedAttributeName, value, '')}>
                          Remove
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {showScentCopy && (
              <details className="pst-scent-copy" open>
                <summary>Fragrance phase descriptions</summary>
                {SCENT_PHASES.map(([key, label]) => (
                  <label key={key}>
                    {label}
                    <TextareaBase aria-label={`${label} description`} rows={3} maxLength={600}
                      placeholder="Leave blank to use the storefront description"
                      value={selectedAttributes[DESCRIPTION_KEY]?.[key] || ''}
                      onChange={(event) => setPhaseDescription(key, event.target.value)} />
                  </label>
                ))}
              </details>
            )}
          </div>
        );
      })}
    </div>
  );
};

export default AttributeSelector;
