import { PanelError } from '../lib/errors.js';

export interface PanelFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  json?: unknown;
  /** Abort after this many ms (default 30s). */
  timeoutMs?: number;
  /** When true, do not throw on non-2xx; caller inspects the Response. */
  raw?: boolean;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Shared fetch wrapper for Blue SMS web API and Agent API.
 * Maps timeouts, transport failures, and HTTP 429 into PanelError kinds.
 */
export async function panelRequest(url: string, opts: PanelFetchOptions = {}): Promise<Response> {
  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = { Accept: 'application/json', ...(opts.headers ?? {}) };
    let body: string | undefined;
    if (opts.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.json);
    }
    const res = await fetch(url, {
      method: opts.method ?? (opts.json !== undefined ? 'POST' : 'GET'),
      headers,
      body,
      signal: controller.signal,
    });
    if (opts.raw) return res;
    if (res.status === 429) {
      const text = await res.text().catch(() => '');
      throw new PanelError(parseBusyMessage(text) || `Panel rate-limited (HTTP 429) for ${safePath(url)}`, 'busy', 429);
    }
    if (res.status >= 500) {
      throw new PanelError(`Panel returned HTTP ${res.status} for ${safePath(url)}`, 'unavailable', res.status);
    }
    return res;
  } catch (err) {
    if (err instanceof PanelError) throw err;
    if ((err as Error).name === 'AbortError') {
      throw new PanelError(`Panel request timed out: ${safePath(url)}`, 'timeout');
    }
    throw new PanelError(`Panel unreachable: ${(err as Error).message}`, 'unavailable');
  } finally {
    clearTimeout(timer);
  }
}

function safePath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function parseBusyMessage(text: string): string | null {
  try {
    const body = JSON.parse(text) as { error?: { code?: string; message?: string }; message?: string };
    const code = body.error?.code ?? '';
    const msg = body.error?.message ?? body.message ?? '';
    if (code === 'CDR_BUSY' || /busy/i.test(msg) || /busy/i.test(code)) {
      return msg || 'Panel is busy; retry shortly.';
    }
    if (msg) return msg;
  } catch {
    /* ignore */
  }
  return null;
}

/** Read JSON from a Response; throw PanelError on non-JSON. */
export async function readJson<T>(res: Response, pathHint: string): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new PanelError(`Panel API returned non-JSON for ${pathHint} (HTTP ${res.status})`, 'protocol', res.status);
  }
}
