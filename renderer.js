'use strict';
/* Journey Relay — renderer: panes, relay engine, questions, summary, moderator agent */

const $ = (s, r = document) => r.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const short = (s, n = 140) => { s = norm(s); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
class Stop extends Error { constructor() { super('stopped'); } }

// ---------- Site presets (best effort; use Teach if a site changes) ----------
const PRESETS = [
  { hosts: ['chatgpt.com', 'chat.openai.com'], name: 'ChatGPT', ai: 'CHATGPT',
    input: '#prompt-textarea, div[aria-label="Work with ChatGPT"], div[aria-label="Ask ChatGPT"], div[aria-label*="ChatGPT" i][contenteditable="true"], form div.ProseMirror[contenteditable="true"]', reply: '[data-message-author-role="assistant"], article[data-turn="assistant"], [data-testid^="conversation-turn"] [data-message-author-role="assistant"], main article:has(.markdown) .markdown',
    send: 'button[data-testid="send-button"], #composer-submit-button', busy: 'button[data-testid="stop-button"]', user: '[data-message-author-role="user"], article[data-turn="user"]' },
  { hosts: ['claude.ai'], name: 'Claude', ai: 'CLAUDE',
    input: '[data-testid="chat-input"], div[contenteditable="true"].ProseMirror', reply: 'div[data-testid="assistant-message"], .font-claude-response, .font-claude-message',
    send: 'button[aria-label="Send message"], button[aria-label="Send Message"]', busy: '[data-is-streaming="true"], button[aria-label="Stop response"]', user: '[data-testid="user-message"]' },
  { hosts: ['gemini.google.com'], name: 'Gemini', ai: 'GEMINI',
    input: 'rich-textarea .ql-editor, div[contenteditable="true"]', reply: 'model-response message-content, message-content',
    send: 'button.send-button, button[aria-label="Send message"]', busy: 'button[aria-label="Stop response"]', user: 'user-query' },
  { hosts: ['grok.com'], name: 'Grok', ai: 'GROK',
    input: 'textarea, div[contenteditable="true"]', reply: '.message-bubble', send: 'button[type="submit"]', busy: '' }
];

// ---------- Error capture (for the debug report) ----------
const errors = [];
function recordError(msg) {
  errors.push(`${new Date().toLocaleTimeString()}  ${String(msg).slice(0, 500)}`);
  if (errors.length > 40) errors.shift();
}
window.addEventListener('error', (e) => recordError('JS error: ' + (e.message || e.error)));
window.addEventListener('unhandledrejection', (e) => recordError('Unhandled: ' + (e.reason && e.reason.message || e.reason)));

// ---------- State ----------
let settings = null;
const panes = [];
const logEntries = [];
const questions = [];
let summaryText = '', summaryAt = '';
// The relay is one switch. ON: whenever either AI finishes a reply, it's copied to the other.
const R = {
  on: false, busy: false, turn: 0, phase: 'Off',
  task: '', introduced: [false, false], complete: [false, false],
  queued: [[], []], lastFrom: null,
  sendNote: ['', ''],
  perm: [null, null],      // a permission prompt showing in each pane: {text, buttons, sig, since}
  permHtml: ['', ''],      // how the last prompt was built (debug report)      // what the last send attempt in each pane did (debug report)
  preapproved: [],         // Justin's standing OKs: [{id, text, to, covers}] used once when an AI waits on him
  waitingOn: null,
  seen: ['', ''],          // last reply already handled in each pane (so old replies aren't re-sent)
  rebase: [false, false],  // pane switched to a different chat: re-read its starting point
  chipped: [false, false], // the last send turned the text into an attachment chip
  sentHeads: [[], []],      // what the app typed into each chat (to tell its replies from Justin's own conversation)
  convIds: ['', ''],       // the conversation each pane is in (site + chat id), for telling a real chat switch from a URL change
  lastSent: ['', ''],      // start of what we last pasted into each pane (ignore it if it shows up as a "reply")
  pending: null,           // legacy (manual Pass mode removed)
  ledger: [],              // delivery records (no message text once settled)
  inflight: null,          // id of the delivery waiting to be confirmed or answered
  known: [[], []],         // canonical hashes already handled per pane
  held: [],                // messages captured but deliberately not sent
  blocker: '',             // why the relay paused itself
  sideChat: [false, false], // the next reply in this pane answers a moderator message (forwarded like any reply)
  private: [false, false],  // (Private chats were removed: always false)
  sentAt: [0, 0],           // when the relay last pressed Send in each pane
  wd: { count: {}, hour: [], log: [] }, // watchdog: fixes per delivery, fixes in the last hour, what it did
  manualOff: false,         // Justin stopped the relay himself: the watchdog never turns it back on
  carry: null,              // a delivery whose paste was cut off by a chat switch: it goes to the chat now on screen
  introChats: {},           // chats that already got the relay rules
  nums: [0, 0],             // the app's own message numbers, per AI
  lastIn: [null, null],     // what each AI was last sent: { name, num } -> its next reply should say RESPONDING TO name num
  remind: [false, false]    // last reply was missing/wrong its START or RESPONDING TO line: repeat the reminder
};
const stab = [null, null];

// ---------- Helpers ----------
const hostOf = (url) => { try { return new URL(url).host.replace(/^www\./, ''); } catch { return ''; } };
const curUrl = (p) => { try { return p.wv.getURL(); } catch { return ''; } };
const presetFor = (host) => { const h = host.replace(/:\d+$/, ''); return PRESETS.find((x) => x.hosts.some((k) => h === k || h.endsWith('.' + k))); };
function adapterFor(p) {
  const h = hostOf(curUrl(p));
  if (!h) return null;
  const t = settings.adapters[h];
  const pr = presetFor(h);
  if (t && (!pr || t.override)) {
    if (!pr) return { ...t, busy: t.busy || '', user: t.user || '', source: 'taught' };
    // Known site: read and send with the built-in setup first; your taught setup is the backup
    return { ...t, ai: t.ai || pr.ai, reply: pr.reply, taughtReply: t.reply, send: pr.send, taughtSend: t.send, input: [t.input, pr.input].filter(Boolean).join(', '), busy: t.busy || pr.busy || '', user: pr.user || t.user || '', source: 'taught' };
  }
  return pr ? { ...pr, source: 'preset' } : null;
}
function defaultAiName(i) {
  const a = adapterFor(panes[i]);
  if (a && a.ai) return a.ai;
  const h = hostOf(curUrl(panes[i])).replace(/:\d+$/, '');
  const parts = h.split('.');
  const core = parts.length > 1 ? parts[parts.length - 2] : parts[0];
  return (core || `WEB${i + 1}`).toUpperCase().replace(/[^A-Z0-9]/g, '') || `WEB${i + 1}`;
}
const aiName = (i) => (panes[i].nameInput.value || '').trim().toUpperCase().replace(/[^A-Z0-9 _-]/g, '') || defaultAiName(i);
const label = (i) => `AI ${i + 1}`;
const paneIdx = (who) => (/2$/.test(String(who)) ? 1 : 0); // works for old 'Web1/Web2' entries too
const maxTurns = () => Math.max(1, parseInt($('#maxTurns').value, 10) || 20);
const isNone = (s) => { const v = norm(s).replace(/[*_`'".:]/g, '').trim(); return !v || /^NONE\b/i.test(v) || /^N\/?A$/i.test(v); };

function run(p, fn, ...args) {
  const code = `(${fn.toString()})(${args.map((a) => JSON.stringify(a ?? null)).join(',')})`;
  return p.wv.executeJavaScript(code, true);
}

// ---------- Functions that run INSIDE the websites (self-contained) ----------
function pgRead(sel, busySel, userSel) {
  const vis = (e) => e.getClientRects().length > 0;
  let els;
  try { els = [...document.querySelectorAll(sel)].filter(vis); } catch (e) { return { error: 'bad selector', count: 0, text: '', busy: false }; }
  // Only the conversation: drop matches in the sidebar/header when some are inside <main>
  const inMain = els.filter((e) => e.closest('main'));
  if (inMain.length) els = inMain;
  els = els.filter((e) => !e.closest('nav, aside, header, [role="navigation"]'));
  let last = els[els.length - 1];
  // Skip empty boxes at the end (feedback bars, placeholders) and read the last reply that has text
  // Read only the message itself: page chrome inside the reply box (screen-reader labels like "Claude responded:",
  // copy/feedback buttons, the collapsible thinking summary) is hidden for the moment of reading, by structure, not by text.
  const CHROME = '.sr-only, [class~="sr-only"], button, [role="button"], [data-testid*="thinking" i], [class*="thinking" i]';
  const txt = (el) => {
    const hid = [];
    try { for (const c of el.querySelectorAll(CHROME)) { if (!c.querySelector('pre, code, table, p, li')) { hid.push([c, c.style.getPropertyValue('display'), c.style.getPropertyPriority('display')]); c.style.setProperty('display', 'none', 'important'); } } } catch (e) {}
    let t = '';
    try { t = (el.innerText || '').trim() || (el.textContent || '').trim(); } // textContent covers replies the page hasn't drawn (off-screen)
    finally { for (const [c, v, pr] of hid) { if (v) c.style.setProperty('display', v, pr); else c.style.removeProperty('display'); } }
    return t;
  };
  for (let k = els.length - 1; k >= 0; k--) { if (txt(els[k])) { last = els[k]; break; } }
  // Busy = a stop button next to the input box, or a streaming flag on the latest reply.
  // Stop buttons elsewhere (task trackers, side panels, voice) don't count.
  const nearComposer = (el) => { if (el.closest('form, fieldset')) return true; let n = el; for (let d = 0; d < 6 && n; d++, n = n.parentElement) { if (n.querySelector && n.querySelector('textarea, [contenteditable="true"]')) return true; } return false; };
  const onLatest = (el) => !!last && (last.contains(el) || el.contains(last) || (() => { let n = last; for (let d = 0; d < 5 && n; d++, n = n.parentElement) if (n === el) return true; return false; })());
  const outside = (el) => !!el.closest('nav, aside, header, [role="navigation"], [role="dialog"]');
  const describe = (el) => `${el.tagName.toLowerCase()}${el.getAttribute('data-testid') ? '[data-testid=' + el.getAttribute('data-testid') + ']' : ''}${el.getAttribute('aria-label') ? '[aria-label=' + el.getAttribute('aria-label') + ']' : ''}${el.getAttribute('data-is-streaming') ? '[streaming]' : ''}`;
  let busy = false, busyWhy = '', busyIgnored = [];
  const q = (s2) => { try { return [...document.querySelectorAll(s2)].filter(vis); } catch (e) { return []; } };
  const cands = q([busySel, '[data-testid="stop-button"], [data-is-streaming="true"], button[aria-label*="Stop" i], button[aria-label*="Cancel response" i]'].filter(Boolean).join(', '));
  for (const el of cands) {
    const streaming = el.getAttribute('data-is-streaming') === 'true';
    const counts = !outside(el) && (streaming ? (onLatest(el) || !last) : (nearComposer(el) || onLatest(el)));
    if (counts) { busy = true; busyWhy = describe(el); break; }
    if (busyIgnored.length < 3) busyIgnored.push(describe(el));
  }
  const idOf = (el) => { for (let n = el, d = 0; n && n.getAttribute && d < 4; n = n.parentElement, d++) { const v = n.getAttribute('data-message-id') || n.getAttribute('data-turn-id'); if (v) return v; } return ''; };
  let userCount = -1, userLast = '', userFirst = '', userChip = false, userFiles = '';
  if (userSel) {
    try {
      const us = [...document.querySelectorAll(userSel)].filter(vis);
      userCount = us.length;
      const lu = us[us.length - 1];
      userLast = lu ? (lu.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300) : '';
      userFirst = lu ? ((lu.innerText || '').split('\n').map((l) => l.trim()).find(Boolean) || '').slice(0, 200) : '';
      try {
        const att = lu ? [...lu.querySelectorAll('[data-testid*="attachment" i], [data-testid*="file" i], [class*="attachment" i]')] : [];
        userChip = att.length > 0;
        userFiles = att.map((x) => x.innerText || x.getAttribute('title') || x.getAttribute('aria-label') || '').join(' | ').slice(0, 300);
      } catch (e) {}
    } catch (e) {}
  }
  return { count: els.length, text: last ? txt(last) : '', busy, busyWhy, busyIgnored, id: last ? idOf(last) : '', userCount, userLast, userFirst, userChip, userFiles };
}
function pgFocusInput(sel, clear) {
  const vis = (e) => e.getClientRects().length > 0;
  let els;
  try { els = ((s0) => { const v = (e) => e.getClientRects().length > 0; for (const s of String(s0).split(',')) { try { const m = [...document.querySelectorAll(s.trim())].filter(v); if (m.length) return m; } catch (e) {} } try { return [...document.querySelectorAll(s0)].filter(v); } catch (e) { return []; } })(sel); } catch (e) { return { ok: false, error: 'bad input selector' }; }
  let el = els[els.length - 1];
  if (!el) return { ok: false, error: 'input box not found on the page' };
  if (!/^(TEXTAREA|INPUT)$/.test(el.tagName) && !el.isContentEditable) {
    const inner = el.querySelector('textarea, [contenteditable="true"]');
    if (inner) el = inner;
  }
  el.scrollIntoView({ block: 'nearest' });
  el.focus();
  const isField = /^(TEXTAREA|INPUT)$/.test(el.tagName);
  if (clear) {
    if (isField) {
      const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
      d.set.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      const r = document.createRange(); r.selectNodeContents(el);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.execCommand('delete');
    }
  } else if (!isField) {
    const r = document.createRange(); r.selectNodeContents(el); r.collapse(false);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  }
  return { ok: true };
}
function pgInputText(sel) {
  const vis = (e) => e.getClientRects().length > 0;
  // Rich editors turn "1. " / "- " lines into real lists, whose numbers and bullets aren't in innerText. Read a copy
  // with each list item's own number (or a bullet) written back in, so numbering is still checked.
  const boxText = (el) => {
    if (/^(TEXTAREA|INPUT)$/.test(el.tagName)) return el.value;
    if (!el.querySelector('ol, ul')) return el.innerText || '';
    const c = el.cloneNode(true);
    c.querySelectorAll('ol, ul').forEach((l) => { let k = l.tagName === 'OL' ? parseInt(l.getAttribute('start') || '1', 10) : 0; [...l.children].forEach((li) => { if (li.tagName === 'LI') li.prepend(document.createTextNode(l.tagName === 'OL' ? (k++) + '. ' : '• ')); }); });
    c.querySelectorAll('br').forEach((b) => b.replaceWith('\n'));
    c.querySelectorAll('p, li, div, h1, h2, h3, h4, h5, h6, pre, blockquote').forEach((b) => b.append('\n'));
    return c.textContent || '';
  };

  let els;
  try { els = ((s0) => { const v = (e) => e.getClientRects().length > 0; for (const s of String(s0).split(',')) { try { const m = [...document.querySelectorAll(s.trim())].filter(v); if (m.length) return m; } catch (e) {} } try { return [...document.querySelectorAll(s0)].filter(v); } catch (e) { return []; } })(sel); } catch (e) { return ''; }
  let el = els[els.length - 1];
  if (!el) return '';
  if (!/^(TEXTAREA|INPUT)$/.test(el.tagName) && !el.isContentEditable) {
    const inner = el.querySelector('textarea, [contenteditable="true"]');
    if (inner) el = inner;
  }
  return boxText(el);
}
// What's still sitting in the input area: typed text and attachment chips (long pastes turn into chips on ChatGPT/Claude)
function pgComposer(sel, msgSel) {
  const vis = (e) => e.getClientRects().length > 0;
  let els;
  try { els = ((s0) => { const v = (e) => e.getClientRects().length > 0; for (const s of String(s0).split(',')) { try { const m = [...document.querySelectorAll(s.trim())].filter(v); if (m.length) return m; } catch (e) {} } try { return [...document.querySelectorAll(s0)].filter(v); } catch (e) { return []; } })(sel); } catch (e) { return { text: '', chips: 0 }; }
  let el = els[els.length - 1];
  if (!el) return { text: '', chips: 0, found: false };
  if (!/^(TEXTAREA|INPUT)$/.test(el.tagName) && !el.isContentEditable) { const inner = el.querySelector('textarea, [contenteditable="true"]'); if (inner) el = inner; }
  const text = /^(TEXTAREA|INPUT)$/.test(el.tagName) ? el.value : (el.innerText || '');
  const MSG = '[data-message-author-role], [data-message-id], [data-testid="user-message"], [data-testid*="conversation-turn"], .font-claude-message, .font-claude-response, .user, .bot' + (msgSel ? ', ' + msgSel : '');
  const hasMsg = (n) => { try { return !!n.querySelector(MSG); } catch (e) { return !!n.querySelector('[data-message-author-role], .user, .bot'); } };
  // Climb from the input box, but stop before reaching anything that holds chat messages (old attachments live there)
  let region = el;
  for (let d = 0; d < 6 && region.parentElement && !hasMsg(region.parentElement); d++) region = region.parentElement;
  const f = el.closest('form'); if (f && !hasMsg(f) && f.contains(region) === false) region = f;
  const chipSel = '[data-testid*="attachment" i], [data-testid*="file-tile" i], [data-testid*="pasted" i], button[aria-label*="Remove file" i], button[aria-label*="Remove attachment" i], button[aria-label*="Remove pasted" i]';
  let chips = 0, chipTexts = [];
  try { const cs = [...region.querySelectorAll(chipSel)].filter(vis).filter((c) => !c.closest(MSG)); chips = cs.length; chipTexts = cs.map((c) => (c.innerText || c.getAttribute('aria-label') || c.getAttribute('title') || '').trim()); } catch (e) {}
  if (!chips && /Show in text field|Pasted (text|content)/i.test(region.innerText || '')) { chips = 1; chipTexts = ['Pasted text']; }
  return { text: text.trim(), chips, chipTexts, found: true };
}
// Remove whatever attachments sit in the input box (Justin's rule: the relay clears the box before it pastes)
function pgClearChips(sel, msgSel) {
  const vis = (e) => e.getClientRects().length > 0;
  let el = null; try { el = ((s0) => { const v = (e) => e.getClientRects().length > 0; for (const s of String(s0).split(',')) { try { const m = [...document.querySelectorAll(s.trim())].filter(v); if (m.length) return m; } catch (e) {} } try { return [...document.querySelectorAll(s0)].filter(v); } catch (e) { return []; } })(sel).pop(); } catch (e) {}
  if (!el) return 0;
  const MSG = '[data-message-author-role], [data-message-id], [data-testid="user-message"], [data-testid*="conversation-turn"], .font-claude-message, .font-claude-response, .user, .bot' + (msgSel ? ', ' + msgSel : '');
  const hasMsg = (n) => { try { return !!n.querySelector(MSG); } catch (e) { return false; } };
  let region = el;
  for (let d = 0; d < 6 && region.parentElement && !hasMsg(region.parentElement); d++) region = region.parentElement;
  let n = 0;
  for (const b of [...region.querySelectorAll('button, [role="button"]')].filter(vis)) {
    if (b.closest(MSG)) continue;
    const l = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${b.getAttribute('data-testid') || ''}`;
    if (/remove|delete|discard|clear/i.test(l) && !/send|submit/i.test(l)) { b.click(); n++; }
  }
  return n;
}
function pgTypeFallback(sel, text) {
  const vis = (e) => e.getClientRects().length > 0;
  let el = ((s0) => { const v = (e) => e.getClientRects().length > 0; for (const s of String(s0).split(',')) { try { const m = [...document.querySelectorAll(s.trim())].filter(v); if (m.length) return m; } catch (e) {} } try { return [...document.querySelectorAll(s0)].filter(v); } catch (e) { return []; } })(sel).pop();
  if (!el) return false;
  if (!/^(TEXTAREA|INPUT)$/.test(el.tagName) && !el.isContentEditable) {
    const inner = el.querySelector('textarea, [contenteditable="true"]');
    if (inner) el = inner;
  }
  el.focus();
  if (/^(TEXTAREA|INPUT)$/.test(el.tagName)) {
    const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
    d.set.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  } else {
    document.execCommand('insertText', false, text);
  }
  return true;
}
function pgPaste(sel, text, requireEmpty) {
  const vis = (e) => e.getClientRects().length > 0;
  let el;
  try { el = ((s0) => { const v = (e) => e.getClientRects().length > 0; for (const s of String(s0).split(',')) { try { const m = [...document.querySelectorAll(s.trim())].filter(v); if (m.length) return m; } catch (e) {} } try { return [...document.querySelectorAll(s0)].filter(v); } catch (e) { return []; } })(sel).pop(); } catch (e) { return { ok: false }; }
  if (!el) return { ok: false };
  if (!/^(TEXTAREA|INPUT)$/.test(el.tagName) && !el.isContentEditable) {
    const inner = el.querySelector('textarea, [contenteditable="true"]');
    if (inner) el = inner;
  }
  // Checked in the same page action as the write, so nothing Justin types can slip in between
  const had = ((/^(TEXTAREA|INPUT)$/.test(el.tagName) ? el.value : el.innerText) || '');
  if (requireEmpty === true && had.trim()) return { ok: false, notEmpty: true };
  el.focus();
  let cleared = '';
  if (requireEmpty === 'clear' && had.trim()) { // Justin's rule: the relay overwrites whatever is in the box (it's saved to the log first)
    cleared = had;
    if (/^(TEXTAREA|INPUT)$/.test(el.tagName)) { const d0 = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value'); d0.set.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true })); }
    else { try { document.execCommand('selectAll', false, null); document.execCommand('delete', false, null); } catch (e) {} }
    // anything left (a site's grey suggestion that can't be deleted) disappears as soon as we type
  }
  if (/^(TEXTAREA|INPUT)$/.test(el.tagName)) {
    const d = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
    d.set.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return { ok: true, how: 'set', cleared };
  }
  // Long text: insert it as typed text, so sites don't turn it into an attachment chip that can't be matched afterwards
  if (text.length > 2500) {
    const al = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    const want = al(text);
    try { document.execCommand('insertText', false, text); } catch (e) {}
    const got = al(el.innerText);
    if (got.length >= want.length * 0.97 && got.includes(want.slice(-40))) return { ok: true, how: 'insertText-long', cleared };
    // Only part went in: take it all back out, then try a normal paste below (the send step checks the box again)
    try { el.focus(); document.execCommand('selectAll', false, null); document.execCommand('delete', false, null); } catch (e) {}
  }
  // Rich editors (ChatGPT, Claude, Gemini…) handle a paste event like a real Ctrl+V
  const dt = new DataTransfer();
  dt.setData('text/plain', text);
  const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
  el.dispatchEvent(ev);
  if (!ev.defaultPrevented && !(el.innerText || '').trim()) {
    document.execCommand('insertText', false, text);
    return { ok: true, how: 'insertText', cleared };
  }
  return { ok: true, how: 'paste', cleared };
}
function pgAttach(name, content, type) {
  const inputs = [...document.querySelectorAll('input[type="file"]')];
  if (!inputs.length) return { ok: false, error: 'no file upload box on the page' };
  const lower = name.toLowerCase();
  const fits = (i) => {
    const acc = (i.accept || '').split(',').map((a) => a.trim().toLowerCase()).filter(Boolean);
    if (!acc.length || acc.includes('*') || acc.includes('*/*')) return true;
    return acc.some((a) => (a.startsWith('.') && lower.endsWith(a)) || a === type || (a.endsWith('/*') && type.startsWith(a.slice(0, -1))));
  };
  const inp = inputs.filter(fits).pop() || inputs[inputs.length - 1];
  const dt = new DataTransfer();
  dt.items.add(new File([content], name, { type }));
  inp.files = dt.files;
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  inp.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true };
}
// A permission prompt (connect Supabase, allow a tool…): an Allow-type button and a Deny-type button side by side
function pgPerm() {
  const vis = (e) => e.getClientRects().length > 0;
  const lab = (b) => (b.innerText || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
  const YES = /^(allow|allow once|always allow|allow always|allow for this chat|allow for this conversation|approve|accept|connect|continue|confirm|yes|run|grant access|authorize)$/i;
  const NO = /^(deny|decline|don't allow|do not allow|reject|cancel|no|not now|block)$/i;
  const btns = [...document.querySelectorAll('button, [role="button"]')].filter(vis).filter((b) => !b.disabled);
  const yes = btns.filter((b) => YES.test(lab(b)));
  if (!yes.length) return { found: false };
  for (const y of yes.reverse()) {
    // smallest box around this Allow button that also holds a Deny-type button
    let box = y.parentElement;
    for (let d = 0; d < 7 && box; d++, box = box.parentElement) {
      const inside = [...box.querySelectorAll('button, [role="button"]')].filter(vis);
      if (inside.length > 8) break; // grew too big: that's the page, not a prompt
      if (inside.some((b) => NO.test(lab(b)))) {
        const buttons = inside.map(lab).filter((t) => YES.test(t) || NO.test(t));
        const text = (box.innerText || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 1500);
        // a plain "Continue / Cancel" pair with almost no text is ordinary UI, not a permission request
        if (!/allow|permission|access|connect|approve|authori|tool|wants to|would like to|use /i.test(text) && !buttons.some((t) => /allow|approve|authori/i.test(t))) break;
        return { found: true, text, buttons: [...new Set(buttons)], html: box.outerHTML.slice(0, 4000) };
      }
    }
  }
  return { found: false };
}
function pgPermClick(label) { // runs inside the chat page: must stand alone
  const vis = (e) => e.getClientRects().length > 0;
  const lab = (b) => (b.innerText || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
  const b = [...document.querySelectorAll('button, [role="button"]')].filter(vis).filter((x) => lab(x) === label).pop();
  if (!b) return { ok: false, why: `No "${label}" button.` };
  b.click();
  return { ok: true };
}
function pgSig() { const m = document.querySelector('main') || document.body; return (m.textContent || '').length; }
function pgKeyEnter(sel) {
  const vis = (e) => e.getClientRects().length > 0;
  let el; try { el = ((s0) => { const v = (e) => e.getClientRects().length > 0; for (const s of String(s0).split(',')) { try { const m = [...document.querySelectorAll(s.trim())].filter(v); if (m.length) return m; } catch (e) {} } try { return [...document.querySelectorAll(s0)].filter(v); } catch (e) { return []; } })(sel).pop(); } catch (e) { return false; }
  if (!el) return false;
  if (!/^(TEXTAREA|INPUT)$/.test(el.tagName) && !el.isContentEditable) { const inner = el.querySelector('textarea, [contenteditable="true"]'); if (inner) el = inner; }
  el.focus();
  for (const type of ['keydown', 'keypress', 'keyup']) el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
  return true;
}
function pgSendIfExact(inSel, sendSel, want, wantNames, msgSel, noClick) {
  const vis = (e) => e.getClientRects().length > 0;
  // Rich editors turn "1. " / "- " lines into real lists, whose numbers and bullets aren't in innerText. Read a copy
  // with each list item's own number (or a bullet) written back in, so numbering is still checked.
  const boxText = (el) => {
    if (/^(TEXTAREA|INPUT)$/.test(el.tagName)) return el.value;
    if (!el.querySelector('ol, ul')) return el.innerText || '';
    const c = el.cloneNode(true);
    c.querySelectorAll('ol, ul').forEach((l) => { let k = l.tagName === 'OL' ? parseInt(l.getAttribute('start') || '1', 10) : 0; [...l.children].forEach((li) => { if (li.tagName === 'LI') li.prepend(document.createTextNode(l.tagName === 'OL' ? (k++) + '. ' : '• ')); }); });
    c.querySelectorAll('br').forEach((b) => b.replaceWith('\n'));
    c.querySelectorAll('p, li, div, h1, h2, h3, h4, h5, h6, pre, blockquote').forEach((b) => b.append('\n'));
    return c.textContent || '';
  };

  let el;
  try { el = ((s0) => { const v = (e) => e.getClientRects().length > 0; for (const s of String(s0).split(',')) { try { const m = [...document.querySelectorAll(s.trim())].filter(v); if (m.length) return m; } catch (e) {} } try { return [...document.querySelectorAll(s0)].filter(v); } catch (e) { return []; } })(inSel).pop(); } catch (e) { return 'mismatch'; }
  if (!el) return 'mismatch';
  if (!/^(TEXTAREA|INPUT)$/.test(el.tagName) && !el.isContentEditable) { const inner = el.querySelector('textarea, [contenteditable="true"]'); if (inner) el = inner; }
  const raw = boxText(el);
  const canon = String(raw || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''); // letters and numbers only (same as boxCanon)
  const MSG = '[data-message-author-role], [data-message-id], [data-testid="user-message"], [data-testid*="conversation-turn"], .font-claude-message, .font-claude-response, .user, .bot' + (msgSel ? ', ' + msgSel : '');
  const hasMsg = (n) => { try { return !!n.querySelector(MSG); } catch (e) { return !!n.querySelector('[data-message-author-role], .user, .bot'); } };
  let region = el;
  for (let d = 0; d < 6 && region.parentElement && !hasMsg(region.parentElement); d++) region = region.parentElement;
  const chipSel = '[data-testid*="attachment" i], [data-testid*="file-tile" i], [data-testid*="pasted" i], button[aria-label*="Remove file" i], button[aria-label*="Remove attachment" i], button[aria-label*="Remove pasted" i]';
  let texts = [];
  try { texts = [...region.querySelectorAll(chipSel)].filter(vis).filter((c) => !c.closest(MSG)).map((c) => (c.innerText || c.getAttribute('aria-label') || c.getAttribute('title') || '').trim().toLowerCase()); } catch (e) {}
  if (!texts.length && /Show in text field|Pasted (text|content)/i.test(region.innerText || '')) texts = ['pasted text'];
  // Each chip must be exactly one of this delivery's files (whole name), and each file must have its chip
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const names = (wantNames || []).map((n) => String(n).toLowerCase());
  const left = names.slice();
  for (const t of (names.length ? texts : [])) { // no files in this delivery: ignore attachment-looking things (Justin's rule: overwrite the box)
    const k = left.findIndex((n) => new RegExp(`(^|[\\s·|,])${esc(n)}($|[\\s·|,])`).test(t));
    if (k < 0) return 'mismatch'; // a chip that isn't ours (Justin's file, or text turned into an attachment)
    left.splice(k, 1);
  }
  if (left.length || canon !== want) return 'mismatch';
  if (noClick) return 'ok';
  let bs;
  try { bs = [...document.querySelectorAll(sendSel)].filter(vis).filter((b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true'); } catch (e) { return false; }
  const b = bs[bs.length - 1];
  if (!b) return false;
  b.click();
  return (b.tagName === 'BUTTON' || b.getAttribute('role') === 'button') ? 'button' : 'other';
}
function pgClickSend(sel) {
  if (!sel) return false;
  const vis = (e) => e.getClientRects().length > 0;
  let els;
  try { els = [...document.querySelectorAll(sel)].filter(vis).filter((b) => !b.disabled && b.getAttribute('aria-disabled') !== 'true'); } catch (e) { return false; }
  const b = els[els.length - 1];
  if (!b) return false;
  b.click();
  return (b.tagName === 'BUTTON' || b.getAttribute('role') === 'button') ? 'button' : 'other';
}
function pgDiag() {
  const n = (s2) => { try { return document.querySelectorAll(s2).length; } catch (e) { return -1; } };
  const vals = (attr) => { const m = {}; try { document.querySelectorAll('[' + attr + ']').forEach((e) => { const v = e.getAttribute(attr).slice(0, 30); m[v] = (m[v] || 0) + 1; }); } catch (e) {} return Object.entries(m).slice(0, 8).map(([k, v]) => k + '×' + v).join(' '); };
  const eds = [...document.querySelectorAll('[contenteditable="true"], textarea')].slice(0, 4).map((e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (e.getAttribute('aria-label') ? '[' + e.getAttribute('aria-label') + ']' : '') + (e.getAttribute('data-testid') ? '{' + e.getAttribute('data-testid') + '}' : '')).join(' | ');
  return `title "${document.title.slice(0, 50)}" · main ${n('main')} · article ${n('article')} · .markdown ${n('.markdown')} · author-role: ${vals('data-message-author-role') || 'none'} · data-turn: ${vals('data-turn') || 'none'} · testids: ${vals('data-testid').slice(0, 200) || 'none'} · inputs: ${eds || 'none'}`;
}
function pgCheck(inSel, repSel) {
  const vis = (e) => e.getClientRects().length > 0;
  const q = (s) => { try { return [...document.querySelectorAll(s)].filter(vis); } catch (e) { return []; } };
  const reps = q(repSel);
  const last = reps[reps.length - 1];
  return { input: q(inSel).length > 0, count: reps.length, latest: last ? (last.innerText || '').trim() : '' };
}
function pgPickStop() { if (window.__jpPick) window.__jpPick.cleanup(); return true; }
function pgPick(kind) {
  if (window.__jpPick) window.__jpPick.cleanup();
  const out = (o) => console.log('__JP_PICK__' + JSON.stringify(o));
  const count = (s) => { try { return document.querySelectorAll(s).length; } catch (e) { return 0; } };
  const okCls = (c) => /^[A-Za-z_][\w-]*$/.test(c) && !/\d{3,}/.test(c) && c.length < 40
    && !/(focus|active|hover|select|open|visible|hidden|disabled|empty|placeholder)/i.test(c)
    && !/[-_](?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])[A-Za-z0-9]{5,8}$/.test(c);
  const tag = (el) => el.tagName.toLowerCase();
  const q = (v) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const txt = (el) => (el.innerText || '').trim();
  const attrSels = (el) => {
    const res = [];
    for (const a of ['data-testid', 'data-message-author-role', 'data-role', 'data-author', 'aria-label', 'name', 'placeholder', 'role', 'contenteditable', 'type']) {
      const v = el.getAttribute(a);
      if (v != null && v.length && v.length < 60 && !/\d{3,}/.test(v)) res.push(`${tag(el)}[${a}="${q(v)}"]`);
    }
    return res;
  };
  const clsSel = (el) => { const c = [...el.classList].filter(okCls); return c.length ? tag(el) + c.map((x) => '.' + CSS.escape(x)).join('') : ''; };
  const path = (el) => {
    const parts = [];
    let n = el;
    while (n && n.nodeType === 1 && n !== document.body && parts.length < 10) {
      let p = tag(n);
      if (stableId(n.id)) { parts.unshift('#' + CSS.escape(n.id)); break; }
      const par = n.parentElement;
      if (par) { const sib = [...par.children].filter((x) => x.tagName === n.tagName); if (sib.length > 1) p += `:nth-of-type(${sib.indexOf(n) + 1})`; }
      parts.unshift(p);
      n = par;
    }
    return parts.join(' > ');
  };
  const stableId = (id) => id && !/\d{3,}|:/.test(id) && !/^_?r_|^:r|^radix-|^headlessui-|^react-|^mui-|^[a-z]{1,3}_[a-z0-9]{1,4}_?$/i.test(id) && id.length > 3;
  const uniq = (el) => {
    if (stableId(el.id)) { const s = '#' + CSS.escape(el.id); if (count(s) === 1) return s; }
    for (const s of attrSels(el)) if (count(s) === 1) return s;
    const c = clsSel(el);
    if (c && count(c) >= 1 && count(c) <= 3) return c;
    for (const s of attrSels(el)) if (count(s) >= 1 && count(s) <= 3) return s;
    return path(el);
  };
  const group = (el) => {
    const chain = [];
    for (let n = el; n && n !== document.body && chain.length < 40; n = n.parentElement) chain.push(n);
    for (const n of chain) {
      for (const s of attrSels(n).filter((s) => s.includes('[data-'))) {
        const c = count(s);
        if (txt(n).length > 10 && ((c >= 2 && c < 300) || (c === 1 && /message|response|author|turn|answer|reply/i.test(s)))) return s;
      }
    }
    const sibs = (n, s) => (n.parentElement ? [...n.parentElement.children].filter((x) => x !== n && x.matches(s)).length : 0);
    for (const n of chain) { const s = clsSel(n); if (!s || txt(n).length < 10) continue; const c = count(s); if (c >= 2 && c < 300 && sibs(n, s) === 0) return s; }
    for (const n of chain) { const s = clsSel(n); if (!s || txt(n).length < 10) continue; const c = count(s); if (c >= 2 && c < 300) return s; }
    return uniq(el);
  };
  const resolve = (el) => {
    if (kind === 'input') return el.closest('textarea, input, [contenteditable="true"], [contenteditable=""], [role="textbox"]') || el;
    if (kind === 'send') return el.closest('button, [role="button"], input[type="submit"]') || el;
    return el;
  };
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #F08A3C;background:rgba(240,138,60,.15);border-radius:4px';
  document.documentElement.appendChild(box);
  const block = (e) => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };
  const onMove = (e) => {
    const el = resolve(e.target); const r = el.getBoundingClientRect();
    Object.assign(box.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
  };
  let cleanup;
  const onClick = (e) => {
    block(e);
    const el = resolve(e.target);
    cleanup();
    const selector = kind === 'reply' ? group(el) : uniq(el);
    let all = [];
    try { all = [...document.querySelectorAll(selector)]; } catch (x) {}
    const last = all[all.length - 1];
    out({ selector, count: all.length, preview: last ? txt(last).slice(0, 200) : '' });
  };
  const onKey = (e) => { if (e.key === 'Escape') { block(e); cleanup(); out({ cancel: true }); } };
  const evs = ['mousedown', 'mouseup', 'pointerdown', 'pointerup'];
  cleanup = () => {
    window.removeEventListener('mousemove', onMove, true);
    window.removeEventListener('click', onClick, true);
    evs.forEach((t) => window.removeEventListener(t, block, true));
    window.removeEventListener('keydown', onKey, true);
    box.remove();
    window.__jpPick = null;
  };
  window.addEventListener('mousemove', onMove, true);
  window.addEventListener('click', onClick, true);
  evs.forEach((t) => window.addEventListener(t, block, true));
  window.addEventListener('keydown', onKey, true);
  window.__jpPick = { cleanup };
  return true;
}

// ---------- Panes ----------
// Each pane is a native browser view owned by the main process. This small stand-in
// gives the rest of the app the same calls it used before.
function makePaneView(i) {
  const listeners = {};
  return {
    _url: '', _back: false, _fwd: false,
    getURL() { return this._url; },
    canGoBack() { return this._back; },
    canGoForward() { return this._fwd; },
    goBack() { window.api.pane(i, 'back'); },
    goForward() { window.api.pane(i, 'forward'); },
    reload() { window.api.pane(i, 'reload'); },
    loadURL(u) { this._url = u; return window.api.pane(i, 'load', [u]); },
    executeJavaScript(code) { return window.api.pane(i, 'exec', [code]); },
    focus() { window.api.pane(i, 'focus'); },
    sendInputEvent(ev) { return window.api.pane(i, 'input', [ev]); },
    insertText(t) { return window.api.pane(i, 'insertText', [t]); },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    _emit(type, ev) { (listeners[type] || []).forEach((f) => f(ev)); }
  };
}
window.api.onPaneEvent((d) => {
  const p = panes[d.i];
  if (!p) return;
  const wv = p.wv;
  if (d.type === 'nav') { wv._url = d.url; wv._back = d.canGoBack; wv._fwd = d.canGoForward; wv._emit('did-navigate', d); }
  else if (d.type === 'dom-ready') wv._emit('dom-ready', {});
  else if (d.type === 'console') wv._emit('console-message', { message: d.message });
  else if (d.type === 'fail') wv._emit('did-fail-load', { errorCode: d.code, errorDescription: d.desc, validatedURL: d.url });
  else if (d.type === 'gone') wv._emit('render-process-gone', d);
  else if (d.type === 'unresponsive' || d.type === 'responsive') wv._emit(d.type, d);
});
let panesHidden = false;
function syncPaneBounds() {
  panes.forEach((p) => {
    const r = $('.pane-body', p.sec).getBoundingClientRect();
    window.api.pane(p.i, 'bounds', [{ x: Math.round(r.left), y: Math.round(r.top), width: Math.max(0, Math.round(r.width)), height: Math.max(0, Math.round(r.height)) }]);
  });
}
function setPanesVisible(v) {
  panesHidden = !v;
  panes.forEach((p) => window.api.pane(p.i, 'visible', [v]));
}
function buildPanes(startUrls) {
  const host = $('#panes');
  [0, 1].forEach((i) => {
    const sec = document.createElement('section');
    sec.className = 'pane';
    sec.innerHTML = `
      <div class="pane-bar">
        <span class="tag">${label(i)}</span>
        <button class="nav back" title="Back" aria-label="Back">‹</button>
        <button class="nav fwd" title="Forward" aria-label="Forward">›</button>
        <button class="nav reload" title="Reload" aria-label="Reload">⟳</button>
        <input class="url" aria-label="${label(i)} address" spellcheck="false" />
        <input class="ainame" aria-label="${label(i)} AI name" title="Name this AI uses in the relay markers" />
        <span class="site">…</span>
        <button class="private mini" title="Private: what you type here stays here. Nothing from this chat is passed on, and nothing is delivered into it.">Relay</button>
        <button class="teach">Teach</button>
        <button class="test">Test</button>
      </div>
      <div class="banner hidden"><span class="msg"></span><button class="skip mini">Skip</button><button class="cancel mini">Cancel</button></div>
      <div class="pane-body"></div>`;
    host.appendChild(sec);
    const wv = makePaneView(i);
    const su = startUrls && /^https?:/.test(startUrls[i] || '') ? startUrls[i] : settings.urls[i];
    const p = { i, label: label(i), sec, wv, url: $('.url', sec), nameInput: $('.ainame', sec), site: $('.site', sec), banner: $('.banner', sec), pick: null };
    panes.push(p);
    p.nameInput.value = settings.names[i] || '';
    p.nameInput.addEventListener('change', () => { settings.names[i] = p.nameInput.value.trim().toUpperCase(); p.nameInput.value = settings.names[i]; saveSettings(); });
    wv.addEventListener('dom-ready', () => refreshPane(p));
    wv.addEventListener('did-navigate', () => refreshPane(p));
    wv.addEventListener('console-message', (e) => onConsole(p, e.message));
    wv.addEventListener('did-fail-load', (e) => { if (e.errorCode !== -3) recordError(`${label(i)} failed to load ${e.validatedURL}: ${e.errorDescription}`); });
    wv.addEventListener('render-process-gone', (d = {}) => {
      const fl = inflight();
      const pend = fl && (fl.to === i || fl.from === i) && ACTIVE.includes(fl.state) ? ` · delivery ${fl.state}` : '';
      recordError(`${label(i)} page crashed (${d.reason || 'unknown reason'}${d.exitCode !== '' && d.exitCode != null ? ', code ' + d.exitCode : ''}${d.freeMB ? ', ' + d.freeMB + ' MB free' : ''}${pend})`);
      recordNav(i, `crashed: ${d.reason || '?'} ${d.exitCode ?? ''}`);
    });
    wv.addEventListener('unresponsive', () => recordNav(i, 'page stopped responding'));
    wv.addEventListener('responsive', () => recordNav(i, 'page responding again'));
    const privBtn = $('.private', sec);
    const showPriv = () => { privBtn.textContent = R.private[i] ? 'Private' : 'Relay'; privBtn.classList.toggle('on', !!R.private[i]); };
    privBtn.onclick = () => {
      R.private[i] = !R.private[i]; showPriv();
      const fl = inflight();
      // A delivery already in this chat stops being tracked: its answer belongs to Justin's private conversation now
      if (R.private[i] && fl && fl.to === i && fl.state === 'awaiting') { setState(fl, 'cancelled', { cancelWhy: 'chat set to Private' }); R.inflight = null; }
      note(R.private[i] ? `${label(i)} is Private: nothing from it is passed on and nothing is delivered into it until you switch it back to Relay.` : `${label(i)} is back in the relay.`); autosave();
    };
    p.showPriv = showPriv; showPriv(); privBtn.style.display = 'none'; // Private chats were removed: every chat is in the relay
    $('.back', sec).onclick = () => { if (wv.canGoBack()) wv.goBack(); };
    $('.fwd', sec).onclick = () => { if (wv.canGoForward()) wv.goForward(); };
    $('.reload', sec).onclick = () => wv.reload();
    p.url.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      let u = p.url.value.trim();
      if (!/^https?:\/\//i.test(u)) u = (u.includes('.') && !u.includes(' ')) ? 'https://' + u : 'https://www.google.com/search?q=' + encodeURIComponent(u);
      wv.loadURL(u);
      p.url.blur();
    });
    $('.teach', sec).onclick = () => teach(p);
    p.site.title = 'Right-click to forget a taught setup';
    p.site.oncontextmenu = async (e) => { e.preventDefault(); const h = hostOf(curUrl(p)); if (settings.adapters[h] && confirm(`Forget the taught setup for ${h}?`)) { delete settings.adapters[h]; await saveSettings(); refreshPane(p); note(`${p.label}: back to the built-in setup.`); } };
    $('.test', sec).onclick = () => testPane(p);
    $('.skip', sec).onclick = () => { if (p.pick) { const pk = p.pick; p.pick = null; run(p, pgPickStop).catch(() => {}); pk.resolve(null); } };
    $('.cancel', sec).onclick = () => { if (p.pick) { const pk = p.pick; p.pick = null; run(p, pgPickStop).catch(() => {}); pk.reject(new Error('cancel')); } else hideBanner(p); };
    wv.loadURL(su || 'https://www.google.com');
    new ResizeObserver(syncPaneBounds).observe($('.pane-body', sec));
  });
}
const chatPath = (u) => { try { const x = new URL(u); return x.host + x.pathname; } catch { return ''; } };
// The conversation itself, ignoring project slugs and other URL decoration ChatGPT/Claude add or drop
// ChatGPT: /c/<id>, also inside GPTs and Projects (/g/<gpt-or-project>/c/<id>). Claude: /chat/<id> (Project chats use the same).
// A URL with no chat id (a Project's home page, a brand-new chat) is "unverified": it never counts as a different chat by itself.
const chatId = (u) => {
  let x; try { x = new URL(String(u || '')); } catch { return ''; }
  const h = x.hostname.replace(/^www\./, ''), path = x.pathname;
  let m = null;
  if (/(^|\.)chatgpt\.com$|(^|\.)chat\.openai\.com$/.test(h)) m = /\/c\/([0-9a-f]{8}-[0-9a-f-]{8,}|[A-Za-z0-9_-]{12,})(?:\/|$)/i.exec(path);
  else if (/(^|\.)claude\.ai$/.test(h)) m = /\/chat\/([0-9a-f]{8}-[0-9a-f-]{8,}|[A-Za-z0-9_-]{12,})(?:\/|$)/i.exec(path);
  else m = /\/(?:c|chat|app)\/([0-9a-f]{8}-[0-9a-f-]{8,}|[A-Za-z0-9_-]{12,})(?:\/|$)/i.exec(path);
  return m ? m[1].toLowerCase() : '';
};
function refreshPane(p) {
  const u = curUrl(p);
  const path = chatPath(u);
  // moved from one chat to a different one (not a brand-new chat getting its first URL)
  // Only a move from one conversation to a DIFFERENT conversation counts (same chat id = same chat, whatever the URL says)
  const id = chatId(u);
  // Justin switched this pane to a different chat (same site). A brand-new chat getting its id (our send creating it,
  // or the page finishing loading) is not a switch.
  const d = destOf(p.i), host = (x) => String(x).replace(/^url:/, '').split('/')[0];
  if (p.lastDest && d !== p.lastDest && /^https?:/.test(u)) {
    const created = p.lastDest.startsWith('url:') && !d.startsWith('url:') && (Date.now() - (R.sentAt[p.i] || 0) < 120000 || Date.now() - (p.lastDestAt || 0) < 15000);
    if (created) { const fl = inflight(); if (fl && fl.to === p.i && fl.destId === p.lastDest) fl.destId = d; }
    else if (!p.lastDest.startsWith('url:') || !d.startsWith('url:') || host(p.lastDest) === host(d)) paneChatChanged(p.i, p.lastDest, d);
  }
  if (/^https?:/.test(u) && d !== p.lastDest) { p.lastDest = d; p.lastDestAt = Date.now(); }
  if (id) { p.lastChatId = id; R.convIds[p.i] = convKey(p.i); }
  if (R.task) autosave();
  if (document.activeElement !== p.url) p.url.value = u;
  const a = adapterFor(p);
  p.site.textContent = a ? (a.source === 'taught' ? 'Taught ✓' : `${a.name} ✓`) : 'Not set up';
  p.site.className = 'site ' + (a ? 'ok' : 'warn');
  p.nameInput.placeholder = defaultAiName(p.i);
}
function showBanner(p, html, { skip = false, cancel = true } = {}) {
  $('.msg', p.banner).innerHTML = html;
  $('.skip', p.banner).classList.toggle('hidden', !skip);
  $('.cancel', p.banner).classList.toggle('hidden', !cancel);
  p.banner.classList.remove('hidden');
  syncPaneBounds();
}
const hideBanner = (p) => { p.banner.classList.add('hidden'); syncPaneBounds(); };

// ---------- Teach mode ----------
function onConsole(p, msg) {
  if (!msg || !msg.startsWith('__JP_PICK__') || !p.pick) return;
  let data; try { data = JSON.parse(msg.slice(11)); } catch { return; }
  const pk = p.pick; p.pick = null;
  if (data.cancel) pk.reject(new Error('cancel')); else pk.resolve(data);
}
function pick(p, kind, html, allowSkip) {
  return new Promise((resolve, reject) => {
    p.pick = { resolve, reject };
    showBanner(p, html, { skip: allowSkip, cancel: true });
    run(p, pgPick, kind).catch((err) => { p.pick = null; reject(err); });
  });
}
async function teach(p) {
  if (R.on) { note('Turn the relay off before teaching a site.', true); return; }
  const h = hostOf(curUrl(p));
  if (!h) return;
  if (presetFor(h) && !confirm(`${presetFor(h).name} already has a built-in setup. Only teach it if Test fails. Teach anyway?`)) return;
  try {
    const inp = await pick(p, 'input', '<b>1/3</b> Click the box where you <b>type</b> messages. (Esc to cancel)', false);
    const rep = await pick(p, 'reply', `<b>2/3</b> Click inside the AI's latest <b>reply</b>. Works best with 2+ replies on screen.`, false);
    const snd = await pick(p, 'send', `Found ${rep.count} repl${rep.count === 1 ? 'y' : 'ies'}. Latest: “${esc(short(rep.preview, 70))}”<br><b>3/3</b> Click the <b>send</b> button, or Skip to use the Enter key.`, true);
    settings.adapters[h] = { name: h, input: inp.selector, reply: rep.selector, send: snd ? snd.selector : '', busy: '', override: !!presetFor(h) };
    await saveSettings();
    refreshPane(p);
    showBanner(p, `✓ Saved for ${esc(h)}. Click Test to double-check.`, { cancel: false });
    setTimeout(() => hideBanner(p), 3500);
  } catch (e) {
    run(p, pgPickStop).catch(() => {});
    hideBanner(p);
    if (e.message !== 'cancel') note(`${p.label} teach failed: ${e.message}`, true);
  }
}
async function testPane(p) {
  const a = adapterFor(p);
  if (!a) { note(`${p.label}: this site isn't set up. Click Teach.`, true); return; }
  try {
    const r = await run(p, pgCheck, a.input, a.reply);
    const rd = await readPane(p.i); // what the relay itself reads (with the backup setup), not just the first selector
    const latest = (rd && rd.text) || r.latest;
    const count = Math.max(r.count, rd ? rd.count : 0);
    note(`${p.label} test: input box ${r.input ? 'found ✓' : 'NOT found ✗'} · ${count} repl${count === 1 ? 'y' : 'ies'} · latest: “${short(latest, 80)}”`, !r.input || !count);
  } catch (e) { note(`${p.label} test failed: ${e.message}`, true); }
}

// ---------- Typing into a site and waiting for its reply ----------
async function pressEnter(wv) {
  await wv.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
  await wv.sendInputEvent({ type: 'char', keyCode: '\r' });
  await wv.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
}
// Every chip in the box is one of this delivery's files (by whole name), and every file has its chip
function chipsAreOurs(texts, names, count) {
  if ((count || 0) !== (texts || []).length) return false;
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const left = (names || []).map((n) => String(n).toLowerCase());
  for (const t of texts.map((x) => String(x).toLowerCase())) {
    const k = left.findIndex((n) => new RegExp(`(^|[\\s·|,])${esc(n)}($|[\\s·|,])`).test(t));
    if (k < 0) return false;
    left.splice(k, 1);
  }
  return true; // (files still uploading may not show yet; Send itself requires all of them)
}
class PartialPaste extends Error { constructor(i) { super(`${label(i)}'s input box only took part of the message, so nothing was sent.`); } }
// For the debug report: where the input box differed from the message (first differing spot, with context)
let lastBoxMismatch = '';
function noteBoxMismatch(i, box, text) {
  const A = boxCanon(text), B = boxCanon(box);
  let k = 0; while (k < A.length && k < B.length && A[k] === B[k]) k++;
  const show = (x) => JSON.stringify(x.slice(Math.max(0, k - 50), k + 60));
  lastBoxMismatch = `${new Date().toLocaleTimeString()} ${label(i)}: message ${A.length} chars, box ${B.length} chars, first difference at ${k}\n    message: ${show(A)}\n    box:     ${show(B)}`;
}
// A save counts before pressing Send only if it reached the storage this session needs (Drive, for a Drive-backed session)
const saveOk = (r) => !!r && r !== 'local' && !(r === 'computer' && session && session.driveBacked);
class SaveFailed extends Error { constructor() { super('The delivery record could not be saved before pressing Send, so nothing was pressed.'); } }
class BoxNotEmpty extends Error { constructor(i) { super(`${label(i)}'s input box has an attachment I didn't add (or couldn't be cleared), so nothing was typed into it.`); } }
// Text as the input box shows it, allowing only known editor changes: line endings and blank lines, non-breaking
// spaces, runs of spaces, and list markers an editor may turn into bullets. Every other character must match.
// Our message (or most of it) is still in the box. Anything else there, such as a site's grey suggestion, doesn't count.
function stillOurs(box, out) {
  const b = boxCanon(box), o = boxCanon(out);
  if (!b || !o) return false;
  return b.includes(o.slice(0, 80)) || b.includes(o.slice(-80));
}
function boxCanon(t) {
  // Letters and numbers only, in order: editors may re-wrap lines, change spacing, bullets, dashes, quotes and markdown
  // marks, but every word and number must be there. A missing or changed word is still a mismatch.
  return String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}
const boxHasAll = (box, text) => boxCanon(box) === boxCanon(text); // the whole message, exactly
async function typeAndSend(p, text, sendTries = 5, dest = '', single = false, fileNames = []) {
  const a = adapterFor(p);
  if (!a || !a.input) throw new Error(`${p.label} isn't set up for this site. Click Teach.`);
  // A delivery is aimed at one conversation: if the pane is now showing a different chat, stop before touching it
  let pressed = false; // after a send press, a move might mean it already went to the old chat
  const sameChat = (pasted) => { if (movedFrom(p.i, dest, pressed) || R.private[p.i]) throw new DestChanged(p.i, pasted, pressed); };
  sameChat(false);
  const composer = () => run(p, pgComposer, a.input, [a.reply, a.user].filter(Boolean).join(', '));
  // The box must be empty before we type (apart from the attachments this delivery just added): anything else may be
  // Justin's, so it is never cleared or typed over
  let before = (await composer()) || { chips: 0 };
  if (!fileNames.length && before.chips) { await run(p, pgClearChips, a.input, [a.reply, a.user].filter(Boolean).join(', ')); await sleep(500); before = (await composer()) || { chips: 0 }; }
  if (fileNames.length && !chipsAreOurs(before.chipTexts || [], fileNames, before.chips)) throw new BoxNotEmpty(p.i); // only matters when we're attaching files
  const f = await run(p, pgFocusInput, a.input, false);
  if (!f.ok) throw new Error(`${p.label}: ${f.error}`);
  await sleep(150);
  // Literal paste, aimed at this site's own input box
  const r0 = await readPane(p.i);
  sameChat(false);
  if (window.__jpBeforePaste) await window.__jpBeforePaste(p.i); // test hook: Justin starts typing right here
  const r = await run(p, pgPaste, a.input, text, 'clear'); // clears whatever is in the box in the same step as the write
  if (r && r.notEmpty) throw new BoxNotEmpty(p.i);
  if (!r.ok) throw new Error(`${p.label}: couldn't paste into the input box`);
  await sleep(600);
  sameChat(true);
  // Never press send on anything but exactly our message. The box started empty, so a chip that appeared with our paste
  // (and only one) is ours; otherwise the box must hold our whole text. On a mismatch nothing is touched or pressed.
  {
    let ok = false;
    for (let k = 0; k < 2 && !ok; k++) {
      if (k) await sleep(900); // big pastes can take a moment to render
      const c0 = (await composer()) || { chips: 0 };
      const txt = await run(p, pgInputText, a.input);
      // Our whole text, and exactly our own files as attachments. Text the site turned into an attachment can't be
      // identified as ours, so that's a mismatch too (long text is typed in to avoid it).
      ok = (fileNames.length ? chipsAreOurs(c0.chipTexts || [], fileNames, c0.chips) : true) && boxHasAll(txt, text); // no files: attachment-looking things are ignored
    }
    if (!ok) { try { noteBoxMismatch(p.i, await run(p, pgInputText, a.input), text); } catch {} sameChat(true); throw new PartialPaste(p.i); }
  }
  const wantText = boxCanon(text);
  if (window.__jpBeforeSend) await window.__jpBeforeSend(p.i); // test hook: Justin types between the check and Send
  let clicked = false;
  if (fileNames.length) sendTries = Math.max(sendTries, 40); // uploads can keep Send disabled for a while
  const msgSel = [a.reply, a.user].filter(Boolean).join(', ');
  if (R.beforePress) { const f = R.beforePress; R.beforePress = null; if ((await f()) === false) throw new SaveFailed(); } // the ledger records "Send started" first; no record, no press
  // The check of the box and the click happen in one page action: nothing can change in between
  if (a.send) for (let k = 0; k < sendTries && !clicked; k++) {
    sameChat(true);
    clicked = await run(p, pgSendIfExact, a.input, a.send, wantText, fileNames, msgSel, false);
    if (clicked === 'mismatch') throw new PartialPaste(p.i); // the box changed: nothing pressed, nothing touched
    if (!clicked) await sleep(500);
  }
  if (clicked) { pressed = true; R.sentAt[p.i] = Date.now(); }
  if (!clicked) {
    sameChat(true); p.wv.focus(); await run(p, pgFocusInput, a.input, false); sameChat(true);
    if ((await run(p, pgSendIfExact, a.input, '', wantText, fileNames, msgSel, true)) !== 'ok') throw new PartialPaste(p.i); // checked right before the key press
    pressed = true; R.sentAt[p.i] = Date.now(); await pressEnter(p.wv);
  }
  await sleep(1200);
  await sleep(lagGuard(p));
  // Any click is a send attempt (even on something that isn't a button): never press again here. If it didn't take,
  // the delivery check finds the message still in the box and the one guarded retry handles it.
  sameChat(true);
  if (document.hasFocus() && document.activeElement && /^(TEXTAREA|INPUT)$/.test(document.activeElement.tagName)) window.api.hostFocus(); // give typing back to you (only in the window you're using)
  return { clicked };
}
// (The old unguarded backup presses are gone: every press checks the box first, and at most one guarded retry follows.)
const lagGuard = () => 1500; // give a slow site a moment to clear its box before backups kick in
async function waitForReply(p, before, sent, abortable) {
  const a = adapterFor(p);
  const stable = (settings.stableSec || 2) * 1000;
  const fallback = (settings.fallbackSec || 12) * 1000;
  const limitMin = settings.timeoutMin || 8;
  const sentHead = norm(sent).slice(0, 60);
  const t0 = Date.now();
  let last = null, since = 0;
  for (;;) {
    if (abortable && R.stopReq) throw new Stop();
    if (Date.now() - t0 > limitMin * 60000) throw new Error(`${p.label} didn't finish replying within ${limitMin} min.`);
    await sleep(800);
    let r;
    try { r = await readPane(p.i); } catch { continue; }
    if (!r) continue;
    const t = r.text || '';
    const fresh = t && (r.count > before.count || t !== before.text) && !(sentHead && norm(t).startsWith(sentHead));
    if (!fresh || r.busy) { last = null; continue; }
    if (t !== last) { last = t; since = Date.now(); continue; }
    const done = /\bEND OF TURN\b/.test(t);
    if (Date.now() - since >= (done ? stable : fallback)) return t;
  }
}
async function readLatest(i) {
  const r = await readPane(i);
  return (r && r.text) || '';
}
async function sendAndWait(i, text, abortable = true, files = []) {
  const p = panes[i]; const a = adapterFor(p);
  if (!a) throw new Error(`${p.label} isn't set up for this site. Click Teach.`);
  const before = (await readPane(i)) || { count: 0, text: '' };
  setPhase(`Sending to ${p.label}`);
  // Check for Justin's draft BEFORE attaching anything; afterwards the attachments this delivery adds are expected
  const msgSel = [a.reply, a.user].filter(Boolean).join(', ');
  const c00 = (await run(p, pgComposer, a.input, msgSel)) || { chips: 0 };
  if (c00.chips) { await run(p, pgClearChips, a.input, msgSel); await sleep(500); if (files.length && ((await run(p, pgComposer, a.input, msgSel)) || {}).chips) throw new BoxNotEmpty(i); } // cleared before we attach; what won't clear only matters when we attach files
  for (const f of files) {
    const r = await run(p, pgAttach, f.name, f.content, mimeFor(f.name));
    if (!r.ok) throw new Error(`${p.label}: couldn't attach ${f.name} (${r.error})`);
    await sleep(2500); // let the site finish uploading
  }
  await typeAndSend(p, text, files.length ? 40 : 5, '', false, files.map((f) => f.name));
  setPhase(`Waiting for ${p.label}`);
  const out = await waitForReply(p, before, text, abortable);
  setPhase(R.on ? R.phase : 'Off');
  return out;
}

// ---------- Marker protocol ----------
// ---------- Reply format (v3) ----------
// ---NAME START~ RESPONSE 012--- … ---NAME END~ RESPONSE 012---. START~ and END~ are the only triggers: everything
// between them is copied. Tolerant of markdown decoration, a missing "~" and dashes an editor turned into em dashes.
const V3_LINE = (kind) => new RegExp(`(^|\\n)[ \\t>*_\`#\\-\u2013\u2014]*([A-Z0-9][A-Z0-9 _\\-]*?)[ \\t]+${kind}~?[ \\t]+RESPONSE[ \\t]+#?(\\d{1,4})[ \\t*_\`\\-\u2013\u2014]*(?=\\n|$)`, 'g');
function v3Marks(t) {
  const starts = [...t.matchAll(V3_LINE('START'))].map((m) => ({ at: m.index + m[1].length, end: m.index + m[0].length, name: m[2].trim().toUpperCase(), num: m[3] }));
  if (!starts.length) return null;
  const ends = [...t.matchAll(V3_LINE('END'))].map((m) => ({ at: m.index + m[1].length, end: m.index + m[0].length, name: m[2].trim().toUpperCase(), num: m[3] }));
  // the last START that has its own matching END after it; otherwise the last START (reply still unfinished or END left out)
  for (let k = starts.length - 1; k >= 0; k--) {
    const st = starts[k];
    const en = ends.find((e) => e.at > st.at && e.name === st.name && +e.num === +st.num);
    if (en) return { st, en };
  }
  return { st: starts[starts.length - 1], en: null };
}
function v3Section(body, re) {
  const m = re.exec(body);
  if (!m) return null;
  const rest = body.slice(m.index + m[0].length);
  const nxt = /(^|\n)[ \t>*#_`]*[A-Z0-9][A-Z0-9 _\-]*? REQUESTS (?:FOR|THE USER)\b/.exec(rest);
  return (nxt ? rest.slice(0, nxt.index) : rest).trim();
}
function parseV3(t) {
  const mk = v3Marks(t);
  if (!mk) return null;
  const { st, en } = mk;
  let payload = t.slice(st.at, en ? en.at : t.length).trimEnd();
  const files = []; // every line between START~ and END~ goes across as is (files are shared as Drive links)
  const body = t.slice(st.end, en ? en.at : t.length);
  const rt = /([A-Z0-9][A-Z0-9 _\-]*?)[ \t]+response to[ \t]+([A-Z0-9][A-Z0-9 _\-]*?)[ \t]+RESPONSE[ \t]+#?(\d{1,4})/i.exec(body.slice(0, 400));
  const H = (x) => new RegExp(`(^|\\n)[ \\t>*#_\`]*[A-Z0-9][A-Z0-9 _\\-]*? REQUESTS ${x}[ \\t*_\`:]*(?=\\n|$)`);
  const requests = v3Section(body, H('FOR[ \\t]+[A-Z0-9][A-Z0-9 _\\-]*?')) || '';
  const userRequest = v3Section(body, H('THE USER(?![ \\t]*[\\-\u2013\u2014:]+[ \\t]*PAUSE)')) || '';
  const pause = v3Section(body, H('THE USER[ \\t]*[\\-\u2013\u2014:]+[ \\t]*PAUSE RELAY')) || '';
  return {
    fmt: 'v3', name: st.name, num: st.num, payload, files, respondingTo: rt ? { name: rt[2].trim().toUpperCase(), num: rt[3] } : null,
    response: body.trim(), requests, hasRequests: !!requests, userRequest, pause, complete: /\bSESSION COMPLETE\b/.test(body), hasEnd: !!en,
    tailAfterEnd: en ? t.slice(en.end).trim().length : -1
  };
}
function parseTurn(raw) {
  const t = String(raw || '').replace(/\r/g, '');
  const v3 = parseV3(t);
  if (v3) return v3;
  const starts = [...t.matchAll(/([A-Z0-9][A-Z0-9_\-]*(?: [A-Z0-9][A-Z0-9_\-]*){0,2}) RESPONSE (\d{1,4}|#{1,4}|[A-Z0-9-]{1,8}) START\b/dg)];
  if (!starts.length) return null;
  const ends = [...t.matchAll(/RESPONSE (?:\d{1,4}|#{1,4}|[A-Z0-9-]{1,8}) END\b/g)];
  const lastEnd = ends.length ? ends[ends.length - 1].index : Infinity;
  const before = starts.filter((m) => m.index < lastEnd);
  const start = (before.length ? before : starts)[(before.length ? before : starts).length - 1];
  const from = start.indices[1][0];
  const after = start.index + start[0].length;
  const endRe = /RESPONSE (?:\d{1,4}|#{1,4}|[A-Z0-9-]{1,8}) END\b/g;
  endRe.lastIndex = after;
  const end = endRe.exec(t);
  const respEnd = end ? end.index + end[0].length : -1;
  const body = end ? t.slice(after, end.index) : t.slice(after);
  const tailOff = respEnd >= 0 ? respEnd : after;
  const tail = t.slice(tailOff);
  const ur = /(^|\n)[ \t>*#_`]*USER (?:REQUESTS?|QUESTIONS?)\b[ \t*_`:]*/.exec(tail);
  const eot = /\bEND OF TURN\b/.exec(tail);
  const urStart = ur ? ur.index + ur[1].length : -1;
  const cut = ur ? tailOff + urStart : (eot ? tailOff + eot.index : t.length);
  const complete = /\bSESSION COMPLETE\b/.test(tail);
  let payload = t.slice(from, cut).replace(/\bSESSION COMPLETE\b/g, '').trimEnd();
  if (complete) payload += '\n\nSESSION COMPLETE';
  // File blocks become attachments: pull them out and leave a placeholder
  const files = [];
  payload = payload.replace(/FILE START:?[ \t]*([^\n]*)\n([\s\S]*?)\n[ \t>*_`]*FILE END\b/g, (_m, name, body) => {
    files.push({ name: fileName(name), content: cleanFileBody(body) });
    return `\u0000FILE${files.length - 1}\u0000`;
  });
  const rq = /(^|\n)[ \t>*#_`]*(?:[A-Z0-9][A-Z0-9_\- ]*? REQUESTS [A-Z0-9][A-Z0-9_\- ]*?[ \t*_`:]*(?=\n|$)|NEXT ACTION[ \t*_`:]*)/.exec(tail);
  const rqEnd = ur ? urStart : (eot ? eot.index : tail.length);
  const requests = rq && rq.index < rqEnd ? tail.slice(rq.index + rq[0].length, rqEnd).trim() : '';
  let userRequest = '';
  if (ur) {
    const s = ur.index + ur[0].length;
    const nxt = /(^|\n)[ \t>*#_`]*(?:NEXT ACTION|SESSION COMPLETE|END OF TURN)\b/.exec(tail.slice(s));
    const e = nxt ? s + nxt.index : (eot && eot.index > s ? eot.index : tail.length);
    userRequest = tail.slice(s, e).replace(/\bSESSION COMPLETE\b/g, '').trim();
  }
  const rt = /RESPONDING TO[ \t:]+([A-Z0-9][A-Z0-9 _-]*?)[ \t]+(?:RESPONSE[ \t]+)?#?(\d{1,4})\b/i.exec(t.slice(after, after + 400));
  return {
    name: start[1], num: start[2], payload, files, respondingTo: rt ? { name: rt[1].trim().toUpperCase(), num: rt[2] } : null,
    response: body.replace(/[A-Z0-9_\- ]*$/, '').trim(),
    requests, hasRequests: !!(rq && rq.index < rqEnd), userRequest, complete, hasEnd: !!eot
  };
}
// A label's text in a reply without relay lines (e.g. "USER QUESTION: blocking - which hardware?")
function labelText(t, re) {
  const m = new RegExp(`(^|\\n)[ \\t>*#_\`]*${re}\\b[ \\t*_\`:]*`, 'i').exec(String(t || ''));
  if (!m) return '';
  const rest = String(t).slice(m.index + m[0].length);
  const nxt = /(^|\n)[ \t>*#_`]*(?:NEXT ACTION|SESSION COMPLETE|END OF TURN)\b/.exec(rest);
  return (nxt ? rest.slice(0, nxt.index) : rest).trim();
}
// ---------- Files ----------
function fileName(n) {
  const v = String(n || '').replace(/[*_`]/g, '').trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '-');
  return v || 'file.txt';
}
function cleanFileBody(b) {
  let lines = String(b).replace(/\r/g, '').split('\n');
  // drop chat-site UI labels that innerText picks up at the top of code boxes ("html", "Copy code"…) and code fences
  for (let k = 0; k < 3 && lines.length; k++) {
    const l = lines[0].trim();
    if (/^```/.test(l) || /^(copy( code)?|copy|edit|run|download|[a-z0-9+#.-]{1,12})$/i.test(l) && !/[<{(;=]/.test(l)) lines.shift(); else break;
  }
  while (lines.length && /^(```|copy( code)?)$/i.test(lines[lines.length - 1].trim())) lines.pop();
  return lines.join('\n').trim() + '\n';
}
function mimeFor(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  return ({ html: 'text/html', htm: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', csv: 'text/csv', md: 'text/markdown', xml: 'application/xml', svg: 'image/svg+xml', py: 'text/x-python', ts: 'text/plain' })[ext] || 'text/plain';
}
function sessionDriveFolder() {
  if (!session) startNewSession();
  if (!session.driveFolder) {
    const d = new Date(session.created || Date.now()), z = (n) => String(n).padStart(2, '0');
    session.driveFolder = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}${z(d.getMinutes())} ${short(sessionTitle(), 40).replace(/[<>:"/\\|?*…]/g, '').trim()}`.trim();
    autosave();
  }
  return session.driveFolder;
}
async function saveReplyFiles(i, p) {
  for (const f of p.files || []) {
    const r = await window.api.driveSave({ folder: sessionDriveFolder(), name: `${String(p.num).replace(/#/g, '')}-${aiName(i)}-${f.name}`, content: f.content });
    if (r.ok) { f.saved = r; note(`Saved ${r.name} → ${r.onDrive ? 'Google Drive' : 'Documents (Drive for desktop not found)'}`); }
    else { f.saved = null; note(`Couldn't save ${f.name}: ${r.error}`, true); }
  }
}
// Build the outgoing text + attachments for a hop
function hopContent(parsed) {
  const files = (parsed.files || []).map((f) => ({ name: f.saved ? f.saved.name : f.name, content: f.content, saved: f.saved }));
  const text = parsed.payload.replace(/\u0000FILE(\d+)\u0000/g, (_m, k) => {
    const f = files[+k];
    return f ? `[File attached: ${f.name}${f.saved ? ' · saved in ' + f.saved.rel : ''}]` : '';
  });
  return { text, files };
}

const pad3 = (n) => String(n).padStart(3, '0');
// Every delivered message ends with the exact two lines the AI's reply must start with (the app supplies the numbers)
function startLines(to, from, num) {
  const me = aiName(to), other = aiName(from), n = pad3(R.nums[to] + 1);
  return `\n\n---\nRELAY FORMAT: reply in exactly this shape${R.remind[to] ? ' (your last reply didn\'t)' : ''}. Copy the START, "response to" and END lines exactly.\n\n` +
    `---${me} START~ RESPONSE ${n}---\n\n${me} response to ${other} RESPONSE ${num}\n\n(your answer: clean text or tables; share files as Google Drive links)\n\n` +
    `${me} REQUESTS FOR ${other}\nNONE\n\n${me} REQUESTS THE USER\nNONE\n\n${me} REQUESTS THE USER — PAUSE RELAY\nNONE\n\n---${me} END~ RESPONSE ${n}---\n\n` +
    `Replace NONE only with a real request. Use PAUSE RELAY only if you can't continue without Justin. Write nothing after the END line.`;
}
// Old one-line reminder (kept for the moderator's own messages)
const reminder = (to) => settings.sharedDocs
  ? `\n\n(Relay: reply here in the chat, in plain text, as ${aiName(to)} RESPONSE … END OF TURN. Long documents go in the Shared Docs folder as Google Docs, with the link in your reply. No artifacts or canvas.)`
  : `\n\n(Relay: reply here in the chat, in plain text, as ${aiName(to)} RESPONSE … END OF TURN. No documents, artifacts or canvas: ${aiName(1 - to)} only gets chat text.)`;
const docsRule = (i) => settings.sharedDocs ? `\n\nShared documents:\n- For anything long (a spec, a review, a plan), create a Google Doc in this Google Drive folder with your Google Drive connector: ${settings.sharedDocs}\n- Put the doc's link in your response, with a short summary of what's in it and what changed. ${aiName(1 - i)} opens the same doc and works on it there.\n- If you can read the doc but can't edit it, write your changes in your response and ${aiName(1 - i)} will apply them.\n- Still start your chat reply with the two lines the relay gives you: the relay only passes chat text. Never use canvas, artifacts or downloads.` : '';
function intro(i) {
  const rules = settings.framework.replaceAll('{ME}', aiName(i)).replaceAll('{OTHER}', aiName(1 - i)) + docsRule(i);
  return R.task ? rules + '\n\nTASK:\n' + R.task : rules;
}

// ---------- Relay engine ----------
function refreshPendingNote() {}
function hidePending() {}

function setRelay(on, why) {
  setTimeout(renderWorkLine, 0);
  if (on === R.on) { updateControls(); return; }
  R.on = on;
  if (on) {
    lastActivity = Date.now(); doctorShownFor = 0;
    R.waitingOn = null;
    R.turn = 0; R.complete = [false, false]; stab[0] = stab[1] = null;
    R.blocker = '';
    for (const i of [0, 1]) if (!R.known[i].length) R.rebase[i] = true; // fresh: start from whatever is on screen now
    note(why || 'Relay on. Replies from either AI are copied to the other.');
  } else { note(why || 'Relay off.'); summarizeSoon(); }
  if (settings.auto !== on && !why) { settings.auto = on; saveSettings(); } // remember your choice (not auto-stops)
  updateControls();
  refreshDelivery();
  autosave();
}


// Watch both panes; relay any reply that's finished and new
// Called when a pane moves to a different chat: start fresh there; anything in flight with that chat is cancelled
function paneChatChanged(i, fromId = '', toId = '') {
  // Justin may browse other chats and come back. Nothing is sent or cancelled here: the chat on screen at the moment
  // of pasting is where a message goes, and an answer is read only from the chat it was sent to.
  const fl = inflight();
  const backHome = fl && fl.to === i && fl.state === 'awaiting' && destOf(i) === fl.destId;
  R.rebase[i] = !backHome; // a chat he browses to: what's already there isn't new
  R.introduced[i] = !!R.introChats[destOf(i)];
  stab[i] = null;
  recordNav(i, `${backHome ? 'back in the original chat' : 'moved to a different chat'} (${String(fromId).slice(0, 12)}… → ${String(toId).slice(0, 12)}…)`);
  autosave();
}
// Cancel a delivery against the old chat and send the same message to the chat now on screen once it's ready
function carryTo(e) {
  const src = e.src; // cancelling clears the stored text, so keep it first
  setState(e, 'cancelled', { cancelWhy: 'chat switched: the message follows to the new chat' });
  e.src = src;
  if (R.inflight === e.id) R.inflight = null;
  R.introduced[e.to] = false;
  if (src) {
    R.carry = { from: e.from, to: e.to, src, key: e.hash, num: e.num, at: Date.now() };
    note(`${label(e.to)} switched chats. ${label(e.from)} RESPONSE ${e.num || '?'} goes to the new chat as soon as it's ready.`);
  } else note(`${label(e.to)} switched chats. Ask the moderator to send ${label(e.from)}'s latest reply there.`, true);
}
async function tryCarry(reads) {
  const c = R.carry, p = panes[c.to], a = adapterFor(p);
  if (!a || Date.now() - c.at < 1500) return;
  const comp = await run(p, pgComposer, a.input, [a.reply, a.user].filter(Boolean).join(', ')).catch(() => null);
  const r = reads[c.to];
  if (!comp || !comp.found || !r || r.busy || working[c.to]) {
    if (Date.now() - c.at > 180000) { R.carry = null; holdMessage(c.from, c.src, c.key, c.num, `${label(c.to)}'s chat wasn't ready to receive it`); note(`${label(c.to)}'s chat didn't become ready in 3 minutes, so ${label(c.from)} RESPONSE ${c.num || '?'} is held. Tell the moderator "resend" when it's ready.`, true); return; }
    setPhase(`Waiting for ${label(c.to)}'s chat to be ready…`); return;
  }
  R.carry = null;
  R.rebase[c.to] = false; if (r.key) knownAdd(c.to, r.key);
  await route(c.from, c.src, c.key, { force: true, allowRepeat: true });
}
// Navigation and crash history for the debug report
const navLog = [];
function recordNav(i, what) { navLog.push(`${new Date().toLocaleTimeString()}  ${label(i)} ${what}`); if (navLog.length > 30) navLog.shift(); }

// ================= Delivery ledger =================
// Every relayed message gets a durable identity (conversation + site message id + hash of its canonical text).
// Site UI that changes on its own ("27 minutes ago", icon glyphs, tool-status lines) is stripped before hashing,
// so the same message can never look new again. Each delivery moves through:
//   captured → queued → (submitted) awaiting → completed      or      uncertain → checked before any resend
const UI_LINE = /^(?:\d+\s+(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago|an? (?:second|minute|hour|day|week|month|year) ago|just now|yesterday|today|edited)$/i;
function canonicalText(raw) {
  let t = String(raw || '').replace(/\r/g, '');
  const k = t.lastIndexOf('END OF TURN');
  if (k >= 0) t = t.slice(0, k + 11); // site UI after the end marker
  const mk = v3Marks(t);
  if (mk) t = t.slice(mk.st.at, mk.en ? mk.en.end : t.length); // tool-status lines before START~ and site UI after END~
  const starts = [...t.matchAll(/[A-Z0-9][A-Z0-9_\-]*(?: [A-Z0-9][A-Z0-9_\-]*){0,2} RESPONSE (?:\d{1,4}|#{1,4}|[A-Z0-9-]{1,8}) START\b/g)];
  if (starts.length > 1) t = t.slice(starts[starts.length - 1].index); // tool-status lines printed before a repeated START
  return t.split('\n').map((l) => l.replace(/[\uE000-\uF8FF]/g, '').trim()).filter((l) => l && !UI_LINE.test(l)).join('\n');
}
function hashText(str) { // cyrb53: fast, stable, good enough to tell messages apart
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) { const ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}
// Where a delivery is aimed: the chat id, or for a chat that has no id yet (brand-new chat, Project home) the exact page.
const destOf = (i) => { const u = curUrl(panes[i]); const id = chatId(u); if (id) return id; try { const x = new URL(u); return 'url:' + x.host + x.pathname; } catch { return 'url:' + String(u || ''); } };
// Has pane i left that destination? Before our send nothing may change at all. After a send (allowBind), a page with no
// chat id gaining one is the new chat being created by our message, not a move. Older ledger entries (no destId) are bound
// to the restored chat in reconcile before anything else happens.
// 'same' · 'moved' · 'provisional' (aimed at a chat with no id yet, which now has one: it may be our own message
// creating that chat, but that only counts once our message is seen there)
const destState = (i, dest) => {
  if (!dest) return 'same'; // not a ledger delivery (moderator message, answer card). Every delivery gets a destId.
  const cur = destOf(i);
  if (cur === dest) return 'same';
  return dest.startsWith('url:') && !cur.startsWith('url:') ? 'same' : 'moved'; // a new chat getting its id is still that chat
};
// Before anything was pressed, any change is a move. After a press, a provisional chat is left to the delivery check.
const movedFrom = (i, dest, afterPress = false) => { const st = destState(i, dest); return st === 'moved' || (st === 'provisional' && !afterPress); };
const KEY_VERSION = 2; // bump whenever reading/canonicalising changes the text a message hashes to
const msgKey = (raw) => (raw ? hashText(norm(canonicalText(raw))) : '');
const convKey = (i) => chatId(curUrl(panes[i])) || chatPath(curUrl(panes[i])) || `pane${i + 1}`;
const nowIso = () => new Date().toISOString();
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '?');
const knownHas = (i, k) => R.known[i].includes(k);
function knownAdd(i, k) { if (k && !knownHas(i, k)) { R.known[i].push(k); if (R.known[i].length > 400) R.known[i].splice(0, R.known[i].length - 400); } }
const ledgerGet = (id) => R.ledger.find((x) => x.id === id);
const inflight = () => (R.inflight ? ledgerGet(R.inflight) : null);
const ACTIVE = ['queued', 'uncertain', 'awaiting'];
async function saveNow() {
  clearTimeout(saveTimer);
  if (!session) startNewSession();
  try {
    if (window.__jpFailSave) throw new Error('test: save disabled');
    if (window.__jpSaveDelay) await sleep(window.__jpSaveDelay);
    if (window.__jpSaveResult) return window.__jpSaveResult; // test hook: pretend the save landed only on this computer
    const r = await window.api.saveSession(snapshot());
    if (r === false || (r && r.error)) throw new Error((r && r.error) || 'not saved');
    if (r && r.where === 'local' && !saveNow.warned) { saveNow.warned = true; note(`Couldn't save the session to Google Drive (${r.driveError || 'error'}), so it was saved on this computer instead.`, true); }
    if (r && r.where === 'drive') { saveNow.warned = false; if (session) session.driveBacked = true; }
    return (r && r.where) || 'drive'; // 'drive' | 'computer' (no Drive set) | 'local' (Drive failed, kept on this computer)
  } catch (e) { recordError('Session save failed: ' + e.message); return false; }
}
function setState(e, st, extra = {}) {
  lastActivity = Date.now();
  e.state = st;
  e[st + 'At'] = nowIso();
  Object.assign(e, extra);
  if (!ACTIVE.includes(st) && st !== 'captured') { delete e.files; delete e.src; R.ledger.slice(0, -8).forEach((o) => { delete o.out; }); } // keep the session file lean once a delivery is settled
  refreshDelivery();
  return saveNow(); // durable before the next step touches a site
}
async function readPane(i) {
  const p = panes[i]; const a = adapterFor(p);
  if (!a) return null;
  let r = await run(p, pgRead, a.reply, a.busy || '', a.user || '');
  // A taught setting that reads blank: fall back to the built-in one for this site
  if (!r.text && a.taughtReply && a.taughtReply !== a.reply) {
    const r2 = await run(p, pgRead, a.taughtReply, a.busy || '', a.user || ''); if (r2.text) r = r2;
  }
  r.key = msgKey(r.text);
  return r;
}
function block(why) {
  R.blocker = why;
  setTimeout(renderWorkLine, 0);
  if (R.on) setRelay(false, `Paused: ${why}`);
  else note(`Paused: ${why}`, true);
  refreshDelivery();
  watchdog('stop', why);
}
function holdMessage(i, text, key, num, why) {
  if (!R.held.some((h) => h.key === key)) R.held.push({ key, from: i, num: num || '', text, at: nowIso(), why });
  renderQuestions();
  note(`Held ${label(i)} RESPONSE ${num || '?'} (${why}). It has not been sent. Ask the moderator to send it, or to drop it.`, true);
  refreshDelivery();
  saveNow();
}

let ticking = false; // one check at a time, so a reply can never be sent twice
const working = [false, false];
const lastKey = ['', ''];
const lastWorkAt = [0, 0]; // when each AI was last seen working
const keyChangedAt = [Date.now(), Date.now()];   // when the reply we read last changed
const pageChangedAt = [0, 0];                     // when the page's text last changed
const pageSig = [-1, -1];
let lastActivity = Date.now();                    // anything moving at all (for the Doctor's auto-run)
async function tick() {
  if (R.busy || ticking) return;
  ticking = true;
  try { await tickOnce(); } finally { ticking = false; }
}
// A reply is finished once it contains END OF TURN. Anything the site shows after it (timestamps, "Create a doc",
// "Create a spreadsheet" suggestions…) is disregarded. "Still working" is judged by the site's busy signs + the re-check.
const endsWithEot = (t) => String(t || '').lastIndexOf('END OF TURN') >= 0 || v3Done(t);
// The matching END~ line is at the bottom of the reply (site buttons and timestamps after it don't count)
const v3Done = (t) => { const pt = parseV3(String(t || '').replace(/\r/g, '')); return !!(pt && pt.hasEnd && pt.tailAfterEnd < 300); };
// The destination's reply is "new" only if its content differs from what was there before we sent AND
// a new message element appeared (count went up or the site's message id changed).
// Sites keep only the last few messages loaded, so counts can't be trusted. Identity is the canonical text:
// timestamps/UI are already stripped, so a different key means a genuinely different (new) reply.
const isNewReplyFor = (fl, r) => !!r.key && r.key !== fl.base.hash;
// Does the destination's latest user message look like what we sent?
const headMatches = (e, r) => {
  if (!r || !r.userLast || !e.out) return false;
  const a = norm(r.userLast).slice(0, 60), b = norm(e.out).slice(0, 60);
  return a.length >= 20 && (b.startsWith(a) || a.startsWith(b));
};

// Is this reply the answer to that delivery? Its chat's latest sent message must be that delivery's own text.
// (A site that can't show sent messages can't tell: the reply is taken as the answer, as before.)
// The reply's RESPONDING TO line names this delivery ("RESPONDING TO CLAUDE 001")
function namesDelivery(fl, text) {
  const pt = parseTurn(text || '');
  return !!(pt && pt.respondingTo && fl.num && pt.respondingTo.name === aiName(fl.from).toUpperCase() && +pt.respondingTo.num === +fl.num);
}
let lastSentCheck = '';
function noteSentCheck(e, r, why) {
  const h = (x) => JSON.stringify(norm(x || '').slice(0, 80));
  lastSentCheck = `${new Date().toLocaleTimeString()} ${label(e.to)} (${why}): sent messages before ${e.base.userCount}, now ${r.userCount}\n    last sent now: ${h(r.userLast)}\n    last sent before: ${h(e.base.userLast)}\n    ours: ${h(e.out)}`;
}
function answersDelivery(fl, r) {
  return !!r; // the relay copies whatever that chat says next (Justin's rule: keep the relay going)
}
function answersDeliveryOld(fl, r) {
  if (!r || r.userCount < 0) return false;
  if (headMatches(fl, r)) return true;
  if (namesDelivery(fl, r.text)) return true; // the reply's own RESPONDING TO line names this delivery
  // The page shows no new sent message at all (some sites' sent messages can't be read reliably): nothing says this
  // reply answers anything else, so it's the answer. A NEW sent message that isn't ours still means Justin typed there.
  if (fl.out && userEvidence(fl, r) === 'none') { noteSentCheck(fl, r, 'no new sent message seen; reply taken as the answer'); return true; }
  if (fl.nudgeHead && norm(r.userLast || '').startsWith(fl.nudgeHead.slice(0, 40))) return true; // our re-ask for this same delivery
  if (settings.chipProof && fl.chipped && r.userChip) return true;
  return false;
}
// Heads of everything the app typed into each chat (deliveries, moderator messages, nudges)
function noteSent(i, text) { (R.sentHeads[i] = R.sentHeads[i] || []).push(norm(text).slice(0, 80)); if (R.sentHeads[i].length > 30) R.sentHeads[i].shift(); }
// Does this finished reply answer something the app sent? 'ours' · 'other' (Justin typed there directly) · 'unknown'
function replyOrigin(i, r) {
  if (!r || r.userCount < 0) return 'unknown';           // this site can't show sent messages
  const ul = norm(r.userLast || '');
  if (!ul) return 'unknown';
  const heads = R.sentHeads[i] || [];
  if (!heads.length) return 'unknown'; // nothing sent by the app yet in this session
  const a = ul.slice(0, 60);
  if (heads.some((h) => h.startsWith(a.slice(0, Math.min(a.length, h.length))) || a.startsWith(h.slice(0, Math.min(a.length, h.length))))) return 'ours';
  if (settings.chipProof && R.chipped[i] && r.userChip) return 'ours'; // our long message shows as an attachment
  return 'other';
}
// Every file we attached shows on the sent message itself?
function filesSeen(e, r) {
  if (!e.fileCount) return true;
  const shown = String((r && r.userFiles) || '').toLowerCase().split(' | ');
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // each file's complete name must appear on an attachment element as a whole name ("old-plan.txt" isn't "plan.txt")
  return (e.fileNames || []).length === e.fileCount && e.fileNames.every((n) => n && shown.some((t) => new RegExp(`(^|[\\s·|,])${esc(String(n).toLowerCase())}($|[\\s·|,])`).test(t.trim())));
}
// What the destination's own "sent" messages say about a delivery: 'match' (our message is there), 'other' (a NEW
// message is there that isn't ours, e.g. Justin typed something), or 'none' (no new sent message / site can't show them).
function userEvidence(e, r) {
  if (!r || r.userCount < 0) return 'none';
  const changed = r.userCount > e.base.userCount || (e.base.userLast !== undefined && !!r.userLast && r.userLast !== e.base.userLast);
  if (!changed) return 'none';
  if (headMatches(e, r)) return filesSeen(e, r) ? 'match' : 'nofiles'; // our text arrived; the attachments must too
  const ul = norm(r.userLast || '');
  if (ul && (hashText(ul.slice(0, 120)) === e.headHash || norm(e.out || '').startsWith(ul.slice(0, 60)))) return filesSeen(e, r) ? 'match' : 'nofiles';
  // Files and long pastes show as chips, not text: only count them when the chip is ours (our file name, or the
  // site's pasted-text label right after we made one). A plain "Thanks" never counts.
  const low = ul.toLowerCase();
  // Our own chip: only with an attachment element in the ONE new sent message, in the same chat. Off until a live check
  // confirms the signal on ChatGPT and Claude (settings.chipProof); until then an ambiguous chip stays uncertain.
  if (settings.chipProof && e.chipped && r.userChip && r.userCount === e.base.userCount + 1 && destState(e.to, e.destId) === 'same') return 'match';
  if (!ul) return 'unreadable';
  return 'other';
}
async function tickOnce() {
  const stableMs = Math.max(3, settings.stableSec || 2) * 1000;
  const fallbackMs = (settings.fallbackSec || 90) * 1000;
  const reads = [];
  for (const i of [0, 1]) {
    let r = null;
    try { r = await readPane(i); } catch {}
    reads[i] = r;
    if (!r) continue;
    try { await checkPerm(i); } catch {}
    try { const sg = await run(panes[i], pgSig); if (sg !== pageSig[i]) { if (pageSig[i] >= 0) pageChangedAt[i] = Date.now(); pageSig[i] = sg; } } catch {}
    if (r.key !== lastKey[i]) { keyChangedAt[i] = Date.now(); lastActivity = Date.now(); }
    const w = !!r.busy || (r.key !== lastKey[i] && !!lastKey[i]);
    if (w) lastWorkAt[i] = Date.now();
    lastKey[i] = r.key;
    if (w !== working[i]) { working[i] = w; refreshBusy(); }
  }
  maybeAutoDoctor();
  if (!R.on) return;
  if (R.carry && !R.busy) { await tryCarry(reads); return; }
  const fl = inflight();
  // 1) An unconfirmed delivery is resolved by looking at the destination before anything else happens
  if (fl && (fl.state === 'queued' || fl.state === 'uncertain')) { await reconcile(fl, reads[fl.to]); return; }
  if (fl && fl.state === 'captured' && !fl.attempts && fl.out) { note(`Resuming ${label(fl.from)} ${fl.num || ''} → ${label(fl.to)}: it was saved but never sent.`); await submit(fl); return; }
  // 1b) The AI looks finished but nothing usable came back (often: it wrote the answer into a document)
  if (fl && fl.state === 'awaiting') await checkFormatStall(fl, reads[fl.to]);
  else if (R.formatStall) { R.formatStall = null; pushStatus(); }
  // 1c) The box cleared but the AI never started (site error, usage limit…): tell Justin once
  if (fl && fl.state === 'awaiting' && !fl.noStartNoted && destState(fl.to, fl.destId) === 'same' && Date.now() - new Date(fl.awaitingAt || fl.queuedAt).getTime() > 300000 && (lastWorkAt[fl.to] || 0) < new Date(fl.awaitingAt || fl.queuedAt).getTime()) {
    fl.noStartNoted = true;
    if (fl.evidence !== 'A' && (await sentVisible(fl))) fl.evidence = 'A'; // fresh look at the original chat first
    if (fl.evidence !== 'A') fl.evidence = 'C';
    watchdog('noreply', `${label(fl.to)} hasn't started answering ${label(fl.from)} RESPONSE ${fl.num || '?'} in 5 minutes`);
  }
  // 2) Waiting too long for a reply
  if (fl && fl.state === 'awaiting' && Date.now() - new Date(fl.awaitingAt || fl.queuedAt).getTime() > (settings.timeoutMin || 60) * 60000) {
    block(`no reply from ${label(fl.to)} (${aiName(fl.to)}) ${settings.timeoutMin || 60} min after delivering ${label(fl.from)} RESPONSE ${fl.num || '?'}.`);
    return;
  }
  for (const i of [0, 1]) {
    const r = reads[i];
    if (!r) continue;
    if (fl && fl.to === i && fl.state === 'awaiting' && destState(i, fl.destId) === 'moved') { stab[i] = null; setPhase(`Waiting for ${label(i)}'s answer in its original chat (another chat is on screen)`); continue; }
    if (R.rebase[i]) { knownAdd(i, r.key); R.rebase[i] = false; stab[i] = null; continue; }
    if (!r.text || r.busy) { stab[i] = null; continue; }
    if (knownHas(i, r.key)) { stab[i] = null; continue; } // already handled: timestamps or UI changes don't make it new
    if (fl && fl.to === i && !isNewReplyFor(fl, r)) continue; // still the previous reply, not the answer to what we sent
    if (R.lastSent[i] && norm(r.text).startsWith(R.lastSent[i])) { knownAdd(i, r.key); continue; } // our own paste echoed back
    if (!stab[i] || stab[i].key !== r.key) { stab[i] = { key: r.key, since: Date.now() }; setPhase(`${label(i)} is replying…`); continue; }
    // Done = not working and the text has stopped changing. END OF TURN just lets it go sooner. Without a working
    // signal for this site, wait longer before trusting a pause.
    const ad = adapterFor(panes[i]);
    const waitMs = v3Done(r.text) ? 0 : endsWithEot(r.text) ? stableMs : (ad && ad.busy ? Math.max(stableMs, (settings.doneSec || 10) * 1000) : fallbackMs); // matching END~ at the bottom: no stability wait
    if (Date.now() - stab[i].since < waitMs) continue;
    // Final check: the AI really is done (same content, nothing running) before anything is relayed
    setPhase(`Checking ${label(i)} is done…`);
    await sleep(3000);
    let r2 = null;
    try { r2 = await readPane(i); } catch {}
    if (!r2 || r2.busy || r2.key !== r.key || r2.count !== r.count) { stab[i] = null; continue; }
    stab[i] = null;
    knownAdd(i, r2.key);
    await onFinished(i, r2);
    return;
  }
  if (R.on && !R.busy) setPhase(working[0] || working[1] ? `${label(working[0] ? 0 : 1)} is working…` : (inflight() ? `Waiting for ${label(inflight().to)}'s reply` : 'On · waiting for a reply'));
}

// A finished, never-seen message from pane i
async function onFinished(i, r) {
  if (R.private[i]) { note(`${label(i)} is Private, so its reply stays there. Switch it back to Relay to pass replies on.`); return; } // not logged, paired or sent
  const fl = inflight();
  // While the relay waits for this chat's answer to a delivery, a reply to something Justin typed straight into it
  // is not that answer: hold it and keep waiting. (Outside that, Relay mode means his direct typing is relayed;
  // the Private switch is how he keeps a conversation to himself.)
  if (fl && fl.to === i && fl.state === 'awaiting' && !answersDelivery(fl, r)) {
    holdMessage(i, r.text, r.key, (parseTurn(r.text) || {}).num || '', r.userCount < 0
      ? `${label(i)} can't show its sent messages, so I can't tell whether this answers ${label(fl.from)} ${fl.num || ''}. Teach its sent-message setting, or ask the moderator to send it`
      : `it answers a different message in ${label(i)} (typed directly or sent by the moderator), not ${label(fl.from)} ${fl.num || ''}`);
    note(`${label(i)} replied to a different message than the one the relay is waiting on, so that reply is held and the wait goes on. Ask the moderator to send it if you want it relayed.`, true);
    return;
  }
  if (fl && fl.to === i) {
    await setState(fl, 'completed', { responseHash: r.key });
    R.inflight = null;
  } else if (fl) {
    // A new message from the side we are NOT waiting on (e.g. a revision, or something typed there directly)
    if (R.private[i]) return; // Justin's own conversation
    const pt = parseTurn(r.text);
    addLog({ who: label(i), text: r.text, kind: 'reply', turn: R.turn, num: pt ? pt.num : '' });
    holdMessage(i, r.text, r.key, pt ? pt.num : '', `it arrived while waiting for ${label(fl.to)}'s reply to ${fl.num || '?'}`);
    return;
  }
  await route(i, r.text, r.key);
}

// Decide what happens to a finished message from pane i, then deliver it to the other pane
async function route(i, text, key, opts = {}) {
  R.busy = true;
  updateControls();
  try {
    // Justin's Private switch comes first: a Private chat's reply isn't logged, paired or sent, even when forced
    if (R.private[i]) { note(`${label(i)} is Private, so its reply stays there. Switch it back to Relay to pass replies on.`); return; }
    const parsed = parseTurn(text);
    addLog({ who: label(i), text, kind: 'reply', turn: R.turn, num: parsed ? parsed.num : '' });
    R.sideChat[i] = false; // an answer to a moderator message is forwarded like any other reply
    // Forward by default: a reply without the relay lines is still passed on, under the app's own header
    const p = parsed || { name: aiName(i), num: '', payload: text.trim(), files: [], response: text, requests: '', userRequest: labelText(text, 'USER (?:QUESTIONS?|REQUESTS?)'), complete: /\bSESSION COMPLETE\b/.test(text), hasEnd: false, respondingTo: null, plain: true };
    if (p.requests && !isNone(p.requests) && !norm(p.payload).includes(norm(p.requests).slice(0, 40))) p.payload += `\n\nNEXT ACTION: ${p.requests}`;
    // RESPONDING TO check: required in the rules, but a missing or wrong line is flagged, never a stop
    const exp = R.lastIn[i];
    if (exp && !opts.force) {
      const got = p.respondingTo;
      const ok = got && got.name === exp.name && +got.num === +exp.num;
      if (!ok) {
        R.remind[i] = true;
        note(`⚑ ${label(i)}'s reply ${got ? `says RESPONDING TO ${got.name} ${got.num}` : p.plain ? 'is missing the START and RESPONDING TO lines' : 'is missing the RESPONDING TO line'}; it answers ${exp.name} ${exp.num}. Passed on anyway, and ${aiName(i)} gets a reminder.`, true);
      } else R.remind[i] = false;
    }
    // Same message already delivered from this pane? (identity = canonical content, not response number or commit)
    const dup = R.ledger.find((x) => x.from === i && x.hash === key && x.state !== 'cancelled');
    if (dup && !opts.allowRepeat) { note(`Skipped a repeat of ${label(i)} RESPONSE ${p.num || '?'}: identical to the message already delivered at ${fmtTime(dup.awaitingAt || dup.queuedAt)}.`); return; }
    // Loop guard: the same response number keeps coming back with changes
    const recent = Date.now() - 20 * 60000;
    const sameNum = p.num ? R.ledger.filter((x) => x.from === i && (x.aiNum ?? x.num) === p.num && x.state !== 'cancelled' && new Date(x.queuedAt || x.capturedAt).getTime() > recent) : [];
    if (sameNum.length >= 2 && !opts.force) {
      holdMessage(i, text, key, p.num, 'possible loop');
      block(`possible loop. ${label(i)} RESPONSE ${p.num} has already been delivered ${sameNum.length} times in the last 20 minutes. The newest version is held, not sent.`);
      return;
    }
    if (p.files && p.files.length) await saveReplyFiles(i, p);
    R.lastFrom = i;
    R.complete[i] = !!p.complete;
    const qBefore = questions.length;
    const asks = p.userRequest && !isNone(p.userRequest);
    const pauses = !!(p.pause && !isNone(p.pause));
    if (asks) addQuestion(i, p.num, p.userRequest);
    if (pauses) addQuestion(i, p.num, p.pause);
    // Questions for Justin queue up and the relay keeps going. Only PAUSE RELAY (or an old-style "blocking" question) pauses it.
    if (!opts.force && (pauses || (asks && /\bblocking\b/i.test(p.userRequest)))) {
      R.waitingOn = { from: i, num: p.num };
      holdMessage(i, text, key, p.num, 'waiting for your answer to a blocking question');
      setRelay(false, `Waiting for you: ${aiName(i)} asked you to decide before it continues (PAUSE RELAY). Answer in the chat below; it goes out with the held message when you say so.`);
      if (R.preapproved.length) autoModerate(i, p);
      return;
    }
    if (!opts.force) {
      if (R.complete[0] && R.complete[1]) { setRelay(false, 'Both AIs wrote SESSION COMPLETE. Relay off.'); summarizeSoon(); return; }
      if (R.turn >= maxTurns()) { holdMessage(i, text, key, p.num, `max turns (${maxTurns()}) reached`); setRelay(false, `Reached ${maxTurns()} turns. Relay off. The last message is held: turn the relay on and ask the moderator to send it.`); summarizeSoon(); return; }
    }
    if (R.private[1 - i]) { holdMessage(i, text, key, p.num, `${label(1 - i)} is Private`); note(`${label(1 - i)} is Private, so ${label(i)}'s reply is held. Switch it back to Relay and ask the moderator to send it.`, true); return; }
    await deliver(i, p, key, text);
  } catch (e) {
    note('Error: ' + e.message, true);
    if (R.on) setRelay(false, 'Relay off because of the error above. Fix it and turn the relay back on.');
  } finally {
    R.busy = false;
    updateControls();
    autosave();
  }
}

async function deliver(i, p, key, src = '') {
  const to = 1 - i;
  const hop = hopContent(p);
  // The app numbers every message itself; the AI's own number is kept in the record only
  const appNum = pad3(++R.nums[i]);
  const hdr = `---${aiName(i)} START~ RESPONSE ${appNum}---`;
  let out = p.fmt === 'v3' ? hop.text.replace(/^[^\n]*/, hdr)
    : p.plain ? hop.text : hop.text.replace(/^[ \t>*#_`]*[A-Z0-9][A-Z0-9_\- ]*? RESPONSE (?:\d{1,4}|#{1,4}|[A-Z0-9-]{1,8}) START\b/, '').replace(/^\s+/, '');
  if (!out.startsWith(hdr)) out = `${hdr}\n\n${out}`; // a reply without the markers still goes out whole, under the app's header
  const needsRules = !R.introChats[destOf(to)];
  if (needsRules) out = intro(to) + `\n\nBelow is ${aiName(i)}'s latest reply.\n\n` + out;
  const answers = R.queued[to].length;
  if (answers) out += '\n\nUSER RESPONSE\n' + R.queued[to].join('\n\n');
  out += startLines(to, i, appNum);
  const base = await readPane(to);
  const e = {
    id: `${convKey(i)}|${key}`, from: i, to, conv: convKey(i), dest: convKey(to), destId: destOf(to), hash: key, num: appNum, aiNum: p.num || '', fromName: aiName(i),
    state: 'captured', capturedAt: nowIso(), attempts: 0, answers, introduces: needsRules,
    base: { count: base ? base.count : 0, id: base ? base.id : '', hash: base ? base.key : '', userCount: base ? base.userCount : -1, userLast: base ? base.userLast || '' : '' },
    headHash: hashText(norm(out).slice(0, 120)),
    out, src, files: hop.files.map((f) => ({ name: f.name, content: f.content })), fileCount: hop.files.length, fileNames: hop.files.map((f) => f.name)
  };
  R.ledger.push(e);
  if (R.ledger.length > 150) R.ledger.splice(0, R.ledger.length - 150);
  R.inflight = e.id;
  await submit(e);
}

class DestChanged extends Error { constructor(i, pasted = false, maybeSent = false) { super(`${label(i)} moved to a different chat`); this.pasted = pasted; this.maybeSent = maybeSent; } }
// The destination pane moved to a different conversation while a delivery was in progress. Nothing goes into the
// new chat on its own: the message is kept (held) for Justin, and the delivery is closed against the original chat.
async function destinationMoved(e) { carryTo(e); }
async function destinationMovedOld(e, pasted, maybeSent = false) {
  // Never touch the composer: the pane now shows another chat, and its box may hold Justin's own draft
  if (maybeSent) {
    // It may already be in the old chat. Keep it open (uncertain) against that chat until Justin decides; nothing is sent elsewhere.
    await setState(e, 'uncertain', { moved: true });
    if (R.private[e.to]) { block(`${label(e.to)} was switched to Private while ${label(e.from)} RESPONSE ${e.num || '?'} was being sent, so I can't tell whether it went in. Look at ${label(e.to)}: tell the moderator "it arrived" or, after switching back to Relay, "resend".`); return; }
    block(`${label(e.to)} moved to a different chat while ${label(e.from)} RESPONSE ${e.num || '?'} was being sent, so I can't tell whether it reached the old chat. Look at the old chat: tell the moderator "it arrived" if it's there, or "resend" to send it to the chat now on screen.`);
    return;
  }
  const src = e.src || '';
  await setState(e, 'cancelled', { cancelWhy: 'destination chat changed before sending' });
  if (R.inflight === e.id) R.inflight = null;
  const why = R.private[e.to]
    ? `${label(e.to)} was switched to Private before it was sent${pasted ? ' (it may still be typed in the box; nothing was pressed)' : ''}. Switch it back to Relay and ask the moderator to send it`
    : `${label(e.to)} moved to a different chat before it was sent${pasted ? ' (it may still be typed in the old chat\'s box; nothing was pressed)' : ''}. Ask the moderator to send it to the new chat`;
  if (src) holdMessage(e.from, src, e.hash, e.num, why);
  else note(`${label(e.to)} moved to a different chat, so ${label(e.from)} RESPONSE ${e.num || '?'} wasn't sent there. Ask the moderator to send ${label(e.from)}'s latest reply again.`, true);
}
// Paste + send, then confirm it was actually submitted (a new user message appeared, or the box emptied)
async function submit(e) {
  // The delivery record must be on disk before anything is pasted: otherwise a crash could double-send
  const saved = await setState(e, 'queued');
  if (saved === 'drive') session.driveBacked = true;
  const driveLost = saved === 'local' || (saved === 'computer' && session && session.driveBacked);
  if (!saved || driveLost) {
    await setState(e, 'captured');
    block(driveLost
      ? `couldn't save the delivery record to Google Drive (it's saved on this computer only), so ${label(e.from)} RESPONSE ${e.num || '?'} was NOT sent to ${label(e.to)}. Your other computer reads this session from Drive, so sending now could make the two disagree. Check Google Drive, then turn the relay back on.`
      : `couldn't save the delivery record, so ${label(e.from)} RESPONSE ${e.num || '?'} was NOT sent to ${label(e.to)}. Check the Google Drive folder in Settings, then turn the relay back on.`);
    return;
  }
  e.attempts++;
  R.chipped[e.to] = false;
  await bindToScreen(e);
  const pressGate = async () => { e.pressedAt = nowIso(); const ok = saveOk(await saveNow()); if (!ok || (wdGuards.has(e.id) && wdGuards.get(e.id)())) { delete e.pressedAt; if (ok) await saveNow(); return false; } return true; };
  R.beforePress = pressGate;
  try {
    if (movedFrom(e.to, e.destId) || R.private[e.to]) throw new DestChanged(e.to);
    await sendOnly(e.to, e.out, e.files || [], undefined, e.destId);
  } catch (err) {
    if (err instanceof SaveFailed) {
      e.attempts--; await setState(e, 'captured'); // the record of the press couldn't be saved (or the watchdog run was cancelled), so Send was never pressed
      if (wdGuards.has(e.id) && wdGuards.get(e.id)()) { note('Watchdog fix cancelled right before Send (the relay was stopped or changed). Nothing was pressed.'); return; }
      block(`couldn't save the delivery record right before pressing Send, so ${label(e.from)} RESPONSE ${e.num || '?'} was NOT sent to ${label(e.to)} (it may be sitting in the box). Check Google Drive, then tell the moderator "resend".`);
      return;
    }
    if (err instanceof PartialPaste || err instanceof BoxNotEmpty) {
      e.attempts--; await setState(e, 'captured'); // nothing was pressed; the full message is kept
      block(err instanceof BoxNotEmpty
        ? `${label(e.to)}'s input box has an attachment I didn't add (or text I couldn't clear), so I didn't type ${label(e.from)} RESPONSE ${e.num || '?'} into it. Remove it, then tell the moderator "resend".`
        : `${label(e.to)}'s input box only took part of ${label(e.from)} RESPONSE ${e.num || '?'} (or changed it), so I sent nothing and left the box as it is. Clear the box; the full message is kept: tell the moderator "resend".`);
      return;
    }
    if (!(err instanceof DestChanged)) throw err;
    await destinationMoved(e, err.pasted, err.maybeSent);
    return;
  } finally { if (R.beforePress === pressGate) R.beforePress = null; } // the hook belongs to this attempt only
  if (R.chipped[e.to]) e.chipped = true;
  e.pressedAt = e.pressedAt || nowIso();
  await afterPress(e, await verifySubmitted(e));
}
// What the box shows after our Send decides it: empty = delivered; our text still there = press once more
async function afterPress(e, v) {
  if (v === 'moved') { carryTo(e); return; }
  if (v === 'yes') { await markSubmitted(e); return; }
  if (v === 'text') { await retryOnce(e, 'text'); return; }
  await setState(e, 'uncertain');
  if (v === 'stuck') block(`${label(e.from)} RESPONSE ${e.num || '?'} is still sitting in ${label(e.to)}'s input box as an attachment and wasn't sent. Press send in ${label(e.to)}, then tell the moderator "it arrived". Or say "reset".`);
  else if (v === 'other') block(`After Send, ${label(e.to)}'s input box holds something other than ${label(e.from)} RESPONSE ${e.num || '?'}. Look at ${label(e.to)}: tell the moderator "it arrived" or "resend".`);
  else note(`Couldn't confirm ${label(e.from)} RESPONSE ${e.num || '?'} in ${label(e.to)} yet${destState(e.to, e.destId) === 'moved' ? ' (another chat is on screen; I will check when you are back in the original one)' : ''}. Checking again.`);
}
// Right before pasting: the chat on screen is the destination (Justin may have moved on to another chat)
async function bindToScreen(e) {
  const cur = destOf(e.to);
  if (cur === e.destId) return;
  e.destId = cur;
  const nb = await readPane(e.to).catch(() => null);
  if (nb) e.base = { count: nb.count, id: nb.id || '', hash: nb.key, userCount: nb.userCount, userLast: nb.userLast || '' };
  if (!R.introChats[cur] && !e.introduces) { e.out = intro(e.to) + `\n\nBelow is ${aiName(e.from)}'s latest reply.\n\n` + e.out; e.introduces = true; } // a chat that hasn't had the rules
}
async function verifySubmitted(e) {
  const p = panes[e.to]; const a = adapterFor(p);
  const t0 = Date.now() - 2700; // typeAndSend already waited ~2.7 s after pressing
  let c = null;
  for (const at of [2000, 5000, 15000]) {
    await sleep(Math.max(0, at - (Date.now() - t0)));
    if (destState(e.to, e.destId) === 'moved') return 'unknown'; // Justin moved on right after Send: judged in the original chat when he's back
    c = await run(p, pgComposer, a.input, [a.reply, a.user].filter(Boolean).join(', ')).catch(() => null);
    if (c && c.found && !stillOurs(c.text, e.out) && !(e.fileCount && c.chips)) return 'yes'; // our message left the box: delivered
  }
  if (!c || !c.found) return 'unknown';
  if (!stillOurs(c.text, e.out) && c.chips) return 'stuck';
  if (boxHasAll(c.text, e.out)) return 'text';
  return 'other';
}
// A delivery aimed at a chat with no id yet binds to the id the chat gets once our message is confirmed in it
// Called with the chat that was on screen before AND after the evidence was read (so it is the chat that supplied it)
function bindDest(e, chat) { if (chat && destState(e.to, e.destId) === 'provisional' && destOf(e.to) === chat) e.destId = chat; }
// Read the destination and the chat it is showing together; null when the chat changed during the read
async function readDest(e) {
  const before = destOf(e.to);
  let r = null; try { r = await readPane(e.to); } catch {}
  return r && destOf(e.to) === before ? { r, chat: before } : null;
}
// The single automatic retry (Justin's option B). Order: reserve it on the record (saved, on Drive for a shared
// session), THEN re-check the original chat, its sent list and the input box, and only then press exactly once.
// kind: 'chip' (our attachment still in the box) · 'text' (our text still in the box) · 'resend' (box empty, type it again)
async function retryOnce(e, kind) {
  const p = panes[e.to]; const a = adapterFor(p);
  const what = { chip: 'may still be sitting in its input box as an attachment', text: 'is still typed in its input box', resend: "isn't in its input box" }[kind] || 'wasn\'t confirmed';
  if (e.attempts >= 2) { block(retryBlock(e, 'used', what)); return; }
  e.attempts++; e.retryAt = nowIso();
  await saveNow();
  if (destState(e.to, e.destId) === 'moved') { carryTo(e); return; }
  if (kind === 'chip') { block(retryBlock(e, 'chip', what)); return; }
  const c = await run(p, pgComposer, a.input, [a.reply, a.user].filter(Boolean).join(', ')).catch(() => null);
  try {
    if (kind === 'resend' && c && c.found && !stillOurs(c.text, e.out)) { note(`Sending ${label(e.from)} RESPONSE ${e.num || '?'} to ${label(e.to)} again.`); const g = async () => { e.pressedAt = nowIso(); const ok = saveOk(await saveNow()); if (!ok || (wdGuards.has(e.id) && wdGuards.get(e.id)())) { delete e.pressedAt; if (ok) await saveNow(); return false; } return true; }; R.beforePress = g; try { await typeAndSend(p, e.out, 1, e.destId, true); } finally { if (R.beforePress === g) R.beforePress = null; } }
    else {
      if (!(c && (!e.fileCount || !c.chips) && boxHasAll(c.text, e.out))) { block(retryBlock(e, 'box', what)); return; }
      note(`${label(e.from)} RESPONSE ${e.num || '?'} was still in ${label(e.to)}'s box after Send. Pressing Send once more.`);
      e.evidence = 'D'; e.pressedAt = nowIso();
      if (!saveOk(await saveNow())) { delete e.pressedAt; block(`couldn't save the delivery record before pressing Send again, so nothing was pressed in ${label(e.to)}. Tell the moderator "resend" once Drive is reachable.`); return; }
      if (wdGuards.has(e.id) && wdGuards.get(e.id)()) { delete e.pressedAt; await saveNow(); note('Watchdog fix cancelled right before Send (the relay was stopped or changed).'); return; }
      await pressOnce(p, e.destId, boxCanon(e.out));
    }
  } catch (err) {
    if (err instanceof DestChanged) { carryTo(e); return; }
    if (err instanceof SaveFailed) { block(`couldn't save the delivery record before resending, so nothing was pressed in ${label(e.to)}. Tell the moderator "resend" once Drive is reachable.`); return; }
    if (err instanceof PartialPaste || err instanceof BoxNotEmpty) { block(`${label(e.to)}'s input box changed, so nothing was sent on the retry. Look at ${label(e.to)}, then tell the moderator "it arrived" or "resend".`); return; }
    throw err;
  }
  e.pressedAt = nowIso();
  const v = await verifySubmitted(e);
  if (v === 'moved') { carryTo(e); return; }
  if (v === 'yes') { await markSubmitted(e); return; }
  block(retryBlock(e, 'after', what));
}
function retryBlock(e, g, what) {
  if (g === 'after') return `${label(e.from)} RESPONSE ${e.num || '?'} is still in ${label(e.to)}'s input box after pressing Send twice. Look at ${label(e.to)}: press Send and tell the moderator "it arrived", or say "reset".`;
  const why = { unreadable: "I can't read its sent messages to check", moved: 'the chat changed', other: 'something new appeared there', used: 'the one automatic retry was already used', save: "the retry couldn't be saved to Google Drive first", box: 'the input box changed (it may hold your own draft), so I left it alone', chip: "I can't tell whether the attachment in the box is ours, so I didn't press send" }[g] || g;
  return `${label(e.from)} RESPONSE ${e.num || '?'} ${what} in ${label(e.to)}, and I didn't retry because ${why}. Look at ${label(e.to)}: tell the moderator "it arrived" or "resend".`;
}
// Exactly one send press (button, taught button, or Enter), only in the original chat
async function pressOnce(p, dest, wantText) {
  if (wantText == null) throw new Error(`I won't press send in ${p.label} without checking what's in its box.`); // no unchecked presses
  if (destState(p.i, dest) !== 'same' || R.private[p.i]) throw new DestChanged(p.i, true, true);
  const a = adapterFor(p);
  const msgSel = [a.reply, a.user].filter(Boolean).join(', ');
  // With wantText, the box is checked and the button pressed in one page action
  const click = async (sel) => { const c = await run(p, pgSendIfExact, a.input, sel, wantText, [], msgSel, false); if (c === 'mismatch') throw new PartialPaste(p.i); return c; };
  if (a.send && await click(a.send)) return true;
  if (a.taughtSend && a.taughtSend !== a.send && await click(a.taughtSend)) return true;
  if ((await run(p, pgSendIfExact, a.input, '', wantText, [], msgSel, true)) !== 'ok') throw new PartialPaste(p.i);
  return !!(await run(p, pgKeyEnter, a.input));
}
async function markSubmitted(e) {
  if (e.fromName && e.num) R.lastIn[e.to] = { name: e.fromName, num: e.num }; // pairing only from a confirmed delivery
  if (e.answers) R.queued[e.to].splice(0, e.answers); // your answers are removed only once they really went out
  if (e.introduces) R.introduced[e.to] = true;
  if (e.destId) R.introChats[e.destId] = true;
  R.turn++;
  hopsSinceSummary++;
  if (hopsSinceSummary >= 2) summarizeSoon(); // every 2 confirmed handoffs
  e.evidence = (await sentVisible(e)) ? 'A' : 'B';
  await setState(e, 'awaiting');
  note(`Passed ${label(e.from)} → ${label(e.to)}${e.answers ? ' + your answer' : ''}${e.fileCount ? ` + ${e.fileCount} file${e.fileCount > 1 ? 's' : ''}` : ''}.`);
}
// Evidence A: a new sent message in the delivery's own chat that starts like ours (best effort; B otherwise)
async function sentVisible(e) {
  try {
    const hdr = (String(e.out || '').match(/^---[A-Z0-9][A-Z0-9 _-]*? START~ RESPONSE \d{1,4}---/) || [''])[0];
    if (!hdr) return false; // only a message that starts with its START~ line can be verified (first-message rules come first: stays B)
    if (destState(e.to, e.destId) !== 'same') return false;
    const r = await readPane(e.to);
    if (destState(e.to, e.destId) !== 'same') return false; // the chat changed during the read
    if (!r || r.userCount < 0 || !e.base || !(r.userCount > e.base.userCount || norm(r.userLast) !== norm(e.base.userLast))) return false;
    return String(r.userFirst || '').trim() === hdr; // a new sent bubble whose first line is exactly this header
  } catch (err) { return false; }
}
// ---------- Watchdog ----------
// Wakes on every stop and on a delivery with no answer after 5 minutes. The APP decides what may be done (evidence
// ladder A–E, limits); the moderator model only writes the one line Justin reads.
let wdRunning = false;
const wdGuards = new Map(); // delivery id → "cancel the press?" check for a watchdog fix in progress
function watchdog(kind, why) {
  if (settings.watchdog === false) return;
  const fl = inflight(), key = `${kind}:${fl ? fl.id : ''}:${String(why).slice(0, 60)}`;
  if (R.wd.lastKey === key && Date.now() - (R.wd.lastAt || 0) < 60000) return; // same stop: already handled
  R.wd.lastKey = key; R.wd.lastAt = Date.now();
  const bind = { sid: session ? session.id : '', id: fl ? fl.id : '' }; // this run belongs to this session and this delivery
  setTimeout(() => runWatchdog(kind, why, bind).catch((e) => recordError('Watchdog: ' + e.message)), 1500);
}
async function wdFacts(kind, why) {
  const fl = inflight();
  const f = { kind, why: String(why).slice(0, 300), relayOn: R.on, pause: !!R.waitingOn, manualOff: !!R.manualOff };
  if (!fl) return { ...f, fl: null };
  const p = panes[fl.to], a = adapterFor(p);
  const onScreen = destState(fl.to, fl.destId) === 'same';
  let box = null, busy = false, readable = false, newer = false, receipt = false;
  if (onScreen && a) {
    const c = await run(p, pgComposer, a.input, [a.reply, a.user].filter(Boolean).join(', ')).catch(() => null);
    if (c && c.found) box = { empty: !norm(c.text), ours: stillOurs(c.text, fl.out), full: boxHasAll(c.text, fl.out) };
    const r = await readPane(fl.to).catch(() => null);
    if (destState(fl.to, fl.destId) !== 'same') box = null; // the chat changed during the read: nothing here is evidence
    else if (r) {
      busy = !!r.busy || !!working[fl.to];
      readable = r.userCount >= 0;
      const hdr = (String(fl.out || '').match(/^---[A-Z0-9][A-Z0-9 _-]*? START~ RESPONSE \d{1,4}---/) || [''])[0];
      const newBubble = !!fl.base && r.userCount >= 0 && fl.base.userCount >= 0 && (r.userCount > fl.base.userCount || norm(r.userLast) !== norm(fl.base.userLast));
      receipt = newBubble && !!hdr && String(r.userFirst || '').trim() === hdr; // our message is the newest sent bubble
      newer = !!fl.base && ((fl.base.hash && r.key && r.key !== fl.base.hash) || (newBubble && !receipt)); // a new reply, or a sent bubble that isn't ours
    } else box = null; // a failed read is not "idle"
  }
  return { ...f, fl: { id: fl.id, state: fl.state, evidence: fl.evidence || '', from: label(fl.from), to: label(fl.to), toName: aiName(fl.to), num: fl.num || '?', attempts: fl.attempts || 0, pressed: !!fl.pressedAt, ageSec: Math.round((Date.now() - new Date(fl.pressedAt || fl.queuedAt || fl.capturedAt).getTime()) / 1000), onScreen, box, busy, readable, newer, receipt } };
}
// The app's recovery rules. Returns { action: 'press' | 'send' | 'ask' | 'none', why }
function wdDecide(f) {
  if (f.pause) return { action: 'none', why: 'an AI asked Justin to decide (PAUSE RELAY)' };
  if (f.manualOff) return { action: 'none', why: 'Justin stopped the relay himself' };
  const d = f.fl;
  if (!d || !['captured', 'queued', 'uncertain', 'awaiting'].includes(d.state)) return { action: 'ask', why: 'no delivery the app can act on' };
  const n = R.wd.count[d.id] || 0, hour = R.wd.hour.filter((t) => Date.now() - t < 3600000).length;
  if (n >= 2) return { action: 'ask', why: 'already fixed this delivery twice' };
  if (hour >= 6) return { action: 'ask', why: '6 automatic fixes in the last hour' };
  if (!d.onScreen) return { action: 'ask', why: `${d.to}'s original chat isn't on screen` };
  if (!d.box) return { action: 'ask', why: `${d.to}'s input box can't be read` };
  if (d.receipt && ['queued', 'uncertain'].includes(d.state)) return { action: 'verify', why: 'our message is the newest sent message in that chat' };
  if (f.kind === 'noreply') return { action: 'ask', why: d.evidence === 'A' ? 'the message is visible in the chat (verified) but there is no answer after 5 minutes' : 'the send was inferred but nothing happened after 5 minutes (unconfirmed)' };
  if (d.busy) return { action: 'ask', why: `${d.to} is working` };
  // D: our full message still in the box after Send, same chat, recipient idle, 15 s gone, retry left
  if (d.pressed && d.box.full && d.ageSec >= 15 && d.attempts < 2) {
    if (!d.readable) return { action: 'ask', why: `${d.to}'s sent messages can't be read, so a retry can't be checked` };
    if (d.newer) return { action: 'ask', why: 'a newer message or reply appeared in that chat since the send' };
    return { action: 'press', why: 'level D: the message is still in the box after Send' };
  }
  // E: the ledger shows Send never started for this delivery
  if (!d.pressed && !d.box.ours && d.attempts < 2) return { action: 'send', why: 'level E: Send never started for this delivery' };
  return { action: 'ask', why: d.pressed ? 'Send started, so another send could duplicate it' : 'the box holds part of the message' };
}
async function runWatchdog(kind, why, bind = {}) {
  if (wdRunning || R.busy) return;
  const stale = () => (!!bind.sid && (session ? session.id : '') !== bind.sid) || ((inflight() || {}).id || '') !== bind.id; // a session created meanwhile (none existed) isn't a change
  if (stale()) return; // the session or the delivery changed while this run waited
  wdRunning = true;
  try {
    const before = await wdFacts(kind, why);
    let dec = wdDecide(before);
    if (dec.action === 'none') return;
    const fl = inflight();
    if (dec.action === 'verify') {
      if (stale()) return;
      const f2 = inflight(); f2.evidence = 'A'; R.blocker = ''; await markSubmitted(f2);
      const line = `Checked: ${label(f2.from)} RESPONSE ${f2.num || '?'} is in ${label(f2.to)}'s chat (verified), so the relay continues.`;
      if (!R.on && !R.manualOff && !R.waitingOn) setRelay(true, 'Relay back on after the watchdog check.');
      R.wd.log.push({ at: nowIso(), kind, action: 'verified', line, before, after: null }); modMsg('sys', line); autosave(); pushStatus();
      return;
    }
    if (dec.action === 'press' || dec.action === 'send') {
      // Re-check everything immediately before acting
      const again = await wdFacts(kind, why);
      const dec2 = wdDecide(again);
      if (stale() || R.manualOff || R.waitingOn || dec2.action !== dec.action) dec = dec2.action === 'none' || R.manualOff || R.waitingOn ? { action: 'none' } : { action: 'ask', why: dec2.why || 'things changed right before the fix' };
      if (dec.action === 'none' || stale()) return;
    }
    let line = '', fixed = false;
    if (dec.action === 'press' || dec.action === 'send') {
      R.wd.count[fl.id] = (R.wd.count[fl.id] || 0) + 1; R.wd.hour = R.wd.hour.filter((t) => Date.now() - t < 3600000).concat(Date.now());
      const wasBlocked = !!R.blocker; R.blocker = '';
      modStatus(dec.action === 'press' ? `Watchdog: pressing Send in ${label(fl.to)}…` : `Watchdog: sending ${label(fl.from)} ${fl.num || '?'} to ${label(fl.to)}…`);
      wdGuards.set(fl.id, () => !!R.manualOff || !!R.waitingOn || stale()); // re-checked after the pre-press save, right before Send (kept off the record: records must stay saveable)
      try {
        if (dec.action === 'press') await retryOnce(fl, 'text');
        else { fl.evidence = 'E'; await submit(fl); }
      } finally { wdGuards.delete(fl.id); }
      modStatus('');
      fixed = ['awaiting', 'completed'].includes(fl.state) && !R.blocker;
      if (fixed && wasBlocked && !R.on && !R.manualOff && !R.waitingOn) setRelay(true, 'Relay back on after the watchdog fix.');
      line = fixed ? `Auto-fixed: ${dec.action === 'press' ? `pressed Send again in ${label(fl.to)}` : `sent ${label(fl.from)} RESPONSE ${fl.num || '?'} to ${label(fl.to)}`} (${dec.why.replace(/^level \w: /, '')}). Relay continues.`
        : await wdLine(await wdFacts(kind, R.blocker || why), { action: 'ask', why: `the automatic ${dec.action === 'press' ? 'press' : 'send'} didn't confirm` });
    } else line = await wdLine(before, dec);
    const after = await wdFacts(kind, R.blocker || why);
    R.wd.log.push({ at: nowIso(), kind, action: fixed ? `fixed (${dec.action})` : 'asked Justin', line, before, after: after.fl });
    if (R.wd.log.length > 40) R.wd.log.splice(0, R.wd.log.length - 40);
    modMsg(fixed ? 'sys' : 'sys warn', (fixed ? '' : 'Watchdog: ') + line);
    if (!fixed) recordError('Watchdog: ' + line);
    autosave(); pushStatus();
  } finally { wdRunning = false; modStatus(''); }
}
// One line for Justin: "[What stopped] because [cause]; [one action Justin can take]."
async function wdLine(f, dec) {
  const d = f.fl;
  const fallback = !d ? `Relay stopped because ${f.why}; tell the moderator "reset" to continue.`
    : d.evidence === 'A' ? `${d.toName} hasn't answered ${d.from} RESPONSE ${d.num} because of something in that chat (the message is there); open ${d.toName}'s original chat and check why it hasn't replied.`
    : `Relay stopped on ${d.from} RESPONSE ${d.num} → ${d.to} because ${dec.why}; open ${d.toName} and tell the moderator "it arrived" if you see it or "resend" if it's missing.`;
  if (!settings.sumModel) return fallback;
  const res = await window.api.call({ model: settings.sumModel, max_tokens: 120,
    system: `You write ONE line for Justin's phone about why his AI relay stopped. Exact shape: "[What stopped] because [cause]; [one action Justin can take]." Max 40 words, plain words, no preamble. Actions he can take: open a chat and look; tell the moderator "it arrived", "resend", "reset" or "drop it"; close a document panel; go back to the original chat; sign in; wait for a usage limit. Pick the one action that fits the facts. Never say something was delivered unless the facts show it. If fl.evidence is "A" the message is verified in the chat: never suggest "resend"; tell him to open that original chat and check why the AI hasn't answered.`,
    messages: [{ role: 'user', content: `Facts (from the app): ${JSON.stringify(f)}\nApp decision: ask Justin, because ${dec.why}.` }] }).catch((e) => ({ error: e.message }));
  if (!res || res.error) return fallback;
  const t = (res.data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join(' ').replace(/\s+/g, ' ').trim();
  return t && t.length < 400 ? t : fallback;
}
const EVIDENCE = { A: 'Verified in chat', B: 'Send inferred', C: 'Unconfirmed', D: 'Retry eligible', E: 'Not sent' };
// Delivery is uncertain (lost confirmation, crash, restart): look at the destination before resending anything
async function reconcile(e, r) {
  const p = panes[e.to]; const a = adapterFor(p);
  if (!a) return;
  if (e.destId === undefined || e.moved) { e.destId = destOf(e.to); e.moved = false; } // older records: the chat on screen now
  if (destState(e.to, e.destId) === 'moved') {
    // Send started in another chat: only that chat's box can tell, so wait until Justin is back there
    if (e.pressedAt) { setPhase(`Waiting for ${label(e.to)}'s original chat to check ${label(e.from)} RESPONSE ${e.num || '?'}`); return; }
    await bindToScreen(e); // never pasted: it goes to the chat on screen
  }
  const c = await run(p, pgComposer, a.input, [a.reply, a.user].filter(Boolean).join(', ')).catch(() => null);
  if (!c || !c.found) return; // the box isn't on screen yet: look again next tick
  const age = Date.now() - new Date(e.pressedAt || e.queuedAt).getTime();
  if (!stillOurs(c.text, e.out) && !(e.fileCount && c.chips)) {
    if (e.pressedAt) { await markSubmitted(e); return; } // our message left the box after Send: delivered
    if (e.out && e.attempts < 2) { e.evidence = 'E'; note(`${label(e.from)} RESPONSE ${e.num || '?'} was never typed into ${label(e.to)}. Sending it now.`); await submit(e); return; }
    block(`${label(e.from)} RESPONSE ${e.num || '?'} couldn't be sent to ${label(e.to)}. Tell the moderator "resend" or "reset".`); return;
  }
  if (e.out && boxHasAll(c.text, e.out)) { // our message is still in the box
    if (age < 15000) { setPhase(`Checking whether ${label(e.to)} received it…`); return; }
    await retryOnce(e, 'text'); return;
  }
  if (c.chips && !norm(c.text) && e.fileCount && age < 60000) { setPhase(`Waiting for ${label(e.to)} to finish uploading…`); return; }
  await setState(e, 'uncertain');
  block(`${label(e.to)}'s input box holds something other than ${label(e.from)} RESPONSE ${e.num || '?'}. Look at ${label(e.to)}: tell the moderator "it arrived", "resend" or "reset".`);
}

// Paste text (and attach files) into pane i and click send. Waits until that AI is idle first.
async function sendOnly(i, text, files = [], maxWaitMs, dest = '') {
  const p = panes[i]; const a = adapterFor(p);
  if (!a) throw new Error(`${p.label} isn't set up for this site. Click Teach.`);
  const limit = Date.now() + (maxWaitMs || (settings.timeoutMin || 60) * 60000);
  const sameChat = () => { if (movedFrom(i, dest) || R.private[i]) throw new DestChanged(i); };
  let unreadable = 0;
  for (;;) {
    sameChat();
    let r = null; try { r = await readPane(i); } catch {}
    if (!r || r.error) { // can't read the page: that's not the same as idle
      if (++unreadable > 12) throw new Error(`${p.label} can't be read right now, so nothing was sent.`);
      setPhase(`Can't read ${p.label} yet; waiting before sending`); await sleep(1500); continue;
    }
    if (!r.busy) break;
    if (Date.now() > limit) throw new Error(`${p.label} was still busy, so nothing was sent.`);
    setPhase(`Waiting for ${p.label} to finish before sending`);
    await sleep(1500);
  }
  setPhase(`Sending to ${p.label}`);
  // Check for Justin's draft BEFORE attaching anything; afterwards the attachments this delivery adds are expected
  const msgSel = [a.reply, a.user].filter(Boolean).join(', ');
  const c00 = (await run(p, pgComposer, a.input, msgSel)) || { chips: 0 };
  if (c00.chips) { await run(p, pgClearChips, a.input, msgSel); await sleep(500); if (files.length && ((await run(p, pgComposer, a.input, msgSel)) || {}).chips) throw new BoxNotEmpty(i); } // cleared before we attach; what won't clear only matters when we attach files
  for (const f of files) {
    sameChat();
    const r = await run(p, pgAttach, f.name, f.content, mimeFor(f.name));
    if (!r.ok) throw new Error(`${p.label}: couldn't attach ${f.name} (${r.error})`);
    await sleep(2500);
  }
  if (window.__jpAfterAttach) await window.__jpAfterAttach(i); // test hook: something else lands in the box during upload
  sameChat();
  R.lastSent[i] = norm(text).slice(0, 60);
  noteSent(i, text);
  return typeAndSend(p, text, files.length ? 40 : 5, dest, false, files.map((f) => f.name)); // only these attachments may be in the box
}

// One plain status line for the moderator and the debug report: working / waiting / recovering / stuck
function relayHealth() {
  const fl = inflight();
  if (R.blocker) return `stuck: ${R.blocker}`;
  if (!R.on) return R.held.length ? `off · ${R.held.length} message(s) held` : 'off';
  if (fl && (fl.state === 'queued' || fl.state === 'uncertain')) return `recovering: checking whether ${label(fl.from)} ${fl.num || ''} reached ${label(fl.to)}`;
  if (working[0] || working[1]) return `working: ${[0, 1].filter((i) => working[i]).map((i) => aiName(i)).join(' and ')}`;
  if (fl && fl.state === 'awaiting') return `waiting for ${aiName(fl.to)} to answer ${label(fl.from)} ${fl.num || ''}`;
  return 'waiting for a reply';
}
// Compact delivery status under Start/Stop
function deliveryText() {
  const fl = inflight();
  const held = R.held.length ? ` · ${R.held.length} held` : '';
  if (R.blocker) return { cls: 'blocked', text: `Blocked: ${R.blocker}${held}` };
  if (fl) {
    const what = `${label(fl.from)} R${fl.num || '?'} → ${label(fl.to)}`;
    const st = fl.state === 'queued' ? 'sending…' : fl.state === 'uncertain' ? 'checking whether it arrived…' : `${fl.evidence === 'A' ? 'verified in chat' : 'sent'} ${fmtTime(fl.awaitingAt)} · waiting for reply`;
    return { cls: 'live', text: `${what} · ${st}${held}` };
  }
  const last = [...R.ledger].reverse().find((x) => x.awaitingAt);
  if (last) return { cls: '', text: `Last: ${label(last.from)} R${last.num || '?'} → ${label(last.to)} · delivered ${fmtTime(last.awaitingAt)}${last.completedAt ? ` · reply received ${fmtTime(last.completedAt)}` : ''}${held}` };
  return { cls: '', text: R.held.length ? `${R.held.length} message(s) held` : 'Nothing delivered yet in this session.' };
}
function refreshDelivery() {
  const el = $('#deliveryLine');
  if (!el) return;
  const d = deliveryText();
  el.textContent = d.text;
  el.className = 'delivery-line ' + d.cls;
  pushStatus();
}

// "Safe to type" vs "Busy" + the live STATUS.md in Drive
const isBusy = () => R.busy || working[0] || working[1] || (!!inflight() && inflight().state === 'queued' && !R.blocker);
function refreshBusy() {
  setTimeout(renderWorkLine, 0);
  const el = $('#busyLine');
  if (!el) return;
  const b = isBusy();
  const who = working[0] && working[1] ? 'Both AIs are working' : working[0] ? `${label(0)} (${aiName(0)}) is working` : working[1] ? `${label(1)} (${aiName(1)}) is working` : 'The relay is sending';
  const pPane = [0, 1].find((i) => R.perm && R.perm[i]);
  if (pPane !== undefined) { el.textContent = `${label(pPane)} (${aiName(pPane)}) needs your permission. See the card below.`; el.className = 'busy-line busy'; pushStatus(); return; }
  if (b && (!busySince || busyWho !== who)) { busySince = nowIso(); busyWho = who; } else if (!b) { busySince = null; busyWho = ''; }
  el.textContent = b ? `Busy · ${who}. Hands off the chats.` : 'Safe to type in the chats.';
  el.className = 'busy-line ' + (b ? 'busy' : 'idle');
  pushStatus();
}
let busySince = null, busyWho = '';
const remoteAcks = []; // last messages taken in from the phone
function remoteState() {
  const needed = liveQuestions().filter(questionNeeded);
  const pi = [0, 1].find((i) => R.perm[i]);
  if (pi !== undefined) return { kind: 'waiting', title: `${aiName(pi) === 'CLAUDE' ? 'Claude' : aiName(pi) === 'CHATGPT' ? 'ChatGPT' : aiName(pi)} needs your permission`, detail: short(R.perm[pi].text.split('\n')[0], 120), since: R.perm[pi].since };
  const dtop = doctor && doctor.auto && doctorShownFor === lastActivity && doctor.findings.find((f) => f.level === 'problem');
  if (dtop) return { kind: 'waiting', title: 'Stopped · Doctor found why', detail: dtop.text, since: doctor.at };
  if (R.blocker) return { kind: 'blocked', title: 'Blocked', detail: R.blocker };
  if (R.formatStall) { const w = aiName(R.formatStall.to) === 'CLAUDE' ? 'Claude' : aiName(R.formatStall.to) === 'CHATGPT' ? 'ChatGPT' : aiName(R.formatStall.to); return { kind: 'waiting', title: `${w}'s answer isn't in the chat`, detail: `Asked ${w} to post its answer in the chat`, since: R.formatStall.at }; }
  if (isBusy()) {
    const who = working[0] && working[1] ? 'Both AIs are working' : working[0] ? `${aiName(0) === 'CLAUDE' ? 'Claude' : aiName(0) === 'CHATGPT' ? 'ChatGPT' : aiName(0)} is working` : working[1] ? `${aiName(1) === 'CLAUDE' ? 'Claude' : aiName(1) === 'CHATGPT' ? 'ChatGPT' : aiName(1)} is working` : 'Sending';
    return { kind: 'busy', title: `Busy · ${who}`, detail: R.phase || '', since: busySince };
  }
  if (needed.length || R.waitingOn) return { kind: 'waiting', title: 'Waiting for your answers', detail: `${needed.length || 1} needed to continue` };
  if (pendingApproval) return { kind: 'waiting', title: 'Waiting for your OK', detail: 'An approval card is open' };
  if (!R.on) return { kind: 'off', title: 'Relay off', detail: 'Nothing running' };
  return { kind: 'safe', title: 'Safe · nothing running', detail: 'Relay on, waiting for the next reply' };
}
function remoteSnapshot() {
  const card = pendingApproval && pendingApproval.card;
  return {
    v: 1, id: session ? session.id : 'window', name: session ? sessionTitle() : (R.task || 'Untitled session'),
    updated: nowIso(), relay: !!R.on, turn: R.on ? `${R.turn} of ${maxTurns()}` : '', ai: [aiName(0), aiName(1)],
    state: remoteState(), delivery: deliveryText().text, summary: summaryText || '', summaryAt: summaryAt || '',
    questions: liveQuestions().map((q) => ({ id: q.id, from: q.from, ai: q.ai, text: q.text, at: q.at || '', needed: questionNeeded(q), later: q.state === 'later' })),
    chat: chatLog.slice(-40).map((m) => ({ kind: m.kind, text: short(m.text, 2000), t: m.t })),
    approval: card ? { id: card.id, title: card.title, text: card.text } : null,
    doctor: doctor ? { at: doctor.at, auto: doctor.auto, findings: doctor.findings.map((f) => ({ level: f.level, area: f.area, text: f.text, detail: short(f.detail || '', 400), fixes: f.fixes })) } : null,
    perms: [0, 1].filter((i) => R.perm[i]).map((i) => ({ pane: i, ai: aiName(i), text: R.perm[i].text, buttons: R.perm[i].buttons, sig: R.perm[i].sig, since: R.perm[i].since })),
    acks: remoteAcks.slice(-10)
  };
}
let statusTimer = null;
function pushStatus() {
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    const openQ = liveQuestions();
    const lastNote = [...chatLog].reverse().find((m) => m.kind === 'sys' || m.kind === 'sys warn');
    window.api.statusUpdate({
      session: session ? sessionTitle() : (R.task || 'Untitled session'),
      relay: R.on ? 'ON' : 'OFF',
      phase: R.on ? R.phase : (isBusy() ? 'Relay off, but an AI is working' : 'Relay off'),
      busy: isBusy(),
      ai1: aiName(0), ai2: aiName(1),
      turn: R.on ? `${R.turn} of ${maxTurns()}` : '-',
      questions: openQ.map((q) => `Q${q.id} (${q.ai}): ${short(q.text, 140)}`).join(' | '),
      summary: short(summaryText, 400),
      delivery: deliveryText().text,
      remote: remoteSnapshot(), // the PC writes it to Drive only when Phone remote is on (any window's switch)
      last: lastNote ? `${short(lastNote.text, 120)} (${new Date().toLocaleTimeString()})` : ''
    });
  }, 1500);
}


// ---------- Questions ----------
function similarText(a, b) {
  const words = (x) => new Set(norm(x).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(' ').filter((w) => w.length > 2));
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return false;
  let hit = 0; A.forEach((w) => { if (B.has(w)) hit++; });
  return hit / Math.min(A.size, B.size) >= 0.6;
}
function addQuestion(i, num, text) {
  const dup = questions.find((q) => !q.answered && q.state !== 'dropped' && q.from === i && similarText(q.text, text));
  if (dup) { dup.text = text; dup.num = num; dup.at = nowIso(); if (dup.state === 'later') dup.state = 'open'; renderQuestions(); return; } // same question asked again: don't repeat it
  const q = { id: questions.length + 1, from: i, ai: aiName(i), num, text, answered: false, state: 'open', at: nowIso() };
  questions.push(q);
  modMsg('q', `Q${q.id} · ${q.ai} asks:\n${text}`);
  renderQuestions();
  dropSuperseded(q);
}
// Questions still on Justin's plate: not answered, not replaced
const liveQuestions = () => questions.filter((q) => !q.answered && q.state !== 'dropped');
function questionNeeded(q) {
  if (R.waitingOn && R.waitingOn.from === q.from && String(R.waitingOn.num) === String(q.num)) return true;
  return R.held.some((h) => h.from === q.from && String(h.num) === String(q.num) && /answer/i.test(h.why || ''));
}
// When an AI asks something new, retire older questions it replaces (cheap check with the summary model; event-driven, no polling)
async function dropSuperseded(q) {
  const older = liveQuestions().filter((o) => o.id !== q.id);
  if (!older.length || !settings.apiKey) return;
  try {
    const res = await window.api.call({ model: settings.sumModel || 'claude-haiku-5-5', max_tokens: 200,
      system: 'You tidy a list of open questions that two AIs asked a person. Reply with JSON only.',
      messages: [{ role: 'user', content: `Open questions:\n${older.map((o) => `${o.id}. [${o.ai}] ${short(o.text, 400)}`).join('\n')}\n\nNew question from ${q.ai}:\n${short(q.text, 800)}\n\nWhich open questions does the new one repeat, cover, or make out of date? Only list ones that are clearly replaced; when unsure, leave it out. Reply exactly: {"replaced": [ids]}` }] });
    const t = res && res.data ? res.data.content.filter((c) => c.type === 'text').map((c) => c.text).join('') : '';
    const m = t.match(/\{[\s\S]*\}/); if (!m) return;
    const ids = (JSON.parse(m[0]).replaced || []).map(Number);
    let n = 0;
    ids.forEach((id) => { const o = questions.find((x) => x.id === id && x.id !== q.id); if (o && !o.answered && o.state !== 'dropped') { o.state = 'dropped'; o.replacedBy = q.id; n++; } });
    if (n) { renderQuestions(); autosave(); }
  } catch (e) { recordError('Question tidy: ' + e.message); }
}
let qOpen = false;
// Expanded card = about half of the space from the card down to the bottom of the moderator
function sizeQuestions() {
  const card = $('#qCard'), list = $('#qList'), side = $('#side');
  if (!card || !list || !side || !qOpen) return;
  const top = card.getBoundingClientRect().top, bottom = side.getBoundingClientRect().bottom;
  const bar = $('#qBar').offsetHeight;
  list.style.height = Math.max(160, Math.round((bottom - top) / 2 - bar)) + 'px';
}
window.addEventListener('resize', () => { try { sizeQuestions(); } catch {} });
function renderQuestions() {
  const card = $('#qCard'); if (!card) return;
  const live = liveQuestions();
  const needed = live.filter(questionNeeded);
  const later = live.filter((q) => q.state === 'later' && !questionNeeded(q));
  const open = live.filter((q) => q.state !== 'later' && !questionNeeded(q));
  card.classList.toggle('needed', needed.length > 0);
  card.classList.toggle('none', live.length === 0);
  if (!live.length) qOpen = false;
  card.classList.toggle('open', qOpen);
  $('#qBar').setAttribute('aria-expanded', String(qOpen));
  $('#qTitle').textContent = needed.length ? `Questions · ${needed.length} needed to continue` : open.length ? `Questions · ${open.length} open` : later.length ? `Questions · ${later.length} for later` : 'No open questions';
  $('#qSub').textContent = needed.length || open.length ? [open.length && needed.length ? `${open.length} open` : '', later.length ? `${later.length} later` : '', needed.length ? 'relay waiting on you' : ''].filter(Boolean).join(' · ') : '';
  const badge = $('#qBadge'); badge.classList.toggle('hidden', !needed.length); badge.textContent = needed.length;
  pushStatus();
  const list = $('#qList'); list.classList.toggle('hidden', !qOpen);
  if (!qOpen) return;
  sizeQuestions();
  const item = (q, tag) => {
    const d = document.createElement('article');
    d.className = `qitem ${tag}`;
    d.innerHTML = `<div class="qhead"><span class="qtag ${tag}"></span><span class="qnum"></span><span class="qwho ai${q.from}"></span><span class="qtime"></span></div><div class="qbody"></div>`;
    $('.qtag', d).textContent = tag.toUpperCase();
    $('.qnum', d).textContent = 'Q' + q.id;
    $('.qwho', d).textContent = q.ai === 'CLAUDE' ? 'Claude' : q.ai === 'CHATGPT' ? 'ChatGPT' : q.ai;
    $('.qtime', d).textContent = q.at ? fmtTime(q.at) : (q.num ? 'R' + q.num : '');
    $('.qbody', d).textContent = q.text.replace(/^\s*Justin[,:]\s*/i, '');
    d.title = 'Click to show all of it';
    d.onclick = () => d.classList.toggle('full');
    return d;
  };
  list.innerHTML = '';
  [...needed.map((q) => item(q, 'needed')), ...open.slice().reverse().map((q) => item(q, 'open')), ...later.map((q) => item(q, 'later'))].forEach((d) => list.appendChild(d));
}

// ---------- Log ----------
function addLog(e) {
  e.time = new Date();
  logEntries.push(e);
  autosave();
}
function note(msg, warn) {
  if (warn) recordError(msg);
  modMsg(warn ? 'sys warn' : 'sys', msg);
}
function transcript(maxChars = 40000, per = 4000) {
  const lines = logEntries.map((e) => {
    let head;
    if (e.kind === 'setup') return `[You started the task with ${e.to}]\nTask: ${R.task}`;
    if (e.kind === 'reply') head = `[${e.turn ? 'Turn ' + e.turn + ' · ' : ''}${e.who} (${aiName(paneIdx(e.who))})]`;
    else head = `[${e.who}${e.to ? ' → ' + e.to : ''}]`;
    const t = e.text.length > per ? e.text.slice(0, per) + ' …[truncated]' : e.text;
    return `${head}\n${t}`;
  });
  let out = lines.join('\n\n');
  if (out.length > maxChars) out = '…[earlier turns omitted]\n\n' + out.slice(-maxChars);
  return out;
}

// ---------- Status ----------
function setPhase(t) {
  const changed = R.phase !== t;
  R.phase = t;
  if (changed) setTimeout(refreshBusy, 0);
  if (changed) setTimeout(renderWorkLine, 0);
  const el = $('#phase');
  el.textContent = R.on ? t : 'Off';
  el.className = 'phase ' + (R.on ? 'live' : 'idle');
  const rp = $('#relayPhase');
  if (rp) rp.textContent = R.on ? `${t} · turn ${R.turn} of ${maxTurns()}` : "Replies aren't being copied.";
}
function updateControls() {
  try { renderQuestions(); } catch {}
  const b = $('#relayBtn');
  b.textContent = R.on ? 'Stop' : 'Start';
  b.classList.toggle('stop', R.on);
  $('#relayState').textContent = R.on ? 'Relay ON' : 'Relay OFF';
  $('#relayDot').classList.toggle('on', R.on);
  $('.relaycard').classList.toggle('on', R.on);
  $('#turnInfo').textContent = R.on ? `Turn ${R.turn} of ${maxTurns()}` : '';
  setPhase(R.on ? (R.busy ? R.phase : 'On · waiting for a reply') : 'Off');
}

// ---------- Summary ----------
let sumTimer = null, sumBusy = false, sumAgain = false, hopsSinceSummary = 0;
// Current Status: refreshed in the background after every 2 confirmed handoffs (retries and moderator messages don't count)
function summarizeSoon() {
  if (sumBusy) { sumAgain = true; return; }
  clearTimeout(sumTimer);
  sumTimer = setTimeout(summarize, 600);
}
const setSum = (t) => { const el = $('#summary'); if (el) el.textContent = t; };
const setSumState = (t) => { const el = $('#sumState'); if (el) el.textContent = t; };
async function summarize() {
  if (!logEntries.some((e) => e.kind === 'reply')) { setSum('Nothing yet. This updates after every 2 passes.'); return; }
  if (!settings.apiKey) { setSum('Add an Anthropic API key in ⚙ Settings to get the summary.'); return; }
  sumBusy = true;
  setSumState('updating…');
  const res = await window.api.call({
    model: settings.sumModel, max_tokens: 450,
    system: `Two AI assistants are working on a task for Justin; an app relays their replies between them. Write the "Current Status" slide he reads on his phone: something he could present in 30 seconds.
- One slide: at most 15 bullets (fewer is better), each starting with "- " and at most 2 sentences. Cover what they're trying to accomplish, what's been decided, where things stand, anything Justin needs to decide, and what happens next. Skip any of these that has nothing to say. No headings, no preamble.
- It REPLACES the previous slide. Drop superseded options, corrected figures and resolved blockers. Keep earlier decisions or constraints that still affect the work.
- Plain words, specific numbers where they matter.`,
    messages: [{ role: 'user', content: `Task: ${R.task || '(none)'}\n\nPrevious slide (replace it):\n${summaryText || '(none yet)'}\n\nOpen questions for Justin: ${liveQuestions().map((q) => 'Q' + q.id + ' ' + short(q.text, 120)).join(' | ') || 'none'}\n\nTranscript:\n${transcript(40000, 4000)}` }]
  });
  sumBusy = false;
  setSumState('');
  if (res.error) { recordError('Summary API: ' + res.error); setSum(`Couldn't update the summary: ${res.error}`); }
  else hopsSinceSummary = 0;
  if (!res.error) {
    summaryText = res.data.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim(); summaryAt = nowIso(); pushStatus();
    renderSummary();
    autosave();
  }
  if (sumAgain) { sumAgain = false; summarizeSoon(); }
}
function renderSummary() {
  const el = $('#summary');
  if (!el) return;
  el.textContent = summaryText || 'Nothing yet.';
  el.classList.toggle('muted', !summaryText);
}

// ---------- Moderator agent ----------
const MOD_TOOLS = [
  { name: 'answer_questions',
    description: "Record Justin's answer. It is attached as a USER RESPONSE block to the next message each target AI receives. Write the answer so it stands on its own (briefly restate what it answers). Mark which questions it resolves.",
    input_schema: { type: 'object', properties: { confirm: { type: 'boolean', description: 'Set true ONLY if Justin\'s instruction was genuinely unclear, so he sees the text and confirms before it goes. Otherwise leave it out: it is sent straight away.' },
      answer: { type: 'string', description: "Justin's answer, written clearly" },
      question_ids: { type: 'array', items: { type: 'integer' }, description: 'Ids of the questions this resolves (Q numbers), if any' },
      to: { type: 'string', enum: ['both', 'ai1', 'ai2'], description: 'Default both' },
      deliver_now: { type: 'boolean', description: 'Type it into the site(s) right away. Only works when the relay is not running.' },
      use_preapproval: { type: 'integer', description: 'Id of a pre-approval that clearly covers this question. Sends its saved text exactly, with no approval card. Only when the relay says it is waiting on Justin.' }
    }, required: ['answer'] } },
  { name: 'relay_control',
    description: 'Turn the relay on (replies from either AI get copied to the other) or off, or reset it (clear everything waiting or held and continue from the newest reply).',
    input_schema: { type: 'object', properties: { action: { type: 'string', enum: ['on', 'off', 'reset'], description: 'reset = clear every waiting and held message and continue from the newest reply on screen. Use when Justin says reset, clear, or the relay is stuck on old messages.' } }, required: ['action'] } },
  { name: 'relay_latest',
    description: "Pick up a conversation: copy the latest reply currently in one pane over to the other AI right now (with the relay rules if that AI hasn't had them). Refuses if that exact message was already delivered, unless allow_repeat is true (only when Justin explicitly asks to resend). Checks first that the source AI has finished working.",
    input_schema: { type: 'object', properties: { confirm: { type: 'boolean', description: 'Set true ONLY if Justin\'s instruction was genuinely unclear, so he sees the text and confirms before it goes. Otherwise leave it out: it is sent straight away.' }, from_pane: { type: 'integer', enum: [1, 2] }, allow_repeat: { type: 'boolean' }, cancel_pending: { type: 'boolean' }, justin_says_done: { type: 'boolean', description: 'Only when Justin has looked and says that AI is finished, but it still reads as working.' } }, required: ['from_pane'] } },
  { name: 'delivery_status', description: 'The delivery ledger: what is in flight (queued, uncertain, awaiting a reply), held messages, and the last few deliveries with times. Use when Justin asks what was delivered, or when the relay is blocked.',
    input_schema: { type: 'object', properties: {} } },
  { name: 'resolve_delivery', description: "Resolve a blocked or uncertain delivery, or a held message. mark_arrived (Justin confirms the destination got it), resend (only if it really didn't arrive; needs his OK), cancel (drop the in-flight delivery), send_held / drop_held (index from delivery_status).",
    input_schema: { type: 'object', properties: { confirm: { type: 'boolean', description: 'Set true ONLY if Justin\'s instruction was genuinely unclear, so he sees the text and confirms before it goes. Otherwise leave it out: it is sent straight away.' }, action: { type: 'string', enum: ['mark_arrived', 'resend', 'cancel', 'send_held', 'drop_held'] }, index: { type: 'integer' } }, required: ['action'] } },
  { name: 'check_panes', description: "Check whether each AI is idle or still working (stop button, streaming, text still changing), and whether its latest reply ends with END OF TURN. Use before acting, and when Justin asks if something is stuck.",
    input_schema: { type: 'object', properties: {} } },
  { name: 'read_sent', description: "Read the exact text the relay last sent to a pane (and a few before it). Use this when the site shows a message as an attachment chip and you can't read it on the page.",
    input_schema: { type: 'object', properties: { pane: { type: 'integer', enum: [1, 2] }, back: { type: 'integer', description: '0 = latest (default), 1 = the one before…' } }, required: ['pane'] } },
  { name: 'read_pane', description: 'Read the latest reply currently shown in a pane.',
    input_schema: { type: 'object', properties: { pane: { type: 'integer', enum: [1, 2] } }, required: ['pane'] } },
  { name: 'send_to_pane',
    description: "Type your own separate message into a pane and send it (not part of the word-for-word relay). Waits until that AI is idle. If its reply asks something of the other AI (REQUESTS not NONE), the relay forwards it like any turn; otherwise it stays put.",
    input_schema: { type: 'object', properties: { confirm: { type: 'boolean', description: 'Set true ONLY if Justin\'s instruction was genuinely unclear, so he sees the text and confirms before it goes. Otherwise leave it out: it is sent straight away.' }, pane: { type: 'integer', enum: [1, 2] }, text: { type: 'string' } }, required: ['pane', 'text'] } },
  { name: 'preapprove',
    description: "Save a standing OK from Justin for a next step (e.g. \"if Claude asks to release PR #12, yes\"). When an AI later pauses to ask him something this clearly covers, you send it to that AI without another approval card and the relay continues. Each pre-approval is used once. Use action=list to show them, clear to remove one (id) or all.",
    input_schema: { type: 'object', properties: { confirm: { type: 'boolean', description: 'Set true ONLY if Justin\'s instruction was genuinely unclear, so he sees the text and confirms before it goes. Otherwise leave it out: it is sent straight away.' },
      action: { type: 'string', enum: ['add', 'list', 'clear'] },
      text: { type: 'string', description: 'The exact answer to send, written to stand on its own' },
      covers: { type: 'string', description: 'What question or step it covers, in a few words' },
      to: { type: 'string', enum: ['either', 'ai1', 'ai2'], description: 'Default either' },
      id: { type: 'integer' }
    }, required: ['action'] } },
  { name: 'run_doctor', description: "Run the Relay Doctor: checks reading both panes, working signals, permission prompts, delivery, reply format, questions, relay state, the moderator, Drive and the version, and lists what's wrong with suggested fixes. Read-only: Justin taps the fixes himself. Use it when Justin asks why something stopped.",
    input_schema: { type: 'object', properties: {} } },
  { name: 'update_questions', description: "Change the status of questions on Justin's Questions card: later (he'll come back to it), dropped (no longer needed, or replaced by a newer question), open (bring it back), answered (he answered it outside the relay, so nothing needs sending). Answered and dropped ones disappear from the card.",
    input_schema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'integer' } }, status: { type: 'string', enum: ['later', 'dropped', 'open', 'answered'] } }, required: ['ids', 'status'] } },
  { name: 'set_options', description: 'Change relay options.',
    input_schema: { type: 'object', properties: { shared_docs: { type: 'string', description: 'Google Drive folder link where the AIs put long documents (empty string turns it off)' },  max_turns: { type: 'integer' } } } }
];

function relayStatus() {
  return R.on ? `ON (${R.phase}), turn ${R.turn} of ${maxTurns()}` : 'OFF';
}
// Reset: drop every waiting and held message, then continue from the newest reply that hasn't been passed on yet
async function resetRelay() {
  if (R.busy) return { error: 'The relay is busy sending. Try again in a moment.' };
  const fl = inflight(); let cancelled = '';
  if (fl && ACTIVE.includes(fl.state)) { cancelled = `${label(fl.from)} ${fl.num || '?'} → ${label(fl.to)}`; await setState(fl, 'cancelled', { reset: true }); }
  R.inflight = null; const dropped = R.held.length; R.held = [];
  R.blocker = ''; R.waitingOn = null; R.formatStall = null; R.sideChat = [false, false]; stab[0] = stab[1] = null;
  const sentOn = (i, key) => R.ledger.some((y) => y.from === i && y.hash === key && (y.attempts > 0 || ['awaiting', 'completed'].includes(y.state)));
  const latest = [];
  for (const i of [0, 1]) {
    if (R.private[i]) continue;
    const st = await paneState(i);
    const text = await readLatest(i).catch(() => '');
    if (!text) continue;
    const key = msgKey(text);
    knownAdd(i, key); // nothing old gets picked up again by itself
    if (!st.working && !sentOn(i, key)) latest.push({ i, text, key, pt: parseTurn(text) });
  }
  let pick = latest[0] || null;
  if (latest.length === 2) { // both unsent: the one that answers the other's latest goes next; otherwise ChatGPT's side (pane 1) waits
    const answers = (a, b) => a.pt && a.pt.respondingTo && b.pt && +a.pt.respondingTo.num === +b.pt.num;
    pick = answers(latest[1], latest[0]) ? latest[1] : answers(latest[0], latest[1]) ? latest[0] : null;
  }
  if (!R.on) setRelay(true, 'Relay reset and on.'); else note('Relay reset.');
  if (pick) await route(pick.i, pick.text, pick.key, { force: true });
  refreshDelivery(); autosave();
  return { reset: true, cancelled: cancelled || 'nothing', dropped_held: dropped, sent_next: pick ? `${label(pick.i)}'s latest → ${label(1 - pick.i)}` : (latest.length === 2 ? 'both AIs have unsent replies; ask Justin which goes next (relay_latest)' : 'nothing new to send; waiting for the next reply'), delivery: deliveryText().text };
}
async function paneState(i) {
  const p = panes[i]; const a = adapterFor(p);
  if (!a) return { pane: label(i), ai: aiName(i), setup: false };
  const r1 = await readPane(i);
  await sleep(2000);
  const r2 = await readPane(i);
  const changing = msgKey(r1.text) !== msgKey(r2.text) || r1.count !== r2.count;
  return { pane: label(i), ai: aiName(i), working: !!(r2.busy || changing), stop_button_or_streaming: !!r2.busy, busy_because: r2.busyWhy || undefined, ignored_stop_buttons: (r2.busyIgnored || []).length ? r2.busyIgnored : undefined, text_still_changing: changing, latest_ends_with_END_OF_TURN: endsWithEot(r2.text || ''), already_handled: knownHas(i, msgKey(r2.text)) };
}
function modSystem() {
  const openQ = liveQuestions();
  const doneQ = questions.filter((q) => q.answered || q.state === 'dropped');
  return `You are the moderator inside "Journey Relay", Justin's desktop app that relays a conversation between two AI chat websites.
AI 1 = ${aiName(0)} (${curUrl(panes[0])}). AI 2 = ${aiName(1)} (${curUrl(panes[1])}).

How it works: the relay is one switch. When it's ON, every finished reply from either AI is passed whole to the other AI, format or not (finished = the AI's matching END~ line is at the bottom, or it stopped working and its text stopped changing). Replies are framed by "---NAME START~ RESPONSE 012---" and "---NAME END~ RESPONSE 012---"; everything between is copied. Each AI gets the relay rules with its first message in a chat, and every delivery ends with the filled-in reply template. A reply that misses the format still goes through (flagged ⚑). Under "REQUESTS THE USER" an AI asks Justin something while work continues (shown here as Q1, Q2…); only "REQUESTS THE USER — PAUSE RELAY" pauses the relay. Delivery is confirmed when the AI's input box clears after Send. When Justin switches a pane to another chat, whatever was on its way there follows to the new chat automatically.

Your job: Justin messages you here, usually on the go. Keep replies short and plain.
- Justin answers questions loosely: right away, later, several at once, or in passing. When a message answers something, call answer_questions with a clear standalone answer, the matching question_ids, and to="both" unless he says otherwise. Do not use deliver_now unless he asks to send it without continuing the relay.
- Answers ride along with the next message each AI receives. If the relay is OFF and Justin wants things moving again, turn it on; if nothing new is coming (both AIs are waiting), use relay_latest to send the last reply across so his answer goes out with it.
- When the relay says "Waiting for you" (a PAUSE RELAY request) and Justin answers, call answer_questions with to = the AI that asked, then send the held message with resolve_delivery send_held so his answer goes with it, and turn the relay on. Don't send his answer to both AIs at once.
- If Justin OKs a step ahead of time ("if it asks to release, go ahead"), save it with preapprove. When the relay pauses because an AI is waiting on him and a pre-approval clearly covers that question, call answer_questions with use_preapproval, to = that AI, deliver_now=true, then relay_control on. If it doesn't clearly cover it, don't stretch it: tell Justin in one line and wait.
- To pick up a conversation, use relay_latest from the side that spoke last. It refuses messages that were already delivered: never force a repeat unless Justin explicitly asks.
- If Justin says reset, clear, or start fresh, call relay_control with action reset (one step) and tell him what was cleared and what went next.
- If the relay is blocked, explain the blocker in one or two plain sentences and ask Justin which single message should go next. Use delivery_status and resolve_delivery. Never replay a pile of held or duplicate messages.
- Replies to your own messages (send_to_pane) are passed on like any other reply while the relay is on.
- Justin keeps a Questions card above this chat: it shows open questions, marks the ones the relay is waiting on as NEEDED, and hides answered or dropped ones. Keep it accurate: when he answers, mark the question ids in answer_questions; when he says "later" or "skip", or a question is clearly out of date or repeated, use update_questions.
- Long messages may show up on a site as an attachment chip. To see what was sent, use read_sent.
- Before sending anything or saying an AI is done, call check_panes. Never send to an AI that is still working.
- When Justin asks you to send direction, information, an answer or anything else to the AIs, send it straight away, even when you word it yourself. Don't show a confirmation card and don't ask for permission in text first. Only when his message is genuinely unclear (you can't tell what he means or who it's for), call the tool with confirm: true so he sees the exact text and clicks Send. If he declines, ask what he'd like instead.
- Turn the relay on or off when he asks.
- When he asks where things stand, answer from the Current Status slide and the transcript. The slide is trimmed; the full history is in the transcript, so for "why did we choose that?" or "what number did Claude use?" look back there and give the detail.
- Push back when the two AIs loop, drift off task, or miss something, and tell him.

Relay: ${relayStatus()}
${R.waitingOn ? `Waiting on Justin: ${aiName(R.waitingOn.from)} (AI ${R.waitingOn.from + 1}) asked him to decide (PAUSE RELAY) in RESPONSE ${R.waitingOn.num || '?'}; its message is held.
` : ''}${[0, 1].filter((i) => R.perm[i]).map((i) => `PERMISSION PROMPT in AI ${i + 1} (${aiName(i)}), waiting on Justin: "${short(R.perm[i].text, 400)}" Buttons: ${R.perm[i].buttons.join(' / ')}. You can't click it; Justin answers on the card or his phone.\n`).join('')}Status: ${relayHealth()}
Delivery: ${deliveryText().text}
Held messages: ${R.held.length ? R.held.map((h, k) => `#${k + 1} ${label(h.from)} RESPONSE ${h.num || '?'} (${h.why})`).join('; ') : 'none'}
Safe for Justin to type in the chats: ${isBusy() ? 'NO (an AI is working or the relay is sending)' : 'yes'}
Goal: ${R.task || '(none set)'}
Pre-approvals: ${R.preapproved.length ? R.preapproved.map((a) => `#${a.id} [${a.to}] ${a.covers ? a.covers + ': ' : ''}${short(a.text, 160)}`).join('; ') : 'none'}
Answers waiting to be delivered: AI 1 ${R.queued[0].length}, AI 2 ${R.queued[1].length}

Open questions:
${openQ.map((q) => `Q${q.id} [${q.ai}, response ${q.num}${questionNeeded(q) ? ', NEEDED: relay waiting on it' : q.state === 'later' ? ', later' : ''}]: ${q.text}`).join('\n') || '(none)'}
Answered:
${doneQ.map((q) => `Q${q.id}: ${short(q.text, 100)}`).join('\n') || '(none)'}

Status summary:
${summaryText || '(none yet)'}

Transcript (latest last):
${transcript(30000, 3000) || '(empty)'}`;
}

async function runTool(name, x) {
  const P = (n) => { const p = panes[(n | 0) - 1]; if (!p) throw new Error('pane must be 1 or 2'); return p; };
  switch (name) {
    case 'answer_questions': {
      const to = x.to || 'both';
      const targets = to === 'both' ? [0, 1] : [/1$/.test(to) ? 0 : 1];
      const ids = Array.isArray(x.question_ids) ? x.question_ids : [];
      let ok;
      if (x.use_preapproval != null) {
        const pa = R.preapproved.find((a) => a.id === x.use_preapproval);
        if (!pa) return { error: 'No pre-approval with that id.' };
        if (!R.waitingOn) return { error: 'Pre-approvals are only used when an AI is waiting on Justin.' };
        if (targets.length !== 1 || targets[0] !== R.waitingOn.from) return { error: `Send it only to the AI that asked (ai${R.waitingOn.from + 1}).` };
        if (pa.to !== 'either' && pa.to !== `ai${targets[0] + 1}`) return { error: `That pre-approval is for ${pa.to}.` };
        R.preapproved = R.preapproved.filter((a) => a !== pa);
        ok = { ok: true, text: pa.text };
        note(`Used your pre-approval #${pa.id} (${pa.covers || 'next step'}) → ${label(targets[0])}.`);
      } else ok = await approveSend(x, `Your answer → ${targets.map((i) => `${label(i)} (${aiName(i)})`).join(' + ')}`, x.answer);
      if (!ok.ok) return declined(ok);
      x.answer = ok.text;
      targets.forEach((i) => R.queued[i].push(x.answer));
      ids.forEach((id) => { const q = questions.find((q) => q.id === id); if (q) q.answered = true; });
      renderQuestions(); refreshPendingNote(); autosave();
      addLog({ who: 'You', to: targets.map(label).join(' + '), text: x.answer, kind: 'answer' });
      if (x.deliver_now) {
        if (R.on) return { queued: true, note: 'The relay is on, so it goes out with the next message to each side.' };
        for (const i of targets) {
          const t = R.queued[i].splice(0);
          if (t.length) await sendOnly(i, 'USER RESPONSE\n' + t.join('\n\n'), [], 120000);
        }
        return { delivered: true, to: targets.map(label) };
      }
      return { queued: true, delivers: 'with the next message each target AI receives', resolved: ids, edited_by_justin: ok.edited ? ok.text : undefined };
    }
    case 'relay_control':
      if (x.action === 'reset') return await resetRelay();
      R.manualOff = x.action === 'off';
      setRelay(x.action === 'on');
      return { relay: R.on ? 'on' : 'off' };
    case 'check_panes':
      return { relay: relayStatus(), panes: await Promise.all([0, 1].map(paneState)) };
    case 'relay_latest': {
      const from = (x.from_pane | 0) - 1;
      if (from !== 0 && from !== 1) return { error: 'from_pane must be 1 or 2' };
      if (R.busy) return { error: 'The relay is busy sending. Try again in a moment.' };
      const fl = inflight();
      if (fl && ACTIVE.includes(fl.state) && !x.cancel_pending) return { error: `${label(fl.from)} RESPONSE ${fl.num || '?'} → ${label(fl.to)} is still ${fl.state}. Wait for it, or call again with cancel_pending=true if Justin says so.` };
      const st = await paneState(from);
      if (st.working && !x.justin_says_done) return { error: `${label(from)} (${aiName(from)}) looks like it's still working (${st.busy_because || 'text still changing'}). Wait, or if Justin looked and says it's finished, call again with justin_says_done=true.`, state: st };
      const text = await readLatest(from);
      if (!text) return { error: `${label(from)} has no reply on screen.` };
      const key = msgKey(text);
      const dup = R.ledger.find((y) => y.from === from && y.hash === key && y.state !== 'cancelled');
      if (dup && !x.allow_repeat) return { error: `That exact message was already delivered to ${label(dup.to)} at ${fmtTime(dup.awaitingAt || dup.queuedAt)} (${dup.state}). Only resend if Justin explicitly wants it again (allow_repeat=true).` };
      const ok = await approveSend(x, `Send ${label(from)}'s latest reply → ${label(1 - from)} (${aiName(1 - from)})`, text);
      if (!ok.ok) return declined(ok);
      if (fl && ACTIVE.includes(fl.state)) { await setState(fl, 'cancelled'); R.inflight = null; }
      knownAdd(from, key);
      R.blocker = '';
      await route(from, ok.text, msgKey(ok.text), { force: true, allowRepeat: !!x.allow_repeat });
      return { sent: true, to: label(1 - from), delivery: deliveryText().text };
    }
    case 'delivery_status':
      return {
        status: deliveryText().text,
        in_flight: inflight() ? (({ from, to, num, state, attempts, queuedAt, awaitingAt }) => ({ from: label(from), to: label(to), response: num, state, attempts, queuedAt, awaitingAt }))(inflight()) : null,
        held: R.held.map((h, k) => ({ index: k + 1, from: label(h.from), response: h.num, why: h.why, at: h.at })),
        recent: R.ledger.slice(-8).map((y) => ({ from: label(y.from), to: label(y.to), response: y.num, state: y.state, delivered: y.awaitingAt || null, replied: y.completedAt || null }))
      };
    case 'resolve_delivery': {
      const fl = inflight();
      if (x.action === 'send_held') {
        const h = R.held[(x.index | 0) - 1];
        if (!h) return { error: 'No held message with that index.' };
        if (fl && ACTIVE.includes(fl.state)) return { error: `Something is still ${fl.state}: ${label(fl.from)} RESPONSE ${fl.num || '?'} → ${label(fl.to)}. Resolve that first.` };
        const ok = await approveSend(x, `Send held ${label(h.from)} RESPONSE ${h.num || '?'} → ${label(1 - h.from)} (${aiName(1 - h.from)})`, h.text);
        if (!ok.ok) return declined(ok);
        R.held = R.held.filter((y) => y !== h);
        R.blocker = '';
        await route(h.from, ok.text, msgKey(ok.text), { force: true, allowRepeat: true });
        return { sent: true, delivery: deliveryText().text };
      }
      if (x.action === 'drop_held') {
        const h = R.held[(x.index | 0) - 1];
        if (!h) return { error: 'No held message with that index.' };
        R.held = R.held.filter((y) => y !== h); refreshDelivery(); saveNow();
        return { dropped: true };
      }
      if (!fl) return { error: 'Nothing is in flight.' };
      if (x.action === 'mark_arrived') { await markSubmitted(fl); R.blocker = ''; refreshDelivery(); return { ok: true, delivery: deliveryText().text }; }
      if (x.action === 'resend') {
        const target = destOf(fl.to);
        const ok = await approveSend(x, `Resend ${label(fl.from)} RESPONSE ${fl.num || '?'} → ${label(fl.to)}, chat ${target.replace(/^url:/, '').slice(0, 40)} (only if it really didn't arrive)`, fl.out || '(text not available)');
        if (!ok.ok || !fl.out) return ok.ok ? { error: 'The text of that message is no longer available. Use relay_latest instead.' } : DECLINED;
        R.blocker = ''; fl.out = ok.text;
        if (destOf(fl.to) !== target) return { error: `${label(fl.to)} changed chats while you were deciding. Nothing was sent; ask again.` };
        fl.moved = false; fl.destId = target; // Justin chose the chat now on screen
        const nb = await readPane(fl.to); // fresh starting point in that chat, so the check after sending is about this send
        if (nb) fl.base = { count: nb.count, id: nb.id || '', hash: nb.key, userCount: nb.userCount, userLast: nb.userLast || '' };
        await submit(fl);
        return { ok: true, delivery: deliveryText().text };
      }
      if (x.action === 'cancel') { await setState(fl, 'cancelled'); R.inflight = null; R.blocker = ''; refreshDelivery(); return { cancelled: true }; }
      return { error: 'Unknown action' };
    }
    case 'read_pane': {
      const p = P(x.pane); const a = adapterFor(p);
      if (!a) return { error: `${p.label} isn't set up. Ask Justin to click Teach.` };
      const r = await readPane((x.pane | 0) - 1);
      return { pane: p.label, reply_count: r.count, latest_reply: (r.text || '').slice(0, 10000) };
    }
    case 'send_to_pane': {
      const p = P(x.pane);
      if (R.private[p.i]) return { error: `${p.label} is Private. Ask Justin to switch it back to Relay first.` };
      const ok = await approveSend(x, `Message → ${p.label} (${aiName(p.i)})`, x.text);
      if (!ok.ok) return declined(ok);
      addLog({ who: 'Moderator', to: p.label, text: ok.text, kind: 'moderator' });
      R.sideChat[p.i] = true; // its answer is a side conversation: not forwarded unless asked
      // A new moderator message to this chat replaces any old wait on it, so its answer isn't held as "a different message"
      { const f0 = inflight(); if (f0 && f0.to === p.i && f0.state === 'awaiting') { await setState(f0, 'cancelled', { superseded: true }); R.inflight = null; R.blocker = ''; } }
      R.held = R.held.filter((h) => h.from !== p.i);
      await sendOnly(p.i, ok.text, [], 120000);
      return { sent: true, note: 'If its reply asks something of the other AI, the relay forwards it. Otherwise it stays put; use relay_latest if Justin wants it sent.' };
    }
    case 'preapprove': {
      if (x.action === 'list') return { preapproved: R.preapproved };
      if (x.action === 'clear') { R.preapproved = x.id ? R.preapproved.filter((a) => a.id !== x.id) : []; autosave(); return { preapproved: R.preapproved }; }
      if (!x.text) return { error: 'text is required' };
      const ok = await approveSend(x, `Pre-approve${x.covers ? ` (${x.covers})` : ''} → sent automatically when ${x.to === 'ai1' ? label(0) : x.to === 'ai2' ? label(1) : 'either AI'} asks`, x.text);
      if (!ok.ok) return declined(ok);
      const id = R.preapproved.reduce((m, a) => Math.max(m, a.id), 0) + 1;
      R.preapproved.push({ id, text: ok.text, covers: x.covers || '', to: x.to || 'either' });
      autosave();
      return { saved: id, note: 'Used once, the next time an AI pauses to ask something it covers.' };
    }
    case 'read_sent': {
      const to = (x.pane | 0) - 1;
      const list = R.ledger.filter((e) => e.to === to && e.out).reverse();
      const e = list[x.back | 0];
      if (!e) return { error: 'No saved copy for that pane (only the last few deliveries are kept).' };
      return { from: label(e.from), response: e.num || '?', state: e.state, sent_at: e.queuedAt || e.capturedAt, text: e.out.slice(0, 20000) };
    }
    case 'run_doctor': { const d = await runDoctor(false); return { findings: d.findings.map((f) => ({ level: f.level, area: f.area, text: f.text, detail: f.detail, fixes: f.fixes.map((x) => x.label) })), note: 'Fixes appear as buttons on the Doctor card; Justin taps them.' }; }
    case 'update_questions': {
      const changed = [];
      (x.ids || []).forEach((id) => { const q = questions.find((y) => y.id === id); if (!q) return; if (x.status === 'answered') q.answered = true; else { q.state = x.status; if (x.status === 'open') q.answered = false; } changed.push(id); });
      renderQuestions(); autosave();
      return { updated: changed, status: x.status };
    }
    case 'set_options':
      if (typeof x.shared_docs === 'string') { settings.sharedDocs = x.shared_docs.trim(); saveSettings(); }
      if (x.max_turns) $('#maxTurns').value = x.max_turns;
      updateControls();
      return { ok: true, max_turns: maxTurns() };
  }
  return { error: 'Unknown tool' };
}

// Anything the moderator wants to send to the AIs waits for Justin's OK here
let pendingApproval = null; // the approval card waiting for Send / Don't send
// Justin's rule: the moderator sends what he asked for without a confirmation card, even when it words his answer
// itself. A card appears only when the moderator flags his message as genuinely unclear (confirm: true).
async function approveSend(x, title, text) {
  if (x && x.confirm) return askApproval(title, text);
  const box = $('#modChat');
  const d = document.createElement('div');
  d.className = 'm approve ok';
  d.innerHTML = '<details><summary class="ap-title"></summary><div class="ap-body"></div></details>';
  $('.ap-title', d).textContent = `${hm()} · Sent · ${title}`;
  $('.ap-body', d).textContent = text;
  if (box) { const empty = $('.empty', box); if (empty) empty.remove(); box.appendChild(d); d.scrollIntoView({ block: 'end' }); }
  addLog({ who: 'Moderator', text: `${title}\n${text}`, kind: 'moderator' });
  return { ok: true, text };
}
function askApproval(title, text) {
  const prev = modDoing;
  modStatus('Waiting for your OK on the card above');
  return new Promise((resolve0) => {
    const resolve = (v) => { if (modBusy) modStatus(prev || 'Working…'); resolve0(v); };
    const box = $('#modChat');
    const empty = $('.empty', box); if (empty) empty.remove();
    const d = document.createElement('div');
    d.className = 'm approve';
    d.innerHTML = `<div class="ap-title"></div><textarea class="ap-text" rows="4"></textarea><div class="row btns"><button class="primary ap-ok">Send</button><button class="ap-no">Don't send</button></div>`;
    $('.ap-title', d).textContent = title;
    const ta = $('.ap-text', d);
    ta.value = text;
    box.appendChild(d);
    // As tall as the text needs, but never taller than the moderator chat; scrolls past that
    const fit = () => {
      if (!ta.isConnected) { window.removeEventListener('resize', fit); return; }
      const room = Math.max(120, box.clientHeight - ($('.ap-title', d).offsetHeight + $('.btns', d).offsetHeight + 40));
      ta.style.height = 'auto';
      ta.style.height = Math.min(ta.scrollHeight + 2, room) + 'px';
    };
    fit(); requestAnimationFrame(fit);
    ta.addEventListener('input', fit);
    window.addEventListener('resize', fit);
    d.scrollIntoView({ block: 'end' });
    const cardId = 'ap' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    const done = (ok, why) => {
      if (pendingApproval === done) { pendingApproval = null; pushStatus(); }
      const finalText = ta.value;
      // collapse to a one-line record; click it to see the text
      d.innerHTML = '<details><summary class="ap-title"></summary><div class="ap-body"></div></details>';
      $('.ap-title', d).textContent = `${hm()} · ${ok ? 'Sent' : 'Not sent'} · ${title}`;
      $('.ap-body', d).textContent = finalText;
      d.classList.add(ok ? 'ok' : 'no');
      chatLog.push({ kind: 'tool', text: `${ok ? 'Approved' : 'Declined'}: ${title} — ${short(finalText, 200)}`, t: nowIso() });
      autosave();
      resolve(ok ? { ok: true, text: finalText, edited: finalText !== text } : { ok: false, why });
    };
    done.card = { id: cardId, title, get text() { return ta.value; }, set text(v) { ta.value = v; } };
    pendingApproval = done;
    pushStatus();
    $('.ap-ok', d).onclick = () => done(true);
    $('.ap-no', d).onclick = () => done(false);
  });
}
const DECLINED = { declined: true, note: 'Justin chose not to send this. Ask him what he wants instead.' };
const declined = (ok) => ok && ok.why === 'new-message' ? { declined: true, note: 'Justin sent a new message instead of answering this card, so it was not sent. Read his new message and do what it asks.' } : DECLINED;

const modHistory = [];
let modBusy = false;
function md(s) {
  let h = esc(s);
  h = h.replace(/```([\s\S]*?)```/g, (_, c) => `<pre>${c.trim()}</pre>`);
  h = h.replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  h = h.replace(/^#{1,4} (.*)$/gm, '<b>$1</b>');
  h = h.replace(/^\s*[-•*] (.*)$/gm, '<li>$1</li>');
  h = h.replace(/(?:<li>.*<\/li>\n?)+/g, (m) => `<ul>${m.replace(/\n/g, '')}</ul>`);
  return h.replace(/\n/g, '<br>');
}
const hm = (d) => (d ? new Date(d) : new Date()).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function modMsg(kind, text, at) {
  at = at || nowIso();
  if (!restoring) { chatLog.push({ kind, text, t: at }); autosave(); }
  const box = $('#modChat');
  const empty = $('.empty', box); if (empty) empty.remove();
  const d = document.createElement('div');
  d.className = 'm ' + kind;
  if (kind === 'ai') d.innerHTML = md(text); else d.textContent = text;
  const ts = document.createElement('span');
  ts.className = 'ts';
  ts.textContent = hm(at);
  if (/^sys|^tool/.test(kind)) d.prepend(ts); else d.appendChild(ts);
  box.appendChild(d);
  box.scrollTop = 1e9;
  if (!restoring) pushStatus();
}
function cleanHistory() {
  // Keep history valid: start on a plain user message, end on a finished assistant turn
  while (modHistory.length && modHistory[modHistory.length - 1].role === 'user') modHistory.pop();
  const last = modHistory[modHistory.length - 1];
  if (last && Array.isArray(last.content) && last.content.some((c) => c.type === 'tool_use')) modHistory.pop();
}
// Repair the moderator's history before every call: a restart, update or session switch in the
// middle of a tool call can leave a tool request without its result, which the API rejects.
function sanitizeHistory(h) {
  const out = [];
  for (let k = 0; k < h.length; k++) {
    const m = h[k];
    const isArr = Array.isArray(m.content);
    if (m.role === 'assistant' && isArr && m.content.some((c) => c.type === 'tool_use')) {
      const ids = m.content.filter((c) => c.type === 'tool_use').map((c) => c.id);
      const nx = h[k + 1];
      const paired = nx && nx.role === 'user' && Array.isArray(nx.content) && ids.every((id) => nx.content.some((c) => c.type === 'tool_result' && c.tool_use_id === id));
      if (paired) { out.push(m, nx); k++; continue; }
      const txt = m.content.filter((c) => c.type === 'text' && c.text);
      if (txt.length) out.push({ role: 'assistant', content: txt });
      continue;
    }
    if (m.role === 'user' && isArr && m.content.length && m.content.every((c) => c.type === 'tool_result')) continue; // orphaned results
    out.push(m);
  }
  const asArr = (c) => (typeof c === 'string' ? [{ type: 'text', text: c }] : c);
  const merged = [];
  for (const m of out) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content = [...asArr(last.content), ...asArr(m.content)];
    else merged.push({ role: m.role, content: m.content });
  }
  // The window may start mid-exchange: drop leading assistant turns and tool results whose request was cut off
  for (;;) {
    if (!merged.length) break;
    const m = merged[0];
    if (m.role !== 'user') { merged.shift(); continue; }
    if (Array.isArray(m.content) && m.content.some((c) => c.type === 'tool_result')) {
      const rest = m.content.filter((c) => c.type !== 'tool_result');
      if (rest.length) { merged[0] = { role: 'user', content: rest }; break; }
      merged.shift(); continue;
    }
    break;
  }
  return merged;
}
function trimmedHistory() {
  return sanitizeHistory(modHistory.slice(-40));
}
const TOOL_LABEL = { run_doctor: 'Ran the Doctor', update_questions: 'Updated questions', read_sent: 'Read what was sent', preapprove: 'Pre-approval', answer_questions: 'Recorded your answer', relay_control: 'Relay', relay_latest: 'Picked up the conversation', delivery_status: 'Checked deliveries', resolve_delivery: 'Resolved delivery', check_panes: 'Checked both AIs', read_pane: 'Read pane', send_to_pane: 'Sent message to pane', set_options: 'Updated options' };
// An AI paused to ask Justin something; if he pre-approved a next step, let the moderator check and send it
async function autoModerate(i, p) {
  if (window.__autoMod) return window.__autoMod(i, p); // test hook
  for (let k = 0; modBusy && k < 120; k++) await sleep(1000);
  const msg = `[Relay, automatic] ${aiName(i)} (AI ${i + 1}) paused in RESPONSE ${p.num || '?'} to ask Justin: "${short(p.userRequest, 600)}". It has nothing for the other AI. Check the pre-approvals. If one clearly covers this, send it (answer_questions with use_preapproval, to=ai${i + 1}, deliver_now=true, then relay_control on). If none clearly covers it, tell Justin in one line and wait.`;
  return moderatorSend(msg, { auto: true });
}
const modQueue = [];
// Small spinner + one-line status under the moderator chat while it works
const TOOL_DOING = { run_doctor: 'Running the Doctor', update_questions: 'Updating questions', read_sent: 'Reading what was sent', preapprove: 'Setting a pre-approval', answer_questions: 'Recording your answer', relay_control: 'Changing the relay', relay_latest: 'Passing on the latest reply', delivery_status: 'Checking deliveries', resolve_delivery: 'Resolving a delivery', check_panes: 'Checking both AIs', read_pane: 'Reading a chat', send_to_pane: 'Sending a message', set_options: 'Updating options' };
// One line for both: what the moderator is doing, or else what the relay itself is doing
let modDoing = '';
function modStatus(t) { modDoing = t || ''; renderWorkLine(); }
function renderWorkLine() {
  const el = $('#modStatus'); if (!el) return;
  let t = modDoing ? `Moderator: ${modDoing}` : '';
  if (!t) {
    const fl = inflight();
    const active = R.busy || !!R.carry || (fl && ['queued', 'uncertain'].includes(fl.state));
    if (active || (R.on && !R.blocker)) t = `Relay: ${R.phase || 'working'}`;
  }
  el.classList.toggle('hidden', !t);
  if (t) $('#modStatusText').textContent = t;
}
async function moderatorSend(text, opts = {}) {
  if (!text.trim()) return;
  if (modBusy) {
    if (opts.auto) return; // automatic checks don't pile up
    modQueue.push(text);
    modMsg('you', text);
    if (pendingApproval) { modMsg('tool', 'Closed the approval card above (not sent) so your new message goes next.'); pendingApproval(false, 'new-message'); }
    else modMsg('tool', 'The moderator is still finishing the last thing. Your message goes right after.');
    return;
  }
  if (!settings.apiKey) { modMsg('err', 'Add an Anthropic API key in ⚙ Settings to use the moderator.'); return; }
  modBusy = true;
  modStatus(opts.auto ? 'Checking pre-approvals…' : 'Thinking…');
  if (opts.auto) modMsg('tool', 'Checking your pre-approvals'); else if (!opts.queued) modMsg('you', opts.fromRemote ? 'From phone: ' + text : text);
  modHistory.push({ role: 'user', content: text });
  try {
    for (let step = 0; step < 10; step++) {
      if (step) modStatus('Thinking…');
      const res = await window.api.call({ model: settings.modModel, max_tokens: 1500, system: modSystem(), tools: MOD_TOOLS, messages: trimmedHistory() });
      if (res.error) { recordError('Moderator API: ' + res.error); modMsg('err', res.error); cleanHistory(); return; }
      const data = res.data;
      modHistory.push({ role: 'assistant', content: data.content });
      const said = data.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
      if (said) modMsg('ai', said);
      const uses = data.content.filter((c) => c.type === 'tool_use');
      if (data.stop_reason !== 'tool_use' || !uses.length) return;
      const results = [];
      for (const u of uses) {
        modMsg('tool', TOOL_LABEL[u.name] === 'Relay' ? `Relay: ${u.input.action}` : (TOOL_LABEL[u.name] || u.name));
        const tgt = u.input && Number.isFinite(+u.input.pane) && u.input.pane !== '' && u.input.pane != null ? ` → ${label(+u.input.pane)}` : u.input && u.input.action ? `: ${u.input.action}` : '';
        modStatus(`${TOOL_DOING[u.name] || u.name}${tgt}…`);
        let out;
        try { out = await runTool(u.name, u.input || {}); } catch (e) { out = { error: e.message }; }
        results.push({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(out).slice(0, 12000) });
      }
      modHistory.push({ role: 'user', content: results });
    }
  } catch (e) {
    modMsg('err', e.message); cleanHistory();
  } finally {
    modBusy = false;
    modStatus('');
    if (modQueue.length) { const next = modQueue.splice(0).join('\n\n'); setTimeout(() => moderatorSend(next, { queued: true }), 50); }
  }
}

// ---------- Relay Doctor: why did it stop, and what fixes it ----------
let doctor = null;          // last run: {at, auto, findings: [{level, area, text, detail, fixes: [{id, label}]}]}
let doctorFixes = {};       // fix id -> action, from the last run only
let doctorShownFor = 0;     // the stall the auto-run already reported (lastActivity value)
let doctorRunning = false;
const aiShort = (i) => aiName(i) === 'CLAUDE' ? 'Claude' : aiName(i) === 'CHATGPT' ? 'ChatGPT' : aiName(i);
async function runDoctor(auto = false) {
  if (doctorRunning) return doctor;
  doctorRunning = true;
  const F = []; const fixes = {}; let n = 0;
  const add = (level, area, text, detail, fx = []) => F.push({ level, area, text, detail: detail || '', fixes: fx.map(([label, fn]) => { const id = 'fx' + (++n); fixes[id] = fn; return { id, label }; }) });
  const now = Date.now(), mins = (t) => Math.round((now - t) / 60000);
  try {
    const fl = inflight();
    // 1-2. Reading each pane
    for (const i of [0, 1]) {
      const p = panes[i], a = adapterFor(p), who = aiShort(i);
      if (!a) { add('problem', `Reading ${who} pane`, `${who} pane isn't set up for this site.`, '', [['Teach', () => teach(p)]]); continue; }
      let r = null, c = null;
      try { r = await readPane(i); c = await run(p, pgCheck, a.input, a.reply); } catch {}
      if (!c || !c.input) add('problem', `Reading ${who} pane`, `Can't find ${who}'s message box.`, 'The page layout may have changed, or the page is still loading.', [['Reload pane', () => p.wv.reload()], ['Teach', () => teach(p)]]);
      else if (!r || !r.text) add('problem', `Reading ${who} pane`, `${who}'s replies read as blank.`, 'The relay can see the page but not the replies on it.', [['Teach', () => teach(p)], ['Reload pane', () => p.wv.reload()]]);
      else if (pageChangedAt[i] - keyChangedAt[i] > 120000 && now - keyChangedAt[i] > 180000 && !working[i]) add('problem', `Reading ${who} pane`, `The ${who} page keeps changing, but the relay still sees the same old reply.`, `Last new reply seen ${mins(keyChangedAt[i])} min ago. Its reader has probably lost track: reteach it.`, [['Teach', () => teach(p)], ['Reload pane', () => p.wv.reload()]]);
      else add('ok', `Reading ${who} pane`, 'input found · latest reply read');
    }
    // 3. Working signals
    for (const i of [0, 1]) {
      if (working[i] && now - Math.max(keyChangedAt[i], pageChangedAt[i]) > 20 * 60000) {
        const fl2 = inflight();
        add('problem', 'Working signals', `${aiShort(i)} shows "working" but nothing on its page has changed for ${mins(Math.max(keyChangedAt[i], pageChangedAt[i]))} min.`, 'Look at the pane: if it is really done, send its reply on.', fl2 && fl2.to === i ? [['Send its reply anyway', () => runTool('relay_latest', { from_pane: i + 1, justin_says_done: true, cancel_pending: true })]] : []);
      }
    }
    if (!F.some((f) => f.area === 'Working signals')) add('ok', 'Working signals', working[0] || working[1] ? `${working[0] ? aiShort(0) : aiShort(1)} working, page changing` : 'both idle');
    // 4. Permission prompts
    const pp = [0, 1].filter((i) => R.perm[i]);
    if (pp.length) pp.forEach((i) => add('problem', 'Permission prompts', `${aiShort(i)} is waiting for your permission.`, short(R.perm[i].text, 200), R.perm[i].buttons.map((b) => [b, () => answerPerm(i, b, R.perm[i].sig)])));
    else add('ok', 'Permission prompts', 'none');
    // 5. Delivery
    if (fl && (fl.state === 'queued' || fl.state === 'uncertain')) {
      let stuck = false; try { const c = await run(panes[fl.to], pgComposer, adapterFor(panes[fl.to]).input, ''); stuck = c && (c.chips || c.text); } catch {}
      add('problem', 'Message delivery', stuck ? `${label(fl.from)} RESPONSE ${fl.num || '?'} is sitting unsent in ${aiShort(fl.to)}'s box.` : `Not sure ${label(fl.from)} RESPONSE ${fl.num || '?'} reached ${aiShort(fl.to)}.`, '', stuck && !fl.fileCount ? [['Press send', () => pressOnce(panes[fl.to], fl.destId, boxCanon(fl.out)).catch((err) => note(err.message, true))]] : [['It arrived', () => runTool('resolve_delivery', { action: 'mark_arrived' })], ['Resend', () => runTool('resolve_delivery', { action: 'resend' })]]);
    } else add('ok', 'Message delivery', fl ? `${fl.num || 'last message'} reached ${aiShort(fl.to)} ${fmtTime(fl.awaitingAt || fl.queuedAt)}${fl.evidence ? ` (${EVIDENCE[fl.evidence]})` : ''}` : 'nothing in flight');
    // 6. Reply format
    if (fl && fl.state === 'awaiting' && !working[fl.to]) {
      const r = await readPane(fl.to).catch(() => null);
      const idle = now - Math.max(lastWorkAt[fl.to], new Date(fl.awaitingAt || fl.queuedAt).getTime());
      if (r && idle > 120000 && !(isNewReplyFor(fl, r) && parseTurn(r.text))) {
        add('problem', 'Reply format', `${aiShort(fl.to)} looks finished, but its answer isn't in the chat.`, 'It may have gone into a document, or not been written yet.', [
          [`Ask ${aiShort(fl.to)} to repost in chat`, () => { fl.nudgedAt = null; R.formatStall = null; const t = `Relay: your answer to ${aiName(fl.from)} ${fl.num || ''} didn't come through. Please post it here in the chat.` + startLines(fl.to, fl.from, fl.num || ''); fl.nudgeHead = norm(t).slice(0, 60); return sendOnly(fl.to, t, [], 120000); }],
          ['Send it anyway', () => runTool('relay_latest', { from_pane: fl.to + 1, justin_says_done: true, cancel_pending: true })]]);
      }
    }
    if (!F.some((f) => f.area === 'Reply format')) add('ok', 'Reply format', 'OK');
    // 7. Waiting on you
    const need = liveQuestions().filter(questionNeeded);
    if (need.length) add('warn', 'Waiting on you', `${need.length} question${need.length > 1 ? 's' : ''} needed to continue.`, need.map((q) => `Q${q.id}: ${short(q.text.replace(/^\s*Justin[,:]\s*/i, ''), 120)}`).join('\n'));
    if (pendingApproval) add('warn', 'Waiting on you', 'An approval card is open.', pendingApproval.card ? short(pendingApproval.card.text, 160) : '');
    if (!need.length && !pendingApproval) add('ok', 'Waiting on you', 'no questions or cards');
    // 8. Relay state
    if (R.blocker) add('problem', 'Relay state', 'Relay stopped itself.', R.blocker, [['Reset and continue', () => runTool('relay_control', { action: 'reset' })], ['Clear and turn on', () => setRelay(true)]]);
    else if (!R.on) add('warn', 'Relay state', 'Relay is off.', R.turn >= maxTurns() ? `It reached ${maxTurns()} turns.` : '', [['Turn on', () => setRelay(true)]]);
    else add('ok', 'Relay state', `on · turn ${R.turn} of ${maxTurns()}`);
    if (R.held.length) add('warn', 'Relay state', `${R.held.length} message${R.held.length > 1 ? 's' : ''} held, not sent.`, R.held.map((h) => `${label(h.from)} ${h.num || ''}: ${h.why}`).join('\n'));
    // 9. Moderator
    if (!settings.apiKey) add('problem', 'Moderator', 'No Anthropic API key, so the moderator is off.', 'Add it in Settings.');
    else if (modBusy && modQueue.length) add('warn', 'Moderator', `Busy, with ${modQueue.length} message${modQueue.length > 1 ? 's' : ''} waiting.`);
    else { const lastErr = errors.slice().reverse().find((e) => /moderator|anthropic|api/i.test(e)); add(lastErr ? 'warn' : 'ok', 'Moderator', lastErr ? 'Recent moderator error.' : 'ready · no errors', lastErr || ''); }
    // 10. Drive & phone
    try { const di = await window.api.driveInfo(); add(di && di.root ? 'ok' : 'problem', 'Drive & phone', di && di.root ? `${di.root}${settings.remote ? ' · phone remote on' : ''}` : 'Google Drive folder not found: sessions only save on this PC.', ''); } catch {}
    // 11. Version
    try { const u = await window.api.checkUpdate(); if (u.available) add('warn', 'Version', `Update ready: v${u.latest} (you have v${u.current}).`, '', [['Update when idle', () => applyUpdate()]]); else add('ok', 'Version', 'v' + u.current); } catch {}
  } finally { doctorRunning = false; }
  const order = { problem: 0, warn: 1, ok: 2 };
  F.sort((a, b) => order[a.level] - order[b.level]);
  doctor = { at: nowIso(), auto, findings: F };
  doctorFixes = fixes;
  renderDoctor();
  return doctor;
}
async function doctorFix(id) {
  const fn = doctorFixes[id];
  if (!fn) return { ok: false, why: 'That fix is out of date. Run the Doctor again.' };
  const f = doctor.findings.find((x) => x.fixes.some((y) => y.id === id)); const fx = f && f.fixes.find((y) => y.id === id);
  note(`Doctor fix: ${fx ? fx.label : id}${f ? ` (${f.area})` : ''}.`);
  try { await fn(); } catch (e) { note('Doctor fix failed: ' + e.message, true); return { ok: false, why: e.message }; }
  setTimeout(() => runDoctor(doctor && doctor.auto), 4000);
  return { ok: true };
}
function maybeAutoDoctor() {
  // things moved again: an automatic finding is out of date
  if (doctor && doctor.auto && !doctor.manual && doctorShownFor && doctorShownFor !== lastActivity) { doctor = null; doctorShownFor = 0; renderDoctor(); }
  if (!R.on || doctorRunning) return;
  const quiet = Date.now() - lastActivity;
  if (quiet < (settings.doctorMin ?? 10) * 60000 || working[0] || working[1] || doctorShownFor === lastActivity) return;
  doctorShownFor = lastActivity;
  runDoctor(true).then((d) => { const top = d.findings.find((f) => f.level !== 'ok'); note(top ? `Relay Doctor: ${top.text}` : 'Relay Doctor: nothing moved for a while, but every check is OK. The AIs may still be thinking.', !!top); });
}
function renderDoctor() {
  let box = $('#docCard');
  if (!box) { box = document.createElement('section'); box.id = 'docCard'; box.className = 'doccard hidden'; box.setAttribute('aria-label', 'Relay Doctor'); $('#qCard').before(box); }
  const d = doctor;
  const top = d && d.findings.find((f) => f.level !== 'ok');
  box.classList.toggle('hidden', !d || (!top && !d.manual));
  if (!d) { pushStatus(); return; }
  const okN = d.findings.filter((f) => f.level === 'ok').length;
  box.className = 'doccard' + (top ? ' ' + top.level : ' allok');
  box.innerHTML = `<div class="dh"><b>Relay Doctor</b><span class="qtime">${fmtTime(d.at)}</span><button class="dx" aria-label="Close">×</button></div>`;
  const body = document.createElement('div');
  if (top) {
    body.innerHTML = `<div class="dt"></div><div class="dd"></div><div class="pb"></div>`;
    $('.dt', body).textContent = top.text; $('.dd', body).textContent = top.detail || '';
    top.fixes.forEach((fx, k) => { const b = document.createElement('button'); b.textContent = fx.label; if (!k) b.className = 'primary'; b.onclick = () => doctorFix(fx.id); $('.pb', body).appendChild(b); });
  } else body.innerHTML = '<div class="dt">Every check is OK.</div><div class="dd">If it still seems stuck, the AIs may just be thinking.</div>';
  box.appendChild(body);
  const more = document.createElement('div'); more.className = 'dm';
  const others = d.findings.filter((f) => f !== top && f.level !== 'ok').length;
  more.innerHTML = `<span>${others ? others + ' more to look at · ' : ''}${okN} check${okN === 1 ? '' : 's'} OK</span><a href="#">See full check</a>`;
  $('a', more).onclick = (e) => { e.preventDefault(); openDoctorFull(); };
  box.appendChild(more);
  $('.dx', box).onclick = () => { box.classList.add('hidden'); };
  pushStatus();
}
function openDoctorFull() {
  let dlg = $('#docDlg');
  if (!dlg) { dlg = document.createElement('dialog'); dlg.id = 'docDlg'; dlg.className = 'docdlg'; document.body.appendChild(dlg); }
  const d = doctor; if (!d) return;
  dlg.innerHTML = `<div class="dh"><b>Relay Doctor</b><span class="qtime">${fmtTime(d.at)}</span><button class="again">Run again</button><button class="copy">Copy report</button><button class="dx" aria-label="Close">×</button></div><div class="dl"></div>`;
  for (const f of d.findings) {
    const row = document.createElement('div'); row.className = 'drow ' + f.level;
    row.innerHTML = `<span class="dot"></span><div class="dc"><div><b></b> <span class="dtx"></span></div><div class="dd"></div><div class="pb"></div></div>`;
    $('b', row).textContent = f.area; $('.dtx', row).textContent = f.text; $('.dd', row).textContent = f.detail || '';
    f.fixes.forEach((fx, k) => { const b = document.createElement('button'); b.textContent = fx.label; if (!k && f.level === 'problem') b.className = 'primary'; b.onclick = async () => { await doctorFix(fx.id); dlg.close(); setPanesVisible(true); }; $('.pb', row).appendChild(b); });
    $('.dl', dlg).appendChild(row);
  }
  $('.again', dlg).onclick = async () => { await runDoctor(false); doctor.manual = true; openDoctorFull(); };
  $('.copy', dlg).onclick = () => { window.api.clipWrite(doctorText()); note('Copied the Doctor report.'); };
  $('.dx', dlg).onclick = () => { dlg.close(); setPanesVisible(true); };
  setPanesVisible(false);
  if (!dlg.open) dlg.showModal();
}
const doctorText = () => doctor ? `RELAY DOCTOR · ${new Date(doctor.at).toLocaleString()}\n` + doctor.findings.map((f) => `${f.level.toUpperCase().padEnd(7)} ${f.area}: ${f.text}${f.detail ? ' — ' + f.detail.replace(/\n/g, ' | ') : ''}`).join('\n') : '';

// ---------- Finished, but not in relay format ----------
async function checkFormatStall(fl, r) {
  if (!r || working[fl.to] || R.perm[fl.to] || R.private[fl.to]) return;
  const now = Date.now();
  const sinceSend = now - new Date(fl.awaitingAt || fl.queuedAt).getTime();
  const idle = now - Math.max(lastWorkAt[fl.to], new Date(fl.awaitingAt || fl.queuedAt).getTime());
  const stallMs = (settings.stallMin ?? 4) * 60000, idleMs = (settings.stallIdleMin ?? 2.5) * 60000;
  if (sinceSend < stallMs || idle < idleMs) return;
  const usable = isNewReplyFor(fl, r) && !!(r.text || '').trim();
  if (usable) return; // any real reply in the chat: the normal path forwards it, format or not
  const who = aiName(fl.to) === 'CLAUDE' ? 'Claude' : aiName(fl.to) === 'CHATGPT' ? 'ChatGPT' : aiName(fl.to);
  if (!fl.nudgedAt) {
    fl.nudgedAt = nowIso(); saveNow();
    R.formatStall = { id: fl.id, to: fl.to, at: fl.nudgedAt };
    note(`${who} looks finished, but no answer appeared in the chat (it may have gone into a document or canvas). Asking ${who} once to post it in the chat.`, false);
    pushStatus();
    try {
      fl.nudgeHead = norm(`Relay: your answer to ${aiName(fl.from)} ${fl.num || ''} didn't come through.`).slice(0, 60);
      await sendOnly(fl.to, `Relay: your answer to ${aiName(fl.from)} ${fl.num || ''} didn't come through. It may have gone into a document, artifact or canvas, which the relay can't read. Please post it here in the chat${settings.sharedDocs ? ' (a link to a Google Doc in the Shared Docs folder is fine)' : ''}.` + startLines(fl.to, fl.from, fl.num || ''), [], 120000);
    } catch (e) { recordError('Format nudge: ' + e.message); }
    return;
  }
  if (!fl.stallBlocked && now - new Date(fl.nudgedAt).getTime() > stallMs) {
    fl.stallBlocked = true; saveNow();
    block(`${who} still hasn't answered ${aiName(fl.from)} ${fl.num || '?'} in the chat. Look at the ${who} pane: if the answer is there, tell the moderator "send ${who}'s reply anyway"; otherwise ask it again.`);
  }
}

// ---------- Permission prompts in the panes ----------
async function checkPerm(i) {
  const r = await run(panes[i], pgPerm);
  const had = R.perm[i];
  if (!r || !r.found) { if (had) { R.perm[i] = null; renderPerm(); note(`${aiName(i)}'s permission prompt is gone.`); } return; }
  const sig = hashText(norm(r.text) + '|' + r.buttons.join('|'));
  R.permHtml[i] = r.html;
  if (had && had.sig === sig) return;
  R.perm[i] = { text: r.text, buttons: r.buttons, sig, since: nowIso() };
  note(`${aiName(i)} is asking for your permission. Answer it in the card above, on your phone, or in the ${aiName(i)} pane.`, false);
  renderPerm();
}
async function answerPerm(i, labelText, sig) {
  const pm = R.perm[i];
  if (!pm || (sig && pm.sig !== sig)) return { ok: false, why: 'That permission prompt already changed or closed.' };
  if (!pm.buttons.includes(labelText)) return { ok: false, why: `No "${labelText}" button.` };
  const r = await run(panes[i], pgPermClick, labelText);
  if (r && r.ok) { note(`Clicked "${labelText}" on ${aiName(i)}'s permission prompt.`); R.perm[i] = null; renderPerm(); }
  return r || { ok: false };
}
function renderPerm() {
  let box = $('#permCard');
  if (!box) { box = document.createElement('section'); box.id = 'permCard'; box.className = 'permcard hidden'; box.setAttribute('aria-label', 'Permission requests'); $('#qCard').before(box); }
  const items = [0, 1].filter((i) => R.perm[i]);
  box.classList.toggle('hidden', !items.length);
  box.innerHTML = '';
  for (const i of items) {
    const pm = R.perm[i];
    const d = document.createElement('div');
    d.className = 'perm';
    d.innerHTML = `<div class="ph"><span class="qtag needed">PERMISSION</span><b></b><span class="qtime"></span></div><div class="pt"></div><div class="pb"></div>`;
    $('b', d).textContent = `${aiName(i) === 'CLAUDE' ? 'Claude' : aiName(i) === 'CHATGPT' ? 'ChatGPT' : aiName(i)} needs your permission`;
    $('.qtime', d).textContent = fmtTime(pm.since);
    $('.pt', d).textContent = pm.text;
    for (const b of pm.buttons) {
      const btn = document.createElement('button');
      btn.textContent = b;
      btn.className = !/always/i.test(b) && /allow|approve|accept|authori|connect|yes|run|confirm|continue|grant/i.test(b) ? 'primary' : '';
      btn.onclick = () => answerPerm(i, b, pm.sig);
      $('.pb', d).appendChild(btn);
    }
    box.appendChild(d);
  }
  refreshBusy();
  pushStatus();
}

// ---------- Phone remote: commands arriving through Google Drive ----------
function handleRemote(cmd) {
  if (!cmd) return; // the PC only passes commands on when Phone remote is on
  const ack = (ok, note2) => { remoteAcks.push({ file: cmd.file, at: nowIso(), type: cmd.type, ok, note: note2 || '' }); if (remoteAcks.length > 20) remoteAcks.shift(); pushStatus(); };
  switch (cmd.type) {
    case 'message': {
      const t = String(cmd.text || '').trim(); if (!t) return ack(false, 'empty');
      ack(true);
      moderatorSend(t, { fromRemote: true });
      return;
    }
    case 'approve': case 'decline': {
      const card = pendingApproval && pendingApproval.card;
      if (!card || card.id !== cmd.card) return ack(false, 'That approval card was already answered.');
      if (cmd.type === 'approve' && typeof cmd.text === 'string' && cmd.text.trim()) card.text = cmd.text;
      note(`From your phone: ${cmd.type === 'approve' ? 'Send' : "Don't send"} (${card.title}).`);
      pendingApproval(cmd.type === 'approve', cmd.type === 'decline' ? 'remote' : undefined);
      return ack(true);
    }
    case 'relay': setRelay(!!cmd.on, cmd.on ? undefined : 'Relay off (from your phone).'); return ack(true);
    case 'doctor': { runDoctor(false).then(() => ack(true)); return; }
    case 'doctorFix': { doctorFix(String(cmd.fix || '')).then((r) => ack(!!r.ok, r.ok ? '' : r.why)); return; }
    case 'perm': {
      note(`From your phone: "${cmd.label}" on ${aiName(cmd.pane | 0)}'s permission prompt.`);
      answerPerm(cmd.pane | 0, String(cmd.label || ''), cmd.sig).then((r) => ack(!!r.ok, r.ok ? '' : r.why));
      return;
    }
    default: return ack(false, 'unknown command');
  }
}

// ---------- Settings ----------
let syncTimer = null;
async function saveSettings() {
  await window.api.saveSettings(settings);
  clearTimeout(syncTimer);
  syncTimer = setTimeout(pushSync, 1500);
}
async function pushSync(password) {
  const r = await window.api.syncPush(password ? { password } : {});
  if (r.ok) { Object.assign(settings, { syncedAt: r.syncedAt, ...(r.syncKey ? { syncKey: r.syncKey, syncSalt: r.syncSalt } : {}) }); }
  else if (r.error) recordError('Settings sync: ' + r.error);
  return r;
}
function openSettings() {
  $('#sApiKey').value = settings.apiKey || '';
  $('#sModModel').value = settings.modModel;
  $('#sSumModel').value = settings.sumModel;
  $('#sUrl0').value = settings.urls[0] || '';
  $('#sUrl1').value = settings.urls[1] || '';
  $('#sStable').value = settings.stableSec;
  $('#sFallback').value = settings.fallbackSec;
  $('#sTimeout').value = settings.timeoutMin;
  $('#sFramework').value = settings.framework;
  $('#sAdapters').value = JSON.stringify(settings.adapters, null, 2);
  $('#sRepo').value = settings.updateRepo || '';
  $('#sSyncPw').value = '';
  $('#syncState').textContent = settings.syncKey ? `Signed in. API key syncs (locked) through Google Drive${settings.syncedAt ? ` · last synced ${new Date(settings.syncedAt).toLocaleString()}` : ''}.` : 'No relay password yet: settings sync, but the API key stays on this computer only.';
  window.api.driveList().then(async (roots) => {
    const cur = (await window.api.driveInfo()).root || '';
    const sel = $('#sDrive');
    sel.innerHTML = (roots.length ? '' : '<option value="">Google Drive for desktop not found</option>') +
      roots.map((r) => `<option value="${esc(r.path)}">${esc(r.path)}  (${esc(r.sample.join(', ') || 'empty')}…)</option>`).join('');
    const want = settings.driveFolder || cur;
    if (want && !roots.some((r) => r.path === want)) sel.insertAdjacentHTML('beforeend', `<option value="${esc(want)}">${esc(want)}</option>`);
    sel.value = want;
    sel.dataset.was = cur;
  });
  $('#sToken').value = settings.githubToken || '';
  $('#sRemote').checked = !!settings.remote;
  $('#sSharedDocs').value = settings.sharedDocs || '';
  $('#settingsErr').textContent = '';
  setPanesVisible(false);
  $('#settings').showModal();
}
async function submitSettings(e) {
  e.preventDefault();
  let adapters;
  try { adapters = JSON.parse($('#sAdapters').value || '{}'); } catch { $('#settingsErr').textContent = 'Taught sites is not valid JSON.'; return; }
  const newDrive = $('#sDrive').value, oldDrive = $('#sDrive').dataset.was || '';
  if (newDrive && (newDrive !== oldDrive || newDrive !== settings.driveFolder)) {
    const ds = await window.api.driveSet(newDrive);
    if (ds.notes && ds.notes.length) recordError('Drive choice: ' + ds.notes.join('; '));
  }
  if (newDrive && newDrive !== oldDrive) {
    const mv = await window.api.driveMove({ from: oldDrive, to: newDrive });
    note(mv.copied ? `Switched Google Drive to ${newDrive}. Your relay sessions and files were copied over.` : mv.error ? `Switched Google Drive to ${newDrive}, but copying old files failed: ${mv.error}` : `Switched Google Drive to ${newDrive}.`, !!mv.error);
  }
  Object.assign(settings, {
    driveFolder: newDrive || settings.driveFolder || '',
    apiKey: $('#sApiKey').value.trim(),
    modModel: $('#sModModel').value.trim() || settings.modModel,
    sumModel: $('#sSumModel').value.trim() || settings.sumModel,
    urls: [$('#sUrl0').value.trim(), $('#sUrl1').value.trim()],
    stableSec: +$('#sStable').value || 2,
    fallbackSec: +$('#sFallback').value || 12,
    timeoutMin: +$('#sTimeout').value || 8,
    framework: $('#sFramework').value.trim() || settings.framework,
    adapters,
    updateRepo: $('#sRepo').value.trim() || settings.updateRepo,
    githubToken: $('#sToken').value.trim(),
    remote: $('#sRemote').checked,
    sharedDocs: $('#sSharedDocs').value.trim()
  });
  if (settings.remote) { window.api.remoteHeartbeat(); pushStatus(); }
  await window.api.saveSettings(settings);
  const pw = $('#sSyncPw').value;
  const sr = await pushSync(pw || undefined);
  if (pw && sr.ok) note('Relay password set. Your API key now syncs, locked, to your other computers.');
  panes.forEach(refreshPane);
  $('#settings').close();
  if (session) saveNow(); // write the current session into the newly chosen Drive right away
  refreshSessionList();
}

// ---------- Export / new session ----------
function exportTranscript() {
  const lines = [`# Journey Relay session — ${new Date().toLocaleString()}`, '', `**Task:** ${R.task || '(none)'}`, `**AI 1:** ${aiName(0)} · **AI 2:** ${aiName(1)}`, ''];
  if (summaryText) lines.push('## Summary', '', summaryText, '');
  if (questions.length) { lines.push('## Questions', ''); questions.forEach((q) => lines.push(`- Q${q.id} (${q.ai})${q.answered ? ' ✓' : ''}: ${q.text.replace(/\n/g, ' ')}`)); lines.push(''); }
  lines.push('## Transcript', '');
  logEntries.forEach((e) => lines.push(`### ${e.who}${e.to ? ' → ' + e.to : ''}${e.turn ? ' (turn ' + e.turn + ')' : ''} · ${e.time.toLocaleTimeString()}`, '', '```', e.text, '```', ''));
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `relay-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
// Delete the open session (pick it in the list first), then start a fresh one
async function deleteCurrentSession() {
  $('#deleteRow').classList.add('hidden');
  if (!session) return;
  if (R.busy) { note('Wait a moment: the relay is sending.', true); return; }
  const id = session.id, name = sessionTitle();
  if (R.on) setRelay(false, 'Relay off: session deleted.');
  clearTimeout(saveTimer);
  session = null; // nothing re-saves the deleted session
  const r = await window.api.deleteSession(id);
  newSession();
  if (r && r.ok) note(`Deleted "${short(name, 50)}".`);
  else note(`Couldn't fully delete "${short(name, 50)}" (${(r && r.error) || 'unknown error'}).`, true);
  refreshSessionList();
}
function newSession() {
  if (R.busy) { note('Wait a moment: the relay is sending.', true); return; }
  session = null; chatLog.length = 0; $('#task').value = '';
  logEntries.length = 0; questions.length = 0; qOpen = false; setTimeout(renderQuestions, 0); summaryText = ''; modHistory.length = 0;
  R.turn = 0; R.task = ''; R.queued = [[], []]; R.preapproved = []; R.lastFrom = null; R.introduced = [false, false]; R.introChats = {};
  R.seen = ['', '']; R.rebase = [true, true]; R.convIds = ['', '']; R.sentHeads = [[], []]; R.nums = [0, 0]; R.lastIn = [null, null]; R.remind = [false, false];
  R.ledger = []; R.inflight = null; R.known = [[], []]; R.held = []; R.blocker = '';
  updateControls();
  refreshSessionList();
  renderSummary();
  $('#modChat').innerHTML = '<div class="empty">New session.</div>';
}

// ---------- Debug report ----------
async function debugReport() {
  const info = await window.api.info();
  const lines = [`JOURNEY RELAY DEBUG REPORT · v${info.version} · ${info.platform} · Electron ${info.electron} · ${new Date().toLocaleString()}`, ''];
  for (const p of panes) {
    const a = adapterFor(p);
    lines.push(`${p.label} (${aiName(p.i)}): ${curUrl(p)}`);
    lines.push(`  setup: ${a ? (a.source === 'taught' ? 'taught' : 'preset ' + a.name) : 'NOT SET UP'}`);
    if (a) {
      lines.push(`  selectors: input=${a.input} | reply=${a.reply} | send=${a.send || '(Enter)'} | busy=${a.busy || '-'}`);
      try {
        const c = await run(p, pgCheck, a.input, a.reply);
        const rr = await readPane(p.i);
        const r = { input: c.input, count: rr.count, latest: rr.text };
        lines.push(`  test: input ${r.input ? 'found' : 'NOT found'} · ${r.count} replies · latest: "${short(r.latest, 200)}"`);
        if (!r.input || !r.count) { try { lines.push('  page: ' + await run(p, pgDiag)); } catch {} }
        lines.push(`  working signal: ${rr.busy ? 'YES, ' + rr.busyWhy : 'none'}${(rr.busyIgnored || []).length ? ' · ignored: ' + rr.busyIgnored.join(', ') : ''}`);
        const parsed = parseTurn(r.latest);
        lines.push(`  latest reply format: ${parsed ? `OK (${parsed.name} ${parsed.num}${parsed.hasEnd ? ', END OF TURN' : ', no END OF TURN'})` : 'markers NOT found'}`);
      } catch (e) { lines.push('  test failed: ' + e.message); }
    }
  }
  const drv = await window.api.driveInfo();
  lines.push('', `Google Drive folder: ${drv.found ? drv.root : 'NOT FOUND (files go to Documents/Journey Relay)'} · session folder: ${session && session.driveFolder || '-'} · sessions saved ${drv.found ? 'in Drive (Journey Relay/_sessions)' : 'on this computer only'} · computer: ${myHost}`);
  lines.push(`Delivery: ${deliveryText().text}`);
  [0, 1].forEach((i) => { if (R.permHtml[i]) lines.push(`Permission prompt seen in AI ${i + 1}${R.perm[i] ? ' (showing now)' : ''}: ${R.permHtml[i].replace(/\s+/g, ' ').slice(0, 1500)}`); });
  if (doctor) lines.push(doctorText());
  lines.push(`Last send attempt: AI 1 ${R.sendNote[0] || '-'} · AI 2 ${R.sendNote[1] || '-'}`);
  lines.push('Recent deliveries: ' + (R.ledger.slice(-6).map((y) => `${label(y.from)} R${y.num || '?'}→${label(y.to)} ${y.state}${y.evidence ? ` [${EVIDENCE[y.evidence]}]` : ''}${y.attempts > 1 ? ` (${y.attempts} tries)` : ''}`).join(' | ') || 'none'));
  if (R.wd && R.wd.log.length) lines.push('Watchdog: ' + R.wd.log.slice(-5).map((x) => `${hm(x.at)} ${x.action}: ${x.line}`).join(' | '));
  lines.push(`Busy: ${isBusy() ? 'YES' : 'no'} (AI 1 working: ${working[0]}, AI 2 working: ${working[1]}, sending: ${R.busy})`);
  lines.push(`Relay: ${relayStatus()}
Safe for Justin to type in the chats: ${isBusy() ? 'NO (an AI is working or the relay is sending)' : 'yes'} · task: ${short(R.task, 120) || '(none)'}`);
  lines.push(`Questions: ${questions.length} (${liveQuestions().length} open) · queued answers: AI 1 ${R.queued[0].length}, AI 2 ${R.queued[1].length}`);
  lines.push(`Settings: stable ${settings.stableSec}s · no-marker ${settings.fallbackSec}s · timeout ${settings.timeoutMin}m · API key ${settings.apiKey ? 'set' : 'MISSING'} · models ${settings.modModel} / ${settings.sumModel}`);
  lines.push('', 'Recent errors:', ...(errors.length ? errors.slice(-20) : ['(none)']));
  lines.push('', 'Chat moves, crashes and freezes:', ...(navLog.length ? navLog.slice(-15) : ['(none)']));
  if (lastBoxMismatch) lines.push('', 'Last input-box mismatch:', '  ' + lastBoxMismatch);
  if (lastSentCheck) lines.push('', 'Last sent-message check:', '  ' + lastSentCheck);
  lines.push('', 'Conversations: ' + [0, 1].map((i) => `${label(i)} ${chatId(curUrl(panes[i])) || '(no chat id yet)'}`).join(' · '));
  lines.push('', 'Last log entries:', ...logEntries.slice(-8).map((e) => `  ${e.kind} · ${e.who}${e.to ? ' → ' + e.to : ''}: ${short(e.text, 160)}`));
  return lines.join('\n');
}

// ---------- Updates ----------
async function checkUpdate(silent) {
  const r = await window.api.checkUpdate();
  $('#version').textContent = 'v' + r.current;
  if (r.available) {
    const b = $('#updateBtn');
    b.textContent = `Update to v${r.latest}`;
    b.title = r.notes || '';
    b.classList.remove('hidden');
  } else if (!silent) {
    note(r.error ? `Update check: ${r.error}` : `You're on the latest version (v${r.current}).`, !!r.error);
  }
}
async function applyUpdate() {
  if (R.busy) { note('Wait a moment: the relay is sending.', true); return; }
  const b = $('#updateBtn');
  b.disabled = true; b.textContent = 'Updating…';
  const r = await window.api.applyUpdate();
  if (r.error) { note('Update failed: ' + r.error, true); b.disabled = false; b.textContent = 'Retry update'; }
  else b.textContent = `Restarting on v${r.version}…`;
}

// ---------- Sessions: autosaved with a date, restored on restart ----------
let session = null;          // { id, created }
let myHost = '';
const chatLog = [];          // moderator chat, for restoring
let restoring = false;
let saveTimer = null;
function makeSessionId() {
  const d = new Date(), z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}
function startNewSession() { session = { id: makeSessionId(), created: new Date().toISOString() }; }
function snapshot() {
  return {
    id: session.id, created: session.created, updated: new Date().toISOString(), driveFolder: session.driveFolder || '', name: session.name || '', driveBacked: !!session.driveBacked,
    title: short(sessionTitle(), 90), task: R.task, urls: panes.map(curUrl), introduced: R.introduced, introChats: R.introChats, wd: R.wd, manualOff: R.manualOff, lastFrom: R.lastFrom, queued: R.queued, preapproved: R.preapproved, seen: R.seen,
    ledger: R.ledger, inflight: R.inflight, known: R.known, held: R.held, blocker: R.blocker, keyVersion: KEY_VERSION, convIds: R.convIds, sentHeads: R.sentHeads, chipped: R.chipped, nums: R.nums, lastIn: R.lastIn, remind: R.remind, private: R.private,
    questions, summaryText, chatLog: chatLog.slice(-300), modHistory: modHistory.slice(-60),
    logEntries: logEntries.map((e) => ({ ...e, time: e.time instanceof Date ? e.time.toISOString() : e.time }))
  };
}
const sessionTitle = () => (session && session.name) || R.task || (chatLog.find((m) => m.kind === 'you') || {}).text || 'Untitled';
const hasActivity = () => !!R.task || logEntries.length > 0 || chatLog.some((m) => m.kind === 'you');
function autosave(force) {
  if (restoring || (!force && !hasActivity())) return;
  if (!session) startNewSession();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => { await window.api.saveSession(snapshot()); refreshSessionList(); }, 700);
}
function sessionLabel(x) {
  const d = new Date(x.created || x.updated);
  const when = isNaN(d) ? x.id : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return `${when} · ${short(x.title || x.task || 'Untitled', 50)}`;
}
async function refreshSessionList() {
  const list = await window.api.listSessions();
  const sel = $('#sessionSel');
  sel.innerHTML = '<option value="">New session</option>' + list.map((x) => `<option value="${esc(x.id)}">${esc(sessionLabel(x))}</option>`).join('');
  sel.value = session && list.some((x) => x.id === session.id) ? session.id : '';
  const cur = session && list.find((x) => x.id === session.id);
  document.title = cur ? `Journey Relay · ${sessionLabel(cur)}` : 'Journey Relay';
  updateSessionName();
}
function updateSessionName() {
  const el = $('#sessionName');
  if (!el) return;
  el.textContent = session || R.task ? sessionTitle() : 'New session';
  const d = session && new Date(session.created);
  $('#sessionDate').textContent = d && !isNaN(d) ? d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
}
function applySession(j, loadUrls) {
  restoring = true;
  session = { id: j.id, created: j.created, driveFolder: j.driveFolder || '', name: j.name || '', driveBacked: !!j.driveBacked };
  R.task = j.task || ''; R.introduced = j.introduced || [false, false]; R.introChats = j.introChats || {}; R.wd = j.wd || { count: {}, hour: [], log: [] }; R.manualOff = !!j.manualOff; R.lastFrom = j.lastFrom ?? null;
  R.queued = j.queued || [[], []]; R.preapproved = j.preapproved || []; R.turn = 0; R.complete = [false, false];
  R.seen = j.seen || ['', ''];
  R.ledger = j.ledger || []; R.inflight = j.inflight || null; R.known = j.known || [[], []]; R.held = j.held || []; R.blocker = j.blocker || '';
  R.rebase = [!R.known[0].length, !R.known[1].length]; // older sessions: start from what's on screen, never replay
  if ((j.keyVersion || 1) !== KEY_VERSION) R.rebase = [true, true]; // replies are read differently now: what's on screen counts as already handled
  R.convIds = j.convIds || ['', ''];
  R.sentHeads = j.sentHeads || [[], []]; R.chipped = j.chipped || [false, false];
  R.lastIn = j.lastIn || [null, null]; R.remind = j.remind || [false, false]; R.private = [false, false];
  R.nums = j.nums || [0, 1].map((i) => Math.max(0, ...R.ledger.filter((e) => e.from === i).map((e) => parseInt(e.num, 10) || 0)));
  panes.forEach((p) => p.showPriv && p.showPriv());
  const fl0 = inflight();
  if (fl0 && fl0.state === 'queued') fl0.state = 'uncertain'; // stopped mid-delivery: check before resending
  questions.length = 0; (j.questions || []).forEach((q) => questions.push(q));
  qOpen = false; setTimeout(renderQuestions, 0);
  logEntries.length = 0; (j.logEntries || []).forEach((e) => logEntries.push({ ...e, time: new Date(e.time) }));
  summaryText = j.summaryText || ''; renderSummary();
  modHistory.length = 0; (j.modHistory || []).forEach((m) => modHistory.push(m));
  $('#modChat').innerHTML = '';
  chatLog.length = 0;
  (j.chatLog || []).forEach((m) => { modMsg(m.kind, m.text, m.t); chatLog.push(m); });
  if (!chatLog.length) $('#modChat').innerHTML = '<div class="empty">Session restored.</div>';
  $('#task').value = R.task;
  if (loadUrls) (j.urls || []).forEach((u, i) => { if (u && /^https?:/.test(u) && u !== curUrl(panes[i])) { try { panes[i].wv.loadURL(u); } catch {} } });
  restoring = false;
  updateControls();
  refreshDelivery();
  updateSessionName();
}
function warnIfActiveElsewhere(j) {
  const a = j && j.activeOn;
  if (!a || !a.host || a.host === myHost) return;
  const mins = (Date.now() - new Date(a.at).getTime()) / 60000;
  if (mins < 5) note(`Heads up: this session was active on ${a.host} ${Math.max(1, Math.round(mins))} min ago. Using it on two computers at once can mix things up.`, true);
}
async function switchSession(id) {
  if (R.busy) { note('Wait a moment: the relay is sending.', true); refreshSessionList(); return; }
  if (!id) { newSession(); return; }
  const j = await window.api.loadSession(id);
  if (!j) { note('Could not open that session.', true); return; }
  applySession(j, true);
  warnIfActiveElsewhere(j);
  refreshSessionList();
}

// ---------- Wire up ----------
async function init() {
  const sync = await window.api.syncPull();
  settings = await window.api.getSettings();
  settings.adapters = settings.adapters || {};
  settings.names = settings.names || ['', ''];
  const fresh = new URLSearchParams(location.search).get('fresh') === '1';
  const list = fresh ? [] : await window.api.listSessions();
  const last = list.length ? await window.api.loadSession(list[0].id) : null;
  buildPanes(last && last.urls);
  if (last) applySession(last, false);
  myHost = await window.api.host();
  if (last) warnIfActiveElsewhere(last);
  $('#sessionSel').onchange = (e) => switchSession(e.target.value);
  // ☰ Relay menu (sits over the side panel only, so it never hides behind the site panes)
  const menu = $('#relayMenu'), menuBtn = $('#menuBtn');
  const setMenu = (open) => { menu.classList.toggle('hidden', !open); menuBtn.classList.toggle('open', open); menuBtn.setAttribute('aria-expanded', String(open)); if (open) $('#task').focus(); };
  menuBtn.onclick = () => setMenu(menu.classList.contains('hidden'));
  $('#menuClose').onclick = () => setMenu(false);
  $('#phase').onclick = () => setMenu(true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !menu.classList.contains('hidden')) setMenu(false); });
  document.addEventListener('mousedown', (e) => { if (!menu.classList.contains('hidden') && !menu.contains(e.target) && e.target !== menuBtn) setMenu(false); });
  window.__setMenu = setMenu;
  $('#newWinBtn').onclick = () => window.api.newWindow();
  // Rename the current session
  const showRename = (on) => { $('#renameRow').classList.toggle('hidden', !on); if (on) { $('#renameInput').value = session ? sessionTitle() : (R.task || ''); $('#renameInput').focus(); $('#renameInput').select(); } };
  $('#renameBtn').onclick = () => showRename($('#renameRow').classList.contains('hidden'));
  $('#deleteBtn').onclick = () => {
    if (!session) { note('This session has nothing saved yet, so there is nothing to delete.', true); return; }
    $('#deleteAsk').textContent = `Delete "${short(sessionTitle(), 40)}"? It disappears from the list on both computers.`;
    $('#deleteRow').classList.remove('hidden');
  };
  $('#deleteNo').onclick = () => $('#deleteRow').classList.add('hidden');
  $('#deleteYes').onclick = () => deleteCurrentSession();
  $('#renameCancel').onclick = () => showRename(false);
  const doRename = async () => {
    const name = $('#renameInput').value.trim();
    if (!session) startNewSession();
    session.name = name;
    showRename(false);
    clearTimeout(saveTimer);
    await window.api.saveSession(snapshot());
    refreshSessionList();
  };
  $('#renameSave').onclick = doRename;
  $('#renameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doRename(); } if (e.key === 'Escape') { e.stopPropagation(); showRename(false); } });
  refreshSessionList();
  $('#relayBtn').onclick = () => { R.manualOff = R.on; setRelay(!R.on); };
  $('#task').addEventListener('change', () => { R.task = $('#task').value.trim(); autosave(); });
  $('#maxTurns').onchange = updateControls;
  $('#settingsBtn').onclick = () => { window.__setMenu(false); openSettings(); };
  $('#settingsForm').addEventListener('submit', submitSettings);
  $('#settings').addEventListener('close', () => setPanesVisible(true));
  // Clicking anywhere in the app's own panels takes keyboard focus back from the site panes
  document.addEventListener('mousedown', () => window.api.hostFocus(), true);
  window.addEventListener('resize', syncPaneBounds);
  setTimeout(syncPaneBounds, 300);
  $('#cancelSettings').onclick = () => $('#settings').close();
  $('#resetFramework').onclick = async () => { const d = await window.api.getDefaults(); $('#sFramework').value = d.framework; };
  $('#exportBtn').onclick = exportTranscript;
  $('#filesBtn').onclick = () => window.api.driveOpen(session ? sessionDriveFolder() : '');
  $('#filesBtn').oncontextmenu = (e) => { e.preventDefault(); window.api.openBackupFiles(); };
  $('#filesBtn').title = "Open this session's folder in Google Drive (right-click: local backup copies)";
  $('#sessionBar').onclick = () => window.__setMenu(true);
  $('#newBtn').onclick = () => { window.__setMenu(false); newSession(); };
  window.api.onRemote(handleRemote);
  $('#sDriveBrowse').addEventListener('click', async () => {
    const f = await window.api.driveBrowse(); if (!f) return;
    const sel = $('#sDrive');
    if (![...sel.options].some((o) => o.value === f)) sel.insertAdjacentHTML('beforeend', `<option value="${esc(f)}">${esc(f)}</option>`);
    sel.value = f;
  });
  $('#qBar').addEventListener('click', () => { if (!liveQuestions().length) return; qOpen = !qOpen; renderQuestions(); });
  $('#modForm').addEventListener('submit', (e) => { e.preventDefault(); const t = $('#modInput').value; $('#modInput').value = ''; if (window.__growMod) window.__growMod(); moderatorSend(t); });
  const mi = $('#modInput');
  const grow = () => {
    mi.style.height = 'auto';
    const lh = parseFloat(getComputedStyle(mi).lineHeight) || 20;
    const pad = parseFloat(getComputedStyle(mi).paddingTop) + parseFloat(getComputedStyle(mi).paddingBottom);
    const max = lh * 10 + pad + 2;
    mi.style.height = Math.min(mi.scrollHeight + 2, max) + 'px';
    mi.style.overflowY = mi.scrollHeight + 2 > max ? 'auto' : 'hidden';
  };
  mi.addEventListener('input', grow);
  window.__growMod = grow;
  mi.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (!e.shiftKey) { e.preventDefault(); $('#modForm').requestSubmit(); setTimeout(grow, 0); return; }
    // Shift+Enter inside a list: continue it ("2. " after "1. ", "- " after "- "); on an empty item, end the list
    const pos = mi.selectionStart, val = mi.value;
    const lineStart = val.lastIndexOf('\n', pos - 1) + 1;
    const line = val.slice(lineStart, pos);
    const num = /^(\s*)(\d+)\.\s(.*)$/.exec(line), bul = /^(\s*)([-*•])\s(.*)$/.exec(line);
    const m = num || bul;
    if (!m) return;
    e.preventDefault();
    if (!m[3].trim()) { mi.setRangeText('', lineStart, pos, 'end'); grow(); return; }
    const next = num ? `${num[1]}${+num[2] + 1}. ` : `${bul[1]}${bul[2]} `;
    mi.setRangeText('\n' + next, pos, mi.selectionEnd, 'end');
    grow();
  });
  $('#debugBtn').onclick = async () => {
    const t = await debugReport();
    await window.api.clipWrite(t);
    const b = $('#debugBtn'); b.textContent = 'Copied: paste it to Claude'; setTimeout(() => (b.textContent = 'Copy debug report'), 2500);
  };
  $('#updateBtn').onclick = applyUpdate;
  $('#doctorBtn').onclick = async () => { const b = $('#doctorBtn'); b.textContent = 'Checking…'; await runDoctor(false); doctor.manual = true; b.textContent = 'Doctor'; openDoctorFull(); };
  $('#version').ondblclick = () => checkUpdate(false);
  setInterval(tick, 1200);
  setInterval(pushStatus, 60000); // heartbeat so STATUS.md shows the app is alive
  myHost = await window.api.host();
  window.api.driveInfo().then((d) => { if (!d.found) note('Google Drive for desktop wasn\'t found, so shared files will save to Documents/Journey Relay. Install Drive for desktop to save them to Drive.', true); });
  updateControls();
  if (settings.auto !== false && !R.blocker && !R.held.length) setTimeout(() => setRelay(true, 'Relay on. Replies from either AI are copied to the other.'), 1500);
  else if (R.blocker || R.held.length) note(`Relay left off: ${R.blocker || `${R.held.length} held message(s) waiting for your decision`}. Ask the moderator what's pending.`, true);
  if (sync.found && sync.applied && sync.from) note(`Settings synced from ${sync.from}.`);
  if (sync.needsSignIn) {
    setPanesVisible(false);
    $('#signin').showModal();
    $('#signinPw').focus();
  }
  $('#signinSkip').onclick = () => $('#signin').close();
  $('#signin').addEventListener('close', () => setPanesVisible(true));
  $('#signinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const r = await window.api.syncSignin($('#signinPw').value);
    if (!r.ok) { $('#signinErr').textContent = r.error; return; }
    Object.assign(settings, await window.api.getSettings());
    $('#signin').close();
    note('Signed in. Your API key is ready on this computer.');
  });
  checkUpdate(true);
  setInterval(() => checkUpdate(true), 30 * 60 * 1000);
}
init();
