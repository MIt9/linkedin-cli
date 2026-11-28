import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('profile top card excludes nested sections and Premium recommendations', () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('function pageFind(spec) {');
  const end = source.indexOf('\nasync function find(', start);
  const heading = { innerText: 'Person' };
  const button = (label) => ({ innerText: label, getAttribute: () => null, getBoundingClientRect: () => ({ width: 10, height: 10 }) });
  const connect = button('Connect'), follow = button('Follow recommendation');
  const section = (title, text, actions = []) => ({
    innerText: `${title}\n${text}`,
    querySelector: () => ({ innerText: title }),
    querySelectorAll: (selector) => selector === 'button,a,[role=button]' ? actions : [],
    contains: (node) => actions.includes(node),
  });
  const about = section('About', 'Biography');
  const recommendations = section('Explore Premium profiles', 'Another person', [follow]);
  const top = {
    innerText: `Person\nHeadline\n${about.innerText}\n${recommendations.innerText}`,
    querySelector: () => heading,
    querySelectorAll: (selector) => selector === 'section' ? [about, recommendations] : selector === 'button,a,[role=button]' ? [connect, follow] : [],
  };
  const main = { querySelectorAll: () => [top, about, recommendations] };
  const document = { querySelectorAll: () => [], querySelector: () => main, body: main };
  const find = new Function('document', 'getComputedStyle', `return (${source.slice(start, end)});`)(document, () => ({ visibility: 'visible' }));
  const premium = find({ profile: true, accountMode: 'premium' });
  expect(premium.top).toEqual(['Person', 'Headline']);
  expect(premium.actions).toEqual(['Connect']);
  expect(premium.sections.About).toEqual(['Biography']);
  expect(premium.sections['Explore Premium profiles']).toBeUndefined();
  expect(find({ profile: true, accountMode: 'standard' }).sections['Explore Premium profiles']).toEqual(['Another person']);
});

test('pageFind({ label }) prioritizes elements inside main over sticky header duplicates', () => {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('function pageFind(spec) {');
  const end = source.indexOf('\nasync function find(', start);
  const mkBtn = (label, x, y) => ({
    tagName: 'BUTTON',
    innerText: label,
    matches: (s) => s.includes('button'),
    getAttribute: () => null,
    getBoundingClientRect: () => ({ left: x, top: y, right: x + 80, bottom: y + 30, width: 80, height: 30 }),
    scrollIntoView: () => {},
    contains: (n) => n === this,
  });
  const mainBtn = mkBtn('Easy Apply', 200, 300);
  const stickyBtn = mkBtn('Easy Apply', 200, 10);
  const main = { contains: (el) => el === mainBtn };
  const document = {
    querySelector: (s) => s === 'main' ? main : null,
    querySelectorAll: () => [mainBtn, stickyBtn],
  };
  const find = new Function('document', 'getComputedStyle', `return (${source.slice(start, end)});`)(document, () => ({ visibility: 'visible' }));
  expect(find({ label: 'Easy Apply' })).toMatchObject({ x: 240, y: 315 });
});
