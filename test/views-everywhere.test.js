'use strict';
/**
 * Views on every code card and page and on the shop's page (the owner, 12-25: "add the views feature to everything
 * else"), through openvibe-shared ov-views.js (render/views.js). A code in active results carries
 * data-ov-view="coupons:coupon:<id>" (the owner, type and id of its Search document) and a data-ov-view-count place
 * in its meta line on every card: the front page, a shop search, the shop's best code, its other codes and its product
 * deals. The code's page and the shop's page carry the place naming their item and call OpenVibeViews.open(ref) once.
 * A code waiting for review, one that ended and one that was taken down carry none of it, also for staff.
 */
const assert = require('assert');
const vm = require('vm');
const { boot, check, done } = require('./helpers/boot');

const DAY = 86400000;
const ref = (kind, id) => `coupons:${kind}:${id}`;
/** Every element whose start tag matches `open`, up to its matching close (cards here do not nest their own tag). */
const blocks = (html, open, tag) => [...String(html).matchAll(new RegExp(`<${tag}${open}[\\s\\S]*?</${tag}>`, 'g'))].map((m) => m[0]);
const opens = (html) => [...String(html).matchAll(/var r=(\{[^}]*\}),w=window/g)].map((m) => JSON.parse(m[1]));

async function submitCode(t, user, slug, code, title, extra = {}) {
    const r = await t.get('/submit', { as: user, form: { csrf: t.csrf(user), merchant: slug, code, title, expires: '', ...extra } });
    assert.strictEqual(r.status, 201, `submit ${code}: ${r.status} ${r.text.slice(0, 300)}`);
    return (await t.ctx.store.db.prepare('SELECT id FROM coupons WHERE code = ?').get(code)).id;
}

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const shop = await t.merchant({ name: 'Acme Outdoor', host: 'acme-outdoor.com' });
    const save = await submitCode(t, alice, shop.slug, 'SAVE10', '10% off everything');
    const ends = await submitCode(t, alice, shop.slug, 'ENDSOON', '15% off boots', { expires: '2026-09-30' });
    const old = await submitCode(t, alice, shop.slug, 'OLDCODE', '5% off tents', { expires: '2026-09-23' });
    const deal = await submitCode(t, alice, shop.slug, 'WATCH199', 'Trail watch for $199');
    const gone = await submitCode(t, alice, shop.slug, 'TAKENDOWN', '20% off socks');
    assert.strictEqual((await t.get(`/api/v1/coupons/${gone}/status`, { as: t.staffToken(), json: { status: 'disabled' } })).status, 200);
    const ai = t.network.serviceToken('ai', ['coupons.coupon.submit']);
    const draft = (await t.get('/api/v1/coupons/submit', { as: ai, headers: { 'x-ov-origin': 'ai' }, json: { host: 'acme-outdoor.com', code: 'AIDRAFT', title: 'Model find', evidence_url: 'https://acme-outdoor.com/promos', ai_run_id: 'run_1' } })).json().coupon.id;
    t.clock.advance(3 * DAY);   // OLDCODE's stated end has passed
    const listed = [save, ends, deal];
    const unlisted = [old, gone, draft];
    const which = (card) => listed.find((id) => card.includes(id));

    try {
        await check('every card on the front page and a shop search carries its ref and the count place in its meta line', async () => {
            const home = (await t.get('/')).text;
            const cards = blocks(home, ' class="cp-card"', 'li');
            assert.ok(cards.length >= 3, `front page cards: ${cards.length}`);
            for (const c of cards) {
                const id = which(c);
                assert.ok(id, `a card of an unlisted code: ${c}`);
                assert.ok(c.includes(`<li class="cp-card" data-ov-view="${ref('coupon', id)}">`), c);
                assert.match(c, /<p class="meta">(?:(?!<\/p>)[\s\S])*<span class="cp-views" data-ov-view-count><\/span><\/p>/, `no count place in the meta line of ${c}`);
            }
            const search = (await t.get('/?q=acme')).text;
            const offers = blocks(search.slice(search.indexOf('class="offers"')), ' data-ov-view=', 'li');
            assert.strictEqual(offers.length, listed.length, search);
            for (const c of offers) assert.match(c, new RegExp(`^<li data-ov-view="${ref('coupon', which(c))}">[\\s\\S]*<span class="offer-meta">[\\s\\S]*<span class="cp-views" data-ov-view-count></span></span></li>$`));
        });

        await check("the shop's page: its own count place and one open, and every code card on it counts", async () => {
            const page = await t.get(`/m/${shop.slug}`);
            assert.strictEqual(page.status, 200);
            assert.match(page.text, new RegExp(`<span class="cpn-muted cpn-counts">[^<]*<span class="cp-views" data-ov-view-count="${ref('merchant', shop.id)}"></span></span>`));
            assert.deepStrictEqual(opens(page.text), [{ service: 'coupons', kind: 'merchant', id: shop.id }]);
            const best = blocks(page.text, ' class="cpn-best-card"', 'section');
            assert.strictEqual(best.length, 1);
            assert.ok(best[0].includes(` data-ov-view="${ref('coupon', which(best[0]))}"`), best[0]);
            assert.match(best[0], /<p class="cpn-status-line">[^<]*<span class="cp-views" data-ov-view-count><\/span><\/p>/);
            const rows = blocks(page.text, ' class="ovk-row ovk-row--static" data-ov-view=', 'li');
            assert.strictEqual(rows.length, 1, 'the other code');
            assert.match(rows[0], /<span class="ovk-row-top">(?:(?!<\/span><span class="ovk-row-sub">)[\s\S])*<span class="ovk-row-meta" data-ov-view-count><\/span><\/span>/, 'no count place in the row\'s top line');
            const deals = (await t.get(`/m/${shop.slug}?tab=deals`)).text;
            const cards = blocks(deals, ' class="coupon cpn', 'article');
            assert.strictEqual(cards.length, 1);
            assert.ok(cards[0].includes(`id="${deal}" data-ov-view="${ref('coupon', deal)}">`), cards[0]);
            assert.match(cards[0], /<p class="cpn-status">(?:(?!<\/p>)[\s\S])*<span class="cp-views" data-ov-view-count><\/span><\/span><\/p>/);
            assert.deepStrictEqual(opens(deals), [{ service: 'coupons', kind: 'merchant', id: shop.id }]);
        });

        await check("a code's page: the count place naming it in its status line, and one open", async () => {
            const page = (await t.get(`/c/${save}`)).text;
            assert.match(page, new RegExp(`<p class="cpn-status">(?:(?!</p>)[\\s\\S])*<span class="cp-views" data-ov-view-count="${ref('coupon', save)}"></span></span></p>`));
            assert.ok(!/ data-ov-view="/.test(page), 'the page is counted as a card on itself');
            assert.deepStrictEqual(opens(page), [{ service: 'coupons', kind: 'coupon', id: save }]);
        });

        await check('a code that ended, was taken down or waits for review is not counted and says nothing, also for staff', async () => {
            const ended = await t.get(`/c/${old}`);
            assert.strictEqual(ended.status, 200, 'an ended code keeps its page');
            assert.ok(!ended.text.includes('data-ov-view'), 'an ended code shows a count');
            assert.deepStrictEqual(opens(ended.text), [], 'an ended code is opened as a view');
            assert.strictEqual((await t.get(`/c/${gone}`)).status, 410);
            assert.strictEqual((await t.get(`/c/${draft}`)).status, 404);
            for (const p of ['/', '/?q=acme', `/m/${shop.slug}`, `/m/${shop.slug}?tab=deals`, `/m/${shop.slug}?tab=about`, '/staff', `/c/${old}`]) {
                for (const as of [undefined, t.staff]) {
                    const html = (await t.get(p, as ? { as } : {})).text;
                    for (const id of unlisted) assert.ok(!html.includes(ref('coupon', id)), `${p} counts ${id}`);
                }
            }
            assert.match((await t.get(`/m/${shop.slug}`)).text, /OLDCODE/, 'the ended code is still listed under Expired');
            const views = require('../server/render/views');
            for (const v of [{ id: save, active: false }, { id: save }, { id: save, active: 'true' }, null]) assert.strictEqual(views.couponRef(v), '');
            for (const status of ['pending', 'disabled', undefined]) assert.strictEqual(views.merchantRef({ id: shop.id, status }), '');
            assert.strictEqual(views.viewCount(''), '');
            assert.strictEqual(views.viewOpen(''), '');
            // A shop search counts a row only when the route found it listed at this instant.
            const pages = require('../server/render/pages');
            const row = (listedNow) => String(pages.home({ merchants: [], total: 0, q: 'acme', results: [], recent: [{ coupon: { id: save, title: 'x', status: 'unknown' }, merchant: { slug: shop.slug, name: 'Acme' }, ...(listedNow === undefined ? {} : { listed: listedNow }) }] }));
            assert.ok(row(true).includes(ref('coupon', save)));
            for (const v of [false, undefined]) assert.ok(!row(v).includes('data-ov-view'), `a row listed=${v} is counted`);
        });

        await check('the open script calls OpenVibeViews.open once, loading ov-views.js under the navbar loader\'s id when it is not there', async () => {
            const src = /<script>(\(function\(\)\{var r=[\s\S]*?)<\/script>/.exec((await t.get(`/m/${shop.slug}`)).text)[1];
            const want = { service: 'coupons', kind: 'merchant', id: shop.id };
            const run = (window, byId = {}) => {
                const added = [];
                const document = {
                    addEventListener() {},
                    getElementById: (id) => byId[id] || null,
                    createElement: () => { const l = {}; return { listeners: l, addEventListener: (type, fn) => { l[type] = fn; } }; },
                    head: { appendChild: (el) => added.push(el) },
                };
                if (!window.addEventListener) window.addEventListener = () => {};
                vm.runInNewContext(src, { window, document });
                return added;
            };
            // ov-views.js is already there: open at once, nothing loaded.
            const opened = [];
            assert.deepStrictEqual(run({ OpenVibeViews: { open: (r) => opened.push({ ...r }) } }), []);
            assert.deepStrictEqual(opened, [want]);
            // Not there yet: load it once under the navbar loader's id, open when it has loaded.
            const w = {};
            const added = run(w);
            assert.strictEqual(added.length, 1);
            assert.strictEqual(added[0].id, 'ov-views-loader');
            assert.match(added[0].src, /^\/shared\/ov-views\.js\?v=/);
            const late = [];
            w.OpenVibeViews = { open: (r) => late.push({ ...r }) };
            added[0].listeners.load();
            assert.deepStrictEqual(late, [want]);
            // The navbar already added it: no second copy, open on its load.
            const loader = { listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } };
            const w2 = {};
            assert.deepStrictEqual(run(w2, { 'ov-views-loader': loader }), []);
            const third = [];
            w2.OpenVibeViews = { open: (r) => third.push({ ...r }) };
            loader.listeners.load();
            assert.deepStrictEqual(third, [want]);
        });

        await check('boost-leaves-old-view: a page left by a boosted move ends its reading clock on the move, not while the next page is shown', async () => {
            const scriptOf = (html) => /<script>(\(function\(\)\{var r=[\s\S]*?)<\/script>/.exec(html)[1];
            const shopSrc = scriptOf((await t.get(`/m/${shop.slug}`)).text);
            const codeSrc = scriptOf((await t.get(`/c/${save}`)).text);
            const A = { service: 'coupons', kind: 'merchant', id: shop.id };
            const B = { service: 'coupons', kind: 'coupon', id: save };
            // A browser tab: a clock, the reading clocks ov-views.js keeps (open: 0 s at once, 5 s of visible time,
            // the final time on pagehide and only then), and boost.js's controller (a swap in the same document fires
            // no pagehide; once stopped, a move is a normal load: pagehide here, then the next page's own document).
            let now = 0;
            const sent = [];
            const clocks = [];
            const tab = { reloads: 0, stops: 0 };
            const on = () => { const l = {}; return { l, addEventListener: (type, fn) => { (l[type] = l[type] || []).push(fn); }, fire: (type) => (l[type] || []).splice(0).forEach((fn) => fn()) }; };
            function page(path, { boostReady = true } = {}) {
                const win = on();
                const doc = on();
                const window = { location: { pathname: path, search: '', reload: () => { tab.reloads++; } }, addEventListener: win.addEventListener };
                window.OpenVibeViews = {
                    open(r) {
                        const c = { ref: { ...r }, at: now, five: false, ended: false };
                        clocks.push(c);
                        sent.push({ ref: c.ref, seconds: 0 });
                        win.addEventListener('pagehide', () => { c.ended = true; sent.push({ ref: c.ref, seconds: now - c.at }); });
                    },
                };
                const controller = {
                    stopped: false,
                    stop() { this.stopped = true; tab.stops++; },
                    go(to, src) {
                        if (this.stopped) { win.fire('pagehide'); return page(to).run(src); }
                        window.location.pathname = to;   // boost.js: pushState, swap <main>, run its inline scripts
                        vm.runInNewContext(src, { window, document });
                        return p;
                    },
                };
                const boostOn = () => { window.OVBoost = { controller }; };
                if (boostReady) boostOn();
                const document = { addEventListener: doc.addEventListener, getElementById: () => null, createElement: () => ({ addEventListener() {} }), head: { appendChild() {} } };
                const p = {
                    window, controller, win, doc,
                    run(src) { vm.runInNewContext(src, { window, document }); return p; },
                    parsed() { boostOn(); doc.fire('DOMContentLoaded'); win.fire('load'); return p; },
                };
                return p;
            }
            const advance = (to) => {
                now = to;
                for (const c of clocks) if (!c.ended && !c.five && now - c.at >= 5) { c.five = true; sent.push({ ref: c.ref, seconds: 5 }); }
            };
            const of = (r) => sent.filter((e) => e.ref.kind === r.kind && e.ref.id === r.id).map((e) => e.seconds);

            // The shop's page opened at load (boost.js is deferred), left at 1 s for the code by a link, the code shown until 5 s.
            const a = page(`/m/${shop.slug}`, { boostReady: false }).run(shopSrc).parsed();
            assert.strictEqual(a.controller.stopped, true, "boost still swaps the shop's page away while its clock runs");
            advance(1);
            a.controller.go(`/c/${save}`, codeSrc);
            advance(5);
            assert.deepStrictEqual(of(A), [0, 1], "the shop's page kept counting while the code was shown");
            advance(6);
            assert.deepStrictEqual(of(B), [0, 5], 'the code counts its own time from its own load');

            // Boosted onto the shop's page from a page with no clock: held at once, so the move off it is a normal load.
            sent.length = 0; clocks.length = 0; now = 0;
            const home = page('/');
            home.controller.go(`/m/${shop.slug}`, shopSrc);
            assert.strictEqual(home.controller.stopped, true, "boost not held after a boosted move onto the shop's page");
            assert.deepStrictEqual(of(A), [0]);
            // Back to the front page (boost had pushed it) loads it; a step within the page does not.
            home.window.location.pathname = `/m/${shop.slug}`;
            home.win.l.popstate.forEach((fn) => fn());
            assert.strictEqual(tab.reloads, 0, 'a step within the page reloads it');
            home.window.location.pathname = '/';
            home.win.l.popstate.forEach((fn) => fn());
            assert.strictEqual(tab.reloads, 1, 'Back after the hold leaves the shop page shown under the front page\'s address');

            // ov-views.js still loading when the page is left by a boosted move: the old page is not opened on the new one.
            sent.length = 0; clocks.length = 0;
            const loaders = [];
            const late = page(`/m/${shop.slug}`);
            const lateDoc = { addEventListener: late.doc.addEventListener, getElementById: () => null, createElement: () => { const el = { addEventListener: (type, fn) => { el[type] = fn; } }; loaders.push(el); return el; }, head: { appendChild() {} } };
            const views = late.window.OpenVibeViews;
            delete late.window.OpenVibeViews;
            vm.runInNewContext(shopSrc, { window: late.window, document: lateDoc });
            assert.strictEqual(loaders.length, 1);
            late.window.location.pathname = '/';   // boost moved on to a page with no clock
            late.window.OpenVibeViews = views;
            loaders[0].load();
            assert.deepStrictEqual(sent, [], 'the shop was opened on the page shown after it');
            assert.strictEqual(late.controller.stopped, false, 'boost held for a page that was never opened');
        });

        await check('late-loader-return-to-same-address: ov-views.js arriving after a boosted move away and back opens the page shown once', async () => {
            const shopSrc = /<script>(\(function\(\)\{var r=[\s\S]*?)<\/script>/.exec((await t.get(`/m/${shop.slug}`)).text)[1];
            const A = { service: 'coupons', kind: 'merchant', id: shop.id };
            // One tab, one document: the loader element stays in <head> across boosted swaps of the body.
            const opened = [];
            const byId = {};
            let added = 0;
            let stops = 0;
            const window = { location: { pathname: `/m/${shop.slug}`, search: '', reload() {} }, addEventListener() {}, OVBoost: { controller: { stop() { stops++; } } } };
            const document = {
                addEventListener() {},
                getElementById: (id) => byId[id] || null,
                createElement: () => { const el = { load: [], addEventListener: (type, fn) => { if (type === 'load') el.load.push(fn); } }; return el; },
                head: { appendChild: (el) => { added++; byId[el.id] = el; } },
            };
            vm.runInNewContext(shopSrc, { window, document });      // the shop's page at load, ov-views.js pending
            window.location.pathname = '/';                         // boosted to the front page (no open there)
            window.location.pathname = `/m/${shop.slug}`;           // and boosted back: the body's inline script runs again
            vm.runInNewContext(shopSrc, { window, document });
            assert.strictEqual(added, 1, 'a second ov-views.js was loaded');
            const loader = byId['ov-views-loader'];
            assert.strictEqual(loader.load.length, 2);
            window.OpenVibeViews = { open: (r) => opened.push({ ...r }) };
            loader.load.forEach((fn) => fn());
            assert.deepStrictEqual(opened, [A], 'the left instance and the shown one both opened the shop');
            assert.strictEqual(stops, 1);
        });

        await check('loader-during-pending-boost: a page a boosted move has begun to leave never opens, and one whose clock ran before it ends when the swap lands', async () => {
            const scriptOf = (html) => /<script>(\(function\(\)\{var r=[\s\S]*?)<\/script>/.exec(html)[1];
            const shopSrc = scriptOf((await t.get(`/m/${shop.slug}`)).text);
            const codeSrc = scriptOf((await t.get(`/c/${save}`)).text);
            assert.deepStrictEqual(opens((await t.get(`/c/${old}`)).text), [], 'the ended code C opens nothing');
            const A = { service: 'coupons', kind: 'merchant', id: shop.id };
            const B = { service: 'coupons', kind: 'coupon', id: save };
            // One tab. A document holds the window's listeners, the loader in <head> and the inline scripts in <main>; a
            // reload is a new document after pagehide. boost.js's go() (Shared 4.531): stopped is read only when the move
            // starts, then the transition (route-transition.js, at once once loaded), ov:boost:before, the fetch, and on its
            // answer pushState, <main>'s children replaced (the old inline scripts leave the document), the new inline
            // scripts run, ov:boost:load.
            let now = 0;
            const sent = [];
            const clocks = [];
            const tab = { stops: 0, reloads: 0, path: '/', doc: null, views: null };
            const bus = () => { const l = {}; return { l, addEventListener: (type, fn) => { (l[type] = l[type] || []).push(fn); }, fire: (type) => (l[type] || []).slice().forEach((fn) => fn()) }; };
            function load(path, mainSrc) {
                if (tab.doc) tab.doc.win.fire('pagehide');
                tab.path = path;
                const win = bus();
                const doc = bus();
                const loaders = [];
                const location = { get pathname() { return tab.path; }, search: '', reload() { tab.reloads++; load(tab.path, tab.srcOf(tab.path)); } };
                const window = { location, addEventListener: win.addEventListener };
                if (tab.views) window.OpenVibeViews = views(win);
                const document = {
                    currentScript: null, addEventListener: doc.addEventListener,
                    getElementById: (id) => loaders.find((el) => el.id === id) || null,
                    createElement: () => { const el = { load: [], addEventListener: (type, fn) => { if (type === 'load') el.load.push(fn); } }; return el; },
                    head: { appendChild: (el) => loaders.push(el) },
                };
                let scripts = [];
                const runMain = (src) => {
                    for (const el of scripts) el.isConnected = false;
                    scripts = src ? [{ isConnected: true }] : [];
                    if (src) { document.currentScript = scripts[0]; vm.runInNewContext(src, { window, document }); document.currentScript = null; }
                };
                const controller = {
                    stopped: false,
                    stop() { this.stopped = true; tab.stops++; },
                    go(to, { fxReady = true } = {}) {
                        if (this.stopped) { load(to, tab.srcOf(to)); return { transition() {}, answer() {} }; }
                        const before = () => doc.fire('ov:boost:before');
                        if (fxReady) before();
                        return {
                            transition: before,   // route-transition.js arrived: the move says so now
                            answer() { tab.path = to; runMain(tab.srcOf(to)); doc.fire('ov:boost:load'); },
                        };
                    },
                };
                window.OVBoost = { controller };
                runMain(mainSrc);
                tab.doc = { win, doc, window, loaders, controller };
                return tab.doc;
            }
            const views = (win) => ({
                open(r) {
                    const c = { ref: { ...r }, at: now, five: false, ended: false };
                    clocks.push(c);
                    sent.push({ ref: c.ref, seconds: 0 });
                    win.addEventListener('pagehide', () => { if (!c.ended) { c.ended = true; sent.push({ ref: c.ref, seconds: now - c.at }); } });
                },
            });
            const arrive = () => { tab.views = true; const d = tab.doc; d.window.OpenVibeViews = views(d.win); d.loaders.forEach((el) => el.load.forEach((fn) => fn())); };
            const advance = (to) => {
                now = to;
                for (const c of clocks) if (!c.ended && !c.five && now - c.at >= 5) { c.five = true; sent.push({ ref: c.ref, seconds: 5 }); }
            };
            const of = (r) => sent.filter((e) => e.ref.kind === r.kind && e.ref.id === r.id).map((e) => e.seconds);
            tab.srcOf = (p) => (p === `/m/${shop.slug}` ? shopSrc : p === `/c/${save}` ? codeSrc : '');

            // The finding: expired code C (no views script), a boosted move to shop A while ov-views.js is pending, a
            // boosted move to code B started, ov-views.js arrives before B's HTML.
            const c = load(`/c/${old}`, '');
            c.controller.go(`/m/${shop.slug}`).answer();
            assert.strictEqual(c.loaders.length, 1, 'A loads ov-views.js');
            const toB = c.controller.go(`/c/${save}`);
            arrive();
            assert.deepStrictEqual(of(A), [], 'A opened while a move away from it was under way');
            assert.strictEqual(c.controller.stopped, false, 'boost held for a page that was being left');
            toB.answer();
            assert.deepStrictEqual(of(B), [0], 'B, swapped in, opens itself');
            assert.strictEqual(tab.stops, 1);
            advance(5);
            assert.deepStrictEqual(of(A), [], 'A accrues reading time while B is shown');
            assert.deepStrictEqual(of(B), [0, 5]);
            assert.strictEqual(tab.reloads, 0);

            // A's clock ran before the move said so (its first move waits for route-transition.js): the swap that still
            // lands reloads B, whose pagehide ends A at the move; B swapped into that document does not open, its reload does.
            sent.length = 0; clocks.length = 0; now = 0; tab.views = null; tab.stops = 0; tab.doc = null;
            const a = load(`/m/${shop.slug}`, shopSrc);
            const move = a.controller.go(`/c/${save}`, { fxReady: false });
            arrive();
            assert.deepStrictEqual(of(A), [0]);
            assert.strictEqual(a.controller.stopped, true);
            advance(1);
            move.transition();
            move.answer();
            assert.strictEqual(tab.reloads, 1, 'the swap that landed after A opened did not reload the page shown');
            assert.strictEqual(tab.path, `/c/${save}`);
            advance(5);
            assert.deepStrictEqual(of(A), [0, 1], 'A kept counting while B was shown');
            assert.deepStrictEqual(of(B), [0], 'B opened in the document A\'s clock ran in, or not after its reload');
            advance(7);
            assert.deepStrictEqual(of(B), [0, 5], 'B counts its own time from its reload');

            // A normal boosted move onto a page still opens it once and is not reloaded by its own ov:boost:load.
            sent.length = 0; clocks.length = 0; now = 0; tab.reloads = 0; tab.doc = null;
            const home = load('/', '');
            home.controller.go(`/m/${shop.slug}`).answer();
            assert.deepStrictEqual(of(A), [0]);
            assert.strictEqual(tab.reloads, 0, 'a page reloaded on its own swap');
        });
    } finally {
        await t.close();
    }
    done();
})();
