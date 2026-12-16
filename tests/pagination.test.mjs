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
window.unsafeWindow = window;`;
const WRAPPED = SHIMS + `
(function(){ function go(){ ${SCRIPT} }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
})();`;

let MODE = 'broken';
let served = [];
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
  if (u.pathname.includes('/kinksters')) {
    const asked = parseInt(u.searchParams.get('page') || '1', 10);
    served.push(asked);
    // 'infinite' is FetLife as it is now: one page that grows as you scroll.
    const shapes = { infinite: 'scroll', showmore: 'button', mixed: 'mixed', container: 'container', flaky: 'flaky' };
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
return ctx;
}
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
      return { active: !!s.active, banner: b ? b.textContent : '',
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
  await page.close();
  await ctx.close();
  return { ...state, served: served.slice(), stored, clicks, sawRunningBanner };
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

// The page FetLife actually serves now: no pager, no next link, ?page= ignored,
// more people appended as the bottom comes into view. Crawling it means
// scrolling, and never navigating.
const infinite = await crawl('infinite', 10);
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

await browser.close();
console.log('\n' + (fails ? fails + ' of ' + checks + ' FAILED' : 'All ' + checks + ' pagination checks passed.'));
process.exitCode = fails ? 1 : 0;
