import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('tracker recognizes both LinkedIn empty states without treating loading as empty', () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('function pageFind(spec) {');
  const end = source.indexOf('\nasync function find(', start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const pageFind = new Function('document', `return (${source.slice(start, end)});`);
  const main = { innerText: '', querySelectorAll: () => [] };
  const document = { querySelectorAll: () => [], querySelector: () => main, body: main };
  const find = pageFind(document);
  for (const text of ['No jobs here', 'No matches']) {
    main.innerText = text;
    expect(find({ tracker: true })).toEqual([]);
  }
  main.innerText = 'Loading jobs';
  expect(find({ tracker: true })).toBeNull();
});
