import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

function loadPageFind() {
  const source = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
  const start = source.indexOf('function pageFind(spec) {');
  const end = source.indexOf('\nasync function find(', start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return new Function('document', 'location', `return (${source.slice(start, end)});`);
}

const LOC = { href: 'https://www.linkedin.com/' };

const makeEl = ({ tagName = 'DIV', innerText = '', attrs = {}, children = [], parent = null } = {}) => {
  const el = {
    tagName,
    innerText,
    childElementCount: children.length,
    children,
    parentElement: parent,
    offsetWidth: 100,
    offsetHeight: 20,
    getAttribute: (k) => attrs[k] ?? null,
    matches: () => false,
    closest: () => null,
    contains: (other) => el === other || children.some((c) => c.contains(other)),
    querySelector: (sel) => el.querySelectorAll(sel)[0] || null,
    querySelectorAll: (sel) => {
      const out = [];
      const walk = (node) => {
        for (const c of node.children || []) {
          if (sel.includes('a[href*="/analytics/post-summary/"]') && c.tagName === 'A' && String(c.attrs?.href || '').includes('/analytics/post-summary/')) out.push(c);
          else if (sel === '[data-testid=expandable-text-box]' && c.attrs?.['data-testid'] === 'expandable-text-box') out.push(c);
          else if (sel === 'a, button, span' && ['A', 'BUTTON', 'SPAN'].includes(c.tagName)) out.push(c);
          else if (sel === 'button' && c.tagName === 'BUTTON') out.push(c);
          else if (sel === 'a' && c.tagName === 'A') out.push(c);
          walk(c);
        }
      };
      walk(el);
      return out;
    },
    attrs,
  };
  for (const c of children) c.parentElement = el;
  return el;
};

describe('post analytics & impressions extraction', () => {
  test('pageFind({ postAnalytics: true }) parses all metrics and link visits', () => {
    const pageFind = loadPageFind();
    const main = makeEl({
      innerText: [
        'Discovery',
        '5,529',
        'Impressions',
        'Profile activity',
        '65',
        'Profile viewers from this post',
        '1',
        'Followers gained from this post',
        'Engagement',
        '53',
        'Social engagements',
        'Reactions',
        '40',
        'Comments',
        '10',
        'Reposts',
        '0',
        'Saves',
        '3',
        'Sends on LinkedIn',
        '0',
        '17',
        'Link engagements',
        'Visits to links from this post',
        'https://silpo.ua/',
        '17',
        'Premium',
      ].join('\n'),
    });
    const doc = { querySelectorAll: () => [], querySelector: () => main, body: main };
    const find = pageFind(doc, LOC);
    expect(find({ postAnalytics: true })).toEqual({
      impressions: 5529,
      membersReached: null,
      profileViewers: 65,
      followersGained: 1,
      socialEngagements: 53,
      reactions: 40,
      comments: 10,
      reposts: 0,
      saves: 3,
      sends: 0,
      linkEngagements: 17,
      links: [{ url: 'https://silpo.ua/', visits: 17 }],
    });
  });

  test('pageFind({ postAnalytics: true }) returns null while loading and error when unavailable', () => {
    const pageFind = loadPageFind();
    const main = makeEl({ innerText: 'Post analytics\nLoading...' });
    const doc = { querySelectorAll: () => [], querySelector: () => main, body: main };
    const find = pageFind(doc, LOC);
    expect(find({ postAnalytics: true })).toBeNull();

    main.innerText = 'Post analytics\nAnalytics are not available for this post.';
    expect(find({ postAnalytics: true })).toEqual({
      error: 'Post analytics unavailable (post may be deleted, not yours, or restricted)',
    });
  });

  test('pageFind({ posts: true }) extracts impressions from analytics link and ignores body text', () => {
    const pageFind = loadPageFind();
    const menuBtn = makeEl({ tagName: 'BUTTON', attrs: { 'aria-label': 'Open control menu for post by Dmytro Bilukha' } });
    const bodyBox = makeEl({
      tagName: 'DIV',
      innerText: 'My previous post had 99999 impressions.',
      attrs: { 'data-testid': 'expandable-text-box' },
      children: [makeEl({ tagName: 'SPAN', innerText: '99999 impressions' })],
    });
    const reactBtn = makeEl({ tagName: 'BUTTON', innerText: '40', attrs: { 'aria-label': 'Reaction button state: 40' } });
    const commentBtn = makeEl({ tagName: 'BUTTON', innerText: '10', attrs: { 'aria-label': 'Comment' } });
    const analyticsLink = makeEl({
      tagName: 'A',
      innerText: '5,529 impressions\nView analytics',
      attrs: { href: 'https://www.linkedin.com/analytics/post-summary/urn:li:activity:7530910824513564672/' },
    });
    analyticsLink.href = analyticsLink.attrs.href;
    const card = makeEl({
      tagName: 'DIV',
      attrs: { 'data-urn': 'urn:li:activity:7530910824513564672' },
      children: [menuBtn, bodyBox, reactBtn, commentBtn, analyticsLink],
    });
    const main = makeEl({ tagName: 'MAIN', children: [card] });
    const all = [main, card, menuBtn, bodyBox, reactBtn, commentBtn, analyticsLink];
    const doc = {
      querySelectorAll: () => all,
      querySelector: (sel) => (sel === 'main' ? main : null),
      body: main,
    };
    const find = pageFind(doc, LOC);
    const posts = find({ posts: true });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      url: 'https://www.linkedin.com/feed/update/urn:li:activity:7530910824513564672/',
      author: 'Dmytro Bilukha',
      reactions: 40,
      comments: 10,
      impressions: 5529,
    });
  });

  test('pageFind({ posts: true }) returns impressions: null when absent and parses K/M suffixes', () => {
    const pageFind = loadPageFind();
    const menuBtn = makeEl({ tagName: 'BUTTON', attrs: { 'aria-label': 'Open control menu for post by Other Author' } });
    const bodyBox = makeEl({ tagName: 'DIV', innerText: 'Hello world', attrs: { 'data-testid': 'expandable-text-box' } });
    const cardNoImp = makeEl({
      tagName: 'DIV',
      attrs: { 'data-urn': 'urn:li:activity:1111111111111111111' },
      children: [menuBtn, bodyBox],
    });

    const menuBtn2 = makeEl({ tagName: 'BUTTON', attrs: { 'aria-label': 'Open control menu for post by Dmytro Bilukha' } });
    const bodyBox2 = makeEl({ tagName: 'DIV', innerText: 'Second post', attrs: { 'data-testid': 'expandable-text-box' } });
    const impSpan = makeEl({ tagName: 'SPAN', innerText: '12.4K impressions' });
    const cardK = makeEl({
      tagName: 'DIV',
      attrs: { 'data-urn': 'urn:li:activity:2222222222222222222' },
      children: [menuBtn2, bodyBox2, impSpan],
    });

    const main = makeEl({ tagName: 'MAIN', children: [cardNoImp, cardK] });
    const all = [main, cardNoImp, menuBtn, bodyBox, cardK, menuBtn2, bodyBox2, impSpan];
    const doc = {
      querySelectorAll: () => all,
      querySelector: (sel) => (sel === 'main' ? main : null),
      body: main,
    };
    const posts = pageFind(doc, LOC)({ posts: true });
    expect(posts).toHaveLength(2);
    expect(posts[0].impressions).toBeNull();
    expect(posts[1].impressions).toBe(12400);
  });
});
