import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

function loadApplyFallback({ cdpImpl, clickImpl, executeScriptImpl }) {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const errStart = source.indexOf('const isExtensionAccessError =');
  const errEnd = source.indexOf('\nconst cdp =', errStart);
  const applyStart = source.indexOf('const evalApply =');
  const applyEnd = source.indexOf('\n// ---------- Notifications ----------', applyStart);

  const pageApply = () => {};
  const guardLabel = (label) => {
    if (/submit\s+application/i.test(String(label || ''))) {
      throw new Error('Refusing to click the final Submit button: the user submits themselves');
    }
    return label;
  };
  const sleep = async () => {};
  const jitter = async () => {};
  const chrome = {
    scripting: {
      executeScript: executeScriptImpl,
    },
  };

  return new Function(
    'cdp',
    'click',
    'chrome',
    'pageApply',
    'guardLabel',
    'sleep',
    'jitter',
    `${source.slice(errStart, errEnd)}\n${source.slice(applyStart, applyEnd)}\nreturn { evalApply, clickApplyEl, applyDriver };`,
  )(cdpImpl, clickImpl, chrome, pageApply, guardLabel, sleep, jitter);
}

test('evalApply falls back to chrome.scripting.executeScript in MAIN world on extension access error', async () => {
  const calls = [];
  const { evalApply } = loadApplyFallback({
    cdpImpl: async () => {
      throw new Error('Chrome denied debugger Runtime.evaluate: Cannot access a chrome-extension:// URL of different extension.');
    },
    clickImpl: async () => {},
    executeScriptImpl: async (opts) => {
      calls.push(opts);
      return [{ result: { title: 'Contact info', fields: [], resumes: [], buttons: { submit: false } } }];
    },
  });

  const res = await evalApply({ tabId: 42 }, { read: true });
  expect(res.title).toBe('Contact info');
  expect(calls).toHaveLength(1);
  expect(calls[0].target).toEqual({ tabId: 42 });
  expect(calls[0].world).toBe('MAIN');
  expect(calls[0].args).toEqual([{ read: true }]);
  expect(typeof calls[0].func).toBe('function');
});

test('evalApply rethrows unrelated CDP errors without calling scripting fallback', async () => {
  let scriptCalled = false;
  const { evalApply } = loadApplyFallback({
    cdpImpl: async () => {
      throw new Error('Target closed');
    },
    clickImpl: async () => {},
    executeScriptImpl: async () => {
      scriptCalled = true;
      return [];
    },
  });

  await expect(evalApply({ tabId: 42 }, { read: true })).rejects.toThrow('Target closed');
  expect(scriptCalled).toBe(false);
});

test('applyDriver.clickNav falls back to chrome.scripting.executeScript in MAIN world when click hits extension access error', async () => {
  const calls = [];
  const { applyDriver } = loadApplyFallback({
    cdpImpl: async () => ({}),
    clickImpl: async () => {
      throw new Error('Chrome denied debugger Input.dispatchMouseEvent: Cannot access a chrome-extension:// URL of different extension.');
    },
    executeScriptImpl: async (opts) => {
      calls.push(opts);
      return [{ result: { ok: true } }];
    },
  });

  await applyDriver({ tabId: 99 }).clickNav({ label: 'Next', x: 120, y: 240, w: 80, h: 32 });
  expect(calls).toHaveLength(1);
  expect(calls[0].target).toEqual({ tabId: 99 });
  expect(calls[0].world).toBe('MAIN');
  expect(calls[0].args).toEqual([120, 240]);
});
