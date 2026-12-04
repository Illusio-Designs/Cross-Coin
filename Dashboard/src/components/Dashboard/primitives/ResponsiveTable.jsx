import Table from '../../ui/Table';

export default function ResponsiveTable({
  columns, data, rowKey = 'id', onRowClick, emptyMessage = 'No data',
  className, loading = false, loadingLabel = 'Loading…', skeletonRows = 6,
}) {
  return (
    <Table
      columns={columns.map((column) => ({
        ...column, header: column.label, accessor: column.key,
      }))}
      data={data || []}
      rowKey={rowKey}
      onRowClick={onRowClick}
      emptyMessage={emptyMessage}
      className={className}
      loading={loading}
      loadingLabel={loadingLabel}
      skeletonRows={skeletonRows}
      cardOnMobile
    />
  );
}
