import type { Store } from '../store/types.js';
import type { Actor } from './actor.js';
import type { AuthService } from './auth.js';

export interface Dashboard {
  botEnabled: boolean;
  mode: 'live' | 'dry_run';
  ownerId: number | null;
  admins: number;
  groups: number;
  linkedUsers: number;
  numbersPerAdd: number;
  numberOverrides: number;
  otpOverrides: number;
  otpGate: number;
  defaultPayout: number;
}

export class DashboardService {
  constructor(
    private readonly store: Store,
    private readonly auth: AuthService,
    private readonly mode: 'live' | 'dry_run',
  ) {}

  async get(actor: Actor): Promise<Dashboard> {
    await this.auth.requireAdmin(actor);
    const [settings, admins, groups, linkedUsers, numberOverrides, otpOverrides] = await Promise.all([
      this.store.settings.get(),
      this.store.admins.list(),
      this.store.groups.list(),
      this.store.accounts.count('active'),
      this.store.overrides.countNumberLimitOverrides(),
      this.store.overrides.countOtpOverrides(),
    ]);
    return {
      botEnabled: settings.botEnabled,
      mode: this.mode,
      ownerId: this.auth.ownerTelegramId,
      admins: admins.length,
      groups: groups.filter((g) => g.enabled).length,
      linkedUsers,
      numbersPerAdd: settings.numbersPerAdd,
      numberOverrides,
      otpOverrides,
      otpGate: settings.otpGate,
      defaultPayout: settings.defaultPayout,
    };
  }
}
