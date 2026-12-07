import { formatReviewDate, mixReviewDates, reviewTimestamp } from '../lib/reviewDates';
/* Reviews — brand-filtered, same endpoints as Knitwink:
   GET  /api/reviews/all             → every approved review (home page)
   GET  /api/reviews/product/:id     → one product's reviews
   POST /api/reviews/submit          → create a review for a product

   Submitted reviews go in pending — they appear once approved. */

const API_URL    = process.env.NEXT_PUBLIC_API_URL    ?? 'https://api.crosscoin.in';
const BRAND_NAME = process.env.NEXT_PUBLIC_BRAND_NAME ?? 'gripzus';

const headers = { 'Content-Type': 'application/json', 'X-Brand-Name': BRAND_NAME };

/* Backend review → the shape the Gripzus review cards expect. */
function mapReview(r, i = 0) {
  const rawImages = Array.isArray(r.ReviewImages) ? r.ReviewImages : (Array.isArray(r.images) ? r.images : []);
  return {
    id:     r.id ?? `rv-${i}`,
    quote:  r.review || r.comment || r.body || r.text || '',
    name:   r.reviewerName || r.guestName || r.name || 'Anonymous',
    role:   'Verified buyer',
    rating: Number(r.rating) || 5,
    date: formatReviewDate(reviewTimestamp(r)),
    images: rawImages.map((image) => typeof image === 'string' ? image : (image.url || image.image_url || image.imageUrl || image.path || '')).filter(Boolean).slice(0, 5),
  };
}

/* All approved reviews — used by the home page review band. */
export async function getAllReviews() {
  try {
    // Cap at 20 — the marquee only loops a handful; the exact store-wide count
    // comes from pagination.total, so a small page keeps the payload light.
    const res = await fetch(`${API_URL}/api/reviews/all?limit=20&sort=random`, { headers });
    if (!res.ok) return [];
    const data = await res.json();
    const list = data?.reviews ?? data?.data ?? data ?? [];
    return Array.isArray(list) ? mixReviewDates(list).map(mapReview).filter((r) => r.quote) : [];
  } catch {
    return [];
  }
}

/* Same as getAllReviews, plus the EXACT store-wide total (pagination.total) so the
   count isn't capped at the number of reviews returned. */
export async function getAllReviewsWithTotal() {
  try {
    // Cap at 20 for a light payload; total still comes from pagination.total.
    const res = await fetch(`${API_URL}/api/reviews/all?limit=20&sort=random`, { headers });
    if (!res.ok) return { reviews: [], total: 0 };
    const data = await res.json();
    const list = data?.reviews ?? data?.data ?? data ?? [];
    const reviews = Array.isArray(list) ? mixReviewDates(list).map(mapReview).filter((r) => r.quote) : [];
    const total = Number(data?.pagination?.total) || 0;
    return { reviews, total: Math.max(total, reviews.length) };
  } catch {
    return { reviews: [], total: 0 };
  }
}

/* One product's approved reviews — used by the product detail page. */
export async function getProductReviews(productId) {
  if (!productId) return { reviews: [], stats: null, total: 0 };
  try {
    const res = await fetch(`${API_URL}/api/reviews/product/${productId}`, { headers });
    if (!res.ok) return { reviews: [], stats: null, total: 0 };
    const data = await res.json();
    const list = data?.reviews ?? data?.data ?? data ?? [];
    const reviews = Array.isArray(list) ? mixReviewDates(list).map(mapReview).filter((r) => r.quote) : [];
    const total = Number(data?.pagination?.total ?? data?.stats?.total) || 0;
    return {
      reviews,
      stats: data?.stats ?? null,
      total: Math.max(total, reviews.length),
    };
  } catch {
    return { reviews: [], stats: null, total: 0 };
  }
}

/* Create a review for a product — POST /api/reviews/submit. */
export async function submitReview({ productId, rating, comment, name, email }) {
  const res = await fetch(`${API_URL}/api/reviews/submit`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ productId, rating, comment, name, email }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || 'Failed to submit review');
  return data;
}
