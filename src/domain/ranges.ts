import { DomainError, PanelError } from '../lib/errors.js';
import type { RangeInfo, RangeStock, TempNumbersGateway } from '../panel/types.js';
import type { PayoutRule, Store } from '../store/types.js';
import type { Actor } from './actor.js';
import type { AuditService } from './audit.js';
import type { AuthService } from './auth.js';
import { PAYOUT_MAX } from './validation.js';

export interface RangeView {
  id: number;
  name: string;
  available: number;
  agentPayout: number | null;
  /** Client payout configured for this range, or null when it follows the default. */
  customPayout: number | null;
  effectivePayout: number;
  /** Where effectivePayout comes from: this range's own payout, a payout rule, or the default. */
  payoutSource: 'custom' | 'rule' | 'default';
  enabled: boolean;
}

/** Payouts are compared at the panel's precision (4 decimals). */
const round4 = (v: number) => Math.round(v * 10_000) / 10_000;

/** The rule for a range the agent is paid `agentPayout` for, if any. */
export const ruleFor = (rules: PayoutRule[], agentPayout: number | null): PayoutRule | null =>
  agentPayout === null ? null : (rules.find((r) => round4(r.agentPayout) === round4(agentPayout)) ?? null);

/** Range-name key: ignores case, surrounding spaces and a stray leading "- " (older saved names). */
const nameKey = (name: string) => name.trim().replace(/^-\s+/, '').toLowerCase();

const wrap = async <T>(p: Promise<T>): Promise<T> => {
  try {
    return await p;
  } catch (err) {
    throw err instanceof PanelError ? err.toDomain() : err;
  }
};

export class RangeService {
  constructor(
    private readonly store: Store,
    private readonly gateway: TempNumbersGateway,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  /** Agent ranges merged with live stock and bot-side configuration. Panel data is always live (short cache). */
  private async views(): Promise<RangeView[]> {
    const [ranges, stock, configs, settings] = await Promise.all([
      wrap(this.gateway.listAgentRanges()),
      wrap(this.gateway.listStock()),
      this.store.ranges.list(),
      this.store.settings.get(),
    ]);
    // Names are matched loosely: the panel's range list and its API do not always format them identically.
    const key = nameKey;
    const stockByName = new Map<string, RangeStock>(stock.map((s) => [key(s.rangeName), s]));
    const configByName = new Map(configs.map((c) => [key(c.rangeName), c]));
    return ranges.map((r: RangeInfo) => {
      const st = stockByName.get(key(r.name));
      const cfg = configByName.get(key(r.name));
      const agentPayout = st?.agentPayout ?? null;
      // Order: this range's own payout → payout rule (by the agent's payout) → default payout.
      const rule = ruleFor(settings.payoutRules, agentPayout);
      const customPayout = cfg?.payout ?? null;
      return {
        id: r.id,
        name: r.name,
        available: st?.available ?? 0,
        agentPayout,
        customPayout,
        effectivePayout: customPayout ?? rule?.clientPayout ?? settings.defaultPayout,
        payoutSource: customPayout !== null ? 'custom' : rule ? 'rule' : 'default',
        enabled: cfg?.enabled ?? true,
      };
    });
  }

  /** Ranges a user can pick from: enabled and with free numbers, sorted like the panel (by name). */
  async listForUsers(): Promise<RangeView[]> {
    return (await this.views()).filter((r) => r.enabled && r.available > 0).sort((a, b) => a.name.localeCompare(b.name));
  }

  async getForUser(rangeId: number): Promise<RangeView> {
    const range = (await this.views()).find((r) => r.id === rangeId);
    if (!range || !range.enabled) throw new DomainError('RANGE_UNAVAILABLE');
    return range;
  }

  /** Admin "Refresh": reload ranges and stock from the panel now instead of from the short cache. */
  async refreshFromPanel(actor: Actor): Promise<RangeView[]> {
    await this.auth.requireAdmin(actor);
    this.gateway.refresh();
    return this.listForAdmin(actor);
  }

  async listForAdmin(actor: Actor): Promise<RangeView[]> {
    await this.auth.requireAdmin(actor);
    return (await this.views()).sort((a, b) => a.name.localeCompare(b.name));
  }

  async getForAdmin(actor: Actor, rangeId: number): Promise<RangeView> {
    await this.auth.requireAdmin(actor);
    const range = (await this.views()).find((r) => r.id === rangeId);
    if (!range) throw new DomainError('NOT_FOUND', 'Range not found on the panel');
    return range;
  }

  /** Sets (or with null, resets to default) the client payout of a range. */
  async setPayout(actor: Actor, rangeId: number, payout: number | null): Promise<RangeView> {
    const range = await this.getForAdmin(actor, rangeId);
    if (payout !== null) {
      if (!(payout > 0) || payout > PAYOUT_MAX) throw new DomainError('INVALID_PAYOUT', 'Invalid payout');
      if (range.agentPayout !== null && payout > range.agentPayout) {
        throw new DomainError('INVALID_PAYOUT', `Payout cannot exceed your own payout for this range (${range.agentPayout})`);
      }
    }
    await this.store.ranges.upsert(range.name, { payout });
    await this.audit.record(actor, 'range.payout', range.name, range.customPayout ?? `default(${range.effectivePayout})`, payout ?? 'default');
    return this.getForAdmin(actor, rangeId);
  }

  /**
   * "Set payout for all": one amount for every uploaded range. Updates the default payout and clears
   * per-range custom payouts so no range keeps an old amount. Refused when it would exceed the
   * agent's own payout on any range (allocations there would be refused).
   */
  async setPayoutForAll(actor: Actor, payout: number): Promise<{ payout: number; clearedRanges: string[] }> {
    await this.auth.requireAdmin(actor);
    if (!(payout > 0) || payout > PAYOUT_MAX) throw new DomainError('INVALID_PAYOUT', 'Invalid payout');
    const views = await this.views();
    const { payoutRules } = await this.store.settings.get();
    // Ranges covered by a payout rule keep their rule, so only the others must allow this amount.
    const tooHigh = views.filter((r) => r.agentPayout !== null && !ruleFor(payoutRules, r.agentPayout) && payout > r.agentPayout);
    if (tooHigh.length > 0) {
      const list = tooHigh
        .slice(0, 3)
        .map((r) => `${r.name} (${r.agentPayout})`)
        .join(', ');
      throw new DomainError(
        'INVALID_PAYOUT',
        `Payout cannot exceed your own payout. Too high for: ${list}${tooHigh.length > 3 ? ` and ${tooHigh.length - 3} more` : ''}`,
      );
    }
    const settings = await this.store.settings.get();
    const custom = (await this.store.ranges.list()).filter((c) => c.payout !== null);
    await this.store.settings.update({ defaultPayout: payout });
    for (const c of custom) await this.store.ranges.upsert(c.rangeName, { payout: null });
    await this.audit.record(
      actor,
      'payout.all',
      null,
      { defaultPayout: settings.defaultPayout, custom: Object.fromEntries(custom.map((c) => [c.rangeName, c.payout])) },
      { defaultPayout: payout },
    );
    return { payout, clearedRanges: custom.map((c) => c.rangeName) };
  }

  async listPayoutRules(actor: Actor): Promise<PayoutRule[]> {
    await this.auth.requireAdmin(actor);
    return [...(await this.store.settings.get()).payoutRules].sort((a, b) => a.agentPayout - b.agentPayout);
  }

  /**
   * Adds (or replaces) the rule "ranges that pay me `agentPayout` pay clients `clientPayout`".
   * The client payout can never be above the agent payout.
   */
  async setPayoutRule(actor: Actor, agentPayout: number, clientPayout: number): Promise<PayoutRule[]> {
    await this.auth.requireAdmin(actor);
    for (const v of [agentPayout, clientPayout]) {
      if (!(v > 0) || v > PAYOUT_MAX) throw new DomainError('INVALID_PAYOUT', 'Invalid payout');
    }
    if (round4(clientPayout) > round4(agentPayout)) {
      throw new DomainError('INVALID_PAYOUT', `The client payout (${clientPayout}) cannot be higher than your payout (${agentPayout})`);
    }
    const { payoutRules } = await this.store.settings.get();
    const before = ruleFor(payoutRules, agentPayout);
    const next = [...payoutRules.filter((r) => r !== before), { agentPayout: round4(agentPayout), clientPayout: round4(clientPayout) }];
    await this.store.settings.update({ payoutRules: next });
    await this.audit.record(actor, 'payout.rule', `your payout ${round4(agentPayout)}`, before?.clientPayout ?? null, round4(clientPayout));
    return this.listPayoutRules(actor);
  }

  async removePayoutRule(actor: Actor, agentPayout: number): Promise<PayoutRule[]> {
    await this.auth.requireAdmin(actor);
    const { payoutRules } = await this.store.settings.get();
    const rule = ruleFor(payoutRules, agentPayout);
    if (!rule) throw new DomainError('NOT_FOUND', 'No rule for that payout');
    await this.store.settings.update({ payoutRules: payoutRules.filter((r) => r !== rule) });
    await this.audit.record(actor, 'payout.rule', `your payout ${rule.agentPayout}`, rule.clientPayout, null);
    return this.listPayoutRules(actor);
  }

  /** Shows or hides every range for clients at once. Returns how many ranges changed. */
  async setEnabledForAll(actor: Actor, enabled: boolean): Promise<number> {
    const all = await this.listForAdmin(actor);
    const changed = all.filter((r) => r.enabled !== enabled);
    for (const r of changed) await this.store.ranges.upsert(r.name, { enabled });
    await this.audit.record(actor, 'range.enabled', 'all ranges', null, { enabled, changed: changed.length });
    return changed.length;
  }

  async setEnabled(actor: Actor, rangeId: number, enabled: boolean): Promise<RangeView> {
    const range = await this.getForAdmin(actor, rangeId);
    await this.store.ranges.upsert(range.name, { enabled });
    await this.audit.record(actor, 'range.enabled', range.name, range.enabled, enabled);
    return this.getForAdmin(actor, rangeId);
  }
}
