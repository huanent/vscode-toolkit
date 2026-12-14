import { basename, dirname, posix, sep } from 'node:path';
import * as vscode from 'vscode';
import type { AssetService } from '@/features/assets/service';
import type { SshService } from '@/features/ssh/ssh-service';
import { serveWebviewData } from '@/host/webview-bridge';
import { getWebviewHtml } from '@/host/webview-html';
import { showOperationError } from '@/host/utils/show-operation-error';
import { formatTabTitle } from '@/shared/tab-title';
import { SftpFileService } from './file-service';
import { registerSftpFileSystem } from './file-system';
import { LocalResourceMonitor, SftpResourceMonitor } from './resource-monitor';
import type { SftpEditorData, SftpRequest, SftpSide, SshConnectionConfiguration } from '@/features/ssh/protocol';

export function registerSftpEditor(context: vscode.ExtensionContext, ssh: SshService, assets: AssetService): void {
  registerSftpFileSystem(context, ssh);
  const panels = new Map<string, vscode.WebviewPanel>();
  const handlers = new Map<string, (request: SftpRequest) => Promise<void>>();
  context.subscriptions.push(
    vscode.commands.registerCommand('toolkit.ssh.openFromSftp', async () => {
      const entry = [...panels.entries()].find(([, panel]) => panel.active);
      if (!entry) return;
      try {
        await ssh.execute(await assets.get(entry[0]), { type: 'assetAction', action: 'connect' });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        vscode.window.setStatusBarMessage(`SSH error: ${message}`, 5000);
      }
    }),
    vscode.commands.registerCommand('toolkit.sftp.copyPath', async (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      const target = value as Record<string, unknown>;
      if (typeof target.sftpEntryPath !== 'string') return;
      try {
        await vscode.env.clipboard.writeText(target.sftpEntryPath);
      } catch (error) {
        showOperationError(error);
      }
    }),
  );
  for (const action of ['createFile', 'createFolder'] as const) {
    context.subscriptions.push(
      vscode.commands.registerCommand(`toolkit.sftp.${action}`, async (value: unknown) => {
        if (!value || typeof value !== 'object') return;
        const target = value as Record<string, unknown>;
        if (
          typeof target.sftpAssetId !== 'string' ||
          typeof target.sftpCreatePath !== 'string' ||
          (target.sftpSide !== 'local' && target.sftpSide !== 'remote')
        )
          return;
        await handlers.get(target.sftpAssetId)?.({
          type: 'create',
          side: target.sftpSide,
          path: target.sftpCreatePath,
          directory: action === 'createFolder',
        });
      }),
    );
  }
  for (const action of ['upload', 'download', 'rename', 'delete'] as const) {
    context.subscriptions.push(
      vscode.commands.registerCommand(`toolkit.sftp.${action}`, async (value: unknown) => {
        if (!value || typeof value !== 'object') return;
        const target = value as Record<string, unknown>;
        if (
          typeof target.sftpAssetId !== 'string' ||
          typeof target.sftpEntryPath !== 'string' ||
          (target.sftpSide !== 'local' && target.sftpSide !== 'remote')
        )
          return;
        if (
          (action === 'upload' && target.sftpSide !== 'local') ||
          (action === 'download' && target.sftpSide !== 'remote')
        )
          return;
        await handlers.get(target.sftpAssetId)?.({
          type: action === 'upload' || action === 'download' ? 'transfer' : action,
          side: target.sftpSide,
          path: target.sftpEntryPath,
        });
      }),
    );
  }
  context.subscriptions.push(
    vscode.commands.registerCommand('toolkit.sftp.open', async (id: string) => {
      const asset = await assets.get(id);
      if (asset.type !== 'ssh') throw new Error('SFTP requires an SSH asset.');
      const existing = panels.get(asset.id);
      if (existing) {
        existing.reveal();
        return;
      }
      const panel = vscode.window.createWebviewPanel(
        'toolkit.sftp',
        formatTabTitle(`${asset.name}`, asset.folder),
        vscode.ViewColumn.Active,
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'dist')],
        },
      );
      panels.set(asset.id, panel);
      context.subscriptions.push(panel);
      panel.iconPath = new vscode.ThemeIcon('folder');
      const cancellation = new AbortController();
      const files = new SftpFileService(ssh, asset.id, cancellation.signal);
      const monitor = new SftpResourceMonitor(ssh, asset.id, cancellation.signal);
      const localMonitor = new LocalResourceMonitor();
      const history: Record<SftpSide, string[]> = { local: [], remote: [] };
      let data: SftpEditorData | undefined;
      const busy: Record<SftpSide, boolean> = { local: false, remote: false };
      let disposed = false;
      let localResourcesPending = false;
      const readFavorites = async () => {
        const current = (await assets.get(asset.id)) as SshConnectionConfiguration;
        return {
          local: context.globalState.get<string[]>('explorer.favorites', []),
          remote: current.sftpFavorites ?? [],
        };
      };
      const postData = async () => {
        if (!disposed && data) await panel.webview.postMessage({ type: 'loaded', data: { ...data, busy } });
      };
      const publish = async () => {
        if (disposed || !data) return;
        data.favorites = await readFavorites();
        await postData();
      };
      const publishInBackground = () => {
        void publish().catch((error: unknown) => {
          if (!disposed) console.error('Could not update SFTP view:', error);
        });
      };
      const updateResources = async () => {
        if (!data || !panel.visible || disposed) return;
        const current = data;
        if (!localResourcesPending) {
          localResourcesPending = true;
          void localMonitor
            .read(current.local.path)
            .then(
              (resources) => {
                if (!disposed) {
                  current.resources = { ...current.resources, local: resources };
                  publishInBackground();
                }
              },
              () => {
                if (!disposed) {
                  current.resources = { ...current.resources, local: undefined };
                  publishInBackground();
                }
              },
            )
            .finally(() => {
              localResourcesPending = false;
            });
        }
        const resources = await monitor.read();
        if (!disposed) {
          current.resources = { ...current.resources, remote: resources };
          publishInBackground();
        }
      };
      const resourceTimer = setInterval(() => void updateResources(), 5000);
      const refresh = async (sides: SftpSide[]) => {
        if (!data) return;
        const results = await Promise.allSettled(
          sides.map(async (side) => {
            if (!data) return;
            const directory = await files.list(side, data[side]?.path);
            if (data) data[side] = { ...directory, canGoBack: history[side].length > 0 };
          }),
        );
        const failure = results.find((result) => result.status === 'rejected');
        if (failure) throw failure.reason;
      };
      const bridge = serveWebviewData<SftpEditorData>(panel.webview, async () => {
        if (data) return { ...data, busy };
        const remote = files.list('remote').then(
          (directory) => ({ directory }),
          (error: unknown) => ({ error }),
        );
        const local = await files.list(
          'local',
          vscode.workspace.workspaceFolders?.find((folder) => folder.uri.scheme === 'file')?.uri.fsPath,
        );
        const favorites = await readFavorites();
        busy.remote = true;
        const initialData: SftpEditorData = { name: asset.name, local, busy, favorites };
        data = initialData;
        void updateResources();
        void remote.then((result) => {
          busy.remote = false;
          if (disposed) return;
          if ('directory' in result) initialData.remote = result.directory;
          else showOperationError(result.error);
          void postData().catch((error: unknown) => {
            if (disposed) return;
            if ('directory' in result) showOperationError(error);
            else console.error('Could not update SFTP view:', error);
          });
        });
        return data;
      });
      const handleRequest = async (request: SftpRequest) => {
        if (
          !data ||
          !request ||
          typeof request !== 'object' ||
          !['toggleFavorite', 'navigate', 'back', 'refresh', 'create', 'rename', 'delete', 'open', 'transfer'].includes(
            request.type,
          )
        )
          return;
        if ('side' in request && request.side !== 'local' && request.side !== 'remote') return;
        const sides: SftpSide[] =
          request.type === 'refresh' || request.type === 'transfer' ? ['local', 'remote'] : [request.side];
        if (sides.some((side) => busy[side])) return;
        const busySides = request.type === 'transfer' ? [] : sides;
        for (const side of busySides) busy[side] = true;
        let reportedFailure = false;
        try {
          await publish();
          if (request.type === 'toggleFavorite') {
            if (typeof request.address !== 'string' || !request.address.trim()) return;
            const current = (await assets.get(asset.id)) as typeof asset & SshConnectionConfiguration;
            const favorites =
              request.side === 'local'
                ? context.globalState.get<string[]>('explorer.favorites', [])
                : (current.sftpFavorites ?? []);
            const next = favorites.includes(request.address)
              ? favorites.filter((address) => address !== request.address)
              : [...favorites, request.address];
            if (request.side === 'local') await context.globalState.update('explorer.favorites', next);
            else {
              current.sftpFavorites = next;
              await assets.save(current);
            }
            return;
          }
          if (request.type === 'refresh') {
            await refresh(sides);
            return;
          }
          const side = request.side;
          const directory = data[side];
          if (request.type === 'navigate' || request.type === 'back') {
            const path = request.type === 'back' ? history[side].at(-1) : request.path;
            if (typeof path !== 'string') return;
            const localPath =
              side === 'local' && process.platform === 'win32' && /^\/[a-zA-Z]:\//.test(path) ? path.slice(1) : path;
            const next = await files.list(side, localPath, directory?.path);
            if (request.type === 'back') history[side].pop();
            else if (directory && next.path !== directory.path) history[side].push(directory.path);
            data[side] = { ...next, canGoBack: history[side].length > 0 };
            return;
          }
          if (!directory) throw new Error('Connect to the remote directory first.');
          if (request.type === 'create') {
            if (typeof request.path !== 'string') return;
            const name = await askName(request.directory ? 'New folder' : 'New file');
            if (name) await files.create(side, files.child(side, request.path, name), request.directory);
          } else {
            if (typeof request.path !== 'string') return;
            const parent = side === 'local' ? dirname(request.path) : posix.dirname(request.path);
            const listing = parent === directory.path ? directory : await files.list(side, parent);
            const entry = listing.entries.find((candidate) => candidate.path === request.path);
            if (!entry) throw new Error('The entry is no longer in this directory. Refresh and try again.');
            const separator = side === 'local' ? sep : '/';
            const containsCurrent = directory.path === entry.path || directory.path.startsWith(entry.path + separator);
            if (request.type === 'rename') {
              const name = await askName('Rename', entry.name);
              if (name && name !== entry.name) {
                if (listing.entries.some((candidate) => candidate.name === name))
                  throw new Error('An entry with this name already exists.');
                const target = files.child(side, listing.path, name);
                await files.rename(side, entry.path, target);
                if (containsCurrent) {
                  data[side] = await files.list(side, target + directory.path.slice(entry.path.length));
                  history[side] = [];
                }
              }
            } else if (request.type === 'delete') {
              const confirmed = await vscode.window.showWarningMessage(
                `Delete ${side} ${entry.type} "${entry.name}"?${side === 'remote' ? ' This cannot be undone.' : ''}`,
                { modal: true },
                'Delete',
              );
              if (confirmed === 'Delete') {
                await files.remove(side, entry.path);
                if (containsCurrent) {
                  data[side] = await files.list(side, listing.path);
                  history[side] = [];
                }
              }
            } else if (request.type === 'open') {
              if (entry.type !== 'file') return;
              await files.open(side, entry.path);
              return;
            } else if (request.type === 'transfer') {
              const destinationSide = side === 'local' ? 'remote' : 'local';
              const destination = data[destinationSide];
              if (!destination) throw new Error('Connect to the remote directory first.');
              const name = side === 'local' ? basename(entry.path) : posix.basename(entry.path);
              if (name.includes('\\') || name === '.' || name === '..') throw new Error('Invalid file name.');
              const listing = await files.list(destinationSide, destination.path);
              if (listing.entries.some((candidate) => candidate.name === name)) {
                const confirmed = await vscode.window.showWarningMessage(
                  `"${name}" already exists in ${destination.path}. Existing files will be overwritten and folders will be merged.`,
                  { modal: true },
                  'Overwrite',
                );
                if (confirmed !== 'Overwrite') return;
              }
              const controller = new AbortController();
              const signal = AbortSignal.any([cancellation.signal, controller.signal]);
              await Promise.resolve(
                vscode.window.withProgress(
                  {
                    location: vscode.ProgressLocation.Notification,
                    title: `${side === 'local' ? 'Uploading' : 'Downloading'} ${name}`,
                    cancellable: true,
                  },
                  async (progress, token) => {
                    const listener = token.onCancellationRequested(() => controller.abort());
                    let previous = 0;
                    try {
                      await files.transfer(
                        side,
                        entry.path,
                        files.child(destinationSide, destination.path, name),
                        signal,
                        (current, transferred, total) => {
                          const percent = total > 0 ? Math.min(100, (transferred / total) * 100) : 0;
                          progress.report({
                            message: `${current}: ${Math.floor(percent)}%`,
                            increment: entry.type === 'file' ? Math.max(0, percent - previous) : undefined,
                          });
                          previous = percent;
                        },
                      );
                    } finally {
                      listener.dispose();
                    }
                  },
                ),
              ).catch((error: unknown) => {
                if (!signal.aborted) throw error;
              });
            }
          }
          await refresh(sides);
        } catch (error) {
          if (!disposed) {
            reportedFailure = true;
            showOperationError(error);
          }
        } finally {
          for (const side of busySides) busy[side] = false;
          try {
            await publish();
          } catch (error) {
            if (!disposed && !reportedFailure) showOperationError(error);
            await postData().catch((postError: unknown) => {
              if (!disposed) console.error('Could not update SFTP view:', postError);
            });
          }
        }
      };
      handlers.set(asset.id, handleRequest);
      const listener = panel.webview.onDidReceiveMessage(handleRequest);
      const visibility = panel.onDidChangeViewState(() => {
        if (panel.visible) {
          publishInBackground();
          void updateResources();
        }
      });
      panel.onDidDispose(() => {
        disposed = true;
        clearInterval(resourceTimer);
        cancellation.abort();
        bridge.dispose();
        listener.dispose();
        visibility.dispose();
        panels.delete(asset.id);
        handlers.delete(asset.id);
      });
      panel.webview.html = getWebviewHtml(panel.webview, vscode.Uri.joinPath(context.extensionUri, 'dist'), {
        page: 'sftp',
        title: 'SFTP',
        data: { assetId: asset.id },
      });
    }),
  );
}

function askName(prompt: string, value?: string): Thenable<string | undefined> {
  return vscode.window.showInputBox({
    prompt,
    value,
    validateInput: (name) =>
      !name.trim() || name === '.' || name === '..' || /[\\/\0]/.test(name)
        ? 'Enter a valid file or folder name.'
        : undefined,
  });
}
