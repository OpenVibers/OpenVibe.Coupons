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
                    getElementById: (id) => byId[id] || null,
                    createElement: () => { const l = {}; return { listeners: l, addEventListener: (type, fn) => { l[type] = fn; } }; },
                    head: { appendChild: (el) => added.push(el) },
                };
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
    } finally {
        await t.close();
    }
    done();
})();
