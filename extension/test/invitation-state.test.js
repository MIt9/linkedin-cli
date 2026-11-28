import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('Pending is confirmed only from the target profile actions', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function invitationPending(');
  const end = source.indexOf('\nasync function waitInvitationPending(', start);
  let actions = ['Message', 'Connect'];
  const pending = new Function('find', `return (${source.slice(start, end)});`)(async (_target, spec) => {
    expect(spec).toEqual({ profile: true });
    return { actions, top: ['Pending'] };
  });
  expect(await pending({})).toBe(false);
  actions = ['Message', 'Pending'];
  expect(await pending({})).toBe(true);
});

test('an invitation whose send cannot be confirmed is unverified', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const helperStart = source.indexOf('async function submitAndVerify(');
  const helperEnd = source.indexOf('\nfunction publish(', helperStart);
  const submitAndVerify = new Function(`return (${source.slice(helperStart, helperEnd)});`)();
  const start = source.indexOf('async function connectPerson(');
  const end = source.indexOf('\n// ---------- Jobs', start);
  let clicks = 0;
  const connectPerson = new Function('inTab', 'profileUrl', 'waitFor', 'find', 'click', 'sleep', 'submitAndVerify', 'invitationPending', 'waitInvitationPending', `return (${source.slice(start, end)});`)(
    async (_url, fn) => fn({}), (profile) => profile,
    async (_target, spec) => {
      if (spec.profile) return { name: 'Person', actions: [], top: [] };
      if (spec.label === 'Pending') throw new Error('Pending not found');
      return { button: true };
    },
    async (_target, spec) => spec.label ? { button: true } : null,
    async () => { clicks++; }, async () => {}, submitAndVerify, async () => false, async () => { throw new Error('Pending not found'); },
  );
  await expect(connectPerson({ profile: 'profile' })).rejects.toThrow('UNVERIFIED: Pending not found');
  expect(clicks).toBe(2);
});

test('invitation note is verified in its own field before sending', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const helperStart = source.indexOf('async function submitAndVerify(');
  const helperEnd = source.indexOf('\nfunction publish(', helperStart);
  const submitAndVerify = new Function(`return (${source.slice(helperStart, helperEnd)});`)();
  const start = source.indexOf('async function connectPerson(');
  const end = source.indexOf('\n// ---------- Jobs', start);
  let typed = '', clicks = [];
  const field = { field: true, value: '' };
  const send = { send: true };
  const connect = new Function('inTab', 'profileUrl', 'waitFor', 'find', 'click', 'sleep', 'submitAndVerify', 'typeText', 'normText', 'invitationPending', 'waitInvitationPending', `return (${source.slice(start, end)});`)(
    async (_url, fn) => fn({}), (profile) => profile,
    async (_target, spec) => {
      if (spec.profile) return { name: 'Person', actions: [], top: [] };
      if (spec.invitationNote) return field;
      return { button: true };
    },
    async (_target, spec) => spec.invitationNote ? { value: typed, send } : spec.text ? [] : { button: true },
    async (_target, button) => { clicks.push(button); }, async () => {}, submitAndVerify,
    async (_target, text) => { typed = text; }, (s) => String(s ?? '').replace(/\s+/g, ' ').trim(), async () => false, async () => {},
  );
  expect(await connect({ profile: 'profile', note: 'Hello there' })).toMatchObject({ status: 'invited', noteSent: true });
  expect(typed).toBe('Hello there');
  expect(clicks.at(-1)).toBe(send);
});

test('unscoped note lookup ignores message overlays and uses its local Send button', () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('function pageFind(spec) {');
  const end = source.indexOf('\nasync function find(', start);
  const rect = () => ({ left: 10, top: 10, width: 40, height: 20 });
  const button = { innerText: 'Send', disabled: false, getBoundingClientRect: rect, getAttribute: () => null };
  const body = {};
  let note;
  const container = { parentElement: body, contains: (el) => el === note, querySelectorAll: () => [button] };
  note = {
    id: 'custom-message', value: 'Hello', parentElement: container,
    matches: () => true, getBoundingClientRect: rect, getAttribute: () => null,
    closest: () => null, scrollIntoView: () => {},
  };
  const chat = { ...note, id: '', getAttribute: (key) => key === 'aria-label' ? 'Write a message' : null, closest: () => ({}) };
  const document = { body, querySelectorAll: () => [note, chat] };
  const find = new Function('document', 'getComputedStyle', `return (${source.slice(start, end)});`)(document, () => ({ visibility: 'visible' }));
  expect(find({ invitationNote: true })).toMatchObject({ value: 'Hello', send: { x: 30, y: 20 } });
});

test('waitInvitationPending defaults to 15s timeout', () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  expect(source).toContain('async function waitInvitationPending(target, timeout = 15000)');
});

test('withdrawInvitations uses flexible dialog lookup and waitGone', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('function withdrawInvitations(');
  const end = source.indexOf('\n// ---------- Messaging', start);
  const calls = [];
  const withdraw = new Function('inTab', 'INVITES_URL', 'profileUrl', 'findInvitation', 'waitFor', 'click', 'waitGone', 'assertSafe', 'sleep', 'rand', `return (${source.slice(start, end)});`)(
    async (_url, fn) => fn({}), (d) => d, (p) => p,
    async () => ({ x: 1, y: 1 }),
    async (_t, spec) => { calls.push({ waitFor: spec }); return { x: 2, y: 2 }; },
    async (_t, btn) => { calls.push({ click: btn }); },
    async (_t, spec, timeout) => { calls.push({ waitGone: spec, timeout }); },
    async () => {}, async () => {}, () => 0,
  );
  const res = await withdraw({ profiles: ['https://www.linkedin.com/in/alice/'] });
  expect(res).toEqual({ withdrawn: 1, results: [{ profile: 'https://www.linkedin.com/in/alice/', status: 'withdrawn' }] });
  expect(calls.find((c) => c.waitFor)?.waitFor).toEqual({ dialog: true, label: ['Withdraw', 'Withdraw invitation'] });
  expect(calls.find((c) => c.waitGone)).toEqual({ waitGone: { invitationAction: { profile: 'https://www.linkedin.com/in/alice/', label: 'Withdraw' } }, timeout: 10000 });
});

test('listInvitations clicks Load more when available and scrolls container otherwise', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('function listInvitations(');
  const end = source.indexOf('\n// Scrolls the invitation list', start);
  let page = 0;
  const actions = [];
  const list = new Function('inTab', 'INVITES_URL', 'find', 'click', 'wheel', 'sleep', 'rand', `return (${source.slice(start, end)});`)(
    async (_url, fn) => fn({}), (d) => d,
    async (_t, spec) => {
      if (spec.invitations) {
        page++;
        if (page === 1) return [{ profile: 'p1' }];
        if (page === 2) return [{ profile: 'p1' }, { profile: 'p2' }];
        return [{ profile: 'p1' }, { profile: 'p2' }];
      }
      if (spec.label) return page === 1 ? { x: 10, y: 20, disabled: false } : null;
      if (spec.invitationsScroll) return { x: 333, y: 444 };
      return null;
    },
    async (_t, btn) => { actions.push({ click: btn }); },
    async (_t, pt) => { actions.push({ wheel: pt }); },
    async () => {}, (min) => min,
  );
  const res = await list({ direction: 'sent', limit: 10 });
  expect(res).toEqual([{ profile: 'p1' }, { profile: 'p2' }]);
  expect(actions[0]).toEqual({ click: { x: 10, y: 20, disabled: false } });
  expect(actions[1]).toEqual({ wheel: { x: 333, y: 444 } });
});
