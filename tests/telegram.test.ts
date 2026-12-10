import { describe, expect, it } from 'vitest';
import { GROUP, Harness } from './helpers/telegramHarness.js';
import { owner, OWNER_ID, setup } from './helpers/setup.js';

const EMMA = { id: 1001, username: 'emma' };
const MALLORY = { id: 6666, username: 'mallory' };

async function world(opts: Parameters<typeof setup>[0] = {}) {
  const env = await setup(opts);
  env.gw.addClient(82849, 'Emmanuelle', 'glory-pw');
  env.gw.addRange(27641, 'Venezuela-Mov-50-16sep26-4', 100);
  env.gw.addRange(15817, 'Nigeria-Smile-KM-10', 50, 0.022, '234');
  const h = new Harness(env.s);
  return { ...env, h };
}

async function linkEmma(h: Harness) {
  await h.send(EMMA, 'private', '/start link');
  await h.send(EMMA, 'private', 'Emmanuelle');
  await h.send(EMMA, 'private', 'glory-pw');
}

/** Approves the group via the in-group admin command. */
async function approveGroup(h: Harness) {
  await h.send({ id: OWNER_ID, username: 'owner' }, GROUP, '/approvegroup');
}

/** Sends /add in the group and returns the menu message id + range buttons. */
async function openMenu(h: Harness, who = EMMA) {
  await h.send(who, GROUP, '/add@nmbpwrkbot');
  return { buttons: h.lastButtons(), messageId: h.lastSentMessageId() };
}

describe('linking flow (DM)', () => {
  it('links via username + password, deletes the password message and confirms', async () => {
    const { h, s } = await world();
    await h.send(EMMA, 'private', '/start link');
    expect(h.lastText()).toContain('Please enter your <b>username</b>');
    await h.send(EMMA, 'private', 'Emmanuelle');
    expect(h.lastText()).toContain('password');
    const pwMsgId = await h.send(EMMA, 'private', 'glory-pw');
    expect(h.calls.some((c) => c.method === 'deleteMessage' && c.payload.message_id === pwMsgId)).toBe(true);
    expect(h.lastText()).toContain('Account linked successfully');
    expect(h.lastText()).toContain('Emmanuelle');
    expect((await s.store.accounts.findByTelegramId(EMMA.id))?.clientId).toBe(82849);
    // the password never leaves the update: not in any outgoing call
    expect(JSON.stringify(h.calls)).not.toContain('glory-pw');
  });

  it('reports invalid credentials and offers a retry', async () => {
    const { h } = await world();
    await h.send(EMMA, 'private', '/link');
    await h.send(EMMA, 'private', 'Emmanuelle');
    await h.send(EMMA, 'private', 'wrong');
    expect(h.lastText()).toContain('Unable to authenticate your account');
    expect(h.lastButtons().map((b) => b.callback_data)).toContain('lk:r');
  });

  it('/link in the group points to the DM instead of asking for a password there', async () => {
    const { h } = await world();
    await h.send(EMMA, GROUP, '/link');
    expect(h.lastButtons()[0]?.url).toBe('https://t.me/nmbpwrkbot?start=link');
  });

  it('cancel clears the flow', async () => {
    const { h } = await world();
    await h.send(EMMA, 'private', '/start link');
    await h.click(EMMA, 'private', 1, 'lk:x');
    await h.send(EMMA, 'private', 'Emmanuelle');
    expect(h.lastText()).not.toContain('password');
  });
});

describe('/add in the group', () => {
  it('rejects unapproved groups', async () => {
    const { h } = await world();
    await linkEmma(h);
    await h.send(EMMA, GROUP, '/add@nmbpwrkbot');
    expect(h.lastText()).toBe('❌ This bot is not enabled in this group.');
  });

  it('tells unlinked users to link first, with the link button', async () => {
    const { h } = await world();
    await approveGroup(h);
    await h.send(EMMA, GROUP, '/add@nmbpwrkbot');
    expect(h.lastText()).toContain('Your Telegram account is not linked');
    expect(h.lastButtons()[0]?.url).toContain('start=link');
  });

  it('shows the account and live ranges, allocates, confirms in the group and DMs the .txt', async () => {
    const { h, gw } = await world();
    await linkEmma(h);
    await approveGroup(h);
    const { buttons, messageId } = await openMenu(h);
    expect(h.lastText()).toBe('👤 Account: <b>Emmanuelle</b>\n\nSelect a range\n(40 numbers each)');
    expect(buttons.map((b) => b.text)).toEqual(['Nigeria-Smile-KM-10', 'Venezuela-Mov-50-16sep26-4', '❌ Cancel']);

    const venezuela = buttons.find((b) => b.text === 'Venezuela-Mov-50-16sep26-4')!;
    await h.click(EMMA, GROUP, messageId, venezuela.callback_data!);

    const groupText = h.lastText((c) => Number(c.payload.chat_id) === GROUP.id);
    expect(groupText).toContain('<b>Emmanuelle</b>');
    expect(groupText).toContain('✅ Numbers added:');
    expect(groupText).toContain('Venezuela-Mov-50-16sep26-4 (40/40)');
    expect(groupText).toContain('📄 Numbers sent to your DM as .txt');
    expect(h.texts().some((t) => t.includes('Processing your request'))).toBe(true);

    const [doc] = h.documents();
    expect(doc?.chatId).toBe(EMMA.id);
    const lines = doc!.content.trim().split('\n');
    expect(lines).toHaveLength(40);
    expect(new Set(gw.ownersOf(lines))).toEqual(new Set([82849]));
    expect(doc!.caption).toContain('Count:\n<b>40</b>');

    // no phone number ever appears in a group message
    const groupCalls = JSON.stringify(h.calls.filter((c) => Number(c.payload.chat_id) === GROUP.id));
    for (const n of lines) expect(groupCalls).not.toContain(n);
  });

  it('other users cannot use someone else\'s range menu', async () => {
    const { h, gw } = await world();
    await linkEmma(h);
    await approveGroup(h);
    const { buttons, messageId } = await openMenu(h);
    await h.click(MALLORY, GROUP, messageId, buttons[0]!.callback_data!);
    const answer = h.calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)!;
    expect(answer.payload.text).toContain('belongs to someone else');
    expect(gw.allocateCalls).toHaveLength(0);
  });

  it('a second click on a completed menu does not allocate again', async () => {
    const { h, gw } = await world();
    await linkEmma(h);
    await approveGroup(h);
    const { buttons, messageId } = await openMenu(h);
    await h.click(EMMA, GROUP, messageId, buttons[0]!.callback_data!);
    await h.click(EMMA, GROUP, messageId, buttons[1]!.callback_data!);
    expect(gw.allocateCalls).toHaveLength(1);
    expect(h.documents()).toHaveLength(1);
  });

  it('blocks the next /add until the OTP gate is met', async () => {
    const { h } = await world();
    await linkEmma(h);
    await approveGroup(h);
    const { buttons, messageId } = await openMenu(h);
    await h.click(EMMA, GROUP, messageId, buttons[0]!.callback_data!);
    await h.send(EMMA, GROUP, '/add@nmbpwrkbot');
    expect(h.lastText()).toContain('Kindly generate more SMS with your available numbers');
  });

  it('when the DM fails, the group message says so and offers a button to fetch the file', async () => {
    const { h } = await world();
    await linkEmma(h);
    await approveGroup(h);
    h.failWhen = (c) => (c.method === 'sendDocument' ? { error_code: 403, description: 'Forbidden: bot was blocked by the user' } : null);
    const { buttons, messageId } = await openMenu(h);
    await h.click(EMMA, GROUP, messageId, buttons[0]!.callback_data!);
    expect(h.lastText()).toContain("couldn't DM you");
    expect(h.lastButtons()[0]?.url).toBe('https://t.me/nmbpwrkbot?start=mynumbers');

    // /mynumbers in DM re-sends the latest file
    h.failWhen = null;
    await h.send(EMMA, 'private', '/mynumbers');
    expect(h.documents().at(-1)?.chatId).toBe(EMMA.id);
  });

  it('responds cleanly when the bot is turned off', async () => {
    const { h, s } = await world();
    await linkEmma(h);
    await approveGroup(h);
    await s.settings.setBotEnabled(owner, false);
    await h.send(EMMA, GROUP, '/add@nmbpwrkbot');
    expect(h.lastText()).toContain('Number allocation is temporarily unavailable');
  });

  it('paginates long range lists', async () => {
    const { h, gw } = await world();
    for (let i = 0; i < 12; i++) gw.addRange(30000 + i, `Extra-Range-${String(i).padStart(2, '0')}`, 5);
    await linkEmma(h);
    await approveGroup(h);
    const { buttons, messageId } = await openMenu(h);
    expect(buttons.some((b) => b.text === '1/2')).toBe(true);
    const next = buttons.find((b) => b.text === '➡️')!;
    await h.click(EMMA, GROUP, messageId, next.callback_data!);
    expect(h.lastButtons().some((b) => b.text === '2/2')).toBe(true);
  });

  it('/add in DM points to the group', async () => {
    const { h } = await world();
    await h.send(EMMA, 'private', '/add');
    expect(h.lastText()).toContain('use /add in the Blue SMS group');
  });
});

describe('admin panel', () => {
  it('is invisible to non-admins and opens the dashboard for the owner', async () => {
    const { h } = await world();
    await h.send(MALLORY, 'private', '/admin');
    expect(h.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(0);
    await h.send({ id: OWNER_ID }, 'private', '/admin');
    const text = h.lastText();
    expect(text).toContain('📊 <b>Blue SMS Admin Panel</b>');
    expect(text).toContain('Bot Status: 🟢 ON');
    expect(text).toContain(`Owner: <code>${OWNER_ID}</code>`);
    expect(text).toContain('Numbers Per Add: 40');
    expect(text).toContain('OTP Gate: 20');
    expect(text).toContain('Default Payout: 0.007');
  });

  it('a forged admin callback from a non-admin changes nothing', async () => {
    const { h, s } = await world();
    await h.click(MALLORY, 'private', 1, 'ad:bot:off');
    expect((await s.settings.get()).botEnabled).toBe(true);
    expect(h.calls.find((c) => c.method === 'answerCallbackQuery')?.payload.text).toContain('Not authorized');
  });

  it('turns the bot off and on', async () => {
    const { h, s } = await world();
    await h.click({ id: OWNER_ID }, 'private', 1, 'ad:bot:off');
    expect((await s.settings.get()).botEnabled).toBe(false);
    expect(h.lastText()).toContain('Bot Status: OFF');
    await h.click({ id: OWNER_ID }, 'private', 1, 'ad:bot:on');
    expect((await s.settings.get()).botEnabled).toBe(true);
  });

  it('removes the OTP restriction for a client', async () => {
    const { h, s } = await world();
    await linkEmma(h);
    await approveGroup(h);
    const { buttons, messageId } = await openMenu(h);
    await h.click(EMMA, GROUP, messageId, buttons[0]!.callback_data!);

    await h.click({ id: OWNER_ID }, 'private', 1, `ad:c:${EMMA.id}`);
    expect(h.lastText()).toContain('🔴 Restricted (0/20 SMS)');
    await h.click({ id: OWNER_ID }, 'private', 1, `ad:c:${EMMA.id}:otp:once`);
    const answer = h.calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)!;
    expect(answer.payload.text).toBe('✅ OTP restriction removed for Emmanuelle.');
    expect((await s.store.overrides.get(82849))?.otpOverride).toBe('once');

    await h.send(EMMA, GROUP, '/add@nmbpwrkbot');
    expect(h.lastText()).toContain('Select a range');
  });

  it('only the owner can add admins; a new admin gets the panel', async () => {
    const { h } = await world();
    await h.click({ id: OWNER_ID }, 'private', 1, 'ad:adm:add');
    await h.send({ id: OWNER_ID }, 'private', '424242');
    expect(h.texts().some((t) => t.includes('<code>424242</code> is now an admin'))).toBe(true);
    h.reset();
    await h.send({ id: 424242 }, 'private', '/admin');
    expect(h.lastText()).toContain('Admin Panel');
    // the new admin cannot add more admins
    await h.click({ id: 424242 }, 'private', 1, 'ad:adm:add');
    expect(h.calls.filter((c) => c.method === 'answerCallbackQuery').at(-1)?.payload.text).toContain('not allowed');
  });

  it('/approvegroup from a non-admin is ignored', async () => {
    const { h, s } = await world();
    await h.send(MALLORY, GROUP, '/approvegroup');
    expect(await s.groups.isAllowed(GROUP.id)).toBe(false);
    expect(h.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(0);
  });
});
