import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import * as vscode from 'vscode';
import { createConnection, escapeId, type Connection as CoreConnection } from 'mysql2';
import { type Connection, type RowDataPacket, type ResultSetHeader } from 'mysql2/promise';
import {
  databaseTablePageSize,
  isDatabaseBooleanColumn,
  type DatabaseColumn,
  type DatabaseDocument,
  type DatabaseQueryResult,
  type DatabaseRowMutation,
  type DatabaseTable,
  type MysqlConnectionConfiguration,
  type SqliteTableColumnDefinition,
  type DatabaseTableFilters,
  type DatabaseTableCounts,
  type UpdateTableSchemaOptions,
  type TableIndexChange,
  type TableTriggerChange,
} from '@/features/database/protocol';
import type { AssetFormValues, AssetRequest, AssetViewEntry } from '@/features/assets/protocol';
import { AssetService, type AssetRecord } from '@/features/assets/service';
import type { DatabaseProvider } from '@/features/database/database-provider';
import { createMysqlUri, mysqlEditorViewType } from '@/features/database/mysql/editor';
import { buildMysqlCreateTableStatement, isSystemDatabase, quoteMysqlIdentifier } from '@/features/database/mysql/schema';
import { changeMysqlIndex, readMysqlIndexes } from '@/features/database/mysql/table-index';
import { changeMysqlTrigger, readMysqlTriggers } from '@/features/database/mysql/table-trigger';
import { updateMysqlTableSchema } from '@/features/database/mysql/table-schema';
import type { CredentialService } from '@/features/credential/service';
import { buildRowMutation } from '@/features/database/row-mutation';
import { buildTableFilter } from '@/features/database/table-filter';
import { buildTableOrder } from '@/features/database/table-order';
import type { SshService } from '@/features/ssh/ssh-service';
import type { StorageScope } from '@/shared/storage-scope';

export class MysqlService implements DatabaseProvider {
  readonly type = 'mysql';
  readonly label = 'MySQL';
  readonly icon = 'database';
  readonly capabilities = { database: true, tls: true, query: true, proxyTunnel: true };
  private readonly connections = new Set<Connection>();
  private readonly queryConnections = new WeakMap<Connection, CoreConnection>();
  private disposed = false;

  constructor(
    private readonly assets: AssetService,
    private readonly credentials: CredentialService,
    private readonly ssh: SshService,
  ) {}

  getFormValues(record?: AssetRecord): AssetFormValues {
    const previous = record ? requireMysqlConfiguration(record) : undefined;
    return {
      name: previous?.name ?? '',
      description: record?.description ?? '',
      host: previous?.host ?? 'localhost',
      port: previous?.port ?? 3306,
      credentialId: previous?.credentialId ?? '',
      username: previous?.username ?? '',
      proxyAssetIds: previous?.proxyAssetIds ?? [],
      database: previous?.database ?? '',
      tls: previous?.tls ?? false,
      enableAI: record?.enableAI !== false,
    };
  }

  async saveConfiguration(
    values: AssetFormValues,
    record?: AssetRecord,
    folder?: string,
    scope?: StorageScope,
  ): Promise<void> {
    const previous = record ? requireMysqlConfiguration(record) : undefined;
    const asset: MysqlConnectionConfiguration = {
      id: previous?.id ?? randomUUID(),
      type: 'mysql',
      name: values.name.trim(),
      host: values.host.trim(),
      port: values.port,
      credentialId: values.credentialId,
      username: values.username?.trim() || undefined,
      proxyAssetIds: values.proxyAssetIds?.map((id) => id.trim()) ?? [],
      database: values.database.trim() || undefined,
      tls: values.tls,
    };
    requireMysqlConfiguration(asset);
    await this.ssh.validateProxyChain(asset.id, asset.proxyAssetIds);
    if (!asset.name || !asset.host || !asset.credentialId) throw new Error('Name, host and credential are required.');
    await this.assets.save({
      ...asset,
      description: values.description.trim() || undefined,
      enableAI: values.enableAI,
      folder: record?.folder ?? folder,
      scope: record?.scope ?? scope,
    });
  }

  invalidate(id?: string): void {
    void id;
  }

  toViewEntry(record: AssetRecord): AssetViewEntry {
    const asset = requireMysqlConfiguration(record);
    return {
      path: asset.id,
      name: asset.name,
      type: 'file',
      detail: asset.host,
      context: { assetId: asset.id, assetType: this.type },
    };
  }

  async execute(record: AssetRecord, request: AssetRequest): Promise<void> {
    const asset = requireMysqlConfiguration(record);
    if (request.action === 'connect') {
      await vscode.commands.executeCommand(
        'vscode.openWith',
        createMysqlUri(asset.id, asset.name, record.folder),
        mysqlEditorViewType,
      );
    } else if (request.action === 'query') {
      await vscode.commands.executeCommand(
        'vscode.openWith',
        createMysqlUri(asset.id, asset.name, record.folder),
        mysqlEditorViewType,
      );
    }
  }

  async requireAsset(id: string): Promise<MysqlConnectionConfiguration> {
    const record = await this.assets.get(id);
    return requireMysqlConfiguration(record);
  }

  async requireAiAsset(id: string): Promise<MysqlConnectionConfiguration> {
    return requireMysqlConfiguration(await this.assets.requireAiAsset(id));
  }

  async executeAiQuery(
    id: string,
    database: string | undefined,
    sql: string,
    signal: AbortSignal,
  ): Promise<DatabaseQueryResult> {
    return this.query(await this.requireAiAsset(id), database, sql, signal);
  }

  async readDatabaseDocument(assetId: string, databaseName?: string): Promise<DatabaseDocument> {
    const asset = await this.requireAsset(assetId);
    return this.withConnection(asset, undefined, undefined, async (connection) => {
      const [dbRows] = await connection.query<RowDataPacket[]>({ sql: 'SHOW DATABASES', timeout: 60000 });
      const databases = dbRows.map((row) => String(row.Database));

      let currentDatabase = databaseName && databases.includes(databaseName) ? databaseName : undefined;
      if (!currentDatabase && asset.database && databases.includes(asset.database)) {
        currentDatabase = asset.database;
      }
      if (!currentDatabase) {
        currentDatabase = databases.find((name) => !isSystemDatabase(name)) ?? databases[0];
      }

      if (!currentDatabase) {
        return {
          engine: 'mysql',
          databases,
          currentDatabase: undefined,
          tables: [],
        };
      }

      const [tableRows] = await connection.query<RowDataPacket[]>(
        {
          sql: 'SELECT TABLE_NAME, TABLE_ROWS FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
          timeout: 60000,
        },
        [currentDatabase],
      );

      const [columnRows] = await connection.query<RowDataPacket[]>(
        {
          sql: 'SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION',
          timeout: 60000,
        },
        [currentDatabase],
      );

      const columnsByTable = new Map<string, DatabaseColumn[]>();
      for (const row of columnRows) {
        const tableName = String(row.TABLE_NAME);
        const list = columnsByTable.get(tableName) ?? [];
        list.push({
          name: String(row.COLUMN_NAME),
          type: String(row.COLUMN_TYPE),
          notNull: row.IS_NULLABLE === 'NO',
          primaryKey: row.COLUMN_KEY === 'PRI',
        });
        columnsByTable.set(tableName, list);
      }

      const tables: DatabaseTable[] = tableRows.map((row) => {
        const name = String(row.TABLE_NAME);
        const cols = columnsByTable.get(name) ?? [];
        return {
          name,
          rowCount: Number(row.TABLE_ROWS ?? 0),
          columnCount: cols.length,
          columns: cols,
          rows: [],
        };
      });

      return {
        engine: 'mysql',
        databases,
        currentDatabase,
        tables,
      };
    });
  }

  async readTable(
    assetId: string,
    databaseName: string,
    tableName: string,
    filters?: DatabaseTableFilters,
    counts?: DatabaseTableCounts,
  ): Promise<DatabaseTable> {
    const asset = await this.requireAsset(assetId);
    return this.withConnection(asset, databaseName, undefined, async (connection) => {
      const [colRows] = await connection.query<RowDataPacket[]>(
        {
          sql: 'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
          timeout: 60000,
        },
        [databaseName, tableName],
      );
      const columns: DatabaseColumn[] = colRows.map((col) => ({
        name: String(col.COLUMN_NAME),
        type: String(col.COLUMN_TYPE),
        notNull: col.IS_NULLABLE === 'NO',
        primaryKey: col.COLUMN_KEY === 'PRI',
        readOnly:
          /(?:VIRTUAL|STORED) GENERATED/i.test(String(col.EXTRA)) ||
          /binary|blob|bit|geometry|point|linestring|polygon/i.test(String(col.COLUMN_TYPE)),
      }));
      const { where, parameters, active } = buildTableFilter(columns, filters, 'mysql');
      const whereClause = where.length ? ` WHERE ${where.join(' AND ')}` : '';
      const order = buildTableOrder(columns, filters?.sort, quoteMysqlIdentifier);

      let rowCount = counts?.rowCount ?? 0;
      if (!counts)
        try {
          const [countRows] = await connection.query<RowDataPacket[]>({
            sql: `SELECT COUNT(*) AS count FROM ${escapeId(tableName)}`,
            timeout: 60000,
          });
          rowCount = Number(countRows[0]?.count ?? 0);
        } catch {
          // Fallback to 0 if count query fails
        }

      const filteredRowCount = active
        ? (counts?.filteredRowCount ??
          (await connection
            .query<RowDataPacket[]>(
              { sql: `SELECT COUNT(*) AS count FROM ${escapeId(tableName)}${whereClause}`, timeout: 60000 },
              parameters,
            )
            .then(([countRows]) => Number(countRows[0]?.count ?? 0))))
        : undefined;

      const offset = (filters?.page ?? 0) * databaseTablePageSize;
      const [rows] = await connection.query(
        {
          sql: `SELECT * FROM ${escapeId(tableName)}${whereClause}${order} LIMIT ${databaseTablePageSize} OFFSET ${offset}`,
          rowsAsArray: true,
          timeout: 60000,
        },
        parameters,
      );

      const values = (Array.isArray(rows) ? rows : []) as unknown as unknown[][];
      return {
        name: tableName,
        rowCount,
        columnCount: columns.length,
        columns,
        rows: values.map((row) =>
          row.map((value, index) =>
            Buffer.isBuffer(value) && isDatabaseBooleanColumn(columns[index])
              ? Number(value[0])
              : value === null
                ? null
                : typeof value === 'number' || typeof value === 'string'
                  ? value
                  : Buffer.isBuffer(value)
                    ? value.toString('hex')
                    : value instanceof Date
                      ? value.toISOString()
                      : JSON.stringify(value),
          ),
        ),
        ...(filteredRowCount === undefined ? {} : { filteredRowCount }),
      };
    });
  }

  async mutateRow(
    assetId: string,
    databaseName: string,
    tableName: string,
    mutation: DatabaseRowMutation,
  ): Promise<void> {
    const asset = await this.requireAsset(assetId);
    await this.withConnection(asset, databaseName, undefined, async (connection) => {
      const [metadata] = await connection.query<RowDataPacket[]>(
        {
          sql: 'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
          timeout: 60000,
        },
        [databaseName, tableName],
      );
      const columns = metadata.map((column) => ({
        name: String(column.COLUMN_NAME),
        type: String(column.COLUMN_TYPE),
        notNull: column.IS_NULLABLE === 'NO',
        primaryKey: column.COLUMN_KEY === 'PRI',
        readOnly:
          /(?:VIRTUAL|STORED) GENERATED/i.test(String(column.EXTRA)) ||
          /binary|blob|bit|geometry|point|linestring|polygon/i.test(String(column.COLUMN_TYPE)),
      }));
      const statement = buildRowMutation(tableName, columns, mutation, 'mysql');
      if (
        columns.some((column) => column.primaryKey && /date|time|year|float|double/i.test(column.type)) &&
        mutation.operation !== 'create'
      ) {
        throw new Error('Rows with temporal or floating-point primary keys cannot be safely edited here.');
      }
      const [engines] = await connection.query<RowDataPacket[]>(
        {
          sql: 'SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
          timeout: 60000,
        },
        [databaseName, tableName],
      );
      if (String(engines[0]?.ENGINE).toLowerCase() !== 'innodb')
        throw new Error('Row operations require an InnoDB table.');
      await connection.beginTransaction();
      try {
        if (mutation.operation !== 'create') {
          const [matches] = await connection.query<RowDataPacket[]>(
            { sql: `SELECT 1 FROM ${escapeId(tableName)} WHERE ${statement.where} LIMIT 2 FOR UPDATE`, timeout: 60000 },
            statement.keys,
          );
          if (matches.length !== 1)
            throw new Error('The row no longer exists or cannot be uniquely identified. Refresh and try again.');
        }
        const [result] = await connection.execute<ResultSetHeader>(
          { sql: statement.sql, timeout: 60000 },
          statement.parameters,
        );
        if (result.affectedRows > 1 || (mutation.operation !== 'update' && result.affectedRows !== 1))
          throw new Error('The operation did not affect exactly one row.');
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      }
    });
  }

  async createDatabase(assetId: string, databaseName: string): Promise<void> {
    const trimmed = databaseName.trim();
    if (!trimmed) throw new Error('Database name cannot be empty.');
    const asset = await this.requireAsset(assetId);
    await this.withConnection(asset, undefined, undefined, async (connection) => {
      await connection.query(`CREATE DATABASE ${escapeId(trimmed)}`);
    });
  }

  async deleteDatabase(assetId: string, databaseName: string): Promise<void> {
    const trimmed = databaseName.trim();
    if (!trimmed) throw new Error('Database name cannot be empty.');
    if (isSystemDatabase(trimmed)) throw new Error(`Cannot delete system database "${trimmed}".`);
    const asset = await this.requireAsset(assetId);
    await this.withConnection(asset, undefined, undefined, async (connection) => {
      await connection.query(`DROP DATABASE ${escapeId(trimmed)}`);
    });
  }

  async createTable(
    assetId: string,
    databaseName: string,
    options: { tableName: string; columns: readonly SqliteTableColumnDefinition[] },
  ): Promise<void> {
    const asset = await this.requireAsset(assetId);
    const sql = buildMysqlCreateTableStatement(options.tableName, options.columns);
    await this.withConnection(asset, databaseName, undefined, async (connection) => {
      await connection.query(sql);
    });
  }

  async deleteTable(assetId: string, databaseName: string, tableName: string): Promise<void> {
    const asset = await this.requireAsset(assetId);
    await this.withConnection(asset, databaseName, undefined, async (connection) => {
      await connection.query(`DROP TABLE ${escapeId(tableName)}`);
    });
  }

  async updateTableSchema(assetId: string, databaseName: string, options: UpdateTableSchemaOptions): Promise<void> {
    const asset = await this.requireAsset(assetId);
    await this.withConnection(asset, databaseName, undefined, async (connection) => {
      await updateMysqlTableSchema(connection, databaseName, options);
    });
  }

  async readIndexes(assetId: string, database: string, table: string) {
    const asset = await this.requireAsset(assetId);
    return this.withConnection(asset, database, undefined, (connection) => readMysqlIndexes(connection, database, table));
  }

  async changeIndex(assetId: string, database: string, table: string, change: TableIndexChange): Promise<void> {
    const asset = await this.requireAsset(assetId);
    await this.withConnection(asset, database, undefined, (connection) => changeMysqlIndex(connection, database, table, change));
  }

  async readTriggers(assetId: string, database: string, table: string) {
    const asset = await this.requireAsset(assetId);
    return this.withConnection(asset, database, undefined, (connection) => readMysqlTriggers(connection, database, table));
  }

  async changeTrigger(assetId: string, database: string, table: string, change: TableTriggerChange): Promise<void> {
    const asset = await this.requireAsset(assetId);
    await this.withConnection(asset, database, undefined, (connection) => changeMysqlTrigger(connection, database, table, change));
  }

  async query(
    asset: MysqlConnectionConfiguration,
    database: string | undefined,
    sql: string,
    signal: AbortSignal,
  ): Promise<DatabaseQueryResult> {
    return this.withConnection(asset, database, signal, async (connection) => {
      const { rows, fields, rowCount } = await new Promise<{
        rows: unknown[][] | ResultSetHeader;
        fields: Array<{ name: string }>;
        rowCount: number;
      }>((resolve, reject) => {
        const rows: unknown[][] = [];
        let fields: Array<{ name: string }> = [];
        let header: ResultSetHeader | undefined;
        let rowCount = 0;
        const abort = () => reject(new Error('MySQL operation was cancelled.'));
        signal.addEventListener('abort', abort, { once: true });
        const query = this.queryConnections.get(connection)!.query({ sql, rowsAsArray: true, timeout: 60000 });
        query.on('fields', (metadata: unknown) => {
          if (Array.isArray(metadata)) fields = metadata;
        });
        query.on('result', (row: unknown[] | ResultSetHeader) => {
          if (Array.isArray(row)) {
            rowCount += 1;
            if (rows.length < 1000) rows.push(row);
          } else header = row;
        });
        query.once('error', (error) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        });
        query.once('end', () => {
          signal.removeEventListener('abort', abort);
          resolve({ rows: header ?? rows, fields, rowCount });
        });
        if (signal.aborted) abort();
      });
      if (!Array.isArray(rows)) {
        const result = rows as ResultSetHeader;
        return {
          hasResultSet: false,
          columns: [],
          rows: [],
          rowCount: 0,
          truncated: false,
          changes: result.affectedRows,
          lastInsertRowId: result.insertId,
        };
      }
      const values = rows as unknown as unknown[][];
      return {
        hasResultSet: true,
        columns: fields.map((field) => field.name),
        rows: values
          .slice(0, 1000)
          .map((row) =>
            row.map((value) =>
              value === null
                ? null
                : typeof value === 'number' || typeof value === 'string'
                  ? value
                  : Buffer.isBuffer(value)
                    ? value.toString('hex')
                    : value instanceof Date
                      ? value.toISOString()
                      : JSON.stringify(value),
            ),
          ),
        rowCount,
        truncated: rowCount > 1000,
        changes: 0,
      };
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const connection of this.connections) connection.destroy();
    this.connections.clear();
  }

  private async withConnection<T>(
    asset: MysqlConnectionConfiguration,
    database: string | undefined,
    signal: AbortSignal | undefined,
    run: (connection: Connection) => Promise<T>,
  ): Promise<T> {
    if (this.disposed || signal?.aborted) throw new Error('MySQL operation was cancelled.');
    const credentials = await this.credentials.list();
    const credential = credentials.find((c) => c.id === asset.credentialId);
    if (!credential) throw new Error('Credential not found.');
    if (credential.type !== 'password') throw new Error('MySQL requires a password credential.');
    const tunnel = asset.proxyAssetIds?.length
      ? await this.ssh.openTunnel(asset.proxyAssetIds, asset.host, asset.port, signal)
      : undefined;
    try {
      if (this.disposed || signal?.aborted) throw new Error('MySQL operation was cancelled.');
      const coreConnection = createConnection({
        host: asset.host,
        port: asset.port,
        stream: tunnel ? () => connect(tunnel.port, tunnel.host) : undefined,
        user: asset.username || credential.username,
        password: credential.password ?? '',
        database: database ?? asset.database,
        ssl: asset.tls ? { rejectUnauthorized: true } : undefined,
        connectTimeout: 10000,
        supportBigNumbers: true,
        bigNumberStrings: true,
        dateStrings: true,
        multipleStatements: false,
      });
      const connection = coreConnection.promise();
      this.queryConnections.set(connection, coreConnection);
      try {
        await connection.connect();
      } catch (error) {
        connection.destroy();
        throw error;
      }
      if (this.disposed || signal?.aborted) {
        connection.destroy();
        throw new Error('MySQL operation was cancelled.');
      }
      this.connections.add(connection);
      const abort = () => connection.destroy();
      signal?.addEventListener('abort', abort, { once: true });
      try {
        return await run(connection);
      } finally {
        signal?.removeEventListener('abort', abort);
        this.connections.delete(connection);
        connection.destroy();
      }
    } finally {
      tunnel?.close();
    }
  }
}

function isMysqlAsset(value: unknown): value is MysqlConnectionConfiguration {
  if (!value || typeof value !== 'object') return false;
  const asset = value as Partial<MysqlConnectionConfiguration>;
  return (
    asset.type === 'mysql' &&
    typeof asset.id === 'string' &&
    /^[a-zA-Z0-9-]+$/.test(asset.id) &&
    typeof asset.name === 'string' &&
    typeof asset.host === 'string' &&
    typeof asset.credentialId === 'string' &&
    typeof asset.port === 'number' &&
    Number.isInteger(asset.port) &&
    asset.port > 0 &&
    asset.port <= 65535 &&
    typeof asset.tls === 'boolean' &&
    (asset.database === undefined || typeof asset.database === 'string') &&
    (asset.proxyAssetIds === undefined ||
      (Array.isArray(asset.proxyAssetIds) &&
        asset.proxyAssetIds.every((id) => typeof id === 'string' && id.trim().length > 0)))
  );
}

function requireMysqlConfiguration(value: AssetRecord): MysqlConnectionConfiguration {
  if (!isMysqlAsset(value)) throw new Error(`Invalid MySQL configuration: ${value.name}`);
  return value;
}
