// The "never click Submit" guarantee. Fake driver = a LinkedIn Easy Apply dialog with a few steps.
import test from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const m = { exports: {} };
new Function('module', readFileSync(new URL('../apply.js', import.meta.url), 'utf8'))(m);
const { SUBMIT_RE, guardLabel, walkApply } = m.exports;

const btn = (label) => ({ label, x: 1, y: 1, w: 10, h: 10 });
// steps: [{fields, buttons}]; clicking Next/Review advances. `clicks` records every click by label.
function fake(steps) {
  let i = 0;
  const clicks = [];
  const log = [];
  const cur = () => steps[i];
  const d = {
    clicks, log,
    state: async () => ({ title: `Step ${i + 1}`, progress: null, resumes: [{ name: 'cv.pdf', date: 'Nov 1, 2026', selected: false }], resume: null, follow: { label: 'Follow Acme', checked: true }, ...cur() }),
    fill: async (k, v) => { const f = cur().fields.find((x) => x.label.toLowerCase().includes(k.toLowerCase())); if (!f) return { ok: false }; f.value = v; f.empty = false; log.push(`fill ${f.label}=${v}`); return { ok: true, label: f.label }; },
    resume: async () => ({ ok: true, name: 'cv.pdf' }),
    follow: async () => ({ ok: true }),
    clickNav: async (b) => { guardLabel(b.label); clicks.push(b.label); i++; },
    settle: async () => {},
  };
  return d;
}
const field = (label, required = true) => ({ label, type: 'text', value: '', required, empty: true });

test('walks Next -> Review and stops at the submit step without clicking it', async () => {
  const d = fake([
    { fields: [field('Phone number')], buttons: { next: btn('Next'), review: null, submit: false } },
    { fields: [field('Years of experience')], buttons: { next: null, review: btn('Review'), submit: false } },
    { fields: [], buttons: { next: null, review: null, submit: true } },
  ]);
  const r = await walkApply(d, { phone: '+380', answers: ['years of=8'], follow: false });
  assert.deepStrictEqual(d.clicks, ['Next', 'Review']);
  assert.ok(!d.clicks.some((c) => SUBMIT_RE.test(c)));
  assert.strictEqual(r.submitted, false);
  assert.strictEqual(r.submitButtonPresent, true);
  assert.strictEqual(r.readyToSubmit, false); // no resume is selected in this fake
});

test('lists what it could not answer and does not advance past a blocked required step', async () => {
  const d = fake([{ fields: [field('Why us?')], buttons: { next: btn('Next'), review: null, submit: false } }]);
  const r = await walkApply(d, { answers: ['salary=5000'] });
  assert.deepStrictEqual(d.clicks, []);
  assert.deepStrictEqual(r.emptyRequired, ['Why us?']);
  assert.deepStrictEqual(r.unmatched, ['salary']);
  assert.strictEqual(r.readyToSubmit, false);
});

test('a nav button that is really Submit is refused, never clicked', async () => {
  const d = fake([{ fields: [], buttons: { next: btn('Submit application'), review: null, submit: false } }]);
  await assert.rejects(walkApply(d, {}), /Refusing to click the final Submit/);
  assert.deepStrictEqual(d.clicks, []);
});

test('guardLabel blocks every spelling of submit', () => {
  for (const l of ['Submit application', 'submit  Application', 'Submit application to Acme']) assert.throws(() => guardLabel(l));
  for (const l of ['Next', 'Review', 'Continue']) assert.strictEqual(guardLabel(l), l);
});

test('source: submit button is only ever reported as a boolean (no coordinates, nothing to click)', () => {
  const src = readFileSync(new URL('../apply.js', import.meta.url), 'utf8');
  assert.match(src, /submit: btns\.some\(/);
  assert.ok(!/nav\(\s*\/[^)]*submit/i.test(src), 'nav() must not be built from a submit regex');
  assert.ok(!/clickNav\(\s*['"]submit/i.test(src));
});
