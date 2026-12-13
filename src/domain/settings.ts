import { DomainError } from '../lib/errors.js';
import type { Settings, Store } from '../store/types.js';
import type { Actor } from './actor.js';
import type { AuditService } from './audit.js';
import type { AuthService } from './auth.js';
import { NUMBER_LIMIT_MAX, OTP_GATE_MAX, PAYOUT_MAX } from './validation.js';

export class SettingsService {
  constructor(
    private readonly store: Store,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  get(): Promise<Settings> {
    return this.store.settings.get();
  }

  async setBotEnabled(actor: Actor, enabled: boolean): Promise<Settings> {
    await this.auth.requireAdmin(actor);
    const before = await this.get();
    const after = await this.store.settings.update({ botEnabled: enabled });
    await this.audit.record(actor, 'settings.bot_enabled', null, before.botEnabled, enabled);
    return after;
  }

  async setNumbersPerAdd(actor: Actor, value: number): Promise<Settings> {
    await this.auth.requireAdmin(actor);
    if (!Number.isInteger(value) || value < 1 || value > NUMBER_LIMIT_MAX) {
      throw new DomainError('INVALID_NUMBER_LIMIT', `Number limit must be between 1 and ${NUMBER_LIMIT_MAX}`);
    }
    const before = await this.get();
    const after = await this.store.settings.update({ numbersPerAdd: value });
    await this.audit.record(actor, 'settings.numbers_per_add', null, before.numbersPerAdd, value);
    return after;
  }

  async setOtpGate(actor: Actor, value: number): Promise<Settings> {
    await this.auth.requireAdmin(actor);
    if (!Number.isInteger(value) || value < 1 || value > OTP_GATE_MAX) {
      throw new DomainError('INVALID_INPUT', `OTP limit must be a whole number between 1 and ${OTP_GATE_MAX}`);
    }
    const before = await this.get();
    const after = await this.store.settings.update({ otpGate: value });
    await this.audit.record(actor, 'settings.otp_gate', null, before.otpGate, value);
    return after;
  }

  /**
   * "Remove OTP Limit for all": every client may take their next batch without the OTP gate.
   * Stored as a moment in time, so each client gets exactly one unlocked batch and the normal gate
   * applies again afterwards. The global OTP limit itself is unchanged.
   */
  async removeOtpLimitForAll(actor: Actor): Promise<Settings> {
    await this.auth.requireAdmin(actor);
    const before = await this.get();
    const at = new Date().toISOString();
    const after = await this.store.settings.update({ otpUnlockAllAt: at });
    await this.audit.record(actor, 'otp.unlock_all', null, before.otpUnlockAllAt, at);
    return after;
  }

  async setDefaultPayout(actor: Actor, value: number): Promise<Settings> {
    await this.auth.requireAdmin(actor);
    if (!(value > 0) || value > PAYOUT_MAX) throw new DomainError('INVALID_PAYOUT', 'Invalid payout');
    const before = await this.get();
    const after = await this.store.settings.update({ defaultPayout: value });
    await this.audit.record(actor, 'settings.default_payout', null, before.defaultPayout, value);
    return after;
  }
}
