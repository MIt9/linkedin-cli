import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');

test('unread-only scanning continues past already-read conversations', async () => {
  const start = source.indexOf('async function loadConversations(');
  const end = source.indexOf('\nfunction listConversations(', start);
  const pages = [
    { items: [{ name: 'Read', time: 'today', unread: false }], wheel: {} },
    { items: [{ name: 'Unread', time: 'yesterday', unread: true }], wheel: {} },
  ];
  let page = 0;
  const load = new Function('waitFor', 'find', 'wheel', 'rand', `return (${source.slice(start, end)});`)(
    async () => pages[page], async () => pages[page], async () => { page++; }, () => 500,
  );
  const items = await load({}, 1, true);
  expect(items.filter((item) => item.unread).map((item) => item.name)).toEqual(['Unread']);
  expect(page).toBe(1);
});

test('opening a conversation scans virtualized pages with equal item counts', async () => {
  const start = source.indexOf('async function openChat(');
  const end = source.indexOf('\nconst chatUrl', start);
  const pages = [
    [{ name: 'First', time: 'today' }],
    [{ name: 'Second', time: 'yesterday' }],
    [{ name: 'Target', time: 'earlier' }],
  ];
  let page = 0, clicked = false;
  const open = new Function('find', 'waitFor', 'wheel', 'rand', 'click', 'sleep', `return (${source.slice(start, end)});`)(
    async (_target, spec) => spec.chat ? { title: 'Target' } : page === 2 ? { x: 1 } : null,
    async () => ({ items: pages[page], wheel: {} }),
    async () => { page++; }, () => 500, async () => { clicked = true; }, async () => {},
  );
  expect((await open({}, { name: 'Target' })).title).toBe('Target');
  expect(clicked).toBe(true);
  expect(page).toBe(2);
});
