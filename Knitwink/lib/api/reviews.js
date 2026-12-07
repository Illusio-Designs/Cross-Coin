const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'https://api.crosscoin.in'
const BRAND = 'knitwink'

const headers = { 'Content-Type': 'application/json', 'X-Brand-Name': BRAND }
const normalizeReview = (review) => {
  const raw = Array.isArray(review?.ReviewImages) ? review.ReviewImages : (Array.isArray(review?.images) ? review.images : [])
  return { ...review, images: raw.map((image) => typeof image === 'string' ? image : (image.url || image.image_url || image.imageUrl || image.path || '')).filter(Boolean).slice(0, 5) }
}

// Get approved reviews for a specific product
export async function getProductReviews(productId) {
  const res = await fetch(`${API_URL}/api/reviews/product/${productId}`, { headers })
  if (!res.ok) throw new Error('Failed to fetch reviews')
  const data = await res.json()
  return { ...data, reviews: Array.isArray(data?.reviews) ? data.reviews.map(normalizeReview) : [] }
}

// Get all public reviews (for home page)
export async function getAllReviews() {
  // Cap at 20 — the home marquee only loops a handful; the exact store-wide
  // count comes from pagination.total, so a small page keeps the payload light.
  const res = await fetch(`${API_URL}/api/reviews/all?limit=20&sort=random`, { headers })
  if (!res.ok) throw new Error('Failed to fetch reviews')
  const data = await res.json()
  return { ...data, reviews: Array.isArray(data?.reviews) ? data.reviews.map(normalizeReview) : [] }
}

// Submit a public review (no auth required)
export async function submitReview({ productId, rating, comment, name, email }) {
  const res = await fetch(`${API_URL}/api/reviews/submit`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ productId, rating, comment, name, email }),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.message || 'Failed to submit review')
  return data
}
