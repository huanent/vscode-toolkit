import { useEffect, useRef, useState, type MouseEvent } from 'react';
import type {
  ExplorerDirectory,
  ExplorerEntry,
  ExplorerSizeMessage,
  ExplorerWebviewMessage,
} from '@/features/explorer/protocol';
import { mountWebview } from '@/webview/bootstrap';
import { Empty } from '@/webview/components/ui/empty';
import { ErrorMessage } from '@/webview/components/ui/error-message';
import { DataGrid } from '@/webview/components/ui/data-grid';
import { DataList, type DataListColumn } from '@/webview/components/ui/data-list';
import { Button } from '@/webview/components/ui/button';
import { Icon } from '@/webview/components/ui/icons';
import { Loading } from '@/webview/components/ui/loading';
import { formatDateTime, formatSize } from '@/webview/utils/format';
import { getRootData, postToHost, useHostData } from '@/webview/utils/host-data';
import { ExplorerToolbar, type ExplorerViewMode } from '@/webview/pages/explorer/components/explorer-toolbar';
import {
  type ExplorerSortDirection,
  type ExplorerSortField,
  formatAddress,
  getAddressSegments,
  indexEntries,
  sortEntries,
} from '@/webview/pages/explorer/explorer-location';
import '@/webview/styles.css';

const columns: DataListColumn<ExplorerEntry>[] = [
  {
    key: 'name',
    header: 'Name',
    sortable: true,
    className: 'flex-1',
    headerClassName: 'pl-5',
    cell: (entry) => (
      <div className="flex min-w-0 items-center gap-1">
        <Icon name={entry.type === 'directory' ? 'folder' : 'file'} />
        <span className="truncate">{entry.name}</span>
      </div>
    ),
  },
  {
    key: 'modified',
    header: 'Modified',
    sortable: true,
    className: 'w-36 shrink-0 whitespace-nowrap',
    align: 'left',
    cell: (entry) => (
      <div className="text-(--vscode-descriptionForeground)">
        {entry.modifiedAt === undefined ? '—' : formatDateTime(entry.modifiedAt)}
      </div>
    ),
  },
  {
    key: 'created',
    header: 'Created',
    sortable: true,
    className: 'w-36 shrink-0 whitespace-nowrap',
    align: 'left',
    cell: (entry) => (
      <div className="text-(--vscode-descriptionForeground)">
        {entry.createdAt === undefined ? '—' : formatDateTime(entry.createdAt)}
      </div>
    ),
  },
  {
    key: 'size',
    header: 'Size',
    sortable: true,
    className: 'w-14 shrink-0 whitespace-nowrap',
    align: 'right',
    cell: (entry) =>
      entry.type === 'directory' && entry.uri ? (
        <Button
          variant="ghost"
          size="sm"
          className="-mr-1 border-0 text-(--vscode-descriptionForeground)"
          title={entry.sizeCalculating ? 'Cancel size calculation' : 'Calculate folder size'}
          aria-label={`${entry.sizeCalculating ? 'Cancel size calculation for' : 'Calculate size of'} ${entry.name}`}
          onClick={() => postToHost({ type: 'toggleDirectorySize', uri: entry.uri } satisfies ExplorerWebviewMessage)}
        >
          {entry.sizeCalculating ? (
            <Icon name="loading" className="animate-spin motion-reduce:animate-none" />
          ) : entry.size === undefined ? (
            '—'
          ) : (
            formatSize(entry.size)
          )}
        </Button>
      ) : (
        <div className="text-(--vscode-descriptionForeground)">
          {entry.size === undefined ? '—' : formatSize(entry.size)}
        </div>
      ),
  },
];

function describeEntry(entry: ExplorerEntry): string {
  return [
    entry.name,
    entry.modifiedAt === undefined ? undefined : `Modified: ${formatDateTime(entry.modifiedAt)}`,
    entry.createdAt === undefined ? undefined : `Created: ${formatDateTime(entry.createdAt)}`,
    entry.size === undefined ? undefined : `Size: ${formatSize(entry.size)}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function App() {
  const [viewMode, setViewMode] = useState<ExplorerViewMode>(() =>
    getRootData('viewMode') === 'grid' ? 'grid' : 'list',
  );
  const [sortField, setSortField] = useState<ExplorerSortField>('name');
  const [sortDirection, setSortDirection] = useState<ExplorerSortDirection>('ascending');
  const state = useHostData<ExplorerDirectory, ExplorerSizeMessage>((message, previous) => {
    if (message.type !== 'directorySize' || previous.status !== 'loaded' || previous.data.location !== message.location)
      return undefined;
    return {
      ...previous,
      data: {
        ...previous.data,
        entries: previous.data.entries.map((entry) =>
          entry.uri === message.uri
            ? { ...entry, sizeCalculating: message.calculating, size: message.size ?? entry.size }
            : entry,
        ),
      },
    };
  });
  const [selection, setSelection] = useState<{
    location: string | null;
    reveal?: ExplorerDirectory['reveal'];
    keys: Set<string>;
    anchor: string | null;
  }>({ location: null, keys: new Set(), anchor: null });
  const filesRef = useRef<HTMLElement>(null);
  const reveal = state.status === 'loaded' ? state.data.reveal : undefined;

  useEffect(() => {
    if (reveal) {
      filesRef.current
        ?.querySelector('[role="row"][aria-selected="true"], button[aria-pressed="true"]')
        ?.scrollIntoView({ block: 'nearest' });
    }
  }, [reveal]);

  if (state.status === 'error') {
    return (
      <main className="p-2">
        <ErrorMessage message={state.message} />
      </main>
    );
  }

  if (state.status === 'loading') {
    return (
      <main className="grid min-h-screen place-items-center bg-(--vscode-editor-background) p-4 text-(--vscode-foreground)">
        <Loading label="Reading workspace files..." />
      </main>
    );
  }

  const { entries, ancestors, location, canGoBack, hasWorkspace } = state.data;
  if (selection.location !== location || selection.reveal !== reveal) {
    if (reveal) {
      setSelection({ location, reveal, keys: new Set([reveal.entryId]), anchor: reveal.entryId });
    } else if (selection.location !== location) {
      setSelection({ location, keys: new Set(), anchor: null });
    } else {
      setSelection({ ...selection, reveal });
    }
  }
  if (!hasWorkspace) {
    return (
      <main className="grid min-h-screen place-items-center bg-(--vscode-editor-background) text-(--vscode-foreground)">
        <Empty
          title="No workspace folder"
          description="Open a folder or workspace to browse its files."
          icon="folder-opened"
        />
      </main>
    );
  }

  const index = indexEntries(ancestors);
  const children = sortEntries(entries, sortField, sortDirection);
  const parentLocation = ancestors.at(-2)?.id ?? null;
  const parentEntry: ExplorerEntry | undefined = parentLocation
    ? { id: 'parent-directory', name: '..', type: 'directory', uri: '' }
    : undefined;
  const displayedEntries = parentEntry ? [parentEntry, ...children] : children;
  const selectedKeys = selection.location === location ? selection.keys : new Set<string>();
  const selectedUris = children.filter((entry) => selectedKeys.has(entry.id)).map((entry) => entry.uri);
  const entryContext = (entry: ExplorerEntry): Record<string, unknown> =>
    entry === parentEntry
      ? { webviewSection: 'explorer', preventDefaultContextMenuItems: true }
      : {
          explorerEntryUri: entry.uri,
          explorerEntryType: entry.type,
          explorerSelectedUris: selectedKeys.has(entry.id) ? selectedUris : [entry.uri],
          explorerSelectionCount: selectedKeys.has(entry.id) ? selectedUris.length : 1,
        };
  const selectEntry = (entry: ExplorerEntry, event: MouseEvent<HTMLElement>) => {
    if (entry === parentEntry) return;
    if (event.detail > 1) return;
    const additive = event.ctrlKey || event.metaKey;
    const anchorIndex =
      selection.location === location ? children.findIndex((child) => child.id === selection.anchor) : -1;
    const entryIndex = children.findIndex((child) => child.id === entry.id);
    if (event.shiftKey && anchorIndex >= 0) {
      const keys = new Set(additive ? selectedKeys : []);
      for (const child of children.slice(Math.min(anchorIndex, entryIndex), Math.max(anchorIndex, entryIndex) + 1)) {
        keys.add(child.id);
      }
      setSelection({ location, reveal, keys, anchor: selection.anchor });
    } else {
      const keys = new Set(additive ? selectedKeys : []);
      if (additive && keys.has(entry.id)) keys.delete(entry.id);
      else keys.add(entry.id);
      setSelection({ location, reveal, keys, anchor: entry.id });
    }
  };
  const navigate = (uri: string | null) => {
    if (uri !== location) postToHost({ type: 'readDirectory', uri } satisfies ExplorerWebviewMessage);
  };

  const openEntry = (entry: ExplorerEntry) => {
    if (entry === parentEntry) navigate(parentLocation);
    else if (entry.type === 'directory') navigate(entry.id);
    else postToHost({ type: 'openFile', uri: entry.uri } satisfies ExplorerWebviewMessage);
  };

  return (
    <main
      className="flex h-dvh flex-col overflow-hidden bg-(--vscode-editor-background) text-(--vscode-foreground)"
      onKeyDownCapture={(event) => {
        const target = event.target as HTMLElement;
        if (target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
        const selectAllKey =
          event.key.toLowerCase() === 'a' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
        if (selectAllKey && children.length) {
          event.preventDefault();
          event.stopPropagation();
          setSelection({
            location,
            reveal,
            keys: new Set(children.map((entry) => entry.id)),
            anchor: children[0]?.id ?? null,
          });
          return;
        }
        const transferKey =
          (event.metaKey || event.ctrlKey) &&
          !event.altKey &&
          !event.shiftKey &&
          ['c', 'x', 'v'].includes(event.key.toLowerCase());
        if (transferKey) {
          event.preventDefault();
          event.stopPropagation();
          if (event.repeat) return;
          if (event.key.toLowerCase() === 'v') {
            postToHost({ type: 'pasteEntries' } satisfies ExplorerWebviewMessage);
          } else if (selectedUris.length) {
            postToHost({
              type: event.key.toLowerCase() === 'x' ? 'cutEntries' : 'copyEntries',
              uris: selectedUris,
            } satisfies ExplorerWebviewMessage);
          }
          return;
        }
        const deleteKey =
          event.key === 'Delete' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
        const macDeleteKey =
          event.key === 'Backspace' && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
        if ((!deleteKey && !macDeleteKey) || !selectedUris.length) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) postToHost({ type: 'deleteEntries', uris: selectedUris } satisfies ExplorerWebviewMessage);
      }}
    >
      <ExplorerToolbar
        address={formatAddress(index, location)}
        addressSegments={getAddressSegments(index, location)}
        canGoBack={canGoBack}
        favorites={state.data.favorites ?? []}
        onToggleFavorite={(address) => postToHost({ type: 'toggleFavorite', address } satisfies ExplorerWebviewMessage)}
        viewMode={viewMode}
        onBack={() => postToHost({ type: 'goBack' } satisfies ExplorerWebviewMessage)}
        onRefresh={() => postToHost({ type: 'refresh' } satisfies ExplorerWebviewMessage)}
        onAddressSubmit={(address) => {
          postToHost({ type: 'navigateAddress', address } satisfies ExplorerWebviewMessage);
          return true;
        }}
        onNavigate={navigate}
        segmentContext={(segment) => ({
          webviewSection: 'explorer',
          preventDefaultContextMenuItems: true,
          explorerDirectoryUri: segment.location,
          explorerEntryUri: segment.location,
          explorerEntryType: 'directory',
          explorerSelectedUris: segment.location ? [segment.location] : [],
          explorerSelectionCount: segment.location ? 1 : 0,
        })}
        onViewModeChange={(mode) => {
          setViewMode(mode);
          postToHost({ type: 'setViewMode', mode } satisfies ExplorerWebviewMessage);
        }}
      />
      <section
        ref={filesRef}
        className="flex min-h-0 flex-1 flex-col overflow-hidden outline-none"
        aria-label="Files"
        tabIndex={0}
        onMouseDown={(event) => {
          const target = event.target as HTMLElement;
          if (!target.closest('[role="row"], button, [role="button"], input, textarea, select, [contenteditable]')) {
            event.currentTarget.focus();
          }
        }}
        data-vscode-context={JSON.stringify({
          webviewSection: 'explorer',
          preventDefaultContextMenuItems: true,
          explorerDirectoryUri: location,
        })}
      >
        {displayedEntries.length === 0 ? (
          <Empty title="Empty folder" description="This folder has no files." icon="folder" />
        ) : viewMode === 'list' ? (
          <DataList
            ariaLabel="Files"
            entries={displayedEntries}
            columns={columns}
            entryKey={(entry) => entry.id}
            entryContext={entryContext}
            isSelected={(entry) => selectedKeys.has(entry.id)}
            isCut={(entry) => (state.data.cutUris ?? []).includes(entry.uri)}
            onSelect={selectEntry}
            onOpen={openEntry}
            sortColumnKey={sortField}
            sortDirection={sortDirection}
            onSortChange={(columnKey, direction) => {
              setSortField(columnKey as ExplorerSortField);
              setSortDirection(direction);
            }}
          />
        ) : (
          <DataGrid
            ariaLabel="Files"
            entries={displayedEntries}
            entryKey={(entry) => entry.id}
            entryContext={entryContext}
            isSelected={(entry) => selectedKeys.has(entry.id)}
            isCut={(entry) => (state.data.cutUris ?? []).includes(entry.uri)}
            onSelect={selectEntry}
            label={(entry) => entry.name}
            icon={(entry) => <Icon name={entry.type === 'directory' ? 'folder' : 'file'} size="3xl" />}
            title={describeEntry}
            onOpen={openEntry}
          />
        )}
      </section>
    </main>
  );
}

mountWebview('root', <App />);
