import type { Logger } from '../lib/logger.js';
import { PanelError } from '../lib/errors.js';
import { panelRequest, readJson } from './http.js';
import type { CredentialCheck } from './types.js';

interface ApiEnvelope<T> {
  success?: boolean;
  message?: string;
  data?: T;
  error?: { code?: string; message?: string };
}

interface AuthUser {
  id: number;
  username: string;
  role: string;
  status?: string;
}

interface LoginData {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  user: AuthUser;
}

export interface WebAuthOptions {
  /** https://api.blue-sms.net (no trailing slash) */
  apiBaseUrl: string;
  /** Origin for browser-like headers (https://blue-sms.net) */
  siteOrigin: string;
  logger: Logger;
  /** How long to wait for /auth/me to settle on role=client after login (captcha race). */
  meWaitMs?: number;
  mePollMs?: number;
}

const UA =
  'Mozilla/5.0 (compatible; BlueSmsBot/1.0; +https://blue-sms.net) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';

/**
 * Cookie/JWT session helpers against the Blue SMS web API (`/api/v1/auth/*`).
 * Used for agent heartbeat and client credential verification (link account).
 */
export class BlueSmsWebAuth {
  constructor(private readonly opts: WebAuthOptions) {}

  private url(path: string): string {
    const base = this.opts.apiBaseUrl.replace(/\/$/, '');
    const p = path.startsWith('/') ? path : `/${path}`;
    return `${base}${p.startsWith('/api/') ? p : `/api/v1${p}`}`;
  }

  private headers(token?: string): Record<string, string> {
    const h: Record<string, string> = {
      'User-Agent': UA,
      Origin: this.opts.siteOrigin,
      Referer: `${this.opts.siteOrigin.replace(/\/$/, '')}/login`,
    };
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  }

  /** Agent (or any role) login — returns access token + user. */
  async login(identifier: string, password: string): Promise<{ token: string; user: AuthUser }> {
    const res = await panelRequest(this.url('/auth/login'), {
      json: { identifier, password, remember_me: false },
      headers: this.headers(),
      raw: true,
    });
    const body = await readJson<ApiEnvelope<LoginData>>(res, '/auth/login');
    if (res.status === 429) {
      throw new PanelError(body.error?.message ?? body.message ?? 'Login rate-limited', 'busy', 429);
    }
    if (res.status === 401 || res.status === 403) {
      const code = body.error?.code ?? '';
      if (/throttl|rate|limit|cooldown/i.test(code + (body.message ?? ''))) {
        throw new PanelError(body.message ?? 'Login throttled', 'throttled', res.status);
      }
      throw new PanelError(body.message ?? 'Invalid credentials', 'auth', res.status);
    }
    if (!res.ok || !body.data?.access_token || !body.data.user) {
      throw new PanelError(body.message ?? `Login failed (HTTP ${res.status})`, 'auth', res.status);
    }
    return { token: body.data.access_token, user: body.data.user };
  }

  async me(token: string): Promise<AuthUser> {
    const res = await panelRequest(this.url('/auth/me'), {
      headers: this.headers(token),
      raw: true,
    });
    if (res.status === 429) throw new PanelError('Panel busy on /auth/me', 'busy', 429);
    if (res.status === 401) throw new PanelError('Session unauthorized', 'auth', 401);
    const body = await readJson<ApiEnvelope<AuthUser>>(res, '/auth/me');
    if (!res.ok || !body.data?.role) {
      throw new PanelError(body.message ?? `auth/me failed (HTTP ${res.status})`, 'protocol', res.status);
    }
    return body.data;
  }

  /**
   * After login, poll `/auth/me` until a real role is visible.
   * Avoids treating a post-captcha race as a successful client link.
   */
  async waitForRole(token: string, expectedRole: string): Promise<AuthUser> {
    const deadline = Date.now() + (this.opts.meWaitMs ?? 8_000);
    const interval = this.opts.mePollMs ?? 250;
    let last: AuthUser | null = null;
    while (Date.now() < deadline) {
      last = await this.me(token);
      if (last.role?.toLowerCase() === expectedRole.toLowerCase()) return last;
      await new Promise((r) => setTimeout(r, interval));
    }
    if (last && last.role?.toLowerCase() === expectedRole.toLowerCase()) return last;
    throw new PanelError(
      `Timed out waiting for /auth/me role=${expectedRole} (got ${last?.role ?? 'none'})`,
      'protocol',
    );
  }

  /** Verifies client username/password; never stores the password. */
  async verifyClientCredentials(username: string, password: string): Promise<CredentialCheck> {
    try {
      const { token, user } = await this.login(username, password);
      // Wait for a settled /auth/me client role (captcha / session race).
      let me: AuthUser;
      try {
        me = await this.waitForRole(token, 'client');
      } catch (err) {
        if (err instanceof PanelError && err.kind === 'protocol') {
          // Login succeeded but role is not client (e.g. agent/admin credentials).
          const fallback = await this.me(token).catch(() => user);
          if (fallback.role?.toLowerCase() !== 'client') {
            return { ok: false, reason: 'not_client' };
          }
          me = fallback;
        } else {
          throw err;
        }
      }
      // Best-effort logout so we do not leave sessions lying around.
      await panelRequest(this.url('/auth/logout'), {
        method: 'POST',
        json: {},
        headers: this.headers(token),
        raw: true,
      }).catch(() => undefined);
      if (me.status && me.status !== 'active') return { ok: false, reason: 'invalid' };
      return { ok: true, portal: 'client', userId: me.id };
    } catch (err) {
      if (err instanceof PanelError) {
        if (err.kind === 'throttled') return { ok: false, reason: 'throttled' };
        if (err.kind === 'busy') return { ok: false, reason: 'busy' };
        if (err.kind === 'auth') return { ok: false, reason: 'invalid' };
      }
      throw err;
    }
  }

  /** Agent login check for panel monitor. */
  async pingAgent(username: string, password: string): Promise<void> {
    const { token, user } = await this.login(username, password);
    if (user.role?.toLowerCase() !== 'agent') {
      throw new PanelError(`Configured account role is ${user.role}, expected agent`, 'auth');
    }
    await this.me(token);
  }
}
