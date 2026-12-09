import type { Connection, RowDataPacket } from 'mysql2/promise';
import type { TableTrigger, TableTriggerChange } from '@/features/database/protocol';
import { quoteMysqlIdentifier as quote } from '@/features/database/mysql/schema';
import { prepareTriggerSql, requireCurrentTrigger } from '@/features/database/table-trigger';

interface MysqlTrigger extends TableTrigger {
  sqlMode: string;
}

async function readTriggerDefinitions(
  connection: Connection,
  database: string,
  table: string,
): Promise<MysqlTrigger[]> {
  const [names] = await connection.execute<(RowDataPacket & { name: string })[]>(
    `SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND EVENT_OBJECT_TABLE = ? ORDER BY TRIGGER_NAME`,
    [database, table],
  );
  return Promise.all(
    names.map(async ({ name }) => {
      const [[row]] = await connection.query<
        (RowDataPacket & { 'SQL Original Statement': string; sql_mode: string })[]
      >(`SHOW CREATE TRIGGER ${quote(database)}.${quote(name)}`);
      if (!row || typeof row['SQL Original Statement'] !== 'string')
        throw new Error(`Cannot read trigger definition: ${name}`);
      return { name, sql: row['SQL Original Statement'], sqlMode: row.sql_mode };
    }),
  );
}

export async function readMysqlTriggers(
  connection: Connection,
  database: string,
  table: string,
): Promise<TableTrigger[]> {
  return (await readTriggerDefinitions(connection, database, table)).map(({ name, sql }) => ({ name, sql }));
}

export async function changeMysqlTrigger(
  connection: Connection,
  database: string,
  table: string,
  change: TableTriggerChange,
): Promise<void> {
  const prepare = (sql: string) => prepareTriggerSql(sql, 'mysql', database, table, quote);
  if (change.operation === 'create') {
    await connection.query(prepare(change.sql).sql);
    return;
  }
  const current = requireCurrentTrigger(await readTriggerDefinitions(connection, database, table), change.original);
  const drop = (name: string) => connection.query(`DROP TRIGGER ${quote(database)}.${quote(name)}`);
  if (change.operation === 'delete') {
    await drop(current.name);
    return;
  }

  const replacement = prepare(change.sql);
  if (change.sql === current.sql) return;
  await connection.execute('SET SESSION sql_mode = ?', [current.sqlMode]);
  if (replacement.name.toLowerCase() !== current.name.toLowerCase()) {
    await connection.query(replacement.sql);
    try {
      await drop(current.name);
    } catch (error) {
      try {
        await drop(replacement.name);
      } catch (cleanupError) {
        throw new Error(
          `Could not remove the original trigger (${error}) or clean up the new trigger (${cleanupError}). Reload to check which triggers exist.`,
        );
      }
      throw error;
    }
    return;
  }

  await drop(current.name);
  try {
    await connection.query(replacement.sql);
  } catch (error) {
    try {
      await connection.query(current.sql);
    } catch (restoreError) {
      throw new Error(
        `Trigger replacement failed (${error}) and the original could not be restored (${restoreError}). Reload and check the trigger definition.`,
      );
    }
    throw new Error(
      `Trigger replacement failed; the original definition was restored. Check its execution order if multiple triggers share this event. ${error}`,
    );
  }
}
