const reviewDateFormat = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata',
});

export default function ReviewDate({ value, className }) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return <time className={className} dateTime={date.toISOString()}>{reviewDateFormat.format(date)}</time>;
}
