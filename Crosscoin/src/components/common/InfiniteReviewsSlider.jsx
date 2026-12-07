import ReviewDate from './ReviewDate';
import { reviewTimestamp, mixReviewDates } from '@/lib/reviewDates';
import { displayReviewText } from '@/lib/reviewText';
import React from 'react';

const StarRating = ({ rating }) => (
  <div className="irs-stars">
    {[1, 2, 3, 4, 5].map((s) => (
      <span key={s} style={{ color: s <= rating ? '#f59e42' : '#e0e0e0' }}>★</span>
    ))}
  </div>
);

const ReviewCard = ({ review }) => {
  const name = review.reviewerName || review.User?.username || review.guestName || 'Anonymous';
  const text = displayReviewText(review.review);
  const photos = (Array.isArray(review.images) ? review.images : Array.isArray(review.photos) ? review.photos : [])
    .filter((src) => typeof src === 'string' && src.trim()).slice(0, 3);

  return (
    <div className="irs-card">
      <div className="irs-card-name">{name}</div>
      <StarRating rating={review.rating || 0} />
      <p className="irs-card-text">{text}</p>
      {photos.length > 0 && <div className="irs-card-photos" aria-label={`Photos from ${name}'s review`} style={{ display: 'flex', gap: 6, marginTop: 8 }}>
        {photos.map((src, i) => <img key={`${src}-${i}`} src={src} alt={`Customer photo ${i + 1}`} loading="lazy" style={{ width: 52, height: 52, objectFit: 'cover', borderRadius: 4 }} />)}
      </div>}
      <ReviewDate value={reviewTimestamp(review)} className="irs-card-date" />
    </div>
  );
};

const InfiniteReviewsSlider = ({ reviews }) => {
  // Filter out any reviews without actual review text
  const realReviews = mixReviewDates((reviews || []).filter(r => r.review && r.review.trim().length > 0));

  if (realReviews.length === 0) {
    return <div className="irs-empty">No reviews yet.</div>;
  }

  // Duplicate just enough to fill the scroll seamlessly
  const duplicate = (arr) => {
    let result = [...arr];
    while (result.length < 8) result = [...result, ...arr];
    return result;
  };

  // Split reviews evenly between 2 rows — each row gets unique reviews
  const mid = Math.ceil(realReviews.length / 2);
  const row1Source = realReviews.slice(0, mid);
  const row2Source = realReviews.slice(mid).length > 0 ? realReviews.slice(mid) : realReviews.slice(0, mid);

  const topReviews = duplicate(row1Source);
  const botReviews = duplicate(row2Source);

  return (
    <div className="irs-wrapper">
      {/* Row 1 — scrolls left */}
      <div className="irs-track-outer">
        <div className="irs-track irs-track--left">
          {[...topReviews, ...topReviews].map((r, i) => (
            <ReviewCard key={`top-${i}`} review={r} />
          ))}
        </div>
      </div>

      {/* Row 2 — scrolls right */}
      <div className="irs-track-outer">
        <div className="irs-track irs-track--right">
          {[...botReviews, ...botReviews].map((r, i) => (
            <ReviewCard key={`bot-${i}`} review={r} />
          ))}
        </div>
      </div>
    </div>
  );
};

export default InfiniteReviewsSlider;
