import type { Coordination } from '../infra/coordination.js';
import type { Logger } from '../lib/logger.js';
import type { TempNumbersGateway } from '../panel/types.js';
import type { SeedSettings, Store } from '../store/types.js';
import { AccountService } from './accounts.js';
import { AllocationService } from './allocation.js';
import { AuditService } from './audit.js';
import { AuthService } from './auth.js';
import { ClientAdminService } from './clients.js';
import { DashboardService } from './dashboard.js';
import { GroupService } from './groups.js';
import { OtpGateService } from './otpGate.js';
import { RangeService } from './ranges.js';
import { SettingsService } from './settings.js';

export interface ServiceConfig {
  /** Fixed owner; omit for new instances that are claimed with `ownerClaimCode`. */
  ownerTelegramId?: number;
  ownerClaimCode?: string;
  mode: 'live' | 'dry_run';
  payterm: string;
  defaults: SeedSettings;
  userAddRateLimit?: number;
  userAddRateWindowMs?: number;
}

export interface Services {
  store: Store;
  coord: Coordination;
  gateway: TempNumbersGateway;
  audit: AuditService;
  auth: AuthService;
  settings: SettingsService;
  groups: GroupService;
  accounts: AccountService;
  ranges: RangeService;
  otp: OtpGateService;
  allocations: AllocationService;
  clients: ClientAdminService;
  dashboard: DashboardService;
  config: ServiceConfig;
}

export function createServices(deps: { store: Store; coord: Coordination; gateway: TempNumbersGateway; logger: Logger; config: ServiceConfig }): Services {
  const { store, coord, gateway, logger, config } = deps;
  const audit = new AuditService(store, logger);
  const auth = new AuthService(store, audit, { ownerTelegramId: config.ownerTelegramId, ownerClaimCode: config.ownerClaimCode });
  const settings = new SettingsService(store, auth, audit);
  const groups = new GroupService(store, auth, audit);
  const accounts = new AccountService(store, gateway, coord, auth, audit, logger);
  const ranges = new RangeService(store, gateway, auth, audit);
  const otp = new OtpGateService(store, gateway, coord, logger, config.mode === 'dry_run');
  const allocations = new AllocationService(store, gateway, coord, accounts, ranges, otp, audit, logger, {
    mode: config.mode,
    payterm: config.payterm,
  });
  const clients = new ClientAdminService(store, gateway, accounts, otp, auth, audit);
  const dashboard = new DashboardService(store, auth, config.mode);
  return { store, coord, gateway, audit, auth, settings, groups, accounts, ranges, otp, allocations, clients, dashboard, config };
}

/** First-start initialisation: default settings and the owner admin row. */
export async function initialiseServices(s: Services): Promise<void> {
  await s.store.settings.seed(s.config.defaults);
  await s.auth.bootstrapOwner();
  await s.allocations.recoverStale();
}
