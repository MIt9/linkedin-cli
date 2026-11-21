import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('actionable filter scans beyond unrelated notifications', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf("const ACTIONABLE = new Set(");
  const end = source.indexOf('\n// ---------- Invitations', start);
  let page = 0;
  const pages = [
    [{ text: 'View', time: 'today', kind: 'view' }],
    [{ text: 'Comment', time: 'yesterday', kind: 'comment' }],
  ];
  const list = new Function('inTab', 'find', 'wheel', 'rand', `${source.slice(start, end)}; return listNotifications;`)(
    async (_url, fn) => fn({}), async () => pages[page], async () => { page++; }, () => 500,
  );
  expect(await list({ actionableOnly: true, limit: 1 })).toEqual(pages[1]);
  expect(page).toBe(1);
});
