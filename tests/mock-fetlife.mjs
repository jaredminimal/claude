// A stand-in FetLife: kinksters pages in the real member-card DOM shape,
// /activity endpoints in the documented JSON shape, and a CDN that refuses
// requests arriving without a Referer - which is hard-won fact #9.
import zlib from 'zlib';

export const PROFILES = [];
const GENDERS = ['F','M','TW','NB'];   // the codes FetLife actually prints
const ROLES = ['Submissive','Dominant','Switch','Kinkster'];
const CITY = ['Phoenix','Scottsdale','Tempe'];
for (let i = 0; i < 24; i++) {
  PROFILES.push({
    nick: 'member' + i,
    age: 22 + (i % 30),
    gender: GENDERS[i % 4],
    role: ROLES[i % 4],
    city: CITY[i % 3],
    attachment: 100000 + i,          // distinct picture per person
  });
}
// Special cases, appended so they land on the last page.
PROFILES[3].behaviour  = '404';      // deleted or renamed
PROFILES[7].behaviour  = '403';      // private feed
PROFILES[11].behaviour = 'html';     // /activity answers with markup, not JSON
PROFILES[15].behaviour = 'nopic';    // no picture anywhere
PROFILES[19].behaviour = 'stale';    // active, but long ago

const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString();
export function lastActivityFor(p) {
  if (p.behaviour === 'stale') return daysAgo(300);
  return daysAgo(3 + (Number(p.nick.replace('member','')) % 20));
}

// A real, valid JPEG, made unique per person by a COM segment carrying their
// name - so "is this the right person's face?" is answerable from the bytes.
const BASE_JPEG = Buffer.from(
 '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
 'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA' +
 'AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64');
export function jpegFor(name) {
  const tag = Buffer.from('ASL-TEST:' + name, 'latin1');
  const len = Buffer.alloc(2); len.writeUInt16BE(tag.length + 2);
  return Buffer.concat([BASE_JPEG.subarray(0, 2),                 // SOI
                        Buffer.from([0xFF, 0xFE]), len, tag,      // COM
                        BASE_JPEG.subarray(2)]);
}
export const picUrl = (p, size) =>
  `https://picav2-c${size}.cdn.fetlife.com/picture/attachments/${p.attachment}/a${size}.jpg?1758000000-abc${p.attachment}`;

const PER_PAGE = 8;
export function kinkstersPage(n) {
  const slice = PROFILES.slice((n - 1) * PER_PAGE, n * PER_PAGE);
  const cards = slice.map(p => `
    <div data-member-card="${p.nick}">
      <a href="/${p.nick}"><img src="${p.behaviour === 'nopic' ? '' : picUrl(p, 160)}" alt=""></a>
      <a href="/${p.nick}">${p.nick}</a>
      <span>${p.age}${p.gender} ${p.role}</span>
      <a href="/p/united-states/arizona/${p.city.toLowerCase()}">${p.city}</a>
    </div>`).join('\n');
  // The logged-in user's own avatar sits in the header of every page.
  return `<!doctype html><html><head><title>Kinksters</title></head><body>
    <header><img src="https://picav2-c50.cdn.fetlife.com/picture/attachments/999999/a50.jpg?1758000000-me" alt="you"></header>
    <main>${slice.length ? cards : '<p>No members found.</p>'}</main></body></html>`;
}

export function activityJson(p) {
  return JSON.stringify({ story_groups: [ { stories: [
    { created_at: lastActivityFor(p),
      author: { nickname: p.nick,
                avatar_url: p.behaviour === 'nopic' ? null : picUrl(p, 400),
                profile_url: 'https://fetlife.com/' + p.nick } } ] } ] });
}
export function activityHtml(p) {
  return `<!doctype html><html><body>
    <header><img src="https://picav2-c50.cdn.fetlife.com/picture/attachments/999999/a50.jpg?1758000000-me"></header>
    <div class="story"><time datetime="${lastActivityFor(p)}">recently</time></div>
    <img src="${picUrl(p, 400)}" alt="${p.nick}"></body></html>`;
}
export function profilePage(p) {
  // A 'nopic' profile has no picture ANYWHERE, page included. Otherwise the
  // app is right to find one there, and the test would be asserting a bug.
  const own = p.behaviour === 'nopic' ? '' : `<img src="${picUrl(p, 400)}" alt="${p.nick}">`;
  return `<!doctype html><html><head>
    <meta property="og:image" content="https://fetlife.com/assets/logo/og-image-1.png">
    </head><body>
    <header><img src="https://picav2-c50.cdn.fetlife.com/picture/attachments/999999/a50.jpg?1758000000-me"></header>
    ${own}</body></html>`;
}
export const byNick = n => PROFILES.find(p => p.nick === n);

// ---------------------------------------------------------------------------
// A ring of three people who all appear on each other's profile pages, the way
// FetLife really draws them: friend strips, feeds, sidebars. Their activity
// feeds carry a date but no avatar, so the photo has to come off the profile
// page - which is the path where ownership used to be claimed for every
// picture on the page, poisoning everyone else's.
// ---------------------------------------------------------------------------
export const HEADER_PIC =
  'https://picav2-c50.cdn.fetlife.com/picture/attachments/999999/a50.jpg?1758000000-me';

export const RING = ['alpha', 'beta', 'gamma'].map((nick, i) => ({
  nick, age: 30 + i, gender: 'F', role: 'Switch', city: 'Phoenix',
  attachment: 700000 + i,
}));

export function ringActivityJson(p) {
  return JSON.stringify({ story_groups: [ { stories: [
    { created_at: daysAgo(2),
      author: { nickname: p.nick, avatar_url: null,
                profile_url: 'https://fetlife.com/' + p.nick } } ] } ] });
}

export function ringProfilePage(p) {
  const others = RING.filter(o => o.nick !== p.nick);
  return `<!doctype html><html><body>
    <header><img src="${HEADER_PIC}" alt="you"></header>
    <main><img src="${picUrl(p, 400)}" alt="${p.nick}"></main>
    <aside class="friends">
      ${others.map(o => `<a href="/${o.nick}"><img src="${picUrl(o, 160)}"></a>`).join('\n')}
    </aside></body></html>`;
}

export const ringByNick = n => RING.find(p => p.nick === n);

// ---------------------------------------------------------------------------
// The kinksters page as FetLife serves it since 2026-12: no pager, no Next
// link, ?page= ignored, and more people appended as you reach the bottom.
// The appending is done by a real inline script so the page grows the way the
// live one does, in response to actual scrolling.
// ---------------------------------------------------------------------------
export const SCROLL_BATCH = 8;

function cardHtml(p) {
  return `
    <div data-member-card="${p.nick}">
      <a href="/${p.nick}"><img src="${picUrl(p, 160)}" alt=""></a>
      <a href="/${p.nick}">${p.nick}</a>
      <span>${p.age}${p.gender} ${p.role}</span>
      <a href="/p/united-states/arizona/${p.city.toLowerCase()}">${p.city}</a>
    </div>`;
}

// The same list, loading either way. `mode` 'scroll' appends when the bottom
// comes into view; 'button' does nothing until a "Show more" is pressed. The
// live page does both, so the crawl has to handle both.
export function infiniteKinkstersPage(mode = 'scroll') {
  const data = PROFILES.map(p => ({
    nick: p.nick, age: p.age, gender: p.gender, role: p.role, city: p.city,
    pic: picUrl(p, 160),
  }));
  const boxed = mode === 'container';
  return `<!doctype html><html><head><title>Kinksters</title></head>
    <body${boxed ? ' style="margin:0;overflow:hidden"' : ''}>
    <header><img src="${HEADER_PIC}" alt="you"></header>
    ${mode === 'counted' ? '<h2>Kinksters <span>(' + PROFILES.length + ')</span></h2>' : ''}
    ${boxed ? '<div id="scroller" style="height:80vh;overflow-y:auto">' : ''}
    <main id="list">${PROFILES.slice(0, SCROLL_BATCH).map(cardHtml).join('\n')}</main>
    <div style="height:1200px"></div>
    <div id="sentinel" style="height:40px">${mode === 'button' ? '' : 'loading more...'}</div>
    ${mode === 'button' ? '<div id="showmore" style="border:1px solid #444;padding:10px;text-align:center"><span>Show more</span></div>' : ''}
    ${mode === 'mixed' ? '<button id="showmore" style="display:none"><span>Show</span>&nbsp;<span>more</span> <span>&#8250;</span></button>' : ''}
    <div data-member-card="decoy-card-control" style="display:none">
      <button>Show more</button>
    </div>
    ${boxed ? '</div>' : ''}
    <script>
      window.__ALL = ${JSON.stringify(data)};
      window.__shown = ${SCROLL_BATCH};
      window.__loads = 1;
      function appendMore() {
        if (window.__shown >= window.__ALL.length) return;
        const next = window.__ALL.slice(window.__shown, window.__shown + ${SCROLL_BATCH});
        window.__shown += next.length;
        window.__loads++;
        // 'flaky': after the second lot, go quiet for longer than one of the
        // crawl's waits - a slow answer, not the end of the list.
        if ('${mode}' === 'flaky' && window.__loads === 2) window.__deadUntil = Date.now() + 4000;
        const list = document.getElementById('list');
        for (const p of next) {
          const d = document.createElement('div');
          d.setAttribute('data-member-card', p.nick);
          const whole = '<a href="/' + p.nick + '"><img src="' + p.pic + '" alt=""></a>' +
                        '<a href="/' + p.nick + '">' + p.nick + '</a>' +
                        '<span>' + p.age + p.gender + ' ' + p.role + '</span>' +
                        '<a href="/p/united-states/arizona/' + p.city.toLowerCase() + '">' + p.city + '</a>';
          // 'slowcards': the card's frame and name arrive first and the rest
          // is filled in a moment later, as a page drawn by script does.
          if ('${mode}' === 'slowcards') {
            d.innerHTML = '<a href="/' + p.nick + '">' + p.nick + '</a><span>...</span>';
            setTimeout(function () { d.innerHTML = whole; }, 1500);
          } else d.innerHTML = whole;
          list.appendChild(d);
        }
      }
      window.__clicks = 0;
      if ('${mode}' === 'mixed') {
        // What the live page does: it appends on its own for a while, then
        // stops and asks for a button press instead.
        var autoLeft = 1;
        var obs = new IntersectionObserver(function (entries) {
          if (!entries.some(e => e.isIntersecting)) return;
          if (autoLeft > 0) { autoLeft--; setTimeout(appendMore, 250); return; }
          obs.disconnect();
          document.getElementById('showmore').style.display = '';
        });
        obs.observe(document.getElementById('sentinel'));
        document.getElementById('showmore').addEventListener('click', function () {
          window.__clicks++;
          setTimeout(appendMore, 250);
        });
      } else if ('${mode}' === 'button') {
        document.getElementById('showmore').addEventListener('click', function () {
          window.__clicks++;
          setTimeout(appendMore, 250);
        });
      } else {
        // Load more a moment after the bottom comes into view, the way a real
        // lazy list does - never instantly, so the crawl has to wait for it.
        new IntersectionObserver(function (entries) {
          if (Date.now() < (window.__deadUntil || 0)) return;
          if (!entries.some(e => e.isIntersecting)) return;
          // 'throttled': once, FetLife answers "too many requests" instead.
          // 'refusing': from the second lot on, every ask is refused.
          if ('${mode}' === 'refusing' && window.__loads >= 2) {
            fetch('/p/throttle-probe?' + Date.now()).catch(function () {});
            return;
          }
          if ('${mode}' === 'throttled' && window.__loads === 2 && !window.__refused) {
            window.__refused = true;
            fetch('/p/throttle-probe').catch(function () {});
            return;
          }
          if (entries.some(e => e.isIntersecting)) setTimeout(appendMore, 250);
        }).observe(document.getElementById('sentinel'));
      }
    <\/script>
  </body></html>`;
}

// ---------------------------------------------------------------------------
// Town pages for a run through several places: a short, complete list under
// the heading FetLife prints, "Kinksters (N)". One town is empty; one is the
// lockout page, which is what every address turns into once FetLife has had
// enough.
// ---------------------------------------------------------------------------
export const PLACE_PEOPLE = { aguila: 3, ajo: 0, alpine: 5 };

export function placePage(slug) {
  const n = PLACE_PEOPLE[slug] || 0;
  const people = Array.from({ length: n }, (_, i) => ({
    nick: slug + '-p' + i, age: 30 + i, gender: 'F', role: 'Switch', city: slug,
    attachment: 800000 + slug.length * 100 + i,
  }));
  return `<!doctype html><html><head><title>Kinksters living in ${slug}</title></head><body>
    <header><img src="${HEADER_PIC}" alt="you"></header>
    <h2>Kinksters <span>(${n})</span></h2>
    <main>${people.map(cardHtml).join('\n') || '<p>Nobody here yet.</p>'}</main>
  </body></html>`;
}

export function lockedPage() {
  return `<!doctype html><html><head><title>Temporarily Locked Out | FetLife</title></head><body>
    <h1>Temporarily Locked Out</h1><p>You've tripped our security system.</p></body></html>`;
}
