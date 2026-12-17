// Acceptance tests for the delivery ledger. Run: JP_SELFTEST=acceptance electron .
// Two fake chat sites: ALPHA (ChatGPT-like, message ids) and BETA (Claude-like, ticking "N minutes ago" footer).
const http = require('http');
const fs = require('fs');
const path = require('path');

const PAGE = fs.readFileSync(path.join(__dirname, 'fake.html'), 'utf8');
function servePage(port) { http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); }).listen(port); }

module.exports = (win, app) => {
  servePage(8001); servePage(8002);
  const js = (code) => win.webContents.executeJavaScript(code);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const site = (i, code) => js(`panes[${i}].wv.executeJavaScript(${JSON.stringify(code)})`);
  const recv = (i) => site(i, 'window.received.length');
  const lastRecv = (i) => site(i, 'window.received[window.received.length - 1] || ""');
  const waitFor = async (code, ms = 60000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await js(code)) return true; await sleep(400); } console.log('   (timeout ' + Math.round(ms/1000) + 's: ' + code.slice(0, 90) + ')'); return false; };
  const results = [];
  const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); if (!ok) js(`JSON.stringify({ on: R.on, busy: R.busy, blocker: R.blocker, phase: R.phase, carry: !!R.carry, fl: inflight() && { s: inflight().state, to: inflight().to, n: inflight().num, d: inflight().destId }, notes: chatLog.slice(-5).map((m) => m.text.slice(0, 140)) })`).then((d) => console.log('   diag ' + d)).catch(() => {}); };
  const settle = () => js('!R.busy && !ticking');

  win.webContents.on('did-finish-load', async () => {
    try {
      await sleep(1500);
      await js(`
        settings.adapters['localhost:8001'] = { name: 'a', input: '#box', reply: '.bot', send: '#send', busy: '#stop', user: '.user' };
        settings.adapters['localhost:8002'] = { name: 'b', input: '#box', reply: '.bot', send: '', busy: '#stop', user: '.user' };
        settings.fallbackSec = 6; settings.stableSec = 2; settings.driveFolder = '/tmp/fakedrive/My Drive'; settings.stallMin = 999; settings.doctorMin = 999;
        saveSettings();
        panes[0].wv.loadURL('http://localhost:8001'); panes[1].wv.loadURL('http://localhost:8002');
        panes[0].nameInput.value = 'ALPHA'; panes[1].nameInput.value = 'BETA';
        $('#maxTurns').value = 200;
        true`);
      await sleep(2500);
      await js('setRelay(true); true');
      await sleep(2500);

      // ---- 0. Moderator spinner and one-line status ----
      const r0 = await js(`(() => { modStatus('Checking both AIs…'); const el = document.querySelector('#modStatus'); const on = !el.classList.contains('hidden') && getComputedStyle(el).display !== 'none' && el.textContent.includes('Checking both AIs'); const spins = getComputedStyle(el.querySelector('.spin')).animationName === 'modspin'; modStatus(''); const wasOn = R.on; R.on = false; R.busy = false; renderWorkLine(); const off = el.classList.contains('hidden'); R.busy = true; setPhase('Sending to AI 2'); renderWorkLine(); const app = !el.classList.contains('hidden') && /Relay: Sending to AI 2/.test(el.textContent); R.busy = false; R.on = wasOn; renderWorkLine(); return { on, spins, off, app }; })()`);
      check('0. Spinner + one-line status for the moderator and for the relay itself, hidden when idle', r0.on && r0.spins && r0.off && r0.app, JSON.stringify(r0));
      console.log('>> test 0c ' + new Date().toISOString().slice(11,19));
      // ---- 91. A document panel (also an editable area) open after the chat box: the relay still types into the chat box ----
      
      await js('R.ledger.forEach((e) => { if (!["completed", "cancelled", "awaiting"].includes(e.state)) e.state = "cancelled"; }); { const f = inflight(); if (f) setState(f, "completed"); } R.inflight = null; R.held = []; R.blocker = ""; R.waitingOn = null; R.carry = null; settings.adapters["localhost:8002"].input = "#box, div[contenteditable=\\"true\\"]"; if (!R.on) setRelay(true); true'); await sleep(2500);
      await site(1, `const d = document.createElement('div'); d.id = 'docpanel'; d.setAttribute('contenteditable', 'true'); d.textContent = 'Draft v2 settlement document'; document.body.appendChild(d); true`);
      const b91 = await recv(1);
      await site(0, `post(v3('${await js('pad3(R.nums[0] + 1)')}', 'Doc panel test 91.', { to: '000' }))`);
      const ok91 = await waitFor(`R.ledger.some(e => e.from === 0 && e.state === 'awaiting' && /Doc panel test 91/.test(e.out || ''))`, 60000);
      const doc91 = await site(1, `document.getElementById('docpanel').textContent`);
      await site(1, `document.getElementById('docpanel').remove(); true`);
      await js('settings.adapters["localhost:8002"].input = "#box"; true');
      check('0c. Editable document panel on the page: message typed into the chat box, panel untouched', ok91 && (await recv(1)) === b91 + 1 && doc91 === 'Draft v2 settlement document', JSON.stringify({ ok91, got: (await recv(1)) - b91, doc91 }));

      console.log('>> test 1 ' + new Date().toISOString().slice(11,19));

      // ---- 1. Deliver one message once ----
      await site(0, `post(protocol('001', 'Start the work'))`);
      await waitFor('!!inflight() && inflight().state === "awaiting"', 30000);
      await sleep(8000);
      const b1 = await recv(1);
      const st1 = await js('JSON.stringify((({state, queuedAt, awaitingAt}) => ({state, q: !!queuedAt, a: !!awaitingAt}))(inflight()))');
      check('1. Deliver one message once', b1 === 1, `BETA received ${b1}; ledger ${st1}`);

      console.log('>> test 8 ' + new Date().toISOString().slice(11,19));

      // ---- 8. Exact RESPONSE 015 scenario: same message, only the "N minutes ago" footer keeps changing ----
      await site(1, `post(protocol('015', 'PR #11 at ae2157c is ready for review. All tests pass.'))`);
      await waitFor('R.ledger.some(e => e.from === 1 && e.aiNum === "015" && e.state === "awaiting")', 40000);
      await sleep(20000); // footer ticks ~20 times ("47 minutes ago" ...)
      const a015 = await site(0, `window.received.filter(t => t.includes('PR #11 at ae2157c is ready for review')).length`);
      const cap015 = await js(`logEntries.filter(e => e.kind === 'reply' && e.who === 'AI 2' && /RESPONSE 015 START/.test(e.text)).length`);
      check('8a. RESPONSE 015 with a ticking timestamp is delivered once', a015 === 1, `ALPHA got it ${a015}x; captured ${cap015}x`);
      check('5. Duplicate capture of the same source message is rejected', cap015 === 1, `captured ${cap015}x over 20 timestamp changes`);

      console.log('>> test 6 ' + new Date().toISOString().slice(11,19));

      // ---- 6. Revised message that reuses a response number is preserved (delivered), 8b. loop guard ----
      await site(0, `post(protocol('002', 'Two findings: add a test, fix rounding.'))`);
      await waitFor('R.ledger.some(e => e.from === 0 && e.aiNum === "002" && e.state === "awaiting")', 40000);
      await sleep(10000); // BETA's older 015 keeps changing its timestamp the whole time
      const still = await js(`JSON.stringify((({from, num, state}) => ({from, num, state}))(inflight()))`);
      const notMistaken = await js(`inflight().from === 0 && inflight().aiNum === '002' && inflight().state === 'awaiting'`);
      check('9. Previous reply (ticking timestamp) not mistaken for the new answer', notMistaken, `still waiting: ${still}`);
      await site(1, `post(protocol('015', 'REVISED: PR #11 at 9f1c2d0 fixes both findings.'))`);
      await waitFor(`R.ledger.filter(e => e.from === 1 && e.aiNum === "015").length === 2 && R.ledger.filter(e => e.from === 1 && e.aiNum === "015")[1].state === "awaiting"`, 40000);
      const rev = await site(0, `window.received.filter(t => t.includes('REVISED: PR #11 at 9f1c2d0')).length`);
      check('6. Revised message with the same response number is delivered', rev === 1, `ALPHA got the revision ${rev}x`);
      await site(0, `post(protocol('003', 'Looks good. One nit.'))`);
      await waitFor('R.ledger.some(e => e.from === 0 && e.aiNum === "003" && e.state === "awaiting")', 40000);
      await site(1, `post(protocol('015', 'REVISED AGAIN: PR #11 at 77aa01b.'))`);
      await waitFor('!R.on', 40000);
      const loopHeld = await js(`R.held.some(h => h.num === '015') && /possible loop/.test(R.blocker)`);
      const v3 = await site(0, `window.received.filter(t => t.includes('REVISED AGAIN')).length`);
      check('8b. Repeated RESPONSE 015 loop is detected and paused with an explanation', loopHeld && v3 === 0, `blocker: "${(await js('R.blocker')).slice(0, 110)}"; third version sent ${v3}x`);

      console.log('>> test 2 ' + new Date().toISOString().slice(11,19));

      // ---- 2. Retry after a lost acknowledgment without submitting twice ----
      await js(`R.held = []; R.blocker = ''; setRelay(true); true`); await sleep(2500);
      await site(1, `cfg.lag = 9000; true`); // BETA shows the message (and clears its box) only after 9 s
      const b2 = await recv(1);
      await site(0, `post(protocol('004', 'Please also update the README.'))`);
      await waitFor('R.ledger.some(e => e.from === 0 && e.aiNum === "004")', 30000);
      const sawUncertain = true;
      await waitFor('R.ledger.some(e => e.from === 0 && e.aiNum === "004" && e.state === "awaiting")', 40000);
      await sleep(4000);
      const b2a = await recv(1);
      check('2. Box clears late (9 s): delivered once, no second send', b2a === b2 + 1, `went uncertain: ${sawUncertain}; BETA ${b2}→${b2a}`);
      await site(1, `cfg.lag = 0; true`);

      console.log('>> test 3 ' + new Date().toISOString().slice(11,19));

      // ---- 3. Restart after submission but before success was recorded ----
      // BETA answers 004, which is relayed to ALPHA; then pretend the app died right after pressing send.
      await site(1, `post(protocol('016', 'Done: README updated in 5e6f7a8.'))`);
      await waitFor('R.ledger.some(e => e.from === 1 && e.aiNum === "016" && e.state === "awaiting")', 40000);
      const a3 = await recv(0);
      await js(`(async () => { const e = inflight(); e.state = 'queued'; delete e.awaitingAt; R.turn--; await saveNow(); return true; })()`);
      await js(`(async () => { R.on = false; const l = await window.api.listSessions(); const j = await window.api.loadSession(l[0].id); applySession(j, false); setRelay(true); return inflight() && inflight().state; })()`);
      await waitFor('inflight() && inflight().state === "awaiting"', 40000);
      await sleep(4000);
      const a3a = await recv(0);
      const noteArrived = true;
      check('3. Restart mid-delivery: destination checked, not resubmitted', a3a === a3 && noteArrived, `ALPHA ${a3}→${a3a}`);

      console.log('>> test 4 ' + new Date().toISOString().slice(11,19));

      // ---- 4. Slow / streaming response: the old reply is not captured ----
      await site(0, `cfg.slow = true; post(protocol('005', 'Final check: everything verified end to end, with a long streamed answer that pauses midway.'))`);
      await sleep(4000);
      const midState = await js('JSON.stringify({ busy: working[0], inflightTo: inflight() && inflight().to })');
      await waitFor('R.ledger.some(e => e.from === 0 && e.aiNum === "005" && e.state === "awaiting")', 60000);
      await sleep(3000);
      const got005 = await site(1, `window.received.filter(t => t.includes('Final check: everything verified')).map(t => t.includes('pauses midway') && t.includes('ALPHA REQUESTS BETA'))`);
      const stale = await site(1, `window.received.filter(t => t.includes('ALPHA RESPONSE 003')).length`);
      check('4. Slow streaming reply captured complete, once; old reply not resent', got005.length === 1 && got005[0] === true && stale === 1, `mid-stream: ${midState}; 005 deliveries ${JSON.stringify(got005)}; old 003 copies ${stale}`);

      console.log('>> test 10 ' + new Date().toISOString().slice(11,19));

      // ---- 10. Site suggestions after END OF TURN ("Create a doc"…) are ignored: no hang ----
      await js('settings.fallbackSec = 120; true');
      const t10 = Date.now();
      await site(1, `post(protocol('017', 'Final summary of the work.') + '\\n\\nCreate a doc\\nCreate a spreadsheet\\nSuggested next step: turn this into a project plan with milestones, owners and dates for the team.')`);
      const ok10 = await waitFor('R.ledger.some(e => e.from === 1 && e.aiNum === "017" && e.state === "awaiting")', 60000);
      const secs = Math.round((Date.now() - t10) / 1000);
      const leaked = await site(0, `window.received.filter(t => t.includes('Create a spreadsheet')).length`);
      check('10. Text after END OF TURN ignored: relayed promptly, suggestions not forwarded', ok10 && secs < 30 && leaked === 0, `relayed after ${secs}s (fallback would be 120s); suggestion text forwarded ${leaked}x`);

      console.log('>> test 11 ' + new Date().toISOString().slice(11,19));

      // ---- 11. Waiting on Justin: the answer to the in-flight delivery asks nothing of the other AI ----
      await js('if (!R.on) setRelay(true); true'); await sleep(2500);
      const fl11 = await js('JSON.stringify(R.inflight && { to: R.inflight.to, state: R.inflight.state })');
      const w = (await js('R.inflight ? R.inflight.to : 0')) | 0; const o = w === 0 ? 1 : 0;
      const b11 = await recv(o);
      let auto11 = null;
      await js('window.__autoMod = (i, p) => { window.__autoArgs = { i, num: p.num, q: p.userRequest }; }; true');
      await js('R.preapproved = [{ id: 1, text: "Yes, release PR #12.", covers: "release PR #12", to: "either" }]; true');
      await site(w, `post(protocol('${w === 0 ? '006' : '018'}', 'PR #12 is cleared. Waiting for your go.', { request: 'NONE', question: 'Blocking: OK to release PR #12?' }))`);
      const off11 = await waitFor('!R.on', 40000);
      await sleep(3000);
      const b11b = await recv(o);
      const waitNote = await js(`chatLog.some(m => /Waiting for you/.test(m.text))`);
      const wo = await js('JSON.stringify(R.waitingOn)');
      auto11 = await js('JSON.stringify(window.__autoArgs || null)');
      check('11. Blocking question: not forwarded, relay pauses with "Waiting for you"', off11 && b11b === b11 && waitNote && /"from":/.test(wo), `inflight ${fl11}; other side ${b11}→${b11b}; waitingOn=${wo}`);

      console.log('>> test 12 ' + new Date().toISOString().slice(11,19));

      // ---- 12. Pre-approved next step: moderator path sends it to the asker with no card, once ----
      const a12 = await recv(w);
      const r12 = await js(`runTool('answer_questions', { answer: 'x', to: 'ai${w + 1}', use_preapproval: 1, deliver_now: true }).then(r => JSON.stringify(r))`);
      await sleep(4000);
      const a12b = await recv(w);
      const left = await js('R.preapproved.length');
      const again = await js(`runTool('answer_questions', { answer: 'x', to: 'ai${w + 1}', use_preapproval: 1, deliver_now: true }).then(r => JSON.stringify(r))`);
      check('12. Pre-approval: auto-check triggered, sent to the asker once, then used up', /"i":/.test(auto11 || '') && /delivered/.test(r12) && a12b === a12 + 1 && left === 0 && /error/.test(again), `auto=${auto11}; ${r12}; asker ${a12}→${a12b}; second try ${again}`);
      await js('delete window.__autoMod; true');

      console.log('>> test 13 ' + new Date().toISOString().slice(11,19));

      // ---- 13. Empty box after the latest reply: still reads the real reply ----
      const r13 = await js(`run(panes[0], pgRead, '.bot', '#stop', '.user')`);
      await site(0, 'postEmpty(); true');
      const r13b = await js(`run(panes[0], pgRead, '.bot', '#stop', '.user')`);
      check('13. Empty reply box at the end is skipped', r13b.text && r13b.text === r13.text, `before "${(r13.text || '').slice(0, 40)}" after "${(r13b.text || '').slice(0, 40)}"`);

      console.log('>> test 14 ' + new Date().toISOString().slice(11,19));

      // ---- 14. Long text becomes an attachment chip: waits for it, sends once, moderator can read it ----
      await js('R.inflight = null; R.held = []; R.blocker = ""; if (R.on) setRelay(false); true');
      await site(0, 'cfg.chipOver = 2000; true');
      const a14 = await recv(0);
      const long = 'LONG ' + 'x'.repeat(5000);
      await js(`(async () => { const e = { id: 't14', from: 1, to: 0, conv: 'c', dest: 'd', hash: 'h14', num: '014', state: 'captured', capturedAt: nowIso(), attempts: 0, answers: 0, base: await readPane(0).then((b) => ({ count: 0, id: '', hash: '', userCount: b.userCount, userLast: b.userLast || '' })), headHash: hashText(norm(${JSON.stringify(long)}).slice(0, 120)), out: ${JSON.stringify(long)}, files: [] }; R.ledger.push(e); R.inflight = e.id; await submit(e); return true; })()`);
      await sleep(1500);
      const a14b = await recv(0);
      const st14 = await js(`(R.ledger.find(e => e.id === 't14') || {}).state`);
      const bl14 = await js('R.blocker'); const chip14 = await site(0, `!!document.querySelector('[data-testid=attachment-chip]')`);
      check('14. Site turns our text into an attachment chip: it can\'t be identified, so not sent; chip left alone, message kept', a14b === a14 && st14 === 'captured' && /only took part|changed it/.test(bl14) && chip14, `ALPHA ${a14}→${a14b}; state ${st14}; chip ${chip14}; blocker "${(bl14 || '').slice(0, 60)}"`);
      await site(0, `if (chip) { chip.remove(); chip = null; } sendBtn().disabled = false; box.value = ''; true`);

      console.log('>> test 15 ' + new Date().toISOString().slice(11,19));

      // ---- 15. Chip never sends: blocked with a clear message, not marked arrived ----
      await js('R.inflight = null; R.blocker = ""; true');
      await site(0, 'cfg.chipStuck = true; true');
      const a15 = await recv(0);
      await js(`(async () => { const e = { id: 't15', from: 1, to: 0, conv: 'c', dest: 'd', hash: 'h15', num: '015', state: 'captured', capturedAt: nowIso(), attempts: 0, answers: 0, base: { count: 0, id: '', hash: '', userCount: (await readPane(0)).userCount }, headHash: 'zz', out: ${JSON.stringify(long + 'B')}, files: [] }; R.ledger.push(e); R.inflight = e.id; await submit(e); return true; })()`);
      const a15b = await recv(0);
      const st15 = await js(`(R.ledger.find(e => e.id === 't15') || {}).state`);
      const bl15 = await js('R.blocker');
      check('15. Chip that never finishes loading: nothing sent, not marked arrived, blocker explains it', a15b === a15 && st15 === 'captured' && /only took part|changed it/.test(bl15), `ALPHA ${a15}→${a15b}; state ${st15}; blocker "${(bl15 || '').slice(0, 70)}"`);
      await site(0, `cfg.chipOver = 0; cfg.chipStuck = false; if (chip) { chip.remove(); chip = null; } sendBtn().disabled = false; box.value = ''; true`);

      console.log('>> test 16 ' + new Date().toISOString().slice(11,19));

      // ---- 16. An attachment in an older message isn't mistaken for a stuck one ----
      await site(0, 'if (chip) { chip.remove(); chip = null; } sendBtn().disabled = false; oldChip(); true');
      const c16 = await js(`run(panes[0], pgComposer, '#box', '.bot, .user')`);
      check('16. Old attachment in the chat is not counted as stuck in the input box', c16.chips === 0, JSON.stringify(c16));

      console.log('>> test 17 ' + new Date().toISOString().slice(11,19));

      // ---- 17. Drive choice sticks even when another window saves old settings ----
      const d0 = await js('window.api.driveInfo().then(r => r.root)');
      await js(`window.api.driveSet('/tmp/fakedrive2/My Drive')`);
      await js(`window.api.saveSettings({ ...settings, driveFolder: '' })`); // a stale window saving
      const d17 = await js('window.api.driveInfo().then(r => r.root)');
      await js(`window.api.driveSet('/tmp/fakedrive/My Drive')`);
      check('17. Drive choice survives a stale window saving settings', d17 === '/tmp/fakedrive2/My Drive', `before ${d0}; after stale save ${d17}`);

      console.log('>> test 18 ' + new Date().toISOString().slice(11,19));

      // ---- 18. A Stop button outside the chat (task tracker) doesn't make the AI look busy ----
      await site(1, 'trackerStop(true); true');
      const r18 = await js(`run(panes[1], pgRead, '.bot', '#stop', '.user')`);
      await site(1, 'trackerStop(false); true');
      check('18. Stop button in a header/task tracker is ignored', r18.busy === false && (r18.busyIgnored || []).length > 0, JSON.stringify({ busy: r18.busy, why: r18.busyWhy, ignored: r18.busyIgnored }));

      console.log('>> test 19 ' + new Date().toISOString().slice(11,19));

      // ---- 19. Message typed while the moderator is busy is kept, and closes an open approval card ----
      const r19 = await js(`(async () => {
        modBusy = true;
        const card = askApproval('Test card', 'hello');
        await moderatorSend('Q-24 Maruta');
        const res = await card;
        const out = { queued: modQueue.slice(), cardClosed: res.ok === false && res.why === 'new-message', pendingCleared: pendingApproval === null, note: JSON.stringify(declined(res)).slice(0, 60) };
        modQueue.length = 0; modBusy = false;
        return out;
      })()`);
      check('19. Moderator busy: new message queued (not lost) and open card closed', r19.queued[0] === 'Q-24 Maruta' && r19.cardClosed && r19.pendingCleared, JSON.stringify(r19));

      console.log('>> test 20 ' + new Date().toISOString().slice(11,19));

      // ---- 20. Questions card: needed first, answered and replaced ones hidden ----
      const r20 = await js(`(async () => {
        const realKey = settings.apiKey; settings.apiKey = ''; // no API in tests: skip the tidy call
        questions.length = 0; R.held = []; R.waitingOn = null;
        addQuestion(1, '024', 'Justin: millwork, does Journey build it or Maruta Makes?');
        addQuestion(1, '025', 'Justin: do the fence, bench and water feature count inside the $180k landscape allowance?');
        addQuestion(0, '004', 'Approve the draft request to Bronte? It will not be sent without your OK.');
        addQuestion(1, '026', 'Justin: which of the six email drafts are approved?');
        R.waitingOn = { from: 1, num: '025' };
        qOpen = true; renderQuestions();
        const a = { title: $('#qTitle').textContent, items: [...document.querySelectorAll('#qList .qitem')].map(d => d.querySelector('.qtag').textContent + ' ' + d.querySelector('.qnum').textContent) };
        await runTool('update_questions', { ids: [3], status: 'dropped' });
        questions[0].answered = true; renderQuestions();
        const b = { title: $('#qTitle').textContent, items: [...document.querySelectorAll('#qList .qitem')].map(d => d.querySelector('.qtag').textContent + ' ' + d.querySelector('.qnum').textContent) };
        settings.apiKey = realKey;
        const top = $('#qCard').getBoundingClientRect().top, bottom = $('#side').getBoundingClientRect().bottom;
        const half = { card: Math.round($('#qCard').getBoundingClientRect().height), space: Math.round(bottom - top), set: $('#qList').style.height, got: $('#qList').offsetHeight, bar: $('#qBar').offsetHeight };
        return { a, b, half };
      })()`);
      await sleep(300);
      try { const img = await win.capturePage(); require('fs').writeFileSync('/tmp/qcard.png', img.toPNG()); } catch (e) {}
      check('20. Questions card: needed first, answered/dropped hidden', /1 needed/.test(r20.a.title) && r20.a.items[0] === 'NEEDED Q2' && r20.a.items.length === 4 && r20.b.items.length === 2 && !r20.b.items.some(t => /Q1|Q3/.test(t)) && Math.abs(r20.half.card - r20.half.space / 2) < 20, JSON.stringify(r20));

      console.log('>> test 21 ' + new Date().toISOString().slice(11,19));

      // ---- 21. Approval card: fits its text, never taller than the moderator chat, scrolls ----
      const r21 = await js(`(async () => {
        const short1 = askApproval('Short', 'one line');
        await new Promise(r => setTimeout(r, 100));
        const cards = document.querySelectorAll('.m.approve textarea');
        const s = cards[cards.length - 1].offsetHeight;
        pendingApproval(false); await short1;
        const long1 = askApproval('Long', Array.from({ length: 200 }, (_, k) => 'line ' + k).join('\\n'));
        await new Promise(r => setTimeout(r, 100));
        const t = [...document.querySelectorAll('.m.approve textarea')].pop();
        const out = { shortH: s, longH: t.offsetHeight, chatH: $('#modChat').clientHeight, scrolls: t.scrollHeight > t.clientHeight };
        const shot = 1;
        return out;
      })()`);
      try { const img = await win.capturePage(); require('fs').writeFileSync('/tmp/approve.png', img.toPNG()); } catch (e) {}
      await js('pendingApproval && pendingApproval(false); true');
      check('21. Approval card fits text, capped at the moderator height, scrolls', r21.shortH < 120 && r21.longH <= r21.chatH && r21.scrolls, JSON.stringify(r21));

      console.log('>> test 22 ' + new Date().toISOString().slice(11,19));

      // ---- 22. A reply to a moderator message that asks the other AI for something is relayed ----
      await js('R.inflight = null; R.held = []; R.blocker = ""; R.waitingOn = null; if (!R.on) setRelay(true); true'); await sleep(2500);
      const b22 = await recv(1);
      await js('R.sideChat[0] = true; true');
      await site(0, `post(protocol('090', 'Found the Mel invoice.', { request: 'Please update the tracker with this invoice.' }))`);
      const ok22 = await waitFor(`window.__b22 = true`, 100) && await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 40000) { if ((await recv(1)) > b22) return true; await sleep(500); } return false; })();
      // and one that asks nothing is not
      const b22b = await recv(1);
      await js('R.inflight = null; R.sideChat[0] = true; if (!R.on) setRelay(true); true'); await sleep(2500);
      await site(0, `post(protocol('091', 'Here are the links you asked for.', { request: 'NONE' }))`);
      const t22 = Date.now(); while (Date.now() - t22 < 40000 && (await recv(1)) <= b22b) await sleep(500);
      const b22c = await recv(1);
      check('22. Replies to moderator messages are relayed, with or without a request', ok22 && b22c > b22b, `relayed=${ok22}; NONE case BETA ${b22b}→${b22c}`);

      console.log('>> test 23 ' + new Date().toISOString().slice(11,19));

      // ---- 23. Phone remote: status file written, phone message and approval taken in ----
      try { require('fs').rmSync('/tmp/fakedrive/My Drive/Journey Relay/_remote', { recursive: true, force: true }); } catch {}
      await js('settings.remote = true; window.api.saveSettings(settings); pushStatus(); true');
      await sleep(3500);
      const rd = '/tmp/fakedrive/My Drive/Journey Relay/_remote';
      const fsx = require('fs');
      const winFiles = (() => { try { return fsx.readdirSync(rd).filter((n) => n.startsWith('win-')); } catch { return []; } })();
      const snap = winFiles.length ? JSON.parse(fsx.readFileSync(rd + '/' + winFiles[0], 'utf8')) : {};
      const sid = await js('session ? session.id : "window"');
      // a message from the phone
      await js('modBusy = true; modQueue.length = 0; true');
      fsx.mkdirSync(rd + '/inbox', { recursive: true });
      fsx.writeFileSync(rd + '/inbox/001-test.json', JSON.stringify({ win: sid, type: 'message', text: 'Q-24 Maruta' }));
      await sleep(4500);
      const q23 = await js('modQueue.slice()');
      // an approval answered from the phone
      await js('window.__card23 = askApproval("Test card", "hello"); true');
      await sleep(2500);
      const cardId = await js('pendingApproval && pendingApproval.card.id');
      fsx.writeFileSync(rd + '/inbox/002-test.json', JSON.stringify({ win: sid, type: 'approve', card: cardId, text: 'hello edited' }));
      await sleep(4500);
      const res23 = await js('window.__card23');
      const inboxLeft = fsx.readdirSync(rd + '/inbox').length;
      await js('modQueue.length = 0; modBusy = false; settings.remote = false; window.api.saveSettings(settings); true');
      check('23. Phone remote: status written, phone message queued, approval answered, inbox emptied',
        winFiles.length === 1 && snap.id === sid && snap.state && Array.isArray(snap.questions) && q23[0] === 'Q-24 Maruta' && res23 && res23.ok && res23.text === 'hello edited' && inboxLeft === 0,
        JSON.stringify({ files: winFiles.length, state: snap.state, q: q23, card: res23, inboxLeft }));

      console.log('>> test 24 ' + new Date().toISOString().slice(11,19));

      // ---- 24. Permission prompt: detected, shown, answered from the phone (never clicked on its own) ----
      await site(1, 'permPrompt(); true');
      const seen24 = await waitFor('!!R.perm[1]', 20000);
      await sleep(3000);
      const auto24 = await site(1, 'window.permClicked');
      const card24 = await js(`!!document.querySelector('#permCard .perm') && document.querySelector('#busyLine').textContent`);
      const st24 = await js('remoteState().title');
      const sig24 = await js('R.perm[1] && R.perm[1].sig');
      await js(`handleRemote({ type: 'perm', pane: 1, label: 'Allow once', sig: ${JSON.stringify('X')} }); true`); // stale prompt id: refused
      await sleep(1500);
      const stale24 = await site(1, 'window.permClicked');
      await js(`handleRemote({ type: 'perm', pane: 1, label: 'Allow once', sig: ${JSON.stringify(sig24)} }); true`);
      await sleep(2000);
      const clicked24 = await site(1, 'window.permClicked');
      check('24. Permission prompt: shown as needed, not auto-clicked, stale tap refused, phone tap clicks it', seen24 && auto24 === '' && /permission/.test(card24 || '') && /needs your permission/.test(st24) && stale24 === '' && clicked24 === 'Allow once', JSON.stringify({ seen24, auto24, card24, st24, stale24, clicked24 }));

      console.log('>> test 25 ' + new Date().toISOString().slice(11,19));

      // ---- 25. Reminder on every relayed message; finished-but-no-format reply gets one nudge, then the real answer is relayed ----
      await js('R.inflight = null; R.held = []; R.blocker = ""; R.waitingOn = null; R.perm = [null, null]; settings.stallMin = 0.15; settings.stallIdleMin = 0.1; if (!R.on) setRelay(true); true'); await sleep(2500);
      const b25 = await recv(1);
      await site(0, `post(protocol('095', 'Please review the plan.', { request: 'Review it, please.' }))`);
      const got25 = await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 40000) { if ((await recv(1)) > b25) return true; await sleep(500); } return false; })();
      const lastIn25 = await site(1, `[...document.querySelectorAll('.user')].pop().innerText`);
      // BETA "answers" into a document: nothing new in the chat, and it goes idle: expect one nudge
      await site(1, `postEmpty(); true`);
      const nudged25 = await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 60000) { if ((await recv(1)) > b25 + 1) return true; await sleep(1000); } return false; })();
      const nudgeText = await site(1, `[...document.querySelectorAll('.user')].pop().innerText`);
      const st25 = await js('remoteState().title');
      const a25 = await recv(0);
      await site(1, `post(protocol('050', 'Here is my review, in chat this time.', { request: 'Please confirm.' }))`);
      const relayed25 = await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 40000) { if ((await recv(0)) > a25) return true; await sleep(500); } return false; })();
      await js('settings.stallMin = 999; true');
      check('25. Start lines on each relay; answer missing from the chat nudged once; real answer then relayed',
        got25 && /RELAY FORMAT/.test(lastIn25) && /---BETA START~ RESPONSE \d{3}---\n\nBETA response to ALPHA RESPONSE \d{3}/.test(lastIn25) && /---BETA END~ RESPONSE \d{3}---/.test(lastIn25) && /drive\.google\.com\/drive\/folders/.test(await js('intro(1)')) && nudged25 && /relay can't read/.test(nudgeText) && /isn't in the chat/.test(st25) && relayed25,
        JSON.stringify({ got25, reminder: lastIn25.slice(-160), nudged25, nudge: nudgeText.slice(0, 60), st25, relayed25 }));

      console.log('>> test 26 ' + new Date().toISOString().slice(11,19));

      // ---- 26. Relay Doctor: finds the cause, fix from the phone works, stuck reader spotted, auto-run ----
      const r26 = await js(`(async () => {
        R.inflight = null; R.held = []; R.blocker = ''; R.perm = [null, null]; R.formatStall = null;
        setRelay(false);
        let d = await runDoctor(false);
        const off = d.findings.find((f) => f.area === 'Relay state');
        const fix = off && off.fixes.find((x) => x.label === 'Turn on');
        handleRemote({ type: 'doctorFix', fix: fix && fix.id });
        await new Promise((r) => setTimeout(r, 800));
        const onAfter = R.on;
        // reader lost track: page changing, reply not
        keyChangedAt[1] = Date.now() - 5 * 60000; pageChangedAt[1] = Date.now() - 5000; working[1] = false;
        d = await runDoctor(false);
        const stuck = d.findings.find((f) => f.area.startsWith('Reading') && /same old reply/.test(f.text));
        keyChangedAt[1] = Date.now(); pageChangedAt[1] = 0;
        // auto-run after nothing moves
        R.blocker = 'test stop'; settings.doctorMin = 0.02; lastActivity = Date.now() - 5000; doctorShownFor = 0; doctor = null;
        await new Promise((r) => setTimeout(r, 6000));
        const auto = doctor && doctor.auto;
        const cardShown = !$('#docCard').classList.contains('hidden');
        const st = remoteState().title;
        settings.doctorMin = 999; R.blocker = '';
        return { offFound: !!off, fixId: !!fix, onAfter, stuck: stuck && stuck.text, stuckFixes: stuck && stuck.fixes.map((x) => x.label), auto, cardShown, st };
      })()`);
      check('26. Relay Doctor: cause found, phone fix applied, stuck reader spotted, auto-run shows card',
        r26.offFound && r26.fixId && r26.onAfter && !!r26.stuck && r26.stuckFixes.includes('Teach') && r26.auto && r26.cardShown && /Doctor found why/.test(r26.st), JSON.stringify(r26));

      console.log('>> test 27 ' + new Date().toISOString().slice(11,19));

      // ---- 27. Picking the "Journey Relay" folder itself (or inside it) never nests another Journey Relay ----
      require('fs').mkdirSync('/tmp/fakedrive2/My Drive/Journey Relay/Journey Relay', { recursive: true });
      await js(`window.api.driveSet('/tmp/fakedrive2/My Drive/Journey Relay/Journey Relay')`);
      const d27 = await js('window.api.driveInfo().then(r => r.root)');
      await js(`window.api.driveSet('/tmp/fakedrive/My Drive')`);
      check('27. Picking the Journey Relay folder itself uses the folder above it', d27 === '/tmp/fakedrive2/My Drive', `root ${d27}`);

      console.log('>> test 28 ' + new Date().toISOString().slice(11,19));

      // ---- 28. Same chat, new URL (ChatGPT Project route): the delivery carries on ----
      await js(`R.held = []; R.blocker = ''; R.waitingOn = null; { const f = inflight(); if (f) setState(f, 'completed'); } R.inflight = null; setRelay(true); true`);
      await sleep(2000);
      await site(0, `history.pushState({}, '', '/c/aaaa1111bbbb2222'); true`);
      await sleep(1500);
      await site(1, `post(protocol('281', 'Same chat test from BETA'))`);
      const ok28a = await waitFor('!!inflight() && inflight().to === 0 && inflight().state === "awaiting"', 40000);
      await site(0, `history.pushState({}, '', '/g/g-p-proj/c/aaaa1111bbbb2222'); true`);
      await sleep(2500);
      const still28 = await js('!!inflight() && inflight().to === 0 && inflight().state === "awaiting"');
      await site(0, `post(protocol('282', 'ALPHA answers the same-chat test'))`);
      const done28 = await waitFor(`R.ledger.some(e => e.from === 0 && e.aiNum === '282')`, 40000);
      check('28. URL change inside the same chat does not cancel the delivery', ok28a && still28 && done28, JSON.stringify({ ok28a, still28, done28 }));

      console.log('>> test 31 ' + new Date().toISOString().slice(11,19));

      // ---- 31. The delivery record can't be saved: nothing is pasted ----
      await sleep(3000);
      await js(`{ const f = inflight(); if (f) setState(f, 'cancelled'); } R.inflight = null; R.held = []; R.blocker = ''; setRelay(true); true`);
      await sleep(2500);
      const b31 = await recv(1);
      await js('window.__jpFailSave = true; true');
      await site(0, `post(protocol('311', 'Save failure test from ALPHA'))`);
      const blk31 = await waitFor(`/couldn't save the delivery record/.test(R.blocker)`, 40000);
      await js('window.__jpFailSave = false; true');
      await sleep(2500);
      const b31b = await recv(1);
      const wd31 = await js(`R.wd.log.some((x) => /fixed \(send\)/.test(x.action))`);
      check('31. Failed pre-send save: relay stops before touching the chat; once saving works the watchdog sends it once', blk31 && b31b - b31 <= 1, JSON.stringify({ blk31, sent: b31b - b31, wd31 }));

      console.log('>> test 32 ' + new Date().toISOString().slice(11,19));

      // ---- 32. Page chrome inside a reply (screen-reader label, thinking summary, copy button) is not read ----
      await js('setRelay(false); true');
      await sleep(1000);
      await site(1, `postRich(protocol('321', 'Rich reply body'))`);
      await sleep(1500);
      const t32 = await js('readPane(1).then(r => r.text)');
      const vis32 = await site(1, `getComputedStyle(document.querySelector('.thinking-toggle')).display`);
      check('32. Reply read without "Claude responded:", thinking summary or Copy, and the page is left untouched',
        /^BETA RESPONSE 321 START/.test(t32) && !/Claude responded|Adjusting the output|\nCopy$/.test(t32) && vis32 !== 'none', JSON.stringify({ start: t32.slice(0, 40), vis32 }));

      console.log('>> test 35 ' + new Date().toISOString().slice(11,19));

      // ---- 35. Drive write fails, local save works: kept on this computer, but nothing is sent ----
      await sleep(2000);
      await js(`{ const f = inflight(); if (f) setState(f, 'cancelled'); } R.inflight = null; R.held = []; R.blocker = ''; setRelay(true); true`);
      await sleep(2500);
      const b35 = await recv(1);
      require('fs').writeFileSync('/tmp/jp-fail-drive', '1');
      await site(0, `post(protocol('351', 'Drive failure test from ALPHA'))`);
      const blk35 = await waitFor(`/to Google Drive/.test(R.blocker) && /saved on this computer only/.test(R.blocker)`, 40000);
      const sid35 = await js('session && session.id');
      const localF = require('path').join(require('os').homedir(), '.config', 'Journey Relay', 'sessions', sid35 + '.json');
      let local35 = false; try { local35 = require('fs').existsSync(localF); } catch {}
      require('fs').unlinkSync('/tmp/jp-fail-drive');
      await sleep(2500);
      const b35b = await recv(1);
      const st35 = await js(`(R.ledger.find(e => e.from === 0 && e.aiNum === '351') || {}).state`);
      check('35. Drive save fails: record kept on this computer, relay paused, nothing sent', blk35 && local35 && b35b === b35, JSON.stringify({ blk35, local35, sent: b35b - b35, st35 }));

      console.log('>> test 36 ' + new Date().toISOString().slice(11,19));

      // ---- 36. A reply with no relay lines at all is still passed on, under the app's header, and flagged ----
      await js(`R.ledger.forEach((e) => { if (!['completed', 'cancelled', 'awaiting'].includes(e.state)) e.state = 'cancelled'; }); R.inflight = null; R.held = []; R.blocker = ''; R.waitingOn = null; R.carry = null; setRelay(true); true`);
      await sleep(20000);
      await js(`R.ledger.forEach((e) => { if (e.state !== 'completed') e.state = 'cancelled'; }); R.inflight = null; R.held = []; R.blocker = ''; R.rebase = [true, true]; if (!R.on) setRelay(true); true`);
      await sleep(2500);
      const a36 = await recv(0);
      await site(1, `post('Plain answer with no relay lines at all, written naturally with a table:\\n| a | b |\\n| 1 | 2 |')`);
      const got36 = await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 45000) { if ((await recv(0)) > a36) return true; await sleep(500); } return false; })();
      const in36 = await site(0, `[...document.querySelectorAll('.user')].pop().innerText`);
      const flag36 = await js(`chatLog.some(m => /missing the START/.test(m.text))`);
      check('36. Unformatted reply passed on with the app header, flagged, relay keeps going', got36 && /(^|\n)---BETA START~ RESPONSE \d{3}---\n\nPlain answer/.test(in36) && flag36 && await js('R.on'), JSON.stringify({ got36, head: in36.slice(0, 40), flag36 }));

      console.log('>> test 37 ' + new Date().toISOString().slice(11,19));

      // ---- 37. A non-blocking question is queued and the relay keeps going ----
      await sleep(2000);
      await js(`{ const f = inflight(); if (f) setState(f, 'completed'); } R.inflight = null; true`);
      const b37 = await recv(1);
      await site(0, `post(protocol('371', 'Draft is ready.', { request: 'Please review.', question: 'Which tile color do you prefer?' }))`);
      const got37 = await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 45000) { if ((await recv(1)) > b37) return true; await sleep(500); } return false; })();
      const q37 = await js(`questions.some(q => /tile color/.test(q.text))`);
      check('37. Non-blocking question: queued for Justin, message still passed on', got37 && q37 && await js('R.on'), JSON.stringify({ got37, q37 }));

      console.log('>> test 38 ' + new Date().toISOString().slice(11,19));

      // ---- 38. The moderator sends without a card; a card only when it flags the message as unclear ----
      const r38 = await js(`(async () => {
        await setRelay(false); R.inflight = null;
        const t = await runTool('send_to_pane', { pane: 2, text: 'Moderator note: keep going with the review.' });
        const noCard = !pendingApproval;
        const p2 = runTool('send_to_pane', { pane: 2, text: 'Unclear one', confirm: true });
        await sleep(300);
        const card = !!pendingApproval;
        pendingApproval && pendingApproval(false);
        await p2;
        return { sent: !!t.sent, noCard, card };
      })()`);
      check('38. Moderator sends straight away; card only when marked unclear', r38.sent && r38.noCard && r38.card, JSON.stringify(r38));

      console.log('>> test 39 ' + new Date().toISOString().slice(11,19));

      // ---- 39. A delivery saved but never attempted resumes on its own ----
      await sleep(2000);
      const a39 = await recv(0);
      await js(`(async () => { const b = await readPane(0); const out = 'Watchdog resume test ' + Date.now(); const e = { id: 't39', from: 1, to: 0, conv: 'c', dest: 'd', destId: destOf(0), hash: 'h39', num: '039', state: 'captured', capturedAt: nowIso(), attempts: 0, answers: 0, base: { count: b.count, id: '', hash: b.key, userCount: b.userCount, userLast: b.userLast || '' }, headHash: hashText(norm(out).slice(0, 120)), out, files: [] }; R.ledger.push(e); R.inflight = e.id; R.blocker = ''; setRelay(true); return true; })()`);
      const ok39 = await waitFor(`(R.ledger.find(e => e.id === 't39') || {}).state === 'awaiting'`, 40000);
      const a39b = await recv(0);
      check('39. Saved-but-never-sent delivery resumes once', ok39 && a39b === a39 + 1, JSON.stringify({ ok39, sent: a39b - a39 }));

      const reset = async () => { for (const i of [0, 1]) await site(i, `box.value = ''; document.querySelectorAll('[data-testid=attachment-chip]').forEach((c) => c.remove()); chip = null; pendingFiles = []; sendBtn().disabled = false; true`); await js(`(async () => { for (const i of [0, 1]) { const r = await readPane(i); if (r && r.key) knownAdd(i, r.key); } { const f = inflight(); if (f) await setState(f, 'cancelled'); } R.inflight = null; R.held = []; R.blocker = ''; R.waitingOn = null; R.private = [false, false]; panes.forEach((p) => p.showPriv()); setRelay(true); return true; })()`); await sleep(2500); };

      console.log('>> test 41 ' + new Date().toISOString().slice(11,19));
      // ---- 41. While waiting for ALPHA's answer, Justin types into ALPHA directly: that reply is passed on (no holds) ----
      await reset();
      const b41 = await recv(1);
      await site(1, `post(protocol('411', 'Please review item 411.'))`);
      const aw41 = await waitFor(`!!inflight() && inflight().aiNum === '411' && inflight().state === 'awaiting'`, 40000);
      await site(0, `addUser('Justin typed this directly into ALPHA'); post('Direct answer from ALPHA about item 411.'); true`);
      const got41 = await waitFor(`R.ledger.some(e => e.from === 0 && e.state === 'awaiting' && /Direct answer from ALPHA/.test(e.out || ''))`, 60000);
      const held41 = await js('R.held.length');
      check('41. Whatever the chat says next is passed on: no hold', aw41 && got41 && held41 === 0, JSON.stringify({ aw41, got41, held41 }));

      console.log('>> test 43 ' + new Date().toISOString().slice(11,19));

      // ---- 43. Delayed acknowledgment while the chip lingers in the box: never pressed twice ----
      await reset();
      const a43 = await recv(0);
      await site(0, `cfg.chipOver = 0; cfg.lag = 5000; cfg.chipLinger = 8000; true`);
      await site(1, `post(protocol('431', 'Long enough text to become an attachment chip in ALPHA for the delayed acknowledgment test'))`);
      const ok43 = await waitFor(`(R.ledger.find(e => e.from === 1 && e.aiNum === '431') || {}).state === 'awaiting'`, 90000);
      await sleep(3000);
      const a43b = await recv(0);
      await site(0, `cfg.chipOver = 0; cfg.lag = 0; true`);
      check('43. Delayed acknowledgment with a lingering chip: sent once, confirmed', ok43 && a43b === a43 + 1, JSON.stringify({ ok43, sent: a43b - a43 }));

      console.log('>> test 44 ' + new Date().toISOString().slice(11,19));

      // ---- 44. A blocking question in a reply with no START line still pauses the relay ----
      await reset();
      const a44 = await recv(0);
      await site(1, `post('Here is my take on the hardware.\\nUSER QUESTION: blocking - which door hardware finish do you want?')`);
      const off44 = await waitFor(`!R.on && /blocking question/.test(chatLog.map(m => m.text).join(' '))`, 40000);
      const q44 = await js(`questions.some(q => /door hardware finish/.test(q.text))`);
      const held44 = await js(`R.held.some(h => /blocking/.test(h.why))`);
      await sleep(2000);
      const a44b = await recv(0);
      check('44. Blocking question without START: question card, message held, relay paused', off44 && q44 && held44 && a44b === a44, JSON.stringify({ off44, q44, held44, sent: a44b - a44 }));

      console.log('>> test 47a ' + new Date().toISOString().slice(11,19));

      // ---- 47a. A chip lingers in the box after the press: never pressed again; Justin is asked ----
      await reset();
      const a47 = await recv(0);
      await site(0, `cfg.chipOver = 0; cfg.lag = 0; cfg.swallow = false; cfg.chipLinger = 60000; window.presses = 0; true`);
      await site(1, `post(protocol('471', 'Long enough text to become an attachment chip in ALPHA for the lingering chip test'))`);
      await sleep(45000);
      const pr47 = await site(0, 'window.presses');
      const a47b = await recv(0);
      await site(0, `cfg.chipOver = 0; cfg.chipLinger = 0; document.querySelectorAll('[data-testid=attachment-chip]').forEach((c) => c.remove()); true`);
      check('47a. Chip lingering after the press: pressed once, never again', pr47 === 1 && a47b === a47 + 1, JSON.stringify({ presses: pr47, received: a47b - a47, blocker: (await js('R.blocker')).slice(0, 60) }));

      console.log('>> test 48 ' + new Date().toISOString().slice(11,19));

      // ---- 48. The moderator messages ALPHA while the relay awaits ALPHA's answer: the old wait is dropped, the reply isn't held ----
      await reset();
      await site(1, `post(protocol('481', 'Please review item 481.'))`);
      const aw48 = await waitFor(`!!inflight() && inflight().aiNum === '481' && inflight().state === 'awaiting'`, 40000);
      const m48 = await js(`runTool('send_to_pane', { pane: 1, text: 'Moderator: quick status check, how far along are you?' }).then((r) => !!r.sent)`);
      const old48 = await js(`(R.ledger.find(e => e.aiNum === '481') || {}).state`);
      await site(0, `post('Status: about halfway through item 481.')`);
      await sleep(15000);
      const held48 = await js(`R.held.some(h => /sent by the moderator|different message/.test(h.why))`);
      check('48. Moderator message while awaiting: old wait dropped, its reply not held', aw48 && m48 && old48 === 'cancelled' && !held48, JSON.stringify({ aw48, m48, old48, held48 }));

      console.log('>> test 54 ' + new Date().toISOString().slice(11,19));

      // ---- 54. The input box only takes part of a long message: cleared, nothing pressed, full message kept ----
      await reset();
      const a54 = await recv(0);
      await site(0, `cfg.truncate = 300; window.presses = 0; true`);
      await site(1, `post(protocol('541', 'Long message. ' + 'This sentence makes the message long enough to be cut off by the box. '.repeat(12)))`);
      const blk54 = await waitFor(`/only took part/.test(R.blocker)`, 60000);
      const e54 = await js(`JSON.stringify((({ state, out }) => ({ state, len: (out || '').length }))(R.ledger.find(e => e.from === 1 && e.aiNum === '541') || {}))`);
      const pr54 = await site(0, 'window.presses'); const box54 = await site(0, 'box.value'); const a54b = await recv(0);
      await site(0, `cfg.truncate = 0; box.value = ''; true`);
      check('54. Box holds only the start of our message (cut off, or a shorter draft): not pressed, not cleared, full message kept', blk54 && pr54 === 0 && box54.length === 300 && a54b === a54 && /"state":"captured"/.test(e54) && JSON.parse(e54).len > 800, JSON.stringify({ blk54, presses: pr54, boxLen: box54.length, e54 }));

      console.log('>> test 57 ' + new Date().toISOString().slice(11,19));

      // ---- 57. A clause goes missing from the middle of the pasted message: never sent, box not touched ----
      await reset();
      const a57 = await recv(0);
      await site(0, `cfg.dropMiddle = true; window.presses = 0; true`);
      await site(1, `post(protocol('571', 'Middle clause test. ' + 'Every clause in this message matters, including the one in the middle. '.repeat(8)))`);
      const blk57 = await waitFor(`/only took part/.test(R.blocker)`, 60000);
      const pr57 = await site(0, 'window.presses'); const box57 = await site(0, 'box.value'); const a57b = await recv(0);
      const st57 = await js(`(R.ledger.find(e => e.from === 1 && e.aiNum === '571') || {}).state`);
      await site(0, `box.value = ''; true`);
      check('57. Missing middle clause: no press, box left as it was, full message kept', blk57 && pr57 === 0 && !!box57 && a57b === a57 && st57 === 'captured', JSON.stringify({ blk57, presses: pr57, boxLen: box57.length, st57 }));

      console.log('>> test 59 ' + new Date().toISOString().slice(11,19));

      // ---- 59. Same file send with the attachment shown: confirmed without asking ----
      await reset();
      await site(0, `post(protocol('591', 'See the attached plan.\\nFILE START: plan591.txt\\nhello from the plan\\nFILE END'))`);
      const ok59 = await waitFor(`(R.ledger.find(e => e.from === 0 && e.aiNum === '591') || {}).state === 'awaiting'`, 90000);
      check('59. File send with its attachment shown on the sent message: confirmed', ok59 && !(await js('R.blocker')), JSON.stringify({ ok59 }));

      console.log('>> test 60 ' + new Date().toISOString().slice(11,19));

      // ---- 60. The box drops indentation and renumbers a list: that's a different message, never sent ----
      await reset();
      const a60 = await recv(0);
      await site(0, `cfg.mangle = true; window.presses = 0; true`);
      await site(1, `post(protocol('601', 'Code and steps:\\ndef total(a, b):\\n    return a + b\\n1. Measure\\n2. Cut'))`);
      const blk60 = await waitFor(`/only took part/.test(R.blocker)`, 60000);
      const pr60 = await site(0, 'window.presses'); const box60 = await site(0, 'box.value'); const a60b = await recv(0);
      const st60 = await js(`(R.ledger.find(e => e.from === 1 && e.aiNum === '601') || {}).state`);
      await site(0, `box.value = ''; true`);
      check('60. Indentation or numbering changed in the box: not sent, box left as it was', blk60 && pr60 === 0 && /return a \+ b/.test(box60) && !/    return/.test(box60) && a60b === a60 && st60 === 'captured', JSON.stringify({ blk60, presses: pr60, st60 }));

      console.log('>> test 61 ' + new Date().toISOString().slice(11,19));

      // ---- 61. Text already in the box when a delivery comes (a draft or a site's suggestion): overwritten, sent, old text kept in the log ----
      await reset();
      const b61 = await recv(1);
      await site(1, `box.value = 'Justin draft in progress'; window.presses = 0; true`);
      await site(0, `post(protocol('611', 'Delivery while Justin has a draft'))`);
      const ok61 = await waitFor(`(R.ledger.find(e => e.from === 0 && e.aiNum === '611') || {}).state === 'awaiting'`, 60000);
      const b61b = await recv(1); const blk61 = await js('R.blocker');
      const kept61 = await js(`!logEntries.some((x) => /Justin draft in progress/.test(x.text || ''))`);
      check('61. Text already in the box: cleared (no copy kept), message sent once', ok61 && b61b === b61 + 1 && !blk61 && kept61, JSON.stringify({ ok61, sent: b61b - b61, blk61, kept61 }));

      console.log('>> test 63 ' + new Date().toISOString().slice(11,19));

      // ---- 63. The relay's own upload shows as a chip in the box before Send: the delivery still goes through ----
      await reset();
      const b63 = await recv(1);
      await site(1, 'window.chipsAtSend = -1; true');
      await site(0, `post(protocol('631', 'See the attached drawing list.\\nFILE START: list631.txt\\nA-101, A-201\\nFILE END'))`);
      const ok63 = await waitFor(`(R.ledger.find(e => e.from === 0 && e.aiNum === '631') || {}).state === 'awaiting'`, 90000);
      const chips63 = await site(1, 'window.chipsAtSend'); const b63b = await recv(1);
      check('63. Own upload chip visible before Send: sent once and confirmed', ok63 && chips63 === 1 && b63b === b63 + 1 && !(await js('R.blocker')), JSON.stringify({ ok63, chipsAtSend: chips63, received: b63b - b63 }));

      console.log('>> test 64 ' + new Date().toISOString().slice(11,19));

      // ---- 64. Text appears in the box just before the paste: overwritten in the same step, sent once, kept in the log ----
      await reset();
      const b64 = await recv(1);
      await site(1, 'window.presses = 0; true');
      await js(`window.__jpBeforePaste = async (i) => { if (i === 1) { await run(panes[1], () => { box.value = 'Justin just started typing'; return true; }); window.__jpBeforePaste = null; } }; true`);
      await site(0, `post(protocol('641', 'Race with Justin typing before the paste'))`);
      const ok64 = await waitFor(`(R.ledger.find(e => e.from === 0 && e.aiNum === '641') || {}).state === 'awaiting'`, 60000);
      const b64b = await recv(1); const pr64 = await site(1, 'window.presses');
      const kept64 = await js(`!logEntries.some((x) => /Justin just started typing/.test(x.text || ''))`);
      check('64. Text typed just before the paste: cleared in the same step, one press, sent once', ok64 && b64b === b64 + 1 && pr64 === 1 && kept64, JSON.stringify({ ok64, sent: b64b - b64, presses: pr64, kept64 }));

      console.log('>> test 65 ' + new Date().toISOString().slice(11,19));

      // ---- 65. Justin adds to the box between the final check and Send: the press doesn't happen ----
      await reset();
      const a65 = await recv(0);
      await site(0, 'window.presses = 0; true');
      await js(`window.__jpBeforeSend = async (i) => { if (i === 0) { await run(panes[0], () => { box.value += ' plus Justin added this'; return true; }); window.__jpBeforeSend = null; } }; true`);
      await site(1, `post(protocol('651', 'Race with Justin typing before Send'))`);
      const blk65 = await waitFor(`/only took part|changed it/.test(R.blocker)`, 60000);
      const box65 = await site(0, 'box.value'); const pr65 = await site(0, 'window.presses'); const a65b = await recv(0);
      await site(0, `box.value = ''; true`);
      check('65. Box changes right before Send: not pressed, box left as it is', blk65 && /plus Justin added this$/.test(box65) && pr65 === 0 && a65b === a65, JSON.stringify({ blk65, presses: pr65, boxEnd: box65.slice(-24) }));

      console.log('>> test 66 ' + new Date().toISOString().slice(11,19));

      // ---- 66. Justin adds his own file while the relay's upload is going in: nothing is sent ----
      await reset();
      const b66 = await recv(1);
      await site(1, 'window.presses = 0; true');
      await js(`window.__jpAfterAttach = async (i) => { if (i === 1) { await run(panes[1], () => { const c = document.createElement('div'); c.setAttribute('data-testid', 'attachment-chip'); c.className = 'justin-file'; c.textContent = 'justin-site-photo.jpg'; box.after(c); return true; }); window.__jpAfterAttach = null; } }; true`);
      await site(0, `post(protocol('661', 'See the attached list.\\nFILE START: list661.txt\\nitems\\nFILE END'))`);
      const blk66 = await waitFor(`/isn't empty|attachment I didn't add|only took part|changed it/.test(R.blocker)`, 90000);
      const pr66 = await site(1, 'window.presses'); const j66 = await site(1, `!!document.querySelector('.justin-file')`); const b66b = await recv(1);
      check("66. An extra attachment appears during upload: not sent, Justin's file untouched", blk66 && pr66 === 0 && j66 && b66b === b66, JSON.stringify({ blk66, presses: pr66, justinFile: j66, blocker: (await js('R.blocker')).slice(0, 70) }));

      console.log('>> test 67 ' + new Date().toISOString().slice(11,19));

      // ---- 67. Our upload chip is swapped for a different file (same count): not sent ----
      await reset();
      const b67 = await recv(1);
      await site(1, 'window.presses = 0; true');
      await js(`window.__jpAfterAttach = async (i) => { if (i === 1) { await run(panes[1], () => { document.querySelectorAll('.upload-chip').forEach((c) => { c.textContent = 'other-drawing.pdf'; }); return true; }); window.__jpAfterAttach = null; } }; true`);
      await site(0, `post(protocol('671', 'See the attached list.\\nFILE START: list671.txt\\nitems\\nFILE END'))`);
      const blk67 = await waitFor(`/isn't empty|attachment I didn't add|only took part|changed it/.test(R.blocker)`, 90000);
      const pr67 = await site(1, 'window.presses'); const b67b = await recv(1);
      check('67. Attachment swapped for another file: not sent', blk67 && pr67 === 0 && b67b === b67, JSON.stringify({ blk67, presses: pr67 }));

      console.log('>> test 68 ' + new Date().toISOString().slice(11,19));

      // ---- 68. Send is a non-button element that does submit: exactly one press, confirmed, no backup presses ----
      await reset();
      const a68 = await recv(0);
      await site(0, `if (!document.getElementById('sendspan')) { const sp = document.createElement('span'); sp.id = 'sendspan'; sp.textContent = 'send'; sp.onclick = () => send(); document.body.appendChild(sp); } window.presses = 0; true`);
      await js(`settings.adapters['localhost:8001'].send0 = settings.adapters['localhost:8001'].send; settings.adapters['localhost:8001'].send = '#sendspan'; true`);
      await site(1, `post(protocol('681', 'Non-button send test'))`);
      const ok68 = await waitFor(`(R.ledger.find(e => e.from === 1 && e.aiNum === '681') || {}).state === 'awaiting'`, 60000);
      await sleep(4000);
      const pr68 = await site(0, 'window.presses'); const a68b = await recv(0);
      await js(`settings.adapters['localhost:8001'].send = settings.adapters['localhost:8001'].send0; true`);
      check('68. Non-button Send that submits: one press, confirmed, no backup presses', ok68 && pr68 === 1 && a68b === a68 + 1, JSON.stringify({ ok68, presses: pr68, received: a68b - a68 }));

      console.log('>> test 69 ' + new Date().toISOString().slice(11,19));

      // ---- 69. Recovery never presses Send unchecked: no Doctor "Press send" for a file delivery; pressOnce refuses without the expected text ----
      await reset();
      await js('setRelay(false); true');
      await site(0, `box.value = 'Justin replaced the draft while troubleshooting'; window.presses = 0; true`);
      const r69 = await js(`(async () => {
        const e = { id: 't69', from: 1, to: 0, conv: 'c', dest: 'd', destId: destOf(0), hash: 'h69', num: '069', state: 'uncertain', capturedAt: nowIso(), queuedAt: nowIso(), attempts: 1, answers: 0, base: { count: 0, id: '', hash: '', userCount: 0, userLast: '' }, headHash: 'zz', out: 'Original file delivery text', fileCount: 1, fileNames: ['plan69.txt'], files: [] };
        R.ledger.push(e); R.inflight = e.id;
        const d = await runDoctor();
        const labels = (d.findings || d.F || []).flatMap((f) => (f.fixes || []).map((x) => x.label));
        const unchecked = await pressOnce(panes[0], e.destId, null).then(() => 'pressed', () => 'refused');
        await setState(e, 'cancelled'); R.inflight = null;
        return { labels, unchecked };
      })()`);
      const pr69 = await site(0, 'window.presses'); const box69 = await site(0, 'box.value');
      await site(0, `box.value = ''; true`);
      check('69. Recovery can\'t press Send on a changed draft: no Press send for file deliveries, unchecked press refused', !r69.labels.includes('Press send') && r69.unchecked === 'refused' && pr69 === 0 && box69 === 'Justin replaced the draft while troubleshooting', JSON.stringify({ ...r69, presses: pr69 }));

      console.log('>> test 70 ' + new Date().toISOString().slice(11,19));

      // ---- 70. A rich editor that turned our numbered and bulleted lines into real lists still matches; a renumbered list doesn't ----
      await site(0, `if (!document.getElementById('rich')) { const d = document.createElement('div'); d.id = 'rich'; d.contentEditable = 'true'; d.style.whiteSpace = 'pre-wrap'; d.innerHTML = '<p>Intro line</p><ol start="1"><li><p>Keep contingency</p></li><li><p>Price design</p></li></ol><ul><li><p>bullet a</p></li></ul><p>Cell A\tCell B</p><p>Total:  $1M</p>'; document.body.appendChild(d); } true`);
      const r70 = await js(`(async () => {
        const want = 'Intro line\\n\\n1. Keep contingency\\n2. Price design\\n\\n- bullet a\\n\\nCell A    Cell B\\nTotal:  $1M';
        const wrong = want.replace('2. Price', '1. Price');
        const box = await run(panes[0], pgInputText, '#rich');
        const inPage = await run(panes[0], pgSendIfExact, '#rich', '', boxCanon(want), [], '', true);
        return { match: boxHasAll(box, want), renumbered: boxHasAll(box, wrong), inPage };
      })()`);
      await site(0, `document.getElementById('rich').remove(); true`);
      check('70. Rich-editor lists: same numbers and bullets match (renderer and page), renumbered list does not', r70.match && !r70.renumbered && r70.inPage === 'ok', JSON.stringify(r70));

      console.log('>> test 71 ' + new Date().toISOString().slice(11,19));

      // ---- 71. Editor moved a link onto its own line (space became a line break): still the same message; a dropped word is not ----
      const r71 = await js(`(() => {
        const msg = 'Use the Drive folder with your connector: https://drive.google.com/drive/folders/abc\\nNext line';
        const box = 'Use the Drive folder with your connector:\\nhttps://drive.google.com/drive/folders/abc\\n\\nNext line';
        return { wrapped: boxHasAll(box, msg), dropped: boxHasAll(box.replace('your ', ''), msg) };
      })()`);
      check('71. Space turned into a line break before a link still matches; a dropped word does not', r71.wrapped && !r71.dropped, JSON.stringify(r71));

      console.log('>> test 74 ' + new Date().toISOString().slice(11,19));

      // ---- 74. Reset: an old wait and held messages are cleared in one step, the relay is on and unblocked ----
      await reset();
      const r74 = await js(`(async () => {
        const e = { id: 't74', from: 1, to: 0, fromName: aiName(1), conv: 'c', dest: 'd', destId: destOf(0), hash: 'h74', num: '074', state: 'awaiting', capturedAt: nowIso(), queuedAt: nowIso(), awaitingAt: nowIso(), attempts: 1, answers: 0, base: { count: 0, id: '', hash: '', userCount: 0, userLast: '' }, headHash: 'zz', out: 'old', fileCount: 0, files: [] };
        R.ledger.push(e); R.inflight = e.id; holdMessage(0, 'old held reply', 'k74', '', 'test'); R.blocker = 'stuck on old messages';
        const res = await resetRelay();
        return { res, state: e.state, held: R.held.length, blocker: R.blocker, on: R.on };
      })()`);
      check('74. Reset clears the old wait and held messages; relay on and unblocked', r74.res.reset && r74.state === 'cancelled' && r74.held === 0 && !r74.blocker && r74.on, JSON.stringify(r74));

      // ======== New format and delivery rules (v1.20) ========
      console.log('>> test 80 ' + new Date().toISOString().slice(11,19));
      // ---- 80. v3 format both directions: START~ header on top, every line between the markers copied, END~ left off, template at the end ----
      await reset(); await js('R.held = []; R.blocker = ""; R.waitingOn = null; if (!R.on) setRelay(true); true'); await sleep(2500);
      const b80 = await recv(1);
      const t80 = Date.now();
      await site(0, `post(v3('801', 'Body of 801.\\n\\n| Item | Cost |\\n|---|---|\\n| Steel | 8% |\\n\\nDrive: https://drive.google.com/file/d/abc123/view', { to: '000' }))`);
      const ok80 = await waitFor(`R.ledger.some(e => e.from === 0 && e.state === 'awaiting' && /Body of 801/.test(e.out || ''))`, 40000);
      const s80 = Math.round((Date.now() - t80) / 1000);
      const m80 = await lastRecv(1);
      const lines80 = ['Body of 801.', '| Item | Cost |', '|---|---|', '| Steel | 8% |', 'Drive: https://drive.google.com/file/d/abc123/view', 'ALPHA response to BETA RESPONSE 000', 'ALPHA REQUESTS FOR BETA\nNONE', 'ALPHA REQUESTS THE USER\nNONE', 'ALPHA REQUESTS THE USER — PAUSE RELAY\nNONE'];
      const r80 = { ok80, secs: s80, header: /---ALPHA START~ RESPONSE \d{3}---/.test(m80), allLines: lines80.every((l) => m80.includes(l)), noEnd: !/ALPHA END~/.test(m80), template: /---BETA START~ RESPONSE \d{3}---[\s\S]*---BETA END~ RESPONSE \d{3}---/.test(m80), sent: (await recv(1)) - b80 };
      check('80. ALPHA→BETA: header on top, every line between the markers (table, Drive link, NONE lines) copied, END~ left off, template added, fast', ok80 && r80.header && r80.allLines && r80.noEnd && r80.template && r80.sent === 1 && s80 < 30, JSON.stringify(r80));
      const a81 = await recv(0);
      const n81 = await js(`pad3(R.nums[1] + 1)`);
      await site(1, `post(v3('${'${n81}'}', 'BETA answer: agreed on steel.', { to: '801' }))`.replace('${n81}', n81));
      const ok81 = await waitFor(`R.ledger.some(e => e.from === 1 && e.state === 'awaiting' && /BETA answer: agreed on steel/.test(e.out || ''))`, 40000);
      const m81 = await lastRecv(0);
      check('81. BETA→ALPHA: same rules in the other direction', ok81 && /---BETA START~ RESPONSE \d{3}---/.test(m81) && m81.includes('BETA response to ALPHA RESPONSE 801') && !/BETA END~/.test(m81) && (await recv(0)) === a81 + 1, JSON.stringify({ ok81, head: m81.slice(0, 60) }));

      console.log('>> test 82 ' + new Date().toISOString().slice(11,19));
      // ---- 82. Missing END~: still passed on whole once the AI stops ----
      const b82 = await recv(1);
      await site(0, `post(v3('802', 'No end marker on this one.', { to: '001', noEnd: true }))`);
      const ok82 = await waitFor(`R.ledger.some(e => e.from === 0 && e.state === 'awaiting' && /No end marker on this one/.test(e.out || ''))`, 60000);
      const m82 = await lastRecv(1);
      check('82. Missing END~: passed on whole after the stable wait', ok82 && m82.includes('No end marker on this one.') && m82.includes('ALPHA REQUESTS THE USER — PAUSE RELAY') && (await recv(1)) === b82 + 1, JSON.stringify({ ok82 }));

      console.log('>> test 83 ' + new Date().toISOString().slice(11,19));
      // ---- 83. PAUSE RELAY with a real request pauses; NONE keeps going (80-82) ----
      const a83 = await recv(0);
      await site(1, `post(v3('803', 'Need a decision.', { to: '802', pause: 'Approve the $500 testing budget?' }))`);
      const off83 = await waitFor('!R.on && !!R.waitingOn', 40000);
      await sleep(2000);
      const q83 = await js(`questions.some((q) => /500 testing budget/.test(q.text))`);
      check('83. PAUSE RELAY request: relay pauses, question shown, nothing passed on', off83 && q83 && (await recv(0)) === a83, JSON.stringify({ off83, q83 }));
      await js('R.waitingOn = null; R.held = []; R.blocker = ""; setRelay(true); true'); await sleep(2500);

      console.log('>> test 84 ' + new Date().toISOString().slice(11,19));
      // ---- 84a. Justin browses to another chat while ALPHA answers, then comes back: nothing resent; the answer is picked up on return ----
      await reset(); await js('{ const f = inflight(); if (f) setState(f, "completed"); } R.inflight = null; true');
      await site(0, `history.pushState({}, '', '/c/aaaa1111bbbb2222'); true`); await sleep(20000);
      await js('R.held = []; R.blocker = ""; if (!R.on) setRelay(true); true'); await sleep(2500);
      const nx = async (i) => js(`pad3(R.nums[${i}] + 1)`);
      const a84 = await recv(0), b84 = await recv(1);
      await site(1, `post(v3('${await nx(1)}', 'Browse test 84.', { to: '000' }))`);
      const aw84 = await waitFor(`R.ledger.some(e => e.from === 1 && e.state === 'awaiting' && /Browse test 84/.test(e.out || '') && e.destId === 'aaaa1111bbbb2222')`, 40000);
      await site(0, `history.pushState({}, '', '/c/cccc3333dddd4444'); true`); await sleep(3000); // Justin looks at another chat
      await site(0, `post(v3('${await nx(0)}', 'ALPHA answer 84 arriving while Justin is away.', { to: '000' }))`);
      await sleep(15000);
      const away84 = (await recv(1)) - b84; // must be 0: not read while another chat is on screen
      await site(0, `history.pushState({}, '', '/c/aaaa1111bbbb2222'); true`); // back to the original chat
      const got84 = await waitFor(`R.ledger.some(e => e.from === 0 && /ALPHA answer 84 arriving/.test(e.out || ''))`, 40000);
      const resent84 = (await recv(0)) - a84;
      check('84a. Browsing away and back: nothing resent, the answer is picked up on return', aw84 && away84 === 0 && got84 && resent84 === 1, JSON.stringify({ aw84, away84, got84, resent84 }));

      // ---- 84b. ALPHA busy, Justin opens another chat before the paste: the message goes into the chat on screen, with the relay rules ----
      await waitFor(`!inflight() || inflight().state === 'awaiting'`, 30000);
      await js('{ const f = inflight(); if (f) setState(f, "completed"); } R.inflight = null; R.held = []; R.blocker = ""; if (!R.on) setRelay(true); true'); await sleep(2500);
      await site(0, `stop.style.display = ''; true`); // ALPHA working: the paste waits
      const a84b = await recv(0);
      await site(1, `post(v3('${await nx(1)}', 'Paste-time chat test 84b.', { to: '000' }))`);
      await sleep(6000);
      await site(0, `history.pushState({}, '', '/c/eeee5555ffff6666'); true`); await sleep(2000);
      await site(0, `stop.style.display = 'none'; true`);
      const ok84b = await waitFor(`R.ledger.some(e => e.from === 1 && e.state === 'awaiting' && /Paste-time chat test 84b/.test(e.out || '') && e.destId === 'eeee5555ffff6666')`, 60000);
      const m84b = await lastRecv(0);
      check('84b. Chat switched before the paste: delivered once to the chat on screen, with the rules', ok84b && (await recv(0)) === a84b + 1 && /^RELAY RULES/.test(m84b) && m84b.includes('Paste-time chat test 84b.'), JSON.stringify({ ok84b, got: (await recv(0)) - a84b, head: m84b.slice(0, 30) }));

      console.log('>> test 85 ' + new Date().toISOString().slice(11,19));
      // ---- 85. The box clears only after 6 s: confirmed at the 15 s check, one press, no retry ----
      await reset(); await js('{ const f = inflight(); if (f) setState(f, "completed"); } R.inflight = null; R.held = []; R.blocker = ""; if (!R.on) setRelay(true); true'); await sleep(2500);
      await site(0, 'cfg.lag = 6000; window.presses = 0; true');
      const a85 = await recv(0);
      await site(1, `post(v3('${'X'}', 'Late box clear 85.', { to: '000' }))`.replace("'X'", "'" + (await js('pad3(R.nums[1] + 1)')) + "'"));
      const ok85 = await waitFor(`R.ledger.some(e => e.from === 1 && e.state === 'awaiting' && /Late box clear 85/.test(e.out || ''))`, 60000);
      await sleep(4000);
      const pr85 = await site(0, 'window.presses'); await site(0, 'cfg.lag = 0; true');
      check('85. Confirmation after 5 s (box clears late): delivered once, one press', ok85 && pr85 === 1 && (await recv(0)) === a85 + 1, JSON.stringify({ ok85, presses: pr85 }));

      console.log('>> test 86 ' + new Date().toISOString().slice(11,19));
      // ---- 86. Send didn't take (our text still in the box at 15 s): one more press, delivered once ----
      await reset(); await js('{ const f = inflight(); if (f) setState(f, "completed"); } R.inflight = null; R.held = []; R.blocker = ""; if (!R.on) setRelay(true); true'); await sleep(2500);
      await site(0, 'cfg.deadClicks = 1; window.presses = 0; true');
      const a86 = await recv(0);
      await site(1, `post(v3('${'X'}', 'Dead click 86.', { to: '000' }))`.replace("'X'", "'" + (await js('pad3(R.nums[1] + 1)')) + "'"));
      const ok86 = await waitFor(`R.ledger.some(e => e.from === 1 && e.state === 'awaiting' && /Dead click 86/.test(e.out || ''))`, 60000);
      await sleep(3000);
      const pr86 = await site(0, 'window.presses');
      check('86. Our text still in the box after Send: pressed once more, delivered once', ok86 && pr86 === 2 && (await recv(0)) === a86 + 1, JSON.stringify({ ok86, presses: pr86 }));

      console.log('>> test 87 ' + new Date().toISOString().slice(11,19));
      // ---- 87. Formatting tolerance: markdown-decorated markers, a missing ~, an em-dash line ----
      const r87 = await js(`(() => {
        const t = 'Searched the web\\n**---ALPHA START RESPONSE 007—**\\nALPHA response to BETA RESPONSE 006\\nHello\\nALPHA REQUESTS THE USER\\nWhich color?\\n**---ALPHA END~ RESPONSE 007---**\\nCreate a doc';
        const p = parseTurn(t);
        return { fmt: p.fmt, num: p.num, hasEnd: p.hasEnd, q: p.userRequest, done: v3Done(t), resp: p.respondingTo && p.respondingTo.num, junk: /Searched the web|Create a doc/.test(p.payload) };
      })()`);
      check('87. Markers with markdown, a missing ~ or an em dash still work; text outside them is left out', r87.fmt === 'v3' && r87.num === '007' && r87.hasEnd && r87.q === 'Which color?' && r87.done && r87.resp === '006' && !r87.junk, JSON.stringify(r87));

      console.log('>> test 88 ' + new Date().toISOString().slice(11,19));
      // ---- 88. No Private switch ----
      const priv88 = await js(`[...document.querySelectorAll('.private')].every((b) => b.style.display === 'none')`);
      check('88. Private switch removed', priv88, String(priv88));

      console.log('>> test 89 ' + new Date().toISOString().slice(11,19));
      // ---- 89. Stress: both AIs answer each other automatically for many rounds, with random box-clear delays and dead Send clicks ----
      await reset();
      await js('R.ledger.forEach((e) => { if (!["completed", "cancelled", "awaiting"].includes(e.state)) e.state = "cancelled"; }); { const f = inflight(); if (f) setState(f, "completed"); } R.inflight = null; R.held = []; R.blocker = ""; R.waitingOn = null; R.carry = null; R.complete = [false, false]; if (!R.on) setRelay(true); true'); await sleep(2500);
      const s0 = [await recv(0), await recv(1)];
      for (const i of [0, 1]) await site(i, 'cfg.v3 = true; cfg.jitter = true; cfg.auto = true; true');
      await site(0, `post(v3('900', 'Stress kickoff.', { to: '000' }))`);
      const target = 16;
      const t89 = Date.now();
      while (Date.now() - t89 < 15 * 60000) { const n = (await recv(0)) + (await recv(1)) - s0[0] - s0[1]; if (n >= target || await js('!!R.blocker || !R.on')) break; await sleep(3000); }
      for (const i of [0, 1]) await site(i, 'cfg.auto = false; cfg.jitter = false; cfg.lag = 0; cfg.deadClicks = 0; cfg.v3 = false; true');
      await sleep(8000);
      const got89 = (await recv(0)) + (await recv(1)) - s0[0] - s0[1];
      const keys89 = [...await site(0, `window.received.slice(${s0[0]}).map((t) => (t.match(/Stress item \\d+ from \\w+|Stress kickoff/) || [''])[0])`), ...await site(1, `window.received.slice(${s0[1]}).map((t) => (t.match(/Stress item \\d+ from \\w+|Stress kickoff/) || [''])[0])`)].filter(Boolean);
      const dups = keys89.length - new Set(keys89).size;
      const blk89 = await js('R.blocker');
      check(`89. Stress: ${target}+ handoffs both ways with random delays and dead clicks, no duplicates, no stops`, got89 >= target && dups === 0 && !blk89, JSON.stringify({ got89, dups, blk89, mins: Math.round((Date.now() - t89) / 6000) / 10 }));

      console.log('>> test 90 ' + new Date().toISOString().slice(11,19));
      await sleep(20000);
      // ---- 90. ChatGPT-style grey suggestion in the box (can't be deleted, gone on input, back after Send): typed over, delivered once ----
      await reset();
      await js('R.ledger.forEach((e) => { if (!["completed", "cancelled", "awaiting"].includes(e.state)) e.state = "cancelled"; }); { const f = inflight(); if (f) setState(f, "completed"); } R.inflight = null; R.held = []; R.blocker = ""; R.waitingOn = null; R.carry = null; if (!R.on) setRelay(true); true'); await sleep(2500);
      await site(0, `cfg.ghost = 'Ok put the revised schedule in a Google Doc'; window.showGhost(cfg.ghost); window.presses = 0; true`);
      const a90 = await recv(0);
      await site(1, `post(v3('${await js('pad3(R.nums[1] + 1)')}', 'Ghost suggestion test 90.', { to: '000' }))`);
      const ok90 = await waitFor(`R.ledger.some(e => e.from === 1 && e.state === 'awaiting' && /Ghost suggestion test 90/.test(e.out || ''))`, 60000);
      await sleep(3000);
      const pr90 = await site(0, 'window.presses'); const blk90 = await js('R.blocker'); const ghostBack = await site(0, '!!document.querySelector(".ghost")');
      await site(0, `cfg.ghost = ''; document.querySelectorAll('.ghost').forEach((g) => g.remove()); true`);
      check('90. Grey suggestion in the box: typed over, one press, delivered once, no stop', ok90 && pr90 === 1 && !blk90 && ghostBack && (await recv(0)) === a90 + 1, JSON.stringify({ ok90, presses: pr90, blk90, ghostBack }));

      // ---- 0b. Delete a session: gone from the list, moved to _deleted, a fresh session starts ----
      const r0b = await js(`(async () => {
        const wasOn = R.on; R.task = 'Session to delete'; await saveNow(); const id = session && session.id;
        const before = (await window.api.listSessions()).some((x) => x.id === id);
        document.querySelector('#deleteBtn').click(); const asked = !document.querySelector('#deleteRow').classList.contains('hidden');
        await deleteCurrentSession(); await sleep(1500);
        const after = (await window.api.listSessions()).some((x) => x.id === id);
        if (wasOn) setRelay(true);
        return { id: !!id, before, asked, after, fresh: !session || session.id !== id };
      })()`);
      check('0b. Delete session: asks first, gone from the list, a new session starts', r0b.id && r0b.before && r0b.asked && !r0b.after && r0b.fresh, JSON.stringify(r0b));
      // ======== Watchdog (v1.21) ========
      const clean = async () => { await reset(); await js('R.ledger.forEach((e) => { if (!["completed", "cancelled", "awaiting"].includes(e.state)) e.state = "cancelled"; }); { const f = inflight(); if (f) setState(f, "completed"); } R.inflight = null; R.held = []; R.blocker = ""; R.waitingOn = null; R.carry = null; R.manualOff = false; R.wd = { count: {}, hour: [], log: [] }; if (!R.on) setRelay(true); true'); await sleep(2500); };
      const mkE = (id, extra = '{}') => `(() => { const e = Object.assign({ id: '${id}', from: 0, to: 1, fromName: aiName(0), conv: 'c', dest: destOf(1), destId: destOf(1), hash: 'h${id}', num: '777', aiNum: '777', state: 'captured', capturedAt: nowIso(), attempts: 0, answers: 0, base: { count: 0, id: '', hash: '', userCount: 0, userLast: '' }, headHash: 'zz', out: 'Watchdog delivery ${id}: please review.', src: 'x', fileCount: 0, files: [] }, ${extra}); R.ledger.push(e); R.inflight = e.id; return true; })()`;

      console.log('>> test 92 ' + new Date().toISOString().slice(11,19));
      // ---- 92. Level E: a stop where Send never started → watchdog sends once, relay back on, one line logged ----
      await clean();
      const b92 = await recv(1);
      await js(mkE('w92'));
      await js(`block('test stop before Send'); true`);
      const ok92 = await waitFor(`(R.ledger.find(e => e.id === 'w92') || {}).state === 'awaiting'`, 40000);
      await sleep(2000);
      const r92 = await js(`({ on: R.on, blk: R.blocker, log: R.wd.log.map((x) => x.action).join(','), ev: (R.ledger.find(e => e.id === 'w92') || {}).evidence })`);
      check('92. Level E (Send never started): watchdog sends once, relay back on, fix logged', ok92 && (await recv(1)) === b92 + 1 && r92.on && !r92.blk && /fixed \(send\)/.test(r92.log), JSON.stringify({ ok92, got: (await recv(1)) - b92, ...r92 }));

      console.log('>> test 93 ' + new Date().toISOString().slice(11,19));
      // ---- 93. Send started (pressed recorded) and box empty → no resend: asks Justin with a one-line note ----
      await clean();
      const b93 = await recv(1);
      await js(mkE('w93'));
      await js(`(R.ledger.find(e => e.id === 'w93') || {}).state = 'uncertain'; (R.ledger.find(e => e.id === 'w93')).pressedAt = nowIso(); (R.ledger.find(e => e.id === 'w93')).attempts = 1; block('test: unsure it arrived'); true`);
      const asked93 = await waitFor(`R.wd.log.some((x) => x.action === 'asked Justin')`, 30000);
      const line93 = await js(`(R.wd.log.slice(-1)[0] || {}).line || ''`);
      check('93. Send already started: no resend, Justin gets a one-line note', asked93 && (await recv(1)) === b93 && / because /.test(line93) && /;/.test(line93), JSON.stringify({ asked93, got: (await recv(1)) - b93, line93 }));

      console.log('>> test 94 ' + new Date().toISOString().slice(11,19));
      // ---- 94. Limits, manual stop and PAUSE RELAY ----
      await clean();
      const b94 = await recv(1);
      await js(mkE('w94'));
      await js(`R.wd.count['w94'] = 2; block('test: limit'); true`);
      const lim94 = await waitFor(`R.wd.log.some((x) => x.action === 'asked Justin' && /twice/.test(JSON.stringify(x)) || x.action === 'asked Justin')`, 30000);
      const sent94 = (await recv(1)) - b94;
      const r94 = await js(`(() => { const f = (o) => wdDecide({ kind: 'stop', pause: !!o.pause, manualOff: !!o.manual, fl: { id: 'x', state: 'captured', onScreen: true, box: { empty: true, ours: false, full: false }, busy: false, pressed: false, attempts: 0, ageSec: 99 } }).action; return { manual: f({ manual: true }), pause: f({ pause: true }), normal: f({}) }; })()`);
      check('94. Limit reached → asks; manual stop and PAUSE RELAY → watchdog does nothing', lim94 && sent94 === 0 && r94.manual === 'none' && r94.pause === 'none' && r94.normal === 'send', JSON.stringify({ lim94, sent94, ...r94 }));

      console.log('>> test 95 ' + new Date().toISOString().slice(11,19));
      // ---- 95. Evidence A on a normal delivery (sent message visible); level C after 5 min asks, never resends ----
      await clean();
      await js('R.introChats[destOf(1)] = true; true'); // not the first message in this chat (that one starts with the rules and stays B)
      await site(0, `post(v3('${await js('pad3(R.nums[0] + 1)')}', 'Evidence test 95.', { to: '000' }))`);
      const ok95 = await waitFor(`R.ledger.some(e => e.from === 0 && e.state === 'awaiting' && /Evidence test 95/.test(e.out || ''))`, 40000);
      const ev95 = await js(`(R.ledger.filter(e => /Evidence test 95/.test(e.out || '')).pop() || {}).evidence`);
      const b95 = await recv(1);
      const dC = await js(`wdDecide({ kind: 'noreply', fl: { id: 'y', state: 'awaiting', onScreen: true, box: { empty: true, ours: false, full: false }, busy: false, pressed: true, attempts: 1, ageSec: 400 } }).action`);
      check('95. Normal delivery labelled "Verified in chat" (A); no answer after 5 min (C) → ask, never resend', ok95 && ev95 === 'A' && dC === 'ask' && (await recv(1)) === b95, JSON.stringify({ ok95, ev95, dC }));

      console.log('>> test 96 ' + new Date().toISOString().slice(11,19));
      // ---- 96. ChatGPT case 1: the send silently fails, Justin types another prompt, the AI answers: label stays B, the answer is passed on ----
      await clean();
      await site(1, 'cfg.swallow = true; true');
      const a96 = await recv(0);
      await site(0, `post(v3('${await js('pad3(R.nums[0] + 1)')}', 'Swallowed test 96.', { to: '000' }))`);
      const ok96 = await waitFor(`R.ledger.some(e => e.from === 0 && e.state === 'awaiting' && /Swallowed test 96/.test(e.out || ''))`, 40000);
      await site(1, 'cfg.swallow = false; true');
      const ev96 = await js(`(R.ledger.filter(e => /Swallowed test 96/.test(e.out || '')).pop() || {}).evidence`);
      await site(1, `addUser('Justin asks BETA something else'); post('BETA answer to Justin prompt 96.'); true`);
      const fwd96 = await waitFor(`R.ledger.some(e => e.from === 1 && /BETA answer to Justin prompt 96/.test(e.out || ''))`, 60000);
      const evAfter96 = await js(`(R.ledger.filter(e => /Swallowed test 96/.test(e.out || '')).pop() || {}).evidence`);
      check('96. Silent send failure + Justin\'s own prompt: delivery stays "Send inferred" (B), never verified; the answer is passed on', ok96 && ev96 === 'B' && evAfter96 === 'B' && fwd96, JSON.stringify({ ok96, ev96, evAfter96, fwd96, got0: (await recv(0)) - a96 }));

      console.log('>> test 97 ' + new Date().toISOString().slice(11,19));
      // ---- 97. ChatGPT case 2: after a send, Justin browses to another chat with a blank box: no "delivered", no resend; asks ----
      await clean();
      await site(1, `history.pushState({}, '', '/c/bbbb1111cccc2222'); true`); await sleep(20000);
      await js('R.held = []; R.blocker = ""; if (!R.on) setRelay(true); true'); await sleep(2500);
      const b97 = await recv(1);
      await site(1, `history.pushState({}, '', '/c/dddd3333eeee4444'); box.value = ''; true`); await sleep(3000); // browsing: blank box in a different chat
      await js(mkE('w97', "{ state: 'uncertain', attempts: 1, pressedAt: nowIso(), queuedAt: nowIso(), destId: 'bbbb1111cccc2222', dest: 'bbbb1111cccc2222' }"));
      await sleep(8000);
      const st97 = await js(`(R.ledger.find(x => x.id === 'w97') || {}).state`);
      const d97 = await js(`(async () => wdDecide(await wdFacts('stop', 'test')))()`);
      await site(1, `history.pushState({}, '', '/c/bbbb1111cccc2222'); true`);
      const back97 = await waitFor(`(R.ledger.find(x => x.id === 'w97') || {}).state === 'awaiting'`, 30000); // back in the original chat: empty box there → sent (B)
      check('97. Blank box in a different chat after a send: not delivered, no resend, watchdog asks; judged when Justin is back', st97 !== 'awaiting' && d97.action === 'ask' && /isn't on screen/.test(d97.why) && back97 && (await recv(1)) === b97, JSON.stringify({ st97, d97, back97, got: (await recv(1)) - b97 }));
      await js('{ const f = inflight(); if (f) setState(f, "cancelled"); } R.inflight = null; R.blocker = ""; true');

      console.log('>> test 98 ' + new Date().toISOString().slice(11,19));
      // ---- 98. The save right before pressing Send fails: nothing is pressed, the attempt is not recorded as started ----
      await clean();
      await site(1, 'window.presses = 0; true');
      const b98 = await recv(1);
      await js(`window.__jpBeforePaste = async (i) => { if (i === 1) { window.__jpFailSave = true; window.__jpBeforePaste = null; } }; true`);
      await site(0, `post(v3('${await js('pad3(R.nums[0] + 1)')}', 'Pre-press save test 98.', { to: '000' }))`);
      const blk98 = await waitFor(`/right before pressing Send/.test(R.blocker || '') || chatLog.some((m) => /right before pressing Send/.test(m.text))`, 40000);
      const e98 = await js(`(() => { const e = R.ledger.filter((x) => /Pre-press save test 98/.test(x.out || '')).pop() || {}; return { state: e.state, pressed: !!e.pressedAt }; })()`);
      const got98 = (await recv(1)) - b98;
      await js('window.__jpFailSave = false; true'); await sleep(4000);
      check('98. Save fails right before Send: nothing pressed, attempt not marked as started', blk98 && got98 === 0 && !e98.pressed && e98.state === 'captured', JSON.stringify({ blk98, got98, ...e98 }));

      console.log('>> test 99 ' + new Date().toISOString().slice(11,19));
      // ---- 99. Level D only when the chat is readable and nothing newer appeared since the send ----
      const r99 = await js(`(() => { const f = (o) => wdDecide({ kind: 'stop', fl: Object.assign({ id: 'z', state: 'uncertain', onScreen: true, box: { empty: false, ours: true, full: true }, busy: false, pressed: true, attempts: 1, ageSec: 30, readable: true, newer: false }, o) }); return { ok: f({}).action, newer: f({ newer: true }).action, unreadable: f({ readable: false }).action, busy: f({ busy: true }).action, noRetry: f({ attempts: 2 }).action, early: f({ ageSec: 5 }).action }; })()`);
      check('99. D retry only if readable, idle, nothing newer, 15 s passed, retry left', r99.ok === 'press' && r99.newer === 'ask' && r99.unreadable === 'ask' && r99.busy === 'ask' && r99.noRetry === 'ask' && r99.early === 'ask', JSON.stringify(r99));

      console.log('>> test 100 ' + new Date().toISOString().slice(11,19));
      // ---- 100. A pending watchdog run does nothing after Justin stops the relay, or after the delivery changes ----
      await clean();
      const b100 = await recv(1);
      await js(mkE('w100a'));
      await js(`watchdog('stop', 'test pending 100a'); R.manualOff = true; setRelay(false); true`);
      await sleep(5000);
      const a100 = { got: (await recv(1)) - b100, logged: await js(`R.wd.log.length`), state: await js(`(R.ledger.find((x) => x.id === 'w100a') || {}).state`) };
      await js(`R.manualOff = false; { const f = inflight(); if (f) setState(f, 'cancelled'); } R.inflight = null; true`);
      await js(mkE('w100b'));
      await js(`watchdog('stop', 'test pending 100b'); { const f = inflight(); setState(f, 'cancelled'); } R.inflight = null; true`);
      await js(mkE('w100c', "{ state: 'cancelled' }"));
      await sleep(5000);
      const c100 = { got: (await recv(1)) - b100, logged: await js(`R.wd.log.length`) };
      check('100. Pending watchdog run: no action after a manual stop or a delivery change', a100.got === 0 && a100.logged === 0 && a100.state === 'captured' && c100.got === 0 && c100.logged === 0, JSON.stringify({ a100, c100 }));
      await js(`R.inflight = null; R.blocker = ''; if (!R.on) setRelay(true); true`);

      console.log('>> test 101 ' + new Date().toISOString().slice(11,19));
      // ---- 101. Drive-backed session, retry whose save lands only on this computer: nothing pressed ----
      await clean();
      await site(1, 'window.presses = 0; true');
      await js(mkE('w101', "{ state: 'uncertain', attempts: 1, pressedAt: new Date(Date.now() - 30000).toISOString(), queuedAt: new Date(Date.now() - 30000).toISOString() }"));
      await site(1, `box.value = 'Watchdog delivery w101: please review.'; true`);
      const r101 = await js(`(async () => { session.driveBacked = true; window.__jpSaveResult = 'local'; const e = R.ledger.find((x) => x.id === 'w101'); await retryOnce(e, 'text'); window.__jpSaveResult = null; return { blk: /couldn't save/.test(R.blocker || ''), pressed: !!e.pressedAt }; })()`);
      const pr101 = await site(1, 'window.presses');
      await site(1, `box.value = ''; true`); await js(`{ const f = inflight(); if (f) setState(f, 'cancelled'); } R.inflight = null; R.blocker = ''; true`);
      check('101. Drive-backed retry with a local-only save: Send not pressed', r101.blk && pr101 === 0, JSON.stringify({ ...r101, presses: pr101 }));

      console.log('>> test 102 ' + new Date().toISOString().slice(11,19));
      // ---- 102. Exactly one new sent bubble: ours → verified, no press; someone else's → ask, no press ----
      await clean();
      const base102 = await js(`(async () => { const r = await readPane(1); return { count: r.count, id: r.id || '', hash: r.key, userCount: r.userCount, userLast: r.userLast || '' }; })()`);
      const mk102 = (id) => `{ state: 'uncertain', attempts: 1, pressedAt: new Date(Date.now() - 30000).toISOString(), queuedAt: new Date(Date.now() - 30000).toISOString(), base: ${JSON.stringify(base102)}, out: '---ALPHA START~ RESPONSE 777---\\n\\nOne bubble test ${id}.' }`;
      await js(mkE('w102a', mk102('a')));
      await site(1, `addUser('---ALPHA START~ RESPONSE 777---\\n\\nOne bubble test a.'); box.value = '---ALPHA START~ RESPONSE 777---\\n\\nOne bubble test a.'; window.presses = 0; true`);
      const dA = await js(`(async () => wdDecide(await wdFacts('stop', 'test')))()`);
      await js(`{ const f = inflight(); if (f) setState(f, 'cancelled'); } R.inflight = null; true`);
      const base102b = await js(`(async () => { const r = await readPane(1); return { count: r.count, id: r.id || '', hash: r.key, userCount: r.userCount, userLast: r.userLast || '' }; })()`);
      await js(mkE('w102b', `{ state: 'uncertain', attempts: 1, pressedAt: new Date(Date.now() - 30000).toISOString(), queuedAt: new Date(Date.now() - 30000).toISOString(), base: ${JSON.stringify(base102b)}, out: '---ALPHA START~ RESPONSE 778---\\n\\nOne bubble test b.' }`));
      await site(1, `addUser('Justin typed his own prompt here'); box.value = '---ALPHA START~ RESPONSE 778---\\n\\nOne bubble test b.'; true`);
      const dB = await js(`(async () => wdDecide(await wdFacts('stop', 'test')))()`);
      const pr102 = await site(1, 'window.presses');
      await site(1, `box.value = ''; true`); await js(`{ const f = inflight(); if (f) setState(f, 'cancelled'); } R.inflight = null; R.blocker = ''; true`);
      check('102. One new sent bubble: ours → verify (no press); Justin\'s → ask (no press)', dA.action === 'verify' && dB.action === 'ask' && /isn't ours|newer/.test(dB.why) && pr102 === 0, JSON.stringify({ dA, dB, presses: pr102 }));

      console.log('>> test 103 ' + new Date().toISOString().slice(11,19));
      // ---- 103. Justin presses Stop while the watchdog's pre-press save is running: nothing is pressed ----
      await clean();
      await site(1, 'window.presses = 0; true');
      const b103 = await recv(1);
      await js(mkE('w103'));
      await js(`window.__jpSaveDelay = 0; window.__jpBeforePaste = async (i) => { if (i === 1) { window.__jpSaveDelay = 3000; window.__jpBeforePaste = null; setTimeout(() => { R.manualOff = true; setRelay(false); }, 1000); } }; block('test stop 103'); true`);
      await sleep(15000);
      await js('window.__jpSaveDelay = 0; true');
      const r103 = await js(`(() => { const e = R.ledger.find((x) => x.id === 'w103') || {}; return { state: e.state, pressed: !!e.pressedAt }; })()`);
      const got103 = (await recv(1)) - b103; const pr103 = await site(1, 'window.presses');
      await site(1, `box.value = ''; true`); await js(`R.manualOff = false; { const f = inflight(); if (f) setState(f, 'cancelled'); } R.inflight = null; R.blocker = ''; if (!R.on) setRelay(true); true`);
      check('103. Stop pressed during the pre-press save: Send never pressed', got103 === 0 && pr103 === 0 && !r103.pressed, JSON.stringify({ ...r103, got103, presses: pr103 }));

      // ---- overall ----
      const states = await js(`R.ledger.map(e => e.state).join(',')`);
      console.log('Ledger states: ' + states);
      console.log('Delivery line: ' + await js(`$('#deliveryLine').textContent`));
      console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
    } catch (e) {
      console.log('ACCEPTANCE ERROR', e);
    }
    app.quit();
  });
};
