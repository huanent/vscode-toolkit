import type { DatabaseEngine, TableTrigger, TableTriggerChange } from '@/features/database/protocol';

function isSql(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim()) && !value.includes('\0');
}

export function isTableTriggerChange(value: unknown): value is TableTriggerChange {
  if (!value || typeof value !== 'object' || !('operation' in value)) return false;
  if (value.operation === 'create') return 'sql' in value && isSql(value.sql);
  if (value.operation !== 'update' && value.operation !== 'delete') return false;
  if (!('original' in value)) return false;
  const { original } = value;
  return (
    !!original &&
    typeof original === 'object' &&
    'name' in original &&
    isSql(original.name) &&
    'sql' in original &&
    isSql(original.sql) &&
    (value.operation === 'delete' || ('sql' in value && isSql(value.sql)))
  );
}

export function requireCurrentTrigger<T extends TableTrigger>(triggers: T[], original: TableTrigger): T {
  const current = triggers.find(({ name }) => name === original.name);
  if (!current || current.sql !== original.sql)
    throw new Error('The trigger changed. Reload the trigger list and try again.');
  return current;
}

export function prepareTriggerSql(
  sql: string,
  engine: DatabaseEngine,
  schema: string,
  table: string,
  quote: (name: string) => string,
): { sql: string; name: string } {
  const tokens = sql.matchAll(
    /\s+|--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[\p{L}\p{N}_$\u0080-\uFFFF]+|[^\s]/gu,
  );
  const fail = () => {
    throw new Error('Enter one CREATE TRIGGER statement for this table, without IF NOT EXISTS or OR REPLACE.');
  };
  const next = () => {
    for (let item = tokens.next(); !item.done; item = tokens.next()) {
      const [text] = item.value;
      if (engine === 'mysql' && /^(?:\/\*(?:!|M!)|--[^\s])/i.test(text)) fail();
      if (!/^\s|^--|^\/\*/.test(text)) return item.value;
    }
  };
  const is = (token: RegExpMatchArray | undefined, keyword: string) => token?.[0].toUpperCase() === keyword;
  const expect = (keyword: string) => {
    if (!is(next(), keyword)) fail();
  };
  const identifier = (token: RegExpMatchArray | undefined) => {
    if (!token) return fail();
    const text = token[0];
    const first = text[0];
    if ((engine === 'mysql' ? '`' : engine === 'sqlite' ? '"`[\'' : '"').includes(first)) {
      return text.slice(1, -1).replaceAll(first + first, first);
    }
    if (!/^[\p{L}\p{N}_$\u0080-\uFFFF]+$/u.test(text)) return fail();
    return engine === 'postgresql' ? text.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : text;
  };
  const qualified = (first: RegExpMatchArray | undefined) => {
    const initial = identifier(first);
    const separator = next();
    if (!is(separator, '.')) return { name: initial, next: separator };
    const last = next();
    if (initial !== schema) fail();
    return { name: identifier(last), next: next() };
  };

  expect('CREATE');
  let kind = next();
  if (engine === 'mysql' && is(kind, 'DEFINER')) {
    expect('=');
    const user = next();
    kind = next();
    if (is(kind, '@')) {
      if (!user || !next()) fail();
      kind = next();
    } else if (is(user, 'CURRENT_USER') && is(kind, '(')) {
      expect(')');
      kind = next();
    } else if (!is(user, 'CURRENT_USER')) fail();
  }
  const constraint = engine === 'postgresql' && is(kind, 'CONSTRAINT');
  if (constraint) kind = next();
  if (!is(kind, 'TRIGGER')) fail();
  const firstName = next();
  const trigger = qualified(firstName);
  const timing = trigger.next;
  if (
    !firstName ||
    !timing ||
    !['BEFORE', 'AFTER', 'INSTEAD', 'INSERT', 'UPDATE', 'DELETE'].includes(timing[0].toUpperCase())
  )
    return fail();
  let token = next();
  while (token && !is(token, 'ON') && !is(token, ';')) token = next();
  if (!is(token, 'ON')) fail();
  const firstTable = next();
  const target = qualified(firstTable);
  if (!firstTable || target.name !== table || !target.next) return fail();

  if (engine === 'sqlite') {
    let previous = target.next;
    // A trigger ends at END following the final body statement's semicolon, not at a CASE ... END expression.
    for (let current = next(); current; current = next()) {
      if (is(previous, ';') && is(current, 'END')) {
        const suffix = next();
        if ((!suffix || is(suffix, ';')) && !next()) {
          return {
            name: trigger.name,
            sql: `CREATE TRIGGER main.${quote(trigger.name)} ${sql.slice(timing.index, firstTable.index)}${quote(table)} ${sql.slice(target.next.index, suffix?.index).trimEnd()}`,
          };
        }
        break;
      }
      previous = current;
    }
    return fail();
  }

  const qualifiedTable = `${quote(schema)}.${quote(table)}`;
  const name = engine === 'mysql' ? `${quote(schema)}.${quote(trigger.name)}` : quote(trigger.name);
  return {
    name: trigger.name,
    sql: `${engine === 'mysql' ? sql.slice(0, firstName.index) : `CREATE ${constraint ? 'CONSTRAINT ' : ''}TRIGGER `}${name} ${sql.slice(timing.index, firstTable.index)}${qualifiedTable} ${sql.slice(target.next.index)}`,
  };
}
