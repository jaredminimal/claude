// Reproduces the reported symptom: FetLife ignores ?page= and keeps serving
// page one. The crawl must notice and stop saying why, not walk 500 copies.
import { chromium } from 'playwright';
import fs from 'fs';
import * as M from './mock-fetlife.mjs';
const SCRIPT = fs.readFileSync(new URL('../fetlife-asl-search-activity-v7.user.js', import.meta.url),'utf8');
const SHIMS = `
window.__req = [];
window.GM_xmlhttpRequest = function(opts){
  const h = Object.assign({}, opts.headers||{});
  if (h.Referer){ h['x-asl-referer'] = h.Referer; delete h.Referer; }
  window.__req.push(opts.url);
  fetch(opts.url, { method: opts.method||'GET', headers: h }).then(async r => {
    const o = { status: r.status, finalUrl: r.url };
    if (opts.responseType === 'arraybuffer') o.response = await r.arrayBuffer();
    else o.responseText = await r.text();
    opts.onload && opts.onload(o);
  }).catch(e => opts.onerror && opts.onerror(e));
};
window.unsafeWindow = window;
try { localStorage.setItem('asl_test_hooks', JSON.stringify({growWaits:[2500,3000,3500],coolMs:1500,placePauseMs:500,nudgeMs:600,delayMs:1000,fullBatch:8,restEvery:1000,gapFloorMs:0,hourCap:1000000,dayCap:1000000,photoIdleMs:300})); } catch (e) {}`;
const WRAPPED = SHIMS + `
(function(){ function go(){ ${SCRIPT} }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
})();`;

let MODE = 'broken';
let served = [];
let servedPaths = [];
let fails = 0, checks = 0;
const ok = (label, cond, extra='') => {
  checks++; if (!cond) fails++;
  console.log((cond ? '  PASS  ' : '  FAIL  ') + label + (extra && !cond ? '   [' + extra + ']' : ''));
};
function findChromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers';
  for (const dir of fs.readdirSync(root).filter(d => d.startsWith('chromium-')).sort().reverse())
    for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome'])
      if (fs.existsSync(root + '/' + dir + '/' + sub)) return root + '/' + dir + '/' + sub;
  throw new Error('no chromium under ' + root);
}
const browser = await chromium.launch({ executablePath: findChromium() });
// Every crawl gets its OWN browser context, and so its own empty database.
// Sharing one made every later "everyone was stored" check pass on the
// profiles an earlier crawl had already saved.
async function freshContext() {
const ctx = await browser.newContext();
await ctx.route('**://*fetlife.com/**', async route => {
  const u = new URL(route.request().url());
  const cors = { 'Access-Control-Allow-Origin': '*' };
  if (u.hostname.endsWith('cdn.fetlife.com'))
    return route.fulfill({ status:200, contentType:'image/jpeg', body:M.jpegFor('x'), headers:cors });
  if (u.pathname.includes('throttle-probe'))
    return route.fulfill({ status:429, contentType:'text/plain', body:'slow down' });
  if (MODE === 'places' && u.pathname.includes('/kinksters')) {
    const slug = (u.pathname.match(/\/arizona\/([a-z-]+)\/kinksters/) || [])[1] || '';
    servedPaths.push(slug || '(state)');
    return route.fulfill({ status:200, contentType:'text/html',
      body: slug === 'lockedtown' ? M.lockedPage() : M.placePage(slug) });
  }
  if (u.pathname.includes('/kinksters')) {
    const asked = parseInt(u.searchParams.get('page') || '1', 10);
    served.push(asked);
    // 'infinite' is FetLife as it is now: one page that grows as you scroll.
    const shapes = { infinite: 'scroll', showmore: 'button', mixed: 'mixed', container: 'container', flaky: 'flaky', counted: 'counted', throttled: 'throttled', refusing: 'refusing', slowcards: 'slowcards' };
    if (shapes[MODE])
      return route.fulfill({ status:200, contentType:'text/html',
        body:M.infiniteKinkstersPage(shapes[MODE]) });
    // 'broken' is a paging page that stopped honouring ?page=.
    const give = MODE === 'broken' ? 1 : asked;
    return route.fulfill({ status:200, contentType:'text/html', body:M.kinkstersPage(give) });
  }
  return route.fulfill({ status:200, contentType:'text/html', body:'<html><body>ok</body></html>' });
});
await ctx.addInitScript({ content: WRAPPED });
// Hooks for one test only, laid over the usual ones before the script reads them.
if (EXTRA_HOOKS) await ctx.addInitScript({ content: `try { localStorage.setItem('asl_test_hooks', JSON.stringify(Object.assign(JSON.parse(localStorage.getItem('asl_test_hooks') || '{}'), ${JSON.stringify(EXTRA_HOOKS)}))); } catch (e) {}` });
return ctx;
}
let EXTRA_HOOKS = null;
async function crawl(mode, loads) {
  MODE = mode; served = [];
  const ctx = await freshContext();
  const page = await ctx.newPage();
  await page.goto('https://fetlife.com/p/united-states/arizona/kinksters');
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  // Click through the DOM: in the scrolled panel the speed slider overlaps the
  // button, and the gesture is not what this test is about.
  await page.evaluate(() => document.getElementById('asl-btn').click());
  await page.evaluate(n => { window.__loadLimit = n; }, loads || 500);
  await page.evaluate(() => {
    localStorage.removeItem('asl_search_state');
    document.getElementById('asl-spd').value = '1';
    document.getElementById('asl-mp').value = String(window.__loadLimit || 500);
    document.getElementById('asl-activity').value = '0';
    document.querySelectorAll('#asl-g input').forEach(c => { c.checked = true; });
  });
  await page.evaluate(() => document.getElementById('asl-go').click());
  const until = Date.now() + 240000;
  let state = null, sawRunningBanner = false;
  while (Date.now() < until) {
    state = await page.evaluate(() => {
      const s = (() => { try { return JSON.parse(localStorage.getItem('asl_search_state')||'{}'); } catch(e){ return {}; } })();
      const b = document.getElementById('asl-crawl-banner');
      return { active: !!s.active, delay: (s.params || {}).delay, banner: b ? b.textContent : '',
               status: (document.getElementById('asl-status')||{}).textContent || '' };
    }).catch(() => null);
    if (state && !state.active) break;
    if (state && state.active && await page.evaluate(() =>
          !!document.getElementById('asl-banner-stop')).catch(() => false)) sawRunningBanner = true;
    await page.waitForTimeout(800);
  }
  const stored = await page.evaluate(async () => {
    const db = await new Promise(r => { const q = indexedDB.open('asl_search_db'); q.onsuccess = () => r(q.result); });
    const rows = await new Promise(r => { const t = db.transaction('results','readonly').objectStore('results').getAll(); t.onsuccess = () => r(t.result); });
    db.close(); return rows.length;
  }).catch(() => -1);
  const clicks = await page.evaluate(() => window.__clicks || 0).catch(() => 0);
  // What the brake wrote down: requests counted for the search, any hold.
  const brake = await page.evaluate(() => {
    const j = k => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } };
    const l = j('asl_req_ledger') || {};
    let n = 0;
    for (const k of Object.keys(l)) n += (l[k][1] || 0);
    return { crawl: n, hold: j('asl_hold'), blind: parseInt(localStorage.getItem('asl_blind_loads') || '0', 10) || 0 };
  }).catch(() => ({ crawl: -1, hold: null, blind: -1 }));
  // The address book: what the page's own requests looked like, as stored and
  // as the Settings tab reads it back.
  await page.waitForTimeout(1800);
  const noted = await page.evaluate(async () => {
    const tab = document.querySelector('#asl-tabs button[data-t="settings"]');
    if (tab) tab.click();
    let copied = '';
    try {
      navigator.clipboard.writeText = async t => { copied = t; };
      document.getElementById('asl-shapes-copy').click();
      await new Promise(r => setTimeout(r, 50));
    } catch (e) { copied = 'ERR ' + e.message; }
    return {
      shapes: (() => { try { return JSON.parse(localStorage.getItem('asl_request_shapes2') || '{}'); } catch (e) { return null; } })(),
      readout: (document.getElementById('asl-shapes') || {}).textContent || '',
      copyShown: (document.getElementById('asl-shapes-copy') || { style: {} }).style.display,
      copied,
    };
  }).catch(e => ({ shapes: null, readout: 'ERR ' + e.message, copied: '' }));
  await page.close();
  await ctx.close();
  return { ...state, served: served.slice(), stored, clicks, sawRunningBanner, noted, brake };
}

console.log('\nPAGINATION');
// The reported symptom: FetLife ignores ?page= and serves page one forever.
const broken = await crawl('broken');
ok('a site that keeps serving page one is noticed, not walked 500 times',
   broken.served.length <= 3, 'requested ' + JSON.stringify(broken.served));
ok('the crawl stops', !broken.active);
ok('and the banner says why, naming the address',
   /served the same \d+ people again/.test(broken.banner) &&
   broken.banner.includes('fetlife.com'), broken.banner.slice(0, 160));
ok('the message is on the Search tab too', /served the same/.test(broken.status));
// When nothing works the message has to carry what was tried, because a
// screenshot of it is the only debugging channel there is.
ok('and it says what the scrolling saw, so a screenshot is enough to debug from',
   /Scrolling added nothing \(the page was scrolled to \d+ of \d+/.test(broken.banner) &&
   /no Show more was found/.test(broken.banner) && /\d+ profiles on the page/.test(broken.banner),
   broken.banner.slice(0, 220));

// And the guard must not fire on a site that paginates properly.
const working = await crawl('working');
ok('a healthy site is crawled right through', working.served.length >= 4,
   JSON.stringify(working.served));
ok('and finishes normally, with no halt banner',
   !working.active && !/served the same/.test(working.banner) &&
   /Done!/.test(working.status), working.status.slice(0, 120));

// Turning a page is a request to FetLife like any other. Until 9.21.1 none of
// them were counted, so a paging search ran with no ceiling at all.
ok('every page the search turned to is counted against the ceilings',
   working.brake.crawl >= working.served.length - 1 && working.served.length >= 4,
   working.brake.crawl + ' counted for ' + working.served.length + ' pages served');

// The page FetLife actually serves now: no pager, no next link, ?page= ignored,
// more people appended as the bottom comes into view. Crawling it means
// scrolling, and never navigating.
const infinite = await crawl('infinite', 10);
// This mock list grows without asking any server, so the request meter sees
// nothing - which is exactly what would happen if FetLife's list asked in a
// way the meter cannot see. The ceilings must not depend on the meter.
const grows = Math.min(10, Math.ceil(M.PROFILES.length / M.SCROLL_BATCH)) - 1;
ok('every load of a growing list counts for at least one request, even when the meter saw none',
   infinite.brake.crawl >= grows && infinite.brake.blind >= grows,
   infinite.brake.crawl + ' counted, ' + infinite.brake.blind + ' unseen, for ' + grows + ' loads');
ok('an infinite-scroll page is crawled by scrolling, without navigating',
   infinite.served.length === 1, 'requested the page ' + infinite.served.length + ' times');
ok('and everyone on it is collected, not just the first screenful',
   infinite.stored === M.PROFILES.length,
   infinite.stored + ' of ' + M.PROFILES.length + ' stored');
ok('it finishes on its own when the page stops growing',
   !infinite.active && /Done!/.test(infinite.status), infinite.status.slice(0, 120));
ok('with no halt banner', !/served the same/.test(infinite.banner), infinite.banner.slice(0, 120));

// The other half of the same list: nothing loads until "Show more" is pressed.
const button = await crawl('showmore', 10);
ok('a "Show more" list is crawled by pressing it',
   button.stored === M.PROFILES.length,
   button.stored + ' of ' + M.PROFILES.length + ' stored');
ok('without navigating anywhere', button.served.length === 1,
   'requested the page ' + button.served.length + ' times');
ok('pressing it once per batch, not in a storm',
   button.clicks >= 2 && button.clicks <= 6, button.clicks + ' clicks for 3 batches');
ok('and it finishes cleanly',
   !button.active && /Done!/.test(button.status), button.status.slice(0, 120));

// What the live page actually does: it appends on its own for a while, then
// stops and puts up a "Show more" instead. One crawl has to do both.
const mixed = await crawl('mixed', 10);
ok('a list that auto-loads and THEN wants a button is crawled all the way',
   mixed.stored === M.PROFILES.length,
   mixed.stored + ' of ' + M.PROFILES.length + ' stored');
// One press per batch. The last one is the probe that proves the list is
// finished, and it only happens because this mock leaves the button up.
// One press loads the last batch. Then the end of the list is asked three
// times, one press each, a full wait apart - this mock leaves its button up.
ok('the button is pressed once per attempt, never in a burst',
   mixed.clicks >= 1 && mixed.clicks <= 4,
   mixed.clicks + ' clicks (1 to load the last batch, at most 3 to confirm the end)');
ok('still without navigating', mixed.served.length === 1,
   'requested the page ' + mixed.served.length + ' times');
ok('and it finishes cleanly',
   !mixed.active && /Done!/.test(mixed.status), mixed.status.slice(0, 120));

// A list that scrolls inside its own box. Scrolling the window does nothing
// at all there, which looks exactly like "I press Start and nothing happens".
const boxed = await crawl('container', 10);
ok('a list that scrolls inside its own container is crawled too',
   boxed.stored === M.PROFILES.length, boxed.stored + ' of ' + M.PROFILES.length + ' stored');
ok('without navigating', boxed.served.length === 1,
   'requested the page ' + boxed.served.length + ' times');

// A search that ends has to say why: "you asked for this many" and "FetLife
// stopped handing people over" look the same from outside.
ok('a search that ran out of list says so, and what it tried',
   /stopped loading more people after 3 tries \(the page was scrolled to/.test(infinite.banner),
   infinite.banner.slice(0, 200));
ok('and describes what is at the bottom of the page, for a screenshot to carry',
   /below the last profile the page reads "loading more/.test(infinite.banner) &&
   /controls there: none/.test(infinite.banner), infinite.banner.slice(-200));
ok('a scrolling search shows its counter and a Stop button while it runs',
   infinite.sawRunningBanner === true, 'running banner seen: ' + infinite.sawRunningBanner);
const capped = await crawl('infinite', 2);
ok('a search that hit its load limit stops there', capped.stored === 2 * M.SCROLL_BATCH,
   capped.stored + ' stored');
ok('and says it was the limit, not the list',
   /reached the 2 loads you asked for/.test(capped.banner) &&
   /reached the 2 loads you asked for/.test(capped.status), capped.banner.slice(0, 160));

// One slow answer is not the end of the list. This page goes quiet for 14s
// after its second lot - longer than a single wait - and then carries on.
const flaky = await crawl('flaky', 10);
ok('a list that goes quiet for a while is waited for, not abandoned',
   flaky.stored === M.PROFILES.length, flaky.stored + ' of ' + M.PROFILES.length + ' stored');

// A search and an activity check never run together. The page no longer
// reloads between loads, so a check left running by the last search is still
// alive when the next one starts.
{
  MODE = 'infinite'; served = [];
  const ctx = await freshContext();
  const page = await ctx.newPage();
  await page.goto('https://fetlife.com/p/united-states/arizona/kinksters');
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  const start = loads => page.evaluate(n => {
    document.getElementById('asl').classList.add('open');
    document.getElementById('asl-spd').value = '1';
    document.getElementById('asl-mp').value = String(n);
    document.getElementById('asl-activity').value = '90';
    document.getElementById('asl-act-min').value = '1';
    document.getElementById('asl-act-max').value = '1';
    document.querySelectorAll('#asl-g input').forEach(c => { c.checked = true; });
    document.getElementById('asl-go').click();
  }, loads);
  const acts = () => page.evaluate(() => window.__req.filter(u => /\/activity/.test(u)).length);
  await start(1);                       // one load, then the check starts by itself
  await page.waitForFunction(
    () => document.getElementById('asl-stop-activity').style.display === 'block', null, { timeout: 30000 });
  await start(10);                      // a second search, with that check mid-run
  await page.waitForTimeout(2500);      // let a request already in flight land
  const base = await acts();
  let during = base, checkAlive = null;
  for (let i = 0; i < 90; i++) {
    const st = await page.evaluate(() => ({
      active: !!JSON.parse(localStorage.getItem('asl_search_state') || '{}').active,
      stop: document.getElementById('asl-stop-activity').style.display }));
    if (!st.active) break;
    if (checkAlive === null) checkAlive = st.stop === 'block';
    during = Math.max(during, await acts());
    await page.waitForTimeout(1000);
  }
  ok('starting a search stops an activity check that is still running', checkAlive === false,
     'check still running: ' + checkAlive);
  ok('and nothing asks FetLife for activity while the search runs', during === base,
     base + ' requests before, ' + during + ' by the end');
  await ctx.close();
}

// ---- being interrupted -----------------------------------------------------
// Start a scrolling search and hand back the page once it is under way.
async function startedSearch(loads) {
  MODE = 'infinite'; served = [];
  const ctx = await freshContext();
  const page = await ctx.newPage();
  await page.goto('https://fetlife.com/p/united-states/arizona/kinksters');
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  await page.evaluate(n => {
    document.getElementById('asl').classList.add('open');
    document.getElementById('asl-spd').value = '1';
    document.getElementById('asl-mp').value = String(n);
    document.getElementById('asl-activity').value = '0';
    document.querySelectorAll('#asl-g input').forEach(c => { c.checked = true; });
    document.getElementById('asl-go').click();
  }, loads);
  await page.waitForFunction(
    () => (JSON.parse(localStorage.getItem('asl_search_state') || '{}').loads || 0) >= 1, null, { timeout: 30000 });
  return { ctx, page };
}
const searchState = page => page.evaluate(async () => {
  const s = JSON.parse(localStorage.getItem('asl_search_state') || '{}');
  const db = await new Promise(r => { const q = indexedDB.open('asl_search_db'); q.onsuccess = () => r(q.result); });
  const rows = await new Promise(r => { const t = db.transaction('results','readonly').objectStore('results').getAll(); t.onsuccess = () => r(t.result); });
  db.close();
  const b = document.getElementById('asl-crawl-banner');
  return { active: !!s.active, loads: s.loads || 0, stored: rows.length, banner: b ? b.textContent : '',
           status: (document.getElementById('asl-status') || {}).textContent || '',
           cards: document.querySelectorAll('[data-member-card]').length };
});
async function untilDone(page, ms) {
  const until = Date.now() + ms; let st = null;
  while (Date.now() < until) {
    st = await searchState(page).catch(() => null);
    if (st && !st.active) break;
    await page.waitForTimeout(1000);
  }
  return st;
}

// A reload mid-search (which is also what coming Back to the list amounts to).
// The same first people after a reload used to be read as a failed page turn.
{
  const { ctx, page } = await startedSearch(10);
  await page.reload();
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  const st = await untilDone(page, 240000);
  ok('a search interrupted by a reload picks up again instead of stopping',
     st.stored === M.PROFILES.length, st.stored + ' of ' + M.PROFILES.length + ' stored');
  ok('and is not mistaken for a page turn that failed',
     !/could not get more people/.test(st.banner) && /Done!/.test(st.status), st.banner.slice(0, 140));
  ok('scrolling back through people already scanned does not use up the load limit',
     st.loads <= 4, st.loads + ' loads counted for 3 batches');
  await ctx.close();
}

// Leaving for another page WITHOUT a reload, the way FetLife moves between
// pages, then coming back. The search waits; it does not scroll the other
// page, and it does not call itself finished.
{
  const { ctx, page } = await startedSearch(10);
  await page.evaluate(() => history.pushState({}, '', '/member3'));
  await page.waitForTimeout(3000);
  const away1 = await searchState(page);
  await page.waitForTimeout(3000);
  const away2 = await searchState(page);
  ok('on another page the search pauses and says so',
     away2.active && /Search paused/.test(away2.banner), away2.banner.slice(0, 120));
  ok('and leaves that page alone', away2.cards === away1.cards,
     away1.cards + ' cards, then ' + away2.cards);
  await page.evaluate(() => history.back());
  const st = await untilDone(page, 240000);
  ok('coming back, it carries on to the end',
     st.stored === M.PROFILES.length && /Done!/.test(st.status),
     st.stored + ' of ' + M.PROFILES.length + ' stored');
  await ctx.close();
}

// FetLife putting an old picture of the page back: every node replaced by a
// copy with no listeners. The panel and the Stop button looked right and did
// nothing.
{
  const { ctx, page } = await startedSearch(10);
  await page.waitForSelector('#asl-banner-stop', { timeout: 10000 });
  await page.evaluate(() => { document.body.innerHTML = document.body.innerHTML; });
  await page.waitForTimeout(2500);
  await page.click('#asl-banner-stop');
  await page.waitForTimeout(1500);
  const st = await searchState(page);
  ok('Stop Search still stops the search after the page was swapped for a copy',
     !st.active, 'still active: ' + st.active);
  const before = await page.evaluate(() => document.getElementById('asl').classList.contains('open'));
  await page.evaluate(() => document.getElementById('asl-btn').click());
  const after = await page.evaluate(() => document.getElementById('asl').classList.contains('open'));
  ok('and the ASL button works again', before !== after, before + ' -> ' + after);
  await ctx.close();
}

// ---- knowing where a list ends, and being told to slow down -----------------
{
  const t0 = Date.now();
  const counted = await crawl('counted', 10);
  ok('a list that says how many people it holds ends when it has them all, without waiting to see',
     counted.stored === M.PROFILES.length && /reached the end of the list: all \d+ people/.test(counted.banner) &&
     Date.now() - t0 < 25000,
     counted.stored + ' stored in ' + Math.round((Date.now() - t0) / 1000) + 's: ' + counted.banner.slice(0, 120));
}
{
  const throttled = await crawl('throttled', 10);
  // It used to wait a minute, slow down and carry on, three times over. After
  // seven lockouts a refusal is one strike.
  ok('a "too many requests" answer ends the search at once, keeping what it had',
     !throttled.active && throttled.stored === 2 * M.SCROLL_BATCH,
     throttled.stored + ' stored, active ' + throttled.active);
  ok('and the whole tool holds for an hour, saying why',
     !!throttled.brake.hold && throttled.brake.hold.refused === true &&
     Math.abs(throttled.brake.hold.until - Date.now() - 3600000) < 300000 &&
     /too many requests/.test(throttled.banner),
     JSON.stringify(throttled.brake.hold) + ' ' + throttled.banner.slice(-170));
  // The page asked /p/throttle-probe itself; nothing in the script did.
  const rec = (throttled.noted.shapes || {})['/p/throttle-probe'];
  ok('the request the page made by itself is written down, with what came back',
     !!rec && rec.n === 1 && rec.via === 'fetch' && rec.ex === '/p/throttle-probe',
     JSON.stringify(throttled.noted.shapes));
  ok('and the Settings tab shows it, with a copy that carries the detail',
     /1 kind of request noted/.test(throttled.noted.readout) &&
     throttled.noted.readout.includes('1x  /p/throttle-probe') &&
     throttled.noted.copyShown === 'block' &&
     throttled.noted.copied.includes('example: /p/throttle-probe'),
     throttled.noted.readout + ' | ' + throttled.noted.copied);
}

{
  const refusing = await crawl('refusing', 10);
  // Each refused ask carried a different number in its query string: one kind.
  const kinds = Object.keys(refusing.noted.shapes || {});
  ok('a request that carries a number is written down with the number masked',
     kinds.length === 1 && kinds[0] === '/p/throttle-probe?#' &&
     refusing.noted.shapes[kinds[0]].n >= 1,
     JSON.stringify(refusing.noted.shapes));
  ok('a list that refuses is not asked again and again: the search ends on the first refusal',
     !refusing.active && /too many requests/.test(refusing.banner) &&
     refusing.noted.shapes[kinds[0]].n <= 2 && refusing.stored === 2 * M.SCROLL_BATCH,
     refusing.stored + ' stored, asked ' + (refusing.noted.shapes[kinds[0]] || {}).n + ' times; ' + refusing.banner.slice(0, 120));
}

// A tab that is hidden or covered. FetLife does not load more there, so the
// search waits instead of counting that as the list having ended.
{
  const { ctx, page } = await startedSearch(10);
  await page.evaluate(() => {
    window.__hide = true;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__hide });
  });
  await page.waitForTimeout(4000);
  const h1 = await searchState(page);
  await page.waitForTimeout(8000);          // longer than every wait added together
  const h2 = await searchState(page);
  ok('on a hidden tab the search pauses and says so',
     h2.active && /Paused: this tab is hidden/.test(h2.banner), h2.banner.slice(0, 100));
  ok('and does not prod the list while it cannot be seen', h2.cards === h1.cards,
     h1.cards + ' cards, then ' + h2.cards);
  await page.evaluate(() => { window.__hide = false; });
  const st = await untilDone(page, 120000);
  ok('visible again, it carries on to the end', st.stored === M.PROFILES.length,
     st.stored + ' of ' + M.PROFILES.length + ' stored');
  await ctx.close();
}

// ---- many places in a row ----------------------------------------------------
async function runPlaces(names) {
  MODE = 'places'; served = []; servedPaths = [];
  const ctx = await freshContext();
  const page = await ctx.newPage();
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.goto('https://fetlife.com/p/united-states/arizona/kinksters');
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  await page.evaluate(list => {
    localStorage.setItem('asl_places', JSON.stringify(list.map(n => ({
      name: n, url: 'https://fetlife.com/p/united-states/arizona/' + n.toLowerCase(), on: true }))));
  }, names);
  await page.reload();
  await page.waitForSelector('#asl-queue-go', { state: 'attached', timeout: 15000 });
  servedPaths = [];
  await page.evaluate(() => {
    document.getElementById('asl-activity').value = '0';
    document.querySelectorAll('#asl-g input').forEach(c => { c.checked = true; });
    document.getElementById('asl-queue-go').click();
  });
  const until = Date.now() + 150000; let q = null;
  while (Date.now() < until) {
    q = await page.evaluate(() => JSON.parse(localStorage.getItem('asl_place_queue') || 'null')).catch(() => null);
    if (q && !q.active) break;
    await page.waitForTimeout(1000);
  }
  await page.waitForTimeout(1500);
  const st = await searchState(page).catch(() => ({}));
  const locked = await page.evaluate(() => localStorage.getItem('asl_last_lockout')).catch(() => null);
  const ticks = await page.evaluate(() => document.querySelectorAll('#asl-places input').length).catch(() => -1);
  await ctx.close();
  return { q, st, paths: servedPaths.slice(), locked, ticks };
}
{
  const r = await runPlaces(['Aguila', 'Ajo', 'Alpine']);
  ok('the queue visits every ticked place, in order, without being driven',
     r.paths.join(',') === 'aguila,ajo,alpine', r.paths.join(','));
  ok('each place is read to its end and noted',
     r.q && r.q.done.length === 3 && r.q.done[0].matches === 3 && r.q.done[1].scanned === 0 &&
     r.q.done[2].matches === 5, JSON.stringify(r.q && r.q.done.map(d => [d.name, d.scanned, d.matches])));
  ok('everyone from every place is stored', r.st.stored === 8, r.st.stored + ' stored');
  ok('and it says when the whole run is finished',
     /All 3 places searched: 8 people scanned, 8 new matches/.test(r.st.banner), (r.st.banner || '').slice(0, 140));
  ok('a small town is not mistaken for a list that was cut short',
     r.q && r.q.done.every(d => !d.short), JSON.stringify(r.q && r.q.done.map(d => d.why)));
}
{
  // The second place answers with FetLife's lockout page. The two made-up
  // towns have no distance from Phoenix, so they come after the real one, in
  // the order given.
  const r = await runPlaces(['Aguila', 'Lockedtown', 'Aftertown']);
  ok('a lockout page stops the whole run', r.q && !r.q.active && /locked this account out.*nothing (is being|will be) sent/i.test(r.st.banner || ''),
     (r.st.banner || '').slice(0, 120));
  ok('and nothing is asked for after it', r.paths.join(',') === 'aguila,lockedtown', r.paths.join(','));
  ok('and the lockout is remembered, so the next start asks first', !!r.locked, String(r.locked));
}

// ---------------------------------------------------------------------------
console.log('\nA CARD THAT IS STILL BEING DRAWN IS WAITED FOR, NOT READ AS "NO AGE"');
{
  // Until 9.22.1 a card was read the instant it appeared. One whose age had
  // not been filled in yet was passed over for good: here, 16 people in 24.
  const slow = await crawl('slowcards', 10);
  ok('everyone on a list whose cards fill in late is still found', slow.stored === M.PROFILES.length,
     slow.stored + ' of ' + M.PROFILES.length + ' stored: ' + slow.banner.slice(0, 160));
  ok('and the search says how many it had to wait for', /\(1[0-9] of them could only be read after FetLife finished drawing their card\.\)/.test(slow.banner),
     slow.banner.slice(0, 260));
}

// ---------------------------------------------------------------------------
console.log('\nTHE FINAL CHECK: EVERYBODY ON THE PAGE IS READ A SECOND TIME');
{
  // The first pass made to fail the old way (no waiting for a card to be
  // drawn), so two thirds of the list is passed over as it arrives.
  EXTRA_HOOKS = { readyWaitMs: 0 };
  const lossy = await crawl('slowcards', 10);
  EXTRA_HOOKS = null;
  ok('people the first pass missed are found by the final check and added', lossy.stored === M.PROFILES.length,
     lossy.stored + ' of ' + M.PROFILES.length + ' stored');
  ok('and the search says how many that was', /Final check: all \d+ people on the page were read a second time, and 1[0-9] the first pass had missed were added/.test(lossy.banner),
     lossy.banner.slice(-330));
  const whole = await crawl('counted', 10);
  ok('a search that missed nobody says so, and that it covered the list FetLife counts',
     /Final check: all \d+ people on the page were read a second time, and nobody who fits what you asked for was missed\. FetLife says there are 24 people on this list\./.test(whole.banner),
     whole.banner.slice(-300));
  const part = await crawl('counted', 1);
  ok('a search that stopped short says how many people on the list it never reached',
     /FetLife says there are 24 people on this list, so \d+ of them were never reached\./.test(part.banner), part.banner.slice(-300));
}

// ---------------------------------------------------------------------------
console.log('\nA SEARCH SAYS WHERE EVERYBODY IT LOOKED AT WENT');
{
  // "It searched the whole town and found 2 new" has three different causes -
  // already in the results, cleared earlier but still on the seen list, or not
  // what was asked for - and the end message used to name none of them.
  MODE = 'counted'; served = [];
  const ctx = await freshContext();
  const page = await ctx.newPage();
  const search = async (amin, amax) => {
    await page.goto('https://fetlife.com/p/united-states/arizona/kinksters');
    await page.waitForSelector('#asl-btn', { timeout: 15000 });
    await page.evaluate(([lo, hi]) => {
      localStorage.removeItem('asl_search_state');
      document.getElementById('asl').classList.add('open');
      document.getElementById('asl-spd').value = '1';
      document.getElementById('asl-mp').value = '500';
      document.getElementById('asl-activity').value = '0';
      document.getElementById('asl-amin').value = String(lo);
      document.getElementById('asl-amax').value = String(hi);
      document.querySelectorAll('#asl-g input').forEach(c => { c.checked = true; });
      document.getElementById('asl-go').click();
    }, [amin, amax]);
    const until = Date.now() + 120000;
    let st = null;
    while (Date.now() < until) {
      st = await page.evaluate(() => {
        const s = (() => { try { return JSON.parse(localStorage.getItem('asl_search_state') || '{}'); } catch (e) { return {}; } })();
        const b = document.getElementById('asl-crawl-banner');
        const kinds = {};
        let words = '';
        document.querySelectorAll('[data-member-card][data-asl-kind]').forEach(c => {
          if (!c.getClientRects().length) return;
          const k = c.getAttribute('data-asl-kind'); kinds[k] = (kinds[k] || 0) + 1; words = c.getAttribute('data-asl-tag');
        });
        const any = document.querySelector('[data-member-card][data-asl-kind]');
        return { active: !!s.active, started: s.scanned > 0, banner: b ? b.textContent : '', kinds, words,
                 shown: any ? getComputedStyle(any, '::after').content : '',
                 clean: any ? !/NEW - added|already in your results/.test(any.textContent) : false,
                 last: (document.getElementById('asl-last-search') || {}).textContent || '' };
      }).catch(() => null);
      if (st && !st.active && /Search finished/.test(st.banner)) break;
      await page.waitForTimeout(600);
    }
    return st || { banner: '', last: '' };
  };
  const first = await search(18, 200);
  const m = first.banner.match(/Of (\d+) people looked at: (\d+) new/);
  const S = m ? +m[1] : -1, A = m ? +m[2] : -1;
  ok('a first search says how many it looked at and how many were new', S > 0 && A > 0 && !/already in your results/.test(first.banner),
     first.banner.slice(0, 200));
  ok('and every new person is marked NEW on their own card in the list', first.kinds.new === A && /NEW - added/.test(first.shown) && first.clean,
     JSON.stringify(first.kinds) + ' ' + first.shown);
  const again = await search(18, 200);
  ok('the second time each card says the person is already in the results', again.kinds.had === A && !again.kinds.new, JSON.stringify(again.kinds));
  ok('the same search again finds nobody new, and says they are already in the results',
     new RegExp('Of ' + S + ' people looked at: 0 new; ' + A + ' already in your results').test(again.banner), again.banner.slice(0, 220));
  ok('and the Search tab keeps that line after the banner is gone', /^Last search/.test(again.last) && /0 new; \d+ already in your results/.test(again.last),
     again.last.slice(0, 200));
  // Results cleared, the seen list kept - what "Clear results" does.
  await page.evaluate(async () => {
    const db = await new Promise(r => { const q = indexedDB.open('asl_search_db'); q.onsuccess = () => r(q.result); });
    const tx = db.transaction('results', 'readwrite'); tx.objectStore('results').clear();
    await new Promise(r => { tx.oncomplete = r; }); db.close();
  });
  const cleared = await search(18, 200);
  ok('after the results are cleared it says they were found before and are still on the seen list',
     new RegExp('0 new; ' + A + ' found before and since cleared or removed').test(cleared.banner), cleared.banner.slice(0, 220));
  const narrow = await search(99, 99);
  ok('and people who are not what was asked for are counted by which thing ruled them out',
     new RegExp('0 new; ' + S + ' not what you asked for \\(1 with no age the tool could read, ' + (S - 1) + ' by age\\)').test(narrow.banner), narrow.banner.slice(0, 220));
  ok('each card says which thing ruled the person out', /^age \d+ - you asked for 99 to 99$/.test(narrow.words) && narrow.kinds.age >= A, narrow.words + ' ' + JSON.stringify(narrow.kinds));
  // Stopped by hand part way: the line is still left behind.
  await page.goto('https://fetlife.com/p/united-states/arizona/kinksters');
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  await page.evaluate(() => {
    localStorage.removeItem('asl_search_state'); localStorage.removeItem('asl_last_search');
    document.getElementById('asl').classList.add('open');
    document.getElementById('asl-spd').value = '1'; document.getElementById('asl-mp').value = '500';
    document.getElementById('asl-activity').value = '0';
    document.getElementById('asl-amin').value = '18'; document.getElementById('asl-amax').value = '200';
    document.getElementById('asl-go').click();
  });
  let live = '';
  for (let i = 0; i < 40 && !/people looked at/.test(live); i++) {
    await page.waitForTimeout(300);
    live = await page.evaluate(() => (document.getElementById('asl-banner-text') || {}).textContent || '');
  }
  ok('while a search runs its banner already says where people are going', /Of \d+ people looked at: 0 new; \d+ found before and since cleared/.test(live), live.slice(0, 200));
  await page.evaluate(() => document.getElementById('asl-banner-stop').click());
  await page.waitForTimeout(800);
  const stopped = await page.evaluate(() => (document.getElementById('asl-last-search') || {}).textContent || '');
  ok('and a search stopped by hand leaves the same line behind', /^Last search.*people looked at.*You stopped it before the end/.test(stopped), stopped.slice(0, 220));
  // Stop was pressed while the search was waiting for more people. Until
  // 9.22.2 the list growing a moment later saved "running" back over it.
  await page.waitForTimeout(4000);
  const afterStop = await page.evaluate(() => { const st = JSON.parse(localStorage.getItem('asl_search_state') || '{}');
    return { active: !!st.active, banner: !!document.getElementById('asl-banner-stop') }; });
  ok('a search stopped by hand stays stopped when the list grows afterwards', afterStop.active === false && !afterStop.banner, JSON.stringify(afterStop));
  // Settings says how many people every search passes over, and can let the
  // cleared ones be found again.
  page.on('dialog', d => d.accept().catch(() => {}));
  const seenLine = async () => {
    await page.evaluate(() => document.querySelector('#asl-tabs button[data-t="settings"]').click());
    await page.waitForTimeout(600);
    return page.evaluate(() => ({ text: document.getElementById('asl-seen-count').textContent,
                                  btn: document.getElementById('asl-seen-forget').style.display }));
  };
  let sl = await seenLine();
  ok('Settings says how many people are skipped without being in the results',
     new RegExp('Your results hold 0 people.*also over ' + A + ' more who are NOT in your results').test(sl.text) && sl.btn === 'block', JSON.stringify(sl));
  await page.evaluate(() => document.getElementById('asl-seen-forget').click());
  await page.waitForTimeout(800);
  sl = await seenLine();
  ok('and after "Let those people be found again" nobody is skipped that way', /Your results hold 0 people.*nobody else\./.test(sl.text) && sl.btn === 'none', JSON.stringify(sl));
  const back = await search(18, 200);
  ok('so the next search finds them as new', new RegExp('people looked at: ' + A + ' new').test(back.banner) && back.kinds.new === A, back.banner.slice(0, 200));
  // The history a thin search is measured against, worked out from the results.
  await page.evaluate(() => document.querySelector('#asl-tabs button[data-t="settings"]').click());
  await page.waitForTimeout(1200);
  const hist = await page.evaluate(() => document.getElementById('asl-history').textContent);
  ok('Settings works the history out of the results: how many each search found, and each place',
     new RegExp('Your results hold ' + A + ' people, found by 1 search').test(hist) && new RegExp('Search \\S+, [A-Z][a-z]{2} \\d+, \\d{4}: ' + A + ' new \\(').test(hist) &&
     /By place: people in your results/.test(hist), hist.slice(0, 400));
  ok('and lists every search run, the ones that found nobody included',
     /Every search run since version 9\.22\.2/.test(hist) && /looked at, 0 new, 0 already in your results, \d+ found before and cleared/.test(hist) &&
     new RegExp('looked at, ' + A + ' new').test(hist), hist.slice(-700));
  ok('with nobody\'s name in it', !M.PROFILES.some(p => hist.includes(p.nick)), hist.slice(0, 300));
  await ctx.close();
}

await browser.close();
console.log('\n' + (fails ? fails + ' of ' + checks + ' FAILED' : 'All ' + checks + ' pagination checks passed.'));
process.exitCode = fails ? 1 : 0;
