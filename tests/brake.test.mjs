// The brake: what the script will not send, whatever it is asked.
//  - during a lockout, and for a rest after it, nothing at all;
//  - no more than a ceiling in an hour and in a day;
//  - photos only for the one tab somebody is looking at.
// Every check here counts REQUESTS at the network, not what a screen says.
import { chromium } from 'playwright';
import fs from 'fs';
import * as M from './mock-fetlife.mjs';

// ASL_SCRIPT points this at another copy of the script: running it against the
// version before the brake is how these checks were shown to fail on it.
const SCRIPT = fs.readFileSync(process.env.ASL_SCRIPT || new URL('../fetlife-asl-search-activity-v7.user.js', import.meta.url), 'utf8');
function findChromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers';
  for (const dir of fs.readdirSync(root).filter(d => d.startsWith('chromium-')).sort().reverse())
    for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome'])
      if (fs.existsSync(root + '/' + dir + '/' + sub)) return root + '/' + dir + '/' + sub;
  throw new Error('no chromium under ' + root);
}
const shims = hooks => `
window.GM_xmlhttpRequest = function(opts){
  const h = Object.assign({}, opts.headers||{});
  if (h.Referer){ h['x-asl-referer'] = h.Referer; delete h.Referer; }
  fetch(opts.url, { method: opts.method||'GET', headers: h }).then(async r => {
    const o = { status: r.status, finalUrl: r.url };
    if (opts.responseType === 'arraybuffer') o.response = await r.arrayBuffer();
    else o.responseText = await r.text();
    opts.onload && opts.onload(o);
  }).catch(e => opts.onerror && opts.onerror(e));
};
window.unsafeWindow = window;
try { localStorage.setItem('asl_test_hooks', ${JSON.stringify(JSON.stringify(hooks))}); } catch (e) {}`;
const wrapped = hooks => shims(hooks) + `
(function(){ function go(){ ${SCRIPT} }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
})();`;

let fails = 0, checks = 0;
const ok = (label, cond, extra = '') => {
  checks++; if (!cond) fails++;
  console.log((cond ? '  PASS  ' : '  FAIL  ') + label + (extra && !cond ? '   [' + extra + ']' : ''));
};

// Twelve people, none with a photo, none checked: every one of them is
// something the script would like to ask FetLife about.
const PEOPLE = Array.from({ length: 12 }, (_, i) => ({
  nickname: 'person' + i, age: 25 + i, gender: 'Female', role: 'sub',
  location: 'Phoenix, Arizona', url: 'https://fetlife.com/person' + i,
  batch: 1, batchPages: '1-1', foundAt: 1758000000000 + i,
}));

// FetLife's lockout page, worded as the real one is (screenshot, 17 Dec 2026).
// The date it prints is in UTC, hours away from the "in about" beside it.
function lockedHtml(endsInHours = 4, lengthHours = 16, nth = '7th') {
  const d = new Date(Date.now() + endsInHours * 3600000);
  const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const h = d.getUTCHours(), stamp = months[d.getUTCMonth()] + ' ' + d.getUTCDate() + ', ' + d.getUTCFullYear() + ' ' +
    (h % 12 || 12) + ':' + String(d.getUTCMinutes()).padStart(2, '0') + (h < 12 ? 'am' : 'pm');
  return `<!doctype html><html><head><title>Temporarily Locked Out | FetLife</title></head><body>
    <h1>Temporarily Locked Out</h1>
    <h4 style="text-transform:uppercase">Length of Lockout</h4><p>about ${lengthHours} hours (${nth} lockout)</p>
    <h4 style="text-transform:uppercase">Lockout Ends</h4><p>in about ${endsInHours} hours <span>(${stamp})</span></p>
    <h4>More info</h4><p>You've tripped our security system, and you've been temporarily locked out of your account.</p>
  </body></html>`;
}

const browser = await chromium.launch({ executablePath: findChromium() });
// One browser profile. `world.locked` turns every answer into the lockout page.
async function makeWorld(hooks) {
  const world = { locked: false, sent: [], ctx: null };
  world.ctx = await browser.newContext();
  await world.ctx.route('**://*fetlife.com/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const cors = { 'Access-Control-Allow-Origin': '*' };
    if (u.hostname.endsWith('cdn.fetlife.com'))
      return route.fulfill({ status: 200, contentType: 'image/jpeg', body: M.jpegFor('x'), headers: cors });
    if (req.isNavigationRequest()) {
      if (u.pathname === '/locked' || world.locked)
        return route.fulfill({ status: 200, contentType: 'text/html', body: lockedHtml() });
      return route.fulfill({ status: 200, contentType: 'text/html', body: M.placePage('ajo') });
    }
    // Anything else is the script asking FetLife for something.
    world.sent.push({ t: Date.now(), path: u.pathname });
    if (world.locked)
      return route.fulfill({ status: 200, contentType: 'text/html', headers: cors, body: lockedHtml() });
    const act = u.pathname.match(/^\/(person\d+)\/activity/);
    if (act)
      return route.fulfill({ status: 200, contentType: 'application/json', headers: cors,
        body: JSON.stringify({ story_groups: [{ stories: [{ created_at: new Date(Date.now() - 86400000).toISOString(),
          author: { nickname: act[1], avatar_url: null } }] }] }) });
    return route.fulfill({ status: 200, contentType: 'text/html', headers: cors, body: '<html><body>profile</body></html>' });
  });
  await world.ctx.addInitScript({ content: wrapped(Object.assign({ gapFloorMs: 0, photoIdleMs: 300, budgetPollMs: 400, quietMinMs: 12 * 3600000 }, hooks)) });
  world.dialogs = [];
  world.open = async (path = '/p/united-states/arizona/ajo/kinksters', openPanel = true) => {
    const page = await world.ctx.newPage();
    page.on('dialog', d => { world.dialogs.push(d.message()); d.accept().catch(() => {}); });
    await page.goto('https://fetlife.com' + path);
    await page.waitForSelector('#asl-btn', { timeout: 15000 });
    await page.evaluate(open => {
      document.getElementById('asl').classList.toggle('open', open);
      for (const id of ['asl-act-min', 'asl-act-max']) document.getElementById(id).value = '0.2';
    }, openPanel);
    return page;
  };
  world.seed = async page => {
    await page.evaluate(async people => {
      const d = await new Promise(r => { const q = indexedDB.open('asl_search_db'); q.onsuccess = () => r(q.result); });
      const tx = d.transaction(['results', 'seen'], 'readwrite');
      for (const p of people) { tx.objectStore('results').put(p); tx.objectStore('seen').put({ nickname: p.nickname }); }
      await new Promise(r => { tx.oncomplete = r; });
      d.close();
    }, PEOPLE);
  };
  return world;
}
const store = (page, key) => page.evaluate(k => JSON.parse(localStorage.getItem(k) || 'null'), key);
const statusOf = page => page.evaluate(() => (document.getElementById('asl-status') || {}).textContent || '');
const H = 3600000;

// ---------------------------------------------------------------------------
console.log('\nA LOCKOUT, AND THE REST AFTER IT');
{
  const w = await makeWorld({});
  const first = await w.open('/p/united-states/arizona/ajo/kinksters', false);
  await w.seed(first);
  await first.close();

  // The account is locked. Open the lockout page with the panel open and a
  // library full of people the script would like photos for.
  w.locked = true; w.sent.length = 0;
  const locked = await w.open('/locked');
  await locked.waitForTimeout(2500);
  const hold = await store(locked, 'asl_hold');
  ok('the lockout page is read: which lockout, and how long',
     hold && hold.n === 7 && hold.lengthMs === 16 * H, JSON.stringify(hold));
  ok('when it ends is taken from the page, the UTC date agreeing with "in about 4 hours"',
     hold && Math.abs(hold.endsAt - (Date.now() + 4 * H)) < 5 * 60000,
     hold && String(Math.round((hold.endsAt - Date.now()) / 60000)) + ' min from now');
  ok('and the rest runs for as long again as the lockout lasted, after it ends',
     hold && hold.until - hold.endsAt === 16 * H);
  ok('NOTHING is sent from the lockout page, though the panel is full of people with no photo',
     w.sent.length === 0, w.sent.map(x => x.path).join(', '));
  await locked.reload();
  await locked.waitForSelector('#asl-btn', { timeout: 15000 });
  await locked.waitForTimeout(2000);
  ok('nor on reloading it', w.sent.length === 0, w.sent.map(x => x.path).join(', '));
  ok('the panel says when the lockout ends and when the rest does',
     /locked this account out \(lockout number 7\)/.test(await statusOf(locked)) && /rests until about/.test(await statusOf(locked)),
     await statusOf(locked));
  const history = await store(locked, 'asl_lockouts');
  ok('the lockout is written down once, however many times the page is looked at',
     history && history.length === 1 && history[0].n === 7, JSON.stringify(history));
  await locked.close();

  // FetLife's lockout is over; the rest is not. Pages load normally again.
  w.locked = false;
  const page0 = await w.open();
  await page0.evaluate(() => {
    const h = JSON.parse(localStorage.getItem('asl_hold'));
    h.endsAt = Date.now() - 60000;                 // ended a minute ago
    h.until = Date.now() + 16 * 3600000;
    localStorage.setItem('asl_hold', JSON.stringify(h));
    // A search and a run through the places both left "running".
    localStorage.setItem('asl_search_state', JSON.stringify({ active: true, scanned: 40, loads: 2, loadsWanted: 50,
      params: { delay: 1000, minAge: 18, maxAge: 200, genders: [], roles: [], activityDays: 90 } }));
  });
  w.sent.length = 0; w.dialogs.length = 0;
  const page = await w.open();
  await page.waitForTimeout(3000);
  ok('once the lockout ends nothing starts by itself: no photos are fetched',
     w.sent.length === 0, w.sent.map(x => x.path).join(', '));
  ok('and a search left running does not pick itself up',
     (await store(page, 'asl_search_state')).active === false);
  await page.evaluate(() => document.getElementById('asl-go').click());
  await page.waitForTimeout(800);
  await page.evaluate(() => document.getElementById('asl-check-activity').click());
  await page.waitForTimeout(800);
  await page.evaluate(() => document.getElementById('asl-queue-go').click());
  await page.waitForTimeout(1500);
  ok('Start Search, Check Activity and the places run all refuse, in words, with no "start anyway"',
     w.dialogs.length >= 3 && w.dialogs.every(d => /^Resting after lockout number 7 until about/.test(d)) &&
     !w.dialogs.some(d => /anyway/i.test(d)), w.dialogs.map(d => d.slice(0, 60)).join(' | '));
  ok('and none of them sends anything', w.sent.length === 0, w.sent.map(x => x.path).join(', '));
  ok('nor is a search or a queue left set to run',
     (await store(page, 'asl_search_state')).active === false && !((await store(page, 'asl_place_queue')) || {}).active);

  // The deliberate way out.
  await page.evaluate(() => document.querySelector('#asl-tabs button[data-t="settings"]').click());
  await page.waitForTimeout(300);
  const brake = await page.evaluate(() => document.getElementById('asl-brake').textContent);
  ok('Settings shows the rest and the lockout', /Resting after lockout number 7/.test(brake) && /Lockout 7, 16 hours, first seen/.test(brake), brake);
  ok('and offers to end the rest early', await page.evaluate(() => document.getElementById('asl-brake-release').style.display === 'block'));
  w.dialogs.length = 0;
  await page.evaluate(() => document.getElementById('asl-brake-release').click());
  await page.waitForTimeout(500);
  ok('which asks once, saying why the rest exists', w.dialogs.length === 1 && /End the rest early\?/.test(w.dialogs[0]));
  await page.evaluate(() => document.querySelector('#asl-tabs button[data-t="results"]').click());
  await page.evaluate(() => document.getElementById('asl-check-activity').click());
  await page.waitForTimeout(4000);
  ok('after that the tool runs again', w.sent.length > 0, w.sent.length + ' sent');
  await w.ctx.close();
}

// ---------------------------------------------------------------------------
console.log('\nA LOCKOUT THAT ARRIVES AS AN ANSWER, MID-CHECK');
{
  const w = await makeWorld({});
  const page = await w.open('/p/united-states/arizona/ajo/kinksters', false);
  await w.seed(page);
  await page.reload();
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  await page.evaluate(() => {
    document.getElementById('asl').classList.add('open');
    for (const id of ['asl-act-min', 'asl-act-max']) document.getElementById(id).value = '0.2';
    document.querySelector('#asl-tabs button[data-t="results"]').click();
    document.getElementById('asl-check-activity').click();
  });
  await page.waitForTimeout(1500);
  w.locked = true;                              // FetLife locks the account part way through
  const before = w.sent.length;
  await page.waitForTimeout(4000);
  const after = w.sent.length;
  await page.waitForTimeout(3000);
  ok('the check stops on the first lockout answer', after - before <= 1 && w.sent.length === after,
     (after - before) + ' sent after the lock, then ' + (w.sent.length - after) + ' more');
  const hold = await store(page, 'asl_hold');
  ok('and the hold is in force from that answer alone, read from its text',
     hold && hold.n === 7 && hold.endsAt > Date.now(), JSON.stringify(hold));
  // A second tab, opened on an ordinary page FetLife would still serve.
  w.locked = false; w.sent.length = 0;
  const other = await w.open();
  await other.waitForTimeout(2500);
  ok('another tab knows, and sends nothing either', w.sent.length === 0, w.sent.map(x => x.path).join(', '));
  await w.ctx.close();
}

// ---------------------------------------------------------------------------
console.log('\nTHE HOURLY CEILING');
{
  // An "hour" of six seconds and a ceiling of five, so the rest can be watched.
  const w = await makeWorld({ hourCap: 5, hourMs: 6000, sliceMs: 1000, dayCap: 1000000 });
  const page = await w.open('/p/united-states/arizona/ajo/kinksters', false);
  await w.seed(page);
  await page.reload();
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  const t0 = Date.now();
  await page.evaluate(() => {
    for (const id of ['asl-act-min', 'asl-act-max']) document.getElementById(id).value = '0.2';
    document.querySelector('#asl-tabs button[data-t="results"]').click();
    document.getElementById('asl-check-activity').click();
  });
  await page.waitForTimeout(3500);
  ok('a check of twelve people sends five requests and then stops to rest', w.sent.length === 5, w.sent.length + ' sent');
  ok('saying so, and until when', /Resting until about .*5 requests in the last hour, and 5 an hour is the most/.test(await statusOf(page)),
     await statusOf(page));
  // It carries on by itself as the window moves, never more than the ceiling in any one "hour".
  const until = Date.now() + 60000;
  while (Date.now() < until && w.sent.length < 12) await page.waitForTimeout(500);
  ok('it carries on by itself until everyone is checked', w.sent.length >= 12, w.sent.length + ' sent');
  let worst = 0;
  for (const a of w.sent) worst = Math.max(worst, w.sent.filter(b => b.t >= a.t && b.t < a.t + 5000).length);
  ok('and no stretch of an "hour" ever saw more than the ceiling', worst <= 5, 'worst 5s window: ' + worst);
  ok('so twelve people took at least two rests', Date.now() - t0 > 12000, Math.round((Date.now() - t0) / 1000) + 's');
  const ledger = await store(page, 'asl_req_ledger');
  const total = Object.values(ledger || {}).reduce((n, c) => n + (c[0] || 0), 0);
  ok('every request sent is in the ledger, which outlives the page', total === w.sent.length, total + ' in ledger, ' + w.sent.length + ' sent');
  await page.evaluate(() => document.querySelector('#asl-tabs button[data-t="settings"]').click());
  await page.waitForTimeout(300);
  ok('and Settings reads the count back', /Sent to FetLife by this tool: \d+ in the last hour \(it stops at 5\)/.test(
     await page.evaluate(() => document.getElementById('asl-brake').textContent)));
  await w.ctx.close();
}

// ---------------------------------------------------------------------------
console.log('\nPHOTOS ARE FETCHED FOR ONE TAB SOMEBODY IS LOOKING AT');
{
  const w = await makeWorld({});
  const seedPage = await w.open('/p/united-states/arizona/ajo/kinksters', false);
  await w.seed(seedPage);
  await seedPage.close();
  w.sent.length = 0;
  const shut = await w.open('/p/united-states/arizona/ajo/kinksters', false);
  await shut.evaluate(() => localStorage.setItem('asl_panel_open', '0'));
  await shut.waitForTimeout(3000);
  ok('with the panel shut, no photo is fetched', w.sent.length === 0, w.sent.map(x => x.path).join(', '));
  await shut.evaluate(() => {
    document.getElementById('asl').classList.add('open');
    document.querySelector('#asl-tabs button[data-t="results"]').click();
  });
  await shut.waitForTimeout(3000);
  ok('opened, it fetches them', w.sent.length > 0, w.sent.length + ' sent');
  await w.ctx.close();
}
{
  // The pace is one pace: a stretch of time with two tabs open must not see
  // more than a single tab at the same setting would send.
  const w = await makeWorld({ gapFloorMs: 1000 });
  const seedPage = await w.open('/p/united-states/arizona/ajo/kinksters', false);
  await w.seed(seedPage);
  await seedPage.close();
  w.sent.length = 0;
  const a = await w.open(), b = await w.open();
  for (const p of [a, b]) await p.evaluate(() => {
    for (const id of ['asl-act-min', 'asl-act-max']) document.getElementById(id).value = '1';
    document.querySelector('#asl-tabs button[data-t="results"]').click();
  });
  await a.bringToFront();
  await a.waitForTimeout(8000);
  let closest = Infinity;
  for (let i = 1; i < w.sent.length; i++) closest = Math.min(closest, w.sent[i].t - w.sent[i - 1].t);
  ok('two tabs open send at one tab\'s pace, not two', w.sent.length >= 3 && w.sent.length <= 9 && closest >= 800,
     w.sent.length + ' sent in 8s at one a second; closest pair ' + closest + 'ms');
  await w.ctx.close();
}

await browser.close();
console.log('\n' + (fails ? fails + ' of ' + checks + ' FAILED' : 'All ' + checks + ' brake checks passed.'));
process.exit(fails ? 1 : 0);
