// Easy Apply, PREPARE ONLY. Classic script (importScripts in the service worker, new Function in node tests).
// HARD RULE: nothing in here may click "Submit application". Three layers enforce it:
//   1. pageApply never returns coordinates for the submit button (only `submit: true|false`), so there is nothing to click;
//   2. the only click the walker can make is driver.clickNav('next'|'review'), whose label is checked against SUBMIT_RE;
//   3. extension/test/apply.test.js asserts both with a fake driver.
const SUBMIT_RE = /submit\s+application/i;

function guardLabel(label) {
  if (SUBMIT_RE.test(String(label || ''))) throw new Error('Refusing to click the final Submit button: the user submits themselves');
  return label;
}

// Runs inside the LinkedIn page (stringified), so it must be self-contained.
// op: {read:true} | {open:true} | {fill:{key, value}} (key = label substring; value string or boolean) | {resume:name}
function pageApply(op) {
  const SUBMIT_RE = /submit\s+application/i; // the page realm has no access to the outer const
  const dlg = [...document.querySelectorAll('[role=dialog], .artdeco-modal')].find((d) => /apply to|easy apply|contact info|resume/i.test(d.innerText || ''));
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const txt = (el) => (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
  if (op.open) {
    const b = [...document.querySelectorAll('main button, main a')].find((x) => vis(x) && /^easy apply/i.test(txt(x)) && !SUBMIT_RE.test(txt(x)));
    if (!b) return { error: 'Easy Apply button not found (external Apply, or already applied?)' };
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  }
  if (!dlg) return { error: 'No Easy Apply dialog is open' };
  const labelOf = (el) => {
    const byFor = el.id && dlg.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    const fs = el.closest('fieldset');
    return txt(byFor) || el.getAttribute('aria-label') || txt(el.closest('label')) || txt(fs?.querySelector('legend')) || '';
  };
  const required = (el) => el.required || el.getAttribute('aria-required') === 'true' || /\brequired\b|\*/.test(labelOf(el) + ' ' + txt(el.closest('fieldset')?.querySelector('legend')));
  const ctl = [...dlg.querySelectorAll('input,select,textarea')].filter((e) => !['hidden', 'file', 'submit', 'button'].includes(e.type) && (vis(e) || e.type === 'radio' || e.type === 'checkbox'));
  const isResume = (e) => e.type === 'radio' && /\.(pdf|docx?|rtf|txt)\b/i.test(labelOf(e) + ' ' + txt(e.closest('div')));
  const resumes = ctl.filter(isResume).map((e) => {
    const lines = (e.closest('[class*=document], [class*=resume], li, div')?.innerText || labelOf(e)).split('\n').map((l) => l.trim()).filter(Boolean);
    const name = lines.find((l) => /\.(pdf|docx?|rtf|txt)\b/i.test(l)) || labelOf(e);
    const date = lines.find((l) => l !== name && /(uploaded|last used|used|\b\d{4}\b|ago)/i.test(l)) || null;
    return { name, date, selected: e.checked, el: e };
  });
  const follow = ctl.find((e) => e.type === 'checkbox' && /^follow\b/i.test(labelOf(e)));
  const fieldEls = ctl.filter((e) => !isResume(e) && e !== follow);
  const groups = new Map(); // radios belong to one question by name
  const fields = [];
  for (const e of fieldEls) {
    if (e.type === 'radio') {
      const g = groups.get(e.name) || { el: e, label: txt(e.closest('fieldset')?.querySelector('legend')) || labelOf(e), type: 'radio', options: [], req: required(e) };
      if (!groups.has(e.name)) { groups.set(e.name, g); fields.push(g); }
      g.options.push({ text: labelOf(e) || e.value, checked: e.checked, el: e });
      continue;
    }
    fields.push({ el: e, label: labelOf(e), type: e.tagName === 'SELECT' ? 'select' : e.type === 'checkbox' ? 'checkbox' : e.tagName === 'TEXTAREA' ? 'textarea' : 'text', req: required(e) });
  }
  const valueOf = (f) => f.type === 'radio' ? (f.options.find((o) => o.checked)?.text ?? '')
    : f.type === 'checkbox' ? (f.el.checked ? 'checked' : '')
      : f.type === 'select' ? (/^select an option$|^select$/i.test(txt(f.el.selectedOptions[0])) ? '' : txt(f.el.selectedOptions[0])) : f.el.value;
  const setNative = (el, v) => {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const pick = (f, v) => {
    if (f.type === 'radio') { const o = f.options.find((x) => x.text.toLowerCase() === String(v).toLowerCase()) || f.options.find((x) => x.text.toLowerCase().includes(String(v).toLowerCase())); if (!o) return false; if (!o.checked) o.el.click(); return true; }
    if (f.type === 'checkbox') { const want = !/^(false|no|0|off|unchecked)$/i.test(String(v)); if (f.el.checked !== want) f.el.click(); return true; }
    if (f.type === 'select') {
      const o = [...f.el.options].find((x) => txt(x).toLowerCase() === String(v).toLowerCase()) || [...f.el.options].find((x) => txt(x).toLowerCase().includes(String(v).toLowerCase()));
      if (!o) return false;
      f.el.value = o.value; f.el.dispatchEvent(new Event('change', { bubbles: true })); return true;
    }
    setNative(f.el, String(v)); return true;
  };
  if (op.fill) {
    const k = String(op.fill.key).toLowerCase();
    const f = fields.find((x) => x.label.toLowerCase().includes(k));
    return f ? { ok: pick(f, op.fill.value), label: f.label } : { ok: false, label: null };
  }
  if (op.resume) {
    const k = String(op.resume).toLowerCase();
    const r = resumes.find((x) => x.name.toLowerCase().includes(k) || (x.date || '').toLowerCase().includes(k));
    if (!r) return { ok: false };
    if (!r.selected) r.el.click();
    return { ok: true, name: r.name };
  }
  if (op.follow !== undefined) {
    if (!follow) return { ok: false };
    if (follow.checked !== op.follow) follow.click();
    return { ok: true };
  }
  const btns = [...dlg.querySelectorAll('button')].filter(vis);
  const lab = (b) => txt(b) || b.getAttribute('aria-label') || '';
  const nav = (re) => { const b = btns.find((x) => re.test(lab(x)) && !SUBMIT_RE.test(lab(x))); if (!b) return null; const r = b.getBoundingClientRect(); return { label: lab(b), x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; };
  const sel = resumes.find((r) => r.selected);
  return {
    title: txt(dlg.querySelector('h2, h3')),
    progress: dlg.querySelector('progress, [role=progressbar]')?.getAttribute('aria-valuenow') ?? (txt(dlg).match(/(\d+)%/) || [])[1] ?? null,
    fields: fields.map((f) => ({ label: f.label, type: f.type, value: valueOf(f), required: !!f.req, empty: valueOf(f) === '', ...(f.options ? { options: f.options.map((o) => o.text) } : {}) })),
    resumes: resumes.map(({ name, date, selected }) => ({ name, date, selected })),
    resume: sel ? { name: sel.name, date: sel.date } : null,
    follow: follow ? { label: labelOf(follow), checked: follow.checked } : null,
    // submit is a boolean on purpose: no coordinates, so no caller can click it.
    buttons: { next: nav(/^(next|continue)\b/i), review: nav(/^review\b/i), submit: btns.some((b) => SUBMIT_RE.test(lab(b))) },
  };
}

const toView = (s, extra) => {
  const emptyRequired = s.fields.filter((f) => f.required && f.empty).map((f) => f.label);
  const noResume = s.resumes.length > 0 && !s.resume;
  return {
    step: s.title, progress: s.progress, fields: s.fields, resumes: s.resumes, resume: s.resume, follow: s.follow,
    empty: s.fields.filter((f) => f.empty).map((f) => f.label), emptyRequired, noResumeSelected: noResume,
    hasNext: !!(s.buttons.next || s.buttons.review), submitButtonPresent: s.buttons.submit,
    readyToSubmit: s.buttons.submit && !emptyRequired.length && !noResume, submitted: false, ...extra,
  };
};

// driver: { state(), fill(key, value) -> {ok}, resume(name) -> {ok}, follow(bool), clickNav(btn), settle() }.
// Walks Next/Review until the submit button shows up (or a step has unanswerable required fields), then STOPS.
async function walkApply(d, { resume, phone, follow, answers = [], maxSteps = 12 } = {}) {
  const applied = [], unmatched = [], clicked = [];
  const asks = [...(phone ? [['phone', phone]] : []), ...answers.map((a) => { const i = a.indexOf('='); return [a.slice(0, i), a.slice(i + 1)]; })];
  const done = new Set();
  for (let step = 0; step < maxSteps; step++) {
    if (resume && !done.has('resume')) { const r = await d.resume(resume); if (r.ok) { done.add('resume'); applied.push(`resume=${r.name}`); } }
    if (follow === false && !done.has('follow')) { const r = await d.follow(false); if (r.ok) { done.add('follow'); applied.push('follow=off'); } }
    for (const [k, v] of asks) {
      if (done.has(k)) continue;
      const r = await d.fill(k, v);
      if (r.ok) { done.add(k); applied.push(`${r.label}=${v}`); }
    }
    await d.settle();
    const s = await d.state();
    const next = s.buttons.next || s.buttons.review;
    const blocked = s.fields.some((f) => f.required && f.empty);
    if (s.buttons.submit || !next || blocked) break; // final step reached: never go past it
    clicked.push(guardLabel(next.label));
    await d.clickNav(next);
    await d.settle();
  }
  for (const [k] of asks) if (!done.has(k)) unmatched.push(k);
  for (const [name, k] of [['resume', resume], ['follow', follow === false]]) if (k && !done.has(name)) unmatched.push(name);
  return toView(await d.state(), { applied, unmatched, clicked });
}

if (typeof module !== 'undefined') module.exports = { SUBMIT_RE, guardLabel, walkApply, toView, pageApply };
