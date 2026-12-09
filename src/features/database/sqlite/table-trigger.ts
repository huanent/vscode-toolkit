import { randomUUID } from 'node:crypto';
import type { TableTrigger, TableTriggerChange } from '@/features/database/protocol';
import { quoteIdentifier as quote } from '@/features/database/sqlite-schema';
import { prepareTriggerSql } from '@/features/database/table-trigger';

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

export function sqliteTriggerQuery(table: string): string {
  return `SELECT name, sql FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ${literal(table)} ORDER BY name`;
}

export function parseSqliteTriggers(rows: Record<string, unknown>[]): TableTrigger[] {
  return rows.map(({ name, sql }) => {
    if (typeof name !== 'string' || typeof sql !== 'string') throw new Error('Invalid SQLite trigger definition.');
    return { name, sql };
  });
}

export function planSqliteTriggerChange(table: string, change: TableTriggerChange): string[] {
  const replacement =
    change.operation === 'delete' ? undefined : prepareTriggerSql(change.sql, 'sqlite', 'main', table, quote);
  const statements = ['BEGIN IMMEDIATE'];
  if (change.operation !== 'create') {
    const guard = `temp.${quote(`trigger_${randomUUID()}`)}`;
    const { name, sql } = change.original;
    statements.push(
      `CREATE TEMP TABLE ${guard} (current INTEGER CONSTRAINT trigger_definition_changed CHECK (current = 1))`,
      `INSERT INTO ${guard} SELECT EXISTS (SELECT 1 FROM (${sqliteTriggerQuery(table)}) WHERE name = ${literal(name)} AND sql = ${literal(sql)})`,
      `DROP TRIGGER main.${quote(name)}`,
      `DROP TABLE ${guard}`,
    );
  }
  if (replacement) statements.push(replacement.sql);
  return [...statements, 'COMMIT'];
}
