import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import type { HttpRequestData } from './protocol';

export interface HttpBodyFileContext {
  directory?: string;
}

const fileReference = /^[\t ]*<[\t ]+([^\r\n]+)$/;

async function readBodyFile(path: string, context: HttpBodyFileContext) {
  const filename = path.trim();
  if (!filename) throw new Error('HTTP body file path is empty.');
  if (isAbsolute(filename)) return readFile(filename);
  if (!context.directory) {
    throw new Error('Use an absolute HTTP body file path or save the HTTP document locally to use a relative path.');
  }
  return readFile(resolve(context.directory, filename));
}

export async function resolveHttpRequestBody(
  request: HttpRequestData,
  context?: HttpBodyFileContext,
): Promise<string | Uint8Array<ArrayBuffer> | undefined> {
  const { body } = request;
  if (!context || body === undefined) return body;

  const contentType = Object.entries(request.headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
  if (contentType?.split(';', 1)[0].trim().toLowerCase() !== 'multipart/form-data') {
    const file = body.match(fileReference);
    return file ? readBodyFile(file[1], context) : body;
  }

  const chunks: Uint8Array[] = [];
  for (const line of body.split(/\r?\n/)) {
    const file = line.match(fileReference);
    if (file) chunks.push(await readBodyFile(file[1], context));
    else chunks.push(Buffer.from(line));
    chunks.push(Buffer.from('\r\n'));
  }
  return Buffer.concat(chunks);
}
