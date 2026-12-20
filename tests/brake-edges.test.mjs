// The brake's edges: the ways it could have been got round or could have
// forgotten itself. Each check here failed on 9.21.0.
//  - a value left in the page's storage must not lift a ceiling in a real Chrome;
//  - a lockout far longer than any seen so far must be read as long, and one
//    that cannot be read at all must be guessed long, never short;
//  - the hold must outlive the page's storage being wiped;
//  - "too many requests" is one strike, not something to wait out and repeat;
//  - the lockout page must be noticed however late it appears.
// Every check counts REQUESTS at the network, not what a screen says.
import { chromium } from 'playwright';
import fs from 'fs';
import * as M from './mock-fetlife.mjs';

const SCRIPT = fs.readFileSync(process.env.ASL_SCRIPT || new URL('../fetlife-asl-search-activity-v7.user.js', import.meta.url), 'utf8');
function findChromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers';
  for (const dir of fs.readdirSync(root).filter(d => d.startsWith('chromium-')).sort().reverse())
    for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome'])
      if (fs.existsSync(root + '/' + dir + '/' + sub)) return root + '/' + dir + '/' + sub;
  throw new Error('no chromium under ' + root);
}
// Tampermonkey's own storage is stood in for by sessionStorage: like the real
// thing it is NOT the page's localStorage, so wiping that leaves it alone.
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
window.GM_getValue = function(k, d){ const v = sessionStorage.getItem('gm:' + k); return v === null ? d : v; };
window.GM_setValue = function(k, v){ sessionStorage.setItem('gm:' + k, v); };
window.unsafeWindow = window;
try { if (!localStorage.getItem('asl_wiped')) localStorage.setItem('asl_test_hooks', ${JSON.stringify(JSON.stringify(hooks))}); } catch (e) {}`;
const wrapped = hooks => shims(hooks) + `
(function(){ function go(){ ${SCRIPT} }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
})();`;

let fails = 0, checks = 0;
const ok = (label, cond, extra = '') => {
  checks++; if (!cond) fails++;
  console.log((cond ? '  PASS  ' : '  FAIL  ') + label + (extra && !cond ? '   [' + extra + ']' : ''));
};

const PEOPLE = Array.from({ length: 12 }, (_, i) => ({
  nickname: 'person' + i, age: 25 + i, gender: 'Female', role: 'sub',
  location: 'Phoenix, Arizona', url: 'https://fetlife.com/person' + i,
  batch: 1, batchPages: '1-1', foundAt: 1758000000000 + i,
}));

const lockedPage = inner => `<!doctype html><html><head><title>Temporarily Locked Out | FetLife</title></head><body>
  <h1>Temporarily Locked Out</h1>${inner}
  <h4>More info</h4><p>You've tripped our security system, and you've been temporarily locked out of your account.</p>
</body></html>`;
const SEVENTH = `<h4>Length of Lockout</h4><p>about 16 hours (7th lockout)</p>
  <h4>Lockout Ends</h4><p>in about 4 hours</p>`;

async function makeWorld(browser, hooks) {
  const world = { locked: null, refuse: false, sent: [], navs: [], dialogs: [] };
  world.ctx = await browser.newContext();
  await world.ctx.route('**://*fetlife.com/**', async route => {
    const req = route.request();
    const u = new URL(req.url());
    const cors = { 'Access-Control-Allow-Origin': '*' };
    if (u.hostname.endsWith('cdn.fetlife.com'))
      return route.fulfill({ status: 200, contentType: 'image/jpeg', body: M.jpegFor('x'), headers: cors });
    if (req.isNavigationRequest()) {
      world.navs.push(u.pathname);
      const slug = (u.pathname.match(/\/arizona\/([a-z-]+)\/kinksters/) || [])[1] || 'ajo';
      return route.fulfill({ status: 200, contentType: 'text/html',
        body: world.locked ? lockedPage(world.locked) : M.placePage(world.towns ? 'aguila' : slug === 'ajo' ? 'ajo' : 'aguila') });
    }
    world.sent.push({ t: Date.now(), path: u.pathname });
    if (world.gone)
      return route.fulfill({ status: 404, contentType: 'text/html', headers: cors, body: '<html><body>Not found</body></html>' });
    if (world.refuse)
      return route.fulfill({ status: 429, contentType: 'text/plain', headers: cors, body: 'Too Many Requests' });
    const act = u.pathname.match(/^\/(person\d+)\/activity/);
    if (act)
      return route.fulfill({ status: 200, contentType: 'application/json', headers: cors,
        body: JSON.stringify({ story_groups: [{ stories: [{ created_at: new Date(Date.now() - 86400000).toISOString(),
          author: { nickname: act[1], avatar_url: null } }] }] }) });
    return route.fulfill({ status: 200, contentType: 'text/html', headers: cors, body: '<html><body>profile</body></html>' });
  });
  await world.ctx.addInitScript({ content: wrapped(Object.assign({ gapFloorMs: 0, photoIdleMs: 300, budgetPollMs: 400, watchMs: 300 }, hooks)) });
  world.open = async (openPanel = true) => {
    const page = await world.ctx.newPage();
    page.on('dialog', d => { world.dialogs.push(d.message()); d.accept().catch(() => {}); });
    await page.goto('https://fetlife.com/p/united-states/arizona/ajo/kinksters');
    await page.waitForSelector('#asl-btn', { timeout: 15000 });
    await world.panel(page, openPanel);
    return page;
  };
  world.panel = (page, open) => page.evaluate(o => {
    document.getElementById('asl').classList.toggle('open', o);
    for (const id of ['asl-act-min', 'asl-act-max']) document.getElementById(id).value = '0.2';
  }, open);
  world.seed = page => page.evaluate(async people => {
    const d = await new Promise(r => { const q = indexedDB.open('asl_search_db'); q.onsuccess = () => r(q.result); });
    const tx = d.transaction(['results', 'seen'], 'readwrite');
    for (const p of people) { tx.objectStore('results').put(p); tx.objectStore('seen').put({ nickname: p.nickname }); }
    await new Promise(r => { tx.oncomplete = r; });
    d.close();
  }, PEOPLE);
  return world;
}
const store = (page, key) => page.evaluate(k => JSON.parse(localStorage.getItem(k) || 'null'), key);
const statusOf = page => page.evaluate(() => (document.getElementById('asl-status') || {}).textContent || '');
const settingsText = page => page.evaluate(() => {
  document.querySelector('#asl-tabs button[data-t="settings"]').click();
  return { brake: document.getElementById('asl-brake').textContent,
           release: document.getElementById('asl-brake-release').style.display };
});
const H = 3600000, D = 24 * H;
const browser = await chromium.launch({ executablePath: findChromium() });

// ---------------------------------------------------------------------------
console.log('\nNOTHING IN THE PAGE CAN LIFT A CEILING IN AN ORDINARY CHROME');
{
  // A browser that does not announce itself as driven by a test program, the
  // way the Chrome on a desk does not.
  const plain = await chromium.launch({ executablePath: findChromium(), args: ['--disable-blink-features=AutomationControlled'] });
  const w = await makeWorld(plain, { hourCap: 1000000, dayCap: 1000000, gapFloorMs: 0 });
  const page = await w.open(false);
  ok('(this browser looks like an ordinary one)', await page.evaluate(() => navigator.webdriver) === false);
  const s = await settingsText(page);
  ok('a "lift the ceilings" value left in the page\'s storage is ignored: the ceiling is the Steady one, 300 an hour and 2,000 a day',
     /it stops at 300\b/.test(s.brake) && /it stops at 2000\b/.test(s.brake) && /Ceiling: Steady\./.test(s.brake), s.brake);
  await plain.close();
}

// ---------------------------------------------------------------------------
console.log('\nA LOCKOUT LONGER THAN ANY SO FAR, AND ONE THAT CANNOT BE READ');
{
  const w = await makeWorld(browser, {});
  w.locked = `<h4>Length of Lockout</h4><p>about 1 month (13th lockout)</p><h4>Lockout Ends</h4><p>in about 1 month</p>`;
  const page = await w.open();
  await page.waitForTimeout(1200);
  const hold = await store(page, 'asl_hold');
  ok('"about 1 month" is read as a month, not as an hour',
     hold && hold.n === 13 && hold.lengthMs === 30 * D && hold.endsAt - Date.now() >= 30 * D - 60000,
     JSON.stringify(hold));
  ok('and the rest after it is at least as long again', hold && hold.until - hold.endsAt >= 30 * D, JSON.stringify(hold));
  ok('nothing was sent', w.sent.length === 0, w.sent.map(x => x.path).join(', '));
  await w.ctx.close();
}
{
  const w = await makeWorld(browser, {});
  const first = await w.open(false);
  await w.seed(first);
  // On record: the sixteen-hour one.
  await first.evaluate(() => localStorage.setItem('asl_lockouts', JSON.stringify([{ n: 7, lengthMs: 16 * 3600000, endsAt: Date.now() - 3600000, firstSeen: Date.now() - 20 * 3600000, lastSeen: Date.now() - 3600000, hourBefore: 0, dayBefore: 0 }])));
  await first.close();
  w.locked = '<p>Please come back later.</p>'; w.sent.length = 0;
  const page = await w.open();
  await page.waitForTimeout(1500);
  const hold = await store(page, 'asl_hold');
  ok('a lockout page with nothing readable on it is still a lockout',
     !!hold && hold.guessed === true, JSON.stringify(hold));
  ok('guessed LONG - double the longest on record - never an hour',
     hold && hold.endsAt - Date.now() >= 32 * H - 60000, hold && Math.round((hold.endsAt - Date.now()) / H) + ' hours');
  ok('nothing is sent from it', w.sent.length === 0, w.sent.map(x => x.path).join(', '));
  ok('and the panel says it could not be read', /could not be read for how long/.test(await statusOf(page)), await statusOf(page));
  const s = await settingsText(page);
  ok('a guess, unlike a lockout read off the page, can be ended by hand', s.release === 'block', s.release);
  await w.ctx.close();
}

// ---------------------------------------------------------------------------
console.log('\nTHE HOLD OUTLIVES THE PAGE\'S STORAGE');
{
  const w = await makeWorld(browser, {});
  const first = await w.open(false);
  await w.seed(first);
  await first.close();
  w.locked = SEVENTH;
  const page = await w.open();
  await page.waitForTimeout(1200);
  ok('(the lockout was read)', ((await store(page, 'asl_hold')) || {}).n === 7);
  // Everything FetLife's pages can reach is wiped - "clear site data", or the
  // site doing it itself on signing out. The people and photos are elsewhere.
  await page.evaluate(() => { localStorage.clear(); localStorage.setItem('asl_wiped', '1'); });
  w.locked = null; w.sent.length = 0; w.dialogs.length = 0;
  await page.goto('https://fetlife.com/p/united-states/arizona/ajo/kinksters');
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  await w.panel(page, true);
  await page.waitForTimeout(6000);
  ok('with the page\'s storage wiped and a panel full of people with no photo, still nothing is sent',
     w.sent.length === 0, w.sent.map(x => x.path).join(', '));
  await page.evaluate(() => document.getElementById('asl-check-activity').click());
  await page.waitForTimeout(800);
  ok('and Check Activity is still refused, naming the lockout',
     w.dialogs.some(d => /lockout number 7/.test(d)) && w.sent.length === 0, JSON.stringify(w.dialogs));
  await w.ctx.close();
}

// ---------------------------------------------------------------------------
console.log('\n"TOO MANY REQUESTS" IS ONE STRIKE');
{
  const w = await makeWorld(browser, {});
  const page = await w.open(false);
  await w.seed(page);
  await page.reload();
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  await w.panel(page, false);
  w.refuse = true; w.sent.length = 0;
  await page.evaluate(() => document.getElementById('asl-check-activity').click());
  await page.waitForTimeout(5000);
  const hold = await store(page, 'asl_hold');
  ok('one refused request and the check stops: nothing follows it',
     w.sent.length === 1, w.sent.map(x => x.path).join(', '));
  ok('the tool holds for an hour', hold && hold.refused === true && Math.abs(hold.until - Date.now() - H) < 60000, JSON.stringify(hold));
  const progress = await page.evaluate(() => document.getElementById('asl-activity-progress').textContent);
  ok('and says why', /too many requests/.test(progress) && /too many requests/.test(await statusOf(page)), progress);
  w.dialogs.length = 0;
  await page.evaluate(() => document.getElementById('asl-check-activity').click());
  await page.waitForTimeout(800);
  ok('starting again is refused in words, and sends nothing',
     w.dialogs.some(d => /too many requests/.test(d)) && w.sent.length === 1, JSON.stringify(w.dialogs));
  const s = await settingsText(page);
  ok('Settings records it, with what had been sent before it',
     /Refused \("too many requests"\)/.test(s.brake) && s.release === 'block', s.brake);
  ok('and the ceiling has dropped a step by itself, which Settings says',
     await page.evaluate(() => localStorage.getItem('asl_cap_level')) === 'careful' &&
     /lowered from Steady to Careful .*refused a request/.test(s.brake) && /it stops at 150\b/.test(s.brake) &&
     await page.evaluate(() => document.getElementById('asl-cap-level').value) === 'careful', s.brake);
  // Another tab opened during the hour.
  const other = await w.open();
  await other.waitForTimeout(2500);
  ok('another tab, panel open, sends nothing either', w.sent.length === 1, w.sent.map(x => x.path).join(', '));
  await w.ctx.close();
}

// ---------------------------------------------------------------------------
console.log('\nA RUN THROUGH THE PLACES IS COUNTED, PACED AND HELD TO THE CEILINGS');
{
  // Room for five requests in the hour. Every place is a small town whose
  // whole list arrives with the page, so the run is nothing but page loads -
  // which, until 9.21.1, nothing counted.
  const w = await makeWorld(browser, { hourCap: 5, dayCap: 1000, placePauseMs: 300 });
  w.towns = true;
  const page = await w.open(false);
  w.navs.length = 0;
  await page.evaluate(() => document.getElementById('asl-queue-go').click());
  await page.waitForTimeout(30000);
  const navs = w.navs.length;
  const counted = await page.evaluate(() => {
    const l = JSON.parse(localStorage.getItem('asl_req_ledger') || '{}');
    let n = 0;
    for (const k of Object.keys(l)) n += (l[k][0] || 0) + (l[k][1] || 0);
    return n;
  });
  ok('with room for five requests, the run opens no more than five places and then waits',
     navs >= 1 && navs <= 5, navs + ' places opened: ' + w.navs.slice(0, 8).join(', '));
  ok('every place opened is in the count', counted >= navs, counted + ' counted for ' + navs + ' opened');
  const said = await page.evaluate(() => ((document.getElementById('asl-status') || {}).textContent || '') + ' ' +
                                         ((document.getElementById('asl-crawl-banner') || {}).textContent || ''));
  ok('and it says it is resting, and until when', /Resting until about/.test(said), said.slice(0, 200));
  await w.ctx.close();
}
{
  // Every place lands somewhere else: signed out, or a block worded some way
  // this does not know. It used to walk every remaining place into it.
  const w = await makeWorld(browser, { placePauseMs: 300 });
  w.towns = true;
  const page = await w.open(false);
  await w.ctx.route('**://fetlife.com/p/**', route => route.request().isNavigationRequest()
    ? (w.navs.push('redirected'), route.fulfill({ status: 302, headers: { location: 'https://fetlife.com/users/sign_in' } }))
    : route.fallback());
  w.navs.length = 0;
  await page.evaluate(() => document.getElementById('asl-queue-go').click());
  await page.waitForTimeout(20000);
  const tried = w.navs.filter(x => x === 'redirected').length;
  const said = await page.evaluate(() => ((document.getElementById('asl-crawl-banner') || {}).textContent || '') + ' ' +
                                         ((document.getElementById('asl-status') || {}).textContent || ''));
  ok('when two places in a row land on another page, the run ends instead of trying the rest',
     tried === 2 && /two places in a row did not open/.test(said), tried + ' tried; ' + said.slice(0, 160));
  await w.ctx.close();
}

// ---------------------------------------------------------------------------
console.log('\nONE PROFILE, ONE REQUEST');
{
  // Twelve people who have all deleted their accounts, checked on a page that
  // has not yet learned which way of asking FetLife accepts.
  const w = await makeWorld(browser, {});
  const page = await w.open(false);
  await w.seed(page);
  await page.reload();
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  await w.panel(page, false);
  w.gone = true; w.sent.length = 0;
  await page.evaluate(() => document.getElementById('asl-check-activity').click());
  for (let i = 0; i < 60 && !/complete/i.test(await statusOf(page)); i++) await page.waitForTimeout(500);
  ok('a deleted profile costs one request, not one for every way of asking (twelve people, twelve requests)',
     w.sent.length === 12, w.sent.length + ' requests: ' + w.sent.slice(0, 7).map(x => x.path).join(', '));
  await w.ctx.close();
}

// ---------------------------------------------------------------------------
console.log('\nTHE LOCKOUT PAGE, NOTICED HOWEVER LATE IT APPEARS');
{
  const w = await makeWorld(browser, {});
  const page = await w.open(false);
  await w.seed(page);
  await page.reload();
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  await w.panel(page, false);
  w.sent.length = 0;
  // FetLife swaps the page for its lockout notice without a reload.
  await page.evaluate(inner => {
    document.title = 'Temporarily Locked Out | FetLife';
    document.body.insertAdjacentHTML('afterbegin', '<h1>Temporarily Locked Out</h1>' + inner);
  }, SEVENTH);
  await page.waitForTimeout(1500);
  const hold = await store(page, 'asl_hold');
  ok('a lockout notice that appears after the page loaded is read', hold && hold.n === 7 && hold.lengthMs === 16 * H, JSON.stringify(hold));
  await w.panel(page, true);
  await page.waitForTimeout(2500);
  ok('and opening the panel on it sends nothing', w.sent.length === 0, w.sent.map(x => x.path).join(', '));
  await w.ctx.close();
}

// ---------------------------------------------------------------------------
console.log('\nTHE CEILING IS A CHOICE IN SETTINGS, AND RAISING IT ENDS THE REST');
{
  // Every level a twentieth of its size, so each can be reached with twelve
  // people: Careful 8 an hour, Steady 15, Fast 25. Each person here costs two
  // requests - the activity, then the profile page for a photo.
  const w = await makeWorld(browser, { capDiv: 20 });
  const page = await w.open(false);
  await w.seed(page);
  await page.evaluate(() => localStorage.setItem('asl_cap_level', 'careful'));
  await page.reload();
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  await w.panel(page, false);
  w.sent.length = 0;
  await page.evaluate(() => document.getElementById('asl-check-activity').click());
  await page.waitForTimeout(4000);
  ok('on Careful a check of twelve people sends eight requests and rests', w.sent.length === 8, w.sent.length + ' sent');
  ok('saying where the ceiling can be changed', /Resting until about .*8 requests in the last hour, and 8 an hour is the most.*raised in Settings/.test(await statusOf(page)),
     await statusOf(page));
  const choose = k => page.evaluate(v => { const el = document.getElementById('asl-cap-level'); el.value = v; el.dispatchEvent(new Event('change')); }, k);
  await choose('steady');
  await page.waitForTimeout(4000);
  ok('choosing Steady carries the same check on at once, to fifteen and no further', w.sent.length === 15, w.sent.length + ' sent');
  await choose('fast');
  const until = Date.now() + 15000;
  while (Date.now() < until && w.sent.length < 24) await page.waitForTimeout(300);
  await page.waitForTimeout(1500);
  ok('choosing Fast lets it finish: twelve people, activity and photo page each', w.sent.length === 24 && w.sent.filter(x => /activity/.test(x.path)).length === 12, w.sent.map(x => x.path).join(' '));
  let s = await settingsText(page);
  ok('Settings names the level and its ceiling', /it stops at 25\b/.test(s.brake) && /Ceiling: Fast\./.test(s.brake), s.brake);
  await page.evaluate(() => localStorage.setItem('asl_cap_level', 'unlimited'));
  s = await settingsText(page);
  ok('a level that is not one of the three is not a level: back to Steady', /it stops at 15\b/.test(s.brake) && /Ceiling: Steady\./.test(s.brake), s.brake);
  // A lockout seen for the first time takes the ceiling down a step.
  await page.evaluate(() => localStorage.setItem('asl_cap_level', 'fast'));
  w.locked = SEVENTH;
  await page.reload();
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  await page.waitForTimeout(800);
  ok('a new lockout lowers the ceiling one step', await page.evaluate(() => localStorage.getItem('asl_cap_level')) === 'steady',
     await page.evaluate(() => localStorage.getItem('asl_cap_level')));
  await page.reload();
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  await page.waitForTimeout(800);
  ok('and the same lockout seen again does not lower it twice', await page.evaluate(() => localStorage.getItem('asl_cap_level')) === 'steady',
     await page.evaluate(() => localStorage.getItem('asl_cap_level')));
  s = await settingsText(page);
  ok('Settings says it was lowered and why', /lowered from Fast to Steady .*locked the account out/.test(s.brake), s.brake);
  await w.ctx.close();
}

await browser.close();
console.log('\n' + (fails ? fails + ' of ' + checks + ' brake-edge checks FAILED' : 'All ' + checks + ' brake-edge checks passed.'));
process.exit(fails ? 1 : 0);
