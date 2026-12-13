import { describe, expect, it } from 'vitest';
import { LINK_ATTEMPT_LIMIT } from '../src/domain/accounts.js';
import { actor, owner, setup } from './helpers/setup.js';

const user = actor(555, 'tg_user');

describe('account linking', () => {
  it('links a Telegram user to the client after verifying credentials on the panel', async () => {
    const { gw, s } = await setup();
    gw.addClient(82849, 'Emmanuelle', 'pw');
    const { account, client } = await s.accounts.linkWithCredentials(user, 'emmanuelle', 'pw');
    expect(client.id).toBe(82849);
    expect(account).toMatchObject({ telegramUserId: 555, clientId: 82849, clientUsername: 'Emmanuelle', status: 'active' });
    expect(gw.verifyCalls).toBe(1);
  });

  it('never stores the password anywhere in the store or audit log', async () => {
    const { gw, s } = await setup();
    gw.addClient(82849, 'Emmanuelle', 'super-secret-pw');
    await s.accounts.linkWithCredentials(user, 'Emmanuelle', 'super-secret-pw');
    const dump = JSON.stringify([await s.store.accounts.findByTelegramId(555), await s.store.audit.list({ offset: 0, limit: 100 })]);
    expect(dump).not.toContain('super-secret-pw');
  });

  it('rejects an invalid password', async () => {
    const { gw, s } = await setup();
    gw.addClient(82849, 'Emmanuelle', 'pw');
    await expect(s.accounts.linkWithCredentials(user, 'Emmanuelle', 'wrong')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(await s.store.accounts.findByTelegramId(555)).toBeNull();
  });

  it('rejects an unknown username with the same error and without a panel login', async () => {
    const { gw, s } = await setup();
    await expect(s.accounts.linkWithCredentials(user, 'nobody', 'pw')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(gw.verifyCalls).toBe(0);
  });

  it('rejects inactive clients and agent accounts', async () => {
    const { gw, s } = await setup();
    gw.addClient(1, 'Sleeper', 'pw', { active: false });
    gw.addClient(2, 'kingteez01', 'pw', { portal: 'agent' });
    await expect(s.accounts.linkWithCredentials(user, 'Sleeper', 'pw')).rejects.toMatchObject({ code: 'CLIENT_INACTIVE' });
    await expect(s.accounts.linkWithCredentials(user, 'kingteez01', 'pw')).rejects.toMatchObject({ code: 'NOT_A_CLIENT' });
  });

  it('reports the panel login throttle', async () => {
    const { gw, s } = await setup();
    gw.addClient(82849, 'Emmanuelle', 'pw');
    gw.throttleLogin = true;
    await expect(s.accounts.linkWithCredentials(user, 'Emmanuelle', 'pw')).rejects.toMatchObject({ code: 'LOGIN_THROTTLED' });
  });

  it('rate-limits password attempts per Telegram user', async () => {
    const { gw, s } = await setup();
    gw.addClient(82849, 'Emmanuelle', 'pw');
    for (let i = 0; i < LINK_ATTEMPT_LIMIT; i++) {
      await expect(s.accounts.linkWithCredentials(user, 'Emmanuelle', 'bad')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    }
    await expect(s.accounts.linkWithCredentials(user, 'Emmanuelle', 'pw')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('moves the link when the same client authenticates from another Telegram account', async () => {
    const { gw, s } = await setup();
    gw.addClient(82849, 'Emmanuelle', 'pw');
    await s.accounts.linkWithCredentials(user, 'Emmanuelle', 'pw');
    const other = actor(777, 'new_phone');
    await s.accounts.linkWithCredentials(other, 'Emmanuelle', 'pw');
    expect((await s.store.accounts.findByTelegramId(555))?.status).toBe('unlinked');
    expect((await s.store.accounts.findActiveByClientId(82849))?.telegramUserId).toBe(777);
  });

  it('relinking a Telegram user to another client replaces the old link (one account per user)', async () => {
    const { gw, s } = await setup();
    gw.addClient(1, 'ClientOne', 'a');
    gw.addClient(2, 'ClientTwo', 'b');
    await s.accounts.linkWithCredentials(user, 'ClientOne', 'a');
    await s.accounts.linkWithCredentials(user, 'ClientTwo', 'b');
    expect((await s.store.accounts.findByTelegramId(555))?.clientId).toBe(2);
    expect(await s.store.accounts.findActiveByClientId(1)).toBeNull();
  });

  it('a suspended client cannot relink, from the same or another Telegram account', async () => {
    const { gw, s } = await setup();
    gw.addClient(82849, 'Emmanuelle', 'pw');
    await s.accounts.linkWithCredentials(user, 'Emmanuelle', 'pw');
    await s.accounts.setSuspended(owner, 555, true);
    await expect(s.accounts.linkWithCredentials(user, 'Emmanuelle', 'pw')).rejects.toMatchObject({ code: 'USER_SUSPENDED' });
    await expect(s.accounts.linkWithCredentials(actor(999), 'Emmanuelle', 'pw')).rejects.toMatchObject({ code: 'USER_SUSPENDED' });
    await expect(s.accounts.requireActiveAccount(555)).rejects.toMatchObject({ code: 'USER_SUSPENDED' });
  });

  it('requireActiveAccount reports unlinked users', async () => {
    const { s } = await setup();
    await expect(s.accounts.requireActiveAccount(123)).rejects.toMatchObject({ code: 'NOT_LINKED' });
  });
});
