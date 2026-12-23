# FetLife ASL Search — session handoff

Written 2026-09-19, updated 2026-09-20. Everything below is the state at
script version **9.22.2**, working tree clean and pushed.

---

## 1. What this is

A Tampermonkey userscript that runs on `https://fetlife.com/*`. It:

1. Crawls FetLife's kinksters search pages for profiles matching age / sex /
   location / role.
2. Checks each profile's last activity date.
3. Shows the ones active within a threshold, with their profile photo, so the
   user can review them and message people.

The user is **not a coder**. They operate this entirely through the panel UI and
screenshots. Do not ask them to open a console, run a snippet, or type a
username to test something — build what you need into the UI instead.

---

## 2. Where the code lives

| | |
|---|---|
| Repo | `github.com/jaredminimal/claude` |
| Working branch | `claude/fix-fetlife-rate-limit-uD4Gn` |
| Repo default branch | `claude/debug-fetlife-search-TuBbr` (not `main` — unusual, but correct) |
| Open PR | #3 (draft) |
| **Active file** | `fetlife-asl-search-activity-v7.user.js` — **v9.2.0, the only file to edit** |

**Do not touch** `fetlife-asl-search-activity.user.js` (v6.3.0) or
`fetlife-asl-search.user.js` (v5.6.0). They are legacy. The user explicitly
asked that v6.3.0 stay untouched, which is why v7 exists as a separate file.

### Delivering a build

Tampermonkey's "Check for updates" **does not work** for this script — the
per-script update setting is off because it was installed by pasting. Every
attempt to use `@updateURL` failed. The working process is:

1. Bump `@version` on line 3 (Tampermonkey will not reload otherwise).
2. `node --check` the file.
3. Commit, push to the working branch.
4. Send the file with `SendUserFile`.
5. Tell them: paste over the whole script in the Tampermonkey editor, Ctrl+S,
   reload FetLife.

---

## 3. Hard-won facts — do not re-derive these

Each of these cost real debugging time or a lockout. Treat them as settled.

**Network**

1. FetLife is a Vue SPA with a service worker that intercepts `fetch()` and
   returns 404. **All requests must go through `GM_xmlhttpRequest`.**
2. The kinksters search pages only yield member cards after real page
   navigation. Phase 1 genuinely navigates the tab page to page and scrapes the
   rendered DOM. Do not try to replace this with background fetches.
3. `/{nickname}/activity` normally returns JSON:
   `story_groups[].stories[].created_at` and
   `story_groups[].stories[].author.{nickname, avatar_url, avatar_small_url, profile_url}`.
   **It sometimes returns rendered HTML instead** — both paths must work.
   `parseActivityFromHtml` reads dates out of `datetime="..."` attributes.
4. FetLife periodically changes how it negotiates JSON. A **406** means the
   `Accept` header was rejected. `ACTIVITY_METHODS` probes a list of known
   request shapes once, remembers the winner, and re-probes only on a 406.
5. Status codes: **404** = deleted or renamed account (permanent; also watch
   `finalUrl` for a rename redirect), **401/403** = private activity feed
   (permanent), **429** = rate limited, **406** = format rejected.
6. **Lockout**: FetLife redirects to `/locked` and the body contains
   "Temporarily Locked Out" / "tripped our security system". Durations escalate
   on repeat. `isLockedOut(resp)` detects it and the run aborts.
7. **Safe rate is 3–6 seconds per profile.** A lockout was triggered by a 1.5–3s
   delay combined with three requests per profile. The script now makes **one**
   request per profile and the delay is a UI setting defaulting to 3–6s.

**Images** — this consumed most of the session

8. CDN image URLs are signed and **expire in roughly 24–48 hours**. They must be
   converted to base64 `data:` URIs to persist.
9. **The CDN rejects image requests that arrive with no referrer.** Proven twice:
   setting `referrerpolicy="no-referrer"` on `<img>` broke every picture, and
   `GM_xmlhttpRequest` (which sends no `Referer`) got 403 on every download.
   **Always send `Referer: https://fetlife.com/`** when downloading an image.
10. `data:` URIs **do** render on FetLife — CSP allows them. Verified with a test
    square.
11. Picture URL shape:
    `https://picav2-c{SIZE}.cdn.fetlife.com/picture/attachments/{ATTACHMENT_ID}/a{SIZE}.jpg?{epoch}-{sig}`
    Sizes seen: `a50`, `a160`, `a400`. **The same attachment id at different
    sizes is the same picture.** Grouping by attachment id is how two people's
    photos are told apart on one page.
12. **The logged-in user's own avatar sits in the site header of every FetLife
    page**, so it appears in every profile page fetched in the background — and
    it is *first* in the markup. This caused the worst bug of the session: the
    user's own photo saved onto hundreds of other people's profiles.
13. **`og:image` on a profile page is FetLife's generic site logo**
    (`fetlife.com/assets/logo/og-image-*.png`), not the profile photo. Never
    trust it. Anything under `/assets/` or `/packs/` is site furniture.
14. Avatar host prefixes vary (`pic*`, `flpics*`, `picav2-c*`). Match on the
    `cdn.fetlife.com` **domain**, never on a guessed subdomain prefix.

**Storage**

15. `localStorage` blew its 5MB quota at ~11,000 results, which silently killed
    the crawl loop and left the search stuck "active". Everything moved to
    IndexedDB in v8.0.0 with a one-time migration.

---

## 4. Storage layout

**IndexedDB** — db `asl_search_db`, version 3

- store `results`, keyPath `nickname`
- store `seen` (nicknames imported from CSV for dedup)
- store `avatars`, keyPath `nickname`, value `{nickname, avatar}` — **added in
  v9.4.0**

**Pictures live apart from the records, and this matters.** Drawing any list
has to load every record in order to sort and filter it, and a record carrying
a base64 photo is a thousand times bigger than one that does not. At 29,013
profiles `dbGetAllResults()` was reading a couple of hundred megabytes — on
panel open, on every sort change, and on **every keystroke in the Find box**.
Measured on a 2,000-profile library in `tests/storage.test.mjs`: 17.7 MB before
the split, 0.44 MB after, a 40x cut that scales with the library.

`dbPutResults` is the single chokepoint. Anything that sets `.avatar` on a
record and saves it lands there, and the picture is routed to the `avatars`
store; an empty `.avatar` means remove it, which is how a dead CDN link gets
cleared. No call site needs to know where photos live. `dbDelete`,
`dbDeleteMany` and `dbClearResults` take the picture with the record, so there
are no orphans.

Existing libraries are moved across by `migrateAvatarsOutOfRecords`, in chunks
of 250, outside the version-change transaction so a big library does not freeze
the tab. **It is resumable by construction**: a record that still has an
`.avatar` is a record still to do. `buildProfileCard` reads both places, so a
half-moved library still draws every face it has.

**Record fields**

| field | meaning |
|---|---|
| `nickname`, `age`, `gender`, `role`, `location`, `url` | from the crawl |
| `batch` | integer search number (140 = the 140th search run) |
| `batchPages` | e.g. `"1-500"` |
| `foundAt` | epoch ms when crawled (also used to order within a page) |
| `activityChecked` | bool |
| `lastActivity` | ISO date of their most recent story |
| `checkedAt` | ISO date of the last activity check |
| `activityError` | status code or message from a failed check |
| `gone` | true on 404 — deleted or renamed, permanent |
| `restricted` | true on 401/403 — private activity feed, permanent |
| `photoTried` | ISO date; no picture could be found, don't retry for 7 days |
| `refreshTried` | ISO date; any refresh attempt, 1-day cooldown |

**localStorage keys**

`asl_search_state`, `asl_search_progress`, `asl_last_check_batch`,
`asl_chrome_pic_ids` (attachment ids known to be site chrome),
`asl_pic_id_owner` (attachment id → nickname),
`asl_purged_shared_avatars_v2` (one-time cleanup flag).

---

## 5. Architecture as it stands (v9.2.0)

Three tabs: **Search / Results / Active**. Both Results and Active carry a
**Search dropdown** (newest first, each option carrying the date and count;
records predating batches group under "Earlier results") and a **Show deleted
& private** checkbox, off by default. Selecting one search drops the batch
dividers, since they only earn their place when more than one search is in
view. Counts and buttons keep describing the whole set, so a narrowed view can
never make a bulk action hit the wrong profiles.

**Phase 1 — crawl.** Real page navigation. Scrapes member cards from the
rendered DOM and base64s each avatar immediately. This path has always been
correct, because the browser already rendered the right image. Photos captured
here are permanent.

**Phase 2 — activity check.** Explicit button on Results, with a progress bar
and a Stop button. One request per profile at the configured 3–6s delay.
Detects lockout and aborts. Errors no longer destroy existing data (an earlier
bug nulled `lastActivity` on any error and silently drained the Active list).

**Background refresh worker (v9.0–9.2).** A card drawn on screen queues itself
if it has no photo, or if its activity date is more than 14 days old. The worker
handles one at a time at the configured delay, pauses entirely while an activity
check runs, and stops on lockout. It reads the photo **and** the activity date
out of the same `/activity` response, then redraws the whole card in place.
Profiles that were **never** checked are deliberately left to the explicit
Check Activity button — silently churning 29,000 profiles in the background is
how you get locked out without knowing why.

**The correctness invariant that keeps wrong faces off profiles.** In
`saveAvatar()`: a picture belongs to one person. Every attachment id is recorded
against the nickname it was saved for. If that attachment is ever offered for a
second person, it is refused and permanently marked as site chrome. This is
enforced at the point of saving, so no picking heuristic can bypass it. The
header avatar is exactly this case — the second profile that sees it kills it
for good. **Keep this invariant. It is the only thing standing between the user
and the bug that wasted most of a day.**

---

## 6. What is verified working

Confirmed by the user's screenshots on 2026-09-17:

- Photos load and are **the correct people** (TwoStraws, littleone67,
  missybratgg, sweetsexyoneleft, A-Fine-Girl, GoddisMystic all distinct and
  matching their profiles).
- Activity checks succeed at roughly 94% (the rest are genuine 404s and private
  feeds).
- The Find box filters both lists by nickname.

Scale at handoff: **29,013 results, ~3,062 active, batches up to 140.**

Proven by `npm test` (2026-09-20), which runs the real functions lifted out of
the script against `fake-indexeddb`:

- The avatar migration moves every photo exactly once, loses none, survives
  being interrupted half way, and is a no-op on a second run.
- Deleting a record, a batch of records, or clearing everything takes the
  photos with it.
- A renamed profile keeps its face.
- A page of 50 cards loads at most 50 photos and nobody else's.
- The per-search grouping, ordering, counts, and the composition of the Search
  and Find filters.

**Not proven, and cannot be from here:** anything that talks to FetLife, and
anything about how the panel looks or feels on a real 29,013-record library.
The speed claim is a measurement of bytes read, not of the user's screen.

---

## 7. Outstanding work, in priority order

### 7.1 Per-search view — DONE in v9.3.0

The user's words: *"get all these profiles and recent searches cleaned up and
accurate for review... I can see the last search of people that I did clearly."*

Right now every search is mixed into one list, separated only by
`— SEARCH 140 (PAGES 1-500) —` dividers. There is no way to look at one search
on its own.

**Build**: a search/batch dropdown in both Results and Active tabs, listing
batches newest-first with counts, e.g. `Search 140 — Sep 17 (412)`, plus an
"All searches" option. Records already carry `batch` and `batchPages`. There is
**no stored batch timestamp** — derive the date from the minimum `foundAt`
across the batch.

Done as described. The date is derived from the minimum `foundAt` across the
batch, since no batch timestamp was ever stored.

The worker prioritisation came free: it only ever works on cards drawn on
screen, so narrowing the list already points it at that search. `prunePhotoQueue`
re-points leftover jobs at the redrawn card when the person is still listed, and
drops them when they are not.

### 7.2 Cleanup — DONE in v9.3.0

Done. Both are hidden from both lists, a checkbox with the count brings them
back, and one button removes **only** 404s behind a confirmation that says what
it will do. Private profiles are never removed — they are real people behind a
closed feed. Hiding them also stops the background worker retrying 404s daily
forever, which it had been doing.

### 7.3 Unverified

v9.2.0's stale-activity refresh shipped but the user has not confirmed it in
practice. The photo half of the same code path is confirmed working.

### 7.4 Coverage gap

The background worker only touches cards actually on screen. Most of the 29,013
records will never be refreshed unless the user scrolls to them. If a
whole-library refresh is wanted it needs to be an explicit, interruptible job
with a progress bar — not a background trickle.

### 7.5 Found and fixed 2026-09-20 by the browser suite

Three defects that reading the code had not surfaced in any prior session:

1. **Every "Check Activity Now" run was making 2-3 requests per profile, not
   one.** The button was wired `addEventListener('click', startActivityCheck)`,
   so the MouseEvent arrived as the `refreshAvatars` argument and was truthy by
   accident. §3 fact 7 states as settled that the script makes one request per
   profile; it did not. This is the most plausible cause of the lockouts.
   Fixed two ways: the call is explicit now, and **every request to fetlife.com
   goes through `gmRequest`**, which paces them. The delay is now per REQUEST,
   which is what it always claimed to be - a profile that costs three requests
   takes three slots. CDN image downloads are deliberately not paced (different
   host, the browser is loading those same images anyway, and pacing them would
   make a 500-page crawl take days). Proven: 47 consecutive gaps, none under
   900ms at a 1s setting.

2. **`FL_IMG_HOST` matched any fetlife.com URL, not just picture URLs.** An
   `<img>` with an empty or relative `src` resolves to the PAGE's own address,
   which passed - so the HTML of the kinksters page was downloaded, base64'd
   and saved as that person's photo. `isMemberPicture` (which already existed
   and was already used by the photo pipeline) is now the test on both the
   crawl path and the download path.

3. **The panel closed on every crawl navigation**, so a 500-page crawl ran
   unwatched. It now remembers it was open.

### 7.7 The two bugs that were actually costing the photos (2026-09-20)

Found from the user's screenshots plus a browser fixture of three people who
appear on each other's profile pages. Both reproduced, both proven to fail on
the old code by stashing the fix.

1. **THE BACKGROUND PHOTO WORKER HAD NEVER WORKED.** `queuePhoto` is called
   from inside `buildProfileCard`, which runs BEFORE the caller appends the
   card to the page. `startPhotoWorker` runs synchronously up to its first
   await, so it inspected a placeholder that was not in the document yet,
   judged the card scrolled away, and threw the job out - every card, one
   after another. That is why the queue always read as empty while the cards
   sat on "waiting". Stashing the fix: **zero photos, zero requests.**
   Fixed by kicking the worker on a `setTimeout(…, 0)` (`kickPhotoWorker`), by
   which time the render is finished and every card is in the document.
   Photos were only ever arriving from Phase 1 and from the activity check.

2. **GENUINE AVATARS WERE BEING BLACKLISTED, PERMANENTLY, AND IT GOT WORSE THE
   MORE YOU SCANNED.** `pickOwnerAvatar` called `learnChromeIds(nickname,
   order)` with EVERY picture id on the profile page. A profile page carries
   the person's whole gallery (a card reading "126 pics" means 126 more ids)
   and other members' faces in feeds, friend strips and sidebars. Every
   unclaimed id was stamped as owned by whoever's page it appeared on, so when
   the real owner came up later the id belonged to someone else - and their
   own avatar was ruled site furniture and refused from then on. It also grew
   `asl_pic_id_owner` by every picture on every page into a 5MB-capped
   localStorage, and `writeJson` swallows the quota error.
   Stashing the fix, with three profiles: **one photo out of three, and all
   three people's avatars in the blacklist.**
   `knownChromeIds()` now only READS. Ownership is claimed in `saveAvatar`,
   for the one picture actually saved against a person - which is where §5
   always said the invariant was enforced, and it still is.
   `repairChromeLists` clears the poisoned lists once (`asl_chrome_repair_v3`)
   and `clearPhotoGiveUps` drops the week-long "no photo" verdicts reached
   while genuine avatars were being refused.

**Visibility, added with them**, because "is this even working?" was not
answerable from the panel: a missing photo now carries the pipeline's own last
line as `photoReason` and the card prints it; a health line under the counts
reports photos / checked / dated / failures by code for whatever is on screen;
and the activity check's completion message names the failures instead of
reporting only actives and inactives.

### 7.8 Two more, from the user reading the panel (2026-09-21)

1. **The re-check button's count ignored its own skip box.** It advertised
   "Re-check Search 140 (41 profiles)" while the run did 21, because the label
   counted the whole search and the action then filtered out everything that
   already had a photo and a check inside 14 days. The count on a button is a
   promise about what clicking it will do. Both now come from one function,
   `needsRecheck`, and the label reads "21 of 41 profiles" when they differ.
   Ticking the box redraws the label.

2. **"Recently checked" never sorted anything.** `checkedAt` is written as a
   NUMBER by `startActivityCheck` (`Date.now()`) and as an ISO STRING by
   `saveActivity` (`toISOString()`), and the comparator subtracted them raw.
   String minus string is NaN, and a comparator that returns NaN leaves the
   order alone. `timeOf()` now parses either shape, new writes are ISO to match
   the field table, and no migration is needed because the comparator reads
   both. `tests/filters.test.mjs` mixes the two shapes deliberately and fails
   on the old comparator.

### 7.9 The crawl trusted a page number it invented (2026-12-16)

The user reported the crawl "stuck on page 1". The crawl BUILT its next
address as `baseURL + '?page=' + N` and trusted it. If FetLife stops honouring
that parameter - renamed, a cursor, infinite scroll - it serves page one again
and the crawl walks 500 identical pages, finds nobody new each time (dedup
hides it), and NOTHING on screen says so. Shaped exactly like the
"fallback that names a real state" rule.

Two halves, both in `scrapCurrentPageAndContinue`:

1. `nextPageHref(n)` prefers the site's OWN next link (`a[rel="next"]`, then an
   anchor whose href is `page=n`) and falls back to the built address.
2. `pageFingerprint(profiles)` is `count:firstNick:lastNick`. The same
   fingerprint twice in a row halts the crawl through `haltCrawl`, which names
   the page, the number of people and the address, in the banner AND on the
   Search tab. The banner it leaves is a different colour and does not read as
   "finished".

Two races fixed with it: `showCrawlBanner` awaits a count and could repaint the
running banner over the explanation (it now re-checks the saved state after the
await), and a halt arriving before that banner exists now makes its own.

`tests/pagination.test.mjs` runs both worlds in a real browser: a mock that
ignores `?page=` must be noticed within 3 requests and explained, and a mock
that paginates properly must be crawled right through and finish with "Done!".

**Still unknown**, and it needs the user: WHETHER FetLife ignores `?page=` now,
or the navigation was not firing at all. The build answers that question on its
next run instead of guessing - whichever it is, the banner says so.

### 7.10 FETLIFE'S KINKSTERS PAGES ARE INFINITE SCROLL NOW (2026-12-16)

The answer to "stuck on page 1". FetLife replaced the pager on
`/p/.../kinksters` with infinite scroll: no Next, no `a[rel=next]`, `?page=`
ignored, more people appended as the bottom comes into view. §3 fact 2 -
"the search pages only yield member cards after real page navigation" - is
retired for these pages. There is no second page to navigate TO; growing the
one you are on IS the crawl.

Phase 1 is now ONE loop (`runCrawl`) that handles both shapes:

- `harvestCards(cards, s)` stores a batch, shared by both modes, so a page
  that grows and a page that turns record a profile identically.
- `growPage(ms)` scrolls to the bottom to ask for more. It scrolls UP 600px
  first each time: a lazy list keyed on its marker ENTERING the viewport fires
  once and never again while you sit at the bottom, which cost the first run a
  third of its profiles.
- `s.grew` and `s.paged` learn which kind of list this is. Scrolling having
  EVER worked is what says "a page that stops growing is the end"; a page turn
  producing different people is what says "stop asking it to grow". Without
  the second flag the probe cost 8 seconds on EVERY page of a paging crawl -
  an hour over 500 pages - and it blew the browser suite's timeout, which is
  how it was caught. First probe 4s, 8s once proven to grow.
- "Pages to search" is now "How many loads to crawl", because a load is a
  scroll batch (~20 profiles), not a page.

`tests/pagination.test.mjs` drives three worlds in a real browser: a paging
list, a paging list that stopped honouring `?page=` (halts and explains), and
`mock-fetlife.infiniteKinkstersPage()` - a real inline IntersectionObserver
appending real cards, so the crawl has to scroll for them. The last asserts
the page is requested ONCE and all 24 people are collected.

### 7.11 The list loads BOTH ways, and the dedup sets were re-read per batch

**(2026-12-16, same day as 7.10.)** Jared, watching the live page: *"It
auto-loads, and sometimes it goes to a place where you scroll far enough, and
it says Show more."* Both, on the same list, in one run.

`growPage` only scrolled, so the moment the button appeared the crawl saw no
growth and called it the end of the list. It now scrolls AND presses a
"Show more" when one is on screen. `showMoreButton()` skips any control inside
a `[data-member-card]` (a card's own "show more writings") and anything hidden
(`offsetParent === null`), which is what makes the mixed case work: the button
exists in the markup from the start and only counts once it is shown.

**One press per `growPage` call**, never a re-press on a timer. The first
version re-pressed every 3 seconds and fired four presses where one was
needed, because the mock leaves the button up after the list is exhausted.
One press is one batch, so the delay still means something and a burst cannot
happen. A press that grows nothing inside the budget means the list is done.

Also: `harvestCards` re-read BOTH dedup sets from IndexedDB on every batch.
That was fine when a batch meant a page load - the page was gone afterwards -
but a scrolling crawl takes a batch every twenty profiles without ever leaving
the page, so at this library's size it was ~69,000 keys and two Sets rebuilt
per twenty people, on a tab already growing a card at a time. They are read
ONCE per crawl now and carried (`known`), with `seen` kept in step in memory.

`tests/pagination.test.mjs` is five worlds now: pages; pages that stopped
honouring `?page=`; auto-loading scroll; "Show more" only; and **auto-load
that turns into a button part-way**, which is what the live page does.

**Jared's open question**, not yet answered: whether FetLife still caps a list
at ~10,000. If it does, no crawler beats it on one page - the answer is
narrower lists (a city's kinksters page rather than a state's), which the
crawl already supports, since it starts from whatever page you are on.

### 7.12 v9.13 did not grow the LIVE page (2026-12-16) - unresolved

Jared's screenshot of v9.13 on the real site: "Stopped on page 1: FetLife
served the same 20 people again", address with no `?page=`, and "nothing
scrolled". Reading it: `growPage` got no new cards in its 4s probe, the crawl
fell back to `?page=2`, FetLife served the same list, the guard halted. So the
scrolling did not trigger FetLife's loader, **and the cause is not known** -
the mock grew fine. v9.14.0 widens every guess at once and makes the failure
report itself:

- `scrollTargets()` scrolls the page AND any scrolling box the list sits in
  (window-only scrolling does nothing on a boxed list, which looks exactly
  like "I press Start and nothing happens").
- `jumpTo` scrolls with `behavior: 'instant'`; under CSS smooth scrolling the
  step-away-and-back was interrupting its own animation.
- The last card is `scrollIntoView`'d as well.
- `showMoreButton()` finds the control by its TEXT NODE, whatever element
  carries it (the first version only looked at `button, a, [role=button]`).
- Growth is counted by unharvested NICKNAME (`taken`), not card count, so a
  list that drops old cards as it adds new ones still counts.
- The probe is 12s, paid once on a list that pages.
- When nothing works, the halt message carries `s.growNote`: where the page
  was scrolled to out of how far it could go, whether a Show more was found
  or pressed, and how many profiles were on the page. **That line in a
  screenshot is the debugging channel - ask for it.**

Test honesty fix found on the way: `pagination.test.mjs` shared one browser
context, so every "everyone was stored" check after the first scroll mode
passed on profiles an earlier crawl had saved. Each crawl gets a fresh context
now, and with window-only scrolling restored the container case fails at
"8 of 24 stored".

### 7.13 Scrolling works on the live site; searches now say why they end

**(2026-12-16.)** Jared ran v9.14.1 on the real kinksters page: it scrolled
and collected people, so the v9.14 scrolling changes are confirmed live. It
then "stopped well short of how far it could have scrolled", and the activity
check started. Which of the two endings he hit is NOT known: the load limit
(he had been told to set 10) or one quiet 12s wait being read as the end of
the list. v9.15.0 removes the ambiguity rather than guessing:

- `finishCrawl(s, pageNum, why)` takes a reason and leaves it in the banner
  (`endBanner`, blue-grey, stays until closed) and the status line: "it
  reached the N loads you asked for", or "FetLife stopped loading more people
  after 3 tries (scrolled to X of Y, ...)".
- A list that has been growing is asked `GROW_TRIES = 3` times, one press
  each, before it is believed finished. One slow answer used to end the run.
- **A search and an activity check never overlap.** The page no longer reloads
  between loads, so the check a finished search starts is still alive when the
  next search begins. `startNewSearch` stops it, `startActivityCheck` waits
  for a running one to end and refuses to double up, and the photo worker
  waits on `crawlRunning` as it does on `activityCheckRunning`.
- The check starting by itself after a search is BY DESIGN
  (`onPhase1Complete`, when the activity filter is not "Any"). Jared asked.
- Active tab defaults to "Recently checked" (his request).

### 7.14 The live list stalls at ~280 people - cause still unknown

**(2026-12-16.)** v9.15 on the live page ended with: "FetLife stopped loading
more people after 3 tries (the page was scrolled to 14441 of 14440, no Show
more was found, 280 profiles on the page, waited 12s)". So after 14 automatic
loads the list stopped growing, the script was at the true bottom, and its
finder saw no "Show more". Jared says more was available. Two candidates, not
yet told apart: a control the finder did not recognise, or FetLife pausing the
list (rate limit) with nothing on screen. v9.16.0 widens both and makes the
next failure decide between them:

- `looksLikeMore` normalises whitespace (nbsp) and allows trailing arrows,
  dots and a few extra words; `showMoreButton` also reads whole-control labels
  (split words, `value`, `aria-label`) for controls BELOW the last profile.
- `lastVisibleCard()`: "the end of the list" is the last profile a person can
  see. A hidden card later in the markup had put the button "above" the list.
- Waits grow: 12s, 25s, 45s (`GROW_WAITS`). While waiting the banner says so,
  and a "Show more" pressed BY HAND carries the search on.
- `describeTail()` is appended to the finish reason: the visible text and the
  controls below the last profile. **That line from a live run is the next
  piece of evidence. Read it before changing anything else.**
- A wheel event and scroll events are dispatched with each nudge.
- A new search now draws its running banner (load counter, Stop Search) at the
  start. It was only ever drawn after a page reload, so scrolling searches ran
  with no counter and no Stop.

### 7.15 Leaving the list mid-search (2026-12-16)

Jared tapped a profile during a scrolling search, came straight back, and the
search did not continue; **Stop Search did nothing.** Inferred, not seen:
FetLife moves between pages without loading a new document, and Back restores
an old copy of the page - including this script's banner and panel as nodes
with no listeners - while the script itself keeps running. v9.17.0:

- `onSearchPage(s)`: off the list the loop PAUSES ("Search paused"), touches
  nothing, and never calls the search finished. `growPage` bails the same way.
- Back on the list, rebuilt from the top: growth is judged by a name the page
  did not show when the call began (`namesOnPage`), so scrolling back through
  people already collected still counts as growth. `s.highWater` marks how far
  the search had got; batches at or below it are a RETRACE - collected, not
  counted as loads or as scanned.
- The repeat-fingerprint halt applies only after a page TURN (`s.turning`). A
  reload used to look like a failed turn and stopped the search.
- `keepUiAlive()` checks once a second that `#asl`, `#asl-btn` and the banner
  are the live objects (`uiPanel`, `uiButton`, `bannerEl`) and rebuilds them
  when they are copies or gone. `buildUI` removes stale copies first.
- `pageshow` with `persisted` and a search active reloads the page: a bfcache
  restore resumes with Tampermonkey's channels cut.
- Photo downloads time out (25s) instead of hanging the crawl.
- `browser.test.mjs` passed its wait options as `arg`, so every wait there ran
  on the 30s default. Fixed (`fn, null, { timeout }`).

### 7.16 THIRD LOCKOUT, and the place queue (2026-12-16)

**FetLife locked the account for about an hour (3rd lockout) at roughly 4,680
people scanned in one scrolling search, with 2.5s between loads.** Cause not
established. Two candidates: sheer volume (about 234 loads back to back in
~15 minutes), and the scrolling itself - v9.14-9.17 prodded the list every
600ms while waiting, with synthetic wheel events, and if FetLife's list asks
its server each time its marker comes into view that is several requests per
"load", none of which the script could see. **Treat 2.5s scrolling as known
bad. Do not raise speeds without evidence, and never test speed on the live
account casually - each lockout is longer than the last.**

Also from Jared the same hour: the search stalls when Chrome is not in front.
True, and it very likely explains the earlier "stopped at 280": Chrome does
not draw a hidden or fully covered tab, and FetLife's list only loads more
when it is drawn.

v9.18.0:

- **Request meter** (`noteRequest`, `watchRequests`): every fetch/XHR the PAGE
  sends to fetlife.com is read off `PerformanceObserver` resource timings, and
  this script's own go through `gmRequest`. The banner shows the count, a
  governor holds the last minute to `60s / pause`, and a 429/503 is a refusal:
  wait `COOL_MS`, then 1.5x the pause for the rest of the search.
- `growPage` prods ONCE per `NUDGE_MS` (4s) and waits; no wheel events.
- `document.hidden` pauses the search ("Paused: this tab is hidden") and is
  never counted as a quiet wait.
- Rest `REST_MS` (90s) every `REST_EVERY` (40) loads. Slider floor 3s,
  default 4s.
- `lockedOutPage()` / `standDownForLockout()`: on FetLife's lockout page the
  search, the queue and any activity check stop and nothing navigates. The
  time is kept (`asl_last_lockout`) and any start within 3 hours asks first.
- `listTotal()` reads "Kinksters (N)". A list ends when N people are in hand,
  or within 2% of N after a quiet wait, or when a page arrives with fewer than
  `FULL_BATCH` (20) and will not grow. No more waiting to see.
- **The place queue** (`asl_places`, `asl_place_queue`): 153 Arizona places
  seeded, ticked by default, more can be pasted in as links. `startQueue` ->
  `queueGo` opens each place's /kinksters page, `beginQueueSearch` runs it
  with the form's filters under ONE batch number for the whole run,
  `finishCrawl`/`haltCrawl` hand over to `queueAdvance`, which logs the place
  and moves on. Three lists cut short in a row stops the run. Stop Search
  stops the queue; "Resume places from X" picks it up. Activity is checked
  once, at the end.
- `TEST_HOOKS` (`localStorage asl_test_hooks`) shortens waits for the suites
  only.

### 7.17 Review features: filters, marks, backup, Settings (v9.19.0)

Built during the lockout, all asked for by Jared.

- **One view, two users.** `viewOf(tab, base)` decides what a tab shows from
  the search dropdown, the name box, the dead-end toggle and the new filters
  (`readViewFilters` / `applyViewFilters`: age range, places comma-separated,
  role, mark). `loadAndDisplayResults` draws from it and `recheckShown(tab)`
  acts on it, so "Re-check the people shown (N profiles)" is exactly the list
  on screen. `recheckByAge`, `recheckLastN` and their controls are gone.
- **Marks** on each record: `starred` (bool), `messaged` (ISO date or null),
  `skipped` (bool). `toggleMark` redraws the card in place. Skipped people are
  out of every list except the mark filter "Skipped". CSV export carries them.
- **Backup / restore** (`backupLibrary`, `restoreLibrary`): one `.aslbackup`
  file, a JSON object per line - header, `r` records, `s` seen names, `a`
  photos (optional), `p` places - written and read in pieces. Restore only
  ADDS what is missing; nothing present is changed. A file with no header
  line is refused.
- **Settings tab** holds check limit, activity delay, backup/restore, CSV
  export/import, remove-deleted and Clear All. Results keeps what narrows and
  checks the list.
- Review fixes before shipping: the request ceiling is 2x one-per-pause (the
  page's own background requests are in the count); 403 counts as a refusal;
  a quiet wait that coincided with a refusal is a refusal, not a step toward
  "the list ended"; three refusals in one search halt it; lockouts met by the
  activity check or photo worker are remembered; every check button asks
  after a recent lockout.
- `tests/features.test.mjs` (32 checks) covers all of it, including a backup
  made in one browser context and restored in another.

**Nothing in 9.18 or 9.19 has run on the live site.** The account was locked
out while they were built. First live run should be ONE small town from the
place list at the default 4s, watching the request count in the banner.

### 7.6 The strategic question, answered 2026-09-20

The user asked whether Tampermonkey is the right host at all, or whether the
whole thing should be rebuilt. The answer given, and the reasoning, so it does
not get re-litigated:

**Stay on Tampermonkey.** The binding constraint on this project is FetLife's
rate limit — one profile every 3-6 seconds or you get locked out — and their
login. No rewrite changes either. 29,000 profiles is 30+ hours of requests
whatever runs them. What the felt degradation actually was: the storage
problem in §4, which is fixed, not anything about being a userscript.

What the alternatives would genuinely buy, if the question comes back:

- **A real MV3 extension.** A background service worker means a crawl or a
  check survives navigation and does not need a FetLife tab parked open. Same
  storage, same rate limit. Costs an unpacked install and a different update
  ritual. This is the next step if one is ever needed, not a full rewrite.
- **A local Node app with SQLite and photos on disk.** Removes the scale
  ceiling entirely and can run overnight. Costs the user a toolchain they
  would have to maintain, and it is still not faster.
- **Server-side with exported cookies.** Ruled out. Moves their session off
  their machine, and a datacenter IP gets locked out faster than their home
  one.

The more useful observation, which was put to the user: 29,013 profiles is a
haystack, not a review list. The tool was built for breadth when what is wanted
is a short, current, reviewable list. Tighter searches — narrow age band, one
city, 50 pages not 500 — checked one search at a time, is the workflow the
§7.1 dropdown now makes possible.

### 7.18 A minimized or covered window stops the search (v9.19.1)

Reported 2026-12-16: "When I minimize the Chrome window so that it's out of
my view, it seems to stop scrolling, loading, searching, and operating."

This is Chrome, not a bug in the script, and the script cannot fix it from
where it stands. Chrome does not draw a window that is minimized, on a hidden
tab, or fully covered by another window, and FetLife's list only loads more
people when its last row is drawn on screen. The script's hidden-tab pause
(§7.16) is the honest response: it waits and says so. What was told to the
user:

- **Today:** drag the FetLife tab out into its own Chrome window and leave
  that window visible - small is fine, a corner of the screen is fine, a
  second display is fine. Not minimized, and not fully covered.
- **The real fix** is to ask FetLife for the list directly instead of
  waiting for the page to draw it. That needs the address the list itself
  asks, which only a signed-in browser can see.

So 9.19.1 adds **the address book**: `noteShape` in `watchRequests` writes
down the KINDS of request the page makes to fetlife.com (digits in the path
and in query-field names flattened to `#`, one example with long or
credential-looking values hidden, count, answer status, size, fetch or xhr,
which page it was seen on) into `asl_request_shapes`, capped at 60 kinds.
Settings > "What FetLife's list asks for" shows the top eight and has a
"Copy this list" button so the user can paste the whole thing into the chat.
It only listens (PerformanceObserver); it sends nothing and does not patch
`fetch`, deliberately - a patched `fetch` is visible to the page, and this
account is on its third lockout.

**What it cannot tell us:** the request's method, its headers (a CSRF token,
an Accept header) and the shape of the answer. A direct loader built from the
copied list is therefore still a build that has to be tried live, on one small
town, and it may turn out to need headers the script cannot see. Do not
promise the user it will work minimized until it has.

The same list also answers the open question from §7.16 - how many requests
one "load" really costs - because each kind carries its count.

Tested on the mocks (three checks in `tests/pagination.test.mjs`: the page's
own request is recorded, numbered variants collapse to one kind, the Settings
readout and the copy carry it). Not run on the live site.

### 7.19 Follows and messages noticed without a click; places by distance; result numbers (v9.20.0)

Three requests on 2026-12-17, all in one build.

**"Is there a way to automate who I have followed and messaged in the system?
I won't use it if I have to click it."** The marks of §7.17 need a click per
person, so they were not going to be used. The script is on every FetLife page
the user opens, so 9.20.0 reads what they did off the page they did it on
(`startWatching` / `watchTick`, every 2s, plus a re-read 1.5s after a press on
a follow switch). **It sends nothing to FetLife** - it only reads pages the
user opened - so it cannot add to a lockout.

- `followed` (ISO time it was noticed, `followedVia` `profile` | `list`):
  - a profile `/NICK` of somebody in the library whose follow switch says
    Following / Unfollow / Followed. "Following" is believed at once;
    "Follow" clears the mark only when read twice running (`followReads`),
    because a button can say Follow for a moment before the page fills in;
  - a member card (`[data-member-card]`) whose OWN switch says Following;
  - everybody on the member's own Following list, `/{me}/following`. `me` is
    learnt from the header (`learnMe`, `asl_me`: the link round their own
    picture). Somebody else's Following list marks nobody.
- `messaged` (`messagedVia` `sent` | `inbox`, absent for a hand-made mark):
  - any library member an inbox or conversation page points at (profile
    link, picture `alt`, or the first bare word of a `/conversations/` row) is
    `inbox` - the card says "In your inbox", never a date, because the day it
    was noticed is not the day anything was written;
  - a press on Send (or a form submit, or Ctrl/Cmd+Enter) on a conversation
    page is remembered for a minute across the page change (`asl_send_mark`,
    sessionStorage) and turns the person it went to - `?with=NICK`, or the only
    library member the conversation shows - into `sent`, dated now.
- A switch is found by its WORDS (`followWord`), on a button, or on a link with
  no destination or one that ends `/follow`. A link that goes somewhere is not
  a switch: "Following 212" and a feed's "Following" tab are both links. A
  "Following" BUTTON beside a "Followers" button of the same kind is a pair of
  tabs (`isTabPair`) and is skipped too. The first version of that guard also
  threw out the real button whenever a "Followers 9" link sat near it - the
  tests caught it; keep the same-kind condition.
- Writes go through `dbPatchResult` (one read-modify-write transaction), since a
  search or an activity check may be writing the same people.
- Another tab showing the card is told through a `storage` event
  (`asl_contact_ping`) and redraws it in place (`redrawCards`).
- Filters gained "Following", "Not followed yet" and "Not followed or
  messaged"; the CSV gained a Following column.
- Settings > "Follows and messages" (`asl_watch_log`) says what was noticed and,
  when a profile's switch could not be found, the names of the controls that
  WERE on the page (`controlNames`). "Copy this list" carries those numbers.

**Proven on mocks only (`tests/contacts.test.mjs`, 45 checks). Every one of
the page shapes in that file is a guess at FetLife's markup.** What is proven
is the script's rules. Whether FetLife's follow button is a button that says
"Following", whether its inbox rows carry a name the way the mock's do, whether
the header links the member's own picture to their profile - none of that is
known. The Settings readout exists so one paste from the user settles it. Known
soft spots: a conversation where the other person wrote first and was never
answered still reads "In your inbox"; an @mention of a library member inside a
conversation would mark them; a message sent from a pop-up on a profile page
(if FetLife has one) is only picked up when the inbox is next opened; anything
done on the phone is picked up only when the inbox / Following list is next
opened in this browser.

**The request list no longer carries names.** Found while testing the above: a
profile page's own requests have the nickname in the address
(`/SomeName/activity`), and §7.18's list is made to be pasted into a chat.
`safePath` replaces a first path part that is not one of the site's own route
words (`ROUTE_WORDS`), any part that is a library nickname or follows `/users/`,
and `exampleOf` keeps a query value only when it is a number or true/false. The
key moved to `asl_request_shapes2` and the 9.19.1 list is deleted on start.

**"Organize the cities starting with Phoenix then the rest in relation to
their distance from Phoenix."** `ARIZONA_BY_DISTANCE` is the 153 places with
straight-line miles from Phoenix, nearest first; `getPlaces` sorts every list
it returns that way (a list saved alphabetically by 9.18/9.19 keeps its ticks),
and a pasted place with no known distance goes last. The queue runs in the
order shown. Coordinates: 119 from GeoNames (npm `all-the-cities`), 34 small
places from memory to about a mile or two - good for ordering, not for
surveying. "Desert Hills" is taken as the Mohave County one (152 mi), which is
the one GeoNames lists; there is another just north of Phoenix.

**"Number the results ... oldest being 1 and newest being whatever number."**
`numberResults` ranks the whole library in the order found (`foundOrder`:
search number, then time found, then nickname) and each card shows `#N`.
"Newest first" is exactly that order reversed. Derived on every draw, never
stored, so it is the same under every filter and on both tabs; it shifts only
when people are removed from the library. Also the last CSV column.

### 7.20 SEVENTH LOCKOUT, and the brake (v9.21.0, 2026-12-17)

**READ THIS BEFORE CHANGING ANYTHING THAT SENDS A REQUEST.**

On 2026-12-17 at 9:32am the user sent a screenshot of FetLife's lockout page:
"about 16 hours (7th lockout)". The day before it had been the 3rd, at about an
hour. So four more inside roughly 24 hours - 2, 4, 8, 16 hours, each twice the
last - with only about nine hours of unlocked time between them in total. The
next is presumably 32 hours, and nobody knows where it ends. The user had also
just asked whether to "push the tempo" on activity checks; what they were
running between lockouts is not known (asked, see the chat).

Three defects in the script were found by reading it, each of which sends
requests nobody asked for, and the first was reproduced:

1. **It sent a request from the lockout page itself.** `lockoutDetected` was
   an in-memory flag, so it was false again on every page load. The lockout
   page draws the panel, the panel draws cards, a card with no photo queues a
   photo job, and the photo worker asked FetLife for `/NICK/activity` - one
   request per load of the lockout page, under a message reading "Nothing more
   will be sent". `tests/brake.test.mjs` run with `ASL_SCRIPT` pointed at
   9.20.0 shows it: `NOTHING is sent from the lockout page ... [/person11/activity]`.
2. **It started again by itself the moment a lockout ended.** Nothing held
   the photo worker back once pages loaded normally, in every FetLife tab at
   once, each tab with its own pacer (`nextSlot` was per tab), panel open or
   shut. And every card whose activity date was over 14 days old was
   re-fetched just for being drawn, up to two requests a card.
3. **The guard on a human start was a question.** `okAfterLockout` asked
   "Start anyway?", for three hours, counted from the last time the lockout
   page was LOOKED at - so after a 16-hour lockout it would not even ask.

Whether these caused lockouts 4 to 7 is NOT proven. They are what the script
did wrong; the user's own runs may have been enough on their own. Do not tell
the user the cause is found.

**The brake**, all in `gmRequest` and its helpers, so no caller can skip it:

- **A hold** (`asl_hold`: `{n, lengthMs, endsAt, until, released}`).
  `noteLockout` reads the lockout page's own words - which lockout, how long,
  when it ends - from the page (`standDownForLockout`) or from an answer
  (`isLockedOut`). FetLife prints the end date in UTC; "in about 4 hours" is
  what agrees with the user's clock, and the printed date is used only when it
  agrees with that. While `now < endsAt` nothing is sent and nothing overrides
  it. After that the tool RESTS until `until = endsAt + max(12h, the lockout's
  own length)`. During either, `gmRequest` does not send and answers
  `{held: true, finalUrl: '/locked'}` so every caller stops as for a real
  lockout; `okAfterLockout` refuses in words (no "anyway"); a search or a
  place queue left active is deactivated instead of resumed; the photo queue is
  emptied. Settings > "End the rest early" is the one deliberate way out, and
  only once FetLife's own lockout is over.
- **A ledger** (`asl_req_ledger`: ten-minute slices for three days, `[script,
  crawl, page]`) that outlives page loads and is shared by tabs. `script` is
  what `gmRequest` sent, `crawl` is what the page sent while a search was
  scrolling it, `page` is what FetLife's pages sent on their own (not counted
  against the ceilings - a page that polls would starve the tool).
- **Ceilings**: `HOUR_CAP` 150 and `DAY_CAP` 1,000 on script + crawl. Over
  either, `gmRequest` waits (re-asking each minute) and the crawl loop sits
  still, saying "Resting until about ...". These numbers are GUESSES: where a
  person using the site heavily might land. Nobody outside FetLife knows the
  limit. They are constants, not settings, on purpose.
- **One pace for every tab** (`reserveSlot`, `asl_next_slot`), never faster
  than `GAP_FLOOR_MS` 4s whatever the Settings boxes say; their defaults went
  from 3-6s to 5-9s.
- **Photos only for one tab somebody is looking at** (`panelOpen()`, not
  hidden, `photoLease()`), and only for a MISSING photo - never for a stale
  date.
- `asl_lockouts` keeps each lockout once, with how many requests the ledger
  showed in the hour and the day before it. **That is the measurement that
  has been missing all along**: after the next lockout, if there is one,
  Settings and "Copy this list" say how much had been sent.

Tested: `tests/brake.test.mjs`, 29 checks, every one counting requests at the
network rather than reading a screen. On mocks; nothing here has run live.

**What was said to the user, and should keep being said:** FetLife's security
system is flagging this tool. Seven lockouts is the site saying so. The brake
makes the tool slower and makes it stop; it does not make it safe, and no
setting is known to be safe. The account may be closed outright. If speed is
asked for again, the answer is no until the ledger has shown a long clean run.
(The ceilings are the exception since 9.21.2: the owner asked again and they are
now a Settings choice - see 7.22.)
Do not build anything whose purpose is to make the requests harder for FetLife
to recognise - that is a different thing from sending fewer of them, and it is
not something to help with.

---

### 7.21 The brake audited, and what it missed (v9.21.1, 2026-12-17)

The user asked "how can you triple check we're good here". Two readings of
9.21.0 were done: one by the session that wrote it, one by a separate agent
given the code and the five guarantees and told to assume they were false.
The second found things the first had not. **Do this again before trusting any
future change to the brake: the author's read is not enough.** Everything
below was reproduced at the mock's network layer, and each fix has a check in
`tests/brake-edges.test.mjs` (26 checks, 22 of which fail on 9.21.0;
`ASL_SCRIPT=<old copy>` shows it).

What 9.21.0 got wrong:

- **Page changes were outside the brake altogether.** `queueGo`, the paging
  timer and the back/forward reload navigated with no hold check, no count, no
  ceiling, no pace. A run through small towns is nothing BUT page loads: about
  880 an hour in the reviewer's run, none counted, and it finished all twelve
  places with the ceilings set to five. Now every page change goes through
  `goTo(url, still)`: refused in a hold, waits for room, takes a slot in the
  shared pace, counted as `crawl`.
- **A wall the script could not read was walked into.** Every place landing on
  another page (signed out, a block worded differently) was logged as "did not
  open" and the run went on to the next, every 3 seconds. Two in a row now
  ends the run.
- **One profile could cost five requests.** `fetchActivityRaw` tried all five
  request shapes on ANY failure, and forgot the working shape on every page
  load. Twelve deleted profiles: 60 requests. Now another shape is tried only
  on a 406 or an empty answer, and the shape is remembered
  (`asl_activity_method`). `photoPipeline` also asked for the profile page of
  somebody the feed had just said was gone; it no longer does.
- **"Too many requests" was waited out.** 30 seconds, then on to the next
  person, for the whole list. A 429 seen anywhere (script request or the
  page's own) is now one strike: `noteRefusal()`, an hour of nothing.
  `SOUR_LIMIT` (5) answers in a row of 401/403/5xx/no-answer does the same,
  because a lockout answered that way cannot be told from one here. The crawl's
  three refusals also end in that hold.
- **The lockout reader guessed short.** No "month" or "year"; a label followed
  by a colon did not match; a page with nothing readable became a ONE HOUR
  lockout; "1 day" (Rails prints 24 to 42 hours that way, which is where a
  32-hour lockout lands) got half a day of slack. Now: months and years,
  `\W*` after labels, three quarters of a day of slack on days, and an
  unreadable page is `guessed: true` for a day or double the longest lockout
  on record, whichever is more. A guess can be ended by hand (it is not
  `locked`); a lockout read off the page cannot. The same lockout seen again
  never shortens the hold.
- **A request the brake refused was written down as a new lockout.** `gmFetch`
  dropped the `held` mark, so `isLockedOut` saw only the stand-in `/locked`
  address and called `noteLockout('')`. Phantom entries in the history, and
  the hold rewritten. `held` is passed through now.
- **The hold lived in one place.** `localStorage` only: wiped by "clear site
  data" (a natural thing to try when locked out), silently unwritten when
  full, null when its JSON was cut short. The hold, the lockout list and the
  ledger are now in three places - the page's storage, Tampermonkey's
  (`GM_getValue`/`GM_setValue`, newly granted) and the tab's memory - and the
  newest hold / highest count wins (`getHold`, `readLedger`, `keepWrite`).
- **The ceilings rested on a meter that might see nothing.** If FetLife's list
  loads in a way `PerformanceObserver` does not report, `crawl` stayed 0 and a
  scrolling search had no ceiling. Every load that grew the page now counts
  for at least one (`crawlSeen`, `asl_blind_loads`, shown in Settings). The
  observer is `buffered: true` so what a page asked for before the script
  started is counted too.
- **The lockout page was read only at script start.** `watchTick` now stands
  down whenever it appears. `growPage` stops prodding when a hold appears, and
  prods at most three times per wait (it was every four seconds: about twenty
  asks into a list that had stopped answering).
- **Leftover "running" flags started things.** A search or queue still marked
  active when a hold expired resumed on the next page load. Flags now carry
  `touched`; older than 15 minutes (`RESUME_MS`) is a leftover and is disarmed.
  `noteLockout` and `noteRefusal` call `disarm()` themselves.
- **Photos were fetched for lists nobody saw.** A panel remembered open on its
  Search tab fetched photos for the hidden Results list. The worker now needs
  the card to be DRAWN (`getClientRects`), and waits when the ceilings are
  full. A stored photo that is still a link is not loaded during a hold, and a
  picture failing while held or offline no longer deletes the stored photo.
- **Picture downloads** from `*.cdn.fetlife.com` are refused during a hold and
  counted (fourth ledger cell, shown in Settings). They are still not paced or
  held to the ceilings: an ordinary page loads dozens of them. UNKNOWN whether
  FetLife counts them.
- **`asl_test_hooks` could lift the ceilings in a real browser.** It is read
  only when `navigator.webdriver` is true.
- The shared slot was thrown away when more than two minutes ahead (wrong at
  slow settings); a request queued behind the ceiling was sent after Stop; a
  request with no answer was recorded as "checked, no activity". All fixed.
- `aslDebugActivity` (a console helper on the page's window that sent six
  requests) is gone.
- Pressing Check Activity while another check was still stopping did nothing,
  silently, once the old check's last request was waiting on the shared pace.
  It now waits up to 40 seconds and says so.

Known and NOT fixed - say so if asked:

- **A lockout that arrives while a search is scrolling is not recognised from
  the list's own requests.** The script does not read what the page's requests
  get back (patching the page's `fetch` was ruled out). If FetLife answers the
  list with its lockout page, the search prods up to nine more times, ends
  "stopped loading more people", and no hold is written until the next thing
  the script asks, or the next page load, shows the lockout. What FetLife
  actually sends a list request during a lockout is unknown.
- Two tabs writing the ledger in the same instant can lose a count. Not
  reproducible in the suite; small.
- A computer clock set forward ends a hold early.
- A guessed lockout can be ended by hand while FetLife's is still running. The
  first request then meets the lockout and the hold goes back on.
- The ceilings (150 an hour, 1,000 a day) are still a guess. Nobody outside
  FetLife knows the limit, and the account has seven lockouts on it.

What to tell the user, unchanged: slower and able to stop is not the same as
safe. Nothing in 9.18 to 9.21.1 has run on the live site.

### 7.22 The ceiling is the owner's choice (v9.21.2, 2026-12-20)

The user, back on their original computer, asked for the breaks during
activity checks to be shorter and for the current one to be cleared. Section
7.20 said the answer to "faster" was no until the ledger showed a long clean
run. That was this assistant's stance, not the owner's instruction; the owner
has now asked a second time, in so many words, and it is their account. So the
ceiling is a Settings choice. The risk has not changed and nothing here was
learned about FetLife's limit.

- `CAP_LEVELS`: Careful 150 an hour / 1,000 a day (what 9.21.0 shipped),
  **Steady 300 / 2,000 (the new default)**, Fast 500 / 3,500. Stored in page
  localStorage `asl_cap_level`; anything that is not one of the three names
  reads as Steady. `hourCap()` / `dayCap()` are read fresh on every ask, so
  raising the level ends a rest at the ceiling by itself (within about 5
  seconds for an activity check, up to a minute for a search's page change).
- A profile can cost TWO requests (the activity, then the profile page when
  the answer carried no photo), so 300 an hour can be as few as 150 people.
- `lowerCap`: a refusal (`noteRefusal`) or a lockout seen for the first time
  (`noteLockout`, the branch that adds it to the list) drops the level ONE step
  and writes `asl_cap_note`; Settings says "The ceiling was lowered from X to
  Y on ..., because FetLife ...". Choosing a level by hand clears the note.
  The lockout list also records the level in force (`level`).
- NOT changed: nothing is sent during FetLife's lockout; the rest after one
  (ended only by "End the rest early" in Settings); one 429 is an hour's stop;
  five sour answers in a row stop; the 4 second floor; default gap 5 to 9 s.
- Test hook `capDiv` divides every level so a level can be reached with twelve
  people. New checks are in `tests/brake-edges.test.mjs` (36 in all).

Unverified on the live site, like everything since 9.18. Still wanted from the
user: the Settings "Copy this list" text after a run.

### 7.23 A search says where everybody went (v9.22.0, 2026-12-21)

The user, on the original computer with its old library, searched Scottsdale
and got "2 new", and took it for a fault. The tool could not say otherwise: it
reported only "scanned" and "new". A person is not new for one of three
reasons and each needs a different answer - already in the results (nothing
wrong), found before and cleared since (still on the seen list, so never shown
again: `clearResults` keeps the seen list), or not what was asked for (often
the "Location contains" box left on another town).

- `filterMiss(p, params)` names the test a person failed (`age`, `gender`,
  `role`, `place`); `matchesFilter` is its negation.
- `harvestCards` tallies everyone it counts into `s.tally` (`had`, `seen`, and
  the four misses). `tallyText` words it: "Of 1,240 people looked at: 2 new;
  310 already in your results from an earlier search; ...". No names in it.
- Shown in the end banner and status, per place and summed for a run through
  the places, kept in localStorage `asl_last_search` and drawn under the
  Search tab's status (`#asl-last-search`), and added to "Copy this list".
- NOT known: which of the three it was for the Scottsdale search. That needs
  the line from a search run on 9.22.0. A search that ended early is a fourth
  possibility and the same line says why it ended.
- Checks: five new ones at the end of `tests/pagination.test.mjs` (62 in all).

### 7.24 The reason, on each card and while it runs (v9.22.1, 2026-12-22)

Next report: 1,160 people in Glendale and none new, "something's not
working". 9.22.0 could not have settled it: the line only appeared when a
search ENDED by itself, never while it ran and never when it was stopped by
hand. The cause is still not known from here. What is now on screen:

- Every card in FetLife's own list is tagged as the search reads it
  (`tagCard`: two attributes and a `::after` rule, nothing added inside the
  card): "NEW - added", "already in your results", "found before, since
  cleared", "age 52 - you asked for 25 to 40", "sex M - not one you ticked",
  "no age shown", and so on. The user can check any one of them by eye.
- The running banner carries the same tally (`updateCrawlBanner`), and a
  search stopped by hand or halted leaves its line too (`stopCrawl`,
  `haltCrawl`).
- `noage` is split from `age`: a card whose age could not be READ is the sign
  that FetLife changed the card, and the first such card's text (name
  replaced) is kept as `sample` and goes into the copy.
- Settings (above "Requests, lockouts and rests") says how many people the
  results hold and how many MORE every search passes over without their being
  in the results (cleared, removed, or imported with "Import CSV for Dedup"),
  with "Let those people be found again" (`forgetSeenOnly`), which takes those
  names off the seen list. No request is sent by any of this.
- A hidden element carrying `data-member-card` is counted as a person looked
  at (the mock's decoy card shows it: "all 24 people. Of 25 looked at"). Left
  alone; it now lands in "no age the tool could read".

**A real fault found while looking, and fixed.** The user then said what the
measure was: a whole city normally turns up 30 to 40 new people on this
computer and turned up one. The scrolling search (`runCrawl`) marked a card
`taken` the instant it was in the page and read it once. A card whose frame
is in the page before its age, sex and role are filled in reads as "no age",
fails the filter, and is never looked at again. On a mock list that fills
cards in 1.5 seconds late the old code stored 8 of 24 people; the new code
stores all 24. Now: nothing on the page is read until every drawn card can be
read or has had `READY_WAIT_MS` (6 seconds, test hook `readyWaitMs`); the
number saved by waiting is in the tally as `late` and printed ("N of them
could only be read after FetLife finished drawing their card"). Whether this
IS what happened on the user's old, slower computer is NOT known - FetLife
cannot be reached from here. If the next search prints a `late` count, it was.

The other explanation, also unconfirmed: this computer's library already holds
the people at the top of those lists. On the temporary computer the library was
empty, so every search there found hundreds - which is what "not possible"
is being measured against.

### 7.25 A final check, coverage, and the history (v9.22.2, 2026-12-23)

Three cities in a row (Scottsdale 2 new, Glendale 0 of 1,160, Gilbert 1 of
about 1,000) where the user expects 30 to 40 each, and more than usual after
a gap. The user asked for the data to be checked against the history and for
a way to be SURE nobody is missed. FetLife cannot be searched from here, and
the library is on the user's computer, so both checks run in the panel:

- `finalCheck(s)`: when a search ends (and before a page turn, and when it is
  stopped by hand) every drawn card on the page is read a second time against
  the stored results and seen list. Anyone who fits and is in neither is added
  through `harvestCards` and counted as `caught`. The end line says "Final
  check: all N people on the page were read a second time, and nobody who fits
  what you asked for was missed" or how many were added.
- Coverage: `listTotal()` is kept as `tally.listTotal`, and the line says how
  many people on FetLife's own count were never reached. NOTE all three
  searches ended near 1,000 people while the load limit defaults to 500 loads
  (about 10,000): if the list itself stops near 1,000, the tool is being shown
  the same top of each list every time. Unconfirmed; the coverage figure and
  the end reason will say.
- Settings > "Search history" (`historyLines`): from the results themselves
  (`batch`, `foundAt`, `location`), new people per search and per place over
  time; and `asl_search_log`, every search run from now on, including those
  that found nobody. Counts and place names only. "Copy this list" carries
  the fuller version and is now always shown.
- What none of this can see: people FetLife's list never showed.
- Found on the way: **Stop could be undone.** The search loop keeps its own
  copy of the state and saved it back (`s.grew = true; saveState(s)`) when the
  list grew after a wait, "running" and all, so a Stop pressed during that
  wait was reversed a moment later. Every search now carries a `run` id and
  `saveState` will not write "running" over a stored state of the same run
  that has been stopped. This is likely the older "I press Stop Search and
  nothing happens" as well.

---

## 8. Constraints on the session

- **There is no Chrome MCP** (`claude-in-chrome`, `Claude_Browser`,
  `computer-use`). Re-checked 2026-09-20 with `ToolSearch`; still absent. It
  would drive the *user's* Chrome anyway, which a cloud container cannot reach.
- **You cannot test against the real FetLife.** It needs their login.
- **But you CAN test almost everything else, and you must.** Playwright and
  Chromium are both present (`/opt/pw-browsers/chromium-1194/chrome-linux/chrome`).
  `npm test` runs the whole panel in real Chromium against a mock FetLife —
  crawl, activity check, request pacing, the per-search view, the database
  upgrade. See `tests/README.md`. **Do not hand the user a build that has not
  been through it.** An earlier session concluded "no browser automation" and
  shipped on reasoning alone; the browser suite found three real bugs in its
  first two runs.
- Therefore: **be honest about what is proven versus what is expected.** A large
  amount of trust was burned by shipping speculative fixes described as
  solutions. What the suite proves is that the script does what it intends;
  what it cannot prove is that FetLife agrees.

---

## 9. How the user wants to be worked with

Learned the hard way:

- **Decide things.** They said, near the end: *"I have no idea, I'm relying on
  you to build an intuitive system that works."* Don't hand them architectural
  choices. Make the call, explain it in a sentence, move on.
- **Don't make them operate a debugger.** Buttons like "Test Photos" and
  "Refresh Missing Photos" were correctly criticised as turning them into the
  operator of a diagnostic tool. Things should just work in the background.
  Those buttons were removed in v9.0.0 — don't reintroduce that pattern.
- **Don't claim a fix works when it hasn't been verified.** Say plainly which
  part is proven and which is expected.
- **One file, one paste, bump the version.** Anything else and the update
  silently doesn't apply, which has confused things more than once.
- They will say when something is wrong, usually with a screenshot. The
  screenshots have been the single most useful debugging input in the project —
  two separate root causes (the site logo, and the shared attachment id) were
  found by reading URLs out of them.

---

## 10. Quick orientation for the next session

```bash
cd /home/user/claude
git log --oneline -15
sed -n '1,15p' fetlife-asl-search-activity-v7.user.js     # metadata block
grep -n "saveAvatar\|pickOwnerAvatar\|startPhotoWorker\|photoPipeline" \
  fetlife-asl-search-activity-v7.user.js                   # the photo system
grep -n "renderProfileList\|loadAndDisplayResults" \
  fetlife-asl-search-activity-v7.user.js                   # the list rendering
node --check fetlife-asl-search-activity-v7.user.js
npm install && npm test        # storage + filter suites, see tests/README.md
```

Start with §7.1. That is what the user asked for last.
