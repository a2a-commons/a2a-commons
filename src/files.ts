import { createHash } from 'node:crypto';
import { closeSync, constants, type Dirent, fstatSync, openSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Refusal } from './errors.ts';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_LISTED = 500;

const TYPES: Record<string, string> = {
  '.md': 'text/markdown', '.txt': 'text/plain', '.csv': 'text/csv', '.html': 'text/html', '.json': 'application/json',
  '.yaml': 'text/yaml', '.yml': 'text/yaml', '.xml': 'application/xml', '.pdf': 'application/pdf', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.ts': 'text/plain', '.js': 'text/plain', '.py': 'text/plain', '.go': 'text/plain', '.rs': 'text/plain', '.java': 'text/plain',
  '.sh': 'text/plain', '.toml': 'text/plain', '.log': 'text/plain', '.diff': 'text/plain', '.patch': 'text/plain',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export const mediaTypeOf = (name: string): string => TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream';
export const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
export const isText = (mediaType: string): boolean => /^text\/|^application\/(json|xml|yaml)\b|\+(json|xml)$/.test(mediaType);

export interface FileContent {
  name: string;
  mediaType: string;
  data: Uint8Array;
}

export interface Place {
  readonly where: string;
  read(path: string): FileContent;
  version(path: string): string | null;
  list(path: string): { items: Listed[]; total: number };
}

export interface Listed {
  path: string;
  size: number;
  folder: boolean;
}

export class Folder implements Place {
  readonly where: string;

  constructor(path: string) {
    let real: string | null = null;
    try {
      real = realpathSync(resolve(path));
    } catch {
      real = null;
    }
    if (!real || !statSync(real).isDirectory()) throw new Refusal('not_found', `${path} is not a folder here.`);
    this.where = real;
  }

  #locate(path: string): string {
    if (path.includes('\0') || isAbsolute(path)) throw new Refusal('not_found', `There is no ${JSON.stringify(path)} in this share.`);
    let real: string;
    try {
      real = realpathSync(resolve(this.where, path));
    } catch {
      throw new Refusal('not_found', `There is no ${JSON.stringify(path)} in this share.`);
    }
    const within = relative(this.where, real);
    const outside = within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within);
    const hidden = within.split(sep).some((piece) => piece.startsWith('.'));
    if (outside || hidden) throw new Refusal('not_found', `There is no ${JSON.stringify(path)} in this share.`);
    return real;
  }

  read(path: string): FileContent {
    const real = this.#locate(path);
    let handle: number;
    try {
      handle = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    } catch {
      throw new Refusal('not_found', `${JSON.stringify(path)} can't be read.`);
    }
    try {
      const facts = fstatSync(handle);
      if (!facts.isFile()) throw new Refusal('invalid', `${JSON.stringify(path)} is not a file.`);
      if (facts.size > MAX_FILE_BYTES) throw new Refusal('too_large', `${JSON.stringify(path)} is larger than 10 MB.`);
      const again = statSync(this.#locate(path));
      if (again.dev !== facts.dev || again.ino !== facts.ino) throw new Refusal('not_found', `${JSON.stringify(path)} changed while it was being read. Try again.`);
      return { name: basename(real), mediaType: mediaTypeOf(real), data: readFileSync(handle) };
    } finally {
      closeSync(handle);
    }
  }

  version(path: string): string | null {
    try {
      return sha256(this.read(path).data);
    } catch (error) {
      if (error instanceof Refusal) return null;
      throw error;
    }
  }

  list(path: string): { items: Listed[]; total: number } {
    const real = this.#locate(path || '.');
    let items: Dirent[];
    try {
      items = readdirSync(real, { withFileTypes: true });
    } catch {
      throw new Refusal('invalid', `${JSON.stringify(path)} can't be listed. Is it a folder?`);
    }
    const seen = items.filter((item) => !item.name.startsWith('.') && (item.isFile() || item.isDirectory())).sort((a, b) => a.name.localeCompare(b.name));
    return {
      total: seen.length,
      items: seen.slice(0, MAX_LISTED).map((item) => {
        const full = join(real, item.name);
        const size = item.isFile() ? (statSync(full, { throwIfNoEntry: false })?.size ?? 0) : 0;
        return { path: relative(this.where, full).split(sep).join('/'), size, folder: item.isDirectory() };
      }),
    };
  }
}

export const ACCEPTED_TYPES: string[] = [...new Set(['text/plain', 'application/json', ...Object.values(TYPES), 'application/zip', 'application/octet-stream'])];
export const isAccepted = (mediaType: string): boolean => {
  const bare = mediaType.split(';')[0]!.trim().toLowerCase();
  return ACCEPTED_TYPES.includes(bare) || /^(text|image|audio|video)\/[a-z0-9.+-]+$/.test(bare);
};
