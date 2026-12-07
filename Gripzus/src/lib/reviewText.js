// @generated — DO NOT EDIT. Source: shared/frontend/reviewText.js
// Edit that file then run: node scripts/sync-frontend-shared.mjs
const closingQuotes = { '"': '"', "'": "'", '“': '”', '‘': '’' };

// Remove a matched pair of outer quotes for storefront display.
export function displayReviewText(value) {
  const text = (value ?? '').trim();
  const closingQuote = closingQuotes[text[0]];
  return text.length > 1 && closingQuote === text.at(-1)
    ? text.slice(1, -1).trim()
    : text;
}
