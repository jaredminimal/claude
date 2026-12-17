// The panel's review features, driven in a real browser over a seeded
// library: narrowing a list, re-checking exactly the people shown, marking
// people, the Settings tab, and a backup taken in one browser and restored
// in another.
import { chromium } from 'playwright';
import fs from 'fs';
import * as M from './mock-fetlife.mjs';

const SCRIPT = fs.readFileSync(new URL('../fetlife-asl-search-activity-v7.user.js', import.meta.url), 'utf8');
function findChromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers';
  for (const dir of fs.readdirSync(root).filter(d => d.startsWith('chromium-')).sort().reverse())
    for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome'])
      if (fs.existsSync(root + '/' + dir + '/' + sub)) return root + '/' + dir + '/' + sub;
  throw new Error('no chromium under ' + root);
}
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
try { localStorage.setItem('asl_test_hooks', JSON.stringify({ fullBatch: 8, gapFloorMs: 0, hourCap: 1000000, dayCap: 1000000, photoIdleMs: 300 })); } catch (e) {}`;
const WRAPPED = SHIMS + `
(function(){ function go(){ ${SCRIPT} }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
})();`;

let fails = 0, checks = 0;
const ok = (label, cond, extra = '') => {
  checks++; if (!cond) fails++;
  console.log((cond ? '  PASS  ' : '  FAIL  ') + label + (extra && !cond ? '   [' + extra + ']' : ''));
};

// Twelve people across three towns and a spread of ages, all found by one
// search and all checked a month ago, so every one of them is due a re-check.
const TOWNS = ['Phoenix', 'Tempe', 'Scottsdale'];
const PEOPLE = Array.from({ length: 12 }, (_, i) => ({
  nickname: 'person' + i, age: 22 + i * 3, gender: 'Female', role: i % 2 ? 'Switch' : 'sub',
  location: TOWNS[i % 3] + ', Arizona', url: 'https://fetlife.com/person' + i,
  batch: 1, batchPages: '1-1', foundAt: 1758000000000 + i, activityChecked: true,
  lastActivity: new Date(Date.now() - 5 * 86400000).toISOString(),
  checkedAt: new Date(Date.now() - 30 * 86400000).toISOString(),
}));
const PHOTO = name => 'data:image/jpeg;base64,' + M.jpegFor(name).toString('base64');

const browser = await chromium.launch({ executablePath: findChromium() });
async function openPanel() {
  const ctx = await browser.newContext({ acceptDownloads: true });
  await ctx.route('**://*fetlife.com/**', async route => {
    const u = new URL(route.request().url());
    const cors = { 'Access-Control-Allow-Origin': '*' };
    if (u.hostname.endsWith('cdn.fetlife.com'))
      return route.fulfill({ status: 200, contentType: 'image/jpeg', body: M.jpegFor('x'), headers: cors });
    const act = u.pathname.match(/^\/(person\d+)\/activity/);
    if (act)
      return route.fulfill({ status: 200, contentType: 'application/json', headers: cors,
        body: JSON.stringify({ story_groups: [{ stories: [{ created_at: new Date(Date.now() - 86400000).toISOString(),
          author: { nickname: act[1], avatar_url: null } }] }] }) });
    if (/^\/person\d+\/?$/.test(u.pathname))
      return route.fulfill({ status: 200, contentType: 'text/html', headers: cors, body: '<html><body>profile</body></html>' });
    return route.fulfill({ status: 200, contentType: 'text/html', body: M.placePage('ajo') });
  });
  await ctx.addInitScript({ content: WRAPPED });
  const page = await ctx.newPage();
  const dialogs = [];
  page.on('dialog', d => { dialogs.push(d.message()); d.accept().catch(() => {}); });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  await page.goto('https://fetlife.com/p/united-states/arizona/ajo/kinksters');
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  await page.evaluate(() => {
    document.getElementById('asl').classList.add('open');
    // The Settings default is now 5 to 9 seconds a request. At that pace the
    // photo fetching for the four people without one is still going when the
    // re-check below starts counting, so it is given a test's pace here.
    for (const id of ['asl-act-min', 'asl-act-max']) document.getElementById(id).value = '0.3';
  });
  return { ctx, page, dialogs, errors };
}
async function showTab(page, name) {
  await page.evaluate(n => {
    const panel = document.getElementById('asl');
    panel.classList.add('open');
    panel.querySelectorAll('#asl-tabs button').forEach(b => b.classList.remove('on'));
    panel.querySelectorAll('.asl-tab').forEach(x => x.classList.remove('on'));
    panel.querySelector('#asl-tabs button[data-t="' + n + '"]').classList.add('on');
    document.getElementById('asl-t-' + n).classList.add('on');
  }, name);
}
const redraw = async page => {
  await page.evaluate(() => document.getElementById('asl-sort').dispatchEvent(new Event('change')));
  await page.waitForTimeout(700);
};
const shown = (page, list) => page.$$eval('#' + list + ' .asl-r', es => es.map(e => e.dataset.nick).sort());
const setField = async (page, id, value) => {
  await page.evaluate(({ id, value }) => {
    const el = document.getElementById(id);
    el.value = value;
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input'));
  }, { id, value });
  await page.waitForTimeout(800);
};
const db = (page, store) => page.evaluate(async store => {
  const d = await new Promise(r => { const q = indexedDB.open('asl_search_db'); q.onsuccess = () => r(q.result); });
  const rows = await new Promise(r => { const t = d.transaction(store, 'readonly').objectStore(store).getAll(); t.onsuccess = () => r(t.result); });
  d.close(); return rows;
}, store);

const { ctx, page, dialogs, errors } = await openPanel();
await page.evaluate(async ({ people, photos }) => {
  const d = await new Promise(r => { const q = indexedDB.open('asl_search_db'); q.onsuccess = () => r(q.result); });
  const tx = d.transaction(['results', 'avatars', 'seen'], 'readwrite');
  for (const p of people) { tx.objectStore('results').put(p); tx.objectStore('seen').put({ nickname: p.nickname }); }
  for (const [n, a] of photos) tx.objectStore('avatars').put({ nickname: n, avatar: a });
  await new Promise(r => { tx.oncomplete = r; });
  d.close();
}, { people: PEOPLE, photos: PEOPLE.slice(0, 8).map(p => [p.nickname, PHOTO(p.nickname)]) });
await showTab(page, 'results');
await redraw(page);

console.log('\nFILTERS');
ok('the whole library is listed to begin with', (await shown(page, 'asl-res')).length === 12);
await setField(page, 'asl-f-amin', '30');
await setField(page, 'asl-f-amax', '40');
const byAge = await shown(page, 'asl-res');
ok('an age range narrows the Results list',
   byAge.join() === PEOPLE.filter(p => p.age >= 30 && p.age <= 40).map(p => p.nickname).sort().join(), byAge.join());
ok('and the count line says what it was narrowed to',
   /Showing \d+ of 12 . age 30-40/.test(await page.textContent('#asl-rcount')), await page.textContent('#asl-rcount'));
ok('the re-check button offers exactly those people',
   new RegExp('Re-check the people shown \\(' + byAge.length + ' profiles?\\)').test(await page.textContent('#asl-recheck-batch')),
   await page.textContent('#asl-recheck-batch'));
await setField(page, 'asl-f-amin', '');
await setField(page, 'asl-f-amax', '');
await setField(page, 'asl-f-loc', 'tempe, scottsdale');
const byPlace = await shown(page, 'asl-res');
ok('a place filter takes several places',
   byPlace.length === 8 && byPlace.every(n => !/Phoenix/.test(PEOPLE.find(p => p.nickname === n).location)), byPlace.join());
await setField(page, 'asl-f-loc', '');

console.log('\nRE-CHECKING EXACTLY THE PEOPLE SHOWN (Active tab)');
await showTab(page, 'active');
await setField(page, 'asl-af-loc', 'phoenix');
const phoenix = PEOPLE.filter(p => /Phoenix/.test(p.location)).map(p => p.nickname).sort();
ok('the Active list narrows the same way', (await shown(page, 'asl-active-res')).join() === phoenix.join(),
   (await shown(page, 'asl-active-res')).join());
await page.evaluate(() => {
  document.getElementById('asl-act-min').value = '1';
  document.getElementById('asl-act-max').value = '1';
  window.__req.length = 0;
});
dialogs.length = 0;
await page.evaluate(() => document.getElementById('asl-active-recheck').click());
await page.waitForTimeout(1500);
ok('it asks first, saying how many and what it was narrowed to',
   dialogs.length === 1 && /Re-check 4 profiles/.test(dialogs[0]) && /in "phoenix"/.test(dialogs[0]),
   (dialogs[0] || '(no dialog)').replace(/\n+/g, ' ').slice(0, 140));
for (let i = 0; i < 90; i++) {
  const st = await page.evaluate(() => ({
    stop: document.getElementById('asl-stop-activity').style.display,
    n: window.__req.filter(u => /\/activity/.test(u)).length }));
  if (st.stop === 'none' && st.n > 0) break;
  await page.waitForTimeout(1000);
}
const asked = await page.evaluate(() => [...new Set(window.__req
  .map(u => (u.match(/fetlife\.com\/(person\d+)/) || [])[1]).filter(Boolean))].sort());
ok('and asks FetLife about those four people and nobody else', asked.join() === phoenix.join(), asked.join());
await setField(page, 'asl-af-loc', '');

console.log('\nMARKS');
await showTab(page, 'results');
await redraw(page);
const clickMark = async (nick, mark) => {
  await page.evaluate(({ nick, mark }) => {
    const card = [...document.querySelectorAll('#asl-res .asl-r')].find(e => e.dataset.nick === nick);
    card.querySelector('a[data-mark="' + mark + '"]').click();
  }, { nick, mark });
  await page.waitForTimeout(600);
};
await clickMark('person2', 'starred');
await clickMark('person5', 'messaged');
await clickMark('person9', 'skipped');
const rows = await db(page, 'results');
const rec = n => rows.find(r => r.nickname === n);
ok('a star, a messaged mark and a skip are each saved on the person',
   rec('person2').starred === true && !!rec('person5').messaged && rec('person9').skipped === true,
   JSON.stringify([rec('person2').starred, rec('person5').messaged, rec('person9').skipped]));
ok('marking somebody does not cost them their photo',
   (await db(page, 'avatars')).some(a => a.nickname === 'person2'));
const afterSkip = await shown(page, 'asl-res');
ok('a skipped person leaves the list straight away, and only them',
   afterSkip.length === 11 && !afterSkip.includes('person9'), afterSkip.length + ' shown');
ok('the starred card says so', /Starred/.test(await page.evaluate(() =>
   [...document.querySelectorAll('#asl-res .asl-r')].find(e => e.dataset.nick === 'person2').textContent)));
await setField(page, 'asl-f-mark', 'starred');
ok('"Starred" shows only the starred', (await shown(page, 'asl-res')).join() === 'person2');
await setField(page, 'asl-f-mark', 'unmessaged');
const unmsg = await shown(page, 'asl-res');
ok('"Not messaged yet" leaves out the messaged and the skipped',
   unmsg.length === 10 && !unmsg.includes('person5') && !unmsg.includes('person9'), unmsg.join());
await setField(page, 'asl-f-mark', 'skipped');
ok('"Skipped" is where the skipped can be found', (await shown(page, 'asl-res')).join() === 'person9');
await clickMark('person9', 'skipped');
ok('and unskipping takes them back out of it', (await shown(page, 'asl-res')).length === 0);
await clickMark2();
async function clickMark2() { await setField(page, 'asl-f-mark', 'any'); }
ok('where they are back among everyone else', (await shown(page, 'asl-res')).includes('person9'));
await clickMark('person9', 'skipped');           // leave one skipped for the backup

console.log('\nSETTINGS TAB');
const moved = await page.evaluate(() => ['asl-check-limit', 'asl-act-min', 'asl-csv', 'asl-import', 'asl-remove-gone',
  'asl-clear', 'asl-backup', 'asl-restore'].filter(id => !document.querySelector('#asl-t-settings #' + id)));
ok('speed, export, backup and clean-up controls live on the Settings tab', moved.length === 0, 'missing: ' + moved.join(','));
ok('and the Results tab keeps only what narrows and checks the list',
   await page.evaluate(() => !document.querySelector('#asl-t-results #asl-clear') &&
     !!document.querySelector('#asl-t-results #asl-check-activity')));
ok('the old re-check-by-age and by-range controls are gone',
   await page.evaluate(() => !document.getElementById('asl-recheck') && !document.getElementById('asl-recheck-last')));

console.log('\nBACKUP AND RESTORE');
await showTab(page, 'settings');
const [download] = await Promise.all([
  page.waitForEvent('download', { timeout: 30000 }),
  page.evaluate(() => document.getElementById('asl-backup').click()),
]);
// The download belongs to this browser and goes when it closes, so keep a copy.
const backupText = fs.readFileSync(await download.path(), 'utf8');
const os = await import('os');
const backupPath = os.tmpdir() + '/asl-test-' + process.pid + '.aslbackup';
fs.writeFileSync(backupPath, backupText);
const lines = backupText.trim().split('\n').map(l => JSON.parse(l));
ok('a backup is one file with every profile and every photo in it',
   lines[0].asl_backup === 1 && lines.filter(l => l.t === 'r').length === 12 && lines.filter(l => l.t === 'a').length === 8,
   lines.filter(l => l.t === 'r').length + ' profiles, ' + lines.filter(l => l.t === 'a').length + ' photos');
ok('named so it can be found again', /fetlife-asl-backup-\d{4}-\d\d-\d\d\.aslbackup/.test(download.suggestedFilename()),
   download.suggestedFilename());
ok('no uncaught errors in all of that', errors.length === 0, errors.slice(0, 2).join(' | '));
await ctx.close();

// A different browser with nothing in it - the new computer.
const fresh = await openPanel();
ok('the new browser starts empty', (await db(fresh.page, 'results')).length === 0);
await showTab(fresh.page, 'settings');
await fresh.page.setInputFiles('#asl-restore-file', backupPath);
for (let i = 0; i < 40; i++) {
  if (/Restored \d+ profiles/.test(await fresh.page.textContent('#asl-backup-status'))) break;
  await fresh.page.waitForTimeout(500);
}
const back = await db(fresh.page, 'results');
const backPics = await db(fresh.page, 'avatars');
ok('restoring puts every profile back', back.length === 12, back.length + ' profiles');
ok('with their photos, byte for byte',
   backPics.length === 8 && backPics.find(a => a.nickname === 'person3').avatar === PHOTO('person3'), backPics.length + ' photos');
ok('and their marks and activity dates',
   back.find(r => r.nickname === 'person2').starred === true && !!back.find(r => r.nickname === 'person5').messaged &&
   back.find(r => r.nickname === 'person9').skipped === true && !!back.find(r => r.nickname === 'person0').lastActivity);
ok('and the list of names already seen', (await db(fresh.page, 'seen')).length === 12);
ok('it says what it did', /Restored 12 profiles and 8 photos/.test(await fresh.page.textContent('#asl-backup-status')),
   await fresh.page.textContent('#asl-backup-status'));
await fresh.page.setInputFiles('#asl-restore-file', backupPath);
for (let i = 0; i < 40; i++) {
  if (/Restored 0 profiles/.test(await fresh.page.textContent('#asl-backup-status'))) break;
  await fresh.page.waitForTimeout(500);
}
ok('restoring the same file again adds nothing and changes nothing',
   /Restored 0 profiles and 0 photos/.test(await fresh.page.textContent('#asl-backup-status')) &&
   (await db(fresh.page, 'results')).length === 12, await fresh.page.textContent('#asl-backup-status'));
fs.writeFileSync(backupPath + '.junk', 'this is not a backup\n');
await fresh.page.setInputFiles('#asl-restore-file', backupPath + '.junk');
for (let i = 0; i < 20; i++) {
  if (/not a backup/.test(await fresh.page.textContent('#asl-backup-status'))) break;
  await fresh.page.waitForTimeout(500);
}
ok('a file that is not a backup is refused and nothing changes',
   /not a backup/.test(await fresh.page.textContent('#asl-backup-status')) && (await db(fresh.page, 'results')).length === 12);
ok('no uncaught errors in the restore', fresh.errors.length === 0, fresh.errors.slice(0, 2).join(' | '));
await fresh.ctx.close();

await browser.close();
console.log('\n' + (fails ? fails + ' of ' + checks + ' FAILED' : 'All ' + checks + ' feature checks passed.'));
process.exitCode = fails ? 1 : 0;
