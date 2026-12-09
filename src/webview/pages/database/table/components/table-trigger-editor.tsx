import { useEffect, useRef, useState } from 'react';
import type {
  DatabaseEngine,
  DatabaseWebviewMessage,
  TableTrigger,
  TableTriggerChange,
} from '@/features/database/protocol';
import { quoteIdentifier } from '@/features/database/sqlite-schema';
import { Button } from '@/webview/components/ui/button';
import { DataList, type DataListColumn } from '@/webview/components/ui/data-list';
import { Dialog } from '@/webview/components/ui/dialog';
import { FormItem } from '@/webview/components/ui/form';
import { Icon } from '@/webview/components/ui/icons';
import { Textarea } from '@/webview/components/ui/textarea';
import { postToHost } from '@/webview/utils/host-data';

function template(engine: DatabaseEngine, table: string) {
  const target = engine === 'mysql' ? `\`${table.replaceAll('`', '``')}\`` : quoteIdentifier(table);
  const header = `CREATE TRIGGER trigger_name\nAFTER INSERT ON ${target}\nFOR EACH ROW`;
  if (engine === 'postgresql') return `${header}\nEXECUTE FUNCTION trigger_function();`;
  return `${header}\nBEGIN\n  ${engine === 'mysql' ? 'SET @trigger_fired = 1;' : 'SELECT 1;'}\nEND;`;
}

export function TableTriggerEditor({
  table,
  engine,
  onBusyChange,
}: {
  table: string;
  engine: DatabaseEngine;
  onBusyChange: (busy: boolean) => void;
}) {
  const [triggers, setTriggers] = useState<TableTrigger[]>();
  const [busy, setBusy] = useState(true);
  const [draft, setDraft] = useState<{ original?: TableTrigger; sql: string }>();
  const pending = useRef<string | undefined>(undefined);

  const request = (change?: TableTriggerChange) => {
    if (pending.current) return;
    const requestId = crypto.randomUUID();
    pending.current = requestId;
    setBusy(true);
    onBusyChange(true);
    postToHost(
      change
        ? { type: 'changeTableTrigger', requestId, tableName: table, change }
        : { type: 'readTableTriggers', requestId, tableName: table },
    );
  };

  useEffect(() => {
    const listener = ({ data }: MessageEvent<DatabaseWebviewMessage>) => {
      if (data?.type !== 'tableTriggersResult' || data.requestId !== pending.current) return;
      pending.current = undefined;
      setBusy(false);
      onBusyChange(false);
      if (data.triggers || data.success) setTriggers(data.triggers);
      if (data.success) setDraft(undefined);
    };
    window.addEventListener('message', listener);
    const requestId = crypto.randomUUID();
    pending.current = requestId;
    postToHost({ type: 'readTableTriggers', requestId, tableName: table });
    return () => window.removeEventListener('message', listener);
  }, [table, onBusyChange]);

  const columns: DataListColumn<TableTrigger>[] = [
    { key: 'name', header: 'Name', className: 'min-w-32 flex-1', cell: ({ name }) => name },
    {
      key: 'actions',
      header: 'Actions',
      className: 'w-24 shrink-0',
      align: 'right',
      cell: (trigger) => (
        <div className="flex justify-end gap-1">
          <Button
            size="sm"
            variant="ghost"
            prefix={<Icon name="edit" size="sm" />}
            title="View or edit trigger"
            aria-label={`View or edit trigger ${trigger.name}`}
            disabled={busy || Boolean(draft)}
            onClick={() => setDraft({ original: trigger, sql: trigger.sql })}
          />
          <Button
            size="sm"
            variant="ghost"
            prefix={<Icon name="trash" size="sm" />}
            title="Delete trigger"
            aria-label={`Delete trigger ${trigger.name}`}
            disabled={busy || Boolean(draft)}
            onClick={() => request({ operation: 'delete', original: trigger })}
          />
        </div>
      ),
    },
  ];

  return (
    <section aria-label="Triggers" aria-busy={busy} className="flex min-w-0 flex-col gap-2 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>Trigger changes are applied separately from column changes.</span>
        <div className="flex gap-1">
          <Button variant="secondary" disabled={busy || Boolean(draft)} onClick={() => request()}>
            Reload
          </Button>
          <Button
            variant="secondary"
            disabled={busy || Boolean(draft) || !triggers}
            onClick={() => setDraft({ sql: template(engine, table) })}
          >
            Add Trigger
          </Button>
        </div>
      </div>
      <DataList
        ariaLabel="Triggers"
        columns={columns}
        entries={triggers ?? []}
        entryKey={({ name }) => name}
        scrollBodyOnly
        className="max-h-48 flex-none bg-transparent"
        emptyMessage={busy ? 'Loading triggers...' : triggers ? 'No triggers.' : 'Triggers unavailable.'}
      />
      {draft && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setDraft(undefined);
          }}
          title={draft.original ? `Trigger: ${draft.original.name}` : 'Add Trigger'}
          description={
            engine === 'postgresql'
              ? 'Enter one CREATE TRIGGER statement that calls an existing trigger function.'
              : 'Enter one CREATE TRIGGER statement for this table. Do not include DELIMITER commands.'
          }
          className="w-160 max-w-full"
          onSave={() =>
            request(
              draft.original
                ? { operation: 'update', original: draft.original, sql: draft.sql }
                : { operation: 'create', sql: draft.sql },
            )
          }
          saveLabel="Apply Trigger"
          saveDisabled={!draft.sql.trim() || draft.sql === draft.original?.sql}
          pending={busy}
        >
          {engine === 'mysql' && draft.original && (
            <p className="mb-2">
              MySQL replaces triggers outside a transaction and may change their execution order. If replacement fails,
              Toolkit attempts to restore the original definition.
            </p>
          )}
          <FormItem name="trigger-sql" label="SQL Definition">
            <Textarea
              value={draft.sql}
              onChange={(event) => setDraft({ ...draft, sql: event.target.value })}
              disabled={busy}
              spellCheck={false}
              className="w-full font-mono"
              rows={12}
            />
          </FormItem>
        </Dialog>
      )}
    </section>
  );
}
