import { homedir } from 'node:os';
import { readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { posix } from 'node:path';
import * as vscode from 'vscode';
import type { ExplorerDirectory, ExplorerEntry } from './protocol';

export async function calculateDirectorySize(uri: vscode.Uri, signal: AbortSignal): Promise<number> {
  let size = 0;
  const pending: vscode.Uri[] = [uri];
  while (pending.length && !signal.aborted) {
    const batch = pending.splice(0, 16);
    await Promise.all(
      batch.map(async (directory) => {
        if (signal.aborted) return;
        if (directory.scheme === 'file') {
          const children = await readdir(directory.fsPath, { withFileTypes: true });
          const files: string[] = [];
          for (const child of children) {
            if (signal.aborted) return;
            if (child.isSymbolicLink()) continue;
            const path = join(directory.fsPath, child.name);
            if (child.isDirectory()) pending.push(vscode.Uri.file(path));
            else if (
              child.isFile() ||
              (!child.isBlockDevice() && !child.isCharacterDevice() && !child.isFIFO() && !child.isSocket())
            ) {
              files.push(path);
            }
          }
          for (let index = 0; index < files.length && !signal.aborted; index += 4) {
            await Promise.all(
              files.slice(index, index + 4).map(async (path) => {
                const stat = await lstat(path);
                if (stat.isFile()) size += stat.size;
                else if (stat.isDirectory()) pending.push(vscode.Uri.file(path));
              }),
            );
          }
        } else {
          const children = await vscode.workspace.fs.readDirectory(directory);
          for (const [name, type] of children) {
            if (signal.aborted) return;
            if (type & vscode.FileType.SymbolicLink) continue;
            const child = vscode.Uri.joinPath(directory, name);
            if (type & vscode.FileType.Directory) pending.push(child);
            else {
              const stat = await vscode.workspace.fs.stat(child);
              if (stat.type & vscode.FileType.SymbolicLink) continue;
              if (stat.type & vscode.FileType.Directory) pending.push(child);
              else if (stat.type & vscode.FileType.File) size += stat.size;
            }
          }
        }
      }),
    );
  }
  return size;
}

export async function listDirectory(location: string | null): Promise<ExplorerDirectory> {
  const uri = location === null ? vscode.Uri.file(homedir()) : vscode.Uri.parse(location);
  const children = await vscode.workspace.fs.readDirectory(uri);
  const entries = children
    .filter(([name]) => name !== '.DS_Store')
    .map(([name, type]): ExplorerEntry => {
      const childUri = vscode.Uri.joinPath(uri, name).toString();
      return { id: childUri, uri: childUri, name, type: type & vscode.FileType.Directory ? 'directory' : 'file' };
    });
  let nextEntry = 0;
  await Promise.all(
    Array.from({ length: Math.min(entries.length, 32) }, async () => {
      while (nextEntry < entries.length) {
        const entry = entries[nextEntry++];
        await addStats(entry);
      }
    }),
  );
  const root = getSystemRoot(uri);
  const ancestors = [directoryEntry(root, '/')];
  let ancestorUri = root;
  for (const name of posix.relative(root.path, uri.path).split('/').filter(Boolean)) {
    ancestorUri = vscode.Uri.joinPath(ancestorUri, name);
    ancestors.push(directoryEntry(ancestorUri, name));
  }
  return { location: uri.toString(), ancestors, entries, canGoBack: false, hasWorkspace: true };
}

async function addStats(entry: ExplorerEntry): Promise<void> {
  try {
    const stat = await vscode.workspace.fs.stat(vscode.Uri.parse(entry.uri));
    entry.type = stat.type & vscode.FileType.Directory ? 'directory' : 'file';
    entry.createdAt = stat.ctime;
    entry.modifiedAt = stat.mtime;
    if (entry.type === 'file') entry.size = stat.size;
  } catch {
    // The entry may be removed between listing and stat.
  }
}

export async function openExplorerFile(value: string): Promise<void> {
  const uri = vscode.Uri.parse(value);
  await vscode.commands.executeCommand('vscode.open', uri);
}

export async function transferEntries(
  values: readonly string[],
  destinationValue: string,
  move: boolean,
): Promise<void> {
  const destination = vscode.Uri.parse(destinationValue);
  const destinationStat = await vscode.workspace.fs.stat(destination);
  if (!(destinationStat.type & vscode.FileType.Directory)) throw new Error('The paste destination is not a folder.');

  for (const value of values) {
    const source = vscode.Uri.parse(value);
    const sourceStat = await vscode.workspace.fs.stat(source);
    const name = posix.basename(source.path);
    if (!name || name === '.' || name === '/') throw new Error(`Cannot transfer "${source.toString()}".`);
    if (
      source.scheme === destination.scheme &&
      source.authority === destination.authority &&
      sourceStat.type & vscode.FileType.Directory
    ) {
      const relative = posix.relative(source.path, destination.path);
      if (relative === '' || (relative !== '..' && !relative.startsWith('../') && !posix.isAbsolute(relative)))
        throw new Error(`Cannot paste a folder into itself: "${source.toString()}".`);
    }

    const target = vscode.Uri.joinPath(destination, name);
    if (source.toString() === target.toString()) {
      if (move) continue;
      const extension = sourceStat.type & vscode.FileType.Directory ? '' : posix.extname(name);
      const stem = name.slice(0, name.length - extension.length);
      for (let suffix = 1; ; suffix++) {
        const copyTarget = vscode.Uri.joinPath(destination, `${stem} ${suffix}${extension}`);
        try {
          await vscode.workspace.fs.copy(source, copyTarget, { overwrite: false });
          break;
        } catch (error) {
          if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileExists') throw error;
        }
      }
      continue;
    }
    try {
      await vscode.workspace.fs.stat(target);
      throw new vscode.FileSystemError(`A file or folder named "${name}" already exists.`);
    } catch (error) {
      if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') throw error;
    }

    if (move) await vscode.workspace.fs.rename(source, target, { overwrite: false });
    else await vscode.workspace.fs.copy(source, target, { overwrite: false });
  }
}

function directoryEntry(uri: vscode.Uri, name: string): ExplorerEntry {
  return { id: uri.toString(), name, type: 'directory', uri: uri.toString() };
}

function getSystemRoot(uri = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file('/')): vscode.Uri {
  const drive = uri.path.match(/^\/[a-zA-Z]:\//)?.[0];
  return uri.with({ path: drive ?? '/', query: '', fragment: '' });
}

export async function resolveExplorerAddress(
  address: string,
  location: string | null,
): Promise<{ directory: string; fileUri?: string }> {
  const current = location === null ? getSystemRoot() : vscode.Uri.parse(location);
  const path = address.trim().replace(/\\/g, '/');
  if (!path) return { directory: getSystemRoot(current).toString() };
  const absolutePath = /^[a-zA-Z]:\//.test(path) ? `/${path}` : path;
  if (!posix.isAbsolute(absolutePath)) throw new Error('Enter an absolute file or directory path.');
  const uri = current.with({ path: posix.normalize(absolutePath), query: '', fragment: '' });
  const stat = await vscode.workspace.fs.stat(uri);
  if (stat.type & vscode.FileType.Directory) return { directory: uri.toString() };
  return { directory: vscode.Uri.joinPath(uri, '..').toString(), fileUri: uri.toString() };
}
