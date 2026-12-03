// LinkedIn CLI Bridge — service worker.
// Talks to the local CLI service over WebSocket and drives LinkedIn through
// chrome.debugger (CDP), so every click/keystroke is a trusted browser input event.

importScripts('protocol.js', 'apply.js');
const FEED_URL = 'https://www.linkedin.com/feed/';

// ---------- WebSocket link to CLI service ----------

let ws = null;

// Must equal the CLI package.json "version"; bump both together on every change.
const VERSION = chrome.runtime.getManifest().version;

let connecting = false;

// Port is read on every attempt, so a changed `cli_port` applies on the next (re)connect.
async function connect() {
  if (connecting || (ws && ws.readyState <= WebSocket.OPEN)) return;
  connecting = true;
  let url;
  try {
    url = wsUrl((await chrome.storage.local.get('cli_port')).cli_port);
  } finally {
    connecting = false;
  }
  if (ws && ws.readyState <= WebSocket.OPEN) return;
  const sock = (ws = new WebSocket(url));
  sock.onopen = () => {
    setConnected(true);
    sock.send(JSON.stringify(helloMsg(VERSION, chrome.runtime.id)));
  };
  let blocked = false; // set by reject / incompatible hello: no call is dispatched on this socket
  sock.onmessage = async ({ data }) => {
    const msg = JSON.parse(data);
    if (shouldReload(msg)) return chrome.runtime.reload();
    const fx = onServerMessage(msg, VERSION);
    if (fx.reply) return sock.send(JSON.stringify(fx.reply));
    if (fx.block) blocked = true;
    if (fx.badge || fx.set || fx.remove) {
      if ('block' in fx) mismatch = true;
      else if (msg.type === 'hello') mismatch = false;
      if (fx.set) await chrome.storage.local.set(fx.set);
      if (fx.remove) await chrome.storage.local.remove(fx.remove);
      setBadge(mismatch ? '!' : 'on');
      return;
    }
    if (blocked) return sock.send(JSON.stringify({ id: msg.id, error: 'version_mismatch' }));
    currentAction = {
      id: msg.id,
      jobId: typeof msg.jobId === 'number' ? msg.jobId : (typeof msg.id === 'number' ? msg.id : undefined),
      tool: msg.tool,
      accountMode: msg.args?.__accountMode === 'premium' ? 'premium' : 'standard',
      timings: {},
    };
    const logId = await logStart(msg.tool, msg.args || {});
    try {
      const handler = handlers[msg.tool];
      if (!handler) throw new Error(`Unknown tool: ${msg.tool}`);
      const result = await handler(msg.args || {});
      const timings = { ...(currentAction?.timings || {}) };
      if (result && typeof result === 'object' && !Array.isArray(result) && !result.timings) {
        result.timings = timings;
      }
      await logEnd(logId, { status: 'ok', result: summarizeResult(result) });
      sock.send(JSON.stringify({ id: msg.id, result, timings }));
    } catch (e) {
      const reply = errorReply(msg.id, e);
      if (currentAction?.timings && Object.keys(currentAction.timings).length) {
        reply.timings = { ...currentAction.timings };
      }
      await logEnd(logId, { status: 'error', error: reply.error });
      sock.send(JSON.stringify(reply));
    } finally {
      currentAction = null;
    }
  };
  sock.onclose = () => {
    if (ws === sock) ws = null;
    setConnected(false);
  };
}

// ---------- Status + history (shown in popup) ----------

const HISTORY_MAX = 100;

// A version mismatch (reject, or incompatible hello) keeps the '!' badge and server version across disconnects
// until a compatible hello clears cli_rejected.
let mismatch = false;
chrome.storage.local.get('cli_rejected').then(({ cli_rejected }) => { mismatch = !!cli_rejected; if (mismatch) setBadge('!'); });

function setBadge(text) {
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: text === '!' ? '#d93025' : text === 'on' ? '#1e8e3e' : '#9aa0a6' });
}

function setConnected(on) {
  chrome.storage.local.set({ cli_connected: on, cli_connectedChangedAt: Date.now(), ...(on || mismatch ? {} : { cli_serverVersion: null }) });
  setBadge(mismatch ? '!' : on ? 'on' : 'off');
}

// History writes are read-modify-write; serialize them so parallel tools don't drop entries.
let historyChain = Promise.resolve();
function mutateHistory(fn) {
  historyChain = historyChain.then(async () => {
    const { cli_history: history = [] } = await chrome.storage.local.get('cli_history');
    await chrome.storage.local.set({ cli_history: fn(history).slice(0, HISTORY_MAX) });
  }).catch(() => {});
  return historyChain;
}

function summarizeArgs(a) {
  const parts = [];
  if (a.text) parts.push(a.text.replace(/\s+/g, ' ').slice(0, 80));
  if (a.media?.length) parts.push(`${a.media.length} media`);
  if (a.at) parts.push(`at ${a.at}`);
  if (a.when) parts.push(a.when);
  if (a.label) parts.push(`"${[].concat(a.label).join('|')}"`);
  for (const k of ['keywords', 'title', 'company', 'profile', 'name', 'post']) if (a[k]) parts.push(a[k]);
  if (a.page > 1) parts.push(`page ${a.page}`);
  if (a.note) parts.push(`note: ${a.note.slice(0, 60)}`);
  return parts.join(' · ');
}

function summarizeResult(r) {
  if (Array.isArray(r)) return `${r.length} items`;
  if (r?.results && 'withdrawn' in r) return `withdrawn ${r.withdrawn}/${r.results.length}`;
  if (r?.results) return `${r.results.length} people`;
  if (r?.status) return `${r.status}: ${r.name || r.to || r.profile || r.id || ''}${r.noteSent ? ' (with note)' : ''}`;
  if (r?.messages) return `${r.messages.length} messages`;
  if (r?.threads) return `${r.threads.length} threads`;
  if (r?.sections) return `profile: ${r.name}`;
  if (r?.scheduledFor) return `scheduled for ${r.scheduledFor}`;
  if (r?.postedAt) return 'posted';
  if (r?.deleted) return `deleted ${r.deleted}`;
  return '';
}

async function logStart(tool, args) {
  const id = crypto.randomUUID();
  await mutateHistory((h) => [{ id, tool, summary: summarizeArgs(args), startedAt: Date.now(), status: 'running' }, ...h]);
  return id;
}

function logEnd(id, patch) {
  return mutateHistory((h) => h.map((e) => (e.id === id ? { ...e, ...patch, endedAt: Date.now() } : e)));
}

// A service worker restart kills in-flight work.
mutateHistory((h) => h.map((e) => (e.status === 'running' ? { ...e, status: 'error', error: 'Interrupted (extension restarted)' } : e)));

// ---------- Progress and Benchmarks ----------

let currentAction = null; // { id, jobId, tool, timings: {} }

function reportProgress(step, percent, message) {
  if (!currentAction || !ws || ws.readyState !== WebSocket.OPEN) return;
  const id = currentAction.jobId ?? currentAction.id;
  try {
    ws.send(JSON.stringify(progressMsg(id, step, percent, message)));
  } catch {}
}

async function runStep(name, message, percent, fn) {
  if (message) reportProgress(name, percent, message);
  const t0 = Date.now();
  try {
    return await fn();
  } finally {
    if (currentAction) {
      currentAction.timings[`${name}_ms`] = Date.now() - t0;
    }
  }
}

// ---------- CDP helpers ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min, max) => sleep(min + Math.random() * (max - min));
const debuggerError = (e, operation) => {
  const message = String(e?.message || e);
  if (/Cannot access a chrome-extension:\/\/ URL of different extension/i.test(message)) {
    return new Error(`Chrome denied debugger ${operation}: ${message}. Another extension's page or frame may be present in this tab. Leave the form open; check other extensions' access to LinkedIn and retry only after reviewing the draft.`);
  }
  return e;
};
const isExtensionAccessError = (e) => /Cannot access a chrome-extension:\/\/ URL of different extension/i.test(String(e?.message || e));
const cdp = async (target, method, params) => {
  try { return await chrome.debugger.sendCommand(target, method, params); }
  catch (e) { throw debuggerError(e, method); }
};

// The debugger stays attached between calls; after a tab closes or the user presses Cancel on the
// infobar, onDetach drops it and the next attach() re-attaches.
const attached = new Set();
chrome.debugger.onDetach.addListener(({ tabId }) => attached.delete(tabId));

async function attach(tabId) {
  if (attached.has(tabId)) return { tabId };
  try { await chrome.debugger.attach({ tabId }, '1.3'); }
  catch (e) { throw debuggerError(e, 'attach'); }
  attached.add(tabId);
  return { tabId };
}

function nextEvent(target, method, timeout) {
  return new Promise((resolve, reject) => {
    const on = (src, m, params) => {
      if (src.tabId === target.tabId && m === method) { done(); resolve(params); }
    };
    const timer = setTimeout(() => { done(); reject(new Error(`${method} not received`)); }, timeout);
    const done = () => { clearTimeout(timer); chrome.debugger.onEvent.removeListener(on); };
    chrome.debugger.onEvent.addListener(on);
  });
}

// Runs inside the page. Walks the DOM including shadow roots.
// spec: { label: string|string[], exact?: bool } -> buttons/links by aria-label or text
//       { editor: true }                         -> post text editor (ProseMirror role=textbox)
//       { input: 'Date' }                        -> form control of the <label> with that text
//       { selector: 'svg#x' }                    -> nearest clickable ancestor of a CSS match
//       { list: true }                           -> snapshot of visible interactive elements
//       { scheduled: true }                      -> [{ when, text }] from the "Scheduled (N)" list
//       { scheduledMenu: 'Thu, Oct 15, 2026 at 7:45 AM' } -> the "⋯" button of exactly that post
//       { people: true }                         -> people search result cards
//       { profile: true }                        -> { name, top, actions, sections, details } of a profile page
//       { text: true }                           -> cleaned lines of <main> (details pages)
//       { scroll: true }                         -> { atBottom, height } of the page
//       { field: true }                          -> last visible textarea/text input
// Modifiers: dialog: true -> only inside the topmost dialog; first: true -> first match instead of last.
function pageFind(spec) {
  let all = [];
  const walk = (root) => {
    for (const el of root.querySelectorAll('*')) { all.push(el); if (el.shadowRoot) walk(el.shadowRoot); }
  };
  walk(document);
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  };
  const name = (el) => (el.getAttribute('aria-label') || el.innerText || el.value || '').trim();
  const clickable = (el) => el.matches('button,a,[role=button],[role=menuitem],[role=option],[role=tab]');
  const isEditor = (el) => el.getAttribute('contenteditable') === 'true' || el.getAttribute('role') === 'textbox';
  // LinkedIn repeats text in visually-hidden spans, so drop adjacent duplicate lines.
  const lines = (el) => el.innerText.split('\n').map((l) => l.trim()).filter((l, i, a) => l && l !== a[i - 1]);
  const profilePath = (a) => {
    // Malformed hrefs (and SVG <a>, whose href isn't a string) throw in new URL; skip them.
    const m = URL.parse?.(String(a.getAttribute('href') || ''), location.href)?.pathname.match(/^\/in\/[^/]+\/?$/);
    return m && m[0].replace(/\/?$/, '/');
  };

  let dlg = null;
  if (spec.dialog) {
    const dialogs = all.filter((el) => el.matches('[role=dialog],[role=alertdialog],dialog,.artdeco-modal') && visible(el));
    const modalDialogs = dialogs.filter((el) => el.matches('.artdeco-modal, [class*="artdeco-modal"]') || !el.closest('.msg-overlay-container, .msg-overlay-bubble-header, [class*="msg-overlay"]'));
    dlg = (modalDialogs.length ? modalDialogs : dialogs).at(-1);
    if (!dlg) return null;
    all = all.filter((el) => dlg.contains(el));
  }

  // Security check / restriction / limit notices. Only dialogs, headings and short (interstitial)
  // pages are scanned, so a post that merely mentions these words doesn't trip it.
  if (spec.danger) {
    const DANGER = /quick security check|let'?s (do a quick|confirm it'?s you)|verify (that )?you'?re (a )?human|unusual activity|restricted your account|account (has been |is )?(temporarily )?restricted|reached the weekly invitation limit|weekly invitation limit|you'?ve reached the limit|sign in to (continue|linkedin)|join linkedin/i;
    // Normal pages carry a hidden 0x0 reCAPTCHA iframe; only a shown challenge counts.
    if (all.some((el) => el.tagName === 'IFRAME' && /captcha|challenge|arkose/i.test(el.src || '') && visible(el)
      && el.getBoundingClientRect().width >= 100 && el.getBoundingClientRect().height >= 50)) return 'captcha challenge';
    const sources = [
      ...all.filter((el) => el.matches('[role=dialog],[role=alertdialog],dialog,h1,h2,[role=alert]') && visible(el)),
      ...(document.body.innerText.length < 3000 ? [document.body] : []),
    ];
    for (const el of sources) {
      const m = (el.innerText || '').match(DANGER);
      if (m) return m[0];
    }
    return null;
  }

  // LinkedIn's "post deleted / not found" page: short page, one of these phrases in main/headings.
  if (spec.postGone) {
    const GONE = /this post (was|has been) (deleted|removed)|post not found|this content isn'?t available|page not found/i;
    const src = document.body.innerText.length < 3000 ? document.body : document.querySelector('main');
    const m = src && (src.innerText || '').match(GONE);
    return m ? m[0] : null;
  }

  if (spec.scroll) {
    const s = document.scrollingElement;
    return { atBottom: s.scrollTop + innerHeight >= s.scrollHeight - 5, height: s.scrollHeight };
  }

  if (spec.text) return lines(dlg || document.querySelector('main') || document.body);

  if (spec.people) {
    // Card = widest ancestor of an action button that holds only that one button; profile = its first /in/ link.
    // Buttons are matched by visible text: aria-labels vary ("Send a message to X", "Invite X to connect"),
    // and mutual-connection links are /in/ links too, so links alone can't delimit cards.
    const main = document.querySelector('main') || document.body;
    const ACTION = /^(Connect|Message|Follow|Following|Pending)$/;
    const actions = all.filter((el) => main.contains(el) && clickable(el) && visible(el) && ACTION.test((el.innerText || '').trim()));
    const count = (el) => actions.filter((b) => el.contains(b)).length;
    const seen = new Set();
    return actions.map((btn) => {
      let card = btn;
      // Stop at the list item, else a single result swallows the whole page (footer included).
      while (card.parentElement && card.parentElement !== main && !card.matches('li,[role=listitem]')
        && count(card.parentElement) === 1) card = card.parentElement;
      const path = [...card.querySelectorAll('a')].map(profilePath).find(Boolean);
      if (!path || seen.has(path)) return null;
      seen.add(path);
      const text = lines(card);
      return {
        name: text[0]?.split('•')[0].trim(),
        profile: `https://www.linkedin.com${path}`,
        action: btn.innerText.trim(),
        lines: text.filter((l) => !ACTION.test(l)),
      };
    }).filter(Boolean);
  }

  if (spec.profile) {
    const main = document.querySelector('main') || document.body;
    const secs = [...main.querySelectorAll('section')]
      .map((s) => ({ s, h: (s.querySelector('h1,h2')?.innerText || '').trim() }))
      .filter((x) => x.h);
    if (!secs.length) return null;
    const top = secs[0];
    // LinkedIn can wrap the entire profile in the first section. Exclude nested
    // content sections from the top card instead of returning every post and action.
    const heading = top.s.querySelector('h1,h2');
    const nested = [...top.s.querySelectorAll('section')].filter((s) =>
      s.querySelector('h1,h2') && !s.contains(heading));
    let topText = top.s.innerText;
    for (const section of nested) {
      const text = section.innerText;
      if (text) topText = topText.replace(text, '');
    }
    const skip = /^(People you may know|You might like|More profiles|People also viewed|Ad Options|Don’t want to see this|Activity|Connected apps)/;
    const sections = {};
    const details = [];
    for (const { s, h } of secs.slice(1)) {
      if (h === top.h || skip.test(h) || (spec.accountMode === 'premium' && /^Explore Premium profiles/i.test(h)) || sections[h]) continue;
      sections[h] = lines(s).slice(1);
      for (const a of s.querySelectorAll('a[href*="/details/"]')) details.push(new URL(a.href).pathname);
    }
    return {
      name: top.h,
      top: topText.split('\n').map((l) => l.trim()).filter((l, i, a) => l && l !== a[i - 1]),
      actions: [...top.s.querySelectorAll('button,a,[role=button]')].filter((el) => !nested.some((s) => s.contains(el)) && visible(el)).map(name).filter(Boolean),
      sections,
      details: [...new Set(details)],
    };
  }

  if (spec.profileAction) {
    // The sticky header repeats Message/Follow/More (hidden under the nav bar), so take the button
    // closest to the visible top-card name heading. Matched by visible text: aria-labels vary.
    const want = spec.profileAction.toLowerCase();
    const main = document.querySelector('main') || document.body;
    const heading = [...main.querySelectorAll('h1,h2')].find(visible);
    let el = null;
    for (let p = heading?.parentElement; p && p !== main.parentElement && !el; p = p.parentElement) {
      el = [...p.querySelectorAll('button,a,[role=button]')]
        .find((b) => visible(b) && [b.innerText, b.getAttribute('aria-label')].some((t) => (t || '').trim().toLowerCase() === want));
    }
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  }

  const center = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  };
  const txt = (root, sel) => (root.querySelector(sel)?.innerText || '').replace(/\s+/g, ' ').trim();
  const textBox = (el) => (el.querySelector('[data-testid=expandable-text-box]')?.innerText || '').trim();
  const timeOf = (el) => ([...el.querySelectorAll('*')]
    .find((e) => e.childElementCount === 0 && /^(now|\d+(s|m|h|d|w|mo|y))\b/.test((e.innerText || '').trim()))?.innerText || '').trim();
  const isComment = (el) => el.id?.startsWith('replaceableComment_urn:li:comment:');

  // Messaging list (/messaging/). { conversations: true } -> items; { conversation: 'Name' } -> click target.
  if (spec.conversations || spec.conversation) {
    // Virtualized list: off-screen items are empty "--occluded" shells.
    const items = all.filter((el) => el.matches('li.msg-conversation-listitem') && visible(el)
      && !el.matches('.msg-conversation-card--occluded') && el.innerText.trim()).map((li) => ({
      li,
      name: txt(li, '.msg-conversation-listitem__participant-names'),
      time: txt(li, 'time'),
      snippet: txt(li, '.msg-conversation-card__message-snippet'),
      unread: /unread/.test(li.className) || !!li.querySelector('[class*="--unread"]'),
    }));
    if (spec.conversations) {
      // Wheel over the list's scroll container: the last rendered item is usually below the fold.
      let box = items.at(-1)?.li;
      while (box && !(box.scrollHeight > box.clientHeight + 5 && /auto|scroll/.test(getComputedStyle(box).overflowY))) {
        box = box.parentElement;
      }
      if (!items.length) return null; // keeps waitFor polling until the list renders
      return { items: items.map(({ li, ...rest }) => rest), wheel: box ? center(box) : null };
    }
    const hits = items.filter((i) => i.name.toLowerCase() === spec.conversation.toLowerCase());
    if (hits.length > 1) return { error: `${hits.length} conversations named "${spec.conversation}"` };
    if (!hits.length) return null;
    const link = hits[0].li.querySelector('.msg-conversation-listitem__link') || hits[0].li;
    link.scrollIntoView({ block: 'center' });
    return center(link);
  }

  // Open chat (full /messaging/ page or the overlay bubble, which lives in a shadow root).
  // Sender/time are printed only on the first message of a group, so carry them forward.
  if (spec.chat) {
    const editors = all.filter((el) => (el.matches('.msg-form__contenteditable')
      || (isEditor(el) && el.closest('.msg-inmail-compose-form-v2, .msg-overlay-conversation-bubble, .msg-conversation-container'))) && visible(el));
    const chatFor = (editor) => {
      const inmail = editor.closest('.msg-inmail-compose-form-v2');
      const boundary = editor.closest('.msg-overlay-conversation-bubble, .msg-conversation-container, main');
      let box = inmail || editor;
      while (!inmail && box && box !== boundary?.parentElement && !box.querySelector?.('.msg-s-message-list')) box = box.parentElement;
      if (box === boundary?.parentElement) box = null;
      if (!box) box = inmail || editor.closest('.msg-overlay-conversation-bubble, .msg-conversation-container, form, div.msg-form') || editor.parentElement;
      let title = inmail ? txt(inmail, '.msg-compose__profile-link') : '';
      for (let p = box, i = 0; p && !title && i < 8; p = p.parentElement, i++) {
        title = txt(p, '.msg-entity-lockup__entity-title, .msg-overlay-bubble-header__title, [data-view-name="msg-overlay-conversation-bubble-header"] h2, button[aria-label*="Remove"] span, h2');
        if (!title) {
          const removeBtn = p.querySelector?.('button[aria-label^="Remove "]');
          if (removeBtn) title = (removeBtn.getAttribute('aria-label') || '').replace(/^Remove\s+/i, '').trim();
        }
      }
      const link = inmail?.querySelector('.msg-compose__profile-link');
      const profile = link ? profilePath(link) : null;
      return { editor, box, inmail: !!inmail, title, profile };
    };
    const chats = editors.map(chatFor);
    const lists = all.filter((el) => el.matches?.('.msg-s-message-list') && visible(el));
    for (const list of lists) {
      const boundary = list.closest('.msg-overlay-conversation-bubble, .msg-conversation-container, main');
      const box = boundary || list.parentElement;
      if (!chats.some((c) => c.box === box || (c.editor && box.contains(c.editor)))) {
        let title = '';
        for (let p = box, i = 0; p && !title && i < 8; p = p.parentElement, i++) {
          title = txt(p, '.msg-entity-lockup__entity-title, .msg-overlay-bubble-header__title, [data-view-name="msg-overlay-conversation-bubble-header"] h2, button[aria-label*="Remove"] span, h2');
          if (!title) {
            const removeBtn = p.querySelector?.('button[aria-label^="Remove "]');
            if (removeBtn) title = (removeBtn.getAttribute('aria-label') || '').replace(/^Remove\s+/i, '').trim();
          }
        }
        if (!title) {
          title = txt(box, '.msg-title-bar__title, .msg-conversation-topbar__title, a.msg-thread__link-to-profile, [data-view-name="msg-conversation-topbar"] a[href*="/in/"]');
        }
        chats.push({ editor: null, box, inmail: false, title, profile: null });
      }
    }
    const normalize = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const byProfile = spec.chatProfile ? chats.filter((c) => c.inmail && c.profile === spec.chatProfile) : [];
    const byName = spec.chatName ? chats.filter((c) => normalize(c.title) === normalize(spec.chatName)
      && (!spec.chatProfile || !c.inmail)) : [];
    let matches = byProfile.length ? byProfile : byName;
    if (matches.length > 1 && matches.some((c) => c.editor)) {
      const withEditor = matches.filter((c) => c.editor);
      if (withEditor.length === 1) matches = withEditor;
    }
    if ((spec.chatName || spec.chatProfile) && matches.length > 1) return { error: 'Several open conversations match this recipient; close the extras and retry' };
    const chat = (spec.chatName || spec.chatProfile) ? matches[0] : chats.at(-1);
    if (!chat) return null;
    const { editor, box, title } = chat;
    const list = box?.querySelector?.('.msg-s-message-list');
    let from = '';
    let date = '';
    let time = '';
    const messages = [];
    if (list) {
      for (const ev of box.querySelectorAll('.msg-s-message-list__event')) {
        date = txt(ev, '.msg-s-message-list__time-heading') || date; // day heading sits inside the event
        from = txt(ev, '.msg-s-message-group__name') || from;
        time = txt(ev, '.msg-s-message-group__timestamp') || time;
        const bodies = [...ev.querySelectorAll('.msg-s-event-listitem__body')].map((b) => b.innerText.trim());
        const text = bodies.join('\n') || (ev.querySelector('.msg-s-event-listitem__attachment-item, img, a[download]') ? '[attachment]' : '');
        if (text) messages.push({ from, date, time, text });
      }
    }
    const send = editor ? [...box.querySelectorAll('button')].find((b) => visible(b) && /^send$/i.test(b.innerText.trim()) && !b.disabled) : null;
    const attach = editor ? [...box.querySelectorAll('button')].find((b) => visible(b) && /^attach a file\b/i.test(name(b))) : null;
    return {
      title,
      inmailDraft: chat.inmail,
      profile: chat.profile || null,
      messages,
      editor: editor ? center(editor) : null,
      editorText: editor ? editor.innerText.trim() : '',
      formText: editor ? (editor.closest('form') || box).innerText : (box?.innerText || ''),
      uploading: editor ? !!(editor.closest('form') || box).querySelector('[role=progressbar], progress') : false,
      wheel: list ? center(list) : (editor ? center(editor) : null),
      atTop: list ? list.scrollTop <= 0 : true,
      send: send ? center(send) : null,
      attach: attach ? center(attach) : null,
    };
  }

  // Invitation manager. { invitations: true } -> cards; { invitationAction: { profile, label } } -> its button.
  // Card = widest ancestor of its primary button (Accept on Received, Withdraw on Sent) holding only that one.
  if (spec.invitations || spec.invitationAction) {
    const main = document.querySelector('main') || document.body;
    const vtext = (el) => (el.innerText || '').trim();
    const primary = all.filter((el) => main.contains(el) && clickable(el) && visible(el) && /^(Accept|Withdraw)$/.test(vtext(el)));
    const count = (el) => primary.filter((b) => el.contains(b)).length;
    const cards = primary.map((btn) => {
      let card = btn;
      while (card.parentElement && card.parentElement !== main && count(card.parentElement) === 1) card = card.parentElement;
      const path = [...card.querySelectorAll('a')].map(profilePath).find(Boolean);
      return path && { card, path };
    }).filter(Boolean);
    if (spec.invitations) {
      return cards.map(({ card, path }) => {
        const text = lines(card).filter((l) => !/^(Accept|Ignore|Withdraw)$/.test(l));
        return {
          name: text[0],
          profile: `https://www.linkedin.com${path}`,
          sent: text.find((l) => /^Sent /.test(l)) || null,
          lines: text.slice(1).filter((l) => !/^Sent /.test(l)),
        };
      });
    }
    const { profile, label } = spec.invitationAction;
    const hit = cards.find((c) => c.path === new URL(profile, location.href).pathname.replace(/\/?$/, '/'));
    if (!hit) return null;
    const b = [...hit.card.querySelectorAll('button,a,[role=button]')].find((x) => visible(x) && vtext(x) === label);
    if (!b) return null;
    b.scrollIntoView({ block: 'center' });
    return center(b);
  }

  if (spec.invitationsScroll) {
    const main = document.querySelector('main') || document.body;
    const primary = all.filter((el) => main.contains(el) && clickable(el) && visible(el) && /^(Accept|Withdraw)$/.test((el.innerText || '').trim()));
    let box = primary.at(-1) || main;
    while (box && !(box.scrollHeight > box.clientHeight + 5 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
    const targetEl = box || main;
    const r = targetEl.getBoundingClientRect();
    const vw = typeof innerWidth === 'number' ? innerWidth : r.right;
    const vh = typeof innerHeight === 'number' ? innerHeight : r.bottom;
    const left = Math.max(0, r.left), right = Math.min(vw, r.right);
    const top = Math.max(0, r.top), bottom = Math.min(vh, r.bottom);
    return right > left && bottom > top ? { x: (left + right) / 2, y: (top + bottom) / 2 } : null;
  }

  // Jobs search list: cards delimited by dismiss buttons, data-(occludable-)job-id, or /jobs/view/ links.
  if (spec.jobs) {
    const main = document.querySelector('main') || document.body;
    const candidates = all.filter((el) => main.contains(el) && (
      (el.tagName === 'BUTTON' && /^Dismiss .+ job$/.test(el.getAttribute('aria-label') || ''))
      || el.hasAttribute('data-occludable-job-id')
      || el.hasAttribute('data-job-id')
      || (el.matches('li, [role=listitem]') && el.querySelector('a[href*="/jobs/view/"]'))
    ));
    const raw = candidates.length ? candidates : all.filter((el) => main.contains(el) && el.tagName === 'A' && (el.href || '').includes('/jobs/view/'));
    const count = (el) => raw.filter((d) => el.contains(d)).length;
    let box = raw.at(-1);
    while (box && !(box.scrollHeight > box.clientHeight + 5 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
    const seen = new Set();
    const items = raw.map((b) => {
      let card = b.closest('li, [role=listitem], [data-occludable-job-id], [data-job-id]');
      if (!card) {
        card = b;
        while (card.parentElement && card.parentElement !== main && count(card.parentElement) === 1) card = card.parentElement;
      }
      const id = [card, ...card.querySelectorAll('[data-job-id],[data-occludable-job-id],[componentkey],a[href*="/jobs/view/"]')]
        .map((e) => (e.getAttribute('data-job-id') || e.getAttribute('data-occludable-job-id') || e.getAttribute('componentkey') || e.href)?.match(/(?:jobs\/view\/|job-card-component-ref-|^)(\d{6,})/)?.[1])
        .find(Boolean);
      if (!id || seen.has(id)) return null;
      seen.add(id);
      const text = lines(card).filter((l) => !/^(Selected, )?.+\(Verified job\)$/.test(l));
      return {
        id,
        url: `https://www.linkedin.com/jobs/view/${id}/`,
        title: text[0],
        company: text[1],
        location: text[2],
        posted: text.find((l) => /^Posted /.test(l))?.replace(/^Posted /, '') || null,
        extra: text.slice(3).filter((l) => !/^Posted |ago$|^·$/.test(l)),
      };
    }).filter(Boolean);
    if (items.length) return { items, wheel: box ? center(box) : null };
    const empty = /no (matching )?jobs|\b0 results|\b0 jobs|no (exact )?match|no results|(couldn|didn)'?t find any jobs|try (searching|clearing|different|removing)|check the spelling|search other jobs/i.test(main.innerText);
    return empty ? { items: [], wheel: null } : null; // null keeps waitFor polling
  }

  // Job tracker (/jobs-tracker/?stage=...): one card per /jobs/view/ link. null while loading, [] when empty.
  if (spec.tracker) {
    const main = document.querySelector('main') || document.body;
    const links = [...main.querySelectorAll('a[href*="/jobs/view/"]')];
    const idOf = (a) => a.href.match(/jobs\/view\/(\d+)/)?.[1];
    if (!links.length) return /\b(?:No jobs here|No matches)\b/i.test(main.innerText) ? [] : null;
    const seen = new Set();
    return links.map((a) => {
      const id = idOf(a);
      if (!id || seen.has(id)) return null;
      seen.add(id);
      let card = a;
      while (card.parentElement && card.parentElement !== main
        && !links.some((x) => idOf(x) !== id && card.parentElement.contains(x))) card = card.parentElement;
      // Tracker cards are inline spans (innerText has no line breaks), so read each element's own text nodes.
      const text = [...card.querySelectorAll('*')]
        .map((e) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim())
        .filter((l, i, a) => l && l !== a[i - 1] && !/^(Notes|Add note|Did you hear back\?|Yes|No|\+\d+|·)$/.test(l));
      return { id, url: `https://www.linkedin.com/jobs/view/${id}/`, title: text[0], details: text.slice(1) };
    }).filter(Boolean);
  }

  // Job page: top card lines, every h2 section (About the job is the full description), save/apply state.
  if (spec.job) {
    const main = document.querySelector('main') || document.body;
    const sections = {};
    for (const h of main.querySelectorAll('h2')) {
      const title = h.innerText.trim();
      if (!/^(About the (job|company)|People you can reach out to)$/i.test(title)) continue;
      let sec = h.parentElement;
      while (sec && sec !== main && lines(sec).length < 3) sec = sec.parentElement;
      sections[title] = lines(sec).slice(1).join('\n');
    }
    const btn = (re) => [...main.querySelectorAll('button,a')].find((b) => visible(b) && re.test((b.innerText || '').trim()));
    const apply = btn(/^(Easy Apply|Apply)$/);
    const saveBtn = btn(/^(Save|Saved|Unsave)$/);
    return {
      top: lines(main).slice(0, 12),
      sections,
      easyApply: /easy apply/i.test(apply?.innerText || ''),
      applyUrl: apply?.tagName === 'A' ? apply.href : null,
      saved: saveBtn ? /^(Saved|Unsave)$/.test(saveBtn.innerText.trim()) : null,
      save: saveBtn && saveBtn.innerText.trim() === 'Save' ? center(saveBtn) : null,
    };
  }

  // Notifications page: each notification has its own "More options" button.
  if (spec.notifications) {
    const main = document.querySelector('main') || document.body;
    const menus = all.filter((el) => main.contains(el) && el.tagName === 'BUTTON' && el.getAttribute('aria-label') === 'More options');
    const count = (el) => menus.filter((m) => el.contains(m)).length;
    const KINDS = [
      ['reply', /replied to/i], ['mention', /mentioned you/i], ['comment', /commented on/i],
      ['reaction', /reacted|liked|loves|celebrat|support/i], ['view', /viewed your profile|appeared in/i],
      ['invite', /invit|accepted/i], ['job', /job|opportunit|hiring/i], ['post', /posted|shared|reposted/i],
    ];
    return menus.map((b) => {
      let card = b;
      while (card.parentElement && card.parentElement !== main && count(card.parentElement) === 1) card = card.parentElement;
      const text = lines(card);
      const links = [...card.querySelectorAll('a')].map((a) => new URL(a.href, location.href));
      // Post link is either a /feed/update|/posts path, or /feed/?highlightedUpdateUrn=... (reply notifications).
      const post = links.find((u) => /urn:li:(activity|ugcPost|share)|\/posts\//.test(u.pathname) || u.searchParams.has('highlightedUpdateUrn'));
      const hl = post?.searchParams.get('highlightedUpdateUrn');
      const actor = links.map((u) => u.pathname.match(/^\/in\/[^/]+\//)?.[0]).find(Boolean);
      return {
        kind: (KINDS.find(([, re]) => re.test(text[0] || '')) || ['other'])[0],
        text: text[0],
        details: text.slice(1, 4),
        time: timeOf(card),
        actor: actor ? `https://www.linkedin.com${actor}` : null,
        post: hl ? `https://www.linkedin.com/feed/update/${hl}/` : post ? `https://www.linkedin.com${post.pathname}` : null,
        commentUrn: post?.searchParams.get('replyUrn') || post?.searchParams.get('commentUrn') || null,
      };
    });
  }

  // ---- Posts & comments (new obfuscated UI: rely on ids, aria-labels, data-testid) ----

  const parseCount = (s) => {
    const m = String(s || '').trim().match(/^(\d[\d,.\s]*)\s*([KMB])?$/i);
    if (!m) return null;
    const raw = m[1].replace(/\s+/g, '');
    const suffix = (m[2] || '').toUpperCase();
    if (suffix) {
      const n = Number.parseFloat(raw.replace(/,/g, '.'));
      if (!Number.isFinite(n)) return null;
      return Math.round(n * (suffix === 'K' ? 1e3 : suffix === 'M' ? 1e6 : 1e9));
    }
    const digits = raw.replace(/[,.]/g, '');
    return /^\d+$/.test(digits) ? Number(digits) : null;
  };

  // Activity feed cards: { posts: true } -> [{ url, text, time, reactions, comments, impressions }]
  if (spec.posts) {
    const urnRe = /urn:li:(?:activity|share|ugcPost):\d+/;
    const matchUrn = (str) => {
      const m = String(str || '').match(urnRe);
      return m ? m[0] : null;
    };

    const decodeBase64Sint64 = (str) => {
      try {
        if (!str || typeof str !== 'string') return null;
        const clean = str.replace(/[-_]/g, (m) => (m === '-' ? '+' : '/'));
        const raw = atob(clean);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        for (let i = 0; i < bytes.length; i++) {
          if (bytes[i] === 0x08) {
            let val = 0n, shift = 0n;
            for (let j = i + 1; j < bytes.length; j++) {
              const b = BigInt(bytes[j]);
              val |= (b & 0x7fn) << shift;
              shift += 7n;
              if ((b & 0x80n) === 0n) {
                const decoded = ((val >> 1n) ^ (-(val & 1n))).toString();
                if (/^\d{16,22}$/.test(decoded)) return `urn:li:activity:${decoded}`;
                break;
              }
            }
          }
        }
      } catch {}
      return null;
    };

    const domUrn = (card, b) => {
      for (const attr of ['data-urn', 'data-id', 'data-entity-urn', 'data-activity-urn', 'data-chameleon-urn']) {
        const u = matchUrn(card.getAttribute?.(attr));
        if (u) return u;
      }
      const withUrn = card.querySelectorAll('[data-urn], [data-id], [data-entity-urn], [data-activity-urn], [data-chameleon-urn], [id*="urn:li:"]');
      for (const el of withUrn) {
        for (const attr of ['data-urn', 'data-id', 'data-entity-urn', 'data-activity-urn', 'data-chameleon-urn', 'id']) {
          const u = matchUrn(el.getAttribute?.(attr));
          if (u) return u;
        }
      }
      for (const a of card.querySelectorAll('a')) {
        let href = a.href || '';
        try { href = decodeURIComponent(href); } catch {}
        const u = matchUrn(href);
        if (u) return u;
        const act = href.match(/activity[ -](\d{16,22})/);
        if (act) return `urn:li:activity:${act[1]}`;
        const upd = href.match(/\/feed\/update\/([^/?#]+)/);
        if (upd && /^urn:li:/.test(upd[1])) return upd[1];
      }
      for (const el of card.querySelectorAll('[id*="translatable-commentary"], [id*="commentary"]')) {
        const tr = el.id || '';
        const sh = tr.match(/shareId=(\d+)/)?.[1];
        if (sh) return `urn:li:share:${sh}`;
        const ugc = tr.match(/userGeneratedContentId=(\d+)/)?.[1];
        if (ugc) return `urn:li:ugcPost:${ugc}`;
        const act = tr.match(/activityId=(\d+)/)?.[1];
        if (act) return `urn:li:activity:${act[1]}`;
      }
      // Check protobuf IDs in card elements (replaceableCommentTools, etc.)
      for (const el of card.querySelectorAll('[id*="replaceableCommentTools"], [id*="replaceableComment"]')) {
        const id = el.id || '';
        const token = id.split(/[-_]/)[0];
        const u = decodeBase64Sint64(token);
        if (u) return u;
      }
      for (const el of card.querySelectorAll('[id]')) {
        const id = el.id || '';
        const m = id.match(/^([A-Za-z0-9+/=_-]{12,40})-/);
        if (m) {
          const u = decodeBase64Sint64(m[1]);
          if (u) return u;
        }
      }
      if (b) {
        for (const attr of ['data-urn', 'data-id', 'data-entity-urn', 'data-activity-urn']) {
          const u = matchUrn(b.getAttribute?.(attr) || b.parentElement?.getAttribute?.(attr));
          if (u) return u;
        }
      }
      return null;
    };

    const fiberUrn = (card, b) => {
      const checkProps = (props, depth = 0) => {
        if (!props || typeof props !== 'object' || depth > 2) return null;
        for (const k in props) {
          const val = props[k];
          if (typeof val === 'string') {
            const u = matchUrn(val);
            if (u) return u;
            const act = val.match(/activity[ -](\d{16,22})/);
            if (act) return `urn:li:activity:${act[1]}`;
          } else if (val && typeof val === 'object') {
            const u = checkProps(val, depth + 1);
            if (u) return u;
          }
        }
        return null;
      };

      const checkFiber = (f) => {
        if (!f) return null;
        return checkProps(f.memoizedProps) || checkProps(f.pendingProps) || (f.memoizedState && checkProps(f.memoizedState));
      };

      const targets = [b, card, ...card.querySelectorAll('button, a, span, div')];
      for (const el of targets) {
        if (!el) continue;
        const k = Object.keys(el).find((x) => x.startsWith('__reactFiber') || x.startsWith('__reactInternalInstance'));
        const rootFiber = k && el[k];
        if (!rootFiber) continue;

        for (let f = rootFiber, i = 0; f && i < 15; f = f.return, i++) {
          const u = checkFiber(f);
          if (u) return u;
        }

        for (let f = rootFiber, i = 0; f && i < 5; f = f.child, i++) {
          const u = checkFiber(f);
          if (u) return u;
        }
      }
      return null;
    };

    const main = document.querySelector('main') || document.body;
    const ctl = all.filter((el) => main.contains(el) && /^Open control menu for post/.test(el.getAttribute('aria-label') || ''));
    const count = (el) => ctl.filter((c) => el.contains(c)).length;
    const seen = new Set();
    return ctl.map((b) => {
      let card = b;
      while (card.parentElement && card.parentElement !== main && count(card.parentElement) === 1) card = card.parentElement;
      let urn = domUrn(card, b) || fiberUrn(card, b);
      if (!urn && b && typeof b.dispatchEvent === 'function') {
        try {
          const opts = { bubbles: true, cancelable: true, view: window };
          b.dispatchEvent(new PointerEvent('pointerdown', opts));
          b.dispatchEvent(new MouseEvent('mousedown', opts));
          b.dispatchEvent(new PointerEvent('pointerup', opts));
          b.dispatchEvent(new MouseEvent('mouseup', opts));
          b.dispatchEvent(new MouseEvent('click', opts));

          const menus = document.querySelectorAll('.artdeco-dropdown__content, [role="menu"]');
          for (const m of menus) {
            for (const item of m.querySelectorAll('a, button, li, div')) {
              const u = matchUrn(item.getAttribute?.('data-urn') || item.getAttribute?.('data-id') || item.getAttribute?.('data-clipboard-text') || item.href);
              if (u) { urn = u; break; }
            }
            if (urn) break;
          }
          b.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        } catch {}
      }
      const text = textBox(card).slice(0, 1500);
      if (spec.excludeHiring) {
        const isHiring = /#hiring\b|we(?:'re| are) hiring|hiring for/i.test(text)
          || Boolean(card.querySelector('[data-test-app-aware-link*="/jobs/"], [aria-label*="hiring" i]'));
        if (isHiring) return null;
      }
      const key = urn || text.slice(0, 200);
      if (!key || seen.has(key)) return null;
      seen.add(key);
      const num = (re) => Number(([...card.querySelectorAll('button')].find((x) => re.test(x.getAttribute('aria-label') || ''))
        ?.innerText.replace(/\D/g, '')) || 0);
      const impressionsOf = () => {
        const body = card.querySelector('[data-testid=expandable-text-box]');
        const analyticsLink = card.querySelector('a[href*="/analytics/post-summary/"]');
        const candidates = analyticsLink
          ? [analyticsLink, ...card.querySelectorAll('a, button, span')]
          : [...card.querySelectorAll('a, button, span')];
        for (const el of candidates) {
          if (body && body.contains(el)) continue;
          const label = `${el.innerText || ''} ${el.getAttribute?.('aria-label') || ''}`.trim();
          const m = label.match(/(\d[\d,.\s]*[KMB]?)\s+impressions?\b/i);
          if (m) {
            const n = parseCount(m[1]);
            if (n !== null) return n;
          }
        }
        return null;
      };
      const links = [...card.querySelectorAll('a')];
      const link = (spec.me ? links.find((a) => profilePath(a) && profilePath(a) !== spec.me) : null) || links.find(profilePath);
      return {
        url: urn ? `https://www.linkedin.com/feed/update/${urn}/` : null,
        author: (b.getAttribute('aria-label') || '').replace(/^Open control menu for post by /, ''),
        profile: link ? profilePath(link) : null,
        time: timeOf(card),
        text,
        reactions: num(/^Reaction button state/),
        comments: num(/^Comment$/),
        impressions: impressionsOf(),
      };
    }).filter(Boolean);
  }

  // Post analytics summary (/analytics/post-summary/urn:li:activity:.../).
  if (spec.postAnalytics) {
    const main = document.querySelector('main') || document.body;
    const textLines = lines(main);
    const hasImpressions = textLines.some((l) => /^Impressions$/i.test(l));
    if (!hasImpressions) {
      const joined = textLines.join(' ');
      if (/analytics (?:are |is )?(?:not available|unavailable)|page not found|something went wrong|you don['’]t have access/i.test(joined)) {
        return { error: 'Post analytics unavailable (post may be deleted, not yours, or restricted)' };
      }
      return null;
    }
    const metricFor = (re, prefer = 'before') => {
      const idx = textLines.findIndex((l) => re.test(l));
      if (idx === -1) return null;
      const order = prefer === 'after' ? [idx + 1, idx - 1] : [idx - 1, idx + 1];
      for (const pos of order) {
        if (pos >= 0 && pos < textLines.length) {
          const n = parseCount(textLines[pos]);
          if (n !== null) return n;
        }
      }
      return null;
    };
    const links = [];
    const visitsIdx = textLines.findIndex((l) => /^Visits to links from this post$/i.test(l));
    if (visitsIdx !== -1) {
      for (let i = visitsIdx + 1; i < textLines.length; i++) {
        if (/^(Premium|Who[’']s viewed|Top demographics|Analytics & tools|Discovery|Profile activity|Engagement)$/i.test(textLines[i])) break;
        if (/^https?:\/\//i.test(textLines[i])) {
          const visits = i + 1 < textLines.length ? parseCount(textLines[i + 1]) : null;
          if (visits !== null) {
            links.push({ url: textLines[i], visits });
            i++;
          }
        }
      }
    }
    return {
      impressions: metricFor(/^Impressions$/i, 'before'),
      membersReached: metricFor(/^Members reached$/i, 'before'),
      profileViewers: metricFor(/^Profile viewers from this post$/i, 'before'),
      followersGained: metricFor(/^Followers gained from this post$/i, 'before'),
      socialEngagements: metricFor(/^Social engagements$/i, 'before'),
      reactions: metricFor(/^Reactions$/i, 'after'),
      comments: metricFor(/^Comments$/i, 'after'),
      reposts: metricFor(/^Reposts$/i, 'after'),
      saves: metricFor(/^Saves$/i, 'after'),
      sends: metricFor(/^Sends on LinkedIn$/i, 'after'),
      linkEngagements: metricFor(/^Link engagements$/i, 'before'),
      links,
    };
  }

  // Comments on an open post, grouped into threads. Replies are not nested in the DOM; they are only
  // indented, so a comment whose avatar sits right of the leftmost one is a reply to the thread above.
  // ponytail: indentation heuristic; switch to a structural marker if LinkedIn adds one.
  if (spec.comments) {
    const items = all.filter((el) => isComment(el) && visible(el));
    const avatarX = (c) => (c.querySelector('img')?.getBoundingClientRect().x ?? 0);
    const minX = Math.min(...items.map(avatarX));
    const threads = [];
    for (const c of items) {
      const link = [...c.querySelectorAll('a')].find(profilePath);
      const head = lines(c)[0] || '';
      const item = {
        id: c.id.replace('replaceableComment_', ''),
        author: head.replace(/\s+(Verified|Premium)\s+Profile.*$/, '').replace(/\s*•?\s*(1st|2nd|3rd\+?|Author)$/, '').trim(),
        profile: link ? profilePath(link) : null,
        time: timeOf(c),
        text: textBox(c),
      };
      if (avatarX(c) > minX + 10 && threads.length) threads.at(-1).replies.push(item);
      else threads.push({ ...item, replies: [] });
    }
    return threads;
  }

  // "See previous replies" / "Load more comments" style expanders.
  if (spec.expander) {
    const el = all.find((e) => clickable(e) && visible(e)
      && /^(See previous replies|Load more comments|See more comments|Show more comments|Load more replies|Load previous replies|\d+ (more )?repl(y|ies))$/i
        .test((e.innerText || '').trim()));
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    return center(el);
  }

  // Post's own comment box: the comment editor that comes before every comment (reply boxes follow theirs).
  if (spec.postEditor) {
    const firstComment = all.find(isComment);
    const ed = all.find((e) => visible(e) && isEditor(e) && /creating comment/i.test(e.getAttribute('aria-label') || '')
      && (!firstComment || (e.compareDocumentPosition(firstComment) & Node.DOCUMENT_POSITION_FOLLOWING)));
    if (!ed) return null;
    let submit = null;
    for (let p = ed.parentElement; p && !submit; p = p.parentElement) {
      submit = [...p.querySelectorAll('button')].find((x) => visible(x)
        && (/^Comment$/i.test((x.innerText || '').trim())
          || /^Comment$/i.test(x.getAttribute('aria-label') || '')
          || x.classList.contains('comments-comment-box__submit-button')));
    }
    ed.scrollIntoView({ block: 'center' });
    const isSubDisabled = submit ? (submit.disabled || submit.getAttribute('aria-disabled') === 'true' || submit.classList.contains('artdeco-button--disabled')) : true;
    return { editor: center(ed), text: ed.innerText.trim(), submit: submit && !isSubDisabled ? center(submit) : null };
  }

  // Reply action inside one comment, the reply editor that follows it, and that editor's submit button.
  if (spec.commentReply || spec.replyEditor) {
    const c = all.find((el) => isComment(el) && el.id === `replaceableComment_${spec.commentReply || spec.replyEditor}`);
    if (!c) return null;
    if (spec.commentReply) {
      const b = [...c.querySelectorAll('button')].find((x) => visible(x) && (x.getAttribute('aria-label') || '').trim() === 'Reply');
      if (!b) return null;
      b.scrollIntoView({ block: 'center' });
      return center(b);
    }
    const ed = all.find((e) => visible(e) && isEditor(e) && /creating comment|reply/i.test(e.getAttribute('aria-label') || '')
      && (c.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING));
    if (!ed) return null;
    let submit = null;
    for (let p = ed.parentElement; p && !submit; p = p.parentElement) {
      submit = [...p.querySelectorAll('button')].find((x) => visible(x) && (x.innerText || '').trim() === 'Reply');
    }
    ed.scrollIntoView({ block: 'center' });
    return { editor: center(ed), text: ed.innerText.trim(), submit: submit && !submit.disabled ? center(submit) : null };
  }

  // The comment's OWN Like/Reaction button (searched inside that comment element only) and whether it is already set.
  if (spec.commentLike) {
    const c = all.find((el) => isComment(el) && el.id === `replaceableComment_${spec.commentLike}`);
    if (!c) return null;
    const re = /^(?:React\s+)?(Like|Unlike|Celebrate|Support|Love|Insightful|Funny)$/i;
    const lab = (x) => (x.getAttribute('aria-label') || x.innerText || '').trim();
    const b = [...c.querySelectorAll('button')].find((x) => visible(x) && re.test(lab(x)));
    if (!b) return null;
    const word = re.exec(lab(b))[1];
    b.scrollIntoView({ block: 'center' });
    return { ...center(b), liked: b.getAttribute('aria-pressed') === 'true' || !/^like$/i.test(word) };
  }

  if (spec.invitationNote) {
    // Restrict an unscoped fallback to a recognizable invitation-note field;
    // a generic visible textbox can be an unrelated messaging overlay.
    const fields = all.filter((e) => visible(e) && e.matches('textarea, input[type=text], input:not([type]), [contenteditable=true], [role=textbox]')
      && (spec.dialog || !e.closest('.msg-overlay-container, .msg-overlay-conversation-bubble, .msg-form')));
    const isNote = (e) => e.tagName === 'TEXTAREA' || /note|message|custom|invitation/i.test([e.id, e.getAttribute('name'), e.getAttribute('aria-label'), e.getAttribute('placeholder')].filter(Boolean).join(' '));
    const candidates = fields.filter(isNote);
    const el = candidates.find((e) => e.tagName === 'TEXTAREA') || candidates[0] || (spec.dialog && fields.length === 1 ? fields[0] : null);
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    let send = null;
    for (let p = el.parentElement; p && p !== document.body && !send; p = p.parentElement) {
      const editors = fields.filter((field) => p.contains(field));
      if (editors.length > 1) break;
      const buttons = [...p.querySelectorAll('button,a,[role=button]')].filter((b) => visible(b) && /^(Send|Send invitation|Send now)$/i.test(name(b)));
      const sendBtn = buttons.find((b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true') || buttons[0];
      if (sendBtn && !sendBtn.disabled && sendBtn.getAttribute('aria-disabled') !== 'true') send = sendBtn;
    }
    return { ...center(el), value: el.value ?? el.innerText ?? '', send: send ? center(send) : null };
  }

  if (spec.field) {
    const el = all.filter((e) => (
      e.matches('textarea, input[type=text], input:not([type]), [contenteditable=true], [role=textbox]')
      || isEditor(e)
    ) && visible(e)).at(-1);
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  }

  if (spec.list) {
    return all
      .filter((el) => visible(el) && (clickable(el) || isEditor(el) || el.matches('input,textarea')))
      .map((el) => `${el.tagName.toLowerCase()}${isEditor(el) ? '[editor]' : ''}: ${name(el).replace(/\s+/g, ' ').slice(0, 60)}`)
      .filter((s, i, a) => !s.endsWith(': ') && a.indexOf(s) === i)
      .slice(0, 300);
  }

  // Each scheduled post is an <a> holding a leaf "Posting <when>", "Feed post", the text and a "⋯" button.
  const postingLeaf = (a) => [...a.querySelectorAll('*')]
    .find((c) => c.childElementCount === 0 && c.textContent.trim().startsWith('Posting '));
  const scheduledItems = () => all.filter((el) => el.tagName === 'A' && visible(el) && postingLeaf(el));
  const whenOf = (a) => postingLeaf(a).textContent.trim().slice('Posting '.length);

  if (spec.scheduledCount) {
    // Count + center of the last item (wheel target) without scrolling anything.
    const items = scheduledItems();
    // Wheel over the list's scroll container: the last item itself is often clipped below it.
    let box = items.at(-1);
    while (box && !(box.scrollHeight > box.clientHeight + 5 && /auto|scroll/.test(getComputedStyle(box).overflowY))) {
      box = box.parentElement;
    }
    const r = (box || items.at(-1))?.getBoundingClientRect();
    const tabText = all
      .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
      .find((t) => /^Scheduled ?\(\d+\)$/.test(t));
    return {
      count: items.length,
      total: tabText ? Number(tabText.match(/\d+/)[0]) : null,
      x: r ? r.left + r.width / 2 : 0,
      y: r ? Math.min(r.top + r.height / 2, innerHeight - 40) : 0, // pointer must be on screen
    };
  }

  if (spec.scheduled) {
    return scheduledItems().map((a) => ({
      when: whenOf(a),
      text: a.innerText.replace(postingLeaf(a).textContent, '').replace('Feed post', '').trim().slice(0, 200),
    }));
  }

  let matches = [];
  if (spec.scheduledMenu) {
    const items = scheduledItems().filter((a) => whenOf(a) === spec.scheduledMenu);
    if (items.length > 1) return { error: `${items.length} scheduled posts at "${spec.scheduledMenu}"` };
    matches = items
      .map((a) => [...a.querySelectorAll('[role=button],button')].find((b) => {
        if (!visible(b)) return false;
        const aria = (b.getAttribute('aria-label') || '').toLowerCase();
        if (/control|options|more|menu|action/i.test(aria)) return true;
        if (b.querySelector('svg#overflow-web-ios-small, [data-test-icon*="overflow"], svg')) return true;
        return /^[…\.]+$/.test((b.innerText || '').trim());
      }))
      .filter(Boolean);
  } else
  if (spec.editor) {
    matches = all.filter((el) => visible(el) && isEditor(el) && !el.closest('.msg-overlay-container, .msg-overlay-list-bubble, .msg-form'));
  } else if (spec.input) {
    const re = new RegExp('^' + spec.input, 'i');
    const labelHits = all
      .filter((el) => el.tagName === 'LABEL' && re.test(el.innerText.replace('*', '').trim()))
      .map((l) => {
        if (l.control) return l.control;
        for (let p = l.parentElement; p; p = p.parentElement) {
          const i = p.querySelector('input,textarea');
          if (i) return i;
        }
        return null;
      })
      .filter((el) => el && visible(el));
    if (labelHits.length) {
      matches = labelHits;
    } else {
      const direct = all.filter((el) =>
        (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && visible(el) &&
        (re.test(el.getAttribute('aria-label') || '') || re.test(el.placeholder || '') || re.test(el.name || '') || re.test(el.id || ''))
      );
      if (direct.length) {
        matches = direct;
      } else if (spec.input.toLowerCase() === 'date') {
        const dateInput = all.find((el) => el.tagName === 'INPUT' && visible(el) && (/date/i.test(el.type || '') || /calendar/i.test(el.getAttribute('aria-label') || '') || /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(el.value || '')));
        if (dateInput) matches = [dateInput];
      } else if (spec.input.toLowerCase() === 'time') {
        const timeInput = all.find((el) => el.tagName === 'INPUT' && visible(el) && (/time/i.test(el.type || '') || /time/i.test(el.getAttribute('aria-label') || '') || /^\d{1,2}:\d{2}/.test(el.value || '')));
        if (timeInput) matches = [timeInput];
      }
    }
  } else if (spec.scheduleClock) {
    // Button to open schedule post dialog (clock next to Post, NOT "View scheduled" count link)
    const sel = [
      'button[aria-label*="schedule" i]:not([aria-label*="view" i])',
      '[role=button][aria-label*="schedule" i]:not([aria-label*="view" i])',
      'button[aria-label*="clock" i]',
      'button[aria-label*="later" i]',
      '[data-test-icon*="clock" i]',
      '[data-test-icon*="time" i]',
      'svg#clock-medium',
      'svg#clock-small',
      'svg#clock-large',
      '.share-actions__schedule-post-btn',
      '.share-actions__schedule-btn',
      '.share-box-footer__schedule-btn',
      '[data-control-name="schedule_post"]',
    ].join(', ');
    const hit = all.filter((el) => el.matches && el.matches(sel))
      .map((el) => el.closest('button,a,[role=button]'))
      .find((el) => el && visible(el) && !/view.*scheduled/i.test(el.getAttribute('aria-label') || ''));
    if (hit) {
      matches = [hit];
    } else {
      const postBtn = all.find((el) => (el.tagName === 'BUTTON' || el.getAttribute('role') === 'button')
        && visible(el) && /^(Post|Schedule)$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()));
      if (postBtn && postBtn.parentElement) {
        let bar = postBtn.parentElement;
        while (bar && bar.querySelectorAll('button, a, [role=button]').length < 2 && bar.parentElement) bar = bar.parentElement;
        const candidates = [...bar.querySelectorAll('button, a, [role=button]')].filter((el) =>
          el !== postBtn && visible(el) && !/view.*scheduled/i.test(el.getAttribute('aria-label') || '')
        );
        const clock = candidates.find((el) => {
          const aria = (el.getAttribute('aria-label') || '').toLowerCase();
          const title = (el.getAttribute('title') || '').toLowerCase();
          return /schedule|clock|time|later/.test(aria) || /schedule|clock|time|later/.test(title)
            || el.querySelector('svg#clock-medium, svg#clock-small, [data-test-icon*="clock" i], [data-test-icon*="time" i], svg[class*="clock" i], use[href*="clock" i], use[*|href*="clock" i]');
        }) || candidates.find((el) => el.querySelector('svg')) || candidates.at(-1)
          || [...bar.querySelectorAll('button, a, [role=button]')].find((el) => el !== postBtn && visible(el));
        if (clock) matches = [clock];
      }
    }
  } else if (spec.viewScheduled) {
    const sel = [
      'a[aria-label*="scheduled" i]',
      'button[aria-label*="scheduled" i]',
      '[role=button][aria-label*="scheduled" i]',
      '.share-actions__scheduled-post-btn',
      '[data-test-scheduled-post-btn]',
      '[data-control-name="scheduled_posts"]',
    ].join(', ');
    const hit = all.filter((el) => el.matches && el.matches(sel))
      .map((el) => el.closest('button,a,[role=button]'))
      .find((el) => el && visible(el) && !/schedule for later|schedule post/i.test(el.getAttribute('aria-label') || ''));
    if (hit) {
      matches = [hit];
    } else {
      const link = all.find((el) => visible(el) && (el.tagName === 'A' || el.tagName === 'BUTTON' || el.getAttribute('role') === 'button')
        && (/^\d+$/.test((el.innerText || '').trim()) || /^\d+\s*scheduled/i.test((el.innerText || '').trim())));
      if (link) matches = [link];
    }
  } else if (spec.selector) {
    matches = all
      .filter((el) => el.matches(spec.selector))
      .map((el) => el.closest('button,a,[role=button]'))
      .filter((el) => el && visible(el));
  } else {
    const labels = [].concat(spec.label).map((l) => l.toLowerCase());
    matches = all.filter((el) => {
      if (!visible(el) || !clickable(el)) return false;
      if (spec.menuitem && el.getAttribute('role') !== 'menuitem') return false;
      const n = name(el).toLowerCase();
      return labels.some((l) => (spec.exact ? n === l : n.includes(l)));
    });
    if (!spec.dialog && matches.length > 1) {
      const main = document.querySelector('main');
      const inMain = main ? matches.filter((el) => main.contains(el)) : [];
      if (inMain.length) matches = inMain;
    }
    if (matches.length > 1 && typeof document.elementFromPoint === 'function') {
      const vw = typeof innerWidth === 'number' ? innerWidth : Infinity;
      const vh = typeof innerHeight === 'number' ? innerHeight : Infinity;
      const unoccluded = matches.filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) return true;
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !hit || el.contains(hit) || hit.contains(el);
      });
      if (unoccluded.length) matches = unoccluded;
    }
  }
  const el = spec.first ? matches[0] : (matches.length ? matches[matches.length - 1] : null); // dialogs render last in the DOM
  if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  return {
    label: name(el),
    x: r.left + r.width / 2,
    y: r.top + r.height / 2,
    w: r.width,
    h: r.height,
    disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
  };
}

async function find(target, spec) {
  spec = { ...spec, accountMode: currentAction?.accountMode || 'standard' };
  const { result, exceptionDetails } = await cdp(target, 'Runtime.evaluate', {
    expression: `(${pageFind})(${JSON.stringify(spec)})`,
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || 'evaluate failed');
  return result.value;
}

async function waitFor(target, spec, timeout, { enabled = false } = {}) {
  spec = { ...spec, accountMode: currentAction?.accountMode || 'standard' };
  // 1. Fast path: check if element is already present
  const immediate = await find(target, spec);
  if (immediate && !(enabled && immediate.disabled)) return immediate;

  // 2. Event-driven: MutationObserver in page context with strict watchdog timeout
  const expression = `(() => {
    return new Promise((resolve) => {
      const spec = ${JSON.stringify(spec)};
      const enabled = ${enabled ? 'true' : 'false'};
      const pageFind = ${pageFind.toString()};
      let obs = null;

      const timer = setTimeout(() => {
        if (obs) obs.disconnect();
        resolve(null);
      }, ${Math.max(100, timeout)});

      const check = () => {
        try {
          const res = pageFind(spec);
          if (res && !(enabled && res.disabled)) {
            clearTimeout(timer);
            if (obs) obs.disconnect();
            resolve(res);
            return true;
          }
        } catch (_) {}
        return false;
      };

      if (check()) return;

      const root = document.body || document.documentElement;
      if (!root) {
        clearTimeout(timer);
        resolve(null);
        return;
      }

      obs = new MutationObserver(() => {
        check();
      });
      obs.observe(root, { childList: true, subtree: true, attributes: true });
    });
  })()`;

  try {
    const { result, exceptionDetails } = await cdp(target, 'Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (!exceptionDetails && result?.value) {
      return result.value;
    }
  } catch {}

  // 3. Fallback watchdog check
  const fallback = await find(target, spec);
  if (fallback && !(enabled && fallback.disabled)) return fallback;

  await assertSafe(target); // a missing element is often a security check page; report that instead
  throw new Error(`Element not found: ${JSON.stringify(spec)}`);
}

async function waitGone(target, spec, timeout) {
  spec = { ...spec, accountMode: currentAction?.accountMode || 'standard' };
  // 1. Fast path: already gone
  if (!(await find(target, spec))) return;

  // 2. Event-driven: MutationObserver in page context until element disappears
  const expression = `(() => {
    return new Promise((resolve) => {
      const spec = ${JSON.stringify(spec)};
      const pageFind = ${pageFind.toString()};
      let obs = null;

      const timer = setTimeout(() => {
        if (obs) obs.disconnect();
        resolve(false);
      }, ${Math.max(100, timeout)});

      const check = () => {
        try {
          const res = pageFind(spec);
          if (!res) {
            clearTimeout(timer);
            if (obs) obs.disconnect();
            resolve(true);
            return true;
          }
        } catch (_) {
          clearTimeout(timer);
          if (obs) obs.disconnect();
          resolve(true);
          return true;
        }
        return false;
      };

      if (check()) return;

      const root = document.body || document.documentElement;
      if (!root) {
        clearTimeout(timer);
        resolve(true);
        return;
      }

      obs = new MutationObserver(() => {
        check();
      });
      obs.observe(root, { childList: true, subtree: true, attributes: true });
    });
  })()`;

  try {
    const { result, exceptionDetails } = await cdp(target, 'Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (!exceptionDetails && result?.value === true) return;
  } catch {}

  // 3. Final watchdog check
  if (!(await find(target, spec))) return;
  throw new Error(`Element still visible: ${JSON.stringify(spec)}`);
}

const rand = (min, max) => min + Math.random() * (max - min);
const mousePos = new Map(); // tabId -> last {x, y}

// Moves the pointer along a curved, eased path instead of teleporting.
async function moveMouse(target, x, y) {
  const from = mousePos.get(target.tabId) || { x: rand(200, 600), y: rand(100, 400) };
  const dist = Math.hypot(x - from.x, y - from.y);
  const steps = Math.max(8, Math.min(40, Math.round(dist / 25)));
  // Control point off the straight line gives a slight arc.
  const cx = (from.x + x) / 2 + rand(-0.25, 0.25) * dist;
  const cy = (from.y + y) / 2 + rand(-0.25, 0.25) * dist;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2; // ease in-out
    const px = (1 - e) ** 2 * from.x + 2 * (1 - e) * e * cx + e ** 2 * x;
    const py = (1 - e) ** 2 * from.y + 2 * (1 - e) * e * cy + e ** 2 * y;
    await cdp(target, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py });
    await sleep(rand(6, 18));
  }
  mousePos.set(target.tabId, { x, y });
}

async function click(target, el) {
  // Random point near the center, not the exact middle.
  const x = el.x + (el.w ? rand(-0.3, 0.3) * el.w / 2 : 0);
  const y = el.y + (el.h ? rand(-0.3, 0.3) * el.h / 2 : 0);
  await moveMouse(target, x, y);
  await jitter(60, 160);
  await cdp(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await jitter(40, 110);
  await cdp(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  await jitter(300, 700);
}

// shift: Shift+Enter = line break in chats, where plain Enter sends.
async function pressEnter(target, { shift = false } = {}) {
  const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: shift ? 8 : 0 };
  await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...key });
  await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyUp', ...key });
}

async function typeText(target, text, { shiftNewlines = false } = {}) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    // ponytail: trailing space closes #hashtag/@mention typeahead so Enter doesn't pick a suggestion.
    if (/(^|\s)[#@]\S+$/.test(line)) line += ' ';
    for (const ch of line) await typeChar(target, ch);
    if (i < lines.length - 1) await pressEnter(target, { shift: shiftNewlines });
    await jitter(150, 400);
  }
}

// One keystroke per character with human-ish rhythm.
// ponytail: ~75 ms/char, so 3000 chars ≈ 4-5 min; server timeout is 20 min.
async function typeChar(target, ch) {
  if (ch.length > 1 || !/^[a-zA-Z0-9 `~!@#$%^&*()_+\-=\[\]{};':",.<>\/?\\|]$/.test(ch)) {
    // Non-ASCII (Cyrillic, Ukrainian 'і'/'ї'/'є'/'ґ', emoji, accents):
    // Standard US physical key layout does not produce them via keyDown.
    // Use Input.insertText which always inserts the exact glyph into ProseMirror/DOM.
    await cdp(target, 'Input.insertText', { text: ch });
  } else {
    await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch });
    await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
  }
  await sleep(rand(10, 30));
  if (/[\s.,!?]/.test(ch) && Math.random() < 0.15) await sleep(rand(40, 100)); // occasional thinking pause
}

async function fillInput(target, spec, value) {
  await click(target, await waitFor(target, spec, 10000));
  await cdp(target, 'Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, commands: ['selectAll'],
  });
  await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
  for (const ch of value) await typeChar(target, ch);
  await jitter(200, 400);
}

// LinkedIn's schedule dialog wants "mm/dd/yyyy" and "h:mm AM" in the browser's local time.
function linkedinDateTime(at) {
  const d = new Date(at);
  const pad = (n) => String(n).padStart(2, '0');
  const h = d.getHours() % 12 || 12;
  return {
    date: `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${d.getFullYear()}`,
    time: `${h}:${pad(d.getMinutes())} ${d.getHours() < 12 ? 'AM' : 'PM'}`,
  };
}

async function setSchedule(target, at) {
  const { date, time } = linkedinDateTime(at);
  await click(target, await waitFor(target, { scheduleClock: true }, 15000));
  await fillInput(target, { input: 'Date' }, date);
  await fillInput(target, { input: 'Time' }, time);
  await click(target, await waitFor(target, { label: 'Confirm', exact: true }, 10000, { enabled: true }));
  await sleep(1000);
  if (await find(target, { input: 'Date' })) throw new Error(`LinkedIn rejected schedule ${date} ${time}`);
}

async function waitTabLoaded(tabId, timeout = 60000) {
  const initial = await chrome.tabs.get(tabId).catch(() => null);
  if (initial?.status === 'complete') return;
  return new Promise((resolve, reject) => {
    let timer;
    const onUpdated = (tid, changeInfo) => {
      if (tid === tabId && changeInfo.status === 'complete') {
        cleanup();
        resolve();
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('Tab load timeout'));
    }, timeout);
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

// ---------- Tabs ----------
// Actions reuse tabs of the "LinkedIn CLI bot" group (tabs dragged into it count too), or the tab chosen
// with linkedin_use_tab. Tabs are never closed. New tabs open in a dedicated unfocused window (botWindowId).

const GROUP_TITLE = 'LinkedIn CLI bot';
const isLinkedin = (url) => /^https:\/\/([\w-]+\.)*linkedin\.com\//.test(url || '');

async function selectedTab() {
  const { cli_selectedTab: id } = await chrome.storage.local.get('cli_selectedTab');
  const tab = id != null && await chrome.tabs.get(id).catch(() => null);
  return tab && isLinkedin(tab.url) ? tab : null;
}

// Stored id first; group ids change on browser restart, so fall back to the title.
async function botGroupId() {
  const { cli_groupId: groupId } = await chrome.storage.local.get('cli_groupId');
  if (groupId != null && await chrome.tabGroups.get(groupId).catch(() => null)) return groupId;
  const [g] = await chrome.tabGroups.query({ title: GROUP_TITLE });
  await chrome.storage.local.set({ cli_groupId: g?.id ?? null });
  return g?.id ?? null;
}

async function groupTabs() {
  const groupId = await botGroupId();
  return groupId == null ? [] : chrome.tabs.query({ groupId });
}

async function addToGroup(tabId) {
  const groupId = await botGroupId();
  // Grouping moves the tab into the group's window, so reuse the group only if it's already in the tab's window.
  const { windowId } = await chrome.tabs.get(tabId);
  const group = groupId != null && await chrome.tabGroups.get(groupId).catch(() => null);
  if (group?.windowId === windowId) return chrome.tabs.group({ tabIds: tabId, groupId });
  const id = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId } });
  await chrome.tabGroups.update(id, { title: GROUP_TITLE, color: 'blue' });
  await chrome.storage.local.set({ cli_groupId: id });
}

// New tab in the dedicated bot window (recreated if closed). Explicit left/top: Chrome may reuse an off-screen spot.
async function newBotTab(url) {
  const { cli_botWindowId: botWindowId } = await chrome.storage.local.get('cli_botWindowId');
  if (botWindowId != null && await chrome.windows.get(botWindowId).catch(() => null)) {
    return chrome.tabs.create({ windowId: botWindowId, url, active: true });
  }
  const w = await chrome.windows.create({ url, focused: false, state: 'normal', left: 40, top: 40, width: 1280, height: 900 });
  await chrome.storage.local.set({ cli_botWindowId: w.id });
  return w.tabs[0];
}

// Clear botWindowId when the bot window is closed so newBotTab recreates it.
chrome.windows.onRemoved.addListener(async (windowId) => {
  const { cli_botWindowId: botWindowId } = await chrome.storage.local.get('cli_botWindowId');
  if (windowId === botWindowId) await chrome.storage.local.remove('cli_botWindowId');
});

// Window ids restart with the browser, so a stored id can point at a user's window; onRemoved doesn't fire on quit.
const forgetBotWindow = () => chrome.storage.local.remove('cli_botWindowId');
chrome.runtime.onStartup.addListener(forgetBotWindow);
chrome.runtime.onInstalled.addListener(forgetBotWindow);

async function findExistingLinkedinTab() {
  const sel = await selectedTab();
  if (sel && isLinkedin(sel.url)) return sel;
  const { cli_botWindowId: botWindowId } = await chrome.storage.local.get('cli_botWindowId');
  if (botWindowId != null) {
    const botTabs = (await chrome.tabs.query({ url: 'https://*.linkedin.com/*', windowId: botWindowId })).filter((t) => isLinkedin(t.url));
    if (botTabs.length) return botTabs.find((t) => t.active) || botTabs[0];
  }
  const grouped = (await groupTabs()).filter((t) => isLinkedin(t.url));
  if (grouped.length) return grouped.find((t) => t.active) || grouped[0];
  const [tab] = (await chrome.tabs.query({ url: 'https://*.linkedin.com/*', active: true, lastFocusedWindow: true }))
    .concat(await chrome.tabs.query({ url: 'https://*.linkedin.com/*', active: true }))
    .filter((t) => isLinkedin(t.url));
  return tab || (await chrome.tabs.query({ url: 'https://*.linkedin.com/*' })).find((t) => isLinkedin(t.url)) || null;
}

// ponytail: calls are serialized, so any group tab is idle; track busy tabs if handlers ever run in parallel.
async function botTab(url) {
  // Prefer selected tab, existing bot group tab, or any already open LinkedIn tab before creating windows.
  const { cli_botWindowId: botWindowId } = await chrome.storage.local.get('cli_botWindowId');
  const tab = (await selectedTab())
    || (await groupTabs()).find((t) => (botWindowId == null || t.windowId === botWindowId) && isLinkedin(t.url))
    || (await findExistingLinkedinTab());
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true }); // active in its own window so it renders; window focus untouched
    await loadUrl(tab.id, url);
    return tab.id;
  }
  const { id } = await newBotTab(url);
  await addToGroup(id);
  await waitTabLoaded(id);
  return id;
}

async function linkedinTab() {
  const sel = await selectedTab();
  if (sel && isLinkedin(sel.url)) return attach(sel.id);
  // Prefer tabs inside the dedicated bot window so we don't touch the user's windows.
  const { cli_botWindowId: botWindowId } = await chrome.storage.local.get('cli_botWindowId');
  if (botWindowId != null) {
    const botTabs = (await chrome.tabs.query({ url: 'https://*.linkedin.com/*', windowId: botWindowId })).filter((t) => isLinkedin(t.url));
    if (botTabs.length) return attach((botTabs.find((t) => t.active) || botTabs[0]).id);
  }
  // A worker reload can clear the stored window id while its bot group remains open.
  // Prefer that group over unrelated LinkedIn tabs in the user's other windows.
  const grouped = (await groupTabs()).filter((t) => isLinkedin(t.url));
  if (grouped.length) return attach((grouped.find((t) => t.active) || grouped[0]).id);
  // Fall back: active LinkedIn tab in the last-focused window, then any LinkedIn tab.
  const [tab] = (await chrome.tabs.query({ url: 'https://*.linkedin.com/*', active: true, lastFocusedWindow: true }))
    .concat(await chrome.tabs.query({ url: 'https://*.linkedin.com/*', active: true }))
    .filter((t) => isLinkedin(t.url));
  const any = tab || (await chrome.tabs.query({ url: 'https://*.linkedin.com/*' })).find((t) => isLinkedin(t.url));
  if (!any) throw new Error('No LinkedIn tab open');
  return attach(any.id);
}

// ---------- Posting ----------

// Clicks each opener in turn until one raises a file chooser, then sets the files exactly once.
// Only the opening is retried; nothing after DOM.setFileInputFiles is, so files can't be attached twice.
async function chooseFiles(target, files, openers, timeout) {
  await cdp(target, 'Page.enable');
  await cdp(target, 'DOM.enable');
  await cdp(target, 'Page.setInterceptFileChooserDialog', { enabled: true });
  try {
    for (const opener of openers) {
      // Handled at once: the timeout can fire while the (slow, human-like) click is still running.
      const chooser = nextEvent(target, 'Page.fileChooserOpened', timeout).catch(() => null);
      await click(target, await opener());
      const opened = await chooser;
      if (opened) return await cdp(target, 'DOM.setFileInputFiles', { files, backendNodeId: opened.backendNodeId });
    }
    throw new Error('Page.fileChooserOpened not received');
  } finally {
    await cdp(target, 'Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
  }
}

async function attachMedia(target, files) {
  await chooseFiles(target, files, [
    () => waitFor(target, { label: ['Media', 'Add media', 'Add a photo', 'Add a video'] }, 15000),
    // Some composer versions open a media dialog first.
    () => waitFor(target, { label: ['Upload from computer', 'Select files to begin'] }, 15000),
  ], 15000);
  // Media editor step: "Next"/"Done" becomes enabled once upload finishes (video can take minutes).
  await click(target, await waitFor(target, { label: ['Next', 'Done'], exact: true }, 5 * 60000, { enabled: true }));
  await waitGone(target, { label: ['Alternative text', 'Tag'], exact: false }, 15000).catch(() => {});
  await sleep(1500);
}

// Opens url in a bot tab (see botTab) and runs fn there. The tab stays open either way.
async function inTab(url, fn) {
  const target = await attach(await botTab(url));
  try {
    await cdp(target, 'Page.bringToFront');
    await jitter(1500, 3000);
    await assertSafe(target);
    return await fn(target);
  } catch (e) {
    const wrapped = new Error(`${e.message} (tab ${target.tabId} left as is for inspection)`);
    if (e.code) wrapped.code = e.code;
    if (e.reason) wrapped.reason = e.reason;
    if (e.ambiguous) wrapped.ambiguous = true;
    throw wrapped;
  }
}

function inComposer(fn) {
  return inTab(FEED_URL, async (target) => {
    await runStep('composer_open', 'Opening post composer...', 10, async () => {
      if (await find(target, { editor: true })) return;
      await click(target, await waitFor(target, { label: 'Start a post' }, 30000));
    });
    return fn(target);
  });
}

const normText = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const scheduledTextMatches = (wanted, entry) => {
  const actual = normText(entry?.text);
  return !!wanted && !!actual && (actual.includes(wanted) || wanted.includes(actual));
};

// Once submission starts, an error cannot prove that LinkedIn did not act.
async function submitAndVerify(fn) {
  try { return await fn(); }
  catch (e) {
    if (e?.code === 'HALT') { e.ambiguous = true; throw e; }
    throw new Error(`UNVERIFIED: ${e?.message || e}`);
  }
}

function publish({ text, media = [], at }) {
  return inComposer(async (target) => {
    await click(target, await waitFor(target, { editor: true }, 30000));
    if (media.length) {
      await runStep('upload', `Uploading ${media.length} media file${media.length > 1 ? 's' : ''}...`, 25, () => attachMedia(target, media));
    } else if (currentAction) {
      currentAction.timings.upload_ms = 0;
    }
    await runStep('typing', 'Typing post text...', at ? 45 : 70, async () => {
      await click(target, await waitFor(target, { editor: true }, 30000));
      await cdp(target, 'Runtime.evaluate', {
        expression: `(() => {
          const el = document.querySelector('div[contenteditable="true"][role="textbox"], .editor-content [contenteditable="true"]');
          if (el) { el.focus(); return true; }
          return false;
        })()`
      });
      await sleep(300);
      await typeText(target, text);
      const checkTyped = await cdp(target, 'Runtime.evaluate', {
        expression: `(() => {
          const el = document.querySelector('div[contenteditable="true"][role="textbox"], .editor-content [contenteditable="true"]');
          return el ? (el.innerText || el.textContent || '').trim().length : 0;
        })()`,
        returnByValue: true
      });
      const len = checkTyped?.result?.value ?? 0;
      if (text && len < Math.min(text.length * 0.3, 20)) {
        throw new Error(`Failed to type post text into editor (only ${len} chars found)`);
      }
    });
    if (at) {
      await runStep('datepicker', 'Setting schedule date and time...', 65, () => setSchedule(target, at));
    }
    await runStep('submit', at ? 'Scheduling post...' : 'Publishing post...', at ? 80 : 90, async () => {
      const postBtn = await waitFor(target, { label: at ? 'Schedule' : 'Post', exact: true }, 5 * 60000, { enabled: true });
      await jitter(800, 1600);
      await submitAndVerify(async () => {
        await click(target, postBtn);
        await waitGone(target, { editor: true }, 60000);
      });
    });
    if (!at) return { ok: true, postedAt: new Date().toISOString(), timings: { ...(currentAction?.timings || {}) } };

    // Confirm the post landed: re-read the scheduled list in this same tab (read-only, never Post/Schedule).
    const want = normText(text).slice(0, 40);
    let verified = false;
    await runStep('verify', 'Verifying in scheduled list...', 92, async () => {
      await sleep(3000);
      for (const end = Date.now() + 30000; !verified && Date.now() < end; await sleep(3000)) {
        try {
          await click(target, await waitFor(target, { label: 'Start a post' }, 30000));
          const hasScheduled = await openScheduled(target);
          if (!hasScheduled) {
            await click(target, await waitFor(target, { dialog: true, label: ['Dismiss', 'Cancel'], exact: true }, 5000)).catch(() => {});
            continue;
          }
          const items = await find(target, { scheduled: true });
          verified = Array.isArray(items) && items.some((e) => scheduledTextMatches(want, e));
          await click(target, await waitFor(target, { dialog: true, label: ['Dismiss', 'Cancel'], exact: true }, 5000)).catch(() => {});
        } catch { /* retry until deadline */ }
      }
    });
    return { ok: true, scheduledFor: new Date(at).toISOString(), verified, timings: { ...(currentAction?.timings || {}) } };
  });
}

// Composer > clock > "Scheduled (N)" tab, then wheel-scroll until the lazy list stops growing.
// Returns true if the scheduled posts modal was opened, false if 0 scheduled posts exist.
async function openScheduled(target) {
  let hasScheduled = false;
  await runStep('open_scheduled', 'Opening scheduled posts...', 30, async () => {
    // If Scheduled posts list is already open, nothing to click
    const alreadyOpen = await find(target, { scheduledCount: true });
    if (alreadyOpen && alreadyOpen.count > 0) {
      hasScheduled = true;
      return;
    }

    // Wait briefly for composer editor to be ready so footer buttons are rendered
    await waitFor(target, { editor: true }, 15000).catch(() => {});

    // Look for viewScheduled (count link/button like "3" or "View scheduled") or scheduleClock
    let btn = (await find(target, { viewScheduled: true })) || (await find(target, { scheduleClock: true }));
    if (!btn) {
      btn = await waitFor(target, { viewScheduled: true }, 2000).catch(() => null)
        || await waitFor(target, { scheduleClock: true }, 2000).catch(() => null);
    }
    if (!btn) return;

    await click(target, btn);

    // If we clicked clock or viewScheduled, check if "Scheduled" tab needs clicking
    const schedTab = await waitFor(target, { label: 'Scheduled' }, 3000).catch(() => null);
    if (schedTab) {
      await click(target, schedTab);
      hasScheduled = true;
    } else {
      // If we clicked viewScheduled, we are already in the scheduled view.
      // If we clicked clock and there is no Scheduled tab, user has 0 scheduled posts.
      const isClock = !btn.label || !/^\d+$|scheduled/i.test(btn.label);
      if (isClock) {
        await click(target, await waitFor(target, { dialog: true, label: ['Dismiss', 'Cancel'], exact: true }, 2000)).catch(() => {});
        return;
      }
      hasScheduled = true;
    }
    await sleep(2000);
  });

  if (!hasScheduled) return false;

  // Stop when all N from the "Scheduled (N)" tab are loaded, or the count stops growing.
  await runStep('scroll', 'Loading scheduled posts list...', 60, async () => {
    let prev = -1;
    for (let stable = 0, loops = 0; stable < 3 && loops < 10; loops++) {
      const res = await find(target, { scheduledCount: true });
      if (!res) return;
      const { count, total, x, y } = res;
      if (!count || (total != null && count >= total)) return; // unknown total: rely on "stopped growing"
      stable = count === prev ? stable + 1 : 0;
      prev = count;
      await moveMouse(target, x, y);
      await cdp(target, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: rand(300, 500) });
      await sleep(rand(700, 1200));
    }
  });

  return true;
}

function listScheduled() {
  return inComposer(async (target) => {
    const hasScheduled = await openScheduled(target);
    if (!hasScheduled) {
      if (currentAction) {
        currentAction.timings.scroll_ms = 0;
        currentAction.timings.extract_ms = 0;
      }
      await click(target, await waitFor(target, { dialog: true, label: ['Dismiss', 'Cancel', 'Close'], exact: true }, 2000)).catch(() => {});
      return [];
    }
    return runStep('extract', 'Extracting scheduled items...', 95, () => find(target, { scheduled: true }));
  });
}

// `when` must be the exact string from listScheduled, e.g. "Thu, Oct 15, 2026 at 7:45 AM".
function deleteScheduled({ when }) {
  return inComposer(async (target) => {
    const hasScheduled = await openScheduled(target);
    if (!hasScheduled) throw new Error(`No scheduled post at "${when}"`);
    const dots = await runStep('find', `Locating scheduled post (${when})...`, 40, async () => {
      const d = await find(target, { scheduledMenu: when });
      if (!d) throw new Error(`No scheduled post at "${when}"`);
      if (d.error) throw new Error(d.error);
      return d;
    });
    await click(target, dots);
    // Re-find right before each click: a closed menu must never turn into a click on another post.
    // Menu item "Delete post" and confirm button "Delete Post" match the same (case-insensitive) label.
    await click(target, await waitFor(target, { label: 'Delete post', exact: true }, 5000));
    const confirm = await waitFor(target, { dialog: true, label: 'Delete Post', exact: true }, 5000);
    await submitAndVerify(async () => {
      await runStep('delete', 'Deleting post...', 75, async () => {
        await click(target, confirm);
        await sleep(2000);
      });
      await runStep('verify', 'Verifying post removal...', 95, async () => {
        const items = await find(target, { scheduled: true });
        if (!Array.isArray(items)) throw new Error('Scheduled list could not be read after delete');
        if (items.some((p) => p.when === when)) throw new Error(`Post at "${when}" still listed after delete`);
      });
    });
    return { ok: true, deleted: when, timings: { ...(currentAction?.timings || {}) } };
  });
}

// ---------- People ----------

async function loadUrl(tabId, url) {
  const before = (await chrome.tabs.get(tabId)).url;
  await chrome.tabs.update(tabId, { url });
  // The old page still reports "complete" for a moment; wait until the tab is actually on a new URL.
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    const t = await chrome.tabs.get(tabId);
    if (t.status === 'loading' || (t.url !== before && t.status === 'complete')) break;
    await sleep(100);
  }
  await waitTabLoaded(tabId);
}

async function navigate(target, url) {
  await loadUrl(target.tabId, url);
  await jitter(1500, 3000);
  await assertSafe(target);
}

// Wheel down like a reader until the page stops growing (lazy sections, result cards).
async function scrollToBottom(target, maxSteps = 25) {
  for (let i = 0, stable = 0; i < maxSteps && stable < 2; i++) {
    const { atBottom, height } = await find(target, { scroll: true });
    const x = rand(400, 700);
    const y = rand(300, 500);
    await moveMouse(target, x, y);
    await cdp(target, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: rand(400, 800) });
    await sleep(rand(600, 1300));
    const after = await find(target, { scroll: true });
    stable = atBottom && after.height === height ? stable + 1 : 0;
  }
}

const NETWORK = { 1: 'F', 2: 'S', 3: 'O' };

function searchPeople({ keywords, title, company, network, page = 1 }) {
  const u = new URL('https://www.linkedin.com/search/results/people/');
  if (keywords) u.searchParams.set('keywords', keywords);
  if (title) u.searchParams.set('titleFreeText', title);
  if (company) u.searchParams.set('company', company);
  if (network?.length) u.searchParams.set('network', JSON.stringify(network.map((n) => NETWORK[n])));
  if (page > 1) u.searchParams.set('page', String(page));
  return inTab(u.href, async (target) => {
    await scrollToBottom(target, 8);
    const results = await find(target, { people: true });
    const next = await find(target, { label: 'Next', exact: true });
    return { page, results, hasNext: !!next && !next.disabled };
  });
}

const profileUrl = (p) => {
  const u = new URL(p, 'https://www.linkedin.com');
  if (u.hostname !== 'www.linkedin.com' || !/^\/in\/[^/]+\/?$/.test(u.pathname)) throw new Error(`Not a profile URL: ${p}`);
  return `https://www.linkedin.com${u.pathname.replace(/\/?$/, '/')}`;
};

async function readProfile(target, { details = true } = {}) {
  await scrollToBottom(target);
  const p = await find(target, { profile: true });
  if (!p) throw new Error('Profile did not load');
  if (details) {
    // "Show all" pages hold the full experience/education/skills lists.
    for (const path of p.details) {
      await navigate(target, `https://www.linkedin.com${path}`);
      await scrollToBottom(target, 10);
      const section = path.match(/\/details\/([^/]+)/)[1];
      p.sections[`details:${section}`] = await find(target, { text: true });
    }
  }
  delete p.details;
  return p;
}

function getProfile({ profile, details }) {
  return inTab(profileUrl(profile), (target) => readProfile(target, { details }));
}

// Only the target's top-card actions can confirm an invitation; an unrelated
// "Pending" elsewhere on the page is not evidence about this profile.
async function invitationPending(target) {
  const profile = await find(target, { profile: true });
  return !!profile?.actions?.some((action) => /^(pending|withdraw)/i.test(action));
}

async function waitInvitationPending(target, timeout = 15000) {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(500)) {
    if (await invitationPending(target)) return;
  }
  await assertSafe(target);
  throw new Error('Pending state not found on the target profile');
}

async function connectPerson({ profile, note }) {
  return inTab(profileUrl(profile), async (target) => {
    const p = await waitFor(target, { profile: true }, 20000);
    const invite = `Invite ${p.name} to connect`;
    if (p.actions.some((a) => /^Pending|withdraw/i.test(a))) return { status: 'already pending', name: p.name };

    let btn = await find(target, { label: invite, exact: true });
    if (!btn) {
      // Connect is hidden under "More" when Follow is the primary action.
      const more = await find(target, { profileAction: 'More' });
      if (more) {
        await click(target, more);
        // Menu item is <a role=menuitem>Connect</a>; its aria-label sits on a non-clickable child.
        btn = await waitFor(target, { label: [invite, 'Connect'], exact: true, menuitem: true }, 5000).catch(() => null);
      }
    }
    if (!btn) {
      if (p.top.some((l) => /·\s*1st|• 1st/.test(l))) return { status: 'already connected', name: p.name };
      throw new Error(`Connect not found for ${p.name}, neither on the profile nor under More`); // keeps tab open
    }
    // Connect can send immediately, so failure to observe its result is ambiguous.
    const state = await submitAndVerify(async () => {
      await click(target, btn);
      for (const end = Date.now() + 10000; Date.now() < end; await sleep(500)) {
        if (await find(target, { dialog: true, label: ['Add a note', 'Send without a note', 'Send invitation', 'Send'] })
          || await find(target, { label: ['Add a note', 'Send without a note', 'Send invitation'] })) return 'dialog';
        if (await invitationPending(target)) return 'pending';
      }
      throw new Error('Neither invite dialog nor Pending appeared after Connect');
    });
    let noteSent = false;
    if (state === 'dialog') {
      if (/email/i.test(((await find(target, { dialog: true, text: true })) || []).join(' '))) {
        const closeBtn = await waitFor(target, { dialog: true, label: ['Dismiss', 'Cancel', 'Close'], exact: true }, 5000).catch(() => null);
        if (closeBtn) await click(target, closeBtn);
        throw new Error('LinkedIn requires their email to connect');
      }
      if (note) {
        let addBtn = (await waitFor(target, { dialog: true, label: ['Add a note', 'Add note'], exact: true }, 5000).catch(() => null))
          || (await waitFor(target, { label: ['Add a note', 'Add note'], exact: true }, 3000).catch(() => null));
        if (addBtn) {
          await click(target, addBtn);
          await sleep(600);
        }
        let field = (await waitFor(target, { dialog: true, invitationNote: true }, 8000).catch(() => null))
          || (await waitFor(target, { invitationNote: true }, 3000).catch(() => null));
        if (!field && addBtn) {
          const retryBtn = (await find(target, { dialog: true, label: ['Add a note', 'Add note'], exact: true }))
            || (await find(target, { label: ['Add a note', 'Add note'], exact: true }));
          if (retryBtn) {
            await click(target, retryBtn);
            await sleep(600);
            field = (await waitFor(target, { dialog: true, invitationNote: true }, 5000).catch(() => null))
              || (await waitFor(target, { invitationNote: true }, 3000).catch(() => null));
          }
        }
        if (!field) {
          const closeBtn = await waitFor(target, { dialog: true, label: ['Dismiss', 'Cancel', 'Close'], exact: true }, 5000).catch(() => null);
          if (closeBtn) await click(target, closeBtn).catch(() => {});
          throw new Error('No note field (free personalized-note limit used?). Nothing sent; retry without note.');
        }
        const noteText = note.replace(/\s*\n\s*/g, ' ');
        if (normText(field.value)) throw new Error('Invitation note already has a draft; not overwriting it');
        await click(target, field);
        await typeText(target, noteText);
        let entered;
        for (const end = Date.now() + 5000; Date.now() < end; await sleep(250)) {
          entered = (await find(target, { dialog: true, invitationNote: true })) || (await find(target, { invitationNote: true }));
          if (entered?.send) break;
        }
        if (!entered || normText(entered.value) !== normText(noteText)) throw new Error('Invitation note was not entered correctly; nothing sent');
        if (!entered.send) throw new Error('Invitation Send button not found or disabled; nothing sent');
        await submitAndVerify(async () => {
          await click(target, entered.send);
          await waitInvitationPending(target);
        });
        noteSent = true;
      } else {
        const sendBtn = await waitFor(target, { dialog: true, label: ['Send without a note', 'Send'], exact: true }, 5000, { enabled: true });
        await submitAndVerify(async () => {
          await click(target, sendBtn);
          await waitInvitationPending(target);
        });
      }
    }
    return { status: 'invited', name: p.name, noteSent };
  });
}

// ---------- Jobs ----------

const POSTED = { day: 'r86400', week: 'r604800', month: 'r2592000' };

// LinkedIn's AI job search (/jobs/search-results/) ignores location and f_WT, so they also go into the query text.
function searchJobs({ keywords, location, remote, easyApply, postedWithin, page = 1 }) {
  const u = new URL('https://www.linkedin.com/jobs/search-results/');
  u.searchParams.set('keywords', [keywords, remote && 'remote', location && `in ${location}`].filter(Boolean).join(' '));
  if (location) u.searchParams.set('location', location);
  if (remote) u.searchParams.set('f_WT', '2');
  if (easyApply) u.searchParams.set('f_AL', 'true');
  if (postedWithin) u.searchParams.set('f_TPR', POSTED[postedWithin]);
  if (page > 1) u.searchParams.set('start', String((page - 1) * 25));
  return inTab(u.href, async (target) => {
    let res = await waitFor(target, { jobs: true }, 20000);
    const seen = new Map();
    for (let stable = 0; stable < 2; ) {
      const before = seen.size;
      for (const j of res.items) if (!seen.has(j.id)) seen.set(j.id, j);
      stable = seen.size === before ? stable + 1 : 0;
      if (!res.wheel) break;
      await wheel(target, res.wheel, rand(600, 1000));
      res = (await find(target, { jobs: true })) || { items: [], wheel: null };
    }
    return { page, jobs: [...seen.values()] };
  });
}

const jobUrl = (j) => {
  const id = String(j).match(/(?:jobs\/view\/|currentJobId=|^)(\d{6,})/)?.[1];
  if (!id) throw new Error(`Not a job id/URL: ${j}`);
  return `https://www.linkedin.com/jobs/view/${id}/`;
};

function getJob({ job }) {
  return inTab(jobUrl(job), async (target) => {
    const j = await waitFor(target, { job: true }, 20000);
    delete j.save;
    return { url: jobUrl(job), ...j };
  });
}

// ponytail: first page of the tracker only; add scrolling/paging when a stage holds more than ~10 jobs that matter.
function jobTracker({ stage = 'applied' }) {
  if (!['saved', 'applied', 'interview', 'archived'].includes(stage)) throw new Error(`Unknown stage: ${stage}`);
  return inTab(`https://www.linkedin.com/jobs-tracker/?stage=${stage}`, async (target) =>
    ({ stage, jobs: await waitFor(target, { tracker: true }, 20000) }));
}

// Saving is private (only you see Saved jobs), so it is not counted as an outward action.
function saveJob({ job }) {
  return inTab(jobUrl(job), async (target) => {
    const j = await waitFor(target, { job: true }, 20000);
    if (j.saved) return { status: 'already saved', url: jobUrl(job) };
    if (!j.save) throw new Error('Save button not found');
    await click(target, j.save);
    await sleep(1500);
    if (!(await find(target, { job: true })).saved) throw new Error('Save did not take effect');
    return { status: 'saved', url: jobUrl(job) };
  });
}

// Easy Apply, prepare only. The walker (apply.js) can click Next/Review and nothing else; Submit is never clicked.
const evalApply = async (target, op) => {
  let value;
  try {
    const { result, exceptionDetails } = await cdp(target, 'Runtime.evaluate', { expression: `(${pageApply})(${JSON.stringify(op)})`, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || 'evaluate failed');
    value = result.value;
  } catch (e) {
    if (!isExtensionAccessError(e)) throw e;
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: target.tabId },
      world: 'MAIN',
      func: pageApply,
      args: [op],
    });
    value = res?.result;
  }
  if (value?.error) throw new Error(value.error);
  return value;
};
const clickApplyEl = async (target, el) => {
  try {
    await click(target, el);
  } catch (e) {
    if (!isExtensionAccessError(e)) throw e;
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: target.tabId },
      world: 'MAIN',
      func: (px, py) => {
        const hit = document.elementFromPoint(px, py);
        const btn = hit?.closest?.('button, a, [role="button"]') || hit;
        if (!btn) return { ok: false, error: 'Element not found at coordinates for fallback click' };
        if (/submit\s+application/i.test((btn.innerText || btn.textContent || btn.getAttribute?.('aria-label') || '').trim())) {
          return { ok: false, error: 'Refusing to click the final Submit button: the user submits themselves' };
        }
        btn.click();
        return { ok: true };
      },
      args: [el.x, el.y],
    });
    if (!res?.result?.ok) throw new Error(res?.result?.error || 'Fallback click failed');
    await jitter(300, 700);
  }
};
const applyDriver = (target) => ({
  state: () => evalApply(target, { read: true }),
  fill: (key, value) => evalApply(target, { fill: { key, value } }),
  resume: (name) => evalApply(target, { resume: name }),
  follow: (on) => evalApply(target, { follow: on }),
  clickNav: async (b) => { guardLabel(b.label); await clickApplyEl(target, b); },
  settle: () => sleep(1200),
});

// Read-only: the dialog that is already open in the current LinkedIn tab.
async function applyState() {
  return toView(await applyDriver(await linkedinTab()).state(), {});
}

function prepareApply({ job, resume, phone, follow, answers }) {
  return inTab(jobUrl(job), async (target) => {
    await waitFor(target, { job: true }, 20000);
    await clickApplyEl(target, await evalApply(target, { open: true }));
    await sleep(1500);
    await evalApply(target, { read: true }); // throws if the dialog did not open
    return walkApply(applyDriver(target), { resume, phone, follow, answers });
  });
}

// ---------- Notifications ----------

const ACTIONABLE = new Set(['reply', 'mention', 'comment']);

function listNotifications({ limit = 30, actionableOnly = false }) {
  return inTab('https://www.linkedin.com/notifications/', async (target) => {
    const seen = new Map();
    for (let stable = 0; stable < 2; ) {
      const before = seen.size;
      for (const n of await find(target, { notifications: true })) {
        const key = `${n.text}|${n.time}`;
        if (!seen.has(key)) seen.set(key, n);
      }
      stable = seen.size === before ? stable + 1 : 0;
      const matching = actionableOnly ? [...seen.values()].filter((n) => ACTIONABLE.has(n.kind)).length : seen.size;
      if (matching >= limit || stable >= 2) break;
      await wheel(target, { x: rand(500, 800), y: rand(300, 500) }, rand(600, 1000));
    }
    return [...seen.values()].filter((n) => !actionableOnly || ACTIONABLE.has(n.kind)).slice(0, limit);
  });
}

// ---------- Invitations ----------

const INVITES_URL = (dir) => `https://www.linkedin.com/mynetwork/invitation-manager/${dir}/`;

function listInvitations({ direction = 'received', limit = 50 }) {
  return inTab(INVITES_URL(direction), async (target) => {
    const seen = new Map();
    for (let stable = 0; seen.size < limit && stable < 2; ) {
      const before = seen.size;
      for (const i of await find(target, { invitations: true })) if (!seen.has(i.profile)) seen.set(i.profile, i);
      stable = seen.size === before ? stable + 1 : 0;
      if (seen.size >= limit) break;
      const more = await find(target, { label: ['Load more', 'Show more'] });
      if (more && !more.disabled) {
        await click(target, more);
        await sleep(rand(700, 1300));
        stable = 0;
        continue;
      }
      const pt = (await find(target, { invitationsScroll: true })) || { x: rand(500, 800), y: rand(300, 500) };
      await wheel(target, pt, rand(600, 1000));
    }
    return [...seen.values()].slice(0, limit);
  });
}

// Scrolls the invitation list until the card for `profile` shows its `label` button.
async function findInvitation(target, profile, label) {
  for (let i = 0; i < 15; i++) {
    const hit = await find(target, { invitationAction: { profile, label } });
    if (hit) return hit;
    await wheel(target, { x: rand(500, 800), y: rand(300, 500) }, rand(600, 1000));
  }
  throw new Error(`No invitation with "${label}" for ${profile}`);
}

function respondInvitation({ profile, action }) {
  const label = action === 'accept' ? 'Accept' : 'Ignore';
  return inTab(INVITES_URL('received'), async (target) => {
    const button = await findInvitation(target, profileUrl(profile), label);
    return submitAndVerify(async () => {
      await click(target, button);
      await sleep(2000);
      if (await find(target, { invitationAction: { profile: profileUrl(profile), label } })) throw new Error(`${label} did not take effect`);
      return { status: action === 'accept' ? 'accepted' : 'ignored', profile };
    });
  });
}

// LinkedIn won't let you re-invite a withdrawn person for ~3 weeks.
// Several profiles are handled in one tab with human pauses; per-profile failures don't stop the batch.
function withdrawInvitations({ profiles }) {
  return inTab(INVITES_URL('sent'), async (target) => {
    const results = [];
    for (const [i, raw] of profiles.entries()) {
      const profile = profileUrl(raw);
      try {
        await click(target, await findInvitation(target, profile, 'Withdraw'));
        // Confirmation dialog: "Withdraw invitation?" -> Withdraw.
        const confirm = await waitFor(target, { dialog: true, label: ['Withdraw', 'Withdraw invitation'] }, 5000).catch(() => null);
        if (confirm) await click(target, confirm);
        await waitGone(target, { invitationAction: { profile, label: 'Withdraw' } }, 10000)
          .catch(() => { throw new Error('did not take effect'); });
        results.push({ profile, status: 'withdrawn' });
      } catch (e) {
        if (e.code === 'HALT') throw e; // security check: abort the whole batch
        results.push({ profile, status: 'failed', error: e.message });
        await assertSafe(target);
      }
      if (i < profiles.length - 1) await sleep(rand(6000, 14000));
    }
    return { withdrawn: results.filter((r) => r.status === 'withdrawn').length, results };
  });
}

// ---------- Messaging ----------

const MESSAGING_URL = 'https://www.linkedin.com/messaging/';

async function wheel(target, { x, y }, deltaY) {
  await moveMouse(target, x, y);
  await cdp(target, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY });
  await sleep(rand(700, 1300));
}

// Wheel the conversation list, collecting items as they render (scrolled-past ones get emptied again),
// until `limit` are collected or nothing new shows up.
async function loadConversations(target, limit, unreadOnly = false) {
  const seen = new Map();
  let res = await waitFor(target, { conversations: true }, 20000);
  for (let stable = 0; ; ) {
    const before = seen.size;
    for (const c of res.items) if (!seen.has(c.name + c.time)) seen.set(c.name + c.time, c);
    stable = seen.size === before ? stable + 1 : 0;
    const matching = unreadOnly ? [...seen.values()].filter((c) => c.unread).length : seen.size;
    if (matching >= limit || stable >= 2 || !res.wheel) break;
    await wheel(target, res.wheel, rand(500, 900));
    res = (await find(target, { conversations: true })) || { items: [], wheel: null };
  }
  return [...seen.values()];
}

function listConversations({ limit = 20, unreadOnly = false }) {
  return inTab(MESSAGING_URL, async (target) => {
    const items = await loadConversations(target, limit, unreadOnly);
    return items.filter((c) => !unreadOnly || c.unread).slice(0, limit);
  });
}

// Opens a chat by profile (top-card "Message", works for any 1st-degree connection)
// or by exact conversation name from the messaging list.
async function openChat(target, { name, profile }) {
  let expected = name;
  if (profile) {
    expected = (await waitFor(target, { profile: true }, 20000)).name;
    const btn = await waitFor(target, { profileAction: 'Message' }, 20000)
      .catch(() => { throw new Error('No "Message" button on this profile (not a connection?)'); });
    await click(target, btn);
  } else {
    let hit = null;
    const seen = new Set();
    for (let tries = 0, stable = 0; !hit && tries < 15 && stable < 2; tries++) {
      hit = await find(target, { conversation: name });
      if (hit?.error) throw new Error(hit.error);
      if (hit) break;
      const { items, wheel: w } = await waitFor(target, { conversations: true }, 20000);
      const before = seen.size;
      for (const item of items) seen.add(`${item.name}\u0000${item.time}`);
      stable = seen.size === before ? stable + 1 : 0;
      if (!w || stable >= 2) break;
      await wheel(target, w, rand(500, 900));
    }
    if (!hit) throw new Error(`No conversation named "${name}". Use the person's profile URL instead.`);
    await click(target, hit);
  }
  // /messaging/ auto-opens the latest chat; never act until the header shows the right person.
  const chatSpec = { chat: true, chatName: expected, ...(profile && { chatProfile: new URL(profileUrl(profile)).pathname }) };
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const chat = await find(target, chatSpec);
    if (chat?.error) throw new Error(chat.error);
    if (chat && chat.title.replace(/\s+/g, ' ').trim().toLowerCase() === expected.replace(/\s+/g, ' ').trim().toLowerCase()) return { ...chat, chatSpec };
    await sleep(500);
  }
  throw new Error(`Chat with "${expected}" did not open`);
}

const chatUrl = ({ name, profile }) => {
  if (!name === !profile) throw new Error('Give exactly one of `name` or `profile`');
  return profile ? profileUrl(profile) : MESSAGING_URL;
};

function readConversation({ name, profile, limit = 30 }) {
  return inTab(chatUrl({ name, profile }), async (target) => {
    let chat = await openChat(target, { name, profile });
    if (chat.inmailDraft) return { messages: [], inmailDraft: true };
    // Older messages load when scrolling up.
    for (let stable = 0; chat.messages.length < limit && !chat.atTop && stable < 2; ) {
      await wheel(target, chat.wheel, -rand(500, 900));
      const next = await find(target, chat.chatSpec);
      if (!next) throw new Error('Conversation disappeared while reading');
      stable = next.messages.length === chat.messages.length ? stable + 1 : 0;
      chat = { ...next, chatSpec: chat.chatSpec };
    }
    return { messages: chat.messages.slice(-limit) };
  });
}

// Attaches a local file via the composer's paperclip; waits until its chip shows and the upload is done.
async function attachToChat(target, file, chatSpec) {
  // Re-read on every attempt: the composer may still be moving or re-rendering after the chat opened.
  const paperclip = async () => {
    const chat = await find(target, chatSpec);
    if (chat?.error) throw new Error(chat.error);
    if (!chat?.attach) throw new Error('Attachment button not found in the recipient conversation');
    return chat.attach;
  };
  await chooseFiles(target, [file], [paperclip, async () => {
    await cdp(target, 'Page.bringToFront');
    return paperclip();
  }], 10000);
  const base = file.split('/').pop();
  const end = Date.now() + 2 * 60000;
  while (Date.now() < end) {
    const c = await find(target, chatSpec);
    if (c?.formText.includes(base) && !c.uploading) return;
    await sleep(500);
  }
  throw new Error(`Attachment "${base}" did not finish uploading`);
}

function sendMessage({ name, profile, text, attachment }) {
  return inTab(chatUrl({ name, profile }), async (target) => {
    const chat = await openChat(target, { name, profile });
    if (chat.editorText) throw new Error('Chat box already has a draft; not overwriting it');
    if (attachment) {
      // Fails before any text is typed, so nothing is ever sent without the file.
      await attachToChat(target, attachment, chat.chatSpec).catch((e) => { throw new Error(`Attachment failed, nothing sent: ${e.message}`); });
    }
    const editorChat = await find(target, chat.chatSpec);
    if (editorChat?.error) throw new Error(editorChat.error);
    if (!editorChat) throw new Error('Recipient conversation disappeared; nothing sent');
    if (editorChat.editorText) throw new Error('Chat box already has a draft; not overwriting it');
    await click(target, editorChat.editor);
    await typeText(target, text, { shiftNewlines: true });
    await jitter(600, 1400);
    const ready = await find(target, chat.chatSpec);
    if (ready?.error) throw new Error(ready.error);
    if (!ready) throw new Error('Recipient conversation disappeared; nothing sent');
    if (normText(ready.editorText) !== normText(text)) throw new Error('Message text does not match the recipient composer; nothing sent');
    if (ready.inmailDraft && !ready.send) throw new Error('InMail Send button is unavailable or disabled; nothing sent');
    return submitAndVerify(async () => {
      const wasInmail = !!ready.inmailDraft;
      if (ready.send) await click(target, ready.send);
      else await pressEnter(target); // "Press Enter to Send" mode has no Send button
      const probe = text.replace(/\s+/g, ' ').trim().slice(0, 40);
      const end = Date.now() + 15000;
      while (Date.now() < end) {
        await assertSafe(target);
        let c = await find(target, chat.chatSpec);
        if (!c && wasInmail && chat.chatSpec?.chatName) {
          c = await find(target, { chat: true, chatName: chat.chatSpec.chatName });
        }
        const last = c?.messages.at(-1);
        if (c && !c.editorText && last?.text.replace(/\s+/g, ' ').includes(probe)) return { status: 'sent', to: name || profile };
        if (wasInmail && !c && chat.chatSpec?.chatName) {
          const listHit = await find(target, { conversation: chat.chatSpec.chatName });
          if (listHit) return { status: 'sent', to: name || profile };
        }
        await sleep(500);
      }
      throw new Error('Message not confirmed as sent');
    });
  });
}

// ---------- Posts & comments ----------

// Own profile path, e.g. "/in/some-slug/". /in/me/ redirects to it.
async function myProfile(target) {
  const { cli_me: me } = await chrome.storage.local.get('cli_me');
  if (me) return me;
  await navigate(target, 'https://www.linkedin.com/in/me/');
  const path = new URL((await chrome.tabs.get(target.tabId)).url).pathname.match(/^\/in\/[^/]+\//)?.[0];
  if (!path || path === '/in/me/') throw new Error('Could not resolve own profile');
  await chrome.storage.local.set({ cli_me: path });
  return path;
}

// Accepts /feed/update/urn:li:activity:N/ and share links like /posts/name_slug-activity-N-xxxx/ (or ugcPost-N).
const postUrn = (p) => {
  const s = decodeURIComponent(String(p));
  const m = s.match(/urn:li:(activity|ugcPost|share):(\d+)/) || s.match(/[-_](activity|ugcPost|share)-(\d+)/);
  if (!m) throw new Error(`Not a post URL: ${p}`);
  return `urn:li:${m[1]}:${m[2]}`;
};
const postUrl = (p) => `https://www.linkedin.com/feed/update/${postUrn(p)}/`;
const postAnalyticsUrl = (p) => `https://www.linkedin.com/analytics/post-summary/${postUrn(p)}/`;

// feed: 'all' = own posts, 'reactions' = posts you liked/reacted to.
async function loadMyPosts(target, limit, feed = 'all', excludeHiring = false) {
  const me = await myProfile(target);
  await navigate(target, `https://www.linkedin.com${me}recent-activity/${feed}/`);
  return collectPosts(target, limit, excludeHiring, me);
}

async function collectPosts(target, limit, excludeHiring = false, me = null) {
  const seen = new Map();
  for (let stable = 0; seen.size < limit && stable < 6; ) {
    const before = seen.size;
    for (const p of await find(target, { posts: true, excludeHiring, me })) {
      const key = p.url || `${p.author}|${p.text.slice(0, 200)}`;
      if (!seen.has(key)) seen.set(key, p);
    }
    stable = seen.size === before ? stable + 1 : 0;
    if (seen.size < limit) {
      await wheel(target, { x: rand(500, 800), y: rand(300, 500) }, rand(1500, 2500));
      await sleep(rand(800, 1400));
    }
  }
  return [...seen.values()].slice(0, limit);
}

// Post search, e.g. hiring posts. Search cards carry post URLs when resolved.
function searchPosts({ keywords, datePosted, limit = 10, excludeHiring = false }) {
  const u = new URL('https://www.linkedin.com/search/results/content/');
  u.searchParams.set('keywords', keywords);
  if (datePosted) u.searchParams.set('datePosted', `"${datePosted}"`);
  return inTab(u.href, async (target) => {
    for (let i = 0; i < 40 && !(await find(target, { posts: true, excludeHiring })).length; i++) await sleep(500);
    return collectPosts(target, limit, excludeHiring);
  });
}

function listMyPosts({ limit = 10, feed = 'all', excludeHiring = false, profile }) {
  if (!['all', 'reactions'].includes(feed)) throw new Error(`Unknown feed: ${feed}`);
  if (profile) {
    const slug = new URL(profile).pathname.match(/^\/in\/[^/]+/)?.[0];
    if (!slug) throw new Error(`Not a profile URL: ${profile}`);
    // me = null: the first profile link on a card is its author.
    const url = `https://www.linkedin.com${slug}/recent-activity/all/`;
    return inTab(url, async (target) => {
      for (let i = 0; i < 40 && !(await find(target, { posts: true, excludeHiring })).length; i++) await sleep(500);
      return collectPosts(target, limit, excludeHiring);
    });
  }
  return inTab(FEED_URL, (target) => loadMyPosts(target, limit, feed, excludeHiring));
}

function postAnalytics({ post }) {
  const urn = postUrn(post);
  const analyticsUrl = postAnalyticsUrl(post);
  return inTab(analyticsUrl, async (target) => {
    const res = await waitFor(target, { postAnalytics: true }, 15000);
    if (res?.error) throw new Error(res.error);
    return {
      url: postUrl(urn),
      analyticsUrl,
      urn,
      ...res,
    };
  });
}

// Opens a post, expands every collapsed reply/comment list, returns threads with needsReply flags.
async function readComments(target, url, me) {
  await navigate(target, url);
  // On the post's own page comments load as you scroll; collapsed replies need their expander clicked.
  for (let i = 0; i < 20; i++) {
    await scrollToBottom(target);
    const more = await find(target, { expander: true });
    if (!more) break;
    await click(target, more);
    await sleep(rand(1000, 1800));
  }
  const threads = await find(target, { comments: true });
  for (const t of threads) {
    const last = t.replies.at(-1) || t;
    t.needsReply = last.profile !== me; // someone else spoke last in this thread
    t.involved = [t, ...t.replies].some((c) => c.profile === me); // on others' posts, only these concern you
    t.replyTo = last.id; // Reply under the last comment pre-mentions its author
  }
  return threads;
}

function getComments({ post }) {
  return inTab(FEED_URL, async (target) => {
    const me = await myProfile(target);
    return { me, threads: await readComments(target, postUrl(post), me) };
  });
}

// Scans own recent posts that have comments and returns threads where someone else spoke last.
function unansweredComments({ posts = 5 }) {
  return inTab(FEED_URL, async (target) => {
    const me = await myProfile(target);
    const out = [];
    for (const p of (await loadMyPosts(target, posts)).filter((x) => x.comments > 0)) {
      const threads = (await readComments(target, p.url, me)).filter((t) => t.needsReply);
      if (threads.length) out.push({ post: p.url, text: p.text.slice(0, 120), threads });
    }
    return out;
  });
}

const commentIds = async (target) => new Set((await find(target, { comments: true }))
  .flatMap((t) => [t, ...t.replies]).map((c) => c.id));

// Waits until a NEW comment of ours (id not in `before`) containing `text` appears on the page.
// `before` matters: short texts like "Thanks!" also match our earlier comments.
async function confirmMyComment(target, me, text, before) {
  const probe = text.replace(/\s+/g, ' ').trim().slice(0, 40);
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const threads = await find(target, { comments: true });
    const mine = threads.flatMap((t) => [t, ...t.replies])
      .find((c) => !before.has(c.id) && c.profile === me && c.text.replace(/\s+/g, ' ').includes(probe));
    if (mine) return mine.id;
    await sleep(700);
  }
  throw new Error('Comment not confirmed (check the post)');
}

// Tab is opened on the post itself; myProfile may detour to /in/me/ once (then cached), so come back.
async function meOnPost(target, url) {
  const me = await myProfile(target);
  if ((await chrome.tabs.get(target.tabId)).url.split('?')[0] !== url) await navigate(target, url);
  return me;
}

// Turns a missing element on a comment tool's page into a precise reason instead of "Element not found".
async function postProblem(target, what) {
  const gone = await find(target, { postGone: true }).catch(() => null);
  if (gone) return new Error(`POST_UNAVAILABLE: "${gone}" (post deleted or removed); ${what} impossible, skip it`);
  return null;
}

function commentPost({ post, text }) {
  return inTab(postUrl(post), async (target) => {
    const me = await meOnPost(target, postUrl(post));
    const box = await waitFor(target, { postEditor: true }, 20000).catch(async (e) => {
      throw (await postProblem(target, 'commenting'))
        || new Error(`COMMENTS_RESTRICTED: no comment box on the post (author limited comments, e.g. to 1st-degree connections, or the post is being removed); original: ${e.message}`);
    });
    if (box.text) throw new Error('Comment box already has a draft; not overwriting it');
    await click(target, box.editor);
    await typeText(target, text, { shiftNewlines: true });
    await jitter(400, 800);
    const ready = await waitFor(target, { postEditor: true }, 5000);
    if (!ready.submit) throw new Error('Comment button not found or disabled');
    const before = await commentIds(target);
    await jitter(600, 1400);
    return submitAndVerify(async () => {
      await click(target, ready.submit);
      return { status: 'commented', id: await confirmMyComment(target, me, text, before) };
    });
  });
}

function replyComment({ post, commentId, text }) {
  return inTab(postUrl(post), async (target) => {
    const me = await meOnPost(target, postUrl(post));
    for (let i = 0; i < 15 && !(await find(target, { commentReply: commentId })); i++) {
      const more = await find(target, { expander: true });
      if (more) await click(target, more);
      else await wheel(target, { x: rand(500, 800), y: rand(300, 500) }, rand(500, 900));
      await sleep(rand(800, 1500));
    }
    const btn = await find(target, { commentReply: commentId });
    if (!btn) throw (await postProblem(target, 'replying')) || new Error(`Comment ${commentId} not found on the post`);
    await click(target, btn);
    const box = await waitFor(target, { replyEditor: commentId }, 10000);
    await click(target, box.editor);
    // Keep LinkedIn's @mention of the author; type after it.
    await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'End', code: 'End', commands: ['moveToEndOfDocument'] });
    await cdp(target, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End' });
    await typeText(target, text, { shiftNewlines: true });
    const ready = await waitFor(target, { replyEditor: commentId }, 5000);
    if (!ready.submit) throw new Error('Reply button not found or disabled');
    const before = await commentIds(target);
    await jitter(600, 1400);
    return submitAndVerify(async () => {
      await click(target, ready.submit);
      return { status: 'replied', id: await confirmMyComment(target, me, text, before) };
    });
  });
}

function likeComment({ post, commentId }) {
  return inTab(postUrl(post), async (target) => {
    for (let i = 0; i < 15 && !(await find(target, { commentLike: commentId })); i++) {
      const more = await find(target, { expander: true });
      if (more) await click(target, more);
      else await wheel(target, { x: rand(500, 800), y: rand(300, 500) }, rand(500, 900));
      await sleep(rand(800, 1500));
    }
    const btn = await find(target, { commentLike: commentId });
    if (!btn) throw (await postProblem(target, 'liking')) || new Error(`Like button of comment ${commentId} not found on the post (comment deleted, or thread re-rendered after a reply: like BEFORE replying)`);
    if (btn.liked) return { status: 'already_liked', id: commentId };
    await jitter(600, 1400);
    return submitAndVerify(async () => {
      await click(target, btn);
      for (let i = 0; i < 4; i++) {
        await sleep(rand(500, 900));
        if ((await find(target, { commentLike: commentId }))?.liked) return { status: 'liked', id: commentId };
      }
      throw new Error('Like state did not change after the click');
    });
  });
}

// ---------- Safety ----------

// Security checks, logouts and restriction notices: stop everything instead of clicking on.
const DANGER_PATH = /^\/(checkpoint|authwall|uas\/login|login|signup)\b/;

async function assertSafe(target) {
  const { url } = await chrome.tabs.get(target.tabId);
  const path = new URL(url).pathname;
  let reason = DANGER_PATH.test(path) ? `LinkedIn redirected to ${path} (login or security check)` : null;
  if (!reason) {
    const said = await find(target, { danger: true }).catch(() => null);
    if (said) reason = `LinkedIn says: "${said}"`;
  }
  if (!reason) return;
  await chrome.storage.local.set({ cli_halted: { reason, at: Date.now() } });
  throw haltError(reason);
}

// Rate limits live in the service. The extension only refuses outward actions while halted;
// the service clears the halt with {type:'resume'}.
async function outward(fn) {
  const { cli_halted: halted } = await chrome.storage.local.get('cli_halted');
  if (halted) throw haltError(halted.reason);
  return fn();
}

// One composer at a time.
let chain = Promise.resolve();
// A call that never settles must not hold the chain forever: the next call starts after `chainLimit` ms
// (the hung one is orphaned; the service has already failed its job). Read-only tools get a short limit, see READ_ONLY below.
let chainLimit = 20 * 60000;
const serial = (fn) => {
  const p = chain.then(fn), limit = chainLimit;
  chain = Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, limit))]);
  return p;
};

// ---------- Tool handlers ----------

const handlers = {
  post: (args) => serial(() => outward(() => publish(args))),

  schedule(args) {
    if (!(Date.parse(args.at) > Date.now())) throw new Error('`at` must be a future datetime');
    return serial(() => outward(() => publish(args)));
  },

  listScheduled: () => serial(listScheduled),

  deleteScheduled: (args) => serial(() => deleteScheduled(args)),

  searchPeople: (args) => serial(() => searchPeople(args)),

  getProfile: (args) => serial(() => getProfile(args)),

  connect: (args) => serial(() => outward(() => connectPerson(args))),

  listNotifications: (args) => serial(() => listNotifications(args)),

  searchJobs: (args) => serial(() => searchJobs(args)),

  getJob: (args) => serial(() => getJob(args)),

  saveJob: (args) => serial(() => saveJob(args)),

  jobTracker: (args) => serial(() => jobTracker(args)),

  applyState: (args) => serial(() => applyState(args)),

  prepareApply: (args) => serial(() => prepareApply(args)),

  searchPosts: (args) => serial(() => searchPosts(args)),

  listInvitations: (args) => serial(() => listInvitations(args)),

  respondInvitation: (args) => serial(() => respondInvitation(args)),

  withdrawInvitation: (args) => serial(() => withdrawInvitations({ profiles: args.profiles || [args.profile] })),

  listConversations: (args) => serial(() => listConversations(args)),

  readConversation: (args) => serial(() => readConversation(args)),

  sendMessage: (args) => serial(() => outward(() => sendMessage(args))),

  listMyPosts: (args) => serial(() => listMyPosts(args)),

  postAnalytics: (args) => serial(() => postAnalytics(args)),

  getComments: (args) => serial(() => getComments(args)),

  unansweredComments: (args) => serial(() => unansweredComments(args)),

  replyComment: (args) => serial(() => outward(() => replyComment(args))),

  commentPost: (args) => serial(() => outward(() => commentPost(args))),

  likeComment: (args) => serial(() => outward(() => likeComment(args))),

  snapshot: async () => find(await linkedinTab(), { list: true }),

  async readPage({ maxLines = 150 }) {
    const target = await linkedinTab();
    const { url } = await chrome.tabs.get(target.tabId);
    return { url, lines: (await find(target, { text: true })).slice(0, maxLines) };
  },

  async click({ label, exact = false }) {
    const target = await linkedinTab();
    await click(target, await waitFor(target, { label, exact }, 10000));
    return { ok: true };
  },

  async type({ text }) {
    await typeText(await linkedinTab(), text);
    return { ok: true };
  },

  // Group tabs, plus the selected tab if it lives outside the group, or all open LinkedIn tabs.
  async listTabs() {
    const sel = await selectedTab();
    const tabs = await groupTabs();
    if (sel && !tabs.some((t) => t.id === sel.id)) tabs.push(sel);
    if (!tabs.length) {
      const allLinkedin = (await chrome.tabs.query({ url: 'https://*.linkedin.com/*' })).filter((t) => isLinkedin(t.url));
      for (const t of allLinkedin) {
        if (!tabs.some((existing) => existing.id === t.id)) tabs.push(t);
      }
    }
    return tabs.map((t) => ({ tabId: t.id, url: t.url, title: t.title, active: t.active, selected: t.id === sel?.id }));
  },

  async useTab({ tabId }) {
    if (tabId == null) {
      await chrome.storage.local.remove('cli_selectedTab');
      return { ok: true, selected: null };
    }
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!isLinkedin(tab?.url)) throw new Error(`Tab ${tabId} is not an open linkedin.com tab`);
    await chrome.storage.local.set({ cli_selectedTab: tabId });
    return { ok: true, selected: tabId };
  },
};

// Read-only tools release the chain after 3 min. serial() runs synchronously inside the handler, so chainLimit can be set around the call.
// Keep in sync with READ_ONLY in src/tools.ts (tests/queue.test.ts checks it).
const READ_ONLY = ['listScheduled', 'searchPeople', 'getProfile', 'listNotifications', 'searchJobs', 'getJob', 'jobTracker',
  'searchPosts', 'listInvitations', 'listConversations', 'readConversation', 'listMyPosts', 'postAnalytics', 'getComments',
  'unansweredComments', 'snapshot', 'readPage', 'listTabs', 'useTab', 'applyState'];
for (const name of READ_ONLY) {
  const h = handlers[name];
  if (h) handlers[name] = (args) => { chainLimit = 3 * 60000; try { return h(args); } finally { chainLimit = 20 * 60000; } };
}

// ---------- Boot ----------

// Keep the MV3 service worker alive while connected
setInterval(() => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    chrome.runtime.getPlatformInfo(() => {});
  }
}, 10000);

chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg === 'reconnect') return connect();
  if (msg === 'reconnectNow') { // port changed: drop the current socket, connect with the new URL
    const old = ws;
    ws = null;
    old?.close();
    connect();
    return;
  }
  // Popup: tab list and "Use here" share the tool handlers.
  if (msg?.tool === 'listTabs' || msg?.tool === 'useTab') {
    handlers[msg.tool](msg.args || {}).then((result) => reply({ result }), (e) => reply({ error: e.message }));
    return true;
  }
});
setConnected(false);
connect();
