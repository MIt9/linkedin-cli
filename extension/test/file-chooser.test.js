import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const fn = (name) => {
  const start = source.indexOf(`async function ${name}(`);
  return start < 0 ? '' : source.slice(start, source.indexOf('\n}\n', start) + 3);
};

// `chooser(clickNo)` says whether that click produces a Page.fileChooserOpened event.
function setup(chooser, { attachAt = () => ({ x: 1 }) } = {}) {
  const log = { clicks: [], files: [], front: 0, intercept: [] };
  let waiting = null, reads = 0;
  const deps = {
    cdp: async (_t, method, params) => {
      if (method === 'DOM.setFileInputFiles') log.files.push(params);
      if (method === 'Page.bringToFront') log.front++;
      if (method === 'Page.setInterceptFileChooserDialog') log.intercept.push(params.enabled);
    },
    nextEvent: () => new Promise((resolve, reject) => { waiting = { resolve, reject }; }),
    click: async (_t, el) => {
      log.clicks.push(el);
      if (chooser(log.clicks.length)) waiting.resolve({ backendNodeId: log.clicks.length });
      else waiting.reject(new Error('Page.fileChooserOpened not received'));
    },
    find: async () => ({ attach: attachAt(++reads), formText: log.files.length ? 'cv.pdf' : '', uploading: false }),
    sleep: async () => {},
  };
  const attachToChat = new Function(...Object.keys(deps), `${fn('chooseFiles')}\n${fn('attachToChat')}\nreturn attachToChat;`)(...Object.values(deps));
  return { log, run: () => attachToChat({}, '/tmp/cv.pdf', {}) };
}

test('a lost file chooser is retried once with a fresh button position and one file set', async () => {
  const { log, run } = setup((n) => n === 2, { attachAt: (read) => ({ x: read }) });
  await run();
  expect(log.clicks).toEqual([{ x: 1 }, { x: 2 }]);
  expect(log.files).toEqual([{ files: ['/tmp/cv.pdf'], backendNodeId: 2 }]);
  expect(log.front).toBe(1);
  expect(log.intercept).toEqual([true, false]);
});

test('a chooser that opens at once is not clicked again', async () => {
  const { log, run } = setup(() => true);
  await run();
  expect(log.clicks.length).toBe(1);
  expect(log.files.length).toBe(1);
  expect(log.front).toBe(0);
});

test('two lost choosers fail without setting any file', async () => {
  const { log, run } = setup(() => false);
  await expect(run()).rejects.toThrow('Page.fileChooserOpened not received');
  expect(log.clicks.length).toBe(2);
  expect(log.files).toEqual([]);
  expect(log.intercept).toEqual([true, false]);
});

test('a failure after the file was set is not retried', async () => {
  const { log, run } = setup(() => true, { attachAt: () => ({ x: 1 }) });
  // setFileInputFiles succeeded but the upload never shows: Date.now jumps past the deadline.
  const now = Date.now;
  let t = 0;
  Date.now = () => (t += 3 * 60000);
  try { await expect(run()).rejects.toThrow('did not finish uploading'); }
  finally { Date.now = now; }
  expect(log.clicks.length).toBe(1);
  expect(log.files.length).toBe(1);
});

for (const [opens, sends] of [[2, 1], [0, 0]]) {
  test(`sendMessage with ${opens ? 'one lost chooser sends once' : 'no chooser sends and types nothing'}`, async () => {
    let typed = '', sent = 0;
    const { log, run } = setup((n) => n === opens);
    const start = source.indexOf('function sendMessage(');
    const end = source.indexOf('\n// ---------- Posts & comments', start);
    const send = new Function('inTab', 'chatUrl', 'openChat', 'attachToChat', 'find', 'click', 'typeText', 'jitter', 'normText', 'submitAndVerify', 'sleep', 'pressEnter', 'assertSafe', `return (${source.slice(start, end)});`)(
      async (_url, f) => f({}), () => 'url', async () => ({ chatSpec: {}, editorText: '' }), run,
      async () => ({ editor: {}, editorText: typed && !sent ? typed : '', send: typed ? { send: true } : null, messages: sent ? [{ text: typed }] : [] }),
      async (_t, el) => { if (el.send) sent++; },
      async (_t, text) => { typed = text; }, async () => {}, (s) => String(s).trim(), async (f) => f(), async () => {}, async () => {}, async () => {},
    );
    const result = send({ name: 'A', text: 'Hi', attachment: '/tmp/cv.pdf' });
    if (sends) expect((await result).status).toBe('sent');
    else await expect(result).rejects.toThrow('Attachment failed, nothing sent');
    expect(sent).toBe(sends);
    expect(typed).toBe(sends ? 'Hi' : '');
    expect(log.files.length).toBe(sends);
  });
}
