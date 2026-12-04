import { Pagination as BoardPagination } from '../base/pagination/pagination';

export default function Pagination({
  currentPage = 1, totalPages = 1, onPageChange, showFirstLast = true,
  showPrevNext = true, showPageNumbers = true, maxVisiblePages = 7,
  size = 'md', className, disabled = false, ...props
}) {
  return (
    <BoardPagination
      {...props}
      page={currentPage}
      totalPages={totalPages}
      onChange={(page) => {
        if (!disabled && page !== currentPage && page >= 1 && page <= totalPages) onPageChange?.(page);
      }}
      siblingCount={Math.max(0, Math.floor((maxVisiblePages - 5) / 2))}
      showEdges={showFirstLast}
      showSteps={showPrevNext}
      showPages={showPageNumbers}
      disabled={disabled}
      previousLabel="Previous page"
      nextLabel="Next page"
      className={['boardui-pagination', `boardui-pagination-${size}`, className].filter(Boolean).join(' ')}
    />
  );
}
