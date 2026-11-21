import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('the bot group is preferred when its stored window id was lost', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function linkedinTab()');
  const end = source.indexOf('\n// ---------- Posting', start);
  let fallbackQueries = 0;
  const chrome = {
    storage: { local: { get: async () => ({}) } },
    tabs: { query: async () => { fallbackQueries++; return [{ id: 3, url: 'https://www.linkedin.com/in/other/' }]; } },
  };
  const linkedinTab = new Function('selectedTab', 'chrome', 'groupTabs', 'isLinkedin', 'attach', `return (${source.slice(start, end)});`)(
    async () => null, chrome,
    async () => [{ id: 7, url: 'https://www.linkedin.com/jobs/view/123456/', active: true }],
    (url) => url?.startsWith('https://www.linkedin.com/'), async (id) => ({ tabId: id }),
  );
  expect(await linkedinTab()).toEqual({ tabId: 7 });
  expect(fallbackQueries).toBe(0);
});
