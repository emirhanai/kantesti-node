import { KantestiError } from './errors.js';

export type FileContent =
  | Blob
  | ArrayBuffer
  | ArrayBufferView
  | Response
  | AsyncIterable<Uint8Array>;

export interface NamedFile {
  name: string;
  content: FileContent;
}

/**
 * A `File` or `Blob`, the bytes, an `fs.ReadStream` or other async iterable of bytes,
 * a `fetch` response, or `{ name, content }`.
 */
export type FileInput = FileContent | NamedFile;

/** One file, or several pages of one report. */
export type FileInputs = FileInput | readonly FileInput[];

const TYPES: Record<string, string> = {
  bmp: 'image/bmp',
  csv: 'text/csv',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  json: 'application/json',
  pdf: 'application/pdf',
  png: 'image/png',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  txt: 'text/plain',
  webp: 'image/webp',
  zip: 'application/zip',
};

const basename = (path: string): string => path.split(/[\\/]/).pop() ?? '';

const isResponse = (value: any): value is Response =>
  typeof value?.blob === 'function' && typeof value.ok === 'boolean';

const isBlob = (value: any): value is Blob =>
  typeof value?.arrayBuffer === 'function' && typeof value.size === 'number';

/** Read a file from disk. Never pass a path that came from a user. */
export async function fileFromPath(path: string | URL): Promise<NamedFile> {
  const { readFile } = await import('node:fs/promises');
  const content = await readFile(path);
  const name = basename(typeof path === 'string' ? path : decodeURIComponent(path.pathname));
  return { name, content };
}

async function read(content: FileContent): Promise<Blob> {
  if (isResponse(content)) {
    if (!content.ok) {
      throw new KantestiError(`The file could not be downloaded (HTTP ${content.status}).`);
    }
    return read(await content.blob());
  }
  if (content instanceof Blob) return content;
  if (isBlob(content)) {
    const { type } = content;
    return new Blob([await content.arrayBuffer()], { type });
  }
  if (content instanceof ArrayBuffer || ArrayBuffer.isView(content)) {
    return new Blob([content as ArrayBuffer]);
  }
  if (typeof (content as any)?.[Symbol.asyncIterator] !== 'function') {
    throw new TypeError(
      'Not a file. Pass a File, Blob, Buffer, stream, Response or { name, content }; ' +
        'for a path on disk use await fileFromPath(path).',
    );
  }
  const chunks: ArrayBuffer[] = [];
  for await (const chunk of content) {
    if (!ArrayBuffer.isView(chunk)) {
      throw new KantestiError('The stream must yield bytes. Open it without an encoding.');
    }
    chunks.push(chunk as unknown as ArrayBuffer);
  }
  return new Blob(chunks);
}

function nameOf(file: any): string {
  if (isResponse(file)) return file.url ? basename(new URL(file.url).pathname) : '';
  const label = file?.name ?? file?.path;
  return typeof label === 'string' ? basename(label) : '';
}

/** A name from the content, because the API goes by the extension. */
async function guessName(blob: Blob): Promise<string> {
  const start = String.fromCharCode(...new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
  if (start.startsWith('%PDF')) return 'document.pdf';
  if (start.startsWith('\x89PNG')) return 'image.png';
  if (start.startsWith('\xff\xd8\xff')) return 'image.jpg';
  if (start.startsWith('RIFF') && start.endsWith('WEBP')) return 'image.webp';
  if (start.startsWith('PK\x03\x04')) return 'upload.zip';
  const type = blob.type.split(';')[0];
  return `upload.${Object.keys(TYPES).find((extension) => TYPES[extension] === type) ?? 'txt'}`;
}

async function toPart(file: FileInput): Promise<[Blob, string]> {
  const named = typeof file === 'object' && file !== null && 'content' in file;
  const blob = await read(named ? file.content : file);
  const given = nameOf(file);
  if (!blob.size) throw new KantestiError(`The file '${given || 'upload'}' is empty.`);
  const name = /\.[^.\s]+$/.test(given) ? given : await guessName(blob);
  const extension = name.split('.').pop()?.toLowerCase() ?? '';
  const type = TYPES[extension] ?? 'application/octet-stream';
  return [new Blob([blob], { type }), name];
}

/** The multipart form of an upload. */
export async function toForm(
  files: FileInputs,
  fields: Record<string, string>,
): Promise<FormData> {
  const list = (Array.isArray(files) ? files : [files]) as FileInput[];
  if (!list.length) throw new KantestiError('At least one file is required.');
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  // All at once, so that every stream has a listener when it fails.
  for (const part of await Promise.all(list.map(toPart))) form.append('file', ...part);
  return form;
}
