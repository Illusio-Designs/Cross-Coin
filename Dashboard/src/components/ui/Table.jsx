import { useMemo, useState } from 'react';
import { NativeTable } from '../base/table/table';
import { Checkbox } from '../base/checkbox/checkbox';
import { Skeleton } from './Skeleton';
import EmptyState from './EmptyState';

const SKELETON_WIDTHS = ['82%', '64%', '74%', '56%', '70%', '60%'];

function columnValue(column, row) {
  return typeof column.accessor === 'function' ? column.accessor(row) : row[column.accessor];
}

function alignment(column) {
  return column.align ? `tbl-align-${column.align}` : '';
}

const isActionsColumn = (column) => column.actions || column.header === 'Actions';

export default function Table({
  columns = [], data = [], onRowClick, sortable = false, selectable = false,
  selectedRows = [], onSelectionChange, loading = false, emptyMessage = 'No data available',
  className = '', size = 'md', variant = 'default', stickyHeader = false,
  getRowStyle, getRowClassName, cardOnMobile = true, rowKey = 'id',
  skeletonRows = 6, loadingLabel = 'Loading…', keepSelectionOnMobile = false,
  selectionLabel = 'Select all rows', getSelectionLabel, ...props
}) {
  const [sort, setSort] = useState(undefined);
  const ordered = useMemo(() => {
    const index = Number(sort?.column?.replace?.('column-', ''));
    const column = columns[index];
    if (!column) return data;
    const direction = sort.direction === 'ascending' ? 1 : -1;
    return [...data].sort((a, b) => {
      const left = columnValue(column, a);
      const right = columnValue(column, b);
      return left < right ? -direction : left > right ? direction : 0;
    });
  }, [columns, data, sort]);

  const firstLoad = loading && data.length === 0;
  const selectedCount = selectable ? data.filter((row) => selectedRows.includes(row.id)).length : 0;
  const allSelected = selectedCount > 0 && selectedCount === data.length;

  if (!firstLoad && data.length === 0) return <EmptyState title={emptyMessage} compact />;

  const tableClass = [
    'tbl', `tbl-${size}`, variant !== 'default' && `tbl-${variant}`,
    stickyHeader && 'tbl-sticky-header', cardOnMobile && 'tbl--auto',
    keepSelectionOnMobile && 'tbl--mobile-selection', className,
  ].filter(Boolean).join(' ');

  return (
    <div data-boardui-component="" aria-busy={loading || undefined} {...props}>
      {firstLoad && <span className="ds-sr-only" role="status">{loadingLabel}</span>}
      <NativeTable
        aria-label={props['aria-label'] || 'Data table'}
        aria-hidden={firstLoad || undefined}
        className={tableClass}
        size={size === 'sm' ? 'sm' : 'md'}
        containerClassName={loading ? 'tbl-container tbl-container-loading' : 'tbl-container'}
      >
        <thead className={stickyHeader ? 'tbl-sticky-head' : undefined}>
          <tr>
          {Boolean(selectable) && (
            <th scope="col" className="tbl-header-cell tbl-select-col">
              {firstLoad ? <Skeleton w={14} h={14} /> : (
                <Checkbox aria-label={selectionLabel} isSelected={allSelected} isIndeterminate={selectedCount > 0 && !allSelected}
                  onChange={(checked) => onSelectionChange?.(checked ? data.map((row) => row.id) : [])} />
              )}
            </th>
          )}
          {columns.map((column, index) => {
            const id = `column-${index}`;
            const direction = sort?.column === id ? sort.direction : undefined;
            const canSort = sortable && column.sortable !== false && !firstLoad;
            return (
              <th key={id} scope="col" aria-sort={canSort ? direction || 'none' : undefined}
                className={['tbl-header-cell', alignment(column), column.width && 'tbl-fixed-width', isActionsColumn(column) && 'tbl-actions-col'].filter(Boolean).join(' ')}
                style={column.headerStyle || (column.width ? { width: column.width } : undefined)}>
                {canSort ? (
                  <button type="button" className="tbl-header-content boardui-sort-column"
                    onClick={() => setSort({ column: id, direction: direction === 'ascending' ? 'descending' : 'ascending' })}>
                    {column.header}
                    {direction && <span aria-hidden="true">{direction === 'ascending' ? '↑' : '↓'}</span>}
                  </button>
                ) : <span className="tbl-header-content">{column.header}</span>}
              </th>
            );
          })}
          </tr>
        </thead>
        <tbody>
          {firstLoad ? Array.from({ length: skeletonRows }, (_, index) => (
            <tr key={`loading-${index}`} className="tbl-row sk-tr">
              {Boolean(selectable) && <td className="tbl-cell tbl-select-col"><Skeleton w={14} h={14} /></td>}
              {columns.map((column, columnIndex) => (
                  <td key={columnIndex} className={['tbl-cell', alignment(column), isActionsColumn(column) && 'tbl-actions-col'].filter(Boolean).join(' ')}>
                  <Skeleton h={12} w={SKELETON_WIDTHS[(index + columnIndex) % SKELETON_WIDTHS.length]} />
                </td>
              ))}
            </tr>
          )) : ordered.map((row, index) => {
            const id = typeof rowKey === 'function' ? rowKey(row, index) : row[rowKey] ?? index;
            const checked = Boolean(selectable && selectedRows.includes(row.id));
            return (
              <tr
                key={id}
                className={['tbl-row', onRowClick && 'tbl-row-clickable', checked && 'tbl-row-selected', getRowClassName?.(row)].filter(Boolean).join(' ')}
                style={getRowStyle?.(row)}
                onClick={onRowClick ? () => onRowClick(row, index) : undefined}
                tabIndex={onRowClick ? 0 : undefined}
                onKeyDown={onRowClick ? (event) => {
                  if (event.target === event.currentTarget && event.key === 'Enter') onRowClick(row, index);
                } : undefined}
              >
                {Boolean(selectable) && (
                  <td className="tbl-cell tbl-select-col" data-label="Select" onClick={(event) => event.stopPropagation()}>
                    <Checkbox aria-label={getSelectionLabel?.(row) ?? `Select row ${index + 1}`} isSelected={checked}
                      onChange={(next) => onSelectionChange?.(next
                        ? [...selectedRows, row.id] : selectedRows.filter((key) => key !== row.id))} />
                  </td>
                )}
                {columns.map((column, columnIndex) => (
                  <td key={columnIndex} className={['tbl-cell', alignment(column), isActionsColumn(column) && 'tbl-actions-col'].filter(Boolean).join(' ')}
                    data-label={typeof column.header === 'string' ? column.header : undefined} style={column.cellStyle}>
                    {column.cell
                      ? column.cell({ ...row, rowIndex: index, value: columnValue(column, row) })
                      : typeof column.render === 'function' ? column.render(row, index) : columnValue(column, row)}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </NativeTable>
    </div>
  );
}
