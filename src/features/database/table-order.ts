import type { DatabaseColumn, DatabaseTableSort } from '@/features/database/protocol';

export function buildTableOrder(
  columns: DatabaseColumn[],
  sort: DatabaseTableSort | undefined,
  quoteColumn: (name: string) => string,
  orderByPrimaryKey = false,
): string {
  if (!sort && !orderByPrimaryKey) return '';
  const terms = columns
    .filter((column) => column.primaryKey && column.name !== sort?.column)
    .map((column) => quoteColumn(column.name));
  if (sort) {
    const column = columns.find((candidate) => candidate.name === sort.column);
    if (!column) throw new Error(`Sort column not found: ${sort.column}`);
    terms.unshift(`${quoteColumn(column.name)} ${sort.direction === 'descending' ? 'DESC' : 'ASC'}`);
  }
  return terms.length ? ` ORDER BY ${terms.join(', ')}` : '';
}
