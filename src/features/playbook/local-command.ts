import { execFile, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { CommandOutput } from '@/host/utils/command-output';

const execFileAsync = promisify(execFile);
const terminationTimeout = 5000;

export class LocalCommandTerminationError extends Error {}

export async function runLocalCommand(
  command: string,
  cwd: string,
  signal: AbortSignal,
  environment: NodeJS.ProcessEnv,
  onOutput: (data: Buffer) => void,
): Promise<{ exitCode: number | null; output: string }> {
  signal.throwIfAborted();
  const useProcessGroup = process.platform !== 'win32';
  const child = spawn(command, { cwd, shell: true, windowsHide: true, detached: useProcessGroup, env: environment });
  const output = new CommandOutput();
  const append = (data: Buffer) => {
    output.append(data);
    onOutput(data);
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);

  let termination: Promise<void> | undefined;
  return new Promise((resolve, reject) => {
    const abort = () => {
      if (child.pid === undefined) return;
      const rootExited = child.exitCode !== null || child.signalCode !== null;
      termination = terminateProcessTree(child.pid, useProcessGroup, rootExited).finally(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      });
      void termination.catch(reject);
    };
    child.once('error', (error) => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
    child.once('close', (exitCode) => {
      signal.removeEventListener('abort', abort);
      const finish = () => resolve({ exitCode, output: output.toString().trim() });
      if (termination) void termination.then(finish, reject);
      else finish();
    });
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function terminateProcessTree(pid: number, useProcessGroup: boolean, rootExited: boolean): Promise<void> {
  try {
    if (!useProcessGroup) {
      if (rootExited) throw new Error('The command shell already exited; its descendants could not be identified.');
      await execFileAsync('taskkill.exe', ['/pid', String(pid), '/t', '/f'], {
        windowsHide: true,
        timeout: terminationTimeout,
      });
      return;
    }

    // The group remains addressable even if its shell has already exited.
    process.kill(-pid, 'SIGKILL');
    const deadline = performance.now() + terminationTimeout;
    while (performance.now() < deadline) {
      await delay(25);
      try {
        process.kill(-pid, 0);
      } catch (error) {
        // macOS can return EPERM while killed group members are being reaped.
        if (!(error instanceof Error && 'code' in error && error.code === 'EPERM')) throw error;
      }
    }
    throw new Error('The process group did not exit in time.');
  } catch (error) {
    if (useProcessGroup && error instanceof Error && 'code' in error && error.code === 'ESRCH') return;
    const message = error instanceof Error ? error.message : String(error);
    throw new LocalCommandTerminationError(`Could not terminate the local command process tree: ${message}`, {
      cause: error,
    });
  }
}
