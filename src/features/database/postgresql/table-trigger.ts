import type { Client } from 'pg';
import type { TableTrigger, TableTriggerChange } from '@/features/database/protocol';
import {
  qualifyPostgresqlIdentifier as qualify,
  quotePostgresqlIdentifier as quote,
  validatePostgresqlIdentifier,
} from '@/features/database/postgresql/table-index';
import { prepareTriggerSql, requireCurrentTrigger } from '@/features/database/table-trigger';

interface PostgresqlTrigger extends TableTrigger {
  enabled: 'O' | 'D' | 'R' | 'A';
  comment: string | null;
}

async function readTriggerDefinitions(client: Client, schema: string, table: string): Promise<PostgresqlTrigger[]> {
  const { rows } = await client.query<PostgresqlTrigger>(
    `SELECT t.tgname AS name, pg_get_triggerdef(t.oid) AS sql, t.tgenabled AS enabled, obj_description(t.oid, 'pg_trigger') AS comment
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal ORDER BY t.tgname`,
    [schema, table],
  );
  return rows;
}

export async function readPostgresqlTriggers(client: Client, schema: string, table: string): Promise<TableTrigger[]> {
  return (await readTriggerDefinitions(client, schema, table)).map(({ name, sql }) => ({ name, sql }));
}

export async function changePostgresqlTrigger(
  client: Client,
  schema: string,
  table: string,
  change: TableTriggerChange,
): Promise<void> {
  const target = qualify(schema, table);
  const replacement =
    change.operation === 'delete' ? undefined : prepareTriggerSql(change.sql, 'postgresql', schema, table, quote);
  if (replacement) validatePostgresqlIdentifier(replacement.name);
  await client.query(`LOCK TABLE ${target} IN SHARE ROW EXCLUSIVE MODE`);
  const current =
    change.operation === 'create'
      ? undefined
      : requireCurrentTrigger(await readTriggerDefinitions(client, schema, table), change.original);
  if (current && replacement && change.operation === 'update' && change.sql === current.sql) return;
  if (current) await client.query(`DROP TRIGGER ${quote(current.name)} ON ${target}`);
  if (!replacement) return;
  // Named queries use the extended protocol, which accepts exactly one statement.
  await client.query({ name: 'toolkit-create-trigger', text: replacement.sql });
  if (!current) return;
  const enabled = { O: undefined, D: 'DISABLE', R: 'ENABLE REPLICA', A: 'ENABLE ALWAYS' }[current.enabled];
  if (enabled) await client.query(`ALTER TABLE ${target} ${enabled} TRIGGER ${quote(replacement.name)}`);
  if (current.comment !== null) {
    const comment = client.escapeLiteral(current.comment);
    await client.query(`COMMENT ON TRIGGER ${quote(replacement.name)} ON ${target} IS ${comment}`);
  }
}
