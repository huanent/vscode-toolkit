import * as vscode from 'vscode';
import { serveWebviewData } from '@/host/webview-bridge';
import { getWebviewHtml } from '@/host/webview-html';
import { showOperationError } from '@/host/utils/show-operation-error';
import type { WebviewLoadedMessage } from '@/shared/webview-protocol';
import type { ExplorerDirectory, ExplorerSizeMessage, ExplorerWebviewMessage } from './protocol';
import { calculateDirectorySize, listDirectory, openExplorerFile, resolveExplorerAddress } from './service';
import { registerExplorerContextCommands } from './context-commands';
import type { FileClipboard } from '@/host/utils/file-clipboard';

type ExplorerDestination = string | null | { address: string };

export function registerExplorerCommands(context: vscode.ExtensionContext, clipboard: FileClipboard): void {
  let panel: vscode.WebviewPanel | undefined;
  let refresh: (() => Promise<void>) | undefined;
  let navigate: ((location: string) => Promise<void>) | undefined;

  registerExplorerContextCommands(
    context,
    async () => {
      await refresh?.();
    },
    clipboard,
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('toolkit.explorer.open', async (uri?: vscode.Uri) => {
      let requestedLocation: string | undefined;
      if (uri) {
        try {
          const stat = await vscode.workspace.fs.stat(uri);
          requestedLocation = (stat.type & vscode.FileType.Directory ? uri : vscode.Uri.joinPath(uri, '..')).toString();
        } catch (error) {
          showOperationError(error);
          return;
        }
      }
      if (panel) {
        panel.reveal();
        if (requestedLocation) await navigate?.(requestedLocation);
        return;
      }

      panel = vscode.window.createWebviewPanel('toolkit.explorer', 'Explorer', vscode.ViewColumn.One, {
        enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'dist')],
        retainContextWhenHidden: true,
      });
      panel.iconPath = new vscode.ThemeIcon('folder-opened');

      const target = panel;
      const folders = vscode.workspace.workspaceFolders ?? [];
      let location: string | null = requestedLocation ?? folders[0]?.uri.toString() ?? null;
      let history: (string | null)[] = [];
      let revision = 0;
      const sizeTasks = new Map<string, AbortController>();
      const cancelSizeTasks = () => {
        for (const [uri, task] of sizeTasks) {
          task.abort();
          if (location)
            void target.webview.postMessage({
              type: 'directorySize',
              location,
              uri,
              calculating: false,
            } satisfies ExplorerSizeMessage);
        }
        sizeTasks.clear();
      };
      const load = async (next: ExplorerDestination, mode: 'navigate' | 'back' | 'refresh') => {
        cancelSizeTasks();
        const request = ++revision;
        let data: ExplorerDirectory;
        let cutUris: string[];
        try {
          const { directory, fileUri } =
            typeof next === 'object' && next !== null
              ? await resolveExplorerAddress(next.address, location)
              : { directory: next };
          if (request !== revision) return undefined;
          data = await listDirectory(directory);
          if (request !== revision) return undefined;
          if (fileUri) {
            const entry = data.entries.find((entry) => entry.uri === fileUri);
            if (!entry) throw new Error('The file is not shown in its parent folder.');
            data.reveal = { entryId: entry.id };
          }
          cutUris = await clipboard.getCutUris();
        } catch (error) {
          if (request !== revision) return undefined;
          throw error;
        }
        if (request !== revision) return undefined;
        if (mode === 'back') history = history.slice(0, -1);
        else if (mode === 'navigate' && data.location !== location) history.push(location);
        location = data.location;
        target.title = data.ancestors.at(-1)?.name ?? 'Explorer';
        return {
          ...data,
          cutUris,
          canGoBack: history.length > 0,
          favorites: context.globalState.get<string[]>('explorer.favorites', []),
        };
      };
      const publish = async (next: ExplorerDestination, mode: 'navigate' | 'back' | 'refresh') => {
        try {
          const data = await load(next, mode);
          if (data) {
            await target.webview.postMessage({
              type: 'loaded',
              data,
            } satisfies WebviewLoadedMessage<ExplorerDirectory>);
          }
        } catch (error) {
          if (panel === target) showOperationError(error);
        }
      };
      refresh = () => publish(location, 'refresh');
      navigate = (next) => publish(next, 'navigate');
      const bridge = serveWebviewData<ExplorerDirectory>(target.webview, async () => {
        const data = await load(location, 'refresh');
        if (!data) throw new Error('Directory loading was superseded.');
        return data;
      });

      const messageListener = panel.webview.onDidReceiveMessage(async (message: ExplorerWebviewMessage) => {
        try {
          if (message.type === 'openFile') await openExplorerFile(message.uri);
          else if (message.type === 'refresh') await publish(location, 'refresh');
          else if (message.type === 'toggleDirectorySize') {
            const running = sizeTasks.get(message.uri);
            if (running) {
              running.abort();
              sizeTasks.delete(message.uri);
              if (location)
                await target.webview.postMessage({
                  type: 'directorySize',
                  location,
                  uri: message.uri,
                  calculating: false,
                } satisfies ExplorerSizeMessage);
            } else {
              if (!location) throw new Error('No directory is open.');
              const directory = vscode.Uri.parse(message.uri);
              const parent = vscode.Uri.joinPath(directory, '..');
              if (parent.toString() !== vscode.Uri.parse(location).toString())
                throw new Error('The folder is not in the current directory.');
              const task = new AbortController();
              const taskLocation = location;
              sizeTasks.set(message.uri, task);
              await target.webview.postMessage({
                type: 'directorySize',
                location: taskLocation,
                uri: message.uri,
                calculating: true,
              } satisfies ExplorerSizeMessage);
              try {
                const stat = await vscode.workspace.fs.stat(directory);
                if (!(stat.type & vscode.FileType.Directory) || stat.type & vscode.FileType.SymbolicLink)
                  throw new Error('Cannot calculate the size of this folder.');
                const size = await calculateDirectorySize(directory, task.signal);
                if (!task.signal.aborted && sizeTasks.get(message.uri) === task) {
                  await target.webview.postMessage({
                    type: 'directorySize',
                    location: taskLocation,
                    uri: message.uri,
                    calculating: false,
                    size,
                  } satisfies ExplorerSizeMessage);
                }
              } catch (error) {
                if (!task.signal.aborted && sizeTasks.get(message.uri) === task) {
                  await target.webview.postMessage({
                    type: 'directorySize',
                    location: taskLocation,
                    uri: message.uri,
                    calculating: false,
                  } satisfies ExplorerSizeMessage);
                  throw error;
                }
              } finally {
                if (sizeTasks.get(message.uri) === task) sizeTasks.delete(message.uri);
              }
            }
          } else if (message.type === 'copyEntries' || message.type === 'cutEntries') {
            if (!Array.isArray(message.uris) || !message.uris.every((uri) => typeof uri === 'string'))
              throw new Error('Invalid file selection.');
            await clipboard.write(
              [...new Set(message.uris)].map((uri) => vscode.Uri.parse(uri)),
              message.type === 'cutEntries',
            );
            await publish(location, 'refresh');
          } else if (message.type === 'pasteEntries') {
            if (!location) return;
            await clipboard.paste(vscode.Uri.parse(location));
          } else if (message.type === 'deleteEntries') {
            await vscode.commands.executeCommand('toolkit.explorer.delete', {
              explorerDirectoryUri: location,
              explorerEntryUri: Array.isArray(message.uris) ? message.uris[0] : undefined,
              explorerSelectedUris: message.uris,
            });
          } else if (message.type === 'readDirectory') await publish(message.uri, 'navigate');
          else if (message.type === 'navigateAddress') await publish({ address: message.address }, 'navigate');
          else if (message.type === 'setViewMode' && (message.mode === 'list' || message.mode === 'grid'))
            await context.globalState.update('explorer.viewMode', message.mode);
          else if (message.type === 'toggleFavorite' && typeof message.address === 'string') {
            const favorites = context.globalState.get<string[]>('explorer.favorites', []);
            const address = message.address;
            await context.globalState.update(
              'explorer.favorites',
              favorites.includes(address)
                ? favorites.filter((favorite) => favorite !== address)
                : [...favorites, address],
            );
            await publish(location, 'refresh');
          } else if (message.type === 'goBack' && history.length) {
            await publish(history[history.length - 1] ?? null, 'back');
          }
        } catch (error) {
          if (panel === target) showOperationError(error);
        }
      });

      panel.onDidDispose(() => {
        revision++;
        cancelSizeTasks();
        bridge.dispose();
        messageListener.dispose();
        panel = undefined;
        refresh = undefined;
        navigate = undefined;
      });

      panel.webview.html = getWebviewHtml(panel.webview, vscode.Uri.joinPath(context.extensionUri, 'dist'), {
        page: 'explorer',
        title: 'Explorer',
        data: { viewMode: context.globalState.get<string>('explorer.viewMode', 'list') },
      });
    }),
    vscode.commands.registerCommand('toolkit.explorer.openInExplorer', async (uri: vscode.Uri) => {
      await vscode.commands.executeCommand('toolkit.explorer.open', uri);
    }),
    vscode.commands.registerCommand('toolkit.explorer.refresh', async () => {
      await refresh?.();
    }),
  );
}
