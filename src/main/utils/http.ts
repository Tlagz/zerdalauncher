import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import fetch, { type RequestInit, type Response } from 'node-fetch';
import { pipeline } from 'stream/promises';
import { replaceFile } from './store';

/** Abort API calls that get no answer for this long. */
const REQUEST_TIMEOUT = 25_000;
/** Abort a download when no data arrives for this long. */
const STALL_TIMEOUT = 30_000;
const DOWNLOAD_ATTEMPTS = 3;

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Worth trying again: dropped connections, timeouts and server-side trouble, but not "404". */
function isTransient(err: unknown): boolean {
  if (err instanceof HttpError) return err.status === 429 || err.status >= 500;
  return true;
}

async function get(url: string, init?: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { timeout: REQUEST_TIMEOUT, ...init });
      if (!res.ok) throw new HttpError(`GET ${url} -> ${res.status}`, res.status);
      return res;
    } catch (e) {
      if (attempt >= 2 || !isTransient(e)) throw e;
      await sleep(600);
    }
  }
}

export async function getJson<T>(url: string, headers?: Record<string, string>): Promise<T> {
  const res = await get(url, headers ? { headers } : undefined);
  return (await res.json()) as T;
}

export async function getText(url: string): Promise<string> {
  return (await get(url)).text();
}

export async function postJson<T>(
  url: string,
  body: unknown,
  headers?: Record<string, string>
): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    timeout: REQUEST_TIMEOUT,
    headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new HttpError(`POST ${url} -> ${res.status}`, res.status);
  return (await res.json()) as T;
}

/** Downloads in progress by destination, so the same file is never written twice at once. */
const inFlight = new Map<string, Promise<void>>();
let tmpCounter = 0;

/**
 * Download to `dest`, checked against `expectedSha1` when given (an existing
 * file with that hash is kept). Dropped or damaged downloads are retried, and
 * `dest` only ever appears complete.
 */
export function downloadFile(url: string, dest: string, expectedSha1?: string): Promise<void> {
  const key = path.resolve(dest).toLowerCase();
  const running = inFlight.get(key);
  // Whoever asks second re-checks afterwards: it may expect a different version of the file.
  if (running) return running.catch(() => undefined).then(() => downloadFile(url, dest, expectedSha1));
  const job = download(url, dest, expectedSha1?.toLowerCase()).finally(() => inFlight.delete(key));
  inFlight.set(key, job);
  return job;
}

async function download(url: string, dest: string, expectedSha1?: string): Promise<void> {
  if (expectedSha1 && fs.existsSync(dest) && (await sha1File(dest)) === expectedSha1) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  for (let attempt = 1; ; attempt++) {
    const tmp = `${dest}.${process.pid}-${++tmpCounter}.part`;
    try {
      await fetchToFile(url, tmp);
      if (expectedSha1 && (await sha1File(tmp)) !== expectedSha1) {
        throw new Error(`Pobrany plik jest uszkodzony: ${path.basename(dest)}`);
      }
      replaceFile(tmp, dest);
      return;
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      if (attempt >= DOWNLOAD_ATTEMPTS || !isTransient(e)) throw e;
      await sleep(attempt * 800);
    }
  }
}

async function fetchToFile(url: string, file: string): Promise<void> {
  const ctrl = new AbortController();
  let timer = setTimeout(() => ctrl.abort(), STALL_TIMEOUT);
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ctrl.abort(), STALL_TIMEOUT);
  };
  try {
    const res = await fetch(url, { signal: ctrl.signal as RequestInit['signal'] });
    if (!res.ok || !res.body) throw new HttpError(`GET ${url} -> ${res.status}`, res.status);
    res.body.on('data', alive);
    await pipeline(res.body, fs.createWriteStream(file));
  } catch (e) {
    if (ctrl.signal.aborted) throw new Error(`Serwer przestał odpowiadać: ${new URL(url).host}`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch a binary resource and return it as a data: URL (or null on failure). */
export async function fetchAsDataUrl(url: string, mime = 'image/png'): Promise<string | null> {
  try {
    const res = await fetch(url, { timeout: REQUEST_TIMEOUT });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

export function sha1File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha1');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** Run `fn` over all items, at most `limit` at a time. */
export async function mapLimit<T>(items: T[], limit: number, fn: (item: T, i: number) => Promise<void>): Promise<void> {
  let idx = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length && !failed) {
      const i = idx++;
      try {
        await fn(items[i], i);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  });
  // Wait for every worker, so nothing is still writing files after this returns or throws.
  const results = await Promise.allSettled(workers);
  const bad = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (bad) throw bad.reason;
}
