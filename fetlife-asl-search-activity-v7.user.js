// ==UserScript==
// @name           FetLife ASL Search + Activity Filter
// @version        9.22.2
// @namespace      https://github.com/jaredminimal/fetlife-asl-search
// @description    Search FetLife profiles by age, sex, location, role — then filter by recent activity. Two-phase crawl with CSV export.
// @match          https://fetlife.com/*
// @run-at         document-idle
// @noframes
// @updateURL      https://raw.githubusercontent.com/jaredminimal/claude/claude/fix-fetlife-rate-limit-uD4Gn/fetlife-asl-search-activity-v7.user.js
// @downloadURL    https://raw.githubusercontent.com/jaredminimal/claude/claude/fix-fetlife-rate-limit-uD4Gn/fetlife-asl-search-activity-v7.user.js
// @grant          GM_xmlhttpRequest
// @grant          GM_getValue
// @grant          GM_setValue
// @grant          unsafeWindow
// @connect        fetlife.com
// @connect        *.fetlife.com
// ==/UserScript==

(function () {
    'use strict';

    // =============================================
    // ARCHITECTURE: Two-phase search
    // =============================================
    // Phase 1: Page-navigation crawl of member lists (same as v5.6)
    //   - FetLife is a Vue.js SPA; fetch()/iframes return empty shells
    //   - Real page navigation is required to get rendered member cards
    //   - Scrape → save → navigate → repeat
    //
    // Phase 2: Activity check (new)
    //   - For each Phase 1 match, fetch /{nickname}/activity with Accept: application/json
    //   - FetLife returns JSON with story_groups[].stories[].created_at timestamps
    //   - The most recent created_at across all stories = last activity date
    //   - Filter out profiles whose last activity is older than threshold
    //   - Uses random delays (3-8s) between fetches to look natural
    //   - Sequential requests only — never parallel
    //

    const STORAGE_KEY = 'asl_search_state';
    const PROGRESS_KEY = 'asl_search_progress';
    const PANEL_OPEN_KEY = 'asl_panel_open';
    const PLACES_KEY = 'asl_places';
    const QUEUE_KEY = 'asl_place_queue';
    // Shorter waits for the test suite only. Nothing sets this key in use.
    const TEST_HOOKS = (() => {
        // Only a browser being driven by a test program reads this. In an
        // ordinary Chrome nothing left in the page's storage - by this script,
        // by FetLife, by anything - can shorten a wait or lift a ceiling.
        if (!navigator.webdriver) return {};
        try { return JSON.parse(localStorage.getItem('asl_test_hooks') || 'null') || {}; }
        catch (e) { return {}; }
    })();
    // How long to back off when FetLife refuses a request or cuts a list short.
    const COOL_MS = TEST_HOOKS.coolMs || 60000;
    // The breath between one place's list and the next.
    const PLACE_PAUSE_MS = TEST_HOOKS.placePauseMs || 3000;
    // A search rests after every so many loads. Nobody reads two hundred
    // screens of a list without stopping, and a lockout came at about 234
    // loads taken back to back (2026-12-16).
    const REST_EVERY = TEST_HOOKS.restEvery || 40;
    const REST_MS = TEST_HOOKS.restMs || 90000;
    // How often the list may be prodded for more while waiting for it.
    const NUDGE_MS = TEST_HOOKS.nudgeMs || 4000;
    const LOCKOUT_KEY = 'asl_last_lockout';
    // THE BRAKE (2026-12-17, after the seventh lockout - four of them inside a
    // day, each twice as long as the one before). Three things nothing here
    // may get round: a lockout and the rest after it, a ceiling on what is
    // sent in an hour and in a day, and one pace shared by every tab.
    const HOLD_KEY = 'asl_hold';
    const LOCKOUTS_KEY = 'asl_lockouts';
    const LEDGER_KEY = 'asl_req_ledger';
    const SLOT_KEY = 'asl_next_slot';
    const PHOTO_LEASE_KEY = 'asl_photo_lease';
    const HOUR_MS = TEST_HOOKS.hourMs || 3600000;
    const DAY_MS = TEST_HOOKS.dayMs || 86400000;
    const SLICE_MS = TEST_HOOKS.sliceMs || 600000;
    // Nobody outside FetLife knows its limit. These are set where a person
    // using the site heavily might land, not where a crawler would like to be.
    // 2026-12-20: the owner asked for more room, so the ceiling is a choice
    // in Settings, read fresh every time it is asked - raising it ends a rest
    // at the ceiling at once. "Careful" is what 9.21.0 shipped with.
    const CAP_LEVELS = {
        careful: { name: 'Careful', hour: 150, day: 1000 },
        steady: { name: 'Steady', hour: 300, day: 2000 },
        fast: { name: 'Fast', hour: 500, day: 3500 },
    };
    const CAP_ORDER = ['careful', 'steady', 'fast'];
    const CAP_DEFAULT = 'steady';
    const CAP_KEY = 'asl_cap_level';
    const CAP_NOTE_KEY = 'asl_cap_note';
    const CAP_DIV = TEST_HOOKS.capDiv || 1;
    // Anything stored that is not one of the three names is not a level.
    function capLevel() {
        let v = null;
        try { v = localStorage.getItem(CAP_KEY); } catch (e) {}
        return CAP_ORDER.includes(v) ? v : CAP_DEFAULT;
    }
    const hourCap = () => TEST_HOOKS.hourCap || Math.round(CAP_LEVELS[capLevel()].hour / CAP_DIV);
    const dayCap = () => TEST_HOOKS.dayCap || Math.round(CAP_LEVELS[capLevel()].day / CAP_DIV);
    const capWords = k => CAP_LEVELS[k].name + ' - ' + Math.round(CAP_LEVELS[k].hour / CAP_DIV).toLocaleString('en-US') + ' an hour, ' +
                          Math.round(CAP_LEVELS[k].day / CAP_DIV).toLocaleString('en-US') + ' a day';
    function setCapLevel(k) {
        if (!CAP_ORDER.includes(k)) return;
        try { localStorage.setItem(CAP_KEY, k); localStorage.removeItem(CAP_NOTE_KEY); } catch (e) {}
    }
    // FetLife refusing or locking out is the one piece of evidence there is
    // about its limit: whatever level was chosen, it was too much. One step
    // down, and Settings says so; the owner can put it back.
    function lowerCap(why) {
        const from = capLevel();
        const i = CAP_ORDER.indexOf(from);
        if (i <= 0) return;
        try {
            localStorage.setItem(CAP_KEY, CAP_ORDER[i - 1]);
            localStorage.setItem(CAP_NOTE_KEY, JSON.stringify({ at: Date.now(), from, to: CAP_ORDER[i - 1], why }));
        } catch (e) {}
    }
    // The least time between two requests, whatever the Settings boxes say.
    const GAP_FLOOR_MS = TEST_HOOKS.gapFloorMs != null ? TEST_HOOKS.gapFloorMs : 4000;
    // After a lockout ends, nothing is sent for at least this long - or for as
    // long as the lockout itself lasted, whichever is more.
    const QUIET_MIN_MS = TEST_HOOKS.quietMinMs != null ? TEST_HOOKS.quietMinMs : 12 * 3600000;
    const TAB_ID = Math.random().toString(36).slice(2);
    // FetLife answering "too many requests" is the step before a lockout.
    // One of those, seen anywhere, and nothing is sent for this long.
    const REFUSAL_REST_MS = TEST_HOOKS.refusalRestMs || 3600000;
    const BLIND_KEY = 'asl_blind_loads';
    // A card on the list is read ONCE. FetLife draws a card's frame and fills
    // in the age, sex and role a moment later - longer on a slow computer -
    // and a card read in between has no age, so its person was passed over
    // for good (found 2026-12-22, after "a whole city and one new person").
    // A card that cannot be read yet is given this long to finish.
    const READY_WAIT_MS = TEST_HOOKS.readyWaitMs != null ? TEST_HOOKS.readyWaitMs : 6000;
    const SENT_KEY = 'asl_last_sent';
    // Answers that are not about the one person asked for - "not allowed",
    // "server error", no answer - this many in a row, and the tool stops as it
    // does for a refusal: from here a lockout answered that way looks the same.
    const SOUR_LIMIT = TEST_HOOKS.sourLimit || 5;
    // A search or a run through the places left marked "running" picks itself
    // up on the next page only if it was running this recently. Older than
    // that it is a leftover, and nothing starts by itself.
    const RESUME_MS = TEST_HOOKS.resumeMs || 15 * 60000;
    // How many people FetLife hands over at a time.
    const FULL_BATCH = TEST_HOOKS.fullBatch || 20;

    // Every Arizona place FetLife lists (given 2026-12-16). The address of a
    // place is its name in lower case, dots dropped, spaces as hyphens.
    // Arizona, from Phoenix outward: each place with its straight-line miles
    // from Phoenix, nearest first. A run through the places goes in this
    // order, so the nearest people are found first and a run that is stopped
    // early has still covered the middle of the map.
    const ARIZONA_BY_DISTANCE = [
        ['Phoenix',0], ['Laveen',8], ['Guadalupe',8], ['Glendale',9], ['Paradise Valley',9],
        ['Tempe',10], ['Tolleson',11], ['Scottsdale',11], ['Peoria',13], ['Mesa',15],
        ['Sun City',15], ['Avondale',16], ['Goodyear',16], ['Youngtown',17], ['Chandler',17],
        ['Litchfield Park',17], ['Gilbert',18], ['El Mirage',18], ['Surprise',20],
        ['Sun Lakes',20], ['Sun City West',21], ['Waddell',22], ['Fountain Hills',23],
        ['Santan',27], ['Maricopa',27], ['Carefree',27], ['Cave Creek',28], ['Queen Creek',29],
        ['Anthem',29], ['Mobile',29], ['Buckeye',30], ['Apache Junction',30], ['New River',33],
        ['Wittmann',35], ['San Tan Valley',36], ['Gold Canyon',37], ['Black Canyon City',43],
        ['Casa Grande',43], ['Coolidge',46], ['Florence',49], ['Tonopah',50], ['Gila Bend',51],
        ['Tonto Basin',52], ['Wickenburg',52], ['Arizona City',53], ['Crown King',55],
        ['Eloy',56], ['Superior',57], ['Mayer',66], ['Payson',69], ['Miami',70], ['Aguila',72],
        ['Kearny',72], ['Strawberry',74], ['Globe',74], ['Dewey',75], ['Dewey-Humboldt',75],
        ['Camp Verde',78], ['Prescott',79], ['Hayden',81], ['Prescott Valley',81],
        ['Rimrock',85], ['Marana',85], ['Ajo',87], ['Cornville',88], ['Cottonwood',89],
        ['Jerome',90], ['Why',90], ['Clarkdale',91], ['Chino Valley',93],
        ['Village of Oak Creek',94], ['Oracle',95], ['Hope',96], ['Mammoth',97],
        ['Oro Valley',97], ['Tucson Mountains',99], ['Sedona',100], ['Bagdad',102],
        ['Paulden',102], ['San Manuel',102], ['Tucson Estates',104], ['South Tucson',108],
        ['Tucson',108], ['Brenda',109], ['Heber-Overgaard',109], ['Bouse',116],
        ['Sahuarita',122], ['Flagstaff',123], ['Williams',125], ['Ash Fork',125], ['Vail',125],
        ['Quartzsite',125], ['Green Valley',127], ['Show Low',130], ['Pinetop-Lakeside',131],
        ['Wellton',131], ['Taylor',134], ['Winslow',134], ['Pima',135], ['Snowflake',136],
        ['Parker',136], ['Arivaca',136], ['Thatcher',140], ['Ehrenberg',142], ['Safford',143],
        ['Joseph City',144], ['Benson',145], ['Lake Havasu City',147], ['Sonoita',148],
        ['Holbrook',149], ['Rio Rico',151], ['Desert Hills',152], ['Patagonia',153],
        ['Yucca',154], ['Willcox',154], ['Yuma',156], ['Concho',158], ['Morenci',159],
        ['Nogales',160], ['Huachuca City',162], ['Clifton',163], ['Topock',164],
        ['Somerton',164], ['Kingman',165], ['Eagar',166], ['Sierra Vista',167],
        ['Springerville',167], ['Tombstone',167], ['Antares',168], ['Bowie',169],
        ['San Luis',170], ['Alpine',171], ['Saint Johns',172], ['St. Johns',172],
        ['Arizona Village',173], ['Golden Valley',173], ['Sierra Vista Southeast',175],
        ['Mohave Valley',177], ['Duncan',180], ['Grand Canyon',180], ['Fort Mohave',180],
        ['Hereford',180], ['Chloride',182], ['Bullhead City',185], ['Bisbee',186],
        ['Tuba City',192], ['Dolan Springs',194], ['Douglas',207], ['Chinle',235], ['Page',242],
        ['Fredonia',243], ['Colorado City',250], ['Littlefield',260]];
    const ARIZONA_PLACES = ARIZONA_BY_DISTANCE.map(p => p[0]);
    const DB_NAME = 'asl_search_db';
    const DB_VERSION = 3;
    const STORE_NAME = 'results';
    const SEEN_STORE = 'seen';
    // Pictures live apart from the profile records. Drawing any list has to
    // load every record to sort and filter it, and a record carrying a base64
    // photo is a thousand times bigger than one that does not - at 29,000
    // profiles that was hundreds of megabytes read back on every keystroke in
    // the Find box. Split out, the list reads a few megabytes and the photos
    // are fetched only for the fifty cards actually on screen.
    const AVATAR_STORE = 'avatars';

    // =====================
    // IndexedDB STORAGE (replaces localStorage for results)
    // =====================
    // Every database call used to open its own connection and never close it,
    // so a long session accumulated thousands of them. One connection, reused,
    // and dropped if it ever closes or another tab needs to upgrade.
    let dbPromise = null;
    function openDB() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME, { keyPath: 'nickname' });
                }
                if (!db.objectStoreNames.contains(SEEN_STORE)) {
                    db.createObjectStore(SEEN_STORE, { keyPath: 'nickname' });
                }
                if (!db.objectStoreNames.contains(AVATAR_STORE)) {
                    db.createObjectStore(AVATAR_STORE, { keyPath: 'nickname' });
                }
            };
            // A version change cannot happen while another tab holds the old
            // database open, and the wait is silent. Say so instead.
            req.onblocked = () => {
                console.warn('[ASL] Database upgrade blocked by another FetLife tab.');
                const el = document.getElementById('asl-migrate');
                if (el) {
                    el.style.display = 'block';
                    el.textContent = 'Close your other FetLife tabs - the database cannot upgrade while they are open.';
                }
            };
            req.onsuccess = () => {
                const db = req.result;
                db.onversionchange = () => { db.close(); dbPromise = null; };
                db.onclose = () => { dbPromise = null; };
                resolve(db);
            };
            req.onerror = () => reject(req.error);
        });
        // A failed open must not be remembered, or every later call inherits it.
        dbPromise.catch(() => { dbPromise = null; });
        return dbPromise;
    }

    async function dbGetAllResults() {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const store = tx.objectStore(STORE_NAME);
            const req = store.getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
        });
    }

    async function dbGetResult(nickname) {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const req = tx.objectStore(STORE_NAME).get(nickname);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => reject(req.error);
        });
    }

    // Change one person's record inside a single transaction. A follow or a
    // message can be noticed while a search or an activity check is writing
    // the same people, and read-then-write in two steps would let one of them
    // undo the other. `change` returns false to leave the record alone.
    async function dbPatchResult(nickname, change) {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            let out = null;
            const req = store.get(nickname);
            req.onsuccess = () => {
                const rec = req.result;
                if (!rec || change(rec) === false) return;
                store.put(rec);
                out = rec;
            };
            tx.oncomplete = () => resolve(out);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    }

    async function dbGetNicknames() {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const store = tx.objectStore(STORE_NAME);
            const req = store.getAllKeys();
            req.onsuccess = () => resolve(new Set(req.result || []));
            req.onerror = () => reject(req.error);
        });
    }

    // The one place that decides where a picture goes. Anything that sets
    // .avatar on a record and saves it lands here, so no call site has to know
    // that photos live in their own store. An empty avatar means "remove it" -
    // that is how a dead CDN link gets cleared.
    async function dbPutResults(results) {
        const pics = [];
        const rows = results.map(r => {
            if (!Object.prototype.hasOwnProperty.call(r, 'avatar')) return r;
            pics.push({ nickname: r.nickname, avatar: r.avatar || '' });
            const copy = Object.assign({}, r);
            delete copy.avatar;
            return copy;
        });
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_NAME, AVATAR_STORE], 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const picStore = tx.objectStore(AVATAR_STORE);
            for (const r of rows) store.put(r);
            for (const p of pics) {
                if (p.avatar) picStore.put(p);
                else picStore.delete(p.nickname);
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    }

    // Only the pictures asked for, which is only ever the cards being drawn.
    async function dbGetAvatars(nicknames) {
        const map = new Map();
        if (!nicknames || !nicknames.length) return map;
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(AVATAR_STORE, 'readonly');
            const store = tx.objectStore(AVATAR_STORE);
            for (const n of nicknames) {
                const req = store.get(n);
                req.onsuccess = () => {
                    if (req.result && req.result.avatar) map.set(n, req.result.avatar);
                };
            }
            tx.oncomplete = () => resolve(map);
            tx.onerror = () => reject(tx.error);
        });
    }

    // Photos on their own, for a restore. dbPutResults is the door for a
    // photo that arrives WITH its record; a backup hands them over separately.
    async function dbPutAvatars(list) {
        if (!list || !list.length) return;
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(AVATAR_STORE, 'readwrite');
            const store = tx.objectStore(AVATAR_STORE);
            for (const p of list) if (p && p.nickname && p.avatar) store.put({ nickname: p.nickname, avatar: p.avatar });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    async function dbGetAvatar(nickname) {
        const map = await dbGetAvatars([nickname]);
        return map.get(nickname) || '';
    }

    // Who has a picture at all, without reading a single one of them.
    async function dbGetAvatarKeys() {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(AVATAR_STORE, 'readonly');
            const req = tx.objectStore(AVATAR_STORE).getAllKeys();
            req.onsuccess = () => resolve(new Set(req.result || []));
            req.onerror = () => reject(req.error);
        });
    }

    async function dbDeleteAvatars(nicknames) {
        if (!nicknames || !nicknames.length) return;
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(AVATAR_STORE, 'readwrite');
            const store = tx.objectStore(AVATAR_STORE);
            for (const n of nicknames) store.delete(n);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    // A profile that renamed itself keeps its face.
    async function dbRenameAvatar(from, to) {
        const pic = await dbGetAvatar(from);
        if (!pic) return;
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(AVATAR_STORE, 'readwrite');
            const store = tx.objectStore(AVATAR_STORE);
            store.put({ nickname: to, avatar: pic });
            store.delete(from);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    async function dbDelete(nickname) {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_NAME, AVATAR_STORE], 'readwrite');
            tx.objectStore(STORE_NAME).delete(nickname);
            tx.objectStore(AVATAR_STORE).delete(nickname);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    async function dbDeleteMany(nicknames) {
        if (!nicknames.length) return;
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_NAME, AVATAR_STORE], 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const picStore = tx.objectStore(AVATAR_STORE);
            for (const n of nicknames) { store.delete(n); picStore.delete(n); }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    async function dbClearResults() {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_NAME, AVATAR_STORE], 'readwrite');
            tx.objectStore(STORE_NAME).clear();
            tx.objectStore(AVATAR_STORE).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    async function dbGetCount() {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const store = tx.objectStore(STORE_NAME);
            const req = store.count();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    // Seen nicknames — for dedup across sessions
    async function dbGetSeenNicknames() {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(SEEN_STORE, 'readonly');
            const store = tx.objectStore(SEEN_STORE);
            const req = store.getAllKeys();
            req.onsuccess = () => resolve(new Set(req.result || []));
            req.onerror = () => reject(req.error);
        });
    }

    async function dbAddSeenNicknames(nicknames) {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(SEEN_STORE, 'readwrite');
            const store = tx.objectStore(SEEN_STORE);
            for (const n of nicknames) {
                store.put({ nickname: n });
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    async function dbGetSeenCount() {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(SEEN_STORE, 'readonly');
            const store = tx.objectStore(SEEN_STORE);
            const req = store.count();
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    async function dbClearSeen() {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(SEEN_STORE, 'readwrite');
            const store = tx.objectStore(SEEN_STORE);
            const req = store.clear();
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    }

    // Migrate old localStorage results to IndexedDB (one-time)
    async function migrateFromLocalStorage() {
        try {
            const old = localStorage.getItem('asl_search_results');
            if (!old) return;
            const results = JSON.parse(old);
            if (results && results.length > 0) {
                console.log('[ASL] Migrating', results.length, 'results from localStorage to IndexedDB...');
                await dbPutResults(results);
                localStorage.removeItem('asl_search_results');
                console.log('[ASL] Migration complete.');
            }
        } catch(e) {
            console.error('[ASL] Migration error:', e);
        }
    }

    // Gender codes used by FetLife
    const GENDERS = [
        'F','W','FEM','M','AG','Andro','B','BG','CD/TV','Cis','Db','Dg','DemiG','DW',
        'FtM','GF','GN','GNC','GQ','IS','Masc','MtF','NB','PG','QG','TG','TM','TW',
        'TwoS','UoG','TS','TV'
    ];
    const DEFAULT_GENDERS = new Set(['F','W','FEM']);
    const GENDER_LABELS = {
        'F':'Female','W':'Woman','FEM':'Femme','M':'Male',
        'AG':'Agender','Andro':'Androgyne','B':'Butch','BG':'Bigender',
        'CD/TV':'Crossdresser/TransVestite','Cis':'Cisgender',
        'Db':'Demiboy','Dg':'Demigirl','DemiG':'Demigender','DW':'Demiwoman',
        'FtM':'Transgender - FtM','GF':'Gender Fluid','GN':'Gender Neutral',
        'GNC':'Gender Non-Conforming','GQ':'Gender Queer','IS':'Intersex',
        'Masc':'Masculine','MtF':'Transgender - MtF','NB':'Non-Binary',
        'PG':'Pangender','QG':'Questioning','TG':'Transgender',
        'TM':'Trans Man','TW':'Trans Woman','TwoS':'Two-Spirit',
        'UoG':'Unsure of Gender','TS':'TransSexual','TV':'TransVestite'
    };
    const ROLES = [
        'Dominant','Domme','Dominatrix','Dom','Master','Mistress','Switch',
        'Dom-leaning Switch','Sub-leaning Switch','Submissive','Sub','Slave',
        'Top','Bottom','Power Bottom','Service Top',
        'Sadist','Masochist','Sadomasochist',
        'Kinkster','Fetishist','Hedonist','Exhibitionist','Voyeur',
        'Rigger','Rope Bunny',
        'Daddy','Mommy','Boy','Girl','Little','Middle','babygirl','babyboy',
        'Brat','Brat Tamer','Primal','Primal Hunter','Primal Prey',
        'Princess','Prince','Queen','King','Lady','Lord','Goddess','God',
        'Owner','Pet','Puppy','Kitten','Pony','Handler','Trainer',
        'Degrader','Degradee','Protector','Mentor',
        'Boss','Captain','Sir','Ma\'am',
        'Doll','Toy','Servant','Slave Trainer',
        'Bull','Cuckold','Cuckoldress','Cuck','Stag','Vixen','Hotwife',
        'Ageplayer','Swinger','Vanilla',
        'Unsure','Uncertain','Not Applicable','Exploring','Evolving',
    ];

    // Phase 2 state
    let activityCheckAbort = false;
    let lastCheckBatchTime = parseInt(localStorage.getItem('asl_last_check_batch') || '0');

    // =====================
    // STYLES
    // =====================
    const style = document.createElement('style');
    style.textContent = `
        #asl-btn{position:fixed;bottom:20px;right:20px;z-index:100000;background:#c22;color:#fff;border:none;border-radius:50%;width:56px;height:56px;font-size:18px;font-weight:700;cursor:pointer;box-shadow:0 3px 12px rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center}
        #asl-btn:hover{background:#e33}
        #asl{position:fixed;top:10px;right:10px;z-index:100000;width:480px;max-height:calc(100vh - 20px);background:#1a1a2e;color:#e0e0e0;border:1px solid #444;border-radius:12px;box-shadow:0 8px 32px rgba(0,0,0,.6);font:14px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:none;flex-direction:column;overflow:hidden}
        #asl.open{display:flex}
        #asl .hdr{background:#c22;color:#fff;padding:10px 16px;font-weight:600;font-size:15px;display:flex;justify-content:space-between;align-items:center;flex-shrink:0}
        #asl .hdr button{background:none;border:none;color:#fff;font-size:20px;cursor:pointer}
        #asl .body{padding:14px;overflow-y:auto;flex:1}
        #asl label.fl{display:block;margin-bottom:4px;font-weight:500;color:#aaa;font-size:11px;text-transform:uppercase;letter-spacing:.5px}
        #asl input[type=number],#asl input[type=text],#asl input[type=search],#asl select,#asl textarea{width:100%;padding:7px 10px;margin-bottom:10px;background:#16213e;border:1px solid #333;border-radius:6px;color:#e0e0e0;font-size:13px;box-sizing:border-box;font-family:inherit}
        #asl input:focus,#asl select:focus,#asl textarea:focus{outline:none;border-color:#c22}
        #asl .cg{display:flex;flex-wrap:wrap;gap:4px 8px;margin-bottom:10px;max-height:80px;overflow-y:auto;padding:4px;background:#16213e;border-radius:6px}
        #asl .cg label{display:inline-flex;align-items:center;gap:3px;font-size:12px;color:#ccc;cursor:pointer;white-space:nowrap}
        #asl .cg input[type=checkbox]{accent-color:#c22}
        #asl .row{display:flex;gap:10px}
        #asl .row>div{flex:1}
        #asl .sec{font-size:11px;font-weight:600;color:#888;text-transform:uppercase;letter-spacing:1px;margin:10px 0 6px;border-bottom:1px solid #333;padding-bottom:4px}
        #asl .sh{display:flex;gap:8px;margin-bottom:4px}
        #asl .sh a{color:#c22;font-size:11px;cursor:pointer;text-decoration:none}
        #asl .sh a:hover{text-decoration:underline}
        .asl-b{width:100%;padding:9px;border:none;border-radius:6px;font-size:14px;font-weight:600;cursor:pointer;margin-top:4px}
        #asl-go{background:#c22;color:#fff}#asl-go:hover{background:#e33}#asl-go:disabled{background:#666;cursor:not-allowed}
        #asl-stop{background:#d93;color:#fff;margin-top:6px;display:none}
        #asl-clear{background:#555;color:#fff;margin-top:6px;display:none}
        #asl-csv{background:#2a6;color:#fff;margin-top:6px;display:none}#asl-csv:hover{background:#3b7}
        #asl-load-more{background:#47a;color:#fff;margin-top:6px;cursor:pointer}#asl-load-more:hover{background:#58b}
        #asl-status{margin-top:8px;padding:8px 10px;background:#16213e;border-radius:6px;font-size:13px;color:#ccc;display:none;word-break:break-word}
        #asl-rcount{margin:8px 0 4px;font-size:12px;color:#888}
        #asl-res{margin-top:4px}
        .asl-r{display:flex;gap:8px;padding:8px;background:#16213e;border-radius:8px;margin-bottom:6px;align-items:center;border:1px solid #222}
        .asl-r:hover{border-color:#c22}
        .asl-r img{width:110px;height:110px;border-radius:8px;object-fit:cover;flex-shrink:0}.asl-r a.av{flex-shrink:0}
        .asl-r .i{flex:1;min-width:0}
        .asl-r .i a{color:#fff;text-decoration:none;font-weight:600;font-size:13px}
        .asl-r .i a:hover{text-decoration:underline}
        .asl-r .i .m{color:#999;font-size:11px;margin-top:1px}
        .asl-r .i .m.active{color:#6c6}
        .asl-r .i .m.inactive{color:#c66}
        .asl-r .act{flex-shrink:0;text-align:right}
        .asl-r .act a{color:#c22;text-decoration:none;font-size:11px;display:block;margin:2px 0}
        #asl-tabs{display:flex;margin-bottom:10px}
        #asl-tabs button{flex:1;padding:8px 4px;background:#16213e;border:1px solid #333;color:#888;font-size:12px;font-weight:600;cursor:pointer}
        #asl-tabs button:first-child{border-radius:6px 0 0 6px}
        #asl-tabs button:last-child{border-radius:0 6px 6px 0}
        #asl-tabs button.on{background:#c22;color:#fff;border-color:#c22}
        .asl-tab{display:none}.asl-tab.on{display:block}
        #asl input[type=range]{width:100%;accent-color:#c22;margin-bottom:8px}
        [data-asl-tag]{outline:2px solid #778;outline-offset:-2px}
        [data-asl-tag]::after{content:attr(data-asl-tag);position:absolute;top:3px;right:3px;z-index:5;background:#556;color:#fff;font:11px/1.3 -apple-system,sans-serif;padding:2px 6px;border-radius:4px;pointer-events:none;max-width:75%;text-align:right}
        [data-asl-kind="new"]{outline-color:#3a3}[data-asl-kind="new"]::after{background:#274}
        [data-asl-kind="had"]{outline-color:#47a}[data-asl-kind="had"]::after{background:#358}
        [data-asl-kind="seen"]{outline-color:#b82}[data-asl-kind="seen"]::after{background:#850}
        .asl-crawl-banner{position:fixed;top:0;left:0;right:0;z-index:100001;background:#c22;color:#fff;padding:10px 20px;font:14px -apple-system,sans-serif;display:flex;justify-content:space-between;align-items:center}
        .asl-crawl-banner button{background:#fff;color:#c22;border:none;padding:6px 16px;border-radius:6px;font-weight:600;cursor:pointer;font-size:13px}
        .asl-batch-divider{padding:6px 12px;margin:10px 0 6px;font-size:11px;font-weight:600;color:#c22;text-transform:uppercase;letter-spacing:.5px;border-top:1px solid #333;border-bottom:1px solid #333;background:#16213e;text-align:center}
        #asl-activity-progress{margin-top:8px;padding:8px 10px;background:#16213e;border-radius:6px;font-size:13px;color:#ccc;display:none;word-break:break-word}
        #asl-activity-progress .bar{height:4px;background:#333;border-radius:2px;margin-top:6px;overflow:hidden}
        #asl-activity-progress .bar .fill{height:100%;background:#c22;border-radius:2px;transition:width .3s}
        #asl-import{background:#47a;color:#fff;margin-top:6px}#asl-import:hover{background:#58b}
        #asl-seen-count{font-size:11px;color:#888;margin-top:4px}
        #asl-check-activity{background:#d80;color:#fff;margin-top:6px;display:none}#asl-check-activity:hover{background:#e91}
        #asl-stop-activity{background:#d93;color:#fff;margin-top:6px;display:none}
    `;
    document.head.appendChild(style);

    // =====================
    // BUILD UI
    // =====================
    function buildUI() {
        // Clear out any copy of the panel already in the page. FetLife can put
        // an old picture of the page back (going Back does it), and that
        // picture includes this panel - looking right, with every button dead.
        document.querySelectorAll('#asl, #asl-btn').forEach(e => e.remove());
        const btn = document.createElement('button');
        btn.id = 'asl-btn';
        btn.textContent = 'ASL';
        document.body.appendChild(btn);
        uiButton = btn;

        // The same narrowing controls on Results and on Active.
        const filterRows = p => `
                    <div style="display:flex;gap:6px;align-items:center;margin-top:6px">
                        <label class="fl" style="margin:0;white-space:nowrap">Age</label>
                        <input type="number" id="${p}amin" min="18" max="200" placeholder="min" style="width:62px;margin:0">
                        <label class="fl" style="margin:0">to</label>
                        <input type="number" id="${p}amax" min="18" max="200" placeholder="max" style="width:62px;margin:0">
                        <select id="${p}mark" style="margin:0;flex:1;min-width:0">
                            <option value="any">Everyone</option>
                            <option value="starred">Starred</option>
                            <option value="untouched">Not followed or messaged</option>
                            <option value="unmessaged">Not messaged yet</option>
                            <option value="messaged">Messaged</option>
                            <option value="unfollowed">Not followed yet</option>
                            <option value="followed">Following</option>
                            <option value="skipped">Skipped</option>
                        </select>
                    </div>
                    <div style="display:flex;gap:6px;align-items:center;margin:4px 0 6px">
                        <input type="search" id="${p}loc" placeholder="place: phoenix, tempe" style="margin:0;flex:1;min-width:0">
                        <input type="search" id="${p}role" placeholder="role: sub" style="margin:0;flex:1;min-width:0">
                    </div>`;

        const panel = document.createElement('div');
        panel.id = 'asl';
        uiPanel = panel;
        panel.innerHTML = `
            <div class="hdr"><span>ASL Search + Activity v7</span><button id="asl-x">&times;</button></div>
            <div class="body">
                <div id="asl-tabs">
                    <button class="on" data-t="search">Search</button>
                    <button data-t="results">Results <span id="asl-rtab-count"></span></button>
                    <button data-t="active">Active <span id="asl-atab-count"></span></button>
                    <button data-t="settings">Settings</button>
                </div>
                <div id="asl-migrate" style="display:none;margin-bottom:8px;padding:8px 10px;background:#16213e;border-radius:6px;font-size:12px;color:#ccc"></div>
                <div id="asl-activity-progress"></div>
                <button class="asl-b" id="asl-stop-activity" style="display:none">Stop Activity Check</button>
                <div class="asl-tab on" id="asl-t-search">
                    <div class="sec">Step 1: Go to a Kinksters Page</div>
                    <p style="font-size:12px;color:#999;margin:0 0 10px">
                        Navigate to a city, state, or country kinksters page first.<br>
                        Example: fetlife.com/p/united-states/arizona/phoenix/kinksters<br>
                        Then set your filters below and click Search.
                    </p>
                    <div class="sec">Step 2: Set Filters</div>
                    <div class="row">
                        <div><label class="fl">Min Age</label><input type="number" id="asl-amin" min="18" max="200" value="18"></div>
                        <div><label class="fl">Max Age</label><input type="number" id="asl-amax" min="18" max="200" value="200"></div>
                    </div>
                    <label class="fl">Gender</label>
                    <div class="sh" id="asl-gh"></div>
                    <div class="cg" id="asl-g">${GENDERS.map(g=>`<label><input type="checkbox" value="${g}"${DEFAULT_GENDERS.has(g)?' checked':''}> ${GENDER_LABELS[g]||g}</label>`).join('')}</div>
                    <label class="fl"><input type="checkbox" id="asl-role-toggle"> Filter by Role</label>
                    <div class="sh" id="asl-rh"></div>
                    <div class="cg" id="asl-r" style="display:none">${ROLES.map(r=>`<label><input type="checkbox" value="${r}" checked> ${r}</label>`).join('')}</div>
                    <label class="fl">Location contains (optional)</label>
                    <input type="text" id="asl-loc" placeholder="e.g. Phoenix, Scottsdale">
                    <div class="sec">Step 3: Activity Filter</div>
                    <label class="fl">Show only members active within</label>
                    <select id="asl-activity">
                        <option value="0">Any (skip activity check)</option>
                        <option value="30">Last 30 days</option>
                        <option value="60">Last 60 days</option>
                        <option value="90" selected>Last 90 days</option>
                        <option value="180">Last 6 months</option>
                        <option value="365">Last year</option>
                    </select>
                    <div class="sec">Step 4: Speed &amp; Limits</div>
                    <label class="fl">Pause between loads: <span id="asl-dl">4</span>s</label>
                    <input type="range" id="asl-spd" min="3" max="20" value="4" step="0.5">
                    <p style="font-size:11px;color:#c66;margin:-4px 0 8px">FetLife has locked this account out seven times (to 17 Dec 2026), the last four inside a day. The tool stops itself at an hourly and a daily ceiling (chosen in Settings) and rests after any lockout. Slower is safer; nobody outside FetLife knows the real limit.</p>
                    <label class="fl">How many loads to crawl</label>
                    <input type="number" id="asl-mp" min="1" max="5000" value="500">
                    <p style="font-size:11px;color:#999;margin:-6px 0 6px">FetLife loads more people as you scroll. One load is roughly 20 profiles, so 50 loads is about 1,000 people. The page keeps everything on screen, so very large numbers make the tab slow.</p>
                    <button class="asl-b" id="asl-go">Start Search</button>
                    <div id="asl-status"></div>
                    <div id="asl-last-search" style="font-size:11px;color:#9ab;margin-top:6px;line-height:1.5"></div>
                    <div class="sec">Or: search many places in a row</div>
                    <p style="font-size:12px;color:#999;margin:0 0 6px">Tick places and it searches each one's Kinksters list to the end, one after another, with the filters above, until every place is done or you press Stop Search. You do not need to open the pages yourself. Activity is checked once, at the end. The places are in order of distance from Phoenix, nearest first, and are searched in that order.</p>
                    <div class="sh" id="asl-ph"></div>
                    <div class="cg" id="asl-places" style="max-height:130px"></div>
                    <div id="asl-places-count" style="font-size:11px;color:#888;margin:-4px 0 6px"></div>
                    <button class="asl-b" id="asl-queue-go" style="background:#c22;color:#fff;margin-top:0">Search all ticked places</button>
                    <button class="asl-b" id="asl-queue-resume" style="background:#47a;color:#fff;display:none"></button>
                    <details style="margin-top:8px">
                        <summary style="font-size:12px;color:#aaa;cursor:pointer">Add more places</summary>
                        <textarea id="asl-places-add" rows="3" style="margin-top:6px" placeholder="Paste FetLife place links, e.g. https://fetlife.com/p/united-states/nevada/las-vegas"></textarea>
                        <button class="asl-b" id="asl-places-add-btn" style="background:#555;color:#fff;margin-top:0">Add to the list</button>
                    </details>
                    <div id="asl-queue-log" style="font-size:11px;color:#9ab;margin-top:8px;max-height:150px;overflow-y:auto;line-height:1.5"></div>
                </div>
                <div class="asl-tab" id="asl-t-results">
                    <p style="font-size:12px;color:#999;margin:0 0 8px">Every profile found across your searches. Run an activity check to move active ones into the Active tab.</p>
                    <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
                        <label class="fl" style="margin:0;white-space:nowrap">Search</label>
                        <select id="asl-batch" style="margin:0;flex:1;min-width:0"><option value="all">All searches</option></select>
                    </div>
                    <button class="asl-b" id="asl-recheck-batch" style="background:#d80;color:#fff;display:none">Re-check this search</button>
                    <label class="fl" id="asl-recheck-batch-skip-wrap" style="display:none;margin:4px 0 0;text-transform:none;letter-spacing:0;font-size:12px;color:#999;font-weight:400"><input type="checkbox" id="asl-recheck-batch-skip" checked> Skip ones that already have a photo and were checked in the last 14 days</label>
                    <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
                        <label class="fl" style="margin:0;white-space:nowrap">Sort by</label>
                        <select id="asl-sort" style="width:auto;margin:0">
                            <option value="newest" selected>Newest first</option>
                            <option value="activity">Last active</option>
                            <option value="age-asc">Age (youngest)</option>
                            <option value="age-desc">Age (oldest)</option>
                            <option value="checked">Recently checked</option>
                        </select>
                    </div>
                    <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
                        <label class="fl" style="margin:0;white-space:nowrap">Find</label>
                        <input type="search" id="asl-find" placeholder="type a name…" style="margin:0;flex:1">
                    </div>
                    <label class="fl" id="asl-hidden-wrap" style="display:none;margin:6px 0 0;text-transform:none;letter-spacing:0;font-size:12px;color:#999;font-weight:400"><input type="checkbox" id="asl-show-hidden"> Show deleted &amp; private (<span id="asl-hidden-n">0</span>)</label>
                    ${filterRows('asl-f-')}
                    <button class="asl-b" id="asl-check-activity">Check Activity Now</button>
                    <button class="asl-b" id="asl-retry-failed" style="background:#d80;color:#fff;display:none">Retry Failed Checks</button>
                    <div id="asl-rcount"></div>
                    <div id="asl-health" style="font-size:11px;color:#89a;margin:2px 0 6px;line-height:1.5"></div>
                    <div id="asl-res"></div>
                </div>
                <div class="asl-tab" id="asl-t-active">
                    <p style="font-size:12px;color:#999;margin:0 0 8px">Profiles confirmed active within your threshold. Narrow the list, then re-check exactly the people shown.</p>
                    <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
                        <label class="fl" style="margin:0;white-space:nowrap">Search</label>
                        <select id="asl-active-batch" style="margin:0;flex:1;min-width:0"><option value="all">All searches</option></select>
                    </div>
                    <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
                        <label class="fl" style="margin:0;white-space:nowrap">Sort by</label>
                        <select id="asl-active-sort" style="width:auto;margin:0">
                            <option value="checked" selected>Recently checked</option>
                            <option value="newest">Newest first</option>
                            <option value="activity">Last active</option>
                            <option value="age-asc">Age (youngest)</option>
                            <option value="age-desc">Age (oldest)</option>
                        </select>
                    </div>
                    <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
                        <label class="fl" style="margin:0;white-space:nowrap">Find</label>
                        <input type="search" id="asl-active-find" placeholder="type a name…" style="margin:0;flex:1">
                    </div>
                    <label class="fl" id="asl-active-hidden-wrap" style="display:none;margin:6px 0 0;text-transform:none;letter-spacing:0;font-size:12px;color:#999;font-weight:400"><input type="checkbox" id="asl-active-show-hidden"> Show deleted &amp; private (<span id="asl-active-hidden-n">0</span>)</label>
                    ${filterRows('asl-af-')}
                    <button class="asl-b" id="asl-active-recheck" style="background:#d80;color:#fff;display:none">Re-check the people shown</button>
                    <label class="fl" id="asl-active-recheck-skip-wrap" style="display:none;margin:4px 0 0;text-transform:none;letter-spacing:0;font-size:12px;color:#999;font-weight:400"><input type="checkbox" id="asl-active-recheck-skip"> Skip ones that already have a photo and were checked in the last 14 days</label>
                    <button class="asl-b" id="asl-active-csv" style="background:#2a6;color:#fff">Export Active to CSV</button>
                    <div id="asl-photo-status" style="font-size:11px;color:#89a;margin:4px 0"></div>
                    <div id="asl-active-count"></div>
                    <div id="asl-active-res"></div>
                </div>
                <div class="asl-tab" id="asl-t-settings">
                    <div class="sec">Activity checks</div>
                    <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
                        <label class="fl" style="margin:0;white-space:nowrap">Check last</label>
                        <input type="number" id="asl-check-limit" min="1" max="99999" value="5000" style="width:80px;margin:0">
                        <label class="fl" style="margin:0;white-space:nowrap">unchecked</label>
                    </div>
                    <div style="display:flex;gap:8px;align-items:center;margin-top:4px">
                        <label class="fl" style="margin:0;white-space:nowrap">Delay</label>
                        <input type="number" id="asl-act-min" min="4" max="60" step="0.5" value="5" style="width:60px;margin:0">
                        <label class="fl" style="margin:0;white-space:nowrap">to</label>
                        <input type="number" id="asl-act-max" min="5" max="120" step="0.5" value="9" style="width:60px;margin:0">
                        <label class="fl" style="margin:0;white-space:nowrap">sec / request</label>
                    </div>
                    <p style="font-size:11px;color:#c66;margin:2px 0 6px">The tool never sends faster than one request every 4 seconds, whatever is typed here. A profile costs one request, or two when its photo has to be fetched from the profile page.</p>
                    <div class="sec">Back up and restore</div>
                    <p style="font-size:12px;color:#999;margin:0 0 6px">Everything lives in this browser on this computer. A backup file is how it survives a new computer or a cleared browser. Restoring only adds what is missing; it never changes or removes what is already here.</p>
                    <label class="fl" style="margin:0 0 4px;text-transform:none;letter-spacing:0;font-size:12px;color:#999;font-weight:400"><input type="checkbox" id="asl-backup-pics" checked> Include photos (a much bigger file)</label>
                    <button class="asl-b" id="asl-backup" style="background:#2a6;color:#fff;margin-top:0">Back up the whole library to a file</button>
                    <button class="asl-b" id="asl-restore" style="background:#47a;color:#fff">Restore from a backup file</button>
                    <input type="file" id="asl-restore-file" accept=".aslbackup,.txt,.json" style="display:none">
                    <div id="asl-backup-status" style="font-size:12px;color:#9ab;margin-top:6px"></div>
                    <div class="sec">Spreadsheet and skip list</div>
                    <button class="asl-b" id="asl-csv" style="margin-top:0">Export All to CSV</button>
                    <button class="asl-b" id="asl-import">Import CSV for Dedup</button>
                    <input type="file" id="asl-import-file" accept=".csv" style="display:none">
                    <div id="asl-seen-count"></div>
                    <button class="asl-b" id="asl-seen-forget" style="display:none;background:#853;color:#fff">Let those people be found again</button>
                    <div class="sec">Search history</div>
                    <p style="font-size:12px;color:#999;margin:0 0 6px">Worked out from your own results on this computer: how many new people each search found, and what each place has given over time. This is what a search that finds very few should be measured against. No names are in it and nothing is sent to FetLife.</p>
                    <div id="asl-history" style="font-size:11px;color:#9ab;white-space:pre-wrap;line-height:1.5;max-height:260px;overflow-y:auto"></div>
                    <div class="sec">Requests, lockouts and rests</div>
                    <p style="font-size:12px;color:#999;margin:0 0 6px">This tool counts everything it sends to FetLife and stops by itself at the ceiling chosen here, then carries on when there is room. After a lockout it sends nothing until the lockout has ended and it has rested at least as long again.</p>
                    <div style="display:flex;gap:8px;align-items:center;margin:0 0 4px">
                        <label class="fl" style="margin:0;white-space:nowrap">Ceiling</label>
                        <select id="asl-cap-level" style="margin:0">${CAP_ORDER.map(k => `<option value="${k}">${capWords(k)}</option>`).join('')}</select>
                    </div>
                    <p style="font-size:11px;color:#c66;margin:0 0 6px">A higher ceiling means fewer and shorter rests, and more sent to FetLife before the tool stops itself. Nobody outside FetLife knows where its limit is. If FetLife refuses or locks the account out, the ceiling drops one step by itself. Raising it here ends a rest at the ceiling within a few seconds (up to a minute for a search); it does not end a rest after a lockout.</p>
                    <div id="asl-brake" style="font-size:12px;color:#9ab;white-space:pre-wrap"></div>
                    <button class="asl-b" id="asl-brake-release" style="display:none;background:#853;color:#fff">End the rest early</button>
                    <div class="sec">Follows and messages</div>
                    <p style="font-size:12px;color:#999;margin:0 0 6px">Nothing to click. When you follow someone or write to them on FetLife in this browser, their card here says so by itself. To bring in people you already follow or have written to, open your own Following list and your inbox once and scroll to the bottom of each. It only reads pages you open; it asks FetLife for nothing.</p>
                    <div id="asl-watch" style="font-size:12px;color:#9ab;white-space:pre-wrap"></div>
                    <div class="sec">What FetLife's list asks for</div>
                    <p style="font-size:12px;color:#999;margin:0 0 6px">A search stops while Chrome is minimized or covered, because FetLife only loads more people while the page is being drawn. This notes the requests the page makes while a search runs, so a loader that works in a hidden window can be built. It only listens; it sends nothing.</p>
                    <div id="asl-shapes" style="font-size:11px;color:#9ab;white-space:pre-wrap;word-break:break-all;font-family:ui-monospace,Menlo,Consolas,monospace"></div>
                    <button class="asl-b" id="asl-shapes-copy" style="display:none">Copy this list</button>
                    <div class="sec">Clean up</div>
                    <button class="asl-b" id="asl-remove-gone" style="background:#853;color:#fff;display:none;margin-top:0">Remove deleted accounts</button>
                    <button class="asl-b" id="asl-clear">Clear All Results</button>
                </div>
            </div>
        `;
        document.body.appendChild(panel);

        // Tabs
        panel.querySelectorAll('#asl-tabs button').forEach(b => {
            b.addEventListener('click', () => {
                panel.querySelectorAll('#asl-tabs button').forEach(x => x.classList.remove('on'));
                panel.querySelectorAll('.asl-tab').forEach(x => x.classList.remove('on'));
                b.classList.add('on');
                document.getElementById('asl-t-' + b.dataset.t).classList.add('on');
                if (b.dataset.t === 'settings') { renderShapes(); renderWatch(); renderBrake(); updateSeenCount(); renderHistory(); }
            });
        });

        // The crawl navigates the page, which rebuilds this panel closed. Keep
        // it open across those navigations so a long crawl can be watched.
        const rememberOpen = () =>
            localStorage.setItem(PANEL_OPEN_KEY, panel.classList.contains('open') ? '1' : '');
        btn.addEventListener('click', () => { panel.classList.toggle('open'); rememberOpen(); });
        document.getElementById('asl-x').addEventListener('click', () => {
            panel.classList.remove('open'); rememberOpen();
        });
        if (localStorage.getItem(PANEL_OPEN_KEY)) panel.classList.add('open');
        document.getElementById('asl-spd').addEventListener('input', function() {
            document.getElementById('asl-dl').textContent = this.value;
        });

        helpers('asl-g', 'asl-gh');
        helpers('asl-r', 'asl-rh');
        document.getElementById('asl-role-toggle').addEventListener('change', function() {
            document.getElementById('asl-r').style.display = this.checked ? '' : 'none';
            document.getElementById('asl-rh').style.display = this.checked ? '' : 'none';
        });

        document.getElementById('asl-go').addEventListener('click', startNewSearch);
        helpers('asl-places', 'asl-ph');
        document.getElementById('asl-ph').addEventListener('click', () => setTimeout(saveTickedPlaces, 0));
        document.getElementById('asl-places').addEventListener('change', saveTickedPlaces);
        document.getElementById('asl-queue-go').addEventListener('click', startQueue);
        document.getElementById('asl-queue-resume').addEventListener('click', resumeQueue);
        document.getElementById('asl-places-add-btn').addEventListener('click', addPlacesFromBox);
        renderPlaces();
        document.getElementById('asl-csv').addEventListener('click', exportCSV);
        document.getElementById('asl-import').addEventListener('click', () => document.getElementById('asl-import-file').click());
        document.getElementById('asl-import-file').addEventListener('change', importCSVForDedup);
        document.getElementById('asl-clear').addEventListener('click', clearResults);
        document.getElementById('asl-shapes-copy').addEventListener('click', copyShapes);
        document.getElementById('asl-brake-release').addEventListener('click', releaseHold);
        document.getElementById('asl-seen-forget').addEventListener('click', forgetSeenOnly);
        document.getElementById('asl-cap-level').addEventListener('change', function() {
            setCapLevel(this.value);
            renderBrake();
            if (!holdNow() && budgetWaitMs() === 0) setStatus('Ceiling set to ' + capWords(capLevel()) + '.');
        });
        renderShapes();
        renderWatch();
        renderBrake();
        renderLastSearch();
        // Explicitly true. This used to be wired straight to the function, so
        // the click event arrived as `refreshAvatars` and was truthy by
        // accident - which is why every run was quietly fetching photos too,
        // at two or three requests per profile, while the notes said one.
        // Refreshing photos IS wanted; being surprised by the request count is
        // not, and the pacer above now charges for it honestly.
        document.getElementById('asl-check-activity').addEventListener('click', () => {
            if (okAfterLockout()) startActivityCheck(true);
        });
        document.getElementById('asl-retry-failed').addEventListener('click', retryFailedChecks);
        document.getElementById('asl-stop-activity').addEventListener('click', () => { activityCheckAbort = true; });
        document.getElementById('asl-sort').addEventListener('change', loadAndDisplayResults);
        document.getElementById('asl-active-sort').addEventListener('change', loadAndDisplayResults);
        document.getElementById('asl-active-csv').addEventListener('click', exportActiveCSV);
        document.getElementById('asl-batch').addEventListener('change', loadAndDisplayResults);
        document.getElementById('asl-active-batch').addEventListener('change', loadAndDisplayResults);
        document.getElementById('asl-show-hidden').addEventListener('change', loadAndDisplayResults);
        document.getElementById('asl-active-show-hidden').addEventListener('change', loadAndDisplayResults);
        document.getElementById('asl-remove-gone').addEventListener('click', removeGoneProfiles);
        document.getElementById('asl-recheck-batch').addEventListener('click', () => recheckShown('results'));
        document.getElementById('asl-active-recheck').addEventListener('click', () => recheckShown('active'));
        document.getElementById('asl-active-recheck-skip').addEventListener('change', loadAndDisplayResults);
        let filterTimer = null;
        for (const p of ['asl-f-', 'asl-af-']) {
            for (const k of ['amin', 'amax', 'loc', 'role', 'mark']) {
                const el = document.getElementById(p + k);
                el.addEventListener(k === 'mark' ? 'change' : 'input', () => {
                    clearTimeout(filterTimer);
                    filterTimer = setTimeout(loadAndDisplayResults, 250);
                });
            }
        }
        document.getElementById('asl-backup').addEventListener('click', backupLibrary);
        document.getElementById('asl-restore').addEventListener('click', () => document.getElementById('asl-restore-file').click());
        document.getElementById('asl-restore-file').addEventListener('change', restoreLibrary);
        document.getElementById('asl-recheck-batch-skip').addEventListener('change', loadAndDisplayResults);
        let findTimer = null;
        for (const id of ['asl-find', 'asl-active-find']) {
            document.getElementById(id).addEventListener('input', () => {
                clearTimeout(findTimer);
                findTimer = setTimeout(loadAndDisplayResults, 200);
            });
        }

        // Load any existing results
        loadAndDisplayResults();
        updateSeenCount();
    }

    function helpers(cgId, shId) {
        const cg = document.getElementById(cgId);
        const sh = document.getElementById(shId);
        ['All','None','Invert'].forEach(l => {
            const a = document.createElement('a');
            a.textContent = l;
            a.addEventListener('click', e => {
                e.preventDefault();
                cg.querySelectorAll('input').forEach(cb => {
                    if (l === 'All') cb.checked = true;
                    else if (l === 'None') cb.checked = false;
                    else cb.checked = !cb.checked;
                });
            });
            sh.appendChild(a);
        });
    }

    // Existing libraries have their pictures inside the profile records. Move
    // them across in chunks, outside the version-change transaction, so a big
    // library does not freeze the tab. It is resumable by construction: a
    // record that still has an .avatar is a record still to do, so an
    // interrupted run simply carries on next time. The flag only skips the
    // scan once everything is known to be across.
    const AVATAR_SPLIT_FLAG = 'asl_avatars_split_done';
    const SPLIT_CHUNK = 250;

    function moveAvatarChunk(db, nicknames) {
        return new Promise((resolve, reject) => {
            const tx = db.transaction([STORE_NAME, AVATAR_STORE], 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const picStore = tx.objectStore(AVATAR_STORE);
            let moved = 0;
            for (const n of nicknames) {
                const req = store.get(n);
                req.onsuccess = () => {
                    const rec = req.result;
                    if (!rec || !Object.prototype.hasOwnProperty.call(rec, 'avatar')) return;
                    if (rec.avatar) {
                        picStore.put({ nickname: rec.nickname, avatar: rec.avatar });
                        moved++;
                    }
                    delete rec.avatar;
                    store.put(rec);
                };
            }
            tx.oncomplete = () => resolve(moved);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    }

    async function migrateAvatarsOutOfRecords(onProgress) {
        if (localStorage.getItem(AVATAR_SPLIT_FLAG)) return 0;
        const db = await openDB();
        const keys = [...await dbGetNicknames()];
        let moved = 0;
        for (let i = 0; i < keys.length; i += SPLIT_CHUNK) {
            const slice = keys.slice(i, i + SPLIT_CHUNK);
            moved += await moveAvatarChunk(db, slice);
            if (onProgress) onProgress(Math.min(i + SPLIT_CHUNK, keys.length), keys.length);
            // Hand the tab back between chunks so the panel stays usable.
            await new Promise(r => setTimeout(r, 0));
        }
        localStorage.setItem(AVATAR_SPLIT_FLAG, '1');
        return moved;
    }

    async function splitAvatarsIfNeeded() {
        const el = document.getElementById('asl-migrate');
        try {
            const moved = await migrateAvatarsOutOfRecords((done, total) => {
                if (!el || !total) return;
                el.style.display = 'block';
                el.textContent = 'Tidying up stored photos so the lists stay quick - ' +
                    done.toLocaleString() + ' of ' + total.toLocaleString() +
                    '. This happens once, and you can keep using the panel.';
            });
            if (el) el.style.display = 'none';
            if (moved) {
                console.log('[ASL] Moved', moved, 'pictures into their own store');
                await loadAndDisplayResults();
            }
        } catch(e) {
            console.error('[ASL] Avatar split failed, will retry next load:', e);
            if (el) el.style.display = 'none';
        }
    }

    // =====================
    // STATUS
    // =====================
    function setStatus(msg) {
        const el = document.getElementById('asl-status');
        if (el) { el.style.display = 'block'; el.textContent = msg; }
        console.log('[ASL]', msg);
    }

    // =====================
    // SEARCH STATE (persisted in localStorage)
    // =====================
    function getSavedState() {
        try { return JSON.parse(localStorage.getItem(STORAGE_KEY)); } catch(e) { return null; }
    }

    function saveState(s) {
        // A search that has been stopped stays stopped. The search's own loop
        // holds a copy of its state from before the stop, and used to save it
        // back - "running" and all - when the list next grew, so a Stop
        // pressed while it was waiting for more people was undone a moment
        // later (found 2026-12-23). `run` names one search from start to end.
        if (s && s.active && s.run) {
            let live = null;
            try { live = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (e) { /* unreadable: nothing to respect */ }
            if (live && live.run === s.run && live.active === false) s.active = false;
        }
        if (s && s.active) s.touched = Date.now();
        localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    }
    const newRun = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const freshlyRunning = x => !!(x && x.active && Date.now() - (x.touched || 0) < RESUME_MS);
    // Take the "running" mark off a search and a run through the places, in
    // storage, so no page - this one or one opened next week - resumes them.
    function disarm() {
        try {
            const s = getSavedState();
            if (s && s.active) { s.active = false; saveState(s); }
            const q = getQueue();
            if (q && q.active) { q.active = false; saveQueue(q); }
        } catch (e) { /* storage unavailable: the hold itself still stands */ }
    }

    function clearState() {
        localStorage.removeItem(STORAGE_KEY);
    }

    function getProgress() {
        try { return JSON.parse(localStorage.getItem(PROGRESS_KEY)) || { lastPageCrawled: 0, batchCount: 0 }; }
        catch(e) { return { lastPageCrawled: 0, batchCount: 0 }; }
    }

    function saveProgress(prog) {
        localStorage.setItem(PROGRESS_KEY, JSON.stringify(prog));
    }

    async function clearResults() {
        if (!confirm('Clear ALL results? This cannot be undone. (Your "seen" dedup list is kept.)')) return;
        await dbClearResults();
        localStorage.removeItem(PROGRESS_KEY);
        setStatus('Results cleared.');
        await loadAndDisplayResults();
    }

    // A 404 means the account was deleted or renamed. It can never resolve,
    // so it is the one thing worth offering to throw away. Private profiles
    // (401/403) are real people behind a closed feed, so they are hidden but
    // never removed. Nothing goes without being asked for: there is no backup
    // beyond the CSV export.
    async function removeGoneProfiles() {
        const results = await dbGetAllResults();
        const gone = results.filter(p => p.gone);
        if (!gone.length) { alert('No deleted accounts to remove.'); return; }
        const s = gone.length === 1 ? '' : 's';
        const ok = confirm(
            'Remove ' + gone.length + ' deleted account' + s + ' from your results?\n\n' +
            'These answered 404 - the account was deleted or renamed, so an activity ' +
            'check can never succeed for them.\n\n' +
            'Private profiles are NOT touched. Everything else is left alone.\n\n' +
            'This cannot be undone - export to CSV first if you want a copy.'
        );
        if (!ok) return;
        await dbDeleteMany(gone.map(p => p.nickname));
        await loadAndDisplayResults();
        const left = await dbGetCount();
        alert('Removed ' + gone.length + ' deleted account' + s + '. ' + left + ' profiles left.');
    }

    // =====================
    // START A NEW SEARCH
    // =====================
    function readSearchParams() {
        return {
            ageMin: parseInt(document.getElementById('asl-amin').value) || 18,
            ageMax: parseInt(document.getElementById('asl-amax').value) || 200,
            genders: [...document.querySelectorAll('#asl-g input:checked')].map(c => c.value),
            roleFilterEnabled: document.getElementById('asl-role-toggle').checked,
            roles: [...document.querySelectorAll('#asl-r input:checked')].map(c => c.value),
            locFilter: document.getElementById('asl-loc').value.trim().toLowerCase(),
            delay: TEST_HOOKS.delayMs || (parseFloat(document.getElementById('asl-spd').value) || 4) * 1000,
            activityDays: parseInt(document.getElementById('asl-activity').value) || 0,
        };
    }

    // =====================
    // MANY PLACES IN A ROW
    // =====================
    // FetLife stops handing over a long list well before its end, so a whole
    // state cannot be read off the state's page. Its towns can: each has its
    // own, much shorter list. The queue walks them one after another.
    function slugOf(name) {
        return String(name).toLowerCase().replace(/\./g, '').trim().replace(/\s+/g, '-');
    }
    const ARIZONA_URL = 'https://fetlife.com/p/united-states/arizona/';
    const PLACE_MILES = new Map(ARIZONA_BY_DISTANCE.map(p => [slugOf(p[0]), p[1]]));
    // How far a place is from Phoenix, or null for one this script has no
    // distance for (a place pasted in from another state).
    function milesFromPhoenix(place) {
        const url = String(place.url || '').toLowerCase().replace(/\/+$/, '').replace(/\/kinksters$/, '');
        const slug = url.startsWith(ARIZONA_URL) ? url.slice(ARIZONA_URL.length) : null;
        if (slug !== null && PLACE_MILES.has(slug)) return PLACE_MILES.get(slug);
        if (slug === null && url) return null;
        const byName = slugOf(place.name || '');
        return PLACE_MILES.has(byName) ? PLACE_MILES.get(byName) : null;
    }
    // Always nearest to Phoenix first - a list saved by an earlier version was
    // alphabetical, and its ticks have to survive being put in order. Places
    // with no known distance keep the order they were added in, at the end.
    function getPlaces() {
        const saved = readJson(PLACES_KEY, null);
        const list = (Array.isArray(saved) && saved.length) ? saved
            : ARIZONA_PLACES.map(n => ({ name: n, url: ARIZONA_URL + slugOf(n), on: true }));
        return list.map((pl, i) => ({ pl, i, mi: milesFromPhoenix(pl) })).sort((a, b) => {
            if (a.mi === null || b.mi === null) return (a.mi === null) - (b.mi === null) || a.i - b.i;
            return a.mi - b.mi || a.i - b.i;
        }).map(x => x.pl);
    }
    function getQueue() { return readJson(QUEUE_KEY, null); }
    function saveQueue(q) { if (q && q.active) q.touched = Date.now(); writeJson(QUEUE_KEY, q); }
    const kinkstersUrl = place => String(place.url).replace(/\/+$/, '').replace(/\/kinksters$/, '') + '/kinksters';
    const hereUrl = () => window.location.href.split('?')[0].split('#')[0].replace(/\/+$/, '');

    function renderPlaces() {
        const box = document.getElementById('asl-places');
        if (!box) return;
        const places = getPlaces();
        box.innerHTML = places.map((p, i) => {
            const mi = milesFromPhoenix(p);
            return `<label><input type="checkbox" data-i="${i}"${p.on === false ? '' : ' checked'}> ${esc(p.name)}` +
                (mi ? ` <span style="color:#777">${mi} mi</span>` : '') + '</label>';
        }).join('');
        const on = places.filter(p => p.on !== false).length;
        const count = document.getElementById('asl-places-count');
        if (count) count.textContent = on + ' of ' + places.length + ' places ticked';
        const q = getQueue();
        const resume = document.getElementById('asl-queue-resume');
        if (resume) {
            const left = q && !q.active && q.places && q.index < q.places.length;
            resume.style.display = left ? 'block' : 'none';
            if (left) resume.textContent = 'Resume places from ' + q.places[q.index].name +
                ' (' + (q.index + 1) + ' of ' + q.places.length + ')';
        }
        const log = document.getElementById('asl-queue-log');
        if (log) {
            const done = (q && q.done) || [];
            log.innerHTML = done.length
                ? '<div style="color:#888">Last run through the places:</div>' + done.map(d =>
                    `<div${d.short ? ' style="color:#d96"' : ''}>${esc(d.name)}: ${d.scanned} scanned, ${d.matches} new` +
                    (d.tally && d.tally.had ? `, ${d.tally.had} already had` : '') +
                    ` \u00b7 ${esc(String(d.why).slice(0, 110))}</div>`).join('')
                : '';
        }
    }

    function saveTickedPlaces() {
        const places = getPlaces();
        document.querySelectorAll('#asl-places input[data-i]').forEach(cb => {
            const p = places[parseInt(cb.getAttribute('data-i'), 10)];
            if (p) p.on = cb.checked;
        });
        writeJson(PLACES_KEY, places);
        const count = document.getElementById('asl-places-count');
        if (count) count.textContent = places.filter(p => p.on !== false).length + ' of ' + places.length + ' places ticked';
        return places;
    }

    // Read place links out of whatever was pasted: bare addresses, or the
    // "[Name](address)" form a list copied from a page arrives in.
    function placesFromText(text) {
        const out = [];
        const re = /(?:\[([^\]]+)\]\()?(https?:\/\/(?:www\.)?fetlife\.com\/p\/[a-z0-9\-\/]+)/gi;
        for (let m = re.exec(text); m; m = re.exec(text)) {
            const url = m[2].replace(/\/+$/, '').replace(/\/kinksters$/, '');
            const slug = url.split('/').pop();
            const name = m[1] || slug.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
            out.push({ name, url, on: true });
        }
        return out;
    }

    function addPlacesFromBox() {
        const box = document.getElementById('asl-places-add');
        const found = placesFromText(box.value || '');
        if (!found.length) { alert('No FetLife place links found in what you pasted.'); return; }
        const places = saveTickedPlaces();
        const have = new Set(places.map(p => p.url));
        let added = 0;
        for (const p of found) if (!have.has(p.url)) { places.push(p); have.add(p.url); added++; }
        writeJson(PLACES_KEY, places);
        box.value = '';
        renderPlaces();
        alert('Added ' + added + ' place' + (added === 1 ? '' : 's') + '. ' + (found.length - added) + ' were already in the list.');
    }

    function startQueue() {
        const ticked = saveTickedPlaces().filter(p => p.on !== false);
        if (!ticked.length) { alert('Tick at least one place first.'); return; }
        if (!okAfterLockout()) return;
        const params = readSearchParams();
        const ok = confirm(
            'Search ' + ticked.length + ' place' + (ticked.length === 1 ? '' : 's') + ' one after another?\n\n' +
            'Each place\'s Kinksters list is read to its end with the filters set above, pausing ' +
            (params.delay / 1000) + 's between loads. The tab has to stay open and in front. ' +
            'Press Stop Search at any time; you can resume from where it stopped.');
        if (!ok) return;
        if (activityCheckRunning) activityCheckAbort = true;
        const old = getSavedState();
        if (old && old.active) { old.active = false; saveState(old); }
        const prog = getProgress();
        const batch = prog.batchCount + 1;
        prog.batchCount = batch;
        saveProgress(prog);
        const q = { active: true, places: ticked.map(p => ({ name: p.name, url: p.url })), index: 0, batch,
                    params, loadsWanted: parseInt(document.getElementById('asl-mp').value) || 500,
                    done: [], shortRun: 0, arrivedFor: -1 };
        saveQueue(q);
        queueGo(q);
    }

    function resumeQueue() {
        const q = getQueue();
        if (!q || !q.places || q.index >= q.places.length) return;
        if (!okAfterLockout()) return;
        if (activityCheckRunning) activityCheckAbort = true;
        q.active = true;
        q.shortRun = 0;
        q.arrivedFor = -1;
        saveQueue(q);
        queueGo(q);
    }

    // Open the place the queue is up to, or start on it if this is its page.
    function queueGo(q) {
        if (!q || !q.active) return;
        if (lockedOutPage()) { standDownForLockout(); return; }
        if (holdNow()) { stopEverything(); setStatus(holdText(holdNow())); return; }
        const place = q.places[q.index];
        if (!place) { finishQueue(q); return; }
        const target = kinkstersUrl(place);
        if (hereUrl() === target) { beginQueueSearch(q); return; }
        if (q.arrivedFor === q.index) {
            // It was sent here once already and landed somewhere else.
            q.done.push({ name: place.name, scanned: 0, matches: 0, short: true,
                          why: 'its page did not open (FetLife showed ' + hereUrl() + ' instead)' });
            // One place can be gone. Two in a row landing somewhere else is
            // FetLife sending every address somewhere else - signed out, or a
            // block worded in a way this does not know - and walking the rest
            // of the list into that is a page load every few seconds for nothing.
            q.unopened = (q.unopened || 0) + 1;
            if (q.unopened >= 2) {
                q.active = false;
                saveQueue(q);
                renderPlaces();
                const msg = 'Stopped: two places in a row did not open (FetLife showed ' + hereUrl() +
                    ' instead). The run through the places has ended rather than try the rest.';
                endBanner(msg, '#a33');
                setStatus(msg);
                return;
            }
            queueNext(q, PLACE_PAUSE_MS);
            return;
        }
        q.arrivedFor = q.index;
        saveQueue(q);
        goTo(target, () => { const live = getQueue(); return !!(live && live.active); });
    }

    function beginQueueSearch(q) {
        if (q.unopened) { q.unopened = 0; saveQueue(q); }
        const place = q.places[q.index];
        const state = {
            run: newRun(),
            baseURL: kinkstersUrl(place), params: q.params, currentPage: 1, startPage: 1,
            endPage: q.loadsWanted, batch: q.batch, scanned: 0, added: 0, loads: 0,
            loadsWanted: q.loadsWanted, active: true, fromQueue: true, placeName: place.name,
        };
        saveState(state);
        showCrawlBanner(state);
        scrapCurrentPageAndContinue();
    }

    // One place is done, well or badly. Note it and move to the next.
    function queueAdvance(s, why, short) {
        const q = getQueue();
        if (!q || !q.active) return false;
        const place = q.places[q.index] || { name: s.placeName || '?' };
        q.done.push({ name: place.name, scanned: s.scanned || 0, matches: s.added || 0, tally: s.tally || {},
                      why: why || 'finished', short: !!short });
        q.shortRun = short ? (q.shortRun || 0) + 1 : 0;
        if (q.shortRun >= 3) {
            // Three lists in a row cut short is FetLife limiting the account,
            // not three odd towns. Carrying on is how a limit becomes a lockout.
            q.index++;
            q.active = false;
            saveQueue(q);
            const msg = 'Stopped after ' + place.name + ': FetLife cut the last 3 lists short, which ' +
                'usually means it is limiting how fast you can load. Give it a while, then press ' +
                '"Resume places" on the Search tab.';
            endBanner(msg, '#8a2');
            setStatus(msg);
            renderPlaces();
            loadAndDisplayResults();
            return true;
        }
        queueNext(q, short ? COOL_MS : Math.max(q.params.delay || 0, PLACE_PAUSE_MS));
        return true;
    }

    function queueNext(q, waitMs) {
        const last = q.done[q.done.length - 1];
        q.index++;
        q.arrivedFor = -1;
        if (q.index >= q.places.length) { finishQueue(q); return; }
        saveQueue(q);
        renderPlaces();
        removeCrawlBanner();
        const banner = document.createElement('div');
        banner.className = 'asl-crawl-banner';
        banner.id = 'asl-crawl-banner';
        banner.innerHTML = '<span id="asl-banner-text"></span><button id="asl-banner-stop">Stop Search</button>';
        banner.querySelector('span').textContent = 'Place ' + q.index + ' of ' + q.places.length + ' done' +
            (last ? ' (' + last.name + ': ' + last.scanned + ' scanned, ' + last.matches + ' new)' : '') +
            '. Next: ' + q.places[q.index].name + ' in ' + Math.round(waitMs / 1000) + 's...';
        banner.querySelector('button').addEventListener('click', stopCrawl);
        document.body.prepend(banner);
        bannerEl = banner;
        window._aslNavTimer = setTimeout(() => queueGo(getQueue()), waitMs);
    }

    function finishQueue(q) {
        q.active = false;
        saveQueue(q);
        const scanned = q.done.reduce((n, d) => n + (d.scanned || 0), 0);
        const matches = q.done.reduce((n, d) => n + (d.matches || 0), 0);
        const shorts = q.done.filter(d => d.short).length;
        const tally = q.done.reduce((t, d) => addTally(t, d.tally), {});
        rememberSearch({ place: q.places.length + ' places', scanned, added: matches, tally, why: '' });
        const msg = 'All ' + q.places.length + ' places searched: ' + scanned + ' people scanned, ' +
            matches + ' new matches. ' + tallyText(scanned, matches, tally) + (shorts ? ' ' + shorts + ' list' + (shorts === 1 ? '' : 's') +
            ' ended early - they are marked in the list on the Search tab.' : '');
        endBanner(msg, '#357');
        setStatus(msg);
        renderPlaces();
        loadAndDisplayResults().then(() => {
            if (q.params && q.params.activityDays > 0) setTimeout(() => startActivityCheck(), 1500);
        });
    }

    function startNewSearch() {
        // The page no longer reloads between loads, so an activity check from
        // the last search can still be running when the next search starts -
        // a reload used to end it. Two jobs asking FetLife for things at once
        // is a faster rate than either setting says. Stop the check; the one
        // that starts when this search finishes picks up everyone unchecked.
        if (!okAfterLockout()) return;
        if (activityCheckRunning) activityCheckAbort = true;
        // Force-clear any stuck search state
        const old = getSavedState();
        if (old && old.active) {
            old.active = false;
            saveState(old);
            if (window._aslNavTimer) { clearTimeout(window._aslNavTimer); window._aslNavTimer = null; }
            removeCrawlBanner();
        }

        const loc = window.location.href.split('?')[0].split('#')[0];
        let baseURL = null;

        if (/\/kinksters$/.test(loc)) {
            baseURL = loc;
        } else if (/\/p\//.test(loc)) {
            baseURL = loc.replace(/\/$/, '') + '/kinksters';
        } else if (/\/(cities|administrative_areas|countries)\/\d+/.test(loc)) {
            baseURL = loc.replace(/\/$/, '') + '/kinksters';
        }

        if (!baseURL) {
            alert('Please navigate to a kinksters page first.\n\nExample:\nfetlife.com/p/united-states/arizona/phoenix/kinksters');
            return;
        }

        // Starting one search by hand ends a run through the places.
        const runningQueue = getQueue();
        if (runningQueue && runningQueue.active) { runningQueue.active = false; saveQueue(runningQueue); }

        const pagesToSearch = parseInt(document.getElementById('asl-mp').value) || 500;
        const params = readSearchParams();

        const prog = getProgress();
        const currentPage = getCurrentPageNumber();
        const startPage = currentPage;
        const batch = prog.batchCount + 1;
        const endPage = startPage + pagesToSearch - 1;

        const searchState = {
            run: newRun(),
            baseURL: baseURL,
            params: params,
            currentPage: startPage,
            startPage: startPage,
            endPage: endPage,
            batch: batch,
            scanned: 0,
            // A "load" is one batch of profiles: a turned page on a paging
            // list, or one lot that appeared when the page grew.
            loads: 0,
            loadsWanted: pagesToSearch,
            active: true,
        };
        saveState(searchState);

        prog.batchCount = batch;
        saveProgress(prog);

        console.log('[ASL] Starting search batch', batch, '— pages', startPage, 'to', endPage);

        if (currentPage === startPage) {
            // The running banner - the load counter and the Stop button - used
            // to be drawn only when a page reloaded mid-search. A scrolling
            // search never reloads, so it ran with no counter and no way to
            // stop it. Draw it at the start.
            showCrawlBanner(searchState);
            scrapCurrentPageAndContinue();
        } else {
            goTo(baseURL + '?page=' + startPage);
        }
    }

    // =====================
    // CRAWL LOOP (runs on each page load)
    // =====================
    function checkForOngoingSearch() {
        const s = getSavedState();
        if (!s || !s.active) return false;
        if (holdNow()) { stopEverything(); setStatus(holdText(holdNow())); return false; }
        if (!freshlyRunning(s)) {
            disarm();
            setStatus('A search left marked as running earlier was not picked up again. Press Start Search to run it.');
            return false;
        }

        const loc = window.location.href;
        if (!loc.includes('/kinksters')) {
            console.log('[ASL] Not on a kinksters page, pausing search.');
            return false;
        }

        console.log('[ASL] Resuming search — page', getCurrentPageNumber(), 'scanned so far:', s.scanned);
        showCrawlBanner(s);
        scrapCurrentPageAndContinue();
        return true;
    }

    // Take the profiles out of a set of cards and store the ones that match.
    // Shared by both crawl modes, so a page that grows and a page that turns
    // record a profile exactly the same way.
    // `known` is read ONCE per crawl and carried, not re-read per batch. It
    // used to be re-read every batch, which was fine when a batch meant a page
    // load: the page was gone afterwards. A scrolling crawl takes a batch
    // every twenty profiles without ever leaving the page, so at this
    // library's size that was ~69,000 keys and two Sets rebuilt per twenty
    // people, on a tab already growing a card at a time. Counted, not timed.
    async function harvestCards(cards, s, known, countScanned) {
        const profiles = [];
        const cardOf = new Map();
        for (const card of cards) {
            const p = parseCard(card);
            if (p) { profiles.push(p); cardOf.set(p, card); }
        }
        if (!profiles.length) return { profiles, added: 0 };

        const existing = known.existing;
        const seen = known.seen;
        const newResults = [];
        const now = Date.now();
        let idx = 0;
        for (const p of profiles) {
            if (countScanned !== false) s.scanned++;
            const miss = filterMiss(p, s.params);
            const kind = miss || (existing.has(p.nickname) ? 'had' : seen.has(p.nickname) ? 'seen' : 'new');
            tagCard(cardOf.get(p), kind, tagWords(kind, p, s.params));
            if (countScanned !== false && kind !== 'new') {
                const t = s.tally || (s.tally = {});
                t[kind] = (t[kind] || 0) + 1;
                if (kind === 'noage' && !s.sample) {
                    s.sample = cardOf.get(p).textContent.replace(/\s+/g, ' ').trim().split(p.nickname).join('NAME').slice(0, 160);
                }
            }
            if (kind === 'new') {
                p.batch = s.batch;
                p.batchPages = s.startPage + '-' + s.endPage;
                p.foundAt = now + idx++;   // preserve the order they appeared in
                newResults.push(p);
                existing.add(p.nickname);
            }
        }
        if (newResults.length > 0) {
            // Convert avatar URLs to base64 so they never expire
            await Promise.all(newResults.map(async (p) => {
                if (p.avatar && !p.avatar.startsWith('data:')) {
                    const b64 = await fetchImageAsBase64(p.avatar);
                    if (b64) p.avatar = b64;
                }
            }));
            await dbPutResults(newResults);
            await dbAddSeenNicknames(newResults.map(r => r.nickname));
            for (const r of newResults) seen.add(r.nickname);
        }
        return { profiles, added: newResults.length };
    }

    function memberCards() {
        return document.querySelectorAll('[data-member-card]');
    }

    // The same list loads two different ways: sometimes more people appear on
    // their own at the bottom, sometimes a "Show more" has to be pressed. It
    // is found by its TEXT, whatever element carries it - a button, a link or
    // a bare div - because the first version only looked at buttons and links
    // and there is no telling from here which FetLife used. Never one inside a
    // profile card ("show more writings"), never one that is not on screen.
    // Is this the wording of a "give me more of the list" control? Whitespace
    // is normalised first (a non-breaking space between the words defeated an
    // exact match) and trailing dots, arrows and counts are allowed.
    function looksLikeMore(text) {
        const t = String(text || '').replace(/[\s ​]+/g, ' ').trim().toLowerCase()
            .replace(/[.…›»>+↓▾]+$/, '').trim();
        return /^(show|load|see|view) more( [\w-]+){0,3}$/.test(t);
    }

    // The last profile a person can actually see. A hidden card further down
    // the markup is not the end of the list, and measuring "below the list"
    // from one puts the Show more button above it.
    function lastVisibleCard() {
        const cards = memberCards();
        for (let i = cards.length - 1; i >= 0; i--) {
            if (cards[i].getClientRects().length) return cards[i];
        }
        return null;
    }

    function showMoreButton() {
        const last = lastVisibleCard();
        const usable = el => el && !el.closest('[data-member-card]') && !el.closest('#asl') &&
                             el.getClientRects().length > 0;
        let found = null;

        // 1. A text node that reads "Show more", whatever element carries it.
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const v = n.nodeValue;
            if (!v || v.length > 60 || !looksLikeMore(v)) continue;
            const el = n.parentElement;
            if (!usable(el)) continue;
            found = el.closest('button, a, [role="button"]') || el;   // keep the last: the bottom one
        }
        if (found) return found;

        // 2. A control BELOW the last profile whose whole label reads that way:
        //    words split across elements, an input's value, or an aria-label.
        if (!last) return null;
        for (const el of document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]')) {
            if (!usable(el)) continue;
            if (!(last.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
            const label = el.value || el.getAttribute('aria-label') || el.textContent || '';
            if (label.length <= 60 && looksLikeMore(label)) found = el;
        }
        return found;
    }

    // What is actually on the page below the last profile, in words: the text
    // there and the controls there. When a crawl stops short this is the only
    // way to learn, from a screenshot, whether FetLife put up a button with
    // different wording, an error, a spinner, or nothing at all.
    function describeTail() {
        const last = lastVisibleCard();
        if (!last) return 'no profiles on the page';
        const ours = el => el.closest('#asl, #asl-btn, #asl-crawl-banner');
        // Visible words after the last profile, skipping scripts and this
        // script's own panel.
        let text = '';
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n && text.length < 140; n = walker.nextNode()) {
            const el = n.parentElement;
            if (!el || !n.nodeValue.trim()) continue;
            if (!(last.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
            if (last.contains(n) || ours(el) || el.closest('script, style, noscript, [data-member-card]')) continue;
            if (!el.getClientRects().length) continue;
            text += n.nodeValue.replace(/[\s ]+/g, ' ').trim() + ' ';
        }
        text = text.trim().slice(0, 140);
        const controls = [];
        for (const el of document.querySelectorAll('button, a, [role="button"], input[type="button"]')) {
            if (el.closest('[data-member-card]') || ours(el)) continue;
            if (!(last.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
            if (!el.getClientRects().length) continue;
            const label = (el.value || el.getAttribute('aria-label') || el.textContent || '')
                .replace(/[\s ]+/g, ' ').trim().slice(0, 24);
            controls.push(el.tagName.toLowerCase() + ' "' + label + '"');
            if (controls.length >= 6) break;
        }
        return 'below the last profile the page reads "' + (text || 'nothing') + '"; controls there: ' +
               (controls.length ? controls.join(', ') : 'none');
    }

    // Everything that might be the thing that scrolls: the page itself, and
    // any scrolling box the list sits inside. Scrolling only the window does
    // nothing at all on a layout whose list scrolls in its own container.
    function scrollTargets() {
        const out = [document.scrollingElement || document.documentElement];
        const lastCard = lastVisibleCard();
        let el = lastCard ? lastCard.parentElement : null;
        while (el && el !== document.body && el !== document.documentElement) {
            const oy = getComputedStyle(el).overflowY;
            if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 20) out.push(el);
            el = el.parentElement;
        }
        return out;
    }

    // 'instant' matters: a site with smooth scrolling animates a plain
    // scrollTo, and stepping away and back every half second would keep
    // interrupting the animation so the bottom is never reached.
    function jumpTo(target, top) {
        try { target.scrollTo({ top: top, behavior: 'instant' }); }
        catch (e) { target.scrollTop = top; }
    }

    // FetLife's kinksters pages stopped paging and now load more as you reach
    // the bottom (2026-12). There is no second page to navigate to there, so
    // growing this one IS the crawl. "Grew" means a person appeared who has
    // not been harvested - counted by NAME, not by how many cards there are,
    // so a list that drops old cards as it adds new ones still counts.
    // Returns how many appeared, and a plain account of what was tried, which
    // the halt message prints when nothing worked.
    // FetLife prints how many people a list holds - "Kinksters (177,745)".
    // Knowing it means the end of a list is a fact, not a guess made by
    // waiting to see whether anything else turns up.
    function listTotal() {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const v = (n.nodeValue || '').trim();
            if (v.length > 40 || !/^Kinksters\b/.test(v)) continue;
            let el = n.parentElement;
            for (let up = 0; el && up < 3; up++, el = el.parentElement) {
                if (el.closest('#asl, #asl-crawl-banner')) break;
                const t = el.textContent || '';
                if (t.length > 80) break;
                const m = t.match(/Kinksters\s*\(\s*([\d,.\s]+)\)/);
                if (m) {
                    const total = parseInt(m[1].replace(/[^\d]/g, ''), 10);
                    if (!isNaN(total)) return total;
                }
            }
        }
        return null;
    }

    // Is the tab still on the list this search was started on? A profile
    // opened by accident, or any other page, is not somewhere to scroll and
    // press buttons.
    function onSearchPage(s) {
        const here = window.location.href.split('?')[0].split('#')[0].replace(/\/+$/, '');
        return here === String(s.baseURL || '').replace(/\/+$/, '');
    }

    function setBannerText(text) {
        const el = document.getElementById('asl-banner-text');
        if (el) el.textContent = text;
    }

    function namesOnPage() {
        const names = new Set();
        for (const c of memberCards()) names.add(c.getAttribute('data-member-card'));
        return names;
    }

    // "Grew" means the page now shows somebody it did not show when this call
    // began - by NAME, so a list that drops old cards as it adds new ones
    // still counts, and so does scrolling back through people already
    // collected after the list was rebuilt from the top.
    async function growPage(waitMs, s) {
        const before = namesOnPage();
        const grownBy = () => {
            let n = 0;
            for (const c of memberCards()) if (!before.has(c.getAttribute('data-member-card'))) n++;
            return n;
        };
        const deadline = Date.now() + waitMs;
        let pressed = false;
        let lastNudge = 0;
        let nudges = 0;
        const nudgeGap = Math.max(NUDGE_MS, waitMs / 3);
        let targets = scrollTargets();
        while (Date.now() < deadline) {
            if (!onSearchPage(s)) return { added: 0, note: '', away: true };
            // A lockout or a refusal noticed while this waits - in this tab
            // or another - ends the prodding at once.
            if (holdNow() || lockedOutPage()) return { added: 0, note: '', away: true };
            // A tab that is hidden or covered is not drawn, and a list that
            // is not drawn does not load more. Waiting here would only be
            // counted as the list having ended.
            if (document.hidden) return { added: 0, note: '', hidden: true };
            // Prod the list, then WAIT for it. This used to prod every 600ms
            // for as long as it waited, with wheel events on top; if FetLife's
            // list asks its server each time its marker comes into view, that
            // is several requests for one batch, and nothing here could see
            // them. One prod every few seconds, and the meter counts the rest.
            // (Until 9.21.1 it prodded every few seconds for the whole wait:
            // about twenty asks into a list that had stopped answering, which
            // is what a list does when the account has just been locked out.)
            if (nudges < 3 && Date.now() - lastNudge >= nudgeGap) {
                nudges++;
                lastNudge = Date.now();
                targets = scrollTargets();
                // Most lazy lists load when a marker near the bottom ENTERS
                // the viewport, so step away and come back.
                for (const t of targets) jumpTo(t, Math.max(0, t.scrollTop - 600));
                await sleep(150);
                for (const t of targets) jumpTo(t, t.scrollHeight);
                const lastCard = lastVisibleCard();
                if (lastCard) {
                    try { lastCard.scrollIntoView({ block: 'start', behavior: 'instant' }); } catch (e) {}
                    for (const t of targets) jumpTo(t, t.scrollHeight);
                }
                // And when the list wants a button instead, press it - ONCE
                // per call. One press is one batch.
                if (!pressed) {
                    const more = showMoreButton();
                    if (more) { more.click(); pressed = true; }
                }
            }
            await sleep(300);
            const added = grownBy();
            if (added) return { added, note: '' };
        }
        const page = targets[0];
        const note = 'the page was scrolled to ' + Math.round(page.scrollTop) + ' of ' +
            Math.max(0, page.scrollHeight - page.clientHeight) +
            (targets.length > 1 ? ' (and ' + (targets.length - 1) + ' inner scrolling area)' : '') +
            ', ' + (pressed ? 'a Show more was pressed' : 'no Show more was found') +
            ', ' + memberCards().length + ' profiles on the page, waited ' +
            Math.round(waitMs / 1000) + 's; ' + describeTail();
        return { added: 0, note };
    }


    function scrapCurrentPageAndContinue() {
        const s = getSavedState();
        if (!s || !s.active) return;
        waitForCards(() => {
            crawlRunning = true;
            runCrawl().catch(e => {
                console.error('[ASL] Crawl failed:', e);
                const live = getSavedState();
                if (live) haltCrawl(live, 'The crawl stopped on an error: ' + e.message);
            }).finally(() => { crawlRunning = false; });
        });
    }

    // One loop for both shapes of page. It harvests whatever is rendered, then
    // asks the page to grow. A page that grows is crawled by scrolling and
    // never navigates; a page that does not is crawled by turning to the next
    // one, which is how this always worked.
    async function runCrawl() {
        const taken = new Set();   // nicknames already harvested from this page
        const firstSeen = new Map();   // when each card was first on the page
        const wasUnready = new Set();  // cards met before FetLife had drawn them
        let firstBatch = true;     // the batch the page arrived with
        let misses = 0;            // quiet waits in a row on a list that grows
        let empties = 0;           // looks in a row that found no profiles at all
        // Each quiet wait is longer than the last: if FetLife is slowing the
        // list down on purpose, asking again at the same pace does not help.
        const GROW_WAITS = TEST_HOOKS.growWaits || [12000, 25000, 45000];
        const GROW_TRIES = GROW_WAITS.length;
        const total = listTotal();          // null when the page does not say
        const nearEnd = n => total !== null && n >= total - Math.max(2, Math.ceil(total * 0.02));
        const reqStart = reqTotal;
        let reqCarried = null;
        let refusalsSeen = refusalCount;
        const known = {
            existing: await dbGetNicknames(),
            seen: await dbGetSeenNicknames(),
        };

        while (true) {
            const s = getSavedState();
            if (!s) return;
            if (lockedOutPage()) { standDownForLockout(); return; }
            if (!s.active && !holdNow()) return;
            const pageNum = getCurrentPageNumber();
            if (reqCarried === null) reqCarried = s.requests || 0;
            s.requests = reqCarried + (reqTotal - reqStart);

            if (holdNow()) {
                const text = holdText(holdNow());
                stopEverything();
                endBanner(text, '#a33');
                setStatus(text);
                return;
            }
            // The hourly and daily ceilings. Scrolling is what makes the page
            // ask FetLife for more, so the search sits still until there is room.
            const budgetRest = budgetWaitMs();
            if (budgetRest > 0) {
                setBannerText(placePrefix(s) + budgetText(budgetRest));
                await sleep(Math.min(budgetRest, TEST_HOOKS.budgetPollMs || 30000));
                continue;
            }

            // Hidden or covered: FetLife will not load more until it is seen.
            if (document.hidden) {
                setBannerText('Paused: this tab is hidden or covered, and FetLife only loads more ' +
                              'people on a tab you can see. It carries on when the tab is visible again.');
                await sleep(1500);
                continue;
            }

            // FetLife said no. Stop asking for a while, then go slower.
            if (refusalCount > refusalsSeen) {
                refusalsSeen = refusalCount;
                s.refusals = (s.refusals || 0) + 1;
                s.params.delay = Math.min(Math.round(s.params.delay * 1.5), 30000);
                saveState(s);
                if (s.refusals >= 3) {
                    // Slowing down twice did not help. Carrying on is how a
                    // refusal turns into a lockout - and it may already be one,
                    // answered in a way this cannot read. Hold the whole tool.
                    s.fromQueue = false;
                    noteRefusal('streak');
                    haltCrawl(s, 'Stopped: FetLife refused requests 3 times in this search, even after ' +
                        'slowing down. That is the step before a lockout, so the search has ended ' +
                        'itself. Leave it a good while before trying again.');
                    return;
                }
                setBannerText('FetLife refused a request for going too fast. Waiting ' +
                    Math.round(COOL_MS / 1000) + 's, then carrying on with ' +
                    (s.params.delay / 1000) + 's between loads.');
                await sleep(COOL_MS);
                continue;
            }

            // Somewhere else - a profile opened by accident, say. Wait for the
            // list to come back rather than scrolling whatever page this is,
            // and never call the search finished because of it.
            if (!onSearchPage(s)) {
                setBannerText('Search paused: this is not the list it was searching. ' +
                              'Go back to it and the search carries on, or press Stop Search.');
                await sleep(1000);
                continue;
            }

            const all = [...memberCards()];
            if (!all.length) {
                // A list that was here and is being redrawn is empty for a
                // moment; give it time. A page that ARRIVED empty has already
                // had its wait (waitForCards) and is simply the end.
                if (taken.size && ++empties < 15) { await sleep(1000); continue; }
                await finishCrawl(s, pageNum, 'there were no profiles on the page.');
                return;
            }
            empties = 0;

            const fresh = all.filter(c => !taken.has(c.getAttribute('data-member-card')));
            // Nothing is read until every card on the page can be - or has
            // had its time. Read early, a person is "no age" and gone.
            const nowT = Date.now();
            let unready = 0;
            for (const c of fresh) {
                const nick = c.getAttribute('data-member-card');
                if (!firstSeen.has(nick)) firstSeen.set(nick, nowT);
                if (!c.getClientRects().length) continue;          // not drawn at all: not waited for
                const p = parseCard(c);
                if (p && p.age !== null) continue;
                wasUnready.add(nick);
                if (nowT - firstSeen.get(nick) < READY_WAIT_MS) unready++;
            }
            if (unready) { await sleep(250); continue; }
            for (const c of fresh) taken.add(c.getAttribute('data-member-card'));
            if (wasUnready.size) {
                // How many were saved by waiting: the count that says whether
                // this was what went wrong.
                let late = 0;
                for (const c of fresh) {
                    const nick = c.getAttribute('data-member-card');
                    if (!wasUnready.has(nick)) continue;
                    wasUnready.delete(nick);
                    const p = parseCard(c);
                    if (p && p.age !== null) late++;
                }
                if (late) { const t = s.tally || (s.tally = {}); t.late = (t.late || 0) + late; }
            }

            if (fresh.length) {
                // After a reload a scrolling list starts again from the top.
                // Everything up to where the search had got to is ground
                // already covered: collect it (it is all known, so nothing is
                // stored twice) but do not count it as progress, or a reload
                // would spend the load limit on people already scanned.
                const retrace = !!s.grew && taken.size <= (s.highWater || 0);
                const { profiles, added } = await harvestCards(fresh, s, known, !retrace);
                s.added = (s.added || 0) + added;
                if (firstBatch) {
                    firstBatch = false;
                    const fp = pageFingerprint(profiles);
                    // The people a page ARRIVES with are what a page TURN is
                    // judged by - and only a turn. The same people after a
                    // reload, or after coming back from another page, is what
                    // a reload looks like; reading it as a failed turn stopped
                    // a search for the offence of being interrupted.
                    if (s.turning) {
                        s.turning = false;
                        if (s.lastFingerprint && s.lastFingerprint === fp) {
                            haltCrawl(s,
                                'Stopped: could not get more people to load. Scrolling added nothing (' +
                                (s.growNote || 'no details') + '), and turning the page served the same ' +
                                profiles.length + ' people again. The address was ' + window.location.href);
                            return;
                        }
                        // Different people after a page turn: this list really
                        // does page, so it never needs asking to grow again.
                        if (s.lastFingerprint) s.paged = true;
                    }
                    s.lastFingerprint = fp;
                }

                if (retrace) {
                    saveState(s);
                    setBannerText('Catching up to where the search left off: ' + taken.size +
                                  ' of ' + s.highWater + ' people scrolled back through...');
                } else {
                    s.loads = (s.loads || 0) + 1;
                    s.highWater = Math.max(s.highWater || 0, taken.size);
                    saveState(s);

                    const totalCount = await dbGetCount();
                    const prog = getProgress();
                    prog.lastPageCrawled = pageNum;
                    saveProgress(prog);
                    updateCrawlBanner(s, totalCount, pageNum, taken.size);
                    console.log('[ASL] Load', s.loads, ':', fresh.length, 'cards,',
                                totalCount, 'total matches,', s.scanned, 'scanned.');

                    if (total !== null && taken.size >= total) {
                        await finishCrawl(s, pageNum,
                            'it reached the end of the list: all ' + total + ' people.');
                        return;
                    }
                    if (s.loads >= s.loadsWanted) {
                        await finishCrawl(s, pageNum,
                            'it reached the ' + s.loadsWanted + ' loads you asked for. ' +
                            'Raise "How many loads to crawl" to go further.');
                        return;
                    }
                    if (s.loads % REST_EVERY === 0) {
                        setBannerText(placePrefix(s) + 'Resting for ' + Math.round(REST_MS / 1000) +
                            's after ' + s.loads + ' loads (' + s.scanned + ' people scanned, ' +
                            s.requests + ' requests to FetLife so far), then carrying on.');
                        await sleep(REST_MS);
                        continue;
                    }
                }
            }

            // Hold to the pace that was asked for, measured in what FetLife
            // actually received over the last minute rather than in loads.
            // The count includes whatever else the page asks FetLife for on its
            // own (notifications and the like), so the ceiling is twice one
            // request per pause: enough room for that, and still a stop on a
            // list that turns out to cost several requests per load.
            const allowed = 2 * Math.max(2, Math.floor(60000 / Math.max(s.params.delay, 1000)));
            if (requestsInLast(60000) >= allowed) {
                setBannerText(placePrefix(s) + 'Holding the pace: ' + requestsInLast(60000) +
                    ' requests reached FetLife in the last minute, and ' + (s.params.delay / 1000) +
                    's between loads allows ' + allowed + '. Waiting a moment...');
                await sleep(2000);
                continue;
            }

            // Ask the page for more before giving up on it. Once a list has
            // been seen to page, stop asking, so a paging crawl pays for the
            // question exactly once.
            const seenBefore = crawlSeen;
            const grown = (s.paged && !s.grew) ? { added: 0, note: '' }
                                               : await growPage(GROW_WAITS[Math.min(misses, GROW_WAITS.length - 1)], s);
            if (grown.away || grown.hidden) continue;   // the pauses at the top handle these
            // Nothing came because FetLife said no: that is a refusal to be
            // waited out and counted, not a quiet list on its way to "ended".
            if (!grown.added && refusalCount > refusalsSeen) continue;
            if (grown.added) {
                // Proven: this page grows. From here on, a page that stops
                // growing is the end of the list, not a page to turn.
                misses = 0;
                s.grew = true;
                saveState(s);
                if (namesOnPage().size < (s.highWater || 0) && taken.size >= (s.highWater || 0)) {
                    setBannerText('Catching up to where the search left off: the list shows ' +
                                  namesOnPage().size + ' of ' + s.highWater + ' people so far...');
                }
                await sleep(s.params.delay);
                // More people appeared, so FetLife was asked at least once. The
                // ceilings rest on the meter seeing that; if it saw nothing,
                // count the load anyway rather than run with no ceiling.
                if (crawlSeen === seenBefore) {
                    ledgerAdd('crawl', 1);
                    try { localStorage.setItem(BLIND_KEY, String((parseInt(localStorage.getItem(BLIND_KEY) || '0', 10) || 0) + 1)); } catch (e) { /* full */ }
                }
                continue;
            }

            // It did not grow this time. On a list that has been growing, one
            // quiet stretch is not the end: FetLife can take longer than a
            // single wait to answer, and the first version read that as "no
            // more people" and stopped well short. Ask three times, each with
            // its own press of Show more, before believing it.
            if (s.grew) {
                if (++misses < GROW_TRIES) {
                    // Say so while it waits. Anything that appears counts,
                    // however it got there - including a button pressed by hand.
                    setBannerText('FetLife has not loaded more people yet (try ' + misses +
                        ' of ' + GROW_TRIES + '). Still waiting - if you can see a "Show more" ' +
                        'button at the bottom of the list, press it and the search carries on.');
                    await sleep(s.params.delay);
                    continue;
                }
                if (nearEnd(taken.size)) {
                    await finishCrawl(s, pageNum, 'it reached the end of the list (' + taken.size +
                        ' of the ' + total + ' people FetLife counts there).');
                    return;
                }
                await finishCrawl(s, pageNum,
                    'FetLife stopped loading more people after ' + GROW_TRIES + ' tries (' +
                    grown.note + (total !== null ? '; ' + taken.size + ' of ' + total + ' people loaded' : '') +
                    ').', true);
                return;
            }
            // A short list that is simply all there: nothing to scroll for,
            // and no page to turn to. FetLife hands people over in lots of
            // twenty, so a page that arrived with fewer and would not grow is
            // a small town's whole list, whether or not the page says how many.
            if (!s.paged && taken.size < FULL_BATCH) {
                await finishCrawl(s, pageNum, 'it reached the end of the list (' + taken.size +
                    (taken.size === 1 ? ' person).' : ' people).'));
                return;
            }
            if (nearEnd(taken.size)) {
                await finishCrawl(s, pageNum, 'it reached the end of the list (' + taken.size +
                    ' of the ' + total + ' people FetLife counts there).');
                return;
            }
            // It never grew, so try it as a list that pages - and remember
            // what the scrolling saw, in case the page turn fails as well.
            s.growNote = grown.note;
            await finalCheck(s);
            s.turning = true;
            const nextURL = nextPageHref(pageNum + 1) ||
                            (s.baseURL + '?page=' + (pageNum + 1));
            s.currentPage = pageNum + 1;
            saveState(s);
            console.log('[ASL] Next page in', s.params.delay / 1000, 'seconds:', nextURL);
            window._aslNavTimer = setTimeout(() => {
                goTo(nextURL, () => { const live = getSavedState(); return !!(live && live.active); });
            }, s.params.delay);
            return;   // this page is done; the next load picks the crawl up
        }
    }


    // A search that ends has to say why. "It reached the number of loads you
    // asked for" and "FetLife stopped handing over more people" look identical
    // from the outside - the scrolling just stops - and only one of them is a
    // problem. The reason stays on screen in the banner until it is closed.
    // THE FINAL CHECK (2026-12-23, after three cities gave one new person
    // each). The search reads people as they arrive; this reads everybody
    // still on the page a SECOND time, when the page has long finished
    // drawing, straight against what is stored. Anyone who fits what was
    // asked for and is in neither the results nor the seen list was missed by
    // the first pass, whatever the reason - and is added here. It also notes
    // how many people FetLife says the list holds, so a search that covered a
    // tenth of a town says so. Nothing is sent to FetLife for any of it but a
    // missed person's picture.
    async function finalCheck(s) {
        try {
            if (!s || !s.params) return;
            const cards = [...memberCards()].filter(c => c.getClientRects().length);
            if (!cards.length) return;
            const known = { existing: await dbGetNicknames(), seen: await dbGetSeenNicknames() };
            const missed = cards.filter(c => {
                const p = parseCard(c);
                return p && !filterMiss(p, s.params) && !known.existing.has(p.nickname) && !known.seen.has(p.nickname);
            });
            const t = s.tally || (s.tally = {});
            t.checked = (t.checked || 0) + cards.length;
            if (missed.length) {
                const r = await harvestCards(missed, s, known, false);
                s.added = (s.added || 0) + r.added;
                t.caught = (t.caught || 0) + r.added;
            }
            const total = listTotal();
            if (total !== null) t.listTotal = (t.listTotal || 0) + total;
        } catch (e) {
            console.error('[ASL] final check failed:', e);
        }
    }

    async function finishCrawl(s, pageNum, why, short) {
        await finalCheck(s);
        if (why && s.refusals) {
            why += ' FetLife refused ' + s.refusals + ' request' + (s.refusals === 1 ? '' : 's') +
                   ' for going too fast along the way, and the search slowed down each time.';
        }
        s.active = false;
        s.finishWhy = why || '';
        saveState(s);
        const prog = getProgress();
        prog.lastPageCrawled = pageNum;
        saveProgress(prog);
        if (s.fromQueue && queueAdvance(s, why, short)) return;
        rememberSearch({ place: s.placeName || '', scanned: s.scanned || 0, added: s.added || 0, tally: s.tally || {}, why: why || '', sample: s.sample || '' });
        if (why) endBanner('Search finished: ' + why + ' ' + tallyText(s.scanned, s.added, s.tally), '#357');
        else removeCrawlBanner();
        onPhase1Complete(s);
    }

    function endBanner(message, colour) {
        let el = (bannerEl && bannerEl.isConnected) ? bannerEl : null;
        if (!el) {
            document.querySelectorAll('#asl-crawl-banner').forEach(e => e.remove());
            el = document.createElement('div');
            el.className = 'asl-crawl-banner';
            el.id = 'asl-crawl-banner';
            document.body.prepend(el);
            bannerEl = el;
        }
        el.style.background = colour;
        el.innerHTML = '';
        const span = document.createElement('span');
        span.textContent = message;
        const btn = document.createElement('button');
        btn.textContent = 'Close';
        btn.addEventListener('click', removeCrawlBanner);
        el.appendChild(span); el.appendChild(btn);
    }

    // Called when Phase 1 (page crawling) finishes
    async function onPhase1Complete(s) {
        const totalCount = await dbGetCount();
        const activityDays = s.params ? s.params.activityDays : 0;

        // Land on the Results tab now that the search is done
        document.querySelector('#asl-tabs button[data-t="results"]')?.click();

        if (activityDays > 0 && totalCount > 0) {
            setStatus('Search finished' + (s.finishWhy ? ': ' + s.finishWhy : '.') + ' ' + totalCount +
                      ' matches in all. ' + tallyText(s.scanned, s.added, s.tally) + ' Starting activity check...');
            await loadAndDisplayResults();
            setTimeout(() => startActivityCheck(), 1500);
        } else {
            setStatus('Done! ' + totalCount + ' matches in all. ' + tallyText(s.scanned, s.added, s.tally) +
                      (s.finishWhy ? ' Search finished: ' + s.finishWhy : ''));
            await loadAndDisplayResults();
        }
    }

    // The crawl used to BUILD the next address as baseURL + '?page=N' and
    // trust it. If FetLife stops honouring that parameter - a different name,
    // a cursor, infinite scroll - it serves page one again and the crawl walks
    // 500 identical pages finding nobody, with nothing on screen saying so.
    // The site's own next link is the answer when it has one; the built
    // address stays as the fallback.
    function nextPageHref(nextPage) {
        const abs = h => { try { return new URL(h, location.origin).href; } catch(e) { return null; } };
        const rel = document.querySelector('a[rel="next"]');
        if (rel && rel.getAttribute('href')) return abs(rel.getAttribute('href'));
        for (const a of document.querySelectorAll('a[href*="page="]')) {
            const h = a.getAttribute('href') || '';
            const m = h.match(/[?&]page=(\d+)/);
            if (m && parseInt(m[1]) === nextPage) return abs(h);
        }
        return null;
    }

    // What this page showed, cheaply. Two pages in a row with the same count
    // and the same people at both ends is pagination standing still.
    function pageFingerprint(profiles) {
        if (!profiles.length) return '0';
        return profiles.length + ':' + profiles[0].nickname + ':' +
               profiles[profiles.length - 1].nickname;
    }

    function getCurrentPageNumber() {
        const m = window.location.href.match(/[?&]page=(\d+)/);
        return m ? parseInt(m[1]) : 1;
    }

    // =====================
    // WAIT FOR VUE TO RENDER
    // =====================
    function waitForCards(callback) {
        let attempts = 0;
        function check() {
            const cards = document.querySelectorAll('[data-member-card]');
            if (cards.length > 0) {
                callback(cards);
                return;
            }
            attempts++;
            if (attempts > 30) {
                console.log('[ASL] No cards found after 15s');
                callback([]);
                return;
            }
            setTimeout(check, 500);
        }
        check();
    }

    // =====================
    // CRAWL BANNER
    // =====================
    async function showCrawlBanner(s) {
        removeCrawlBanner();
        bannerBusy = true;
        let count = 0;
        try { count = await dbGetCount(); } finally { bannerBusy = false; }
        // That await can outlive the crawl: a page that halts the moment it is
        // scraped finishes before this resolves, and drawing now would paint
        // the running banner back over the explanation.
        const live = getSavedState();
        if (!live || !live.active) return;
        const banner = document.createElement('div');
        banner.className = 'asl-crawl-banner';
        banner.id = 'asl-crawl-banner';
        banner.innerHTML = `
            <span id="asl-banner-text">${placePrefix(s)}ASL Search ${s.batch || ''} — starting — ${count} matches so far...</span>
            <button id="asl-banner-stop">Stop Search</button>
        `;
        document.body.prepend(banner);
        bannerEl = banner;
        banner.querySelector('#asl-banner-stop').addEventListener('click', stopCrawl);
    }

    function placePrefix(s) {
        if (!s || !s.fromQueue) return '';
        const q = getQueue();
        return 'Place ' + (q ? (q.index + 1) + ' of ' + q.places.length + ': ' : '') + (s.placeName || '') + ' — ';
    }

    function updateCrawlBanner(s, totalMatches, pageNum, onPage) {
        const el = document.getElementById('asl-banner-text');
        if (el) {
            el.textContent = `${placePrefix(s)}ASL Search ${s.batch || ''} - Load ${s.loads || 0} of ${s.loadsWanted || '?'} - ${tallyText(s.scanned, s.added, s.tally)} ${totalMatches} in your results in all - ${s.requests || 0} requests to FetLife...`;
        }
    }

    // A stop the user did not ask for has to leave something behind that says
    // why, and it must not look like the search finished.
    function haltCrawl(s, message) {
        if (window._aslNavTimer) { clearTimeout(window._aslNavTimer); window._aslNavTimer = null; }
        s.active = false;
        saveState(s);
        const prog = getProgress();
        prog.lastPageCrawled = getCurrentPageNumber();
        saveProgress(prog);
        console.warn('[ASL]', message);
        if (s.fromQueue && queueAdvance(s, message, true)) return;
        rememberSearch({ place: s.placeName || '', scanned: s.scanned || 0, added: s.added || 0, tally: s.tally || {}, note: message, sample: s.sample || '' });
        endBanner(message, '#8a2');
        setStatus(message);
        loadAndDisplayResults();
    }

    function removeCrawlBanner() {
        document.querySelectorAll('#asl-crawl-banner').forEach(e => e.remove());
        bannerEl = null;
    }

    // FetLife moves between pages without loading a new document, and going
    // Back puts an old picture of the page on screen. Either way this script
    // keeps running but its panel and banner are gone, or are back as copies
    // whose buttons do nothing - which is "I press Stop Search and nothing
    // happens". Once a second, check that what is on screen is the live
    // thing, and rebuild it when it is not.
    function keepUiAlive() {
        setInterval(() => {
            try {
                if (!document.body) return;
                if (!style.isConnected) document.head.appendChild(style);
                const panelLive = uiPanel && uiPanel.isConnected && uiButton && uiButton.isConnected &&
                                  document.getElementById('asl') === uiPanel;
                if (!panelLive) buildUI();

                const s = getSavedState();
                const shown = document.getElementById('asl-crawl-banner');
                if (shown && shown !== bannerEl) {
                    // A dead copy. Replace it with a live one saying the same.
                    const running = !!shown.querySelector('#asl-banner-stop');
                    const text = (shown.querySelector('span') || {}).textContent || '';
                    const colour = shown.style.background;
                    removeCrawlBanner();
                    if (s && s.active) showCrawlBanner(s);
                    else if (!running && text) endBanner(text, colour || '#357');
                } else if (!shown && !bannerBusy && s && s.active && crawlRunning) {
                    showCrawlBanner(s);
                }
            } catch (e) { console.error('[ASL] keepUiAlive:', e); }
        }, 1000);
    }

    async function stopCrawl() {
        if (window._aslNavTimer) { clearTimeout(window._aslNavTimer); window._aslNavTimer = null; }
        const q = getQueue();
        if (q && q.active) { q.active = false; saveQueue(q); }
        renderPlaces();
        const s = getSavedState();
        if (s) {
            const wasRunning = s.active && s.scanned;
            // Stopped FIRST, in storage, before anything is waited for: the
            // search's own loop reads this and must find it already off.
            s.active = false;
            saveState(s);
            const prog = getProgress();
            prog.lastPageCrawled = getCurrentPageNumber();
            saveProgress(prog);
            if (wasRunning) {
                await finalCheck(s);
                saveState(s);
                rememberSearch({ place: s.placeName || '', scanned: s.scanned || 0, added: s.added || 0, tally: s.tally || {},
                                 note: 'You stopped it before the end.', sample: s.sample || '' });
            }
        }
        removeCrawlBanner();
        console.log('[ASL] Search stopped by user.');
        await loadAndDisplayResults();
    }

    // =====================
    // PHASE 2: ACTIVITY CHECK
    // =====================
    function randomDelay(minMs, maxMs) {
        return minMs + Math.floor(Math.random() * (maxMs - minMs));
    }

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    // Any FetLife-hosted image, whatever CDN subdomain it sits on. Older pics
    // are on pic*.cdn.fetlife.com, newer ones on flpics*.cdn.fetlife.com, and
    // og:image tags sometimes point at another host again — so match on the
    // domain, not on a guessed subdomain prefix.
    const FL_IMG_HOST = /https?:\/\/[a-z0-9.-]*fetlife\.com\//i;

    // Convert image URL to base64 data URL via GM_xmlhttpRequest (bypasses CORS).
    // The CDN checks the referrer — a plain GM_xmlhttpRequest sends none and gets
    // a 403, which is why in-page <img> tags load fine but our copies came back
    // empty. Send the same Referer the browser would.
    function fetchImageAsBase64(url, trace) {
        const note = m => { if (trace) trace.push(m); };
        if (!url || url.startsWith('data:')) return Promise.resolve(url);
        // This used to accept any fetlife.com URL, which is not the same
        // question. An <img> with an empty or relative src resolves to the
        // PAGE's own address, and that address passed - so the HTML of the
        // kinksters page was downloaded and saved as somebody's photo. Ask the
        // question that was always meant: is this a member's picture on the
        // picture CDN, and not site furniture?
        if (!isMemberPicture(url)) {
            console.log('[ASL] Not a member picture, skipping:', url.substring(0, 60));
            note('Skipped: not a member picture');
            return Promise.resolve('');
        }
        return new Promise((resolve) => {
            // A download that never answers must not hold the search up
            // for ever: give up on the picture, keep the person.
            setTimeout(() => { note('Download timed out'); resolve(''); }, 25000);
            try {
                gmRequest({
                    method: 'GET',
                    url: url,
                    timeout: 20000,
                    ontimeout: function() { note('Download timed out'); resolve(''); },
                    responseType: 'arraybuffer',
                    headers: {
                        'Referer': 'https://fetlife.com/',
                        'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
                    },
                    onload: function(resp) {
                        const size = resp.response ? resp.response.byteLength : 0;
                        console.log('[ASL] Image fetch status:', resp.status, 'size:', size);
                        note('Download: HTTP ' + resp.status + ', ' + size + ' bytes');
                        if (resp.status !== 200 || !resp.response || size < 100) {
                            resolve('');
                            return;
                        }
                        try {
                            const bytes = new Uint8Array(resp.response);
                            const chunks = [];
                            for (let i = 0; i < bytes.length; i += 8192) {
                                chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + 8192, bytes.length))));
                            }
                            const b64 = 'data:' + sniffImageType(bytes) + ';base64,' + btoa(chunks.join(''));
                            console.log('[ASL] Base64 converted, length:', b64.length);
                            note('Converted to a saved image (' + Math.round(b64.length / 1024) + ' KB)');
                            resolve(b64);
                        } catch(e) {
                            console.error('[ASL] Base64 conversion error:', e);
                            note('Conversion failed: ' + e.message);
                            resolve('');
                        }
                    },
                    onerror: function(e) {
                        console.error('[ASL] GM_xmlhttpRequest image error:', e);
                        note('Download failed (network/blocked)');
                        resolve('');
                    }
                });
            } catch(e) {
                console.error('[ASL] GM_xmlhttpRequest call failed:', e);
                note('Download call failed: ' + e.message);
                resolve('');
            }
        });
    }

    // Label the data: URI correctly — FetLife serves webp and png as well as
    // jpeg, and a wrong label makes the browser refuse to render it.
    function sniffImageType(bytes) {
        if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
        if (bytes[0] === 0x47 && bytes[1] === 0x49) return 'image/gif';
        if (bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42) return 'image/webp';
        return 'image/jpeg';
    }

    // GM_xmlhttpRequest wrapper — bypasses FetLife's service worker
    // EVERY request to fetlife.com goes through here. The delay setting was
    // always meant to be the gap between requests, but it was applied per
    // PROFILE - and a profile that also refreshes its photo costs two or three
    // requests, fired back to back, then waits. That burst is the shape that
    // caused the lockout in the first place (a 1.5-3s gap with three requests
    // per profile). Pacing here makes the rate a property of the script rather
    // than of whichever loop is running, so a profile that costs three
    // requests takes three slots.
    //
    // Picture downloads are deliberately NOT paced or held to the ceilings:
    // they come from FetLife's picture servers, a different host, and the
    // browser is already loading those same pictures to draw the page. They
    // ARE counted, and during a lockout or a rest they are not sent either.
    const PACED_HOST = /^https?:\/\/(www\.)?fetlife\.com\//i;
    const FL_HOST = /^https?:\/\/([a-z0-9-]+\.)*fetlife\.com\//i;
    let nextSlot = 0;
    function requestGap() {
        const el = id => (document.getElementById(id) || {}).value;
        const min = Math.max(GAP_FLOOR_MS, (parseFloat(el('asl-act-min')) || 5) * 1000);
        const max = (parseFloat(el('asl-act-max')) || 9) * 1000;
        return randomDelay(min, Math.max(max, min + 1));
    }
    // One pace for every tab. Each tab used to keep its own, so two FetLife
    // tabs open meant twice the rate either setting said.
    function reserveSlot() {
        const now = Date.now();
        let shared = parseInt(localStorage.getItem(SLOT_KEY) || '0', 10) || 0;
        if (shared > now + 600000) shared = 0;          // a clock that jumped (the slowest setting is two minutes)
        const start = Math.max(now, nextSlot, shared);
        nextSlot = start + requestGap();
        try { localStorage.setItem(SLOT_KEY, String(nextSlot)); } catch (e) { /* full */ }
        return start - now;
    }

    // ---- kept in three places ----------------------------------------------
    // The hold, the list of lockouts and the ledger live in the page's storage,
    // which every tab shares at once - and which "clear site data" wipes, which
    // FetLife's own pages could wipe, and which can refuse a write when full.
    // A brake that forgets it is on is not a brake, so each is also kept in
    // Tampermonkey's own storage, which none of those can reach, and in this
    // tab's memory.
    const kept = {};
    function gmGet(key) {
        try { return typeof GM_getValue === 'function' ? JSON.parse(GM_getValue(key, 'null')) : null; }
        catch (e) { return null; }
    }
    function gmSet(key, val) {
        try { if (typeof GM_setValue === 'function') GM_setValue(key, JSON.stringify(val)); } catch (e) { /* unavailable */ }
    }
    function pageGet(key) {
        try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; }
    }
    function keepRead(key) {
        for (const v of [pageGet(key), gmGet(key), kept[key]]) if (v && typeof v === 'object') return v;
        return null;
    }
    function keepWrite(key, val) {
        kept[key] = val;
        writeJson(key, val);
        gmSet(key, val);
    }

    // ---- the ledger: what was sent, kept across page loads and tabs --------
    // In slices of ten minutes, for three days. [script, crawl, page, image]:
    // what this script sent itself, what the page sent while a search was
    // scrolling it, what the page sent on its own (not this tool's doing, and
    // not counted against the ceilings), and pictures fetched from the
    // picture servers (counted, shown, not held to the ceilings).
    const KINDS = { script: 0, crawl: 1, page: 2, image: 3 };
    const plainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
    function readLedger() {
        let l = pageGet(LEDGER_KEY);
        if (!plainObject(l)) l = {};
        for (const k of Object.keys(l)) if (!Array.isArray(l[k])) delete l[k];
        // Counts only ever go up within a slice, so the highest of the three
        // copies is the truest: the page's storage may have refused a write
        // (full) or been wiped, and a count that cannot be saved there must
        // still be counted.
        for (const other of [gmGet(LEDGER_KEY), kept[LEDGER_KEY]]) {
            if (!plainObject(other)) continue;
            for (const k of Object.keys(other)) {
                if (!Array.isArray(other[k])) continue;
                const a = l[k] || (l[k] = [0, 0, 0, 0]);
                for (let i = 0; i < 4; i++) a[i] = Math.max(a[i] || 0, other[k][i] || 0);
            }
        }
        return l;
    }
    let ledgerMirror = null;
    function ledgerAdd(kind, n) {
        const now = Date.now();
        const l = readLedger();
        const k = Math.floor(now / SLICE_MS);
        const cell = Array.isArray(l[k]) ? l[k] : [0, 0, 0, 0];
        const i = KINDS[kind] != null ? KINDS[kind] : 2;
        cell[i] = (cell[i] || 0) + (n || 1);
        l[k] = cell;
        const oldest = Math.floor((now - 3 * DAY_MS) / SLICE_MS);
        for (const key of Object.keys(l)) if (+key < oldest) delete l[key];
        kept[LEDGER_KEY] = l;
        writeJson(LEDGER_KEY, l);
        // Tampermonkey's copy a few seconds behind, so a busy page is not
        // writing to the extension on every request it makes.
        if (!ledgerMirror) ledgerMirror = setTimeout(() => { ledgerMirror = null; gmSet(LEDGER_KEY, kept[LEDGER_KEY]); }, TEST_HOOKS.mirrorMs || 5000);
    }
    function ledgerKind(ms, i) {
        const from = Math.floor((Date.now() - ms) / SLICE_MS);
        const l = readLedger();
        let n = 0;
        for (const key of Object.keys(l)) if (+key >= from) n += (l[key][i] || 0);
        return n;
    }
    // Requests in the last `ms`. The slice the window starts in is counted
    // whole, so this errs toward counting more, never fewer.
    function ledgerCount(ms, everything) {
        const now = Date.now();
        const from = Math.floor((now - ms) / SLICE_MS);
        const l = readLedger();
        let n = 0;
        for (const key of Object.keys(l)) {
            if (+key < from) continue;
            const c = l[key] || [];
            n += (c[0] || 0) + (c[1] || 0) + (everything ? (c[2] || 0) : 0);
        }
        return n;
    }
    // How long until another request fits under both ceilings; 0 when it does.
    function budgetWaitMs() {
        const now = Date.now();
        const l = readLedger();
        let wait = 0;
        for (const [ms, cap] of [[HOUR_MS, hourCap()], [DAY_MS, dayCap()]]) {
            if (ledgerCount(ms) < cap) continue;
            const from = Math.floor((now - ms) / SLICE_MS);
            const live = Object.keys(l).map(Number).filter(k => k >= from && ((l[k][0] || 0) + (l[k][1] || 0)) > 0);
            if (!live.length) continue;
            // The oldest slice still counted leaves the window at this moment.
            wait = Math.max(wait, (Math.min(...live) + 1) * SLICE_MS + ms - now);
        }
        return Math.max(0, wait);
    }
    const clock = t => new Date(t).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    function budgetText(wait) {
        const hour = ledgerCount(HOUR_MS), day = ledgerCount(DAY_MS);
        return 'Resting until about ' + clock(Date.now() + wait) + ': ' +
            (day >= dayCap() ? day + ' requests in the last day, and ' + dayCap() + ' a day'
                             : hour + ' requests in the last hour, and ' + hourCap() + ' an hour') +
            ' is the most this tool will send. It carries on by itself.' +
            (capLevel() !== 'fast' && !TEST_HOOKS.hourCap ? ' The ceiling can be raised in Settings.' : '');
    }

    // ---- lockouts, and the rest after one ---------------------------------
    // The newest of the three copies, so a hold survives any one of them
    // being wiped, and a release made in one tab is seen by the others.
    function getHold() {
        let best = null;
        for (const h of [pageGet(HOLD_KEY), gmGet(HOLD_KEY), kept[HOLD_KEY]]) {
            if (!plainObject(h) || !(h.until > 0)) continue;
            if (!best || (h.at || 0) > (best.at || 0)) best = h;
        }
        return best;
    }
    function writeHold(h) { h.at = Date.now(); keepWrite(HOLD_KEY, h); }
    // Is sending forbidden right now? `locked` while FetLife's own lockout is
    // still running, as read off its page (nothing overrides that); otherwise
    // the rest after it, or a lockout whose length had to be guessed, or the
    // hour after a refusal - which a person may end early in Settings.
    function holdNow() {
        const h = getHold();
        if (!h) return null;
        const now = Date.now();
        const out = { until: h.until, endsAt: h.endsAt, n: h.n, guessed: !!h.guessed, refused: !!h.refused, why: h.why || '' };
        if (now < h.endsAt && !h.guessed) return Object.assign(out, { locked: true });
        if (now < h.until && !h.released) return Object.assign(out, { locked: false });
        return null;
    }
    function holdText(h) {
        if (h.refused && h.why === 'streak') {
            return 'FetLife refused several requests in a row. From here that cannot be told apart from a lockout, ' +
                'so this tool has stopped and will send nothing until about ' + clock(h.until) + '.';
        }
        if (h.refused) {
            return 'FetLife answered "too many requests". That is the step before a lockout, so this tool has ' +
                'stopped and will send nothing until about ' + clock(h.until) + '.';
        }
        if (h.guessed && Date.now() < h.endsAt) {
            return 'FetLife has locked this account out, and its page could not be read for how long. ' +
                'Assuming the worst: nothing will be sent until about ' + clock(h.until) + '.';
        }
        const which = h.n ? 'lockout number ' + h.n : 'the lockout';
        return h.locked
            ? 'FetLife has locked this account out (' + which + '), until about ' + clock(h.endsAt) +
              '. Nothing is being sent. After it ends this tool rests until about ' + clock(h.until) + ' before it will run again.'
            : 'Resting after ' + which + ' until about ' + clock(h.until) + '. Nothing will be sent before then. ' +
              'Starting again straight after a lockout is how four of them came inside one day, each twice as long as the last.';
    }
    // Read FetLife's lockout page - how long, which number, when it ends - and
    // put the hold in force. Called for every sighting; the same lockout seen
    // again only refines when it ends.
    function noteLockout(text) {
        const now = Date.now();
        try { localStorage.setItem(LOCKOUT_KEY, String(now)); } catch (e) { /* full or blocked: the hold below still stands */ }
        const t = String(text || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ');
        const unit = u => /^min/i.test(u) ? 60000 : /^hour/i.test(u) ? 3600000 : /^day/i.test(u) ? 86400000 :
                          /^week/i.test(u) ? 7 * 86400000 : /^month/i.test(u) ? 30 * 86400000 : 365 * 86400000;
        const amount = v => /^an?$/i.test(v) ? 1 : parseFloat(v);
        const span = '(?:about\\s+|over\\s+|almost\\s+)?(an?|[\\d.]+)\\s+(minute|hour|day|week|month|year)s?';
        const len = t.match(new RegExp('length of lockout\\W*' + span, 'i'));
        const ord = t.match(/\((\d+)(?:st|nd|rd|th) lockout\)/i);
        const rel = t.match(new RegExp('lockout ends\\W*in\\s+' + span, 'i'));
        const abs = t.match(/\(([A-Z][a-z]+ \d{1,2},? \d{4},? \d{1,2}:\d{2}\s*[ap]m)\)/i);
        let lengthMs = len ? amount(len[1]) * unit(len[2]) : 0;
        let n = ord ? parseInt(ord[1], 10) : 0;
        // These wordings are rounded. "about 4 hours" is within half an hour;
        // "1 day" is anything from 24 to 42 hours - which is where the NEXT
        // lockout (32 hours) would land - so days get three quarters of a unit.
        const slack = u => unit(u) * (/^day/i.test(u) ? 0.75 : 0.5);
        // The rest afterwards is as long as the lockout could have been.
        const restFor = len && !/^(min|hour)/i.test(len[2]) ? lengthMs + slack(len[2]) : lengthMs;
        // The printed date is used when it agrees: FetLife prints it in UTC,
        // which is why it can look hours away from the "in about" beside it.
        let endsAt = 0;
        const relMs = rel ? amount(rel[1]) * unit(rel[2]) : 0;
        if (abs) {
            const stamp = abs[1].replace(/\s*([ap]m)$/i, ' $1');
            const tries = [Date.parse(stamp + ' UTC'), Date.parse(stamp)].filter(x => !isNaN(x) && x > now);
            const near = rel ? tries.filter(x => Math.abs(x - (now + relMs)) <= unit(rel[2])) : tries;
            if (near.length) endsAt = Math.max(...near);
        }
        if (!endsAt && rel) endsAt = now + relMs + slack(rel[2]);
        const prior = getHold();
        const same = prior && !prior.refused && ((n && prior.n === n) || (!n && now < prior.endsAt + 3600000));
        const all = keepRead(LOCKOUTS_KEY) || [];
        let guessed = false;
        if (!endsAt) {
            if (same && prior.endsAt > now) { endsAt = prior.endsAt; guessed = !!prior.guessed; }
            // The length is known but not the end: the whole length from now
            // is the longest it can be.
            else if (lengthMs) endsAt = now + lengthMs;
            else {
                // Nothing on the page could be read. Each lockout so far has
                // been twice the one before, so guess long, never short: a day,
                // or double the longest on record. A guess can be ended by hand.
                const longest = Math.max(0, ...all.map(x => x.lengthMs || 0));
                endsAt = now + Math.max(86400000, 2 * longest);
                guessed = true;
            }
        }
        let until = endsAt + Math.max(QUIET_MIN_MS, restFor);
        if (same) {
            // The same lockout looked at again - perhaps through an answer
            // that says less than the page did - never makes the hold shorter.
            n = n || prior.n || 0;
            lengthMs = Math.max(lengthMs, prior.lengthMs || 0);
            until = Math.max(until, prior.until || 0);
        }
        writeHold({ n, lengthMs, endsAt, until, seenAt: now, guessed, released: same ? !!prior.released && now >= endsAt : false });
        disarm();
        const known = all.find(x => !x.refused && ((n && x.n === n) || (!n && Math.abs(x.endsAt - endsAt) < 3600000)));
        if (known) { known.endsAt = endsAt; known.lastSeen = now; }
        else {
            all.push({ n, lengthMs, endsAt, firstSeen: now, lastSeen: now, level: capLevel(),
                       hourBefore: ledgerCount(HOUR_MS), dayBefore: ledgerCount(DAY_MS) });
            lowerCap('lockout');
        }
        keepWrite(LOCKOUTS_KEY, all.slice(-20));
    }
    // FetLife said "too many requests" (HTTP 429) to something - this script's
    // request or the page's own. It used to wait half a minute and carry on.
    // Now it is one strike: an hour of nothing, then a person starts it again.
    function noteRefusal(why) {
        const now = Date.now();
        const cur = holdNow();
        if (cur && cur.until >= now + REFUSAL_REST_MS) return;      // something longer already holds
        writeHold({ n: 0, lengthMs: 0, endsAt: now, until: now + REFUSAL_REST_MS, seenAt: now, released: false, refused: true, why: why || '' });
        disarm();
        const all = keepRead(LOCKOUTS_KEY) || [];
        all.push({ refused: true, why: why || '', n: 0, lengthMs: 0, endsAt: now, firstSeen: now, lastSeen: now, level: capLevel(),
                   hourBefore: ledgerCount(HOUR_MS), dayBefore: ledgerCount(DAY_MS) });
        lowerCap('refused');
        keepWrite(LOCKOUTS_KEY, all.slice(-20));
        setStatus(holdText(holdNow()));
        renderBrake();
    }
    // The one thing a person may do about the rest: end it early, once
    // FetLife's own lockout is over. Deliberate, and in Settings, not a
    // question asked on every start that gets answered without reading.
    function releaseHold() {
        const h = getHold();
        const now = holdNow();
        if (!h || !now) return;
        if (now.locked) { alert('FetLife\'s lockout is still running. Nothing can end that early.'); return; }
        if (!confirm('End the rest early?\n\nThe rest exists because starting again straight after a lockout has brought ' +
                     'the next one within hours, and each is twice as long as the last. This tool will run again as soon as you press OK.')) return;
        h.released = true;
        writeHold(h);
        renderBrake();
    }
    function brakeLines() {
        const lines = [];
        lines.push('Sent to FetLife by this tool: ' + ledgerCount(HOUR_MS) + ' in the last hour (it stops at ' + hourCap() +
            '), ' + ledgerCount(DAY_MS) + ' in the last day (it stops at ' + dayCap() + ').');
        lines.push('Ceiling: ' + CAP_LEVELS[capLevel()].name + '.');
        let note = null;
        try { note = JSON.parse(localStorage.getItem(CAP_NOTE_KEY) || 'null'); } catch (e) {}
        if (plainObject(note) && CAP_LEVELS[note.from] && CAP_LEVELS[note.to]) {
            lines.push('The ceiling was lowered from ' + CAP_LEVELS[note.from].name + ' to ' + CAP_LEVELS[note.to].name + ' on ' + clock(note.at) +
                ', because FetLife ' + (note.why === 'lockout' ? 'locked the account out' : 'refused a request') + '.');
        }
        const others = ledgerCount(DAY_MS, true) - ledgerCount(DAY_MS);
        if (others) lines.push('FetLife\'s own pages sent ' + others + ' more in the last day while you browsed.');
        const h = holdNow();
        if (h) lines.push(holdText(h));
        const pics = ledgerKind(DAY_MS, 3);
        if (pics) lines.push('Pictures fetched from FetLife\'s picture servers in the last day: ' + pics + ' (counted here, not against the ceilings).');
        const blind = parseInt(localStorage.getItem(BLIND_KEY) || '0', 10) || 0;
        if (blind) lines.push('The request meter saw nothing on ' + blind + ' loads of a list; each was counted as one request anyway.');
        for (const x of (keepRead(LOCKOUTS_KEY) || []).slice(-6)) {
            lines.push((x.refused ? (x.why === 'streak' ? 'Refused (several in a row)' : 'Refused ("too many requests")') : 'Lockout') + (x.n ? ' ' + x.n : '') + (x.lengthMs ? ', ' + Math.round(x.lengthMs / 360000) / 10 + ' hours' : '') +
                ', first seen ' + clock(x.firstSeen) + '. This tool had sent ' + x.hourBefore + ' in the hour before it and ' +
                x.dayBefore + ' in the day before' + (CAP_LEVELS[x.level] ? ', with the ceiling on ' + CAP_LEVELS[x.level].name : '') + '.');
        }
        return lines;
    }
    function renderBrake() {
        const box = document.getElementById('asl-brake');
        if (!box) return;
        const h = holdNow();
        box.style.color = h ? '#d96' : '#9ab';
        box.textContent = brakeLines().join('\n');
        const btn = document.getElementById('asl-brake-release');
        if (btn) btn.style.display = (h && !h.locked) ? 'block' : 'none';
        const lvl = document.getElementById('asl-cap-level');
        if (lvl && document.activeElement !== lvl && lvl.value !== capLevel()) lvl.value = capLevel();
    }
    // THE REQUEST METER. A "load" is this script's idea; a request is what
    // FetLife counts. Every request to fetlife.com is logged here - the page's
    // own (its list loading more people) through the browser's resource
    // timings, and this script's through gmRequest - so the pace can be held
    // to what was actually sent, and a screenshot can show the real number.
    const reqLog = [];
    let reqTotal = 0;
    let refusalCount = 0;
    let lastRefusalAt = 0;
    function noteRequest(status) {
        const now = Date.now();
        reqTotal++;
        reqLog.push(now);
        while (reqLog.length && reqLog[0] < now - 600000) reqLog.shift();
        if (status === 429 || status === 503 || status === 403) { refusalCount++; lastRefusalAt = now; }
        if (status === 429) noteRefusal();
    }
    function requestsInLast(ms) {
        const since = Date.now() - ms;
        let n = 0;
        for (let i = reqLog.length - 1; i >= 0 && reqLog[i] >= since; i--) n++;
        return n;
    }
    // THE ADDRESS BOOK. FetLife's list only loads more people while Chrome is
    // drawing the page, so a minimized or covered window stops a search. The
    // way round that is to ask for the list directly - which needs the address
    // the list itself asks, and nobody outside a signed-in browser can see it.
    // So this writes down the KINDS of request the page makes (numbers in the
    // path flattened, the names of the query fields, one example, how big the
    // answer was) for the Settings tab to show. It only listens: it sends
    // nothing, and it changes nothing about the page.
    // What is written down is meant to be pasted into a chat, so it must not
    // carry anybody's name. A profile's own requests have the nickname as the
    // first part of the address (/SomeName/activity), so a first part that is
    // not one of the site's own route words is replaced, as is any part that
    // is a nickname in the library or follows /users/. Query VALUES are kept
    // only when they are numbers or true/false; anything else is described by
    // its length. The earlier list (v9.19.1) did none of this and is dropped.
    const SHAPES_KEY = 'asl_request_shapes2';
    try { localStorage.removeItem('asl_request_shapes'); } catch (e) { /* off */ }
    const ROUTE_WORDS = new Set(('p places api graphql gql v1 v2 v3 v4 ajax xhr rpc internal search autocomplete ' +
        'kinksters conversations inbox messages notifications home feed stories explore groups events fetishes ' +
        'pictures videos posts writings users members relations follows followers following friends counts ' +
        'presence cable polling heartbeat settings account session sessions login assets packs static locked ' +
        'support help ads stats metrics telemetry log logs track tracking beacon collect').split(' '));
    function safePath(pathname) {
        const segs = String(pathname || '').split('/');
        return segs.map((seg, i) => {
            if (!seg) return seg;
            const low = seg.toLowerCase();
            if (i === 1 && !ROUTE_WORDS.has(low.replace(/\.(json|js|html)$/, ''))) return '(name)';
            if (i > 1 && /^(users?|members?|profiles?)$/.test(segs[i - 1].toLowerCase()) && !/^\d+$/.test(seg)) return '(name)';
            if (inLibrary(seg)) return '(name)';
            return seg.replace(/\d+/g, '#');
        }).join('/');
    }
    const SHAPES_MAX = 60;
    let shapes = null;
    let shapesTimer = 0;
    // Several tabs write this one list. Unless this tab has something not yet
    // saved, it reads the saved copy afresh, so one tab's stale copy cannot
    // overwrite what another has added.
    function getShapes() {
        if (!shapes || !shapesTimer) {
            try { shapes = JSON.parse(localStorage.getItem(SHAPES_KEY) || '{}') || {}; }
            catch (e) { shapes = {}; }
        }
        return shapes;
    }
    function saveShapes() {
        try { localStorage.setItem(SHAPES_KEY, JSON.stringify(shapes || {})); } catch (e) { /* full: keep in memory */ }
        shapesTimer = 0;
    }
    function shapeOf(url) {
        try {
            const u = new URL(url);
            const keys = [...new Set([...u.searchParams.keys()].map(k => k.replace(/\d+/g, '#')))].sort();
            return safePath(u.pathname) + (keys.length ? '?' + keys.join('&') : '');
        } catch (e) { return ''; }
    }
    // An example shows which fields carry a number (a page, a count) and which
    // carry text - but never the text itself.
    function exampleOf(url) {
        try {
            const u = new URL(url);
            const bits = [];
            u.searchParams.forEach((v, k) => {
                if (!/^(-?[\d.,:]+|true|false|null)$/i.test(v)) v = v ? '(text, ' + v.length + ' characters)' : '';
                bits.push(k + '=' + v);
            });
            return safePath(u.pathname) + (bits.length ? '?' + bits.join('&') : '');
        } catch (e) { return ''; }
    }
    function noteShape(entry) {
        const key = shapeOf(entry.name || '');
        if (!key) return;
        const all = getShapes();
        let rec = all[key];
        if (!rec) {
            const keys = Object.keys(all);
            if (keys.length >= SHAPES_MAX) {
                // Full: the rarest, then the stalest, makes room.
                keys.sort((a, b) => (all[a].n - all[b].n) || (all[a].last - all[b].last));
                delete all[keys[0]];
            }
            rec = all[key] = { n: 0, first: Date.now() };
        }
        rec.n++;
        rec.last = Date.now();
        rec.via = entry.initiatorType === 'fetch' ? 'fetch' : 'xhr';
        rec.status = entry.responseStatus || 0;
        rec.bytes = Math.round(entry.decodedBodySize || entry.encodedBodySize || 0);
        rec.ex = exampleOf(entry.name);
        rec.on = safePath(location.pathname);
        if (!shapesTimer) shapesTimer = setTimeout(saveShapes, 1500);
    }
    function shapesReport() {
        const all = getShapes();
        const keys = Object.keys(all).sort((a, b) => all[b].n - all[a].n);
        const lines = ['ASL request list, v' + ((typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '?') + ', ' + keys.length + ' kind' + (keys.length === 1 ? '' : 's') + ' of request'];
        for (const k of keys) {
            const r = all[k];
            lines.push(r.n + 'x  ' + k);
            lines.push('    example: ' + r.ex);
            lines.push('    ' + r.via + ', answer ' + (r.status || '?') + ', ' + r.bytes + ' bytes, seen on ' + r.on);
        }
        lines.push('', 'Requests, lockouts and rests');
        brakeLines().forEach(l => lines.push(l));
        if (lastSearchText()) lines.push('', lastSearchText());
        lines.push('', 'Follows and messages');
        watchSummary(false).forEach(l => lines.push(l));
        return lines.join('\n');
    }
    function renderShapes() {
        const box = document.getElementById('asl-shapes');
        if (!box) return;
        const all = getShapes();
        const keys = Object.keys(all).sort((a, b) => all[b].n - all[a].n);
        const btn = document.getElementById('asl-shapes-copy');
        if (btn) btn.style.display = 'block';
        if (!keys.length) {
            box.textContent = 'Nothing noted yet. This fills in by itself while a search runs.';
            return;
        }
        box.textContent = keys.length + ' kind' + (keys.length === 1 ? '' : 's') + ' of request noted:\n' +
            keys.slice(0, 8).map(k => all[k].n + 'x  ' + k).join('\n') +
            (keys.length > 8 ? '\n...and ' + (keys.length - 8) + ' more (the copy has them all)' : '');
    }
    async function copyShapes() {
        let text = shapesReport();
        try { text += '\n\nSearch history\n' + (await historyLines(true)).join('\n'); } catch (e) { /* the rest is still worth copying */ }
        const say = msg => { const b = document.getElementById('asl-shapes-copy'); if (b) { b.textContent = msg; setTimeout(() => { b.textContent = 'Copy this list'; }, 4000); } };
        try {
            await navigator.clipboard.writeText(text);
            say('Copied - paste it into the chat');
        } catch (e) {
            // No clipboard permission: fall back to a selected text box.
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.cssText = 'position:fixed;left:-9999px;top:0';
            document.body.appendChild(ta);
            ta.select();
            let done = false;
            try { done = document.execCommand('copy'); } catch (e2) { /* refused */ }
            ta.remove();
            say(done ? 'Copied - paste it into the chat' : 'Could not copy - send a screenshot of this instead');
        }
    }


    // =====================
    // WHO I FOLLOWED AND WROTE TO - NOTICED, NEVER CLICKED
    // =====================
    // A mark that has to be clicked does not get clicked. This script is on
    // every FetLife page the user opens, so it reads what they did off the page
    // they did it on: a profile whose button says Following, a conversation
    // that exists, a message that was just sent. It only READS pages the user
    // opened themselves - it asks FetLife for nothing, so it cannot add to a
    // lockout. Everything here goes by the WORDS on a control rather than its
    // markup, because the markup cannot be seen from outside a signed-in
    // browser; what it could not read is counted for the Settings tab.
    const WATCH_KEY = 'asl_watch_log';
    const CONTACT_PING_KEY = 'asl_contact_ping';
    const SEND_KEY = 'asl_send_mark';
    const ME_KEY = 'asl_me';
    const WATCH_MS = TEST_HOOKS.watchMs || 2000;
    let nickIndex = null;
    let nickIndexAt = 0;
    async function loadNickIndex() {
        if (nickIndex && Date.now() - nickIndexAt < 60000) return;
        const keys = await dbGetNicknames();
        nickIndex = new Map([...keys].map(k => [String(k).toLowerCase(), k]));
        nickIndexAt = Date.now();
    }
    const inLibrary = name => (nickIndex && name && nickIndex.get(String(name).toLowerCase())) || null;
    function bumpWatch(change) {
        const w = readJson(WATCH_KEY, {});
        change(w);
        writeJson(WATCH_KEY, w);
    }
    const countWatch = key => bumpWatch(w => { w[key] = (w[key] || 0) + 1; });

    // Record that somebody is (or is no longer) followed, or has been written
    // to. Returns the changed record, or null when there was nothing to change.
    async function noteContact(nickname, field, on, via) {
        const rec = await dbPatchResult(nickname, r => {
            const upgrade = on && field === 'messaged' && via === 'sent' && r.messagedVia === 'inbox';
            if ((on ? !!r[field] : !r[field]) && !upgrade) return false;
            r[field] = on ? new Date().toISOString() : null;
            if (on) r[field + 'Via'] = via; else delete r[field + 'Via'];
        });
        if (!rec) return null;
        bumpWatch(w => {
            const key = field === 'followed' ? (on ? 'follows' : 'unfollows') : 'messages';
            w[key] = (w[key] || 0) + 1;
            const what = field === 'followed' ? (on ? 'following' : 'no longer following')
                       : via === 'sent' ? 'wrote to' : 'in your inbox:';
            w.last = [{ t: Date.now(), nick: nickname, what }].concat(w.last || []).slice(0, 5);
        });
        // Another tab may be showing this person's card. Tell it.
        try { localStorage.setItem(CONTACT_PING_KEY, JSON.stringify({ nick: nickname, t: Date.now() })); } catch (e) { /* full */ }
        redrawCards(rec);
        renderWatch();
        return rec;
    }

    function controlLabel(el) {
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        return String(text || el.getAttribute('aria-label') || el.getAttribute('title') || el.value || '')
            .replace(/\s+/g, ' ').trim();
    }
    // 'yes' for a control that says this person is followed, 'no' for one that
    // offers to follow them, null for anything else. The nickname may trail.
    function followWord(label, nick) {
        if (!label || label.length > 60) return null;
        let t = label.toLowerCase().replace(/^[^a-z]+/, '');
        const tail = nick ? String(nick).toLowerCase() : '';
        if (tail && (t.endsWith(' ' + tail) || t.endsWith(' @' + tail))) t = t.slice(0, t.lastIndexOf(' ')).trim();
        if (t === 'following' || t === 'unfollow' || t === 'followed') return 'yes';
        if (t === 'follow' || t === 'follow back') return 'no';
        return null;
    }
    const CONTROLS = 'button, a, [role="button"], input[type="submit"], input[type="button"]';
    // A link that GOES somewhere is not a follow switch: "Following 212" and a
    // feed's "Following" tab are both links. A switch is a button, or a link
    // with no destination, or one whose destination is the follow action.
    function isSwitch(el) {
        if (el.closest('#asl, #asl-crawl-banner')) return false;
        if (el.tagName !== 'A') return true;
        const href = (el.getAttribute('href') || '').trim();
        if (!href || href.charAt(0) === '#' || /^javascript:/i.test(href)) return true;
        return /\/(un)?follows?\/?(\?|$)/i.test(href);
    }
    // "Following" beside "Followers" is a pair of tabs, not a switch - even
    // when the tabs are buttons rather than links. Only another control of
    // the same kind counts: a "Followers 9" LINK next to the real button is
    // an ordinary profile, and must not hide the button.
    function isTabPair(el) {
        const box = el.parentElement && el.parentElement.children.length === 1
            ? el.parentElement.parentElement : el.parentElement;   // each tab may sit in its own <li>
        if (!box) return false;
        for (const other of box.querySelectorAll(CONTROLS)) {
            if (other === el || other.tagName !== el.tagName || !isSwitch(other)) continue;
            if (/^followers?\b/i.test(controlLabel(other))) return true;
        }
        return false;
    }
    function readFollow(root, nick, insideCard) {
        for (const el of root.querySelectorAll(CONTROLS)) {
            if (!isSwitch(el)) continue;
            if (!insideCard && el.closest('[data-member-card]')) continue;
            const word = followWord(controlLabel(el), nick);
            if (!word || isTabPair(el)) continue;
            return word;
        }
        return null;
    }
    // What the controls on a page are called, for a profile whose follow
    // button could not be found. Control names only - nothing anybody wrote.
    function controlNames(nick) {
        const out = [];
        for (const el of document.querySelectorAll(CONTROLS)) {
            if (el.closest('#asl, #asl-crawl-banner, [data-member-card]')) continue;
            let t = controlLabel(el);
            if (!t || t.length > 28) continue;
            if (el.tagName === 'A' && !/follow|friend|message/i.test(t)) continue;
            if (nick) t = t.split(nick).join('NICK');
            t = el.tagName.toLowerCase() + ':' + t;
            if (!out.includes(t)) out.push(t);
            if (out.length >= 30) break;
        }
        return out;
    }

    // The nickname a link points at, if it points at a profile.
    function nickOfLink(a) {
        try {
            const u = new URL(a.href, location.href);
            if (!/(^|\.)fetlife\.com$/i.test(u.hostname)) return null;
            const m = u.pathname.match(/^\/([A-Za-z0-9_-]+)\/?$/);
            return m ? inLibrary(m[1]) : null;
        } catch (e) { return null; }
    }
    // Everybody from the library that this page points at or pictures.
    function libraryPeopleOn(root) {
        const found = new Set();
        root.querySelectorAll('a[href]').forEach(a => {
            if (a.closest('#asl, #asl-crawl-banner')) return;
            const n = nickOfLink(a);
            if (n) found.add(n);
        });
        root.querySelectorAll('img[alt], img[title]').forEach(img => {
            if (img.closest('#asl, #asl-crawl-banner')) return;
            const n = inLibrary((img.getAttribute('alt') || img.getAttribute('title') || '').trim().replace(/^@/, ''));
            if (n) found.add(n);
        });
        root.querySelectorAll('[data-member-card]').forEach(c => {
            const n = inLibrary(c.getAttribute('data-member-card'));
            if (n) found.add(n);
        });
        return found;
    }
    // An inbox row is a link to a conversation with the other person's name as
    // plain text. The name is the first thing in the row that is one bare word.
    function namesInConversationRows() {
        const found = new Set();
        document.querySelectorAll('a[href*="/conversations/"]').forEach(a => {
            if (a.closest('#asl, #asl-crawl-banner')) return;
            for (const el of a.querySelectorAll('*')) {
                if (el.children.length) continue;
                const t = (el.textContent || '').trim().replace(/^@/, '');
                if (!/^[A-Za-z0-9_-]{3,30}$/.test(t)) continue;
                const n = inLibrary(t);
                if (n) found.add(n);
                break;
            }
        });
        return found;
    }

    // The signed-in member's own nickname, learnt from the site header (their
    // picture there links to their profile). Only needed to recognise their
    // own Following list; nothing breaks without it.
    function learnMe() {
        const known = localStorage.getItem(ME_KEY);
        if (known) return known;
        for (const scope of document.querySelectorAll('header, nav, [role="banner"]')) {
            for (const img of scope.querySelectorAll('img[src*="cdn.fetlife.com"]')) {
                const a = img.closest('a[href]');
                if (!a) continue;
                try {
                    const m = new URL(a.href, location.href).pathname.match(/^\/([A-Za-z0-9_-]+)\/?$/);
                    // A header picture that links to a page of the site,
                    // not to a profile, names nobody.
                    if (m && !ROUTE_WORDS.has(m[1].toLowerCase())) { localStorage.setItem(ME_KEY, m[1]); return m[1]; }
                } catch (e) { /* not a link */ }
            }
        }
        return '';
    }

    const watchOnce = new Set();          // things counted once per page load
    const once = key => { if (watchOnce.has(key)) return false; watchOnce.add(key); return true; };
    const followReads = new Map();        // nickname -> the last answer read
    let profileKey = '';
    let profileSince = 0;
    async function watchProfile() {
        const m = location.pathname.match(/^\/([A-Za-z0-9_-]+)\/?$/);
        const nick = m && inLibrary(m[1]);
        if (!nick) return;
        if (profileKey !== nick) { profileKey = nick; profileSince = Date.now(); }
        if (once('seen:' + nick)) countWatch('profileSeen');
        const state = readFollow(document, nick, false);
        if (!state) {
            // Give a slow page time to draw before calling it unreadable.
            if (Date.now() - profileSince > (TEST_HOOKS.watchGiveUpMs || 8000) && once('miss:' + nick)) {
                bumpWatch(w => { w.profileMiss = (w.profileMiss || 0) + 1; w.profileControls = controlNames(nick); });
                renderWatch();
            }
            return;
        }
        if (once('read:' + nick)) countWatch('profileRead');
        // "Following" is believed at once. "Follow" has to be read twice
        // running: a button can say Follow for a moment before the page has
        // filled in, and one glance must not un-follow somebody in the record.
        const before = followReads.get(nick);
        followReads.set(nick, state);
        if (state === 'yes') await noteContact(nick, 'followed', true, 'profile');
        else if (before === 'no') await noteContact(nick, 'followed', false, 'profile');
    }

    // Lists of people: a card whose own button says Following.
    const cardTries = new WeakMap();
    async function watchCards() {
        for (const card of memberCards()) {
            const tries = cardTries.get(card) || 0;
            if (tries >= 3) continue;
            const nick = inLibrary(card.getAttribute('data-member-card'));
            if (!nick) continue;
            cardTries.set(card, tries + 1);
            const state = readFollow(card, nick, true);
            if (!state) continue;
            cardTries.set(card, 3);
            if (once('cardctl')) countWatch('cardControls');
            if (state === 'yes') await noteContact(nick, 'followed', true, 'list');
        }
    }

    // The signed-in member's own Following list: everybody on it is followed.
    async function watchFollowingList() {
        const m = location.pathname.match(/^\/([A-Za-z0-9_-]+)\/following\/?$/i);
        if (!m) return;
        const me = learnMe();
        if (!me) { if (once('following-unknown')) countWatch('followingListUnknown'); return; }
        if (me.toLowerCase() !== m[1].toLowerCase()) return;
        if (once('following-list')) countWatch('followingListSeen');
        for (const nick of libraryPeopleOn(document)) await noteContact(nick, 'followed', true, 'list');
    }

    function conversationKind() {
        const p = location.pathname;
        if (/^\/inbox(\/|$)/i.test(p) || /^\/conversations\/?$/i.test(p)) return 'inbox';
        const m = p.match(/^\/conversations\/([^\/]+)/i);
        if (!m) return null;
        return m[1].toLowerCase() === 'new' ? 'new' : 'conversation';
    }
    // A press of Send is remembered for a minute, across the page change that
    // follows it, so the conversation it lands on can be dated as a message
    // rather than as something merely seen in the inbox.
    function noteSendPressed() {
        const kind = conversationKind();
        if (kind !== 'new' && kind !== 'conversation') return;
        let to = '';
        try { to = new URLSearchParams(location.search).get('with') || ''; } catch (e) { /* no query */ }
        try { sessionStorage.setItem(SEND_KEY, JSON.stringify({ t: Date.now(), to, from: location.pathname })); } catch (e) { /* off */ }
    }
    function recentSend() {
        try {
            const mark = JSON.parse(sessionStorage.getItem(SEND_KEY) || 'null');
            return mark && Date.now() - mark.t < 60000 ? mark : null;
        } catch (e) { return null; }
    }
    async function watchConversations() {
        const kind = conversationKind();
        if (!kind || kind === 'new') return;
        if (once('conv:' + location.pathname)) countWatch(kind === 'inbox' ? 'inboxSeen' : 'conversationSeen');
        const people = libraryPeopleOn(document);
        namesInConversationRows().forEach(n => people.add(n));
        if (people.size && once('convhit:' + location.pathname)) countWatch('conversationMatched');
        // Who a just-pressed Send went to: the person named in the address of
        // a new message, or the only library member this conversation shows.
        const send = kind === 'conversation' ? recentSend() : null;
        let sentTo = null;
        if (send) {
            sentTo = inLibrary(send.to) || (people.size === 1 ? [...people][0] : null);
            if (sentTo) { people.add(sentTo); try { sessionStorage.removeItem(SEND_KEY); } catch (e) { /* off */ } }
        }
        for (const nick of people) await noteContact(nick, 'messaged', true, nick === sentTo ? 'sent' : 'inbox');
    }

    let watchBusy = false;
    async function watchTick() {
        // The lockout page can arrive after this script started (FetLife swaps
        // pages without reloading). Whenever it is seen, stand down.
        if (lockedOutPage()) { if (!stoodDown) { standDownForLockout(); loadAndDisplayResults(); } return; }
        if (watchBusy) return;
        watchBusy = true;
        try {
            await loadNickIndex();
            if (!nickIndex.size) return;
            learnMe();
            await watchProfile();
            await watchCards();
            await watchFollowingList();
            await watchConversations();
        } catch (e) { console.error('[ASL] watch:', e); }
        finally { watchBusy = false; }
    }
    function startWatching() {
        setInterval(watchTick, WATCH_MS);
        setTimeout(watchTick, 400);
        // A press on a follow switch or on Send: look again shortly after, so
        // the record changes while the person is still looking at the page.
        document.addEventListener('click', e => {
            const el = e.target && e.target.closest ? e.target.closest(CONTROLS) : null;
            if (!el || el.closest('#asl, #asl-crawl-banner')) return;
            const label = controlLabel(el);
            if (/^(send|send message|send reply|reply)$/i.test(label)) noteSendPressed();
            if (!/follow/i.test(label)) return;
            const card = el.closest('[data-member-card]');
            setTimeout(async () => {
                try {
                    await loadNickIndex();
                    const nick = card && inLibrary(card.getAttribute('data-member-card'));
                    if (nick) {
                        const state = readFollow(card, nick, true);
                        if (state) await noteContact(nick, 'followed', state === 'yes', 'list');
                    } else {
                        // On a profile a press is deliberate, so one reading of
                        // "Follow" after it is enough to believe an unfollow.
                        const m = location.pathname.match(/^\/([A-Za-z0-9_-]+)\/?$/);
                        const who = m && inLibrary(m[1]);
                        if (who && readFollow(document, who, false) === 'no') followReads.set(who, 'no');
                        await watchTick();
                    }
                } catch (err) { console.error('[ASL] follow click:', err); }
            }, TEST_HOOKS.watchClickMs || 1500);
        }, true);
        document.addEventListener('submit', noteSendPressed, true);
        document.addEventListener('keydown', e => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) noteSendPressed();
        }, true);
        window.addEventListener('storage', e => {
            if (e.key !== CONTACT_PING_KEY || !e.newValue) return;
            try {
                const ping = JSON.parse(e.newValue);
                dbGetResult(ping.nick).then(rec => { if (rec) redrawCards(rec); renderWatch(); });
            } catch (err) { /* not ours */ }
        });
    }

    function watchSummary(withNames) {
        const w = readJson(WATCH_KEY, {});
        const n = k => w[k] || 0;
        const lines = [];
        lines.push('Noticed so far: ' + n('follows') + ' follow' + (n('follows') === 1 ? '' : 's') +
            (n('unfollows') ? ', ' + n('unfollows') + ' unfollowed' : '') + ', ' +
            n('messages') + ' conversation' + (n('messages') === 1 ? '' : 's') + '.');
        if (withNames && w.last && w.last.length) {
            const l = w.last[0];
            lines.push('Latest: ' + l.what + ' ' + l.nick + ', ' +
                new Date(l.t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
        }
        if (n('profileSeen')) {
            lines.push('Profiles from your library opened: ' + n('profileSeen') + '. Follow button read on ' + n('profileRead') +
                (n('profileMiss') ? ', NOT found on ' + n('profileMiss') : '') + '.');
        }
        if (n('conversationSeen') || n('inboxSeen')) {
            lines.push('Inbox opened ' + n('inboxSeen') + ' time' + (n('inboxSeen') === 1 ? '' : 's') + ', conversations ' +
                n('conversationSeen') + '; someone from your library recognised on ' + n('conversationMatched') + '.');
        }
        if (n('followingListSeen')) lines.push('Your own Following list was read ' + n('followingListSeen') + ' time' + (n('followingListSeen') === 1 ? '' : 's') + '.');
        if (n('followingListUnknown')) lines.push('A Following list was opened but could not be told to be yours (' + n('followingListUnknown') + ' time' + (n('followingListUnknown') === 1 ? '' : 's') + ').');
        if (!withNames) {
            lines.push('Own nickname known: ' + (localStorage.getItem(ME_KEY) ? 'yes' : 'no') +
                '. Follow buttons seen on list cards: ' + (n('cardControls') ? 'yes' : 'no') + '.');
            if (w.profileControls) lines.push('Controls on the last unread profile: ' + w.profileControls.join(' | '));
        }
        return lines;
    }
    function renderWatch() {
        const box = document.getElementById('asl-watch');
        if (!box) return;
        const w = readJson(WATCH_KEY, {});
        const lines = watchSummary(true);
        if (!Object.keys(w).length) {
            box.style.color = '#9ab';
            box.textContent = 'Nothing noticed yet. Open a profile from your library, or your inbox, and this fills in.';
            return;
        }
        const trouble = (w.profileMiss || 0) > 0 && !(w.profileRead || 0);
        if (trouble) lines.push('The Follow button could not be read on any profile. Press "Copy this list" below and send it to Claude.');
        box.style.color = trouble ? '#d96' : '#9ab';
        box.textContent = lines.join('\n');
        const btn = document.getElementById('asl-shapes-copy');
        if (btn) btn.style.display = 'block';
    }

    function watchRequests() {
        try {
            // A page this script opened itself (a search turning a page, a run
            // moving to the next place) has asked FetLife for its first people
            // before this script starts: `buffered` hands those over, and they
            // are the search's doing as well.
            const arrived = getSavedState(), arrivedQ = getQueue();
            let firstLot = !!((arrived && arrived.active) || (arrivedQ && arrivedQ.active));
            new PerformanceObserver(list => {
                let seen = 0;
                for (const e of list.getEntries()) {
                    if (e.initiatorType !== 'fetch' && e.initiatorType !== 'xmlhttprequest') continue;
                    if (!PACED_HOST.test(e.name || '')) continue;
                    noteRequest(e.responseStatus || 0);
                    noteShape(e);
                    seen++;
                }
                // While a search is scrolling the page, what the page asks for
                // is the search's doing.
                const searching = crawlRunning || firstLot;
                firstLot = false;
                if (seen && searching) crawlSeen += seen;
                if (seen) ledgerAdd(searching ? 'crawl' : 'page', seen);
            }).observe({ type: 'resource', buffered: true });
            window.addEventListener('pagehide', () => { if (shapesTimer) { clearTimeout(shapesTimer); saveShapes(); } });
        } catch (e) { console.warn('[ASL] request meter unavailable:', e); }
    }

    // FetLife's lockout page. Once it is showing, the only safe thing this
    // script can do is nothing: every further request lengthens the next one.
    function lockedOutPage() {
        if (/\/locked(\/|$)/.test(window.location.pathname)) return true;
        const head = (document.title || '') + ' ' +
            [...document.querySelectorAll('h1, h2, h3')].slice(0, 6).map(h => h.textContent).join(' ');
        return /temporarily locked out/i.test(head);
    }
    // Stop every job this tab has, and leave nothing set to resume.
    function stopEverything() {
        if (window._aslNavTimer) { clearTimeout(window._aslNavTimer); window._aslNavTimer = null; }
        activityCheckAbort = true;
        photoQueue.length = 0;
        photoQueued.clear();
        const s = getSavedState();
        if (s && s.active) { s.active = false; saveState(s); }
        const q = getQueue();
        if (q && q.active) { q.active = false; saveQueue(q); }
    }
    let stoodDown = false;     // FetLife's page is read once per page load
    function standDownForLockout() {
        stoodDown = true;
        // Only ever called with the lockout page on screen: read it.
        if (lockedOutPage()) noteLockout(document.body ? (document.body.innerText || document.body.textContent) : '');
        stopEverything();
        const h = holdNow();
        const msg = h ? holdText(h) : 'FetLife has locked the account out, so everything has been stopped. Nothing more will be sent.';
        endBanner(msg, '#a33');
        setStatus(msg);
        renderBrake();
    }
    // Every page change this script makes for itself. Opening a page is a
    // request to FetLife like any other - and until 9.21.1 none of them were
    // counted, held to a ceiling or paced, so a run through the places was a
    // page every three seconds that the brake never saw. Now: refused during
    // a hold, made to wait for room under the ceilings, given a slot in the
    // pace every tab shares, and counted. No url means reload this page.
    // `still` is asked again at the last moment: is this still wanted?
    function goTo(url, still) {
        const blocked = () => {
            const h = holdNow();
            if (!h && !lockedOutPage()) return false;
            if (lockedOutPage() && !stoodDown) { standDownForLockout(); return true; }
            stopEverything();
            const msg = h ? holdText(h) : 'FetLife has locked the account out, so everything has been stopped.';
            endBanner(msg, '#a33');
            setStatus(msg);
            return true;
        };
        if (blocked()) return false;
        if (still && !still()) return false;
        const rest = budgetWaitMs();
        if (rest > 0) {
            const text = budgetText(rest);
            setStatus(text);
            setBannerText(text);
            window._aslNavTimer = setTimeout(() => goTo(url, still), Math.min(rest, TEST_HOOKS.budgetPollMs || 60000));
            return true;
        }
        const leave = () => {
            if (blocked()) return;
            if (still && !still()) return;
            // The page that opens picks the work up only if it was running
            // moments ago: say that it was.
            const s = getSavedState(), q = getQueue();
            if (s && s.active) saveState(s);
            if (q && q.active) saveQueue(q);
            ledgerAdd('crawl', 1);
            try { localStorage.setItem(SENT_KEY, String(Date.now())); } catch (e) { /* full */ }
            if (url) window.location.href = url; else window.location.reload();
        };
        const wait = reserveSlot();
        if (wait) window._aslNavTimer = setTimeout(leave, wait);
        else leave();
        return true;
    }
    // Asked before anything starts. During a lockout, or the rest after one,
    // the answer is no - said in words, not offered as a question. (It used to
    // be "Start anyway?", only for three hours, counted from the last time the
    // lockout page was LOOKED at rather than from when the lockout ended.)
    function okAfterLockout() {
        const h = holdNow();
        if (!h) return true;
        const msg = holdText(h);
        setStatus(msg);
        alert(msg + (h.locked ? '' : '\n\nSettings has a button to end this early, if you decide to.'));
        return false;
    }

    // EVERY request this script sends to fetlife.com goes through here, and
    // this is where the brake bites, so no caller can forget it:
    //  - during a lockout or the rest after one, the request is NOT SENT and
    //    is answered the way FetLife's lockout page would be, so every caller
    //    stops exactly as it does for a real one;
    //  - over the hourly or daily ceiling, it waits until it fits;
    //  - otherwise it takes the next slot in the pace all tabs share.
    function gmRequest(opts) {
        const url = (opts && opts.url) || '';
        if (!FL_HOST.test(url)) { GM_xmlhttpRequest(opts); return; }
        const refuse = () => setTimeout(() => {
            if (opts.onload) opts.onload({ status: 0, responseText: '', finalUrl: 'https://fetlife.com/locked', held: true });
        }, 0);
        if (holdNow()) { refuse(); return; }
        if (!PACED_HOST.test(url)) {
            // A picture, from the picture servers: counted, not paced.
            ledgerAdd('image', 1);
            GM_xmlhttpRequest(opts);
            return;
        }
        const rest = budgetWaitMs();
        if (rest > 0) {
            setStatus(budgetText(rest));
            setTimeout(() => gmRequest(opts), Math.min(rest, TEST_HOOKS.budgetPollMs || 60000));
            return;
        }
        const send = () => {
            if (holdNow()) { refuse(); return; }      // a lockout seen while this one waited its turn
            // A slot is a plan made earlier; timers slip (a background tab, a
            // laptop waking). What counts is when the last request really left.
            const last = parseInt(localStorage.getItem(SENT_KEY) || '0', 10) || 0;
            const early = GAP_FLOOR_MS - (Date.now() - last);
            if (early > 0 && early <= GAP_FLOOR_MS) { setTimeout(send, early + 50); return; }
            try { localStorage.setItem(SENT_KEY, String(Date.now())); } catch (e) { /* full */ }
            noteRequest(0);
            ledgerAdd('script', 1);
            const onload = opts.onload, onerror = opts.onerror;
            const sour = () => { if (++sourStreak >= SOUR_LIMIT) { sourStreak = 0; noteRefusal('streak'); } };
            GM_xmlhttpRequest(Object.assign({}, opts, {
                onload: r => {
                    const st = r ? r.status : 0;
                    if (st === 429) noteRefusal();
                    else if (st === 401 || st === 403 || st >= 500 || !st) sour();
                    else sourStreak = 0;
                    if (onload) onload(r);
                },
                onerror: e => { sour(); if (onerror) onerror(e); },
            }));
        };
        const wait = reserveSlot();
        if (wait) setTimeout(send, wait);
        else send();
    }

    let sourStreak = 0;
    function gmFetch(url, headers) {
        return new Promise((resolve, reject) => {
            gmRequest({
                method: 'GET',
                url: url,
                headers: headers || {},
                onload: function(resp) {
                    resolve({
                        ok: resp.status >= 200 && resp.status < 300,
                        status: resp.status,
                        responseText: resp.responseText,
                        finalUrl: resp.finalUrl || url,
                        held: !!resp.held,      // never sent: the brake answered
                    });
                },
                onerror: function(err) {
                    reject(err);
                }
            });
        });
    }

    // FetLife changes how it negotiates JSON on /activity from time to time
    // (a 406 means it rejected our Accept header). Try known request shapes,
    // remember whichever works, and only re-probe if that one starts failing.
    const ACTIVITY_METHODS = [
        { suffix: '/activity', headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' } },
        { suffix: '/activity', headers: { 'Accept': 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest' } },
        { suffix: '/activity.json', headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' } },
        { suffix: '/activity.json', headers: { 'Accept': 'application/json' } },
        { suffix: '/activity', headers: { 'Accept': 'application/json' } },
    ];
    // Which shape works is remembered across page loads. It used to be
    // forgotten on every one, so each page began by finding it out again.
    const METHOD_KEY = 'asl_activity_method';
    let activityMethodIdx = (() => {
        const i = parseInt(localStorage.getItem(METHOD_KEY) || '', 10);
        return i >= 0 && i < ACTIVITY_METHODS.length ? i : null;
    })();

    async function fetchActivityRaw(profileUrl) {
        const base = profileUrl.replace(/\/+$/, '');
        let skip = -1;
        // Use the already-resolved method when we have one
        if (activityMethodIdx !== null) {
            const m = ACTIVITY_METHODS[activityMethodIdx];
            const resp = await gmFetch(base + m.suffix, m.headers);
            if (resp.ok || resp.status !== 406) return resp;
            console.log('[ASL] Activity method started returning 406 — re-probing...');
            skip = activityMethodIdx;
            activityMethodIdx = null;
        }
        // Try another shape ONLY while FetLife is saying "not that shape" - a
        // 406, or an empty answer. Anything else is an answer about this
        // person or this account (gone, private, too many requests), and
        // asking the same thing four more ways is four more requests for
        // nothing: until 9.21.1 a deleted profile met before a shape was
        // known cost five requests, and so did a refusal.
        let last = null;
        for (let i = 0; i < ACTIVITY_METHODS.length; i++) {
            if (i === skip) continue;
            const m = ACTIVITY_METHODS[i];
            const resp = await gmFetch(base + m.suffix, m.headers);
            last = resp;
            const lockout = /\/locked\b/.test(resp.finalUrl || '') || /Temporarily Locked Out|tripped our security system/.test(resp.responseText || '');
            if (resp.ok && resp.responseText && !lockout && !resp.held) {
                activityMethodIdx = i;
                try { localStorage.setItem(METHOD_KEY, String(i)); } catch (e) { /* full */ }
                console.log('[ASL] Activity method resolved:', m.suffix, JSON.stringify(m.headers));
                return resp;
            }
            if (resp.held || lockout || (resp.status !== 406 && !(resp.ok && !resp.responseText))) return resp;
        }
        return last;
    }

    // Detect FetLife's "Temporarily Locked Out" page. Continuing to hammer
    // during a lockout can escalate the next one, so we stop everything.
    let lockoutDetected = false;
    function isLockedOut(resp) {
        if (!resp) return false;
        if (resp.held) return true;       // never sent: the brake answered
        const t = resp.responseText || '';
        const locked = (resp.finalUrl && /\/locked\b/.test(resp.finalUrl)) ||
            t.includes('Temporarily Locked Out') || t.includes("tripped our security system");
        if (locked) noteLockout(t);
        return !!locked;
    }

    // Derive the current nickname from a (possibly redirected) URL
    function nicknameFromUrl(url) {
        if (!url) return null;
        const m = url.replace(/[?#].*$/, '').replace(/\/activity\/?$/, '').match(/fetlife\.com\/([^\/]+)/i);
        return m ? m[1] : null;
    }

    // Pull the avatar straight from the profile page HTML. The activity feed
    // only carries an avatar when the person authored a recent story, so many
    // profiles come back empty there — the profile page always shows their pic.
    // Unescape a URL as it appears inside HTML or an embedded JSON blob.
    function cleanImgUrl(u) {
        return u.replace(/\\u0026/gi, '&').replace(/\\\//g, '/')
                .replace(/&amp;/g, '&').replace(/&#(?:38|x26);/gi, '&');
    }

    // Member pictures are served from the CDN hosts. Anything under
    // fetlife.com/assets/ is site furniture — the header logo, the default
    // "no picture" silhouette, the og:image share card. Taking those gives
    // every profile the same meaningless thumbnail, so they are never avatars.
    const FL_CDN_HOST = /^https?:\/\/[a-z0-9.-]*cdn\.fetlife\.com\//i;
    const FL_SITE_ASSET = /\/assets\/|\/packs\/|og-image|sprite|favicon|logo|default[-_]?(avatar|pic)|missing/i;

    function isMemberPicture(url) {
        return FL_CDN_HOST.test(url) && !FL_SITE_ASSET.test(url);
    }

    // One picture is stored once and served at several sizes, all sharing an
    // attachment id: .../attachments/177312342/a50.jpg, a160.jpg, a400.jpg.
    // Grouping by that id is what tells two people's photos apart on a page.
    function attachmentId(url) {
        const m = url.match(/\/attachments\/(\d+)\//);
        return m ? m[1] : null;
    }

    // Every FetLife page carries YOUR avatar in the site header, so it shows up
    // in every profile page fetched in the background — and it is the first
    // picture in the markup, which is how it ended up being saved onto other
    // people's profiles. A picture belongs to one person, so any attachment id
    // seen on a second person's page is site chrome, and is remembered as such.
    const CHROME_IDS_KEY = 'asl_chrome_pic_ids';
    const ID_OWNER_KEY = 'asl_pic_id_owner';

    function readJson(key, dflt) {
        try { return JSON.parse(localStorage.getItem(key)) || dflt; } catch(e) { return dflt; }
    }
    function writeJson(key, val) {
        try { localStorage.setItem(key, JSON.stringify(val)); } catch(e) {}
    }

    // READ ONLY. This used to claim ownership of every picture id found on a
    // profile page, and that quietly destroyed the photo library.
    //
    // A FetLife profile page carries far more than the person's avatar: their
    // whole gallery (a card reading "126 pics" means 126 more ids), and other
    // members' faces in feeds, friend lists and sidebars. Claiming all of them
    // for whoever's page they happened to appear on meant that when the person
    // who ACTUALLY owns a picture came up later, the id already belonged to
    // somebody else - so their genuine avatar was ruled site furniture and
    // refused from then on, permanently.
    //
    // It got worse the more profiles were scanned, which is exactly how it
    // felt. It also grew a localStorage object by every picture on every page,
    // and writeJson swallows the quota error, so past some size it silently
    // stopped recording anything at all.
    //
    // Ownership is claimed in saveAvatar, for the ONE picture actually saved
    // against a person. That is where the invariant belongs and where the
    // notes always said it was enforced.
    function knownChromeIds() {
        return new Set(readJson(CHROME_IDS_KEY, []));
    }

    // Everything learned under the old rule is untrustworthy: the blacklist
    // holds real people's avatars and the owner map holds gallery pictures
    // claimed by whoever's page they appeared on. Both are rebuilt correctly
    // from here - seedChromeFromHeader re-reads the real header avatar on every
    // page load, and saveAvatar re-claims each picture as it saves it - so the
    // repair is simply to forget the poisoned version.
    const CHROME_REPAIR_FLAG = 'asl_chrome_repair_v3';
    function repairChromeLists() {
        if (localStorage.getItem(CHROME_REPAIR_FLAG)) return false;
        const hadChrome = readJson(CHROME_IDS_KEY, []).length;
        const hadOwners = Object.keys(readJson(ID_OWNER_KEY, {})).length;
        localStorage.removeItem(CHROME_IDS_KEY);
        localStorage.removeItem(ID_OWNER_KEY);
        localStorage.setItem(CHROME_REPAIR_FLAG, '1');
        console.log('[ASL] Cleared', hadChrome, 'blacklisted picture ids and',
                    hadOwners, 'ownership claims made under the old rule');
        return hadChrome > 0 || hadOwners > 0;
    }

    // Seed the chrome list straight from the page we are running on, so the
    // very first lookup is already right instead of learning after two fetches.
    function seedChromeFromHeader() {
        const scope = document.querySelector('header, nav, [role="banner"]');
        if (!scope) return;
        const chrome = new Set(readJson(CHROME_IDS_KEY, []));
        let changed = false;
        scope.querySelectorAll('img[src*="cdn.fetlife.com"]').forEach(img => {
            const id = attachmentId(img.src);
            if (id && !chrome.has(id)) { chrome.add(id); changed = true; }
        });
        if (changed) writeJson(CHROME_IDS_KEY, [...chrome]);
    }

    // Collect every plausible member picture in a page or feed, in the order
    // they appear. Nothing here trusts a single tag — FetLife's og:image is
    // their own logo, not the person's photo.
    function collectAvatarCandidates(html) {
        if (!html || typeof html !== 'string') return [];
        const raw = html.match(/https?:(?:\\\/\\\/|\/\/)[a-z0-9.-]*fetlife\.com\/[^"'\s\\)<>]+/gi) || [];
        const seen = new Set();
        const out = [];
        for (const r of raw) {
            const u = cleanImgUrl(r).replace(/[,;]+$/, '');
            if (seen.has(u) || !isMemberPicture(u)) continue;
            seen.add(u);
            out.push(u);
        }
        return out;
    }

    // Pick the picture that belongs to the person whose profile this is.
    function pickOwnerAvatar(html, nickname, trace) {
        const note = m => { if (trace) trace.push(m); };
        const cands = collectAvatarCandidates(html);
        if (!cands.length) return null;

        const order = [];
        const byId = new Map();
        for (const u of cands) {
            const id = attachmentId(u) || u;
            if (!byId.has(id)) { byId.set(id, []); order.push(id); }
            byId.get(id).push(u);
        }

        const chrome = knownChromeIds();
        let usable = order.filter(id => !chrome.has(id));

        // Until the header avatar has been identified, the safe reading is that
        // the first picture on the page is it — it sits in the header, above
        // the profile. Showing nothing beats showing the wrong person.
        if (usable.length === order.length && order.length > 1) {
            usable = usable.slice(1);
            note('Skipping the first picture (site header)');
        } else if (usable.length === order.length) {
            note('Only one picture on the page and it has not been ruled out as the header — skipping');
            return null;
        }
        if (!usable.length) {
            note('Every picture on the page was your own header avatar');
            return null;
        }

        // Within the person's own picture, prefer the size closest to how big
        // the results list draws it. a50 is a 2 KB thumbnail; a400 is oversized.
        const sizeOf = u => {
            const m = u.match(/\/a(\d{2,4})\.(?:jpe?g|png|webp|gif)/i)
                   || u.match(/[_-](\d{2,4})\.(?:jpe?g|png|webp|gif)/i);
            return m ? parseInt(m[1]) : 160;
        };
        const group = byId.get(usable[0]).slice()
            .sort((a, b) => Math.abs(sizeOf(a) - 160) - Math.abs(sizeOf(b) - 160));
        return group[0];
    }

    function avatarUrlFromProfileHtml(html, nickname, trace) {
        const note = m => { if (trace) trace.push(m); };
        const picked = pickOwnerAvatar(html, nickname, trace);
        if (picked) return picked;
        note('No member picture in the profile page HTML (only site graphics)');
        return null;
    }

    async function fetchAvatarFromProfile(profileUrl, trace, nickname) {
        const note = m => { if (trace) trace.push(m); };
        try {
            const resp = await gmFetch(profileUrl, { 'Accept': 'text/html' });
            note('Profile page: HTTP ' + resp.status + ', ' +
                 ((resp.responseText || '').length) + ' characters');
            if (isLockedOut(resp)) { lockoutDetected = true; return null; }
            if (!resp.ok || !resp.responseText) {
                console.log('[ASL] Profile page fetch failed:', resp.status, profileUrl);
                return null;
            }
            const url = avatarUrlFromProfileHtml(
                resp.responseText,
                nickname || profileUrl.replace(/\/+$/, '').split('/').pop(),
                trace);
            if (!url) {
                console.log('[ASL] No CDN image in profile page for', profileUrl);
                return null;
            }
            console.log('[ASL] Avatar from profile page:', url.substring(0, 70));
            note('Picture URL: ' + url.substring(0, 80));
            const b64 = await fetchImageAsBase64(url, trace);
            return b64 || url;
        } catch(e) {
            console.error('[ASL] fetchAvatarFromProfile error:', e);
            note('Profile page fetch threw: ' + e.message);
            return null;
        }
    }

    async function fetchActivityDate(profileUrl, wantAvatar) {
        try {
            const resp = await fetchActivityRaw(profileUrl);
            const canonical = nicknameFromUrl(resp.finalUrl);
            const origNick = profileUrl.replace(/\/+$/, '').split('/').pop();

            if (isLockedOut(resp)) {
                lockoutDetected = true;
                return { date: null, error: 'LOCKED', lockedOut: true, canonical: null };
            }

            if (!resp.ok) {
                console.log('[ASL] Activity fetch failed:', resp.status, profileUrl);
                return { date: null, error: resp.status, canonical };
            }

            let data = null;
            let latest = null;
            try { data = JSON.parse(resp.responseText); } catch(e) {
                // FetLife sometimes answers /activity with the rendered page
                // instead of JSON. Read the dates out of the markup, but keep
                // going so the avatar lookup below still runs.
                console.log('[ASL] Activity response not JSON, trying HTML parse for:', profileUrl);
                latest = parseActivityFromHtml(resp.responseText).date;
            }

            // Find the most recent created_at from any story in any story_group
            if (data && data.story_groups) {
                for (const group of data.story_groups) {
                    for (const story of (group.stories || [])) {
                        if (story.created_at) {
                            const d = new Date(story.created_at);
                            if (!isNaN(d.getTime()) && (!latest || d > latest)) {
                                latest = d;
                            }
                        }
                    }
                }
            }

            // If requested, extract the avatar from THIS SAME response (no extra request)
            let avatar;
            if (wantAvatar) {
                const matchNick = canonical || origNick;
                const url = data ? findAvatarForNickname(data, matchNick, 0) : null;
                if (url && isMemberPicture(url.replace(/\\\//g, '/'))) {
                    const cleanUrl = url.replace(/\\\//g, '/');
                    console.log('[ASL] Matched avatar for', matchNick, ':', cleanUrl.substring(0, 60));
                    const b64 = await fetchImageAsBase64(cleanUrl);
                    avatar = b64 || cleanUrl;
                } else {
                    // Not in the feed — fall back to the profile page, which
                    // always shows their avatar.
                    avatar = await fetchAvatarFromProfile(profileUrl, null, matchNick);
                }
            }
            return { date: latest, error: null, canonical, avatar };
        } catch (e) {
            console.error('[ASL] Activity fetch error:', e, profileUrl);
            // A request that never got an answer has no message; without a
            // word here it was recorded as "checked, no activity at all".
            return { date: null, error: (e && e.message) || 'no answer' };
        }
    }

    function parseActivityFromHtml(html) {
        if (!html || typeof html !== 'string') return { date: null, error: null };
        // Fallback: try to find activity timestamps in HTML
        const timeMatches = html.match(/datetime="([^"]+)"/g);
        if (timeMatches && timeMatches.length > 0) {
            let latest = null;
            for (const m of timeMatches) {
                const dateStr = m.match(/datetime="([^"]+)"/)[1];
                const d = new Date(dateStr);
                if (!isNaN(d.getTime()) && (!latest || d > latest)) latest = d;
            }
            return { date: latest, error: null };
        }
        return { date: null, error: null };
    }

    // Extract a CDN image URL, but ONLY from a value under an "avatar" key.
    // (Never grabs post images or other nested pictures.)
    function extractAvatarUrl(val, depth) {
        if (val == null || depth > 4) return null;
        if (typeof val === 'string') {
            return /pic[a-z0-9-]*\.cdn\.fetlife\.com/i.test(val) ? val : null;
        }
        if (typeof val === 'object') {
            // avatar objects often hold size variants — take any cdn url within
            for (const k in val) {
                const r = extractAvatarUrl(val[k], depth + 1);
                if (r) return r;
            }
        }
        return null;
    }

    // Walk the JSON to find the AVATAR field of the object whose nickname
    // matches the profile owner. Requires an actual avatar-named key.
    function findAvatarForNickname(obj, nickname, depth) {
        if (obj == null || depth > 8) return null;
        if (Array.isArray(obj)) {
            for (const item of obj) {
                const r = findAvatarForNickname(item, nickname, depth + 1);
                if (r) return r;
            }
            return null;
        }
        if (typeof obj === 'object') {
            const nn = (obj.nickname || obj.username || obj.slug || '').toString().toLowerCase();
            if (nn && nn === nickname.toLowerCase()) {
                // Look for an avatar-named key on this owner object
                for (const k in obj) {
                    if (/avatar/i.test(k)) {
                        const url = extractAvatarUrl(obj[k], 0);
                        if (url) return url;
                    }
                }
            }
            for (const k in obj) {
                const r = findAvatarForNickname(obj[k], nickname, depth + 1);
                if (r) return r;
            }
        }
        return null;
    }

    async function fetchFreshAvatar(profileUrl) {
        try {
            // The /activity endpoint returns real JSON. It can contain OTHER
            // users' images (comments, friends' activity), so we must match the
            // avatar to the profile owner's nickname — never grab the first image.
            const nickname = profileUrl.replace(/\/+$/, '').split('/').pop();
            const activityUrl = profileUrl.replace(/\/?$/, '/activity');
            const resp = await gmFetch(activityUrl, { 'Accept': 'application/json' });
            // Detect username changes via the redirected URL
            const canonical = nicknameFromUrl(resp.finalUrl) || nickname;
            if (!resp.ok || !resp.responseText) return { avatar: null, canonical };

            let data;
            try { data = JSON.parse(resp.responseText); } catch(e) {
                console.log('[ASL] Activity JSON parse failed for', nickname);
                return { avatar: null, canonical };
            }

            // Match by canonical nickname (handles renames)
            const url = findAvatarForNickname(data, canonical, 0);
            if (!url) {
                console.log('[ASL] No avatar matched to', canonical, '— leaving existing pic');
                return { avatar: null, canonical };
            }
            const cleanUrl = url.replace(/\\\//g, '/');
            console.log('[ASL] Matched avatar for', canonical, ':', cleanUrl.substring(0, 60));
            const b64 = await fetchImageAsBase64(cleanUrl);
            return { avatar: b64 || cleanUrl, canonical };
        } catch(e) {
            console.error('[ASL] fetchFreshAvatar error:', e);
            return { avatar: null, canonical: null };
        }
    }

    // Get the current Active set (checked + active within threshold), optionally skipping pics
    async function getActiveSet(skipWithPics) {
        const activityDays = parseInt(document.getElementById('asl-activity').value) || 90;
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - activityDays);
        const results = await dbGetAllResults();
        let active = results.filter(p => p.activityChecked && p.lastActivity && new Date(p.lastActivity) >= cutoff);
        if (skipWithPics) {
            const have = await dbGetAvatarKeys();
            active = active.filter(p => !have.has(p.nickname));
        }
        return active;
    }

    // Retry profiles whose activity check errored (e.g. 406/429/404).
    // These are marked "checked" so normal Check Activity skips them, and
    // they have no activity date so the Active tab can't reach them either.
    async function retryFailedChecks() {
        const results = await dbGetAllResults();
        const failed = results.filter(p => p.activityChecked && p.activityError && !p.gone && !p.restricted);

        if (failed.length === 0) {
            setStatus('No retryable failures. (Deleted 404s and private 401s are excluded — they cannot resolve.)');
            return;
        }

        console.log('[ASL] Retrying', failed.length, 'failed checks');
        for (const p of failed) {
            p.activityChecked = false;
            p.checkedAt = null;
            p.activityError = null;
        }
        await dbPutResults(failed);
        setStatus('Retrying ' + failed.length + ' failed activity checks (with photo refresh)...');
        await loadAndDisplayResults();
        // refreshAvatars = true: these profiles usually have stale pics too,
        // and we're already fetching their activity, so restore both at once.
        setTimeout(() => startActivityCheck(true, failed), 500);
    }

    // v8.13.0 trusted the og:image tag, which on FetLife is their own site logo
    // rather than the member's photo — so some profiles ended up holding an
    // identical picture. A real avatar is unique to one person, so any image
    // saved against several profiles is site furniture. Clear those.
    const PURGE_FLAG = 'asl_purged_shared_avatars_v2';
    async function purgeSharedAvatars() {
        try {
            if (localStorage.getItem(PURGE_FLAG)) return;
            const all = await dbGetAllResults();
            const counts = new Map();
            for (const p of all) {
                if (!p.avatar) continue;
                const k = p.avatar.length + '|' + p.avatar.slice(-64);
                counts.set(k, (counts.get(k) || 0) + 1);
            }
            const toClear = all.filter(p => {
                if (!p.avatar) return false;
                return counts.get(p.avatar.length + '|' + p.avatar.slice(-64)) >= 3;
            });
            if (toClear.length) {
                for (const p of toClear) p.avatar = '';
                await dbPutResults(toClear);
                console.log('[ASL] Cleared', toClear.length, 'duplicate (site graphic) avatars');
            }
            localStorage.setItem(PURGE_FLAG, '1');
        } catch(e) {
            console.error('[ASL] purgeSharedAvatars failed:', e);
        }
    }

    // Fetch one profile's picture, recording each step. Returns the picture
    // (base64 where the download succeeded, otherwise the bare URL) or null.
    //
    // This already asks for /activity to find the picture, so it reads the
    // dates out of the same response — refreshing when someone was last
    // active costs nothing extra here, and a stale date is as misleading as
    // a stale photo.
    async function photoPipeline(nickname, trace) {
        const note = m => { if (trace) trace.push(m); };
        const profileUrl = 'https://fetlife.com/' + nickname;
        let avatar = null;
        let sourceUrl = null;
        let lastActivity = null;
        let canonicalNick = null;
        let candidateCount = null;
        try {
            const resp = await fetchActivityRaw(profileUrl);
            note('Activity feed: HTTP ' + resp.status);
            if (isLockedOut(resp)) {
                note('FetLife has locked you out — stopping.');
                return { avatar: null, sourceUrl: null, lastActivity: null,
                         canonicalNick: null, lockedOut: true, candidateCount };
            }
            if (resp.ok) {
                let data = null;
                try { data = JSON.parse(resp.responseText); }
                catch(e) { note('Feed came back as a web page, not data (' + (resp.responseText || '').length + ' chars)'); }
                const canonical = nicknameFromUrl(resp.finalUrl) || nickname;
                canonicalNick = canonical;
                if (data && data.story_groups) {
                    for (const group of data.story_groups) {
                        for (const story of (group.stories || [])) {
                            if (!story.created_at) continue;
                            const d = new Date(story.created_at);
                            if (!isNaN(d.getTime()) && (!lastActivity || d > lastActivity)) lastActivity = d;
                        }
                    }
                } else if (!data) {
                    lastActivity = parseActivityFromHtml(resp.responseText).date;
                }
                if (lastActivity) note('Last active: ' + lastActivity.toDateString());
                const url = data ? findAvatarForNickname(data, canonical, 0) : null;
                if (url && isMemberPicture(url.replace(/\\\//g, '/'))) {
                    note('Feed has their picture');
                    sourceUrl = url.replace(/\\\//g, '/');
                    avatar = await fetchImageAsBase64(sourceUrl, trace) || null;
                } else {
                    note('Feed has no picture — trying the profile page');
                }
            }
            // The profile page is asked for only when the feed's answer left
            // room for one: the person is there (or their feed is private).
            // Gone, refused, no answer - a second request would learn nothing.
            if (!avatar && (resp.ok || resp.status === 403)) {
                const pg = await gmFetch(profileUrl, { 'Accept': 'text/html' });
                note('Profile page: HTTP ' + pg.status + ', ' + ((pg.responseText || '').length) + ' chars');
                if (isLockedOut(pg)) {
                    note('FetLife has locked you out — stopping.');
                    return { avatar: null, sourceUrl: null, lastActivity, canonicalNick, lockedOut: true, candidateCount };
                }
                const cands = collectAvatarCandidates(pg.responseText || '');
                candidateCount = cands.length;
                note('Member pictures on that page: ' + cands.length);
                const chosen = pickOwnerAvatar(pg.responseText || '', nickname, trace);
                if (chosen) {
                    note('Using: ' + chosen.substring(0, 95));
                    sourceUrl = chosen;
                    avatar = await fetchImageAsBase64(chosen, trace) || chosen;
                }
            }
        } catch(e) {
            note('Error: ' + e.message);
        }
        return { avatar, sourceUrl, lastActivity, canonicalNick,
                 lockedOut: false, candidateCount };
    }

    async function startActivityCheck(refreshAvatars, explicitProfiles) {
        // Never two checks at once. One that has been told to stop can still
        // be inside its wait, so give it a moment to finish before starting.
        // (The check being replaced may have a request waiting its turn in
        // the shared pace, which can be several seconds: wait for that, and
        // say so, rather than give up without a word.)
        for (let i = 0; activityCheckRunning && i < 160; i++) {
            activityCheckAbort = true;
            if (i === 4) setStatus('Finishing the request already on its way, then starting the check...');
            await sleep(250);
        }
        if (activityCheckRunning) {
            setStatus('The check that was running has not finished stopping yet. Press Check Activity again in a moment.');
            return;
        }
        // Every way into a check - a button, the end of a search, a retry -
        // comes through here, so this is where a hold stops them all.
        if (holdNow()) { setStatus(holdText(holdNow())); return; }
        const results = await dbGetAllResults();
        if (results.length === 0) {
            setStatus('No results to check activity for.');
            return;
        }

        const activityDays = parseInt(document.getElementById('asl-activity').value) || 90;
        if (activityDays === 0) {
            setStatus('Activity filter set to "Any" — nothing to check.');
            return;
        }

        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - activityDays);

        let unchecked;
        if (explicitProfiles && explicitProfiles.length) {
            // Re-check exactly the profiles passed in (nothing else)
            unchecked = explicitProfiles;
        } else {
            const allUnchecked = results.filter(p => !p.activityChecked);
            if (allUnchecked.length === 0) {
                setStatus('All profiles already checked. Filtering...');
                await loadAndDisplayResults();
                return;
            }
            const checkLimit = parseInt(document.getElementById('asl-check-limit').value) || 100;
            unchecked = allUnchecked.slice(-checkLimit);
        }

        activityCheckAbort = false;
        lockoutDetected = false;
        lastCheckBatchTime = Date.now();
        localStorage.setItem('asl_last_check_batch', String(lastCheckBatchTime));

        const progressEl = document.getElementById('asl-activity-progress');
        const checkBtn = document.getElementById('asl-check-activity');
        const stopBtn = document.getElementById('asl-stop-activity');
        checkBtn.style.display = 'none';
        stopBtn.style.display = 'block';
        progressEl.style.display = 'block';

        const total = unchecked.length;
        let checked = 0;
        let active = 0;
        let inactive = 0;
        let errors = 0;
        // A run that reports only actives and inactives hides the failures,
        // and a failure is the thing worth knowing about.
        const errorCounts = {};
        const errorSummary = () => Object.keys(errorCounts)
            .sort((a, b) => errorCounts[b] - errorCounts[a])
            .map(k => errorCounts[k] + ' x ' + k).join(', ');

        // The photo filler steps aside while this runs, so the two never make
        // requests at the same time.
        activityCheckRunning = true;
        const soured = [];       // people answered "not allowed" or with an error, in a row
        try {
        for (const p of unchecked) {
            if (activityCheckAbort) {
                console.log('[ASL] Activity check stopped by user.');
                break;
            }
            // Over the hourly or daily ceiling: wait here, where Stop is
            // heard, rather than with a request already queued behind it.
            let room;
            while ((room = budgetWaitMs()) > 0 && !activityCheckAbort && !holdNow()) {
                const text = budgetText(room);
                setStatus(text);
                progressEl.innerHTML = esc(text) + '<br>' + checked + ' of ' + total + ' checked so far.';
                await sleep(Math.min(room, TEST_HOOKS.budgetPollMs || 5000));
            }
            if (activityCheckAbort) break;

            checked++;
            progressEl.innerHTML = `
                Checking activity: <strong>${checked}</strong> / ${total}
                &nbsp;—&nbsp; <span style="color:#6c6">${active} active</span>
                &nbsp;/&nbsp; <span style="color:#c66">${inactive} inactive</span>
                ${errors > 0 ? '&nbsp;/&nbsp; <span style="color:#cc6">' + errors + ' errors</span>' : ''}
                &nbsp;— ${esc(p.nickname)}
                <div class="bar"><div class="fill" style="width:${Math.round(checked/total*100)}%"></div></div>
            `;

            // One request to /activity gives both the date and (in refresh mode)
            // the avatar — avoids the redundant second call that caused rate-limit errors.
            const result = await fetchActivityDate(p.url, refreshAvatars);

            // Hard stop if FetLife locked the account — continuing makes it worse
            if (result.lockedOut || lockoutDetected) {
                lockoutDetected = true;
                activityCheckAbort = true;
                // Whoever was answered "not allowed" just before this was most
                // likely answered by the lockout, not about themselves.
                if (soured.length) {
                    for (const x of soured) { x.restricted = false; x.activityChecked = false; x.activityError = null; x.checkedAt = null; }
                    await dbPutResults(soured);
                }
                const held = holdNow();
                const why = held ? holdText(held) : 'FetLife has locked the account out. Nothing more will be sent.';
                progressEl.innerHTML = '<strong style="color:#f66">STOPPED.</strong> ' + esc(why) + '<br>' +
                    'Checked ' + (checked - 1) + ' of ' + total + ' before stopping.';
                setStatus(why);
                console.warn('[ASL] LOCKOUT DETECTED — aborting run at profile', p.nickname);
                break;
            }

            if (refreshAvatars) {
                // Only replace the photo when we actually found one. Clearing on
                // a miss would wipe working pics; dead URLs are already detected
                // and cleared when they fail to render.
                if (!result.error && result.avatar) p.avatar = result.avatar;
            }

            // Handle username changes: if the profile redirected to a new
            // nickname, migrate the record to the new key.
            const canonical = result && result.canonical;
            if (canonical && canonical.toLowerCase() !== p.nickname.toLowerCase()) {
                console.log('[ASL] Username change:', p.nickname, '→', canonical);
                await dbRenameAvatar(p.nickname, canonical);
                await dbDelete(p.nickname);
                p.nickname = canonical;
                p.url = 'https://fetlife.com/' + canonical;
            }

            p.activityChecked = true;
            p.checkedAt = new Date().toISOString();
            if (result.error === 401 || result.error === 403 || result.error === 429 || result.error >= 500 || result.error === 'no answer') soured.push(p);
            else soured.length = 0;
            if (result.error) {
                // A failed request tells us nothing about whether they're active.
                // Keep the existing lastActivity instead of wiping it — clearing
                // it silently drops the profile out of the Active tab.
                p.activityError = result.error;
                // Permanent per-profile conditions — retrying can never help:
                //  404 = account deleted or renamed away
                //  401/403 = activity feed is private/restricted to us
                if (result.error === 404) p.gone = true;
                if (result.error === 401 || result.error === 403) p.restricted = true;
                errors++;
                const key = String(result.error);
                errorCounts[key] = (errorCounts[key] || 0) + 1;
                if (result.error === 503) {
                    console.log('[ASL] FetLife is busy, waiting 30s...');
                    progressEl.innerHTML += '<br><span style="color:#cc6">FetLife is busy. Waiting 30 seconds...</span>';
                    await sleep(30000);
                }
            } else if (result.date) {
                // Successful check — clear any stale error flag
                p.activityError = null;
                p.gone = false;
                p.restricted = false;
                p.lastActivity = result.date.toISOString();
                if (result.date >= cutoffDate) {
                    active++;
                } else {
                    inactive++;
                }
            } else {
                // Successful response, but the feed had no activity at all
                p.activityError = null;
                p.gone = false;
                p.restricted = false;
                p.lastActivity = null;
                inactive++;
            }

            // Save after each check so progress isn't lost
            await dbPutResults([p]);

            if (checked < total && !activityCheckAbort) {
                const minS = parseFloat((document.getElementById('asl-act-min') || {}).value) || 3;
                const maxS = parseFloat((document.getElementById('asl-act-max') || {}).value) || 6;
                const delay = randomDelay(minS * 1000, Math.max(maxS, minS) * 1000);
                console.log('[ASL] Next activity check in', Math.round(delay/1000), 'seconds');
                await sleep(delay);
            }
        }

        } finally {
            activityCheckRunning = false;
            startPhotoWorker();
        }

        stopBtn.style.display = 'none';
        const remaining = unchecked.length - checked;
        const msg = activityCheckAbort
            ? `Activity check paused — ${checked}/${total} checked. ${active} active, ${inactive} inactive.${remaining > 0 ? ' ' + remaining + ' remaining in batch.' : ''}`
            : `Activity check complete! ${active} active, ${inactive} inactive` +
              (errors ? `, ${errors} failed (${errorSummary()})` : '') +
              ` out of ${total} checked.`;
        if (!lockoutDetected) {
            progressEl.innerHTML = `<strong>${msg}</strong>`;
            setStatus(msg);
        }
        // Show the freshly-active profiles in the Active tab
        await loadAndDisplayResults();
        document.querySelector('#asl-tabs button[data-t="active"]')?.click();
    }

    // Re-run the whole job - activity AND photo - over one search. The other
    // check buttons cannot reach this: "Check Activity" only takes profiles
    // never checked, and the two re-check buttons on the Active tab only see
    // profiles that are already active. A search whose photos and dates went
    // wrong had no way back into the pipeline before this.
    //
    // It names its scope in its own label, so scoping it to the dropdown is
    // not the trap the whole-set rule guards against: nothing here is
    // ambiguous about which profiles it will touch.
    // The button's number and the number the run actually does have to come
    // from the same test, or the button lies - which it did: it counted the
    // whole search while the run skipped everything already complete.
    function needsRecheck(p, havePics, freshAfter) {
        return !(havePics.has(p.nickname) && p.activityChecked && p.checkedAt &&
                 new Date(p.checkedAt).getTime() >= freshAfter);
    }
    const freshCheckCutoff = () => Date.now() - STALE_ACTIVITY_MS;

    function estimateMinutes(count) {
        const el = id => (document.getElementById(id) || {}).value;
        const avg = ((parseFloat(el('asl-act-min')) || 3) + (parseFloat(el('asl-act-max')) || 6)) / 2;
        // A profile costs one request, or two when the photo is not in the
        // feed and the profile page has to be read as well.
        const lo = Math.round(count * avg / 60);
        const hi = Math.round(count * avg * 2 / 60);
        const fmt = m => m >= 90 ? (m / 60).toFixed(1) + ' hours' : Math.max(1, m) + ' minutes';
        return lo === hi ? fmt(lo) : fmt(lo) + ' to ' + fmt(hi);
    }

    // Re-check exactly the people a tab is showing: whatever the search
    // dropdown, the name box and the age / place / role / mark filters leave.
    // Both tabs get their list from viewOf, the same function that draws it,
    // so what is re-checked is what is on screen and nothing else.
    async function recheckShown(tab) {
        if (!okAfterLockout()) return;
        const all = await dbGetAllResults();
        const view = viewOf(tab, tab === 'active' ? activeOf(all) : all);
        const skipId = tab === 'active' ? 'asl-active-recheck-skip' : 'asl-recheck-batch-skip';
        const skip = !!(document.getElementById(skipId) || {}).checked;
        // Deleted and private profiles are never re-requested: they cannot
        // resolve, and asking again only spends requests.
        let list = view.list.filter(p => !isDeadEnd(p));
        const total = list.length;
        if (skip) {
            const have = await dbGetAvatarKeys();
            const freshAfter = freshCheckCutoff();
            list = list.filter(p => needsRecheck(p, have, freshAfter));
        }
        const where = view.scope === 'the people shown' ? 'the list shown' : view.scope;
        if (!list.length) {
            alert(total
                ? 'Nothing to do in ' + where + ' - all ' + total +
                  ' profiles already have a photo and a recent check.\n\n' +
                  'Untick the skip box to force all of them through again.'
                : 'There are no profiles in ' + where + ' to check.');
            return;
        }
        const ok = confirm(
            'Re-check ' + list.length + ' profile' + (list.length === 1 ? '' : 's') +
            ' in ' + where + '?\n\n' +
            (view.bits.length ? 'Narrowed to: ' + view.bits.join(', ') + '.\n\n' : '') +
            'This fetches their latest activity AND their photo, so they land in the ' +
            'Active tab properly.\n\n' +
            'At your current delay this takes roughly ' + estimateMinutes(list.length) + '. ' +
            'You can stop it at any time, and running it again picks up where it left off.'
        );
        if (!ok) return;
        startActivityCheck(true, list);
    }

    // =====================
    // PARSE MEMBER CARD
    // =====================
    function parseCard(card) {
        try {
            const nickname = card.getAttribute('data-member-card');
            if (!nickname) return null;

            const rawText = card.textContent.replace(/\s+/g, ' ').trim();
            const img = card.querySelector('img');
            let avatar = '';
            if (img) {
                // Try multiple sources — FetLife may use lazy loading
                avatar = img.currentSrc || img.src || img.getAttribute('data-src') || img.getAttribute('src') || '';
                // An empty src resolves to the page's own URL. Only a real
                // member picture is worth keeping, and refusing it here means
                // a bad one is never stored even as a fallback.
                if (avatar && !isMemberPicture(avatar)) avatar = '';
            }

            let infoText = rawText;
            if (rawText.toLowerCase().startsWith(nickname.toLowerCase())) {
                infoText = rawText.substring(nickname.length).trim();
            }
            const nickIdx = rawText.indexOf(nickname);
            if (nickIdx >= 0) {
                infoText = rawText.substring(nickIdx + nickname.length).trim();
            }

            const asl = parseASL(infoText);

            let location = '';
            const placeLinks = card.querySelectorAll('a[href*="/p/"]');
            if (placeLinks.length > 0) {
                const parts = [];
                placeLinks.forEach(a => {
                    const t = a.textContent.trim();
                    if (t && !parts.includes(t)) parts.push(t);
                });
                location = parts.join(', ');
            }
            if (!location) {
                const locMatch = rawText.match(/([A-Z][a-zA-Z\s]+),\s*([A-Z][a-zA-Z\s]+)/);
                if (locMatch) location = locMatch[0];
            }

            return {
                nickname, age: asl.age, gender: asl.gender, genderCode: asl.genderCode,
                role: asl.role, location, avatar, url: 'https://fetlife.com/' + nickname,
            };
        } catch (e) {
            console.error('[ASL] parseCard error:', e);
            return null;
        }
    }

    function parseASL(text) {
        let age = null, gender = '', genderCode = '', role = '';

        const genderCodes = ['CD/TV','DemiG','Andro','TwoS','Masc','FEM','FtM','MtF','GNC','Cis','DW','Db','Dg','BG','GF','GN','GQ','NB','PG','QG','TG','TM','TW','UoG','IS','AG','TS','TV','W','M','F','B'];
        const gcPattern = genderCodes.map(g => g.replace('/', '\\/')).join('|');

        const agMatch = text.match(new RegExp('^(\\d{2,3})(' + gcPattern + ')\\s+', 'i'));

        if (agMatch) {
            age = parseInt(agMatch[1]);
            genderCode = agMatch[2].toUpperCase();
            gender = GENDER_LABELS[genderCode] || genderCode;

            const rest = text.substring(agMatch[0].length);
            const roleMatch = rest.match(/^(.+?)(?=\s*[A-Z][a-z]+,\s*[A-Z]|\s*\d+\s*Pics|\s*\d+\s*Vids|\s*Follow)/);
            if (roleMatch) {
                role = roleMatch[1].replace(/[^\x20-\x7E]/g, '').trim();
            }
        } else {
            const ageOnly = text.match(/^(\d{2,3})\s+(.+?)(?=\s*[A-Z][a-z]+,\s*[A-Z]|\s*\d+\s*Pics|\s*Follow)/);
            if (ageOnly) {
                const n = parseInt(ageOnly[1]);
                if (n >= 18 && n <= 200) {
                    age = n;
                    role = ageOnly[2].replace(/[^\x20-\x7E]/g, '').trim();
                }
            } else {
                const justAge = text.match(/^(\d{2,3})/);
                if (justAge) {
                    const n = parseInt(justAge[1]);
                    if (n >= 18 && n <= 200) age = n;
                }
            }
        }

        if (!role) {
            for (const r of ROLES) {
                if (text.includes(r)) { role = r; break; }
            }
        }

        return { age, gender, genderCode, role };
    }

    // =====================
    // MATCHING
    // =====================
    // Which of the four things asked for a person does not fit; '' when they
    // fit them all. (It used to answer only yes or no, so a search that found
    // two new people out of a whole town could not say what happened to the
    // rest - 2026-12-21.)
    function filterMiss(p, params) {
        if (p.age === null) return 'noage';
        if (p.age < params.ageMin || p.age > params.ageMax) return 'age';

        if (params.genders.length > 0 && params.genders.length < GENDERS.length) {
            if (!p.genderCode) return 'gender';
            if (!params.genders.includes(p.genderCode)) return 'gender';
        }

        if (params.roleFilterEnabled && params.roles.length > 0 && params.roles.length < ROLES.length) {
            if (!p.role) return false;
            const r = p.role.toLowerCase();
            const match = params.roles.some(sr => {
                const s = sr.toLowerCase();
                return r === s || r.includes(s) || s.includes(r);
            });
            if (!match) return 'role';
        }

        if (params.locFilter && !(p.location || '').toLowerCase().includes(params.locFilter)) return 'place';

        return '';
    }
    const matchesFilter = (p, params) => !filterMiss(p, params);
    // Where everybody a search looked at went. No names, so it can be pasted.
    function tallyText(scanned, added, t) {
        t = t || {};
        const n = x => (x || 0).toLocaleString('en-US');
        const bits = [n(added) + ' new'];
        if (t.had) bits.push(n(t.had) + ' already in your results from an earlier search');
        if (t.seen) bits.push(n(t.seen) + ' found before and since cleared or removed (still on the already-seen list)');
        const why = [];
        if (t.noage) why.push(n(t.noage) + ' with no age the tool could read');
        if (t.age) why.push(n(t.age) + ' by age');
        if (t.gender) why.push(n(t.gender) + ' by sex');
        if (t.role) why.push(n(t.role) + ' by role');
        if (t.place) why.push(n(t.place) + ' by the "Location contains" box');
        const miss = (t.noage || 0) + (t.age || 0) + (t.gender || 0) + (t.role || 0) + (t.place || 0);
        if (miss) bits.push(n(miss) + ' not what you asked for (' + why.join(', ') + ')');
        return 'Of ' + n(scanned) + ' people looked at: ' + bits.join('; ') + '.' +
            (t.late ? ' (' + n(t.late) + ' of them could only be read after FetLife finished drawing their card.)' : '') +
            (t.checked ? ' Final check: all ' + n(t.checked) + ' people on the page were read a second time, and ' +
                (t.caught ? n(t.caught) + ' the first pass had missed ' + (t.caught === 1 ? 'was' : 'were') + ' added (counted in the new above).'
                          : 'nobody who fits what you asked for was missed.') : '') +
            (t.listTotal ? ' FetLife says there are ' + n(t.listTotal) + ' people on this list' +
                (scanned < t.listTotal * 0.95 ? ', so ' + n(t.listTotal - scanned) + ' of them were never reached.' : '.') : '');
    }
    function addTally(a, b) {
        const out = Object.assign({}, a || {});
        for (const k of Object.keys(b || {})) out[k] = (out[k] || 0) + (b[k] || 0);
        return out;
    }
    const LAST_SEARCH_KEY = 'asl_last_search';
    const SEARCH_LOG_KEY = 'asl_search_log';
    function rememberSearch(x) {
        try { localStorage.setItem(LAST_SEARCH_KEY, JSON.stringify(Object.assign({ at: Date.now() }, x))); } catch (e) {}
        // The results only remember searches that FOUND somebody. This keeps
        // the ones that found nobody too - counts only, never a name.
        try {
            const t = x.tally || {};
            const log = JSON.parse(localStorage.getItem(SEARCH_LOG_KEY) || '[]');
            log.push({ at: Date.now(), place: x.place || '', scanned: x.scanned || 0, added: x.added || 0, had: t.had || 0, seen: t.seen || 0,
                       miss: (t.noage || 0) + (t.age || 0) + (t.gender || 0) + (t.role || 0) + (t.place || 0), noage: t.noage || 0, late: t.late || 0,
                       end: String(x.why || x.note || '').slice(0, 90) });
            localStorage.setItem(SEARCH_LOG_KEY, JSON.stringify(log.slice(-80)));
        } catch (e) {}
        renderLastSearch();
    }
    // The history a thin search is measured against, read out of the results
    // themselves: every person carries the search that found them, when, and
    // where they live. Counts and place names only.
    async function historyLines(full) {
        const all = await dbGetAllResults();
        const f = x => (x || 0).toLocaleString('en-US');
        const day = t => t ? new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'date not kept';
        const lines = [];
        const searches = new Map();     // batch -> { n, at, places }
        const places = new Map();       // place -> { n, by: Map(batch -> n) }
        for (const p of all) {
            const b = p.batch == null ? '?' : String(p.batch);
            const t = timeOf(p.foundAt);
            const where = String(p.location || 'no place shown').slice(0, 48);
            let s = searches.get(b);
            if (!s) { s = { b, n: 0, at: 0, places: new Map() }; searches.set(b, s); }
            s.n++; if (t && (!s.at || t < s.at)) s.at = t;
            s.places.set(where, (s.places.get(where) || 0) + 1);
            let pl = places.get(where);
            if (!pl) { pl = { where, n: 0, by: new Map() }; places.set(where, pl); }
            pl.n++; pl.by.set(b, (pl.by.get(b) || 0) + 1);
        }
        const order = [...searches.values()].sort((a, b) => (b.at - a.at) || (parseFloat(b.b) || 0) - (parseFloat(a.b) || 0));
        lines.push('Your results hold ' + f(all.length) + ' people, found by ' + f(order.length) + ' search' + (order.length === 1 ? '' : 'es') + '.');
        if (order.length) {
            const counts = order.map(s => s.n).sort((a, b) => a - b);
            lines.push('A search that found anyone found ' + f(counts[Math.floor(counts.length / 2)]) + ' in the middle case (fewest ' + f(counts[0]) + ', most ' + f(counts[counts.length - 1]) + ').');
            lines.push('', 'New people found, search by search, newest first:');
            for (const s of order.slice(0, full ? 60 : 15)) {
                const top = [...s.places.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w, n]) => w + ' ' + n).join(', ');
                lines.push('Search ' + s.b + ', ' + day(s.at) + ': ' + f(s.n) + ' new (' + top + (s.places.size > 3 ? ', and ' + (s.places.size - 3) + ' more places' : '') + ')');
            }
            if (order.length > (full ? 60 : 15)) lines.push('...and ' + (order.length - (full ? 60 : 15)) + ' earlier searches' + (full ? '' : ' (the copy has more)') + '.');
            lines.push('', 'By place: people in your results, then what each search added there, newest first:');
            const byPlace = [...places.values()].sort((a, b) => b.n - a.n);
            for (const pl of byPlace.slice(0, full ? 60 : 12)) {
                const runs = [...pl.by.entries()].map(([b, n]) => ({ n, at: (searches.get(b) || {}).at || 0 })).sort((a, b) => b.at - a.at);
                lines.push(pl.where + ': ' + f(pl.n) + ' - ' + runs.slice(0, 8).map(r => day(r.at) + ': ' + r.n).join('; ') + (runs.length > 8 ? '; and ' + (runs.length - 8) + ' earlier' : ''));
            }
            if (byPlace.length > (full ? 60 : 12)) lines.push('...and ' + (byPlace.length - (full ? 60 : 12)) + ' more places' + (full ? '' : ' (the copy has more)') + '.');
        }
        let log = [];
        try { log = JSON.parse(localStorage.getItem(SEARCH_LOG_KEY) || '[]'); } catch (e) {}
        if (Array.isArray(log) && log.length) {
            lines.push('', 'Every search run since version 9.22.2, including those that found nobody, newest first:');
            for (const x of log.slice().reverse().slice(0, full ? 80 : 12)) {
                lines.push(clock(x.at) + (x.place ? ', ' + x.place : '') + ': ' + f(x.scanned) + ' looked at, ' + f(x.added) + ' new, ' + f(x.had) + ' already in your results, ' +
                    f(x.seen) + ' found before and cleared, ' + f(x.miss) + ' not what you asked for' + (x.noage ? ' (' + f(x.noage) + ' with no readable age)' : '') +
                    (x.late ? ', ' + f(x.late) + ' read late' : '') + (x.end ? '. ' + x.end : ''));
            }
        }
        return lines;
    }
    async function renderHistory() {
        const box = document.getElementById('asl-history');
        if (!box) return;
        try { box.textContent = (await historyLines(false)).join('\n'); }
        catch (e) { box.textContent = 'The history could not be worked out: ' + ((e && e.message) || e); }
    }
    function lastSearchText() {
        let x = null;
        try { x = JSON.parse(localStorage.getItem(LAST_SEARCH_KEY) || 'null'); } catch (e) {}
        if (!plainObject(x) || !x.at) return '';
        return 'Last search' + (x.place ? ' (' + x.place + ')' : '') + ', ' + clock(x.at) + '. ' +
            tallyText(x.scanned, x.added, x.tally) + (x.why ? ' It ended because ' + x.why : x.note ? ' ' + x.note : '') +
            (x.sample ? ' A card with no readable age read: "' + x.sample + '"' : '');
    }
    // Why a person on FetLife's list was or was not taken, drawn on their own
    // card, so it can be checked against the person by looking. A tag is two
    // attributes and a stylesheet rule: nothing is added inside the card, so
    // its text reads the same afterwards.
    function tagWords(kind, p, params) {
        if (kind === 'new') return 'NEW - added';
        if (kind === 'had') return 'already in your results';
        if (kind === 'seen') return 'found before, since cleared';
        if (kind === 'noage') return 'no age shown';
        if (kind === 'age') return 'age ' + p.age + ' - you asked for ' + params.ageMin + ' to ' + params.ageMax;
        if (kind === 'gender') return 'sex ' + (p.genderCode || 'not shown') + ' - not one you ticked';
        if (kind === 'role') return 'role ' + (p.role || 'not shown') + ' - not one you ticked';
        if (kind === 'place') return 'not in "' + params.locFilter + '"';
        return kind;
    }
    function tagCard(card, kind, words) {
        try {
            if (getComputedStyle(card).position === 'static') card.style.position = 'relative';
            card.setAttribute('data-asl-kind', kind);
            card.setAttribute('data-asl-tag', words);
        } catch (e) { /* a card that cannot be tagged is still counted */ }
    }
    function renderLastSearch() {
        const el = document.getElementById('asl-last-search');
        if (el) el.textContent = lastSearchText();
    }

    // =====================
    // DISPLAY RESULTS
    // =====================
    function makePlaceholder() {
        const div = document.createElement('div');
        Object.assign(div.style, {width:'110px',height:'110px',borderRadius:'8px',background:'#333',display:'flex',alignItems:'center',justifyContent:'center',color:'#666',fontSize:'24px',flexShrink:'0'});
        div.textContent = '?';
        return div;
    }

    // checkedAt has been written two ways: Date.now() by the activity check and
    // an ISO string by the background refresh. "Recently checked" subtracted
    // them raw, and subtracting strings gives NaN - a comparator that returns
    // NaN leaves the order alone, so that sort has been doing nothing at all.
    // Parse whatever is there; new writes are ISO, matching the field table.
    function timeOf(v) {
        if (!v) return 0;
        if (typeof v === 'number') return v;
        const t = new Date(v).getTime();
        return isNaN(t) ? 0 : t;
    }

    // EVERY RESULT HAS A NUMBER: the order it was found in. 1 is the first
    // person this library ever found and the highest number is the newest, so
    // "Newest first" counts down to 1. It is worked out from the whole library
    // each time a list is drawn, never stored - so it is the same on every tab
    // and under every filter, and it only shifts when people are removed.
    const foundOrder = (a, b) => ((a.batch || 0) - (b.batch || 0)) || ((a.foundAt || 0) - (b.foundAt || 0)) ||
        (a.nickname < b.nickname ? -1 : a.nickname > b.nickname ? 1 : 0);
    let resultNumber = new Map();
    function numberResults(all) {
        resultNumber = new Map([...all].sort(foundOrder).map((p, i) => [p.nickname, i + 1]));
    }

    function sortProfiles(list, sortMode) {
        const sorted = [...list];
        if (sortMode === 'newest') {
            sorted.sort((a, b) => foundOrder(b, a));
        } else if (sortMode === 'age-asc') {
            sorted.sort((a, b) => (a.age || 999) - (b.age || 999));
        } else if (sortMode === 'age-desc') {
            sorted.sort((a, b) => (b.age || 0) - (a.age || 0));
        } else if (sortMode === 'checked') {
            sorted.sort((a, b) => timeOf(b.checkedAt) - timeOf(a.checkedAt));
        } else { // 'activity'
            sorted.sort((a, b) => timeOf(b.lastActivity) - timeOf(a.lastActivity));
        }
        return sorted;
    }

    // Deleted (404) and private (401/403) profiles are permanent dead ends.
    // They stay in the database - nothing is thrown away unasked - but they are
    // kept out of both lists unless the user asks for them, so a review list
    // is people who can actually be reviewed.
    function isDeadEnd(p) {
        return !!(p.gone || p.restricted);
    }

    // ---- narrowing a list -------------------------------------------------
    function readViewFilters(prefix) {
        const v = k => ((document.getElementById(prefix + k) || {}).value || '').trim();
        return { ageMin: parseInt(v('amin'), 10) || null, ageMax: parseInt(v('amax'), 10) || null,
                 loc: v('loc').toLowerCase(), role: v('role').toLowerCase(), mark: v('mark') || 'any' };
    }

    // Skipped people are out of every list except the one that asks for them.
    // A person whose age is not known cannot be said to fall inside a range,
    // so an age filter leaves them out. Several places can be given, comma
    // separated, and any one of them matching is enough.
    function applyViewFilters(list, f) {
        const places = (f.loc || '').split(',').map(t => t.trim()).filter(Boolean);
        return list.filter(p => {
            if (f.ageMin && !(p.age >= f.ageMin)) return false;
            if (f.ageMax && !(p.age <= f.ageMax)) return false;
            if (places.length && !places.some(t => (p.location || '').toLowerCase().includes(t))) return false;
            if (f.role && !(p.role || '').toLowerCase().includes(f.role)) return false;
            if (f.mark === 'skipped') return !!p.skipped;
            if (p.skipped) return false;
            if (f.mark === 'starred') return !!p.starred;
            if (f.mark === 'messaged') return !!p.messaged;
            if (f.mark === 'unmessaged') return !p.messaged;
            if (f.mark === 'followed') return !!p.followed;
            if (f.mark === 'unfollowed') return !p.followed;
            if (f.mark === 'untouched') return !p.followed && !p.messaged;
            return true;
        });
    }

    function viewFilterBits(f) {
        const bits = [];
        if (f.ageMin && f.ageMax) bits.push('age ' + f.ageMin + '-' + f.ageMax);
        else if (f.ageMin) bits.push('age ' + f.ageMin + '+');
        else if (f.ageMax) bits.push('age up to ' + f.ageMax);
        if (f.loc) bits.push('in "' + f.loc + '"');
        if (f.role) bits.push('role "' + f.role + '"');
        const marks = { starred: 'starred', messaged: 'messaged', unmessaged: 'not messaged yet', skipped: 'skipped',
                        followed: 'following', unfollowed: 'not followed yet', untouched: 'not followed or messaged' };
        if (marks[f.mark]) bits.push(marks[f.mark]);
        return bits;
    }

    function activeOf(results) {
        const activityDays = parseInt((document.getElementById('asl-activity') || {}).value) || 90;
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - activityDays);
        return results.filter(p => p.activityChecked && p.lastActivity && new Date(p.lastActivity) >= cutoff);
    }

    // What a tab shows, and how to say what it has been narrowed to. The
    // lists are drawn from this and the re-check buttons act on this, so the
    // two cannot disagree about who is on screen.
    function viewOf(tab, base) {
        const ids = tab === 'active'
            ? { batch: 'asl-active-batch', find: 'asl-active-find', dead: 'asl-active-show-hidden', f: 'asl-af-' }
            : { batch: 'asl-batch', find: 'asl-find', dead: 'asl-show-hidden', f: 'asl-f-' };
        const q = ((document.getElementById(ids.find) || {}).value || '').trim().toLowerCase();
        const showDead = !!(document.getElementById(ids.dead) || {}).checked;
        const dead = base.filter(isDeadEnd).length;
        const pool = showDead ? base : base.filter(p => !isDeadEnd(p));
        const batch = syncBatchOptions(ids.batch, batchSummaries(pool));
        const f = readViewFilters(ids.f);
        let named = batch === 'all' ? pool : pool.filter(p => String(p.batch || 0) === batch);
        if (q) named = named.filter(p => (p.nickname || '').toLowerCase().includes(q));
        const list = applyViewFilters(named, f);
        const skippedHidden = f.mark === 'skipped' ? 0
            : applyViewFilters(named, Object.assign({}, f, { mark: 'skipped' })).length;
        const fBits = viewFilterBits(f);
        const bits = [];
        if (batch !== 'all') bits.push(batch === '0' ? 'earlier results' : 'Search ' + batch);
        if (q) bits.push('matching "' + q + '"');
        bits.push(...fBits);
        const hiddenBits = [];
        if (!showDead && dead) hiddenBits.push(dead + ' deleted/private hidden');
        if (skippedHidden) hiddenBits.push(skippedHidden + ' skipped hidden');
        const scope = (batch !== 'all' && !q && !fBits.length)
            ? (batch === '0' ? 'earlier results' : 'Search ' + batch) : 'the people shown';
        return { list, bits, hiddenBits, batch, dead, scope, narrowed: bits.length > 0 };
    }

    // One entry per search run, newest first. There is no stored batch
    // timestamp, so the date is the earliest thing that search found.
    function batchSummaries(list) {
        const map = new Map();
        for (const p of list) {
            const key = p.batch || 0;
            let b = map.get(key);
            if (!b) { b = { batch: key, count: 0, first: Infinity, pages: '' }; map.set(key, b); }
            b.count++;
            if (p.foundAt && p.foundAt < b.first) b.first = p.foundAt;
            if (!b.pages && p.batchPages) b.pages = p.batchPages;
        }
        return [...map.values()].sort((a, b) => b.batch - a.batch);
    }

    function batchLabel(b) {
        if (!b.batch) return 'Earlier results (' + b.count + ')';
        let when = '';
        if (b.first !== Infinity) {
            const d = new Date(b.first);
            const opts = { month: 'short', day: 'numeric' };
            if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
            when = ' \u00b7 ' + d.toLocaleDateString('en-US', opts);
        }
        return 'Search ' + b.batch + when + ' (' + b.count + ')';
    }

    // Rebuild a search dropdown only when the searches behind it have actually
    // changed, so a redraw never yanks the list out from under an open select.
    // The chosen search survives the redraw; if it no longer has anything in
    // this list, the view falls back to All rather than showing nothing.
    function syncBatchOptions(selectId, summaries) {
        const sel = document.getElementById(selectId);
        if (!sel) return 'all';
        const sig = summaries.map(b => b.batch + ':' + b.count).join('|');
        if (sel.dataset.sig !== sig) {
            const want = sel.value || 'all';
            sel.innerHTML = '';
            const all = document.createElement('option');
            all.value = 'all';
            all.textContent = 'All searches';
            sel.appendChild(all);
            for (const b of summaries) {
                const o = document.createElement('option');
                o.value = String(b.batch);
                o.textContent = batchLabel(b);
                sel.appendChild(o);
            }
            sel.dataset.sig = sig;
            sel.value = [...sel.options].some(o => o.value === want) ? want : 'all';
        }
        return sel.value || 'all';
    }

    // When a stored avatar URL fails to load it has expired. Clear it (batched)
    // so the "missing photos" count reflects what's actually broken.
    const brokenAvatarQueue = new Set();
    let brokenFlushTimer = null;
    function markAvatarBroken(nickname) {
        brokenAvatarQueue.add(nickname);
        if (brokenFlushTimer) clearTimeout(brokenFlushTimer);
        brokenFlushTimer = setTimeout(async () => {
            const names = [...brokenAvatarQueue];
            brokenAvatarQueue.clear();
            brokenFlushTimer = null;
            try {
                await dbDeleteAvatars(names);
                console.log('[ASL] Cleared', names.length, 'dead avatar URLs');
            } catch(e) { console.error('[ASL] markAvatarBroken failed:', e); }
        }, 1500);
    }

    // =====================
    // AUTOMATIC PHOTO FILLING
    // =====================
    // Photos fill themselves in for whatever is on screen. There is nothing to
    // click and nothing to know: a card drawn without a picture puts itself in
    // a queue, and the queue is worked through slowly in the background.

    // The rule that keeps the wrong face off a profile: a picture belongs to
    // one person. FetLife draws YOUR avatar in the header of every page, so it
    // appears on everyone's profile — and if an attachment ever gets offered
    // for a second person, it is chrome, and refused from then on.
    async function saveAvatar(nickname, avatar, sourceUrl) {
        const id = sourceUrl ? attachmentId(sourceUrl) : null;
        if (id) {
            const owner = readJson(ID_OWNER_KEY, {});
            if (owner[id] && owner[id] !== nickname) {
                const chrome = new Set(readJson(CHROME_IDS_KEY, []));
                chrome.add(id);
                writeJson(CHROME_IDS_KEY, [...chrome]);
                console.log('[ASL] Refused shared picture', id, 'for', nickname);
                return false;
            }
            owner[id] = nickname;
            writeJson(ID_OWNER_KEY, owner);
        }
        const rec = await dbGetResult(nickname);
        if (!rec) return false;
        rec.avatar = avatar;
        await dbPutResults([rec]);
        return true;
    }

    const photoQueue = [];
    const photoQueued = new Set();
    let photoWorkerRunning = false;
    let activityCheckRunning = false;
    // True while a search is collecting people. The photo worker waits for it
    // the same way it waits for an activity check.
    let crawlRunning = false;
    // How many requests the meter has seen the page make for a search.
    let crawlSeen = 0;
    // The live panel, button and banner. Anything on screen with their ids
    // that is not these objects is a dead copy.
    let uiPanel = null;
    let uiButton = null;
    let bannerEl = null;
    let bannerBusy = false;

    // A profile whose picture could not be found is not retried for a week.
    // Without this, every redraw re-queues the same hopeless profiles and the
    // queue never drains.
    const PHOTO_RETRY_MS = 7 * 86400000;
    // How old an activity date may get before a visible card refreshes it.
    // Profiles never checked at all are left to the Check Activity button,
    // which is the deliberate, interruptible job with its own progress bar.
    const STALE_ACTIVITY_MS = 14 * 86400000;
    // However a refresh turns out, don't attempt the same profile again for a
    // day. Otherwise a profile that cannot be refreshed re-queues on every
    // redraw and the worker never gets past it.
    const REFRESH_COOLDOWN_MS = 86400000;

    // The worker is kicked on the next tick, never synchronously.
    //
    // queuePhoto is called from inside buildProfileCard, which runs BEFORE the
    // caller appends the card to the page. startPhotoWorker runs synchronously
    // up to its first await, so a worker started here inspected a placeholder
    // that was not in the document yet, judged the card scrolled away, and
    // threw the job out. Every card drawn without a photo was discarded that
    // way, one after another, which is why photos never filled themselves in
    // and why the queue always read as empty while the cards sat on "waiting".
    //
    // A timeout of 0 is enough: the whole render is synchronous, so by the time
    // it fires every card is in the document.
    let photoKick = null;
    const panelOpen = () => !!(uiPanel && uiPanel.isConnected && uiPanel.classList.contains('open'));
    // One tab fetches photos at a time. The tab holding the lease keeps it
    // fresh; another takes over when it has gone quiet for twenty seconds.
    function photoLease() {
        const now = Date.now();
        const l = readJson(PHOTO_LEASE_KEY, null);
        if (l && l.id !== TAB_ID && now - l.t < 90000) return false;
        writeJson(PHOTO_LEASE_KEY, { id: TAB_ID, t: now });
        return true;
    }
    function kickPhotoWorker() {
        if (photoKick) return;
        photoKick = setTimeout(() => { photoKick = null; startPhotoWorker(); }, 0);
    }

    function queuePhoto(nickname, placeholder, lastTried, card, activityDays) {
        if (!nickname || photoQueued.has(nickname)) return;
        if (lastTried && Date.now() - new Date(lastTried).getTime() < PHOTO_RETRY_MS) {
            if (placeholder) placeholder.title = 'No photo found for this profile';
            return;
        }
        photoQueued.add(nickname);
        photoQueue.push({ nickname, placeholder, card, activityDays });
        setPlaceholderState(placeholder, 'waiting');
        updatePhotoStatus();
        kickPhotoWorker();
    }

    // The background refresh only ever works on what is drawn on screen, so
    // narrowing the list to one search is also what points the worker at that
    // search. Jobs left over from the previous view are re-pointed at the
    // redrawn card when the same person is still listed, and dropped when they
    // are not - otherwise the worker spends its requests on profiles nobody
    // is looking at any more.
    function prunePhotoQueue(liveCards) {
        if (!photoQueue.length) return;
        let dropped = 0;
        for (let i = photoQueue.length - 1; i >= 0; i--) {
            const job = photoQueue[i];
            if (job.card && job.card.isConnected) continue;
            const fresh = liveCards.get(job.nickname);
            if (fresh) {
                job.card = fresh;
                job.placeholder = fresh.querySelector('a.av > div');
                setPlaceholderState(job.placeholder, 'waiting');
            } else {
                photoQueue.splice(i, 1);
                photoQueued.delete(job.nickname);
                dropped++;
            }
        }
        if (dropped) updatePhotoStatus();
    }

    // The card itself says where it is up to, so "which ones are loading?" is
    // answerable by looking at the list rather than inferring it.
    function setPlaceholderState(el, state) {
        if (!el || el.tagName === 'IMG') return;
        if (state === 'waiting') {
            el.textContent = '\u22ef';
            el.style.color = '#667';
            el.title = 'Waiting to load photo';
        } else if (state === 'loading') {
            el.textContent = '\u25cf';
            el.style.color = '#6bf';
            el.title = 'Loading photo now';
        } else {
            el.textContent = '?';
            el.style.color = '#666';
            el.title = 'No photo found for this profile';
        }
    }

    function photoDelay() {
        const el = id => (document.getElementById(id) || {}).value;
        const min = Math.max(GAP_FLOOR_MS, (parseFloat(el('asl-act-min')) || 5) * 1000);
        const max = (parseFloat(el('asl-act-max')) || 9) * 1000;
        return randomDelay(min, Math.max(max, min + 1));
    }

    async function startPhotoWorker() {
        if (photoWorkerRunning) return;
        photoWorkerRunning = true;
        try {
            while (photoQueue.length && !lockoutDetected) {
                // A lockout, or the rest after one: drop the lot. `lockoutDetected`
                // above only lives as long as this page; the hold outlives it, so
                // a reload during a lockout no longer sends one more request.
                if (lockedOutPage() && !stoodDown) standDownForLockout();
                if (holdNow() || lockedOutPage()) { photoQueue.length = 0; photoQueued.clear(); updatePhotoStatus(); break; }
                // The activity check is the job the user actually asked for.
                // Never make requests alongside it.
                if (activityCheckRunning || crawlRunning) { updatePhotoStatus(); await sleep(5000); continue; }
                // Photos are fetched for cards somebody is LOOKING at. Every
                // FetLife tab used to fetch them, panel open or shut, visible
                // or not - requests nobody asked for, from several tabs at once.
                // "Looking at" means the card is drawn: a panel remembered open
                // on its Search tab used to fetch photos for a list nobody saw.
                const next = photoQueue[0];
                const drawn = !next.card || !next.card.isConnected || next.card.getClientRects().length > 0;
                if (!panelOpen() || document.hidden || !drawn || budgetWaitMs() > 0 || !photoLease()) { updatePhotoStatus(); await sleep(TEST_HOOKS.photoIdleMs || 4000); continue; }
                const job = photoQueue.shift();
                photoQueued.delete(job.nickname);
                // Skip anything scrolled or filtered off the list since queuing.
                if (job.placeholder && !job.placeholder.isConnected) { updatePhotoStatus(); continue; }
                setPlaceholderState(job.placeholder, 'loading');
                updatePhotoStatus();
                let res = null;
                const trace = [];
                try { res = await photoPipeline(job.nickname, trace); }
                catch(e) { console.error('[ASL] photo fill failed for', job.nickname, e); }
                if (res && res.lockedOut) {
                    lockoutDetected = true;
                    break;
                }
                if (res && res.lastActivity) await saveActivity(job.nickname, res.lastActivity);
                let saved = false;
                if (res && res.avatar) {
                    saved = await saveAvatar(job.nickname, res.avatar, res.sourceUrl);
                }
                if (!saved) {
                    setPlaceholderState(job.placeholder, 'none');
                    // The pipeline already narrates every step; keep the last
                    // one so the card can say why instead of showing a "?".
                    await markPhotoTried(job.nickname, trace[trace.length - 1]);
                }
                await stampRefreshed(job.nickname);
                // Redraw the card from the stored record so the picture AND the
                // refreshed "last active" line are both current.
                if (job.card && job.card.isConnected) {
                    const fresh = await dbGetResult(job.nickname);
                    const pic = await dbGetAvatar(job.nickname);
                    if (fresh) job.card.replaceWith(buildProfileCard(fresh, job.activityDays, pic));
                } else if (saved && job.placeholder && job.placeholder.isConnected) {
                    job.placeholder.replaceWith(makeAvatarImg(job.nickname, res.avatar));
                }
                updatePhotoStatus();
                if (photoQueue.length) await sleep(photoDelay());
            }
        } finally {
            photoWorkerRunning = false;
            updatePhotoStatus();
        }
    }

    // Record a freshly-read activity date from the same request the photo
    // came out of, so the list's "last active" does not drift out of date
    // while the photos are being brought up to date.
    async function saveActivity(nickname, date) {
        try {
            const rec = await dbGetResult(nickname);
            if (!rec) return;
            const known = rec.lastActivity ? new Date(rec.lastActivity) : null;
            if (known && known >= date) return;
            rec.lastActivity = date.toISOString();
            rec.activityChecked = true;
            rec.checkedAt = new Date().toISOString();
            rec.activityError = null;
            await dbPutResults([rec]);
        } catch(e) { console.error('[ASL] saveActivity failed:', e); }
    }

    async function stampRefreshed(nickname) {
        try {
            const rec = await dbGetResult(nickname);
            if (!rec) return;
            rec.refreshTried = new Date().toISOString();
            await dbPutResults([rec]);
        } catch(e) { console.error('[ASL] stampRefreshed failed:', e); }
    }

    // photoTried is a week-long "don't ask again". Every one of those verdicts
    // was reached while genuine avatars were being refused, so they have to go
    // with the blacklist that caused them.
    async function clearPhotoGiveUps() {
        try {
            const all = await dbGetAllResults();
            const stale = all.filter(p => p.photoTried || p.photoReason);
            if (!stale.length) return;
            for (const p of stale) { p.photoTried = null; p.photoReason = null; }
            await dbPutResults(stale);
            console.log('[ASL] Reset', stale.length, 'give-up-on-photo marks');
        } catch(e) { console.error('[ASL] clearPhotoGiveUps failed:', e); }
    }

    async function markPhotoTried(nickname, reason) {
        try {
            const rec = await dbGetResult(nickname);
            if (!rec) return;
            rec.photoTried = new Date().toISOString();
            // Say WHY, on the card. A silent "?" is indistinguishable from a
            // profile that simply has no picture.
            if (reason) rec.photoReason = String(reason).slice(0, 90);
            await dbPutResults([rec]);
        } catch(e) { console.error('[ASL] markPhotoTried failed:', e); }
    }

    function updatePhotoStatus() {
        const el = document.getElementById('asl-photo-status');
        if (!el) return;
        const left = photoQueue.length + (photoWorkerRunning ? 1 : 0);
        if (lockoutDetected) {
            el.textContent = 'Photo loading stopped — FetLife locked you out.';
        } else if ((activityCheckRunning || crawlRunning) && left) {
            el.textContent = 'Background refresh paused until the ' +
                (crawlRunning ? 'search' : 'activity check') + ' finishes — ' + left + ' waiting.';
        } else if (left) {
            el.textContent = 'Refreshing photos & activity… ' + left +
                ' to go. The blue dot is the one loading now.';
        } else {
            el.textContent = '';
        }
    }

    function makeAvatarImg(nickname, src) {
        // A stored picture that is still a link, not a saved copy, would be
        // fetched from FetLife's picture servers to draw it. During a hold
        // nothing is fetched from FetLife at all.
        if (!/^data:/i.test(src || '') && holdNow()) return makePlaceholder();
        const img = document.createElement('img');
        img.src = src;
        img.alt = '';
        img.loading = 'lazy';
        img.addEventListener('error', function() {
            const ph = makePlaceholder();
            this.replaceWith(ph);
            // Held or offline, a picture failing proves nothing about its
            // link: keep it, and ask for nothing.
            if (holdNow() || navigator.onLine === false) return;
            // The stored link has expired. Drop it and let the filler redo it.
            markAvatarBroken(nickname);
            queuePhoto(nickname, ph);  // an expired link always deserves a retry
        });
        return img;
    }

    function buildProfileCard(p, activityDays, avatar) {
        const d = document.createElement('div');
        d.className = 'asl-r';
        d.dataset.nick = p.nickname;
        // Pictures are looked up for the cards being drawn and handed in. A
        // record written before the split still carries its own, so read both
        // and a half-moved library still draws every face it has.
        const pic = avatar || p.avatar || '';
        const avLink = document.createElement('a');
        avLink.className = 'av';
        avLink.href = p.url;
        avLink.target = '_blank';
        let ph = null;
        if (pic) {
            avLink.appendChild(makeAvatarImg(p.nickname, pic));
        } else {
            // No picture yet — show a placeholder and have the background
            // filler replace it in place once it has one.
            ph = makePlaceholder();
            avLink.appendChild(ph);
        }
        // Only a MISSING picture is fetched in the background. A card whose
        // activity date had gone stale (checked more than two weeks ago) used
        // to be re-fetched too, just for being drawn: up to two requests a card,
        // fifty cards a list, in every tab, that nobody had asked for. Bringing
        // dates up to date is what the re-check buttons are for (2026-12-17).
        const cooling = p.refreshTried &&
            Date.now() - new Date(p.refreshTried).getTime() < REFRESH_COOLDOWN_MS;
        if (!pic && !cooling) {
            queuePhoto(p.nickname, ph, p.photoTried, d, activityDays);
        }
        // A missing photo that will not say why is the same shape as a profile
        // that has none. Name it.
        const photoNote = (!pic && p.photoReason)
            ? `<div class="m" style="color:#b86">No photo: ${esc(p.photoReason)}</div>` : '';
        const meta = [p.age||'', p.gender||'', p.role||''].filter(Boolean).join(' / ');
        // A conversation seen in the inbox is not dated as a message: the day
        // it was noticed is not the day anything was written.
        const shortDay = iso => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        const messagedNote = !p.messaged ? ''
            : p.messagedVia === 'inbox' ? '<div class="m" style="color:#6c6">In your inbox</div>'
            : `<div class="m" style="color:#6c6">Messaged ${shortDay(p.messaged)}</div>`;
        const followNote = p.followed ? '<div class="m" style="color:#7ad">Following</div>' : '';
        let activityLine = '';
        if (p.activityChecked) {
            if (p.lastActivity) {
                const dd = new Date(p.lastActivity);
                const dateStr = dd.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
                const daysAgo = Math.floor((Date.now() - dd.getTime()) / 86400000);
                const isRecent = daysAgo <= (activityDays || 90);
                activityLine = `<div class="m ${isRecent ? 'active' : 'inactive'}">Last active: ${dateStr} (${daysAgo}d ago)</div>`;
            } else if (p.activityError) {
                const label = p.gone ? 'Account deleted or renamed (404)'
                            : p.restricted ? 'Activity is private (' + p.activityError + ')'
                            : 'Activity check failed (' + p.activityError + ')';
                activityLine = `<div class="m inactive">${label}</div>`;
            } else {
                activityLine = `<div class="m inactive">No activity found</div>`;
            }
        }
        d.appendChild(avLink);
        const num = resultNumber.get(p.nickname);
        const numHtml = num ? `<span class="num" title="Result number ${num}: the order it was found in, 1 being the oldest" style="color:#789;font-size:11px;margin-right:5px">#${num.toLocaleString('en-US')}</span>` : '';
        const infoHtml = `<div class="i">${numHtml}<a href="${esc(p.url)}" target="_blank">${esc(p.nickname)}</a>${meta?`<div class="m">${esc(meta)}</div>`:''}${p.location?`<div class="m">${esc(p.location)}</div>`:''}${activityLine}${followNote}${messagedNote}${photoNote}</div><div class="act"><a href="${esc(p.url)}" target="_blank">Profile</a><a href="https://fetlife.com/conversations/new?with=${esc(p.nickname)}" target="_blank">Message</a>` +
            `<a href="#" data-mark="starred" style="color:${p.starred ? '#eb4' : '#89a'}">${p.starred ? '\u2605 Starred' : '\u2606 Star'}</a>` +
            `<a href="#" data-mark="messaged" style="color:${p.messaged ? '#6c6' : '#89a'}">${p.messaged ? '\u2713 Messaged' : 'Mark messaged'}</a>` +
            `<a href="#" data-mark="skipped" style="color:#89a">${p.skipped ? 'Unskip' : 'Skip'}</a></div>`;
        d.insertAdjacentHTML('beforeend', infoHtml);
        if (p.starred) d.style.borderLeft = '3px solid #eb4';
        // What has been done about this person. Nothing else in the tool
        // remembers that someone was already written to, or ruled out.
        d.querySelectorAll('a[data-mark]').forEach(a => a.addEventListener('click', e => {
            e.preventDefault();
            toggleMark(p.nickname, a.getAttribute('data-mark'), activityDays);
        }));
        return d;
    }

    // Flip one mark on one person and redraw their card wherever it is shown,
    // in place, so marking somebody half way down a list does not throw the
    // list back to the top. A card leaves the list only when its new state no
    // longer belongs there: skipped in an ordinary list, or unskipped in the
    // list of skipped people.
    async function toggleMark(nickname, mark, activityDays) {
        const rec = await dbGetResult(nickname);
        if (!rec) return;
        if (mark === 'messaged') { rec.messaged = rec.messaged ? null : new Date().toISOString(); delete rec.messagedVia; }
        else if (mark === 'starred' || mark === 'skipped') rec[mark] = !rec[mark];
        else return;
        await dbPutResults([rec]);
        await redrawCards(rec, activityDays);
    }

    // Redraw one person's card wherever it is on screen, in place.
    async function redrawCards(rec, activityDays) {
        const cards = [...document.querySelectorAll('#asl .asl-r[data-nick]')].filter(el => el.dataset.nick === rec.nickname);
        if (!cards.length) return;
        const days = activityDays || parseInt((document.getElementById('asl-activity') || {}).value) || 90;
        const pic = await dbGetAvatar(rec.nickname);
        for (const el of cards) {
            if (!el.isConnected) continue;
            const prefix = el.closest('#asl-active-res') ? 'asl-af-' : 'asl-f-';
            const showingSkipped = ((document.getElementById(prefix + 'mark') || {}).value) === 'skipped';
            if (!!rec.skipped !== showingSkipped) el.remove();
            else el.replaceWith(buildProfileCard(rec, days, pic));
        }
    }

    async function renderProfileList(containerId, profiles, sortMode, activityDays, showBatchDividers) {
        const container = document.getElementById(containerId);
        if (!container) return;
        container.innerHTML = '';
        const sorted = sortProfiles(profiles, sortMode);
        const PAGE_SIZE = 50;
        const loadMoreId = containerId + '-more';
        let shown = 0;

        async function renderBatch() {
            const batch = sorted.slice(shown, shown + PAGE_SIZE);
            // Claim this page before awaiting, so a double-click on Load More
            // cannot draw the same fifty profiles twice.
            const from = shown;
            shown += batch.length;
            const pics = await dbGetAvatars(batch.map(p => p.nickname));
            let currentBatch = from > 0 ? (sorted[from - 1] || {}).batch : null;
            for (const p of batch) {
                if (showBatchDividers && sortMode === 'newest' && p.batch && p.batch !== currentBatch) {
                    currentBatch = p.batch;
                    const divider = document.createElement('div');
                    divider.className = 'asl-batch-divider';
                    divider.textContent = '— Search ' + p.batch + ' (pages ' + (p.batchPages || '?') + ') —';
                    container.appendChild(divider);
                }
                container.appendChild(buildProfileCard(p, activityDays, pics.get(p.nickname)));
            }
            const oldBtn = document.getElementById(loadMoreId);
            if (oldBtn) oldBtn.remove();
            if (shown < sorted.length) {
                const btn = document.createElement('button');
                btn.id = loadMoreId;
                btn.className = 'asl-b';
                btn.style.background = '#47a';
                btn.style.color = '#fff';
                btn.textContent = 'Load More (' + (sorted.length - shown) + ' remaining)';
                btn.addEventListener('click', () => { renderBatch(); });
                container.appendChild(btn);
            }
        }
        await renderBatch();
    }

    async function loadAndDisplayResults() {
        const results = await dbGetAllResults();
        numberResults(results);
        const activityDays = parseInt(document.getElementById('asl-activity').value) || 90;
        const total = results.length;
        const checkedCount = results.filter(p => p.activityChecked).length;
        const uncheckedCount = total - checkedCount;
        const active = activeOf(results);

        // What each tab shows. The Check Activity, export and clean-up buttons
        // still act on the whole library; only the re-check buttons act on a
        // narrowed list, and they say so in their own labels.
        const rv = viewOf('results', results);
        const av = viewOf('active', active);
        const shownResults = rv.list;
        const shownActive = av.list;

        const rAll = rv.bits.concat(rv.hiddenBits);
        const aAll = av.bits.concat(av.hiddenBits);
        const rcount = document.getElementById('asl-rcount');
        if (rcount) rcount.textContent = total === 0 ? 'No results yet.'
            : (rAll.length ? 'Showing ' + shownResults.length + ' of ' + total + ' \u00b7 ' + rAll.join(' \u00b7 ')
                  : total + ' total \u00b7 ' + checkedCount + ' checked \u00b7 ' + uncheckedCount + ' unchecked');
        const acount = document.getElementById('asl-active-count');
        if (acount) acount.textContent = aAll.length
            ? 'Showing ' + shownActive.length + ' of ' + active.length + ' active \u00b7 ' + aAll.join(' \u00b7 ')
            : active.length + ' active profiles';

        // The "show deleted & private" checkboxes only appear when there is
        // something behind them.
        const setDeadToggle = (wrapId, nId, n) => {
            const wrap = document.getElementById(wrapId);
            const nEl = document.getElementById(nId);
            if (wrap) wrap.style.display = n ? 'block' : 'none';
            if (nEl) nEl.textContent = String(n);
        };
        setDeadToggle('asl-hidden-wrap', 'asl-hidden-n', rv.dead);
        setDeadToggle('asl-active-hidden-wrap', 'asl-active-hidden-n', av.dead);

        // Which nicknames have a photo. Keys only, so this stays cheap.
        const picKeys = await dbGetAvatarKeys();

        // What the database actually holds for the list on screen. "Is this
        // working?" should be answerable by reading the panel, not by guessing
        // from the cards that happen to be scrolled into view.
        const health = document.getElementById('asl-health');
        if (health) {
            const pool = shownResults;
            if (!pool.length) { health.textContent = ''; }
            else {
                const withPic = pool.filter(p => picKeys.has(p.nickname)).length;
                const checked = pool.filter(p => p.activityChecked).length;
                const dated = pool.filter(p => p.lastActivity).length;
                const errs = {};
                for (const p of pool) {
                    if (p.activityChecked && p.activityError) {
                        const k = String(p.activityError);
                        errs[k] = (errs[k] || 0) + 1;
                    }
                }
                const errBits = Object.keys(errs).sort((a, b) => errs[b] - errs[a])
                    .map(k => errs[k] + ' x ' + k);
                const parts = [
                    withPic + ' of ' + pool.length + ' have a photo',
                    checked + ' checked',
                    dated + ' with a date',
                ];
                if (errBits.length) parts.push('failed: ' + errBits.join(', '));
                const never = pool.length - checked;
                if (never) parts.push(never + ' never checked');
                health.textContent = parts.join('  \u00b7  ');
            }
        }
        const rtab = document.getElementById('asl-rtab-count');
        if (rtab) rtab.textContent = total ? ('(' + total + ')') : '';
        const atab = document.getElementById('asl-atab-count');
        if (atab) atab.textContent = active.length ? ('(' + active.length + ')') : '';

        // Buttons
        const checkBtn = document.getElementById('asl-check-activity');
        if (checkBtn) {
            checkBtn.style.display = total ? 'block' : 'none';
            checkBtn.textContent = 'Check Activity (' + uncheckedCount + ' unchecked)';
        }
        // Retry-failed button: only show when there are errored checks
        const failedCount = results.filter(p => p.activityChecked && p.activityError && !p.gone && !p.restricted).length;
        const retryBtn = document.getElementById('asl-retry-failed');
        if (retryBtn) {
            retryBtn.style.display = failedCount > 0 ? 'block' : 'none';
            retryBtn.textContent = 'Retry Failed Checks (' + failedCount + ')';
        }
        const csvBtn = document.getElementById('asl-csv');
        if (csvBtn) csvBtn.style.display = total ? 'block' : 'none';
        const clearBtn = document.getElementById('asl-clear');
        if (clearBtn) clearBtn.style.display = total ? 'block' : 'none';

        // The re-check buttons. Each acts on exactly the list its tab shows,
        // and the count on it is the count it will do: the skip box is
        // applied here by the same test the run applies.
        const freshAfter = freshCheckCutoff();
        const setRecheck = (view, btnId, wrapId, skipId, show) => {
            const btn = document.getElementById(btnId);
            const wrap = document.getElementById(wrapId);
            const set = view.list.filter(p => !isDeadEnd(p));
            const visible = show && set.length > 0;
            if (wrap) wrap.style.display = visible ? 'block' : 'none';
            if (!btn) return;
            btn.style.display = visible ? 'block' : 'none';
            const skipOn = !!(document.getElementById(skipId) || {}).checked;
            const todo = skipOn ? set.filter(p => needsRecheck(p, picKeys, freshAfter)).length : set.length;
            btn.textContent = todo === set.length
                ? 'Re-check ' + view.scope + ' (' + todo + ' profile' + (todo === 1 ? '' : 's') + ')'
                : 'Re-check ' + view.scope + ' (' + todo + ' of ' + set.length + ' profiles)';
        };
        // On Results an un-narrowed list is the whole library, which is what
        // Check Activity is for. On Active, refreshing everyone is ordinary.
        setRecheck(rv, 'asl-recheck-batch', 'asl-recheck-batch-skip-wrap', 'asl-recheck-batch-skip', rv.narrowed);
        setRecheck(av, 'asl-active-recheck', 'asl-active-recheck-skip-wrap', 'asl-active-recheck-skip', true);

        // Always the whole set, and it says the number out loud.
        const goneCount = results.filter(p => p.gone).length;
        const goneBtn = document.getElementById('asl-remove-gone');
        if (goneBtn) {
            goneBtn.style.display = goneCount ? 'block' : 'none';
            goneBtn.textContent = 'Remove ' + goneCount + ' deleted account' + (goneCount === 1 ? '' : 's');
        }

        // Render both lists
        const resultsSort = (document.getElementById('asl-sort') || {}).value || 'newest';
        const activeSort = (document.getElementById('asl-active-sort') || {}).value || 'checked';
        // Dividers only earn their place when more than one search is in view.
        await renderProfileList('asl-res', shownResults, resultsSort, activityDays, rv.batch === 'all');
        await renderProfileList('asl-active-res', shownActive, activeSort, activityDays, av.batch === 'all');

        const liveCards = new Map();
        for (const el of document.querySelectorAll('#asl .asl-r[data-nick]')) {
            if (!liveCards.has(el.dataset.nick)) liveCards.set(el.dataset.nick, el);
        }
        prunePhotoQueue(liveCards);
    }

    // =====================
    // BACKUP AND RESTORE
    // =====================
    // The library lives in this browser's IndexedDB and nowhere else: a new
    // computer started from nothing and 29,013 profiles were gone (2026-12).
    // A backup is one text file, a line per thing, so it can be written and
    // read back in pieces however big the library is - photos for thirty
    // thousand people do not fit comfortably in one string.
    //   {"asl_backup":1,...}            the first line
    //   {"t":"r","d":{...record}}       a profile
    //   {"t":"s","d":[nick,...]}        names already seen
    //   {"t":"a","n":nick,"a":dataURI}  a photo
    //   {"t":"p","d":[...places]}       the place list
    function backupStatus(text) {
        const el = document.getElementById('asl-backup-status');
        if (el) el.textContent = text;
    }

    async function backupLibrary() {
        const withPics = !!(document.getElementById('asl-backup-pics') || {}).checked;
        backupStatus('Gathering the library...');
        const results = await dbGetAllResults();
        const seen = [...await dbGetSeenNicknames()];
        const parts = [];
        const line = o => parts.push(JSON.stringify(o) + '\n');
        line({ asl_backup: 1, made: new Date().toISOString(), profiles: results.length,
               seen: seen.length, photos: withPics });
        for (const r of results) {
            const copy = Object.assign({}, r);
            delete copy.avatar;
            line({ t: 'r', d: copy });
        }
        for (let i = 0; i < seen.length; i += 500) line({ t: 's', d: seen.slice(i, i + 500) });
        let photos = 0;
        if (withPics) {
            const keys = [...await dbGetAvatarKeys()];
            for (let i = 0; i < keys.length; i += 200) {
                const pics = await dbGetAvatars(keys.slice(i, i + 200));
                for (const [n, a] of pics) { line({ t: 'a', n, a }); photos++; }
                backupStatus('Gathering photos: ' + Math.min(i + 200, keys.length) + ' of ' + keys.length + '...');
            }
        }
        line({ t: 'p', d: getPlaces() });
        const blob = new Blob(parts, { type: 'application/octet-stream' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'fetlife-asl-backup-' + new Date().toISOString().slice(0, 10) + '.aslbackup';
        document.body.appendChild(a); a.click(); a.remove();
        backupStatus('Backup saved to your Downloads folder: ' + results.length + ' profiles, ' +
            seen.length + ' seen names' + (withPics ? ', ' + photos + ' photos' : ', no photos') +
            ' (' + (blob.size / 1048576).toFixed(1) + ' MB). Keep the file somewhere safe.');
    }

    async function restoreLibrary() {
        const input = document.getElementById('asl-restore-file');
        const file = input.files[0];
        input.value = '';
        if (!file) return;
        if (!confirm('Restore from "' + file.name + '"?\n\nEverything in the backup that this browser ' +
                     'does not already have is added. Nothing already here is changed or removed.')) return;
        try {
            const have = await dbGetNicknames();
            const havePics = await dbGetAvatarKeys();
            const placeList = getPlaces();
            let header = null, addedR = 0, addedP = 0, seenN = 0, skippedR = 0, bad = 0, placesAdded = 0;
            let rBuf = [], aBuf = [];
            const flush = async () => {
                if (rBuf.length) { await dbPutResults(rBuf); rBuf = []; }
                if (aBuf.length) { await dbPutAvatars(aBuf); aBuf = []; }
            };
            const take = async text => {
                if (!text.trim()) return;
                let o;
                try { o = JSON.parse(text); } catch (e) { bad++; return; }
                if (o.asl_backup) { header = o; return; }
                if (o.t === 'r' && o.d && o.d.nickname) {
                    if (have.has(o.d.nickname)) { skippedR++; return; }
                    have.add(o.d.nickname);
                    delete o.d.avatar;
                    rBuf.push(o.d); addedR++;
                } else if (o.t === 's' && Array.isArray(o.d)) {
                    await dbAddSeenNicknames(o.d); seenN += o.d.length;
                } else if (o.t === 'a' && o.n && o.a) {
                    // A photo is only put back for somebody who has none.
                    if (havePics.has(o.n) || !have.has(o.n)) return;
                    havePics.add(o.n);
                    aBuf.push({ nickname: o.n, avatar: o.a }); addedP++;
                } else if (o.t === 'p' && Array.isArray(o.d)) {
                    const urls = new Set(placeList.map(p => p.url));
                    for (const p of o.d) if (p && p.url && !urls.has(p.url)) { placeList.push(p); urls.add(p.url); placesAdded++; }
                }
                if (rBuf.length >= 300 || aBuf.length >= 100) {
                    await flush();
                    backupStatus('Restoring: ' + addedR + ' profiles and ' + addedP + ' photos so far...');
                }
            };
            // Read the file a piece at a time and act on each whole line.
            const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader();
            let tail = '';
            for (;;) {
                const { value, done } = await reader.read();
                if (done) break;
                const lines = (tail + value).split('\n');
                tail = lines.pop();
                for (const l of lines) await take(l);
            }
            await take(tail);
            await flush();
            if (!header) {
                backupStatus('That file is not a backup made by this script. Nothing was changed.');
                alert('That file is not a backup made by this script. Nothing was changed.');
                return;
            }
            if (placesAdded) writeJson(PLACES_KEY, placeList);
            const msg = 'Restored ' + addedR + ' profiles and ' + addedP + ' photos, and ' + seenN +
                ' seen names. ' + skippedR + ' profiles were already here and were left as they are.' +
                (bad ? ' ' + bad + ' damaged lines were ignored.' : '');
            backupStatus(msg);
            renderPlaces();
            await loadAndDisplayResults();
            await updateSeenCount();
            alert(msg);
        } catch (e) {
            console.error('[ASL] restore failed:', e);
            backupStatus('The restore stopped on an error: ' + e.message + '. What was read before it is kept.');
        }
    }

    // =====================
    // CSV IMPORT FOR DEDUP
    // =====================
    async function importCSVForDedup() {
        const fileInput = document.getElementById('asl-import-file');
        const file = fileInput.files[0];
        if (!file) return;

        try {
            const text = await file.text();
            const lines = text.split('\n');
            const nicknames = [];

            for (let i = 1; i < lines.length; i++) { // Skip header
                const line = lines[i].trim();
                if (!line) continue;
                // Parse first CSV field (nickname) — handles quoted fields
                let nickname;
                if (line.startsWith('"')) {
                    const end = line.indexOf('"', 1);
                    nickname = line.substring(1, end);
                } else {
                    nickname = line.split(',')[0];
                }
                if (nickname) nicknames.push(nickname);
            }

            if (nicknames.length === 0) {
                setStatus('No nicknames found in CSV.');
                return;
            }

            await dbAddSeenNicknames(nicknames);
            const totalSeen = await dbGetSeenCount();
            setStatus('Imported ' + nicknames.length + ' nicknames for dedup. Total seen: ' + totalSeen);
            updateSeenCount();
        } catch(e) {
            console.error('[ASL] CSV import error:', e);
            setStatus('Error importing CSV: ' + e.message);
        }
        fileInput.value = ''; // Reset file input
    }

    async function updateSeenCount() {
        const el = document.getElementById('asl-seen-count');
        if (!el) return;
        // The seen list is why a search passes somebody over without saying
        // so: a name stays on it after its person is cleared or removed from
        // the results, and a search skips every name on it. How many such
        // names there are is the first thing to know when a search of a whole
        // town finds nobody new.
        const [seen, have] = await Promise.all([dbGetSeenNicknames(), dbGetNicknames()]);
        let only = 0;
        for (const n of seen) if (!have.has(n)) only++;
        const f = x => x.toLocaleString('en-US');
        el.textContent = 'Your results hold ' + f(have.size) + ' people. A search passes over every one of them, and ' +
            (only ? 'also over ' + f(only) + ' more who are NOT in your results: people found before and since cleared or removed, or names brought in with "Import CSV for Dedup".'
                  : 'nobody else.');
        const btn = document.getElementById('asl-seen-forget');
        if (btn) btn.style.display = only ? 'block' : 'none';
    }
    async function dbRemoveSeen(names) {
        const db = await openDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(SEEN_STORE, 'readwrite');
            const store = tx.objectStore(SEEN_STORE);
            for (const n of names) store.delete(n);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }
    async function forgetSeenOnly() {
        const [seen, have] = await Promise.all([dbGetSeenNicknames(), dbGetNicknames()]);
        const only = [...seen].filter(n => !have.has(n));
        if (!only.length) return;
        if (!confirm(only.length.toLocaleString('en-US') + ' people are passed over by every search although they are not in your results.\n\n' +
                     'They are people you found before and then cleared or removed, or names from a CSV you imported so they would be skipped.\n\n' +
                     'Press OK and the next search that comes across them adds them as new. Nothing is sent to FetLife now, and nobody in your results is touched.')) return;
        await dbRemoveSeen(only);
        setStatus(only.length.toLocaleString('en-US') + ' people can be found again by the next search.');
        updateSeenCount();
    }

    // =====================
    // CSV EXPORT
    // =====================
    function writeCSV(rows, filenamePrefix) {
        const hdr = ['Nickname','Age','Gender','Role','Location','Last Active','Profile URL','Starred','Messaged','Skipped','Following','Number'];
        const dataRows = rows.map(p => {
            let lastActive = '';
            if (p.lastActivity) {
                lastActive = new Date(p.lastActivity).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
            } else if (p.activityChecked) {
                lastActive = 'None found';
            }
            return [p.nickname, p.age||'', p.gender||'', p.role||'', p.location||'', lastActive, p.url,
                    p.starred ? 'yes' : '', p.messaged ? String(p.messaged).slice(0, 10) : '', p.skipped ? 'yes' : '', p.followed ? 'yes' : '', resultNumber.get(p.nickname) || ''];
        });
        const csv = [hdr,...dataRows].map(r => r.map(c => '"'+String(c).replace(/"/g,'""')+'"').join(',')).join('\n');
        const blob = new Blob([csv], {type:'text/csv;charset=utf-8;'});
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filenamePrefix + '-' + new Date().toISOString().slice(0,10) + '.csv';
        document.body.appendChild(a); a.click(); a.remove();
    }

    async function exportCSV() {
        const results = await dbGetAllResults();
        if (results.length === 0) { alert('No results'); return; }
        numberResults(results);
        writeCSV(results, 'fetlife-all-results');
    }

    async function exportActiveCSV() {
        const active = await getActiveSet(false);
        if (active.length === 0) { alert('No active profiles'); return; }
        const activeSort = (document.getElementById('asl-active-sort') || {}).value || 'activity';
        writeCSV(sortProfiles(active, activeSort), 'fetlife-active');
    }

    function esc(s) {
        return s ? String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;') : '';
    }

    // =====================
    // INIT
    // =====================
    if (location.hostname === 'fetlife.com') {
        (async function init() {
            await migrateFromLocalStorage();
            const repaired = repairChromeLists();
            seedChromeFromHeader();
            await purgeSharedAvatars();
            buildUI();
            keepUiAlive();
            // A page brought back from the browser's back/forward cache resumes
            // with its links to Tampermonkey cut, so a picture download can
            // hang for good and take the search with it. Start clean instead.
            window.addEventListener('pageshow', e => {
                const live = getSavedState();
                if (e.persisted && live && live.active) goTo(null, () => { const now = getSavedState(); return !!(now && now.active); });
            });

            if (repaired) await clearPhotoGiveUps();

            watchRequests();
            startWatching();
            if (lockedOutPage()) {
                // Stand down before anything can navigate or ask for anything.
                standDownForLockout();
                await loadAndDisplayResults();
                return;
            }

            const isSearching = checkForOngoingSearch();
            if (!isSearching) {
                // A run through the places picks itself up on each new page -
                // unless a search of its own is merely paused on another page.
                const paused = getSavedState();
                const q = getQueue();
                if (q && q.active && !freshlyRunning(q)) disarm();
                else if (q && q.active && !(paused && paused.active)) queueGo(q);
            }

            if (!isSearching) {
                await loadAndDisplayResults();
                // After the first draw, so the panel is usable while it runs,
                // and never during a crawl - that navigates the page away.
                splitAvatarsIfNeeded();
            }
        })();
    }
})();
