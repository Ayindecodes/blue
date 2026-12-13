import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

export interface LockHandle {
  release(): Promise<void>;
}

/**
 * Short-lived shared state: distributed locks, TTL'd key/values (conversation state, menu
 * sessions, callback de-duplication) and fixed-window rate limits.
 */
export interface Coordination {
  tryLock(key: string, ttlMs: number): Promise<LockHandle | null>;
  setJson(key: string, value: unknown, ttlMs: number): Promise<void>;
  getJson<T>(key: string): Promise<T | null>;
  del(key: string): Promise<void>;
  /** Sets the key only if it does not exist. Returns true when it was set. */
  setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean>;
  /** Counts a hit; `allowed` is false once `limit` hits happened in the current window. */
  hit(key: string, limit: number, windowMs: number): Promise<{ allowed: boolean; retryAfterMs: number }>;
  close(): Promise<void>;
}

export class LockTimeoutError extends Error {
  constructor(key: string) {
    super(`Timed out waiting for lock ${key}`);
    this.name = 'LockTimeoutError';
  }
}

/** Waits for a lock (polling), runs `fn`, and keeps the lock alive while `fn` runs. */
export async function withLock<T>(
  coord: Coordination,
  key: string,
  opts: { ttlMs: number; waitMs: number },
  fn: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + opts.waitMs;
  let handle: LockHandle | null = null;
  while (!(handle = await coord.tryLock(key, opts.ttlMs))) {
    if (Date.now() >= deadline) throw new LockTimeoutError(key);
    await new Promise((r) => setTimeout(r, 150));
  }
  try {
    return await fn();
  } finally {
    await handle.release();
  }
}

// ─── Redis ──────────────────────────────────────────────────────────────────

const RELEASE_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const EXTEND_LUA = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;

export class RedisCoordination implements Coordination {
  constructor(
    private readonly redis: Redis,
    private readonly prefix = 'tnbot:',
  ) {}

  private k(key: string) {
    return this.prefix + key;
  }

  async tryLock(key: string, ttlMs: number): Promise<LockHandle | null> {
    const token = randomUUID();
    const k = this.k(`lock:${key}`);
    const ok = await this.redis.set(k, token, 'PX', ttlMs, 'NX');
    if (ok !== 'OK') return null;
    // Keep the lock alive while the holder works (allocations can take several panel round-trips).
    const timer = setInterval(() => {
      this.redis.eval(EXTEND_LUA, 1, k, token, String(ttlMs)).catch(() => undefined);
    }, Math.max(1000, Math.floor(ttlMs / 3)));
    timer.unref();
    return {
      release: async () => {
        clearInterval(timer);
        await this.redis.eval(RELEASE_LUA, 1, k, token);
      },
    };
  }

  async setJson(key: string, value: unknown, ttlMs: number): Promise<void> {
    await this.redis.set(this.k(key), JSON.stringify(value), 'PX', ttlMs);
  }

  async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.redis.get(this.k(key));
    return raw ? (JSON.parse(raw) as T) : null;
  }

  async del(key: string): Promise<void> {
    await this.redis.del(this.k(key));
  }

  async setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean> {
    return (await this.redis.set(this.k(key), value, 'PX', ttlMs, 'NX')) === 'OK';
  }

  async hit(key: string, limit: number, windowMs: number): Promise<{ allowed: boolean; retryAfterMs: number }> {
    const k = this.k(`rl:${key}`);
    const results = await this.redis.multi().incr(k).pexpire(k, windowMs, 'NX').pttl(k).exec();
    const count = Number(results?.[0]?.[1] ?? 0);
    const ttl = Number(results?.[2]?.[1] ?? windowMs);
    return { allowed: count <= limit, retryAfterMs: count <= limit ? 0 : Math.max(ttl, 0) };
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

// ─── In-memory (tests / single process) ─────────────────────────────────────

export class MemoryCoordination implements Coordination {
  private readonly data = new Map<string, { value: string; expires: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  private live(key: string) {
    const e = this.data.get(key);
    if (!e) return null;
    if (e.expires <= this.now()) {
      this.data.delete(key);
      return null;
    }
    return e;
  }

  async tryLock(key: string, ttlMs: number): Promise<LockHandle | null> {
    const k = `lock:${key}`;
    if (this.live(k)) return null;
    const token = randomUUID();
    this.data.set(k, { value: token, expires: this.now() + ttlMs });
    return {
      release: async () => {
        if (this.data.get(k)?.value === token) this.data.delete(k);
      },
    };
  }

  async setJson(key: string, value: unknown, ttlMs: number): Promise<void> {
    this.data.set(key, { value: JSON.stringify(value), expires: this.now() + ttlMs });
  }

  async getJson<T>(key: string): Promise<T | null> {
    const e = this.live(key);
    return e ? (JSON.parse(e.value) as T) : null;
  }

  async del(key: string): Promise<void> {
    this.data.delete(key);
  }

  async setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean> {
    if (this.live(key)) return false;
    this.data.set(key, { value, expires: this.now() + ttlMs });
    return true;
  }

  async hit(key: string, limit: number, windowMs: number): Promise<{ allowed: boolean; retryAfterMs: number }> {
    const k = `rl:${key}`;
    const e = this.live(k);
    if (!e) {
      this.data.set(k, { value: '1', expires: this.now() + windowMs });
      return { allowed: limit >= 1, retryAfterMs: 0 };
    }
    const count = Number(e.value) + 1;
    e.value = String(count);
    return { allowed: count <= limit, retryAfterMs: count <= limit ? 0 : e.expires - this.now() };
  }

  async close(): Promise<void> {
    this.data.clear();
  }
}
