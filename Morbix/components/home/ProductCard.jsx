import { catalogItemAttributes } from '@/utils/ecommerceTracking';
import ReviewBadge from '@/components/product/ReviewBadge';
import PdpLink from '@/components/product/PdpLink';
import Icon from '@/components/Icon';
import AddToCart from '@/components/AddToCart';
import ShimmerImg from '@/components/ui/ShimmerImg';
import WishlistButton from '@/components/product/WishlistButton';

// headingLevel: the card's name is a heading one level below the section it
// sits in — h3 under a section's h2 (home, "You might also like"), h2 on pages
// whose grid sits straight under the page's h1 (shop, collection, search,
// wishlist). Same look either way (.pcard-name).
export default function ProductCard({ product, headingLevel = 3 }) {
  const Name = `h${headingLevel}`;
  const { id, slug, name, category, price, oldPrice, rating, reviews, sizes, colors, badge, badgeKey, image, colorParam } = product;
  const off = oldPrice ? Math.round((1 - price / oldPrice) * 100) : 0;

  return (
    <article {...catalogItemAttributes(product)} className="pcard">
      <div className="pcard-media">
        <div className="pcard-badges">
          {badge && <span className={`pcard-badge b-${badgeKey || 'default'}`}>{badge}</span>}
          {oldPrice && <span className="pcard-badge sale">-{off}%</span>}
        </div>
        <WishlistButton productId={id} product={product} />
        <ReviewBadge rating={rating} count={reviews} />

        <PdpLink slug={slug} color={colorParam} className="pcard-imglink" aria-label={name}>
          {image
            ? <ShimmerImg src={image} alt={name} width={600} widths={[300, 450, 600]} sizes="(max-width: 760px) 50vw, (max-width: 1040px) 33vw, 240px"
                fallback={<span className="pcard-ph" aria-hidden><Icon name="Footprints" size={48} /></span>} />
            : <span className="pcard-ph" aria-hidden><Icon name="Footprints" size={48} /></span>}
        </PdpLink>

        {/* Desktop: quick-add bar on hover. */}
        <div className="pcard-quickadd">
          <AddToCart product={product} display="bar" size={Array.isArray(sizes) ? (sizes[1] || sizes[0]) : 'M'} />
        </div>
        {/* Mobile: a persistent bag icon (no hover on touch), bottom-right. */}
        <div className="pcard-mobadd">
          <AddToCart product={product} display="icon" size={Array.isArray(sizes) ? (sizes[1] || sizes[0]) : 'M'} />
        </div>
      </div>

      <div className="pcard-body">
        {/* Lead with the product name (not the long collection name) so the card
            reads cleanly — same as the other brands. */}
        <PdpLink slug={slug} color={colorParam}><Name className="pcard-name">{name}</Name></PdpLink>

        <div className="pcard-foot">
          <div className="pcard-price">
            ₹{price.toFixed(0)}{oldPrice && <span className="old">₹{oldPrice.toFixed(0)}</span>}
          </div>
        </div>

        {colors?.length > 0 && (
          <div className="pcard-colors">
            {colors.slice(0, 5).map((c, i) => <span key={i} style={{ background: c }} />)}
            {colors.length > 5 && <em>+{colors.length - 5}</em>}
          </div>
        )}
      </div>
    </article>
  );
}
