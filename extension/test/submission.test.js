import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('submission errors remain distinguishable from pre-submission failures', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function submitAndVerify(');
  const end = source.indexOf('\nfunction publish(', start);
  const submitAndVerify = new Function(`return (${source.slice(start, end)});`)();
  expect(await submitAndVerify(async () => 'confirmed')).toBe('confirmed');
  await expect(submitAndVerify(async () => { throw new Error('verification failed'); })).rejects.toThrow('UNVERIFIED: verification failed');
  const halt = Object.assign(new Error('security check'), { code: 'HALT' });
  await expect(submitAndVerify(async () => { throw halt; })).rejects.toBe(halt);
  expect(halt.ambiguous).toBe(true);
});

test('tab errors preserve checkpoint metadata for the service', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function inTab(');
  const end = source.indexOf('\nfunction inComposer(', start);
  const inTab = new Function('attach', 'botTab', 'cdp', 'jitter', 'assertSafe', `return (${source.slice(start, end)});`)(
    async () => ({ tabId: 42 }), async () => 42, async () => {}, async () => {}, async () => {},
  );
  const halt = Object.assign(new Error('checkpoint'), { code: 'HALT', reason: 'checkpoint', ambiguous: true });
  try { await inTab('url', async () => { throw halt; }); throw new Error('expected rejection'); }
  catch (e) { expect(e).toMatchObject({ code: 'HALT', reason: 'checkpoint', ambiguous: true }); expect(e.message).toContain('tab 42'); }
});

test('an empty scheduled item cannot confirm a post', () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('const normText =');
  const end = source.indexOf('\n// Once submission starts', start);
  const matches = new Function(`${source.slice(start, end)}; return scheduledTextMatches;`)();
  expect(matches('Example post', { text: '' })).toBe(false);
  expect(matches('Example post', {})).toBe(false);
  expect(matches('Example post', { text: 'Example post' })).toBe(true);
  expect(matches('Example post', { text: 'Something else' })).toBe(false);
});
