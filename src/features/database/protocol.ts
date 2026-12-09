export type DatabaseCellValue = string | number | null;

export interface DatabaseConnectionConfiguration<TType extends string = string> {
  id: string;
  type: TType;
  name: string;
  host: string;
  port: number;
  credentialId: string;
  username?: string;
  proxyAssetIds?: string[];
  database?: string;
  tls: boolean;
}

export type PostgresqlConnectionConfiguration = DatabaseConnectionConfiguration<'postgresql'>;

export type MysqlConnectionConfiguration = DatabaseConnectionConfiguration<'mysql'>;

export interface DatabaseSchema {
  name: string;
  tables: string[];
}

export interface DatabaseColumn {
  name: string;
  type: string;
  notNull: boolean;
  primaryKey: boolean;
  readOnly?: boolean;
}

export function isDatabaseBooleanColumn(column: DatabaseColumn): boolean {
  return /^(?:bool(?:ean)?|bit\s*\(\s*1\s*\))$/i.test(column.type.trim());
}

export interface DatabaseTable {
  name: string;
  rowCount: number;
  columnCount: number;
  columns: DatabaseColumn[];
  rows: DatabaseCellValue[][];
  filteredRowCount?: number;
  rowCountKnown?: boolean;
  rowCountCapped?: boolean;
}

export const databaseTablePageSize = 100;
export const sqliteOverviewRowCountLimit = 1000;

export type DatabaseTableCounts = Pick<DatabaseTable, 'rowCount' | 'filteredRowCount'>;

export interface DatabaseTableSort {
  column: string;
  direction: 'ascending' | 'descending';
}

export interface DatabaseTableFilters {
  search?: string;
  columns?: Record<string, string>;
  sort?: DatabaseTableSort;
  page?: number;
  revision?: number;
}

export interface DatabaseTableFilterRequest {
  type: 'filterTable';
  requestId: number;
  filters: DatabaseTableFilters;
}

export interface DatabaseTableFilterResult {
  type: 'tableFilterResult';
  requestId: number;
  data?: DatabaseTable;
}

export interface DatabaseCopyCellRequest {
  type: 'copyCell';
  requestId: number;
  text: string;
}

export interface DatabaseCopyCellResult {
  type: 'cellCopied';
  requestId: number;
}

export function isDatabaseCopyCellRequest(message: unknown): message is DatabaseCopyCellRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === 'copyCell' &&
    'requestId' in message &&
    typeof message.requestId === 'number' &&
    Number.isSafeInteger(message.requestId) &&
    'text' in message &&
    typeof message.text === 'string'
  );
}

export interface DatabaseRowMutation {
  operation: 'create' | 'update' | 'delete';
  values: Record<string, DatabaseCellValue>;
  original?: Record<string, DatabaseCellValue>;
}

export interface DatabaseRowMutationRequest extends DatabaseRowMutation {
  type: 'mutateRow';
  requestId: number;
}

export interface DatabaseRowMutationResult {
  type: 'rowMutationResult';
  requestId: number;
  failed?: true;
  cancelled?: boolean;
}

export function isDatabaseRowMutationRequest(value: unknown): value is DatabaseRowMutationRequest {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as Partial<DatabaseRowMutationRequest>;
  const isRecord = (record: unknown): record is Record<string, DatabaseCellValue> =>
    typeof record === 'object' &&
    record !== null &&
    !Array.isArray(record) &&
    Object.values(record).every(
      (cell) => cell === null || typeof cell === 'string' || (typeof cell === 'number' && Number.isFinite(cell)),
    );
  return (
    message.type === 'mutateRow' &&
    Number.isSafeInteger(message.requestId) &&
    ['create', 'update', 'delete'].includes(message.operation ?? '') &&
    isRecord(message.values) &&
    (message.operation === 'create' || isRecord(message.original))
  );
}

export function isDatabaseTableFilterRequest(value: unknown): value is DatabaseTableFilterRequest {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as Partial<DatabaseTableFilterRequest>;
  if (message.type !== 'filterTable' || !Number.isSafeInteger(message.requestId)) return false;
  if (!message.filters || typeof message.filters !== 'object') return false;
  const { search, columns, sort, page, revision } = message.filters;
  return (
    (search === undefined || typeof search === 'string') &&
    (columns === undefined ||
      (typeof columns === 'object' &&
        columns !== null &&
        Object.values(columns).every((filter) => typeof filter === 'string'))) &&
    (sort === undefined ||
      (typeof sort === 'object' &&
        sort !== null &&
        typeof sort.column === 'string' &&
        (sort.direction === 'ascending' || sort.direction === 'descending'))) &&
    (page === undefined || (Number.isSafeInteger(page) && page >= 0)) &&
    (revision === undefined || (Number.isSafeInteger(revision) && revision >= 0))
  );
}

export type DatabaseEngine = 'sqlite' | 'mysql' | 'postgresql';

export interface DatabaseDocument {
  engine: DatabaseEngine;
  databases?: string[];
  currentDatabase?: string;
  schemas?: string[];
  currentSchema?: string;
  tables: DatabaseTable[];
}

export interface DatabaseQueryInput {
  databaseName: string;
  sql: string;
}

export interface DatabaseQueryResult {
  hasResultSet: boolean;
  columns: string[];
  rows: DatabaseCellValue[][];
  rowCount: number;
  truncated: boolean;
  changes: number | string;
  lastInsertRowId?: number | string;
}

export interface DatabaseTableColumnDefinition {
  name: string;
  type: string;
  notNull: boolean;
  primaryKey: boolean;
  originalName?: string;
}

export type SqliteTableColumnDefinition = DatabaseTableColumnDefinition;

export interface CreateTableOptions {
  tableName: string;
  columns: DatabaseTableColumnDefinition[];
}

export type CreateSqliteTableOptions = CreateTableOptions;

export interface CreateTableMessage extends CreateTableOptions {
  type: 'createTable';
}

export interface UpdateTableSchemaOptions extends CreateTableOptions {
  newTableName: string;
  originalColumns?: string[];
}

export type UpdateSqliteTableSchemaOptions = UpdateTableSchemaOptions;

export interface UpdateTableSchemaMessage extends UpdateTableSchemaOptions {
  type: 'updateTableSchema';
}

export interface TableIndexDefinition {
  name: string;
  columns: string[];
  unique: boolean;
}

export interface TableIndex extends TableIndexDefinition {
  readOnly: boolean;
}

export type TableIndexChange =
  | { operation: 'create'; index: TableIndexDefinition }
  | { operation: 'update'; original: TableIndexDefinition; index: TableIndexDefinition }
  | { operation: 'delete'; original: TableIndexDefinition };

export interface DeleteTableMessage {
  type: 'deleteTable';
  tableName: string;
}

export interface SelectDatabaseMessage {
  type: 'selectDatabase';
  database: string;
}

export interface CreateDatabaseMessage {
  type: 'createDatabase';
  name: string;
}

export interface DeleteDatabaseMessage {
  type: 'deleteDatabase';
  database: string;
}

export interface TableTrigger {
  name: string;
  sql: string;
}

export type TableTriggerChange =
  | { operation: 'create'; sql: string }
  | { operation: 'update'; original: TableTrigger; sql: string }
  | { operation: 'delete'; original: TableTrigger };

export type DatabaseWebviewMessage =
  | { type: 'schemaUpdateResult'; success: boolean }
  | { type: 'tableIndexesResult'; requestId: string; indexes?: TableIndex[] }
  | { type: 'tableTriggersResult'; requestId: string; triggers?: TableTrigger[]; success: boolean }
  | { type: 'databaseOperationResult'; success: boolean };
