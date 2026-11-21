import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('InMail selects the exact profile when multiple composers are open', () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('function pageFind(spec) {');
  const end = source.indexOf('\nasync function find(', start);
  const make = (name, slug, x) => {
    const link = { innerText: name, getAttribute: (key) => key === 'href' ? `/in/${slug}/` : null };
    const form = { innerText: 'Premium InMail composer', querySelector: () => null };
    const box = { querySelector: (selector) => selector === '.msg-compose__profile-link' ? link : null, querySelectorAll: () => [] };
    const editor = {
      innerText: '', matches: (selector) => selector === '.msg-form__contenteditable',
      getBoundingClientRect: () => ({ left: x, top: 10, width: 100, height: 20 }),
      closest: (selector) => selector === '.msg-inmail-compose-form-v2' ? box : selector === 'form' ? form : null,
    };
    return editor;
  };
  const editors = [make('Alex One', 'alex-one', 10), make('Alex Two', 'alex-two', 200)];
  const document = { querySelectorAll: () => editors };
  const find = new Function('document', 'location', 'getComputedStyle', `return (${source.slice(start, end)});`)(document, { href: 'https://www.linkedin.com/' }, () => ({ visibility: 'visible' }));
  const match = find({ chat: true, chatName: 'Alex One', chatProfile: '/in/alex-one/' });
  expect(match.title).toBe('Alex One');
  expect(match.profile).toBe('/in/alex-one/');
  expect(match.inmailDraft).toBe(true);
  expect(match.editor.x).toBe(60);
  expect(find({ chat: true, chatName: 'Alex', chatProfile: '/in/unknown/' })).toBeNull();
  editors.push(make('Alex One', 'different-person', 400));
  expect(find({ chat: true, chatName: 'Alex One', chatProfile: '/in/alex-one/' }).profile).toBe('/in/alex-one/');
  expect(find({ chat: true, chatName: 'Alex One' })).toMatchObject({ error: expect.stringContaining('Several open conversations') });
});

test('InMail sends only when the selected recipient composer contains the intended text', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('function sendMessage(');
  const end = source.indexOf('\n// ---------- Posts & comments', start);
  const spec = { chat: true, chatName: 'Alex One', chatProfile: '/in/alex-one/' };
  let reads = 0, submitted = false, typed = '';
  const send = new Function('inTab', 'chatUrl', 'openChat', 'find', 'click', 'typeText', 'jitter', 'normText', 'submitAndVerify', 'sleep', 'pressEnter', 'assertSafe', `return (${source.slice(start, end)});`)(
    async (_url, fn) => fn({}), () => 'profile', async () => ({ chatSpec: spec, editorText: '' }),
    async (_target, received) => {
      expect(received).toEqual(spec);
      reads++;
      if (reads === 1) return { editor: { editor: true }, editorText: '' };
      if (reads === 2) return { editorText: typed, send: { send: true }, inmailDraft: true };
      return { editorText: '', messages: [{ text: typed }] };
    },
    async (_target, button) => { if (button.send) submitted = true; },
    async (_target, text) => { typed = text; }, async () => {},
    (s) => String(s ?? '').replace(/\s+/g, ' ').trim(), async (fn) => fn(), async () => {}, async () => { throw new Error('Enter must not be used'); }, async () => {},
  );
  expect((await send({ profile: '/in/alex-one/', text: 'Hello' })).status).toBe('sent');
  expect(submitted).toBe(true);
});

test('checkpoint after InMail submission remains halted and ambiguous', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('function sendMessage(');
  const end = source.indexOf('\n// ---------- Posts & comments', start);
  const helperStart = source.indexOf('async function submitAndVerify(');
  const helperEnd = source.indexOf('\nfunction publish(', helperStart);
  const submitAndVerify = new Function(`return (${source.slice(helperStart, helperEnd)});`)();
  const checkpoint = Object.assign(new Error('checkpoint'), { code: 'HALT', reason: 'checkpoint' });
  let reads = 0, sent = false;
  const send = new Function('inTab', 'chatUrl', 'openChat', 'find', 'click', 'typeText', 'jitter', 'normText', 'submitAndVerify', 'sleep', 'pressEnter', 'assertSafe', `return (${source.slice(start, end)});`)(
    async (_url, fn) => fn({}), () => 'profile', async () => ({ chatSpec: { chat: true }, editorText: '' }),
    async () => ++reads === 1 ? { editor: {}, editorText: '' } : { editorText: 'Hello', send: { send: true }, inmailDraft: true },
    async (_target, button) => { if (button.send) sent = true; }, async () => {}, async () => {}, (s) => String(s ?? '').trim(),
    submitAndVerify, async () => {}, async () => {}, async () => { throw checkpoint; },
  );
  await expect(send({ profile: '/in/alex-one/', text: 'Hello' })).rejects.toBe(checkpoint);
  expect(sent).toBe(true);
  expect(checkpoint.ambiguous).toBe(true);
});

test('a mismatched composer is rejected before the send action', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('function sendMessage(');
  const end = source.indexOf('\n// ---------- Posts & comments', start);
  let reads = 0, submitCalled = false;
  const send = new Function('inTab', 'chatUrl', 'openChat', 'find', 'click', 'typeText', 'jitter', 'normText', 'submitAndVerify', `return (${source.slice(start, end)});`)(
    async (_url, fn) => fn({}), () => 'profile', async () => ({ chatSpec: { chat: true }, editorText: '' }),
    async () => ++reads === 1 ? { editor: {}, editorText: '' } : { editorText: 'wrong text', send: {} },
    async () => {}, async () => {}, async () => {}, (s) => String(s ?? '').trim(), async () => { submitCalled = true; },
  );
  await expect(send({ profile: '/in/alex-one/', text: 'Hello' })).rejects.toThrow('nothing sent');
  expect(submitCalled).toBe(false);
});

test('read-only chat thread without editor is discoverable by pageFind', () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('function pageFind(spec) {');
  const end = source.indexOf('\nasync function find(', start);
  const heading = { innerText: 'Oleh Yemelianov' };
  const event = {
    querySelectorAll: (sel) => sel === '.msg-s-event-listitem__body' ? [{ innerText: 'Привіт' }] : [],
    querySelector: () => null,
  };
  const list = {
    matches: (sel) => sel === '.msg-s-message-list',
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: (sel) => sel === '.msg-s-message-list__event' ? [event] : [],
    closest: () => container,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 200, height: 300 }),
  };
  const container = {
    contains: () => false,
    querySelector: (sel) => sel === '.msg-s-message-list' ? list : null,
    querySelectorAll: (sel) => sel === '.msg-s-message-list__event' ? [event] : [],
    parentElement: null,
  };
  const titleEl = { innerText: 'Oleh Yemelianov' };
  container.querySelector = (sel) => {
    if (sel === '.msg-s-message-list') return list;
    if (sel.includes('.msg-entity-lockup__entity-title')) return titleEl;
    return null;
  };
  const document = { querySelectorAll: () => [list] };
  const find = new Function('document', 'location', 'getComputedStyle', `return (${source.slice(start, end)});`)(document, { href: 'https://www.linkedin.com/' }, () => ({ visibility: 'visible' }));
  const match = find({ chat: true, chatName: 'Oleh Yemelianov' });
  expect(match).not.toBeNull();
  expect(match.title).toBe('Oleh Yemelianov');
  expect(match.editor).toBeNull();
  expect(match.messages).toEqual([{ date: '', from: '', text: 'Привіт', time: '' }]);
});

test('InMail confirms delivery when draft form closes and fallback thread shows the message', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('function sendMessage(');
  const end = source.indexOf('\n// ---------- Posts & comments', start);
  const spec = { chat: true, chatName: 'Oleh Yemelianov', chatProfile: '/in/oyemelianov/' };
  let reads = 0, submitted = false;
  const send = new Function('inTab', 'chatUrl', 'openChat', 'find', 'click', 'typeText', 'jitter', 'normText', 'submitAndVerify', 'sleep', 'pressEnter', 'assertSafe', `return (${source.slice(start, end)});`)(
    async (_url, fn) => fn({}), () => 'profile', async () => ({ chatSpec: spec, editorText: '' }),
    async (_target, received) => {
      reads++;
      if (reads === 1) return { editor: { editor: true }, editorText: '' };
      if (reads === 2) return { editorText: 'Привіт', send: { send: true }, inmailDraft: true };
      // After clicking send, InMail modal closed: search by spec returns null, but fallback by name returns thread
      if (received.chatProfile) return null;
      return { editorText: '', messages: [{ text: 'Привіт' }] };
    },
    async (_target, button) => { if (button.send) submitted = true; },
    async () => {}, async () => {}, (s) => String(s ?? '').trim(),
    async (fn) => fn(), async () => {}, async () => {}, async () => {},
  );
  const res = await send({ profile: '/in/oyemelianov/', text: 'Привіт' });
  expect(res.status).toBe('sent');
  expect(submitted).toBe(true);
});
