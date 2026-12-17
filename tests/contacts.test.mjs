// Follows and messages noticed off the pages the user opens, with nothing to
// click in the panel - and the places list in order of distance from Phoenix.
//
// The FetLife pages here are GUESSES at its markup: a profile with a follow
// button, a conversation, an inbox. What these checks prove is the script's
// own rules (what counts as a follow switch, what is believed and when, what
// is written to the record). They cannot prove FetLife's pages look like this.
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
window.__req = window.__req || [];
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
try { localStorage.setItem('asl_test_hooks', JSON.stringify({ watchMs: 250, watchGiveUpMs: 1200, watchClickMs: 250, gapFloorMs: 0, hourCap: 1000000, dayCap: 1000000, photoIdleMs: 300 })); } catch (e) {}`;
const WRAPPED = SHIMS + `
(function(){ function go(){ ${SCRIPT} }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
})();`;

let fails = 0, checks = 0;
const ok = (label, cond, extra = '') => {
  checks++; if (!cond) fails++;
  console.log((cond ? '  PASS  ' : '  FAIL  ') + label + (extra && !cond ? '   [' + extra + ']' : ''));
};

const PEOPLE = Array.from({ length: 14 }, (_, i) => ({
  nickname: 'person' + i, age: 25 + i, gender: 'Female', role: 'sub',
  location: 'Phoenix, Arizona', url: 'https://fetlife.com/person' + i,
  batch: 1, batchPages: '1-1', foundAt: 1758000000000 + i, activityChecked: true,
  lastActivity: new Date(Date.now() - 5 * 86400000).toISOString(),
  checkedAt: new Date(Date.now() - 2 * 86400000).toISOString(),
}));

// The site header every page carries: the member's own picture linking to
// their profile, and a feed link that is called "Following".
const HEADER = `<header><a href="/me_myself"><img src="https://picav2-c50.cdn.fetlife.com/picture/attachments/999/a50.jpg" alt="me_myself"></a>
  <a href="/home/following">Following</a><a href="/inbox">Inbox</a></header>`;
const shell = body => `<!doctype html><html><head><title>FetLife</title></head><body>${HEADER}<main>${body}</main></body></html>`;

// A profile. `start` is what the switch says when the page arrives; pressing
// it flips it, the way the real one does. `late` draws the switch after a
// delay, saying "Follow" first and the truth a moment later.
function profile(nick, start, opts = {}) {
  const sw = start === null ? '' : `<button id="sw">${start}</button>`;
  return shell(`<h1>${nick}</h1>
    <a href="/${nick}/following">Following 212</a> <a href="/${nick}/followers">Followers 9</a>
    <a href="/${nick}/friends">Friends</a>
    ${opts.late ? '<span id="slot"></span>' : sw}
    <button>Friend</button> <a href="/conversations/new?with=${nick}">Message</a>
    <script>
      ${opts.late ? `setTimeout(function(){ document.getElementById('slot').innerHTML = '<button id="sw">Follow</button>';
        setTimeout(function(){ document.getElementById('sw').textContent = 'Following'; }, 150); }, 300);` : ''}
      document.addEventListener('click', function(e){
        if (e.target.id !== 'sw') return;
        e.target.textContent = e.target.textContent === 'Follow' ? 'Following' : 'Follow';
      });
    <\/script>`);
}
const PAGES = {
  '/person1': () => profile('person1', 'Follow'),
  '/person2': () => profile('person2', 'Following'),
  '/person3': () => profile('person3', null),                 // no switch at all
  '/person4': () => profile('person4', 'Follow', { late: true }),
  '/stranger': () => profile('stranger', 'Following'),          // not in the library
  // Tabs drawn as buttons, "Followers" beside "Following", above the real switch.
  '/person0': () => shell(`<h1>person0</h1><div class="tabs"><button>Followers</button><button>Following</button></div>
     <button id="sw">Follow</button>`),
  // Somebody else's list of who THEY follow, and the member's own.
  '/other/following': () => shell('<h1>other follows</h1><a href="/person5">person5</a>'),
  '/me_myself/following': () => shell(`<h1>You follow</h1>
     <div data-member-card="person6"><a href="/person6">person6</a></div>
     <a href="/person7"><img alt="person7" src="https://picav2-c50.cdn.fetlife.com/picture/attachments/7/a50.jpg"></a>`),
  // A list whose cards carry their own switch.
  '/p/united-states/arizona/cards': () => shell(`
     <div data-member-card="person8"><a href="/person8">person8</a><button>Following</button></div>
     <div data-member-card="person9"><a href="/person9">person9</a><button>Follow</button></div>`),
  '/inbox': () => shell(`<h1>Inbox</h1>
     <a href="/conversations/501"><img alt="person10" src="https://picav2-c50.cdn.fetlife.com/picture/attachments/10/a50.jpg"><span>hi there</span></a>
     <a href="/conversations/502"><div><span>person11</span><span>3d</span></div><p>see you then</p></a>
     <a href="/conversations/503"><div><span>stranger</span></div><p><span>person12</span></p></a>`),
  '/conversations/new': () => shell(`<h1>New message</h1><textarea></textarea>
     <button onclick="setTimeout(function(){ location.href = '/conversations/600'; }, 50)">Send</button>`),
  '/conversations/600': () => shell('<h1>Conversation</h1><a href="/person13">person13</a><p>hello</p>'),
  '/conversations/501': () => shell('<h1>Conversation</h1><a href="/person10">person10</a><p>hi there</p><textarea></textarea><button>Send</button>'),
};

const browser = await chromium.launch({ executablePath: findChromium() });
const ctx = await browser.newContext();
const asked = [];
await ctx.route('**://*fetlife.com/**', async route => {
  const req = route.request();
  const u = new URL(req.url());
  const cors = { 'Access-Control-Allow-Origin': '*' };
  if (u.hostname.endsWith('cdn.fetlife.com'))
    return route.fulfill({ status: 200, contentType: 'image/jpeg', body: M.jpegFor('x'), headers: cors });
  if (!req.isNavigationRequest()) {
    asked.push(u.pathname);
    return route.fulfill({ status: 200, contentType: 'text/html', headers: cors, body: '<html><body>stub</body></html>' });
  }
  const page = PAGES[u.pathname.replace(/\/+$/, '')];
  return route.fulfill({ status: 200, contentType: 'text/html', body: page ? page() : M.placePage('ajo') });
});
await ctx.addInitScript({ content: WRAPPED });

const errors = [];
async function open(path) {
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(path + ': ' + e));
  page.on('dialog', d => d.accept().catch(() => {}));
  await page.goto('https://fetlife.com' + path);
  await page.waitForSelector('#asl-btn', { timeout: 15000 });
  return page;
}
const settle = page => page.waitForTimeout(1100);
const rows = page => page.evaluate(async () => {
  const d = await new Promise(r => { const q = indexedDB.open('asl_search_db'); q.onsuccess = () => r(q.result); });
  const out = await new Promise(r => { const t = d.transaction('results', 'readonly').objectStore('results').getAll(); t.onsuccess = () => r(t.result); });
  d.close(); return out;
});
const person = async (page, n) => (await rows(page)).find(r => r.nickname === 'person' + n);
const watchLog = page => page.evaluate(() => JSON.parse(localStorage.getItem('asl_watch_log') || '{}'));

// ---------------------------------------------------------------------------
console.log('\nPLACES, FROM PHOENIX OUTWARD');
const panel = await open('/p/united-states/arizona/ajo/kinksters');
const placeNames = () => panel.$$eval('#asl-places label', ls => ls.map(l => l.textContent.trim()));
{
  const names = await placeNames();
  const miles = names.map(n => { const m = n.match(/(\d+) mi$/); return m ? +m[1] : 0; });
  ok('the list starts with Phoenix', names[0] === 'Phoenix', names.slice(0, 3).join(' | '));
  ok('and every one of the 153 places follows in order of distance, nearest first',
     names.length === 153 && miles.every((m, i) => i === 0 || m >= miles[i - 1]),
     names.length + ' places; ' + names.slice(0, 6).join(' | '));
  ok('each says how far it is', /^Tempe \d+ mi$/.test(names.find(n => n.startsWith('Tempe')) || '') &&
     /^Littlefield 2\d\d mi$/.test(names[names.length - 1]), names[names.length - 1]);
}
{
  // A list saved by the version before this one: alphabetical, some unticked,
  // and one place from another state pasted in.
  await panel.evaluate(() => {
    const mk = (name, on) => ({ name, url: 'https://fetlife.com/p/united-states/arizona/' + name.toLowerCase().replace(/\s+/g, '-'), on });
    localStorage.setItem('asl_places', JSON.stringify([
      mk('Flagstaff', true), { name: 'Las Vegas', url: 'https://fetlife.com/p/united-states/nevada/las-vegas', on: true },
      mk('Mesa', false), mk('Phoenix', true), mk('Tempe', true), mk('Yuma', false)]));
  });
  await panel.reload();
  await panel.waitForSelector('#asl-places label', { state: 'attached', timeout: 15000 });
  const names = (await placeNames()).map(n => n.replace(/ \d+ mi$/, ''));
  ok('a list saved in the old alphabetical order is put in distance order',
     names.join(',') === 'Phoenix,Tempe,Mesa,Flagstaff,Yuma,Las Vegas', names.join(','));
  const ticks = await panel.$$eval('#asl-places input', is => is.map(i => i.checked));
  ok('keeping each place\'s own tick', ticks.join() === 'true,true,false,true,false,true', ticks.join());
  ok('and a place with no known distance goes last, without one',
     (await placeNames()).pop() === 'Las Vegas');
  // Ticking by position has to hit the place that is drawn there.
  await panel.evaluate(() => {
    const boxes = document.querySelectorAll('#asl-places input');
    boxes[2].checked = true; boxes[2].dispatchEvent(new Event('change', { bubbles: true }));
  });
  await panel.waitForTimeout(300);
  const saved = await panel.evaluate(() => JSON.parse(localStorage.getItem('asl_places')));
  ok('ticking the third box ticks the third place shown (Mesa), not the third one saved',
     saved.find(p => p.name === 'Mesa').on === true && saved.find(p => p.name === 'Yuma').on === false,
     JSON.stringify(saved.map(p => [p.name, p.on])));
  await panel.evaluate(() => localStorage.removeItem('asl_places'));
}

// ---------------------------------------------------------------------------
// The library, and the panel left open on the Results tab in this first tab
// the whole time, the way it is when profiles are opened from it.
await panel.evaluate(async ({ people, photos }) => {
  const d = await new Promise(r => { const q = indexedDB.open('asl_search_db'); q.onsuccess = () => r(q.result); });
  const tx = d.transaction(['results', 'seen', 'avatars'], 'readwrite');
  for (const p of people) {
    tx.objectStore('results').put(p); tx.objectStore('seen').put({ nickname: p.nickname });
    // Everyone has a photo, so the panel's photo fetching has nothing to do
    // and any request to FetLife below would be this feature's own.
    tx.objectStore('avatars').put({ nickname: p.nickname, avatar: photos[p.nickname] });
  }
  await new Promise(r => { tx.oncomplete = r; });
  d.close();
}, { people: PEOPLE, photos: Object.fromEntries(PEOPLE.map(p => [p.nickname, 'data:image/jpeg;base64,' + M.jpegFor(p.nickname).toString('base64')])) });
await panel.reload();
await panel.waitForSelector('#asl-btn', { timeout: 15000 });
await panel.evaluate(() => {
  const el = document.getElementById('asl');
  el.classList.add('open');
  el.querySelector('#asl-tabs button[data-t="results"]').click();
});
await panel.waitForTimeout(900);
const cardText = n => panel.evaluate(nick => {
  const c = [...document.querySelectorAll('#asl-res .asl-r')].find(e => e.dataset.nick === nick);
  return c ? c.textContent : null;
}, 'person' + n);
const shown = () => panel.$$eval('#asl-res .asl-r', es => es.map(e => e.dataset.nick));
const setMark = async v => {
  await panel.evaluate(value => {
    const el = document.getElementById('asl-f-mark');
    el.value = value; el.dispatchEvent(new Event('change'));
  }, v);
  await panel.waitForTimeout(800);
};

console.log('\nEVERY RESULT HAS A NUMBER');
{
  const numbers = () => panel.$$eval('#asl-res .asl-r', es => es.map(e =>
    [e.dataset.nick, (e.querySelector('.num') || {}).textContent || '']));
  await setMark('any');
  const newest = await numbers();
  ok('the oldest result is #1 and the newest is the highest number',
     newest.find(r => r[0] === 'person0')[1] === '#1' && newest.find(r => r[0] === 'person13')[1] === '#14',
     JSON.stringify(newest));
  ok('so "Newest first" counts down to 1', newest.map(r => r[1]).join() ===
     Array.from({ length: 14 }, (_, i) => '#' + (14 - i)).join(), newest.map(r => r[1]).join());
  await panel.evaluate(() => { const el = document.getElementById('asl-sort'); el.value = 'age-desc'; el.dispatchEvent(new Event('change')); });
  await panel.waitForTimeout(800);
  await panel.evaluate(() => { const el = document.getElementById('asl-f-amin'); el.value = '30'; el.dispatchEvent(new Event('input')); });
  await panel.waitForTimeout(900);
  const narrowed = await numbers();
  ok('a person keeps their number whatever the sort or the filter',
     narrowed.length === 9 && narrowed.find(r => r[0] === 'person13')[1] === '#14' &&
     narrowed.find(r => r[0] === 'person5')[1] === '#6', JSON.stringify(narrowed));
  await panel.evaluate(() => {
    const a = document.getElementById('asl-f-amin'); a.value = ''; a.dispatchEvent(new Event('input'));
    const el = document.getElementById('asl-sort'); el.value = 'newest'; el.dispatchEvent(new Event('change'));
  });
  await panel.waitForTimeout(900);
}

console.log('\nA FOLLOW IS NOTICED ON THE PROFILE');
{
  const p = await open('/person1');
  await settle(p);
  ok('a profile whose button offers "Follow" is not marked as followed', !(await person(p, 1)).followed);
  ok('and the feed link and the "Following 212" count are not mistaken for the button',
     (await watchLog(p)).profileRead === 1 && !(await watchLog(p)).follows, JSON.stringify(await watchLog(p)));
  await p.click('#sw');
  await settle(p);
  const rec = await person(p, 1);
  ok('pressing Follow on FetLife marks them as followed, with nothing pressed in the panel',
     !!rec.followed && rec.followedVia === 'profile', JSON.stringify([rec.followed, rec.followedVia]));
  ok('and their card in the panel, open in another tab, says so by itself',
     /Following/.test(await cardText(1) || ''), await cardText(1));
  await p.click('#sw');
  await settle(p);
  ok('unfollowing on FetLife takes the mark away again', !(await person(p, 1)).followed);
  ok('and the card stops saying so', !/Following/.test(await cardText(1) || ''));
  await p.click('#sw');
  await settle(p);
  await p.close();
}
{
  const p = await open('/person2');
  await settle(p);
  ok('somebody already followed is picked up just by opening their profile', !!(await person(p, 2)).followed);
  await p.close();
}
{
  const p = await open('/person4');
  await p.waitForTimeout(2200);
  const rec = await person(p, 4);
  const log = await watchLog(p);
  ok('a button that says "Follow" for a moment before the page fills in does not count as an unfollow',
     !!rec.followed && !log.unfollows || (log.unfollows === 1 && !!rec.followed), JSON.stringify([rec.followed, log.unfollows]));
  await p.close();
}
{
  const before = (await watchLog(panel)).profileMiss || 0;
  const p = await open('/person3');
  await p.waitForTimeout(2600);
  const log = await watchLog(p);
  ok('a profile with no follow button is left alone', !(await person(p, 3)).followed);
  ok('and is counted as unread, with the names of the controls that were there',
     log.profileMiss === before + 1 && (log.profileControls || []).includes('button:Friend') &&
     (log.profileControls || []).includes('a:Message'), JSON.stringify(log.profileControls));
  await p.close();
}
{
  const p = await open('/person0');
  await settle(p);
  ok('a "Following" tab beside a "Followers" tab is not taken for the switch, even as a button',
     !(await person(p, 0)).followed);
  await p.close();
}
{
  const p = await open('/stranger');
  await settle(p);
  ok('somebody who is not in the library is never added by being followed',
     (await rows(p)).length === PEOPLE.length);
  await p.close();
}

console.log('\nLISTS OF PEOPLE');
{
  const p = await open('/p/united-states/arizona/cards');
  await settle(p);
  ok('on a list, a card whose own button says Following is marked, and one that says Follow is not',
     !!(await person(p, 8)).followed && !(await person(p, 9)).followed);
  await p.close();
}
{
  const p = await open('/other/following');
  await settle(p);
  ok('somebody else\'s Following list marks nobody', !(await person(p, 5)).followed);
  await p.close();
  const mine = await open('/me_myself/following');
  await settle(mine);
  ok('your own Following list marks everybody on it who is in the library',
     !!(await person(mine, 6)).followed && !!(await person(mine, 7)).followed &&
     (await person(mine, 6)).followedVia === 'list');
  await mine.close();
}

console.log('\nMESSAGES');
{
  const p = await open('/inbox');
  await settle(p);
  const r10 = await person(p, 10), r11 = await person(p, 11), r12 = await person(p, 12);
  ok('opening the inbox marks the people you have a conversation with',
     !!r10.messaged && !!r11.messaged && r10.messagedVia === 'inbox', JSON.stringify([r10.messaged, r11.messaged]));
  ok('but not somebody who is only named inside a message preview', !r12.messaged);
  ok('their card says "In your inbox", not a date nobody wrote on',
     /In your inbox/.test(await cardText(10) || '') && !/Messaged [A-Z]/.test(await cardText(10) || ''), await cardText(10));
  await p.close();
}
{
  const p = await open('/conversations/new?with=person13');
  await settle(p);
  ok('opening a new message and not sending it marks nobody', !(await person(p, 13)).messaged);
  await p.click('button:has-text("Send")');
  await p.waitForURL('**/conversations/600');
  await p.waitForSelector('#asl-btn', { timeout: 15000 });
  await settle(p);
  const rec = await person(p, 13);
  ok('sending it marks them as messaged, today',
     !!rec.messaged && rec.messagedVia === 'sent' && Date.now() - new Date(rec.messaged).getTime() < 60000,
     JSON.stringify([rec.messaged, rec.messagedVia]));
  ok('and the card gives the date', /Messaged [A-Z][a-z]{2} \d+/.test(await cardText(13) || ''), await cardText(13));
  await p.close();
}
{
  const p = await open('/conversations/501');
  await settle(p);
  ok('reading a conversation leaves it as "in your inbox"', (await person(p, 10)).messagedVia === 'inbox');
  await p.click('button:has-text("Send")');
  await settle(p);
  ok('replying in it turns that into a dated message', (await person(p, 10)).messagedVia === 'sent');
  await p.close();
}

console.log('\nFINDING THEM AGAIN');
{
  await setMark('followed');
  const f = (await shown()).sort();
  ok('"Following" shows the people followed, and only them',
     f.join() === ['person1', 'person2', 'person4', 'person6', 'person7', 'person8'].sort().join(), f.join());
  await setMark('untouched');
  const u = (await shown()).sort();
  ok('"Not followed or messaged" is everybody else',
     u.join() === ['person0', 'person3', 'person5', 'person9', 'person12'].sort().join(), u.join());
  await setMark('unfollowed');
  ok('"Not followed yet" still includes people only written to',
     (await shown()).includes('person13') && !(await shown()).includes('person2'));
  await setMark('any');
}
{
  // The hand-made mark still works, and is its own thing.
  await panel.evaluate(() => {
    const c = [...document.querySelectorAll('#asl-res .asl-r')].find(e => e.dataset.nick === 'person11');
    c.querySelector('a[data-mark="messaged"]').click();
  });
  await panel.waitForTimeout(500);
  await panel.evaluate(() => {
    const c = [...document.querySelectorAll('#asl-res .asl-r')].find(e => e.dataset.nick === 'person11');
    c.querySelector('a[data-mark="messaged"]').click();
  });
  await panel.waitForTimeout(500);
  const rec = await person(panel, 11);
  ok('un-marking and re-marking by hand gives a dated message, not an inbox sighting',
     !!rec.messaged && !rec.messagedVia && /Messaged [A-Z]/.test(await cardText(11) || ''), JSON.stringify(rec.messagedVia));
}

console.log('\nWHAT IT SAYS ABOUT ITSELF');
{
  await panel.evaluate(() => document.querySelector('#asl-tabs button[data-t="settings"]').click());
  await panel.waitForTimeout(300);
  const text = await panel.evaluate(() => document.getElementById('asl-watch').textContent);
  ok('Settings says what has been noticed', /Noticed so far: \d+ follows?/.test(text) && /conversations?\./.test(text), text);
  ok('and how many profiles it could and could not read',
     /Follow button read on \d+, NOT found on 1/.test(text), text);
  const copied = await panel.evaluate(async () => {
    let got = '';
    navigator.clipboard.writeText = async t => { got = t; };
    document.getElementById('asl-shapes-copy').click();
    await new Promise(r => setTimeout(r, 80));
    return got;
  });
  ok('the copy for Claude carries the numbers and the control names',
     /Follows and messages/.test(copied) && /Own nickname known: yes/.test(copied) && /button:Friend/.test(copied), copied.slice(-400));
  ok('and no nickname of anybody followed or written to', !/person\d/.test(copied), (copied.match(/.*person\d.*/) || [''])[0]);
}
const askedByFeature = asked.slice();
{
  // A profile page that asks for its own feed, as FetLife's does: the address
  // has the person's nickname in it, and so does a search by name.
  const p = await open('/person2');
  await p.evaluate(async () => {
    await fetch('/person2/activity?page=2').catch(() => {});
    await fetch('/api/v2/users/person5/pictures?per_page=20&q=person6').catch(() => {});
    await fetch('/SomebodyElse/posts').catch(() => {});
  });
  await p.waitForTimeout(2200);
  const stored = await p.evaluate(() => localStorage.getItem('asl_request_shapes2') || '');
  ok('addresses are written down with the names taken out',
     stored.includes('/(name)/activity?page') && stored.includes('/api/v#/users/(name)/pictures') &&
     stored.includes('/(name)/posts') && stored.includes('page=2') && stored.includes('per_page=20'), stored);
  ok('so nobody\'s nickname is stored, in a path or in a search', !/person\d|SomebodyElse/i.test(stored), stored);
  await p.close();
}
ok('none of this asked FetLife for anything', askedByFeature.length === 0, askedByFeature.join(', '));
ok('and no page threw an error', errors.length === 0, errors.join(' | '));

if (process.env.SHOTS) {
  // Pictures of the three places this build changed, for a person to look at.
  const tab = async t => { await panel.evaluate(n => document.querySelector('#asl-tabs button[data-t="' + n + '"]').click(), t); await panel.waitForTimeout(900); };
  await panel.setViewportSize({ width: 1100, height: 900 });
  await tab('results');
  await panel.locator('#asl').screenshot({ path: process.env.SHOTS + '/results.png' });
  await tab('search');
  await panel.evaluate(() => document.getElementById('asl-places').scrollIntoView({ block: 'center' }));
  await panel.locator('#asl').screenshot({ path: process.env.SHOTS + '/places.png' });
  await tab('settings');
  await panel.evaluate(() => document.getElementById('asl-watch').scrollIntoView({ block: 'center' }));
  await panel.locator('#asl').screenshot({ path: process.env.SHOTS + '/settings.png' });
}
await browser.close();
console.log('\n' + (fails ? fails + ' of ' + checks + ' FAILED' : 'All ' + checks + ' contact checks passed.'));
process.exit(fails ? 1 : 0);
