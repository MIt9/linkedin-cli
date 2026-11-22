import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');

globalThis.getComputedStyle = () => ({ visibility: 'visible' });

function getPageFind(document) {
  const start = source.indexOf('function pageFind(spec) {');
  const end = source.indexOf('\nasync function find(', start);
  const fn = new Function('document', `return (${source.slice(start, end)});`);
  return fn(document);
}

function mockElement(tag, { id = '', className = '', ariaLabel = '', innerText = '', attrs = {}, children = [] } = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    id,
    className,
    innerText,
    value: '',
    disabled: false,
    parentElement: null,
    children: [],
    getAttribute(name) {
      if (name === 'aria-label') return ariaLabel || null;
      if (name === 'role') return attrs.role || null;
      if (name === 'data-test-icon') return attrs['data-test-icon'] || null;
      return attrs[name] || null;
    },
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 20, height: 20 }),
    scrollIntoView: () => {},
    matches(sel) {
      const parts = sel.split(',').map((s) => s.trim().toLowerCase());
      const lowerTag = tag.toLowerCase();
      const lowerAria = ariaLabel.toLowerCase();
      for (const p of parts) {
        if (p === lowerTag) return true;
        if (p === `svg#${id}`) return true;
        if (p.includes('[data-test-icon*="clock"') && (attrs['data-test-icon'] || '').includes('clock')) return true;
        if (p.includes('aria-label*="schedule"') && lowerAria.includes('schedule')) {
          if (p.includes(':not([aria-label*="view"') && lowerAria.includes('view')) continue;
          return true;
        }
        if (p.includes('aria-label*="scheduled"') && lowerAria.includes('scheduled')) return true;
        if (p.includes('aria-label*="clock"') && lowerAria.includes('clock')) return true;
        if (p.includes('aria-label*="later"') && lowerAria.includes('later')) return true;
      }
      return false;
    },
    closest(sel) {
      if (this.matches(sel)) return this;
      return el.parentElement?.closest?.(sel) || null;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const results = [];
      const check = (node) => {
        for (const c of node.children) {
          if (c.matches && c.matches(sel)) results.push(c);
          check(c);
        }
      };
      check(this);
      return results;
    },
  };
  for (const c of children) {
    c.parentElement = el;
    el.children.push(c);
  }
  return el;
}

test('pageFind finds scheduleClock by aria-label', () => {
  const clockBtn = mockElement('button', { ariaLabel: 'Schedule for later' });
  const doc = {
    querySelectorAll: () => [clockBtn],
    querySelector: () => null,
    body: { querySelectorAll: () => [clockBtn] },
  };
  const find = getPageFind(doc);
  const hit = find({ scheduleClock: true });
  expect(hit).not.toBeNull();
  expect(hit.label).toBe('Schedule for later');
});

test('pageFind finds scheduleClock with svg#clock-medium inside button', () => {
  const svg = mockElement('svg', { id: 'clock-medium', attrs: { 'data-test-icon': 'clock-medium' } });
  const clockBtn = mockElement('button', { children: [svg] });
  const doc = {
    querySelectorAll: () => [clockBtn, svg],
    querySelector: () => null,
    body: { querySelectorAll: () => [clockBtn, svg] },
  };
  const find = getPageFind(doc);
  const hit = find({ scheduleClock: true });
  expect(hit).not.toBeNull();
});

test('pageFind finds scheduleClock via fallback next to Post button', () => {
  const clockBtn = mockElement('button', { ariaLabel: '' });
  const postBtn = mockElement('button', { innerText: 'Post' });
  const footer = mockElement('div', { children: [clockBtn, postBtn] });
  const doc = {
    querySelectorAll: () => [footer, clockBtn, postBtn],
    querySelector: () => null,
    body: { querySelectorAll: () => [footer, clockBtn, postBtn] },
  };
  const find = getPageFind(doc);
  const hit = find({ scheduleClock: true });
  expect(hit).not.toBeNull();
});

test('pageFind finds viewScheduled link with digit text (e.g. "3")', () => {
  const viewLink = mockElement('a', { innerText: '3' });
  const doc = {
    querySelectorAll: () => [viewLink],
    querySelector: () => null,
    body: { querySelectorAll: () => [viewLink] },
  };
  const find = getPageFind(doc);
  const hit = find({ viewScheduled: true });
  expect(hit).not.toBeNull();
  expect(hit.label).toBe('3');
});

test('pageFind prefers dedicated scheduleClock over viewScheduled count link', () => {
  const clockBtn = mockElement('button', { ariaLabel: 'Schedule for later' });
  const viewLink = mockElement('a', { innerText: '3', ariaLabel: 'View scheduled posts (3)' });
  const postBtn = mockElement('button', { innerText: 'Post' });
  const footer = mockElement('div', { children: [viewLink, clockBtn, postBtn] });
  const doc = {
    querySelectorAll: () => [footer, viewLink, clockBtn, postBtn],
    querySelector: () => null,
    body: { querySelectorAll: () => [footer, viewLink, clockBtn, postBtn] },
  };
  const find = getPageFind(doc);
  const clockHit = find({ scheduleClock: true });
  expect(clockHit).not.toBeNull();
  expect(clockHit.label).toBe('Schedule for later');
});

test('pageFind falls back to viewScheduled count link when no dedicated clock button exists', () => {
  const viewLink = mockElement('a', { innerText: '3', ariaLabel: 'View scheduled posts (3)' });
  const postBtn = mockElement('button', { innerText: 'Post' });
  const footer = mockElement('div', { children: [viewLink, postBtn] });
  const doc = {
    querySelectorAll: () => [footer, viewLink, postBtn],
    querySelector: () => null,
    body: { querySelectorAll: () => [footer, viewLink, postBtn] },
  };
  const find = getPageFind(doc);
  const clockHit = find({ scheduleClock: true });
  expect(clockHit).not.toBeNull();
  expect(clockHit.label).toBe('View scheduled posts (3)');
  const viewHit = find({ viewScheduled: true });
  expect(viewHit).not.toBeNull();
});

test('openScheduled returns false when 0 scheduled posts and no buttons found', async () => {
  const start = source.indexOf('async function openScheduled(');
  const end = source.indexOf('\nfunction listScheduled(', start);
  const openScheduled = new Function(
    'runStep', 'find', 'waitFor', 'click', 'sleep', 'moveMouse', 'cdp', 'rand',
    `return (${source.slice(start, end)});`
  )(
    async (step, msg, pct, fn) => fn(),
    async (t, spec) => null,
    async (t, spec, timeout) => null,
    async () => {},
    async () => {},
    async () => {},
    async () => {},
    () => 0,
  );
  const target = { tabId: 1 };
  const res = await openScheduled(target);
  expect(res).toBe(false);
});

test('listScheduled returns empty array when openScheduled returns false', async () => {
  const start = source.indexOf('function listScheduled(');
  const end = source.indexOf('\n// `when` must be', start);
  const listScheduled = new Function(
    'inComposer', 'openScheduled', 'runStep', 'find', 'click', 'waitFor', 'currentAction',
    `return (${source.slice(start, end)});`
  )(
    async (fn) => fn({ tabId: 1 }),
    async () => false,
    async (step, msg, pct, fn) => fn(),
    async () => [],
    async () => {},
    async () => {},
    { timings: {} },
  );
  const res = await listScheduled();
  expect(res).toEqual([]);
});
