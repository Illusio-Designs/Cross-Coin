import { catalogItemAttributes } from '@/utils/ecommerceTracking';
import Link from 'next/link';
import PdpLink from '@/components/product/PdpLink';
import Icon from '@/components/Icon';
import AddToCart from '@/components/AddToCart';
import ShimmerImg from '@/components/ui/ShimmerImg';
import WishlistButton from '@/components/product/WishlistButton';
import ReviewBadge from '@/components/product/ReviewBadge';

// Soxbae product card — "plate": a full framed image with a floating info plate
// that overlaps its bottom edge (category · name + price on one row · colour
// swatches + a small add button). Distinctive and premium.
export default function ProductCard({ product }) {
  const { id, slug, name, category, price, oldPrice, sizes, badge, badgeKey, image, group, colors, colorNames, colorParam, rating, reviews } = product;
  const off = oldPrice ? Math.round((1 - price / oldPrice) * 100) : 0;
  // Colour dot(s): a merged group links each dot to its own page; otherwise show
  // this card's colour(s) — including a single dot for an exploded colour card.
  const swatches = Array.isArray(group) && group.length > 1
    ? group
    : (Array.isArray(colors) && colors.length >= 1
        ? colors.map((hex, i) => ({ name: (colorNames && colorNames[i]) || '', hex, slug: null }))
        : null);
  const isGroup = Array.isArray(group) && group.length > 1;

  return (
    <article {...catalogItemAttributes(product)} className="sxp">
      <div className="sxp-media">
        {image
          ? <ShimmerImg src={image} alt={name} width={600} widths={[300, 450, 600]} sizes="(max-width: 1000px) 50vw, 300px"
              fallback={<span className="sxp-ph" aria-hidden><Icon name="Footprints" size={40} /></span>} />
          : <span className="sxp-ph" aria-hidden><Icon name="Footprints" size={40} /></span>}

        <PdpLink slug={slug} color={colorParam} className="sxp-link" aria-label={name} />

        <div className="sxp-tags">
          {badge && <span className={`sxp-tag b-${badgeKey || 'default'}`}>{badge}</span>}
          {oldPrice && <span className="sxp-tag sale">-{off}%</span>}
        </div>
        <ReviewBadge rating={rating} count={reviews} />
        <WishlistButton productId={id} product={product} className="sxp-fav" />
      </div>

      <div className="sxp-info">
        <div className="sxp-plate-row">
          <h3 className="sxp-name"><PdpLink slug={slug} color={colorParam}>{name}</PdpLink></h3>
          <span className="sxp-price">
            {isGroup ? 'From ' : ''}₹{price.toFixed(0)}{oldPrice && <span className="old">₹{oldPrice.toFixed(0)}</span>}
          </span>
        </div>
        <div className="sxp-plate-foot">
          {swatches ? (
            <div className="sxp-swatches" aria-label={`${swatches.length} colours`}>
              {swatches.slice(0, 6).map((s, i) => (
                <PdpLink key={s.slug || i} slug={s.slug || slug} color={s.slug ? null : colorParam} className="sxp-sw"
                  style={{ background: s.hex }} title={s.name || 'colour'} aria-label={s.name || 'colour'} />
              ))}
              {swatches.length > 6 && <span className="sxp-sw-more">+{swatches.length - 6}</span>}
            </div>
          ) : <span />}
          <div className="sxp-add">
            <AddToCart product={product} display="icon" size={Array.isArray(sizes) ? (sizes[1] || sizes[0]) : 'M'} />
          </div>
        </div>
      </div>
    </article>
  );
}
