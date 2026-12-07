/* Public Reviews API — same backend as Knitwink/Crosscoin.

   Endpoints:
   - GET  /api/reviews/all                 → every approved review for the brand
   - GET  /api/reviews/product/:productId  → reviews + stats for one product
   - POST /api/reviews/submit              → guest review submission

   All requests carry X-Brand-Name so reviews are scoped to this brand
   (the dashboard moderates them). The submit endpoint is public — guests
   can post a review by giving name + email + rating + comment, and an
   admin approves it before it shows up in the GET endpoints.
*/

const API_URL    = process.env.NEXT_PUBLIC_API_URL    ?? 'https://api.crosscoin.in';
const BRAND_NAME = process.env.NEXT_PUBLIC_BRAND_NAME ?? 'velmique';

const baseHeaders = { 'Content-Type': 'application/json', 'X-Brand-Name': BRAND_NAME };

function normalizeReview(review) {
  const raw = Array.isArray(review?.ReviewImages) ? review.ReviewImages : (Array.isArray(review?.images) ? review.images : []);
  const images = raw.map((image) => typeof image === 'string' ? image : (image?.url || image?.image_url || image?.imageUrl || image?.path || '')).filter(Boolean).slice(0, 5);
  return { ...review, images };
}

/* Pull approved reviews for a single product, with rating histogram + average. */
export async function getProductReviews(productId, { page = 1, limit = 10 } = {}) {
  if (!productId) {
    return { reviews: [], pagination: { total: 0, page, limit, totalPages: 0 }, stats: null };
  }
  try {
    const res = await fetch(
      `${API_URL}/api/reviews/product/${productId}?page=${page}&limit=${limit}`,
      { headers: baseHeaders, next: { revalidate: 120 } }
    );
    if (!res.ok) throw new Error('Failed to fetch product reviews');
    const data = await res.json();
    return {
      reviews:    Array.isArray(data?.reviews) ? data.reviews.map(normalizeReview) : [],
      pagination: data?.pagination || { total: 0, page, limit, totalPages: 0 },
      stats:      data?.stats || null,
    };
  } catch {
    return { reviews: [], pagination: { total: 0, page, limit, totalPages: 0 }, stats: null };
  }
}

/* All approved reviews across the brand — used in the homepage testimonials grid. */
export async function getAllReviews({ page = 1, limit = 24, sort = 'recent' } = {}) {
  try {
    const res = await fetch(
      `${API_URL}/api/reviews/all?page=${page}&limit=${limit}&sort=${encodeURIComponent(sort)}`,
      { headers: baseHeaders, next: { revalidate: 120 } }
    );
    if (!res.ok) throw new Error('Failed to fetch reviews');
    const data = await res.json();
    return {
      reviews:    Array.isArray(data?.reviews) ? data.reviews.map(normalizeReview) : [],
      pagination: data?.pagination || { total: 0, page, limit, totalPages: 0 },
    };
  } catch {
    return { reviews: [], pagination: { total: 0, page, limit, totalPages: 0 } };
  }
}

/* Submit a guest review. Returns the API response (success or error message). */
export async function submitReview({ productId, rating, comment, name, email, files = [] }) {
  const body = new FormData();
  for (const [key, value] of Object.entries({ productId, rating, comment, name, email })) {
    body.append(key, String(value ?? ''));
  }
  for (const file of files) body.append('files', file);
  const res = await fetch(`${API_URL}/api/reviews/submit`, {
    method: 'POST',
    headers: { 'X-Brand-Name': BRAND_NAME },
    body,
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    const msg = data?.message || 'Failed to submit review';
    throw new Error(msg);
  }
  return data || { success: true };
}
