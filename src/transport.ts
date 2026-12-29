import { VERSION } from './version.js';

const CONNECT_TIMEOUT = 10_000;
const TCP_KEEP_ALIVE = 30_000;

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** The part of a `Response` this library reads. */
export type Answer = Pick<Response, 'ok' | 'status' | 'statusText' | 'text'> & {
  headers: Pick<Headers, 'get'>;
};

export interface TransportInit {
  method: string;
  headers: Record<string, string>;
  body: Uint8Array | undefined;
  redirect: 'manual';
  signal: AbortSignal;
}

export type Transport = (url: string, init: TransportInit) => Promise<Answer>;

export const isBrowser = (): boolean => {
  const { window, navigator } = globalThis as any;
  return window?.document !== undefined && navigator !== undefined;
};

function runtime(): [name: string, version?: string] {
  const { Deno, Bun, navigator, process } = globalThis as any;
  if (Deno) return ['deno', Deno.version?.deno];
  if (Bun) return ['bun', Bun.version];
  if (navigator?.userAgent === 'Cloudflare-Workers') return ['workers'];
  const version = process?.versions?.node;
  return version && !isBrowser() ? ['node', version] : ['other'];
}

export const userAgent = (): string => `kantesti-node/${VERSION} (${runtime().join(' ')})`;

/**
 * `fetch` over `node:https`. The `fetch` of Node.js gives up when an answer takes longer than
 * 5 minutes to begin, and a long analysis can take more.
 */
const nodeFetch: Transport = async (url, { method, headers, body, signal }) => {
  const { request } = await (url.startsWith('https:') ? import('node:https') : import('node:http'));
  return new Promise((resolve, reject) => {
    const fail = (cause: Error) => reject(new TypeError('fetch failed', { cause }));
    let answered = false;
    const outgoing = request(url, { method, headers, signal }, (incoming) => {
      answered = true;
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
      incoming.on('error', fail);
      incoming.on('end', () => {
        const status = incoming.statusCode ?? 0;
        resolve({
          status,
          ok: status >= 200 && status < 300,
          statusText: incoming.statusMessage ?? '',
          headers: {
            get: (name) => incoming.headers[name.toLowerCase()]?.toString() ?? null,
          },
          text: async () => Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    outgoing.on('error', fail);
    outgoing.on('close', () => {
      if (!answered) fail(new Error('The connection was closed without an answer'));
    });
    outgoing.on('socket', (socket) => {
      socket.setKeepAlive(true, TCP_KEEP_ALIVE);
      if (!socket.connecting) return;
      const timer = setTimeout(() => {
        const error = new Error('Connect timeout');
        socket.destroy(Object.assign(error, { code: 'UND_ERR_CONNECT_TIMEOUT' }));
      }, CONNECT_TIMEOUT);
      const clear = () => clearTimeout(timer);
      const ready = url.startsWith('https:') ? 'secureConnect' : 'connect';
      socket.once(ready, clear).once('close', clear);
    });
    outgoing.end(body);
  });
};

export function defaultFetch(): Transport {
  const [name] = runtime();
  if (name === 'node') return nodeFetch;
  // Bun ends a request after 5 minutes unless told otherwise.
  const extra = name === 'bun' ? { timeout: false } : {};
  return (url, init) => globalThis.fetch(url, { ...init, ...extra } as RequestInit);
}
