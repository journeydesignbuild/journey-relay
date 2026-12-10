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
  const waitFor = async (code, ms = 60000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await js(code)) return true; await sleep(400); } return false; };
  const results = [];
  const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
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

      // ---- 1. Deliver one message once ----
      await site(0, `post(protocol('001', 'Start the work'))`);
      await waitFor('!!inflight() && inflight().state === "awaiting"', 30000);
      await sleep(8000);
      const b1 = await recv(1);
      const st1 = await js('JSON.stringify((({state, queuedAt, awaitingAt}) => ({state, q: !!queuedAt, a: !!awaitingAt}))(inflight()))');
      check('1. Deliver one message once', b1 === 1, `BETA received ${b1}; ledger ${st1}`);

      // ---- 8. Exact RESPONSE 015 scenario: same message, only the "N minutes ago" footer keeps changing ----
      await site(1, `post(protocol('015', 'PR #11 at ae2157c is ready for review. All tests pass.'))`);
      await waitFor('R.ledger.some(e => e.from === 1 && e.aiNum === "015" && e.state === "awaiting")', 40000);
      await sleep(20000); // footer ticks ~20 times ("47 minutes ago" ...)
      const a015 = await site(0, `window.received.filter(t => t.includes('PR #11 at ae2157c is ready for review')).length`);
      const cap015 = await js(`logEntries.filter(e => e.kind === 'reply' && e.who === 'AI 2' && /RESPONSE 015 START/.test(e.text)).length`);
      check('8a. RESPONSE 015 with a ticking timestamp is delivered once', a015 === 1, `ALPHA got it ${a015}x; captured ${cap015}x`);
      check('5. Duplicate capture of the same source message is rejected', cap015 === 1, `captured ${cap015}x over 20 timestamp changes`);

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

      // ---- 7. A chat switched to Private: its replies are not passed on ----
      await js(`R.held = []; R.private[0] = true; setRelay(true); true`);
      await sleep(2500);
      const bBefore = await recv(1);
      await site(0, `post('Side answer: 4. (no relay markers here)')`);
      await sleep(16000);
      const bAfter = await recv(1);
      const sideNote = await js(`chatLog.some(m => /is Private, so its reply stays there/.test(m.text))`);
      await js('R.private[0] = false; true');
      check('7. Private chat: reply not passed on', bAfter === bBefore && sideNote, `BETA ${bBefore}→${bAfter}`);

      // ---- 2. Retry after a lost acknowledgment without submitting twice ----
      await site(1, `cfg.lag = 9000; true`); // BETA shows the message (and clears its box) only after 9 s
      const b2 = await recv(1);
      await site(0, `post(protocol('004', 'Please also update the README.'))`);
      await waitFor('R.ledger.some(e => e.from === 0 && e.aiNum === "004")', 30000);
      const sawUncertain = await waitFor('R.ledger.some(e => e.from === 0 && e.aiNum === "004" && !!e.uncertainAt)', 30000);
      await waitFor('R.ledger.some(e => e.from === 0 && e.aiNum === "004" && e.state === "awaiting")', 40000);
      await sleep(4000);
      const b2a = await recv(1);
      check('2. Lost acknowledgment: checked first, submitted once', sawUncertain && b2a === b2 + 1, `went uncertain: ${sawUncertain}; BETA ${b2}→${b2a}`);
      await site(1, `cfg.lag = 0; true`);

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
      const noteArrived = await js(`chatLog.some(m => /had arrived\\. Not resending/.test(m.text))`);
      check('3. Restart mid-delivery: destination checked, not resubmitted', a3a === a3 && noteArrived, `ALPHA ${a3}→${a3a}`);

      // ---- 4. Slow / streaming response: the old reply is not captured ----
      await site(0, `cfg.slow = true; post(protocol('005', 'Final check: everything verified end to end, with a long streamed answer that pauses midway.'))`);
      await sleep(4000);
      const midState = await js('JSON.stringify({ busy: working[0], inflightTo: inflight() && inflight().to })');
      await waitFor('R.ledger.some(e => e.from === 0 && e.aiNum === "005" && e.state === "awaiting")', 60000);
      await sleep(3000);
      const got005 = await site(1, `window.received.filter(t => t.includes('ALPHA RESPONSE 005 START')).map(t => t.includes('pauses midway') && t.includes('ALPHA REQUESTS BETA'))`);
      const stale = await site(1, `window.received.filter(t => t.includes('ALPHA RESPONSE 003')).length`);
      check('4. Slow streaming reply captured complete, once; old reply not resent', got005.length === 1 && got005[0] === true && stale === 1, `mid-stream: ${midState}; 005 deliveries ${JSON.stringify(got005)}; old 003 copies ${stale}`);

      // ---- 10. Site suggestions after END OF TURN ("Create a doc"…) are ignored: no hang ----
      await js('settings.fallbackSec = 120; true');
      const t10 = Date.now();
      await site(1, `post(protocol('017', 'Final summary of the work.') + '\\n\\nCreate a doc\\nCreate a spreadsheet\\nSuggested next step: turn this into a project plan with milestones, owners and dates for the team.')`);
      const ok10 = await waitFor('R.ledger.some(e => e.from === 1 && e.aiNum === "017" && e.state === "awaiting")', 60000);
      const secs = Math.round((Date.now() - t10) / 1000);
      const leaked = await site(0, `window.received.filter(t => t.includes('Create a spreadsheet')).length`);
      check('10. Text after END OF TURN ignored: relayed promptly, suggestions not forwarded', ok10 && secs < 30 && leaked === 0, `relayed after ${secs}s (fallback would be 120s); suggestion text forwarded ${leaked}x`);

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

      // ---- 12. Pre-approved next step: moderator path sends it to the asker with no card, once ----
      const a12 = await recv(w);
      const r12 = await js(`runTool('answer_questions', { answer: 'x', to: 'ai${w + 1}', use_preapproval: 1, deliver_now: true }).then(r => JSON.stringify(r))`);
      await sleep(4000);
      const a12b = await recv(w);
      const left = await js('R.preapproved.length');
      const again = await js(`runTool('answer_questions', { answer: 'x', to: 'ai${w + 1}', use_preapproval: 1, deliver_now: true }).then(r => JSON.stringify(r))`);
      check('12. Pre-approval: auto-check triggered, sent to the asker once, then used up', /"i":/.test(auto11 || '') && /delivered/.test(r12) && a12b === a12 + 1 && left === 0 && /error/.test(again), `auto=${auto11}; ${r12}; asker ${a12}→${a12b}; second try ${again}`);
      await js('delete window.__autoMod; true');

      // ---- 13. Empty box after the latest reply: still reads the real reply ----
      const r13 = await js(`run(panes[0], pgRead, '.bot', '#stop', '.user')`);
      await site(0, 'postEmpty(); true');
      const r13b = await js(`run(panes[0], pgRead, '.bot', '#stop', '.user')`);
      check('13. Empty reply box at the end is skipped', r13b.text && r13b.text === r13.text, `before "${(r13.text || '').slice(0, 40)}" after "${(r13b.text || '').slice(0, 40)}"`);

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

      // ---- 16. An attachment in an older message isn't mistaken for a stuck one ----
      await site(0, 'if (chip) { chip.remove(); chip = null; } sendBtn().disabled = false; oldChip(); true');
      const c16 = await js(`run(panes[0], pgComposer, '#box', '.bot, .user')`);
      check('16. Old attachment in the chat is not counted as stuck in the input box', c16.chips === 0, JSON.stringify(c16));

      // ---- 17. Drive choice sticks even when another window saves old settings ----
      const d0 = await js('window.api.driveInfo().then(r => r.root)');
      await js(`window.api.driveSet('/tmp/fakedrive2/My Drive')`);
      await js(`window.api.saveSettings({ ...settings, driveFolder: '' })`); // a stale window saving
      const d17 = await js('window.api.driveInfo().then(r => r.root)');
      await js(`window.api.driveSet('/tmp/fakedrive/My Drive')`);
      check('17. Drive choice survives a stale window saving settings', d17 === '/tmp/fakedrive2/My Drive', `before ${d0}; after stale save ${d17}`);

      // ---- 18. A Stop button outside the chat (task tracker) doesn't make the AI look busy ----
      await site(1, 'trackerStop(true); true');
      const r18 = await js(`run(panes[1], pgRead, '.bot', '#stop', '.user')`);
      await site(1, 'trackerStop(false); true');
      check('18. Stop button in a header/task tracker is ignored', r18.busy === false && (r18.busyIgnored || []).length > 0, JSON.stringify({ busy: r18.busy, why: r18.busyWhy, ignored: r18.busyIgnored }));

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
        got25 && /start your reply with these two lines/.test(lastIn25) && /BETA RESPONSE \d{3} START\nRESPONDING TO ALPHA \d{3}/.test(lastIn25) && /No artifacts or canvas/.test(lastIn25) && /Shared Docs folder/.test(lastIn25) && /drive\.google\.com\/drive\/folders/.test(await js('intro(1)')) && nudged25 && /relay can't read/.test(nudgeText) && /isn't in the chat/.test(st25) && relayed25,
        JSON.stringify({ got25, reminder: lastIn25.slice(-160), nudged25, nudge: nudgeText.slice(0, 60), st25, relayed25 }));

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

      // ---- 27. Picking the "Journey Relay" folder itself (or inside it) never nests another Journey Relay ----
      require('fs').mkdirSync('/tmp/fakedrive2/My Drive/Journey Relay/Journey Relay', { recursive: true });
      await js(`window.api.driveSet('/tmp/fakedrive2/My Drive/Journey Relay/Journey Relay')`);
      const d27 = await js('window.api.driveInfo().then(r => r.root)');
      await js(`window.api.driveSet('/tmp/fakedrive/My Drive')`);
      check('27. Picking the Journey Relay folder itself uses the folder above it', d27 === '/tmp/fakedrive2/My Drive', `root ${d27}`);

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

      // ---- 29. Justin opens a different chat between paste and send: nothing goes into the new chat, message held ----
      await sleep(3000);
      await js(`{ const f = inflight(); if (f) setState(f, 'completed'); } R.inflight = null; R.held = []; R.blocker = ''; setRelay(true); true`);
      await sleep(2000);
      const a29 = await recv(0);
      await site(0, `cfg.navOnPaste = '/c/zzzz9999yyyy8888'; cfg.navDraft = 'Justin draft in the new chat'; true`);
      await site(1, `post(protocol('291', 'Switch test from BETA'))`);
      const held29 = await waitFor('R.held.some(h => /moved to a different chat/.test(h.why))', 40000);
      await sleep(2000);
      const a29b = await recv(0);
      const box29 = await site(0, 'box.value');
      await site(0, `cfg.navDraft = null; box.value = ''; true`);
      const st29 = await js(`(R.ledger.find(e => e.from === 1 && e.aiNum === '291') || {}).state`);
      check('29. Chat switched between paste and send: not sent, Justin\'s draft in the new chat untouched, message held', held29 && a29b === a29 && box29 === 'Justin draft in the new chat' && st29 === 'cancelled', JSON.stringify({ held29, sent: a29b - a29, box29, st29 }));

      // ---- 30. Uncertain delivery + an unrelated message typed into the destination: not mistaken for ours ----
      await js(`R.held = []; R.blocker = ''; R.inflight = null; setRelay(true); true`);
      await sleep(2000);
      await site(1, 'cfg.swallow = true; true');
      await site(0, `post(protocol('301', 'Reconcile test from ALPHA'))`);
      const unc30 = await waitFor('!!inflight() && inflight().to === 1 && inflight().state === "uncertain"', 60000);
      await site(1, `cfg.swallow = false; addUser('Justin typing an unrelated question straight into this chat, nothing to do with the relay'); post('Answering Justin directly about something else entirely.'); true`);
      const blk30 = await waitFor(`/can't match/.test(R.blocker)`, 40000);
      const st30 = await js(`(R.ledger.find(e => e.from === 0 && e.aiNum === '301') || {}).state`);
      check('30. Unrelated message during reconciliation is not taken as delivered', unc30 && blk30 && st30 !== 'awaiting' && st30 !== 'completed', JSON.stringify({ unc30, blk30, st30 }));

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
      check('31. Failed pre-send save: relay stops before touching the chat', blk31 && b31b === b31, JSON.stringify({ blk31, sent: b31b - b31 }));

      // ---- 32. Page chrome inside a reply (screen-reader label, thinking summary, copy button) is not read ----
      await js('setRelay(false); true');
      await sleep(1000);
      await site(1, `postRich(protocol('321', 'Rich reply body'))`);
      await sleep(1500);
      const t32 = await js('readPane(1).then(r => r.text)');
      const vis32 = await site(1, `getComputedStyle(document.querySelector('.thinking-toggle')).display`);
      check('32. Reply read without "Claude responded:", thinking summary or Copy, and the page is left untouched',
        /^BETA RESPONSE 321 START/.test(t32) && !/Claude responded|Adjusting the output|\nCopy$/.test(t32) && vis32 !== 'none', JSON.stringify({ start: t32.slice(0, 40), vis32 }));

      // ---- 33. Chat switch during a send retry: no further press, kept uncertain against the old chat ----
      await js(`(async () => { for (const i of [0, 1]) { const r = await readPane(i); if (r && r.key) knownAdd(i, r.key); } { const f = inflight(); if (f) await setState(f, 'cancelled'); } R.inflight = null; R.held = []; R.blocker = ''; setRelay(true); return true; })()`);
      await sleep(2500);
      const a33 = await recv(0);
      await site(0, `cfg.chipOver = 0; cfg.deadClicks = 1; cfg.navOnClick = '/c/retry1111retry2222'; window.presses = 0; true`); // 1st press doesn't take; the one retry press lands as the chat switches
      await site(1, `post(protocol('331', 'Retry switch test from BETA with enough text to become an attachment chip'))`);
      const blk33 = await waitFor(`/moved to a different chat while/.test(R.blocker)`, 60000);
      await sleep(3000);
      const a33b = await recv(0);
      const e33 = await js(`JSON.stringify((({ state, moved }) => ({ state, moved }))(R.ledger.find(e => e.from === 1 && e.aiNum === '331') || {}))`);
      const pr33 = await site(0, 'window.presses');
      await site(0, `cfg.chipOver = 0; cfg.deadClicks = 0; cfg.navOnClick = null; if (chip) { chip.remove(); chip = null; } box.value = ''; sendBtn().disabled = false; true`);
      check('33. Chat switch during the retry press: no more presses, kept uncertain for Justin', blk33 && a33b === a33 && pr33 === 2 && /"state":"uncertain"/.test(e33) && /"moved":true/.test(e33), JSON.stringify({ blk33, sent: a33b - a33, presses: pr33, e33 }));

      // ---- 34. File send + an unrelated short message ("Thanks") in the destination: not counted as delivered ----
      await js(`{ const f = inflight(); if (f) setState(f, 'cancelled'); } R.inflight = null; R.held = []; R.blocker = ''; setRelay(true); true`);
      await sleep(2500);
      await site(1, 'cfg.swallow = true; true');
      await site(0, `post(protocol('341', 'See the attached notes.\\nFILE START: notes341.txt\\nhello from the file\\nFILE END'))`);
      const unc34 = await waitFor(`!!inflight() && inflight().aiNum === '341' && inflight().state === 'uncertain'`, 90000);
      await site(1, `cfg.swallow = false; addUser('Thanks'); true`);
      const blk34 = await waitFor(`/can't match/.test(R.blocker)`, 40000);
      const st34 = await js(`(R.ledger.find(e => e.from === 0 && e.aiNum === '341') || {}).state`);
      const dbg34 = await js(`JSON.stringify({ b: R.blocker, ph: ($('#phase') || {}).textContent, err: errors.slice(-3), fl: (({ state, attempts, fileCount }) => ({ state, attempts, fileCount }))(inflight() || {}) })`);
      const comp34 = await site(1, `JSON.stringify({ box: box.value.slice(0, 40), chips: document.querySelectorAll('[data-testid=attachment-chip]').length, presses: window.presses, pend: pendingFiles })`);
      check('34. "Thanks" after a file send is not taken as the delivery', unc34 && blk34 && st34 === 'uncertain', JSON.stringify({ unc34, blk34, st34, dbg34, comp34 }));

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
      let local35 = false; try { local35 = /"351"/.test(require('fs').readFileSync(localF, 'utf8')); } catch {}
      require('fs').unlinkSync('/tmp/jp-fail-drive');
      await sleep(2500);
      const b35b = await recv(1);
      const st35 = await js(`(R.ledger.find(e => e.from === 0 && e.aiNum === '351') || {}).state`);
      check('35. Drive save fails: record kept on this computer, relay paused, nothing sent', blk35 && local35 && b35b === b35 && st35 === 'captured', JSON.stringify({ blk35, local35, sent: b35b - b35, st35 }));

      // ---- 36. A reply with no relay lines at all is still passed on, under the app's header, and flagged ----
      await js(`{ const f = inflight(); if (f) setState(f, 'cancelled'); } R.inflight = null; R.held = []; R.blocker = ''; R.waitingOn = null; setRelay(true); true`);
      await sleep(2500);
      const a36 = await recv(0);
      await site(1, `post('Plain answer with no relay lines at all, written naturally with a table:\\n| a | b |\\n| 1 | 2 |')`);
      const got36 = await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 45000) { if ((await recv(0)) > a36) return true; await sleep(500); } return false; })();
      const in36 = await site(0, `[...document.querySelectorAll('.user')].pop().innerText`);
      const flag36 = await js(`chatLog.some(m => /missing the START and RESPONDING TO lines/.test(m.text))`);
      check('36. Unformatted reply passed on with the app header, flagged, relay keeps going', got36 && /(^|\n)BETA RESPONSE \d{3} START\nPlain answer/.test(in36) && flag36 && await js('R.on'), JSON.stringify({ got36, head: in36.slice(0, 40), flag36 }));

      // ---- 37. A non-blocking question is queued and the relay keeps going ----
      await sleep(2000);
      await js(`{ const f = inflight(); if (f) setState(f, 'completed'); } R.inflight = null; true`);
      const b37 = await recv(1);
      await site(0, `post(protocol('371', 'Draft is ready.', { request: 'Please review.', question: 'Which tile color do you prefer?' }))`);
      const got37 = await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 45000) { if ((await recv(1)) > b37) return true; await sleep(500); } return false; })();
      const q37 = await js(`questions.some(q => /tile color/.test(q.text))`);
      check('37. Non-blocking question: queued for Justin, message still passed on', got37 && q37 && await js('R.on'), JSON.stringify({ got37, q37 }));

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

      // ---- 39. A delivery saved but never attempted resumes on its own ----
      await sleep(2000);
      const a39 = await recv(0);
      await js(`(async () => { const b = await readPane(0); const out = 'Watchdog resume test ' + Date.now(); const e = { id: 't39', from: 1, to: 0, conv: 'c', dest: 'd', destId: destOf(0), hash: 'h39', num: '039', state: 'captured', capturedAt: nowIso(), attempts: 0, answers: 0, base: { count: b.count, id: '', hash: b.key, userCount: b.userCount, userLast: b.userLast || '' }, headHash: hashText(norm(out).slice(0, 120)), out, files: [] }; R.ledger.push(e); R.inflight = e.id; R.blocker = ''; setRelay(true); return true; })()`);
      const ok39 = await waitFor(`(R.ledger.find(e => e.id === 't39') || {}).state === 'awaiting'`, 40000);
      const a39b = await recv(0);
      check('39. Saved-but-never-sent delivery resumes once', ok39 && a39b === a39 + 1, JSON.stringify({ ok39, sent: a39b - a39 }));

      const reset = async () => { for (const i of [0, 1]) await site(i, `box.value = ''; document.querySelectorAll('[data-testid=attachment-chip]').forEach((c) => c.remove()); chip = null; pendingFiles = []; sendBtn().disabled = false; true`); await js(`(async () => { for (const i of [0, 1]) { const r = await readPane(i); if (r && r.key) knownAdd(i, r.key); } { const f = inflight(); if (f) await setState(f, 'cancelled'); } R.inflight = null; R.held = []; R.blocker = ''; R.waitingOn = null; R.private = [false, false]; panes.forEach((p) => p.showPriv()); setRelay(true); return true; })()`); await sleep(2500); };

      // ---- 40. Chat switched to Private while a delivery waits to be sent: nothing goes in, message held ----
      await reset();
      await site(0, `stop.style.display = ''; true`); // ALPHA "working": the send waits
      const a40 = await recv(0);
      await site(1, `post(protocol('401', 'Private mid-send test'))`);
      const q40 = await waitFor(`!!inflight() && inflight().aiNum === '401' && inflight().state === 'queued'`, 40000);
      await js(`panes[0].sec.querySelector('.private').click(); true`);
      await site(0, `stop.style.display = 'none'; true`);
      const held40 = await waitFor(`R.held.some(h => /Private/.test(h.why))`, 30000);
      await sleep(2000);
      const a40b = await recv(0);
      await js(`panes[0].sec.querySelector('.private').click(); true`);
      check('40. Switched to Private during a queued send: nothing sent, message held', q40 && held40 && a40b === a40, JSON.stringify({ q40, held40, sent: a40b - a40 }));

      // ---- 41. While waiting for ALPHA's answer, Justin types into ALPHA directly: that reply is held, the wait goes on ----
      await reset();
      const b41 = await recv(1);
      await site(1, `post(protocol('411', 'Please review item 411.'))`);
      const aw41 = await waitFor(`!!inflight() && inflight().aiNum === '411' && inflight().state === 'awaiting'`, 40000);
      await site(0, `addUser('Justin typed this directly into ALPHA: unrelated question about lunch plans'); post('Lunch answer from ALPHA, nothing to do with item 411.'); true`);
      const held41 = await waitFor(`R.held.some(h => /typed directly/.test(h.why))`, 40000);
      const still41 = await js(`!!inflight() && inflight().aiNum === '411' && inflight().state === 'awaiting'`);
      const b41b = await recv(1);
      check('41. Reply to Justin\'s direct typing while awaiting: held, delivery still awaiting, nothing passed on', aw41 && held41 && still41 && b41b === b41, JSON.stringify({ aw41, held41, still41, sent: b41b - b41 }));

      // ---- 42. New chat (no id) gets an id after the press, but only an OLD matching message is there: not bound, kept uncertain ----
      await reset();
      await site(0, `history.pushState({}, '', '/'); true`);
      await sleep(1500);
      const n42 = await js(`R.introduced[0] = true; pad3(R.nums[1] + 1)`);
      await site(0, `addUser('BETA RESPONSE ${n42} START\\nProvisional prefix test body that is long enough to match'); cfg.navOnClick = '/c/prov1111prov2222'; true`);
      const a42 = await recv(0);
      await site(1, `post(protocol('421', 'Provisional prefix test body that is long enough to match'))`);
      const blk42 = await waitFor(`/moved to a different chat while/.test(R.blocker)`, 60000);
      const e42 = await js(`JSON.stringify((({ state, moved, destId }) => ({ state, moved, destId }))(R.ledger.find(e => e.from === 1 && e.aiNum === '421') || {}))`);
      const a42b = await recv(0);
      check('42. Old matching message in a new chat is not proof: not bound, kept uncertain', blk42 && /"state":"uncertain"/.test(e42) && /"moved":true/.test(e42) && /"destId":"url:/.test(e42) && a42b === a42, JSON.stringify({ blk42, e42, sent: a42b - a42 }));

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

      // ---- 45. Uncertain delivery to a chat whose sent messages can't be read: no automatic retry ----
      await reset();
      await js(`settings.adapters['localhost:8002'].user = ''; true`);
      await site(1, 'cfg.swallow = true; window.presses = 0; true');
      await site(0, `post(protocol('451', 'Unreadable sent list test'))`);
      const blk45 = await waitFor(`/doesn't let me confirm|can't read its sent messages/.test(R.blocker)`, 60000);
      const pr45 = await site(1, 'window.presses');
      await site(1, 'cfg.swallow = false; true');
      await js(`settings.adapters['localhost:8002'].user = '.user'; true`);
      check('45. Unreadable sent list: no automatic retry, Justin asked', blk45 && pr45 === 1, JSON.stringify({ blk45, presses: pr45 }));

      // ---- 46. The shared save fails right before the retry: no retry press ----
      await reset();
      await site(1, 'cfg.swallow = true; window.presses = 0; true');
      await site(0, `post(protocol('461', 'Save fails before retry test'))`);
      const unc46 = await waitFor(`!!inflight() && inflight().aiNum === '461' && inflight().state === 'uncertain'`, 60000);
      await js('window.__jpFailSave = true; true');
      const blk46 = await waitFor(`/couldn't (save|be saved)/.test(R.blocker)`, 40000);
      await js('window.__jpFailSave = false; true');
      const pr46 = await site(1, 'window.presses');
      await site(1, 'cfg.swallow = false; true');
      check('46. Save fails before the retry: nothing pressed again, relay paused', unc46 && blk46 && pr46 === 1, JSON.stringify({ unc46, blk46, presses: pr46 }));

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

      // ---- 47b. The site ate the first send and nothing appeared: exactly one automatic retry, delivered once ----
      await reset();
      const b47 = await recv(1);
      await site(1, 'cfg.swallow = true; window.presses = 0; true');
      await site(0, `post(protocol('472', 'One retry test'))`);
      const unc47 = await waitFor(`!!inflight() && inflight().aiNum === '472' && inflight().state === 'uncertain'`, 60000);
      await site(1, 'cfg.swallow = false; true');
      const ok47 = await waitFor(`(R.ledger.find(e => e.from === 0 && e.aiNum === '472') || {}).state === 'awaiting'`, 60000);
      await sleep(3000);
      const pr47b = await site(1, 'window.presses');
      const b47b = await recv(1);
      check('47b. One automatic retry after a lost send: two presses total, delivered once', unc47 && ok47 && pr47b === 2 && b47b === b47 + 1, JSON.stringify({ unc47, ok47, presses: pr47b, received: b47b - b47 }));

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

      // ---- 49. Nothing the app writes goes into a Private chat (nudges, moderator messages) ----
      await reset();
      const b49 = await recv(1);
      const r49 = await js(`(async () => {
        R.private[1] = true;
        const nudge = await sendOnly(1, 'Relay: test nudge into a Private chat').then(() => 'sent', () => 'refused');
        const mod = await runTool('send_to_pane', { pane: 2, text: 'Moderator into a Private chat' });
        R.private[1] = false;
        return { nudge, mod: mod.error ? 'refused' : 'sent' };
      })()`);
      await sleep(1500);
      const b49b = await recv(1);
      check('49. Private chat: nudges and moderator messages are refused', r49.nudge === 'refused' && r49.mod === 'refused' && b49b === b49, JSON.stringify({ ...r49, sent: b49b - b49 }));

      // ---- 50. Justin types his own draft into the box while the retry is being saved: the box is left alone, no press ----
      await reset();
      await site(1, 'cfg.deadClicks = 1; window.presses = 0; true');
      await site(0, `post(protocol('501', 'Draft during retry save test'))`);
      const unc50 = await waitFor(`!!inflight() && inflight().aiNum === '501' && inflight().state === 'uncertain'`, 60000);
      await js('window.__jpSaveDelay = 5000; true');
      const res50 = await waitFor(`!!inflight() && !!inflight().retryAt`, 40000);
      await site(1, `box.value = 'Justin draft typed during the retry'; true`);
      const blk50 = await waitFor(`/input box changed/.test(R.blocker)`, 30000);
      await js('window.__jpSaveDelay = 0; true');
      const pr50 = await site(1, 'window.presses'); const box50 = await site(1, 'box.value');
      await site(1, `box.value = ''; true`);
      check('50. Draft typed into the box during the retry save: left alone, no retry press', unc50 && res50 && blk50 && pr50 === 1 && box50 === 'Justin draft typed during the retry', JSON.stringify({ unc50, res50, blk50, presses: pr50, box50 }));

      // ---- 51. The first send shows up while the retry is being saved: marked arrived, no second send ----
      await reset();
      const b51 = await recv(1);
      await site(1, 'cfg.lag = 22000; window.presses = 0; true');
      await site(0, `post(protocol('511', 'Late acknowledgment during retry save test'))`);
      const unc51 = await waitFor(`!!inflight() && inflight().aiNum === '511' && inflight().state === 'uncertain'`, 60000);
      await js('window.__jpSaveDelay = 10000; true');
      const ok51 = await waitFor(`(R.ledger.find(e => e.from === 0 && e.aiNum === '511') || {}).state === 'awaiting'`, 60000);
      await js('window.__jpSaveDelay = 0; true');
      await site(1, 'cfg.lag = 0; true');
      const pr51 = await site(1, 'window.presses'); const b51b = await recv(1);
      check('51. First send appears during the retry save: confirmed, never sent twice', unc51 && ok51 && pr51 === 1 && b51b === b51 + 1, JSON.stringify({ unc51, ok51, presses: pr51, received: b51b - b51 }));

      // ---- 52. Awaiting BETA's answer, but BETA's sent messages can't be read: its reply is held, the delivery stays open ----
      await reset();
      const a52 = await recv(0);
      await site(0, `post(protocol('521', 'Please review item 521.'))`);
      const aw52 = await waitFor(`!!inflight() && inflight().aiNum === '521' && inflight().state === 'awaiting'`, 40000);
      await js(`settings.adapters['localhost:8002'].user = ''; true`);
      await site(1, `post('Some reply BETA wrote.')`);
      const held52 = await waitFor(`R.held.some(h => /can't show its sent messages/.test(h.why))`, 40000);
      const still52 = await js(`!!inflight() && inflight().aiNum === '521' && inflight().state === 'awaiting'`);
      await js(`settings.adapters['localhost:8002'].user = '.user'; true`);
      const a52b = await recv(0);
      check('52. Unknown-origin reply while awaiting: held, delivery stays open', aw52 && held52 && still52 && a52b === a52, JSON.stringify({ aw52, held52, still52, sent: a52b - a52 }));

      // ---- 53. A file name merely mentioned in a new message doesn't confirm a file send ----
      await reset();
      await site(1, 'cfg.swallow = true; true');
      await site(0, `post(protocol('531', 'See the attached notes.\\nFILE START: notes531.txt\\nhello from the file\\nFILE END'))`);
      const unc53 = await waitFor(`!!inflight() && inflight().aiNum === '531' && inflight().state === 'uncertain'`, 90000);
      await site(1, `cfg.swallow = false; addUser('Can you resend notes531.txt? I did not get it.'); true`);
      const blk53 = await waitFor(`/can't match/.test(R.blocker)`, 40000);
      const st53 = await js(`(R.ledger.find(e => e.from === 0 && e.aiNum === '531') || {}).state`);
      check('53. File name mentioned in plain text is not proof of the file send', unc53 && blk53 && st53 === 'uncertain', JSON.stringify({ unc53, blk53, st53 }));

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

      // ---- 55. During the wait, the box gets a draft that starts like our message but ends differently: left alone ----
      await reset();
      await site(1, 'cfg.deadClicks = 1; window.presses = 0; true');
      await site(0, `post(protocol('551', 'Same prefix draft test with enough words to have a long first part before the ending'))`);
      const unc55 = await waitFor(`!!inflight() && inflight().aiNum === '551' && inflight().state === 'uncertain'`, 60000);
      await site(1, `box.value = box.value.slice(0, 200) + ' ... and Justin rewrote the rest himself.'; true`);
      const draft55 = await site(1, 'box.value');
      const blk55 = await waitFor(`/input box changed/.test(R.blocker)`, 40000);
      const pr55 = await site(1, 'window.presses'); const box55 = await site(1, 'box.value');
      await site(1, `box.value = ''; true`);
      check('55. Draft with the same opening as our message: not pressed, not touched', unc55 && blk55 && pr55 === 1 && box55 === draft55, JSON.stringify({ unc55, blk55, presses: pr55, same: box55 === draft55 }));

      // ---- 56. An attachment in the box that the app can't identify as its own: Justin is asked, nothing pressed ----
      await reset();
      await site(1, 'cfg.swallow = true; window.presses = 0; true');
      await site(0, `post(protocol('561', 'Unrelated chip test'))`);
      const unc56 = await waitFor(`!!inflight() && inflight().aiNum === '561' && inflight().state === 'uncertain'`, 60000);
      await site(1, `cfg.swallow = false; const c = document.createElement('div'); c.setAttribute('data-testid', 'attachment-chip'); c.className = 'justin-chip'; c.textContent = 'site-photo.jpg'; box.after(c); true`);
      const blk56 = await waitFor(`/can't tell whether the attachment in the box is ours/.test(R.blocker)`, 40000);
      const pr56 = await site(1, 'window.presses'); const chip56 = await site(1, `!!document.querySelector('.justin-chip')`);
      await site(1, `document.querySelectorAll('.justin-chip').forEach((c) => c.remove()); true`);
      check('56. Unidentified chip in the box: no press, chip untouched, Justin asked', unc56 && blk56 && pr56 === 1 && chip56, JSON.stringify({ unc56, blk56, presses: pr56, chip56 }));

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

      // ---- 58. The text arrives but the attachment doesn't: not confirmed ----
      await reset();
      await site(1, 'cfg.dropFiles = true; true');
      await site(0, `post(protocol('581', 'See the attached plan.\\nFILE START: plan581.txt\\nhello from the plan\\nFILE END'))`);
      const blk58 = await waitFor(`/can't see its attachment/.test(R.blocker)`, 90000);
      const st58 = await js(`(R.ledger.find(e => e.from === 0 && e.aiNum === '581') || {}).state`);
      await site(1, 'cfg.dropFiles = false; true');
      check('58. Matching text but missing attachment: not confirmed, Justin asked', blk58 && st58 === 'uncertain', JSON.stringify({ blk58, st58 }));

      // ---- 59. Same file send with the attachment shown: confirmed without asking ----
      await reset();
      await site(0, `post(protocol('591', 'See the attached plan.\\nFILE START: plan591.txt\\nhello from the plan\\nFILE END'))`);
      const ok59 = await waitFor(`(R.ledger.find(e => e.from === 0 && e.aiNum === '591') || {}).state === 'awaiting'`, 90000);
      check('59. File send with its attachment shown on the sent message: confirmed', ok59 && !(await js('R.blocker')), JSON.stringify({ ok59 }));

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

      // ---- 61. Text already in the box when a delivery comes (a draft or a site's suggestion): overwritten, sent, old text kept in the log ----
      await reset();
      const b61 = await recv(1);
      await site(1, `box.value = 'Justin draft in progress'; window.presses = 0; true`);
      await site(0, `post(protocol('611', 'Delivery while Justin has a draft'))`);
      const ok61 = await waitFor(`(R.ledger.find(e => e.from === 0 && e.aiNum === '611') || {}).state === 'awaiting'`, 60000);
      const b61b = await recv(1); const blk61 = await js('R.blocker');
      const kept61 = await js(`logEntries.some((x) => /Justin draft in progress/.test(x.text || ''))`);
      check('61. Text already in the box: overwritten, message sent once, old text saved in the log', ok61 && b61b === b61 + 1 && !blk61 && kept61, JSON.stringify({ ok61, sent: b61b - b61, blk61, kept61 }));

      // ---- 62. A sent attachment with a similar name but different text: not our delivery ----
      await reset();
      await site(1, 'cfg.swallow = true; true');
      await site(0, `post(protocol('621', 'See the attached plan.\\nFILE START: plan621.txt\\nhello from the plan\\nFILE END'))`);
      const unc62 = await waitFor(`!!inflight() && inflight().aiNum === '621' && inflight().state === 'uncertain'`, 90000);
      await site(1, `cfg.swallow = false; addUser('Here is an older version for comparison', ['old-plan621.txt']); true`);
      const blk62 = await waitFor(`/can't match/.test(R.blocker)`, 40000);
      const st62 = await js(`(R.ledger.find(e => e.from === 0 && e.aiNum === '621') || {}).state`);
      check('62. Similar file name on a different message: not confirmed', unc62 && blk62 && st62 === 'uncertain', JSON.stringify({ unc62, blk62, st62 }));

      // ---- 63. The relay's own upload shows as a chip in the box before Send: the delivery still goes through ----
      await reset();
      const b63 = await recv(1);
      await site(1, 'window.chipsAtSend = -1; true');
      await site(0, `post(protocol('631', 'See the attached drawing list.\\nFILE START: list631.txt\\nA-101, A-201\\nFILE END'))`);
      const ok63 = await waitFor(`(R.ledger.find(e => e.from === 0 && e.aiNum === '631') || {}).state === 'awaiting'`, 90000);
      const chips63 = await site(1, 'window.chipsAtSend'); const b63b = await recv(1);
      check('63. Own upload chip visible before Send: sent once and confirmed', ok63 && chips63 === 1 && b63b === b63 + 1 && !(await js('R.blocker')), JSON.stringify({ ok63, chipsAtSend: chips63, received: b63b - b63 }));

      // ---- 64. Text appears in the box just before the paste: overwritten in the same step, sent once, kept in the log ----
      await reset();
      const b64 = await recv(1);
      await site(1, 'window.presses = 0; true');
      await js(`window.__jpBeforePaste = async (i) => { if (i === 1) { await run(panes[1], () => { box.value = 'Justin just started typing'; return true; }); window.__jpBeforePaste = null; } }; true`);
      await site(0, `post(protocol('641', 'Race with Justin typing before the paste'))`);
      const ok64 = await waitFor(`(R.ledger.find(e => e.from === 0 && e.aiNum === '641') || {}).state === 'awaiting'`, 60000);
      const b64b = await recv(1); const pr64 = await site(1, 'window.presses');
      const kept64 = await js(`logEntries.some((x) => /Justin just started typing/.test(x.text || ''))`);
      check('64. Text typed just before the paste: overwritten, one press, sent once, kept in the log', ok64 && b64b === b64 + 1 && pr64 === 1 && kept64, JSON.stringify({ ok64, sent: b64b - b64, presses: pr64, kept64 }));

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

      // ---- 66. Justin adds his own file while the relay's upload is going in: nothing is sent ----
      await reset();
      const b66 = await recv(1);
      await site(1, 'window.presses = 0; true');
      await js(`window.__jpAfterAttach = async (i) => { if (i === 1) { await run(panes[1], () => { const c = document.createElement('div'); c.setAttribute('data-testid', 'attachment-chip'); c.className = 'justin-file'; c.textContent = 'justin-site-photo.jpg'; box.after(c); return true; }); window.__jpAfterAttach = null; } }; true`);
      await site(0, `post(protocol('661', 'See the attached list.\\nFILE START: list661.txt\\nitems\\nFILE END'))`);
      const blk66 = await waitFor(`/isn't empty|attachment I didn't add|only took part|changed it/.test(R.blocker)`, 90000);
      const pr66 = await site(1, 'window.presses'); const j66 = await site(1, `!!document.querySelector('.justin-file')`); const b66b = await recv(1);
      check("66. An extra attachment appears during upload: not sent, Justin's file untouched", blk66 && pr66 === 0 && j66 && b66b === b66, JSON.stringify({ blk66, presses: pr66, justinFile: j66, blocker: (await js('R.blocker')).slice(0, 70) }));

      // ---- 67. Our upload chip is swapped for a different file (same count): not sent ----
      await reset();
      const b67 = await recv(1);
      await site(1, 'window.presses = 0; true');
      await js(`window.__jpAfterAttach = async (i) => { if (i === 1) { await run(panes[1], () => { document.querySelectorAll('.upload-chip').forEach((c) => { c.textContent = 'other-drawing.pdf'; }); return true; }); window.__jpAfterAttach = null; } }; true`);
      await site(0, `post(protocol('671', 'See the attached list.\\nFILE START: list671.txt\\nitems\\nFILE END'))`);
      const blk67 = await waitFor(`/isn't empty|attachment I didn't add|only took part|changed it/.test(R.blocker)`, 90000);
      const pr67 = await site(1, 'window.presses'); const b67b = await recv(1);
      check('67. Attachment swapped for another file: not sent', blk67 && pr67 === 0 && b67b === b67, JSON.stringify({ blk67, presses: pr67 }));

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

      // ---- 71. Editor moved a link onto its own line (space became a line break): still the same message; a dropped word is not ----
      const r71 = await js(`(() => {
        const msg = 'Use the Drive folder with your connector: https://drive.google.com/drive/folders/abc\\nNext line';
        const box = 'Use the Drive folder with your connector:\\nhttps://drive.google.com/drive/folders/abc\\n\\nNext line';
        return { wrapped: boxHasAll(box, msg), dropped: boxHasAll(box.replace('your ', ''), msg) };
      })()`);
      check('71. Space turned into a line break before a link still matches; a dropped word does not', r71.wrapped && !r71.dropped, JSON.stringify(r71));

      // ---- 72. A reply whose RESPONDING TO line names the delivery is its answer, even if the sent text can't be matched ----
      const r72 = await js(`(() => {
        const fl = { from: 1, to: 0, num: '005', out: 'Some delivery text that the page shows differently', base: { userCount: 2, userLast: 'an older sent message' } };
        const mk = (n) => ({ userCount: 3, userLast: 'Text the page shows that does not match at all here', text: aiName(0) + ' RESPONSE 004 START\\nRESPONDING TO ' + aiName(1) + ' ' + n + '\\nHello' });
        return { right: answersDelivery(fl, mk('005')), wrongNum: answersDelivery(fl, mk('004')), none: answersDelivery(fl, { userCount: 3, userLast: 'unrelated text typed by Justin here', text: 'plain reply' }) };
      })()`);
      check('72. RESPONDING TO the delivery pairs the reply; a different number or no line does not', r72.right && !r72.wrongNum && !r72.none, JSON.stringify(r72));

      // ---- 73. Sent message can't be seen, but the reply names the delivery: arrived, no stop; still writing: wait; wrong number: stop ----
      await reset();
      await js('setRelay(false); R.blocker = ""; true');
      const r73 = await js(`(async () => {
        const mk = (id, num) => ({ id, from: 1, to: 0, fromName: aiName(1), conv: 'c', dest: 'd', destId: destOf(0), hash: 'h' + id, num, state: 'queued', capturedAt: nowIso(), queuedAt: new Date(Date.now() - 60000).toISOString(), attempts: 1, answers: 0, base: { count: 1, id: '', hash: 'oldkey', userCount: 2, userLast: 'earlier message' }, headHash: 'zz', out: 'Body the page shows differently', fileCount: 0, files: [] });
        const rr = (num, busy) => ({ count: 2, key: 'newkey' + num, text: aiName(0) + ' RESPONSE 009 START\\nRESPONDING TO ' + aiName(1) + ' ' + num + '\\nAnswer', busy, userCount: 2, userLast: 'earlier message' });
        const out = {};
        const a = mk('t73a', '073'); R.ledger.push(a); R.inflight = a.id;
        await reconcile(a, rr('073', false)); out.paired = a.state; out.blockA = R.blocker;
        await setState(a, 'cancelled'); R.inflight = null; R.blocker = '';
        const b = mk('t73b', '074'); R.ledger.push(b); R.inflight = b.id;
        await reconcile(b, { ...rr('', true), text: 'still writ' }); out.busy = b.state; out.blockB = R.blocker;
        await reconcile(b, { ...rr('070', false), userCount: 3, userLast: 'Justin typed something else here directly' }); out.wrong = !!R.blocker; out.diag = lastSentCheck.slice(0, 60);
        await setState(b, 'cancelled'); R.inflight = null; R.blocker = '';
        const c = mk('t73c', '075'); R.ledger.push(c); R.inflight = c.id;
        await reconcile(c, { ...rr('', false), text: 'Plain reply with no header lines' }); out.plain = c.state; out.blockC = R.blocker;
        await setState(c, 'cancelled'); R.inflight = null; R.blocker = '';
        return out;
      })()`);
      check('73. Sent message unreadable: a reply (named or plain) confirms it, while writing it waits; a different new sent message still stops', r73.paired === 'awaiting' && !r73.blockA && r73.busy === 'queued' && !r73.blockB && r73.wrong && !!r73.diag && r73.plain === 'awaiting' && !r73.blockC, JSON.stringify(r73));

      // ---- 74. Reset: an old wait and held messages are cleared in one step, the relay is on and unblocked ----
      await reset();
      const r74 = await js(`(async () => {
        const e = { id: 't74', from: 1, to: 0, fromName: aiName(1), conv: 'c', dest: 'd', destId: destOf(0), hash: 'h74', num: '074', state: 'awaiting', capturedAt: nowIso(), queuedAt: nowIso(), awaitingAt: nowIso(), attempts: 1, answers: 0, base: { count: 0, id: '', hash: '', userCount: 0, userLast: '' }, headHash: 'zz', out: 'old', fileCount: 0, files: [] };
        R.ledger.push(e); R.inflight = e.id; holdMessage(0, 'old held reply', 'k74', '', 'test'); R.blocker = 'stuck on old messages';
        const res = await resetRelay();
        return { res, state: e.state, held: R.held.length, blocker: R.blocker, on: R.on };
      })()`);
      check('74. Reset clears the old wait and held messages; relay on and unblocked', r74.res.reset && r74.state === 'cancelled' && r74.held === 0 && !r74.blocker && r74.on, JSON.stringify(r74));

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
