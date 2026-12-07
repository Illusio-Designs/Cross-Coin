// @generated — DO NOT EDIT. Source: shared/frontend/reviewDates.js
// Edit that file then run: node scripts/sync-frontend-shared.mjs
const dayFormat = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'Asia/Kolkata',
});
const displayFormat = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata',
});

export function reviewTimestamp(review) {
  return review.createdAt || review.created_at || review.date || '';
}

function parseDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function formatReviewDate(value) {
  const date = parseDate(value);
  return date ? displayFormat.format(date) : '';
}

// Surface a review from each available month before using another review from
// the same month. Prefer distinct calendar days and keep every review available.
export function mixReviewDates(reviews) {
  const months = new Map();
  const seenDays = new Set();
  const remaining = [];

  for (const review of reviews) {
    const date = parseDate(reviewTimestamp(review));
    if (!date) {
      remaining.push(review);
      continue;
    }
    const parts = Object.fromEntries(dayFormat.formatToParts(date).map(({ type, value }) => [type, value]));
    const month = `${parts.year}-${parts.month}`;
    const day = `${month}-${parts.day}`;
    if (seenDays.has(day)) {
      remaining.push(review);
      continue;
    }
    seenDays.add(day);
    if (!months.has(month)) months.set(month, []);
    months.get(month).push(review);
  }

  return [...Array.from(months.values())
    .flatMap((month) => month.map((review, index) => ({ review, index })))
    .sort((a, b) => a.index - b.index)
    .map(({ review }) => review), ...remaining];
}
