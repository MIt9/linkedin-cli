import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('debugger access errors explain the failed operation and preserve unrelated errors', () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('const debuggerError =');
  const end = source.indexOf('\nconst cdp =', start);
  const explain = new Function(`${source.slice(start, end)}; return debuggerError;`)();
  const access = explain(new Error('Cannot access a chrome-extension:// URL of different extension'), 'Runtime.evaluate');
  expect(access.message).toContain('Runtime.evaluate');
  expect(access.message).toContain('Leave the form open');
  const other = new Error('Connection failed');
  expect(explain(other, 'attach')).toBe(other);
});
