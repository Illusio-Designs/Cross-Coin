import { Checkbox } from '../base/checkbox/checkbox';
import { Button as BoardAction } from '../base/buttons/button';
import { Input } from '../base/input/input';
import { useEffect, useState } from 'react';
import Select from '../ui/Select';
import { productService } from '../../services';
import { MAX_PRODUCT_VIDEOS, videosForProduct } from './productVideoData';

export default function ExistingProductVideoPicker({ productId, videos, onAdd, onClose, disabled }) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [products, setProducts] = useState([]);
  const [pages, setPages] = useState(1);
  const [sourceId, setSourceId] = useState('');
  const [available, setAvailable] = useState([]);
  const [selected, setSelected] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadingVideos, setLoadingVideos] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    const timer = setTimeout(() => {
      productService.getAllProducts(page, 20, search.trim(), controller.signal, true, '', true)
        .then(result => {
          if (controller.signal.aborted) return;
          setProducts((result.products || result.data || []).filter(product => String(product.id) !== String(productId)));
          setPages(Math.max(1, Number(result.pages) || 1));
          setError('');
        })
        .catch(err => { if (!controller.signal.aborted) setError(err?.message || 'Could not load products.'); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [page, search, productId]);

  useEffect(() => {
    setAvailable([]);
    setSelected([]);
    if (!sourceId) { setLoadingVideos(false); return; }
    const controller = new AbortController();
    setLoadingVideos(true);
    setError('');
    productService.getProduct(sourceId, controller.signal)
      .then(product => { if (!controller.signal.aborted) setAvailable(videosForProduct(product).filter((video, index, all) => all.findIndex(other => other.url === video.url) === index)); })
      .catch(err => { if (!controller.signal.aborted) setError(err?.message || 'Could not load videos.'); })
      .finally(() => { if (!controller.signal.aborted) setLoadingVideos(false); });
    return () => controller.abort();
  }, [sourceId]);

  const remaining = Math.max(0, MAX_PRODUCT_VIDEOS - videos.length);
  const add = () => {
    const chosen = available.filter(video => selected.includes(video.url) && !videos.some(existing => existing.url === video.url));
    const unique = chosen.filter((video, index) => chosen.findIndex(other => other.url === video.url) === index);
    if (!unique.length) return;
    if (unique.length > remaining) { setError(`A product can have up to ${MAX_PRODUCT_VIDEOS} videos.`); return; }
    onAdd(unique.map(video => ({ ...video })));
  };

  return (
    <div className="pst-video-picker" data-boardui-component="">
      <div className="pst-sec-head"><h3>Use videos from another product</h3><BoardAction variant="secondary" size="small" wrapLabel={false} type="button" className="pst-btn pst-btn--sm" onClick={onClose} disabled={disabled}>Close video picker</BoardAction></div>
      <Input label="Search products for videos" className="pst-board-field" size="small" type="search" value={search} isDisabled={disabled}
        onChange={(value) => { setSearch(value); setPage(1); setSourceId(''); }} placeholder="Search by product name" />
      <Select label="Source product" className="pst-source-product" value={sourceId} disabled={disabled || loading}
        onChange={(value) => setSourceId(value ?? '')} placeholder={loading ? 'Loading products…' : 'Choose a product'}
        options={[
          { value: '', label: loading ? 'Loading products…' : 'Choose a product' },
          ...products.map(product => ({ value: String(product.id), label: `${product.name} (#${product.id})` })),
        ]} />
      {pages > 1 && <div className="pst-video-actions">
        <BoardAction variant="secondary" size="small" wrapLabel={false} type="button" className="pst-btn pst-btn--sm" disabled={disabled || loading || page === 1} onClick={() => { setPage(value => value - 1); setSourceId(''); }}>Previous products</BoardAction>
        <span>Page {page} of {pages}</span>
        <BoardAction variant="secondary" size="small" wrapLabel={false} type="button" className="pst-btn pst-btn--sm" disabled={disabled || loading || page >= pages} onClick={() => { setPage(value => value + 1); setSourceId(''); }}>Next products</BoardAction>
      </div>}
      {error && <p role="alert" className="pst-video-error">{error}</p>}
      {loadingVideos && <p role="status">Loading product videos…</p>}
      {sourceId && !loadingVideos && !error && !available.length && <p className="pst-help">This product has no saved videos. Choose another product.</p>}
      <div className="pst-video-grid">
        {available.map((video, index) => {
          const alreadyAdded = videos.some(existing => existing.url === video.url);
          const checked = selected.includes(video.url);
          return <div className="pst-video-card" key={`${video.url}-${index}`}>
            <video src={video.url} poster={video.poster || undefined} controls playsInline preload="none" aria-label={`Existing video ${index + 1}`} />
            <Checkbox size="sm" isSelected={checked} isDisabled={disabled || alreadyAdded || (!checked && selected.length >= remaining)}
              onChange={chosen => setSelected(previous => chosen ? [...previous, video.url] : previous.filter(url => url !== video.url))}>
              {video.caption || `Video ${index + 1}`}{alreadyAdded ? ' — already added' : ''}
            </Checkbox>
          </div>;
        })}
      </div>
      <p className="pst-help">Selected videos keep their captions and covers. Save this product to publish them. Changes to the source product will not change this selection.</p>
      <BoardAction variant="primary" wrapLabel={false} type="button" className="pst-btn pst-btn--primary" disabled={disabled || loadingVideos || !selected.length || !remaining} onClick={add}>Add selected videos ({selected.length})</BoardAction>
    </div>
  );
}
