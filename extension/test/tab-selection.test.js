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

test('botTab reuses an existing LinkedIn tab before creating a new window', async () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function findExistingLinkedinTab()');
  const end = source.indexOf('\nasync function linkedinTab()', start);
  let updatedTab = null, loadedUrl = null, newBotTabCalled = false;
  const chrome = {
    storage: { local: { get: async () => ({}) } },
    tabs: {
      query: async () => [{ id: 42, url: 'https://www.linkedin.com/feed/', active: true }],
      update: async (id, props) => { updatedTab = { id, ...props }; },
    },
  };
  const fn = new Function('selectedTab', 'chrome', 'groupTabs', 'isLinkedin', 'loadUrl', 'newBotTab', 'addToGroup', 'waitTabLoaded', `
    ${source.slice(start, end)}
    return botTab('https://www.linkedin.com/feed/');
  `);
  const resultId = await fn(
    async () => null,
    chrome,
    async () => [],
    (url) => url?.startsWith('https://www.linkedin.com/'),
    async (id, url) => { loadedUrl = { id, url }; },
    async () => { newBotTabCalled = true; return { id: 99 }; },
    async () => {},
    async () => {},
  );
  expect(resultId).toBe(42);
  expect(updatedTab).toEqual({ id: 42, active: true });
  expect(loadedUrl).toEqual({ id: 42, url: 'https://www.linkedin.com/feed/' });
  expect(newBotTabCalled).toBe(false);
});
