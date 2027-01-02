'use strict';
/**
 * GET /api/v1/feed/public: the site's newest active codes as feed.item@1 for the one OpenVibe feed (Network's
 * server/feed/site-feeds.js reads it; Coupons #509 was the first draft). Before this list the address answered 404.
 */
const assert = require('assert');
const { normaliseItem } = require('openvibe-shared/feed-source');
const { boot, check, done } = require('./helpers/boot');

const DAY = 24 * 60 * 60 * 1000;

(async () => {
    const t = await boot({ env: { COUPONS_SUBMISSIONS_PER_HOUR: '100', COUPONS_SUBMISSIONS_PER_DAY: '100' } });
    const alice = t.network.addUser('alice');
    const feed = async (q = '', o = {}) => await t.get(`/api/v1/feed/public${q}`, o);

    await check('an anon gets an empty whole list, public, CORS *, cached, no cookie', async () => {
        const r = await feed();
        assert.strictEqual(r.status, 200, r.text);
        const b = r.json();
        assert.strictEqual(b.site, 'coupons');
        assert.strictEqual(b.site_name, 'Coupons');
        assert.deepStrictEqual(b.items, []);
        assert.strictEqual(b.complete, true);
        assert.strictEqual(b.total, 0);
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=60');
        assert.strictEqual(r.headers.get('set-cookie'), null);
    });

    await t.merchant({ name: 'Acme Outdoor', host: 'acme-outdoor.com' });
    const other = await t.merchant({ name: 'Closing Shop', host: 'closing-shop.com' });
    const add = async (body) => {
        const r = await t.submit(alice, body);
        assert.strictEqual(r.status, 201, r.text);
        t.clock.advance(60_000);
        return r.json().coupon;
    };
    const tents = await add({ host: 'acme-outdoor.com', code: 'TRAIL15', title: '15% off tents', description: '<b>All</b> tents' });
    const boots = await add({ host: 'acme-outdoor.com', code: 'BOOTS10', title: 'Ten off boots', expires: '2026-12-31',
        restrictions: { min_spend: { amount: '50', currency: 'USD' }, regions: 'US', new_customers_only: true } });
    const soon = await add({ host: 'acme-outdoor.com', code: 'SOON5', title: 'Five off for a day', expires: new Date(t.clock.now() + DAY).toISOString() });
    const gone = await add({ host: 'acme-outdoor.com', code: 'GONE', title: 'Taken down code' });
    const closing = await add({ host: 'closing-shop.com', code: 'BYE20', title: 'Twenty off everything' });
    const dealnews = await add({ host: 'acme-outdoor.com', code: 'DN30', title: 'Thirty off jackets' });
    // A code that came from DealNews' feed: its terms ask for the credit wherever it is shown.
    await t.ctx.store.db.prepare(`INSERT INTO coupon_sources (coupon_id, kind, source_key, created_at) VALUES (?, 'source', 'dealnews-coupon-codes', ?)`).run(dealnews.id, t.clock.now());

    await check('the newest active codes first, each with its page, a picture, its terms and no person in it', async () => {
        const r = await feed();
        assert.strictEqual(r.status, 200, r.text);
        const b = r.json();
        assert.deepStrictEqual(b.items.map((i) => i.id), [dealnews.id, closing.id, gone.id, soon.id, boots.id, tents.id]);
        assert.strictEqual(b.complete, true);
        assert.strictEqual(b.total, 6);
        const page = await t.get(`/c/${tents.id}`);
        const image = (page.text.match(/<meta property="og:image" content="([^"]+)"/) || [])[1];
        assert.ok(image, 'the code page shares a picture');
        for (const it of b.items) {
            assert.deepStrictEqual(normaliseItem(it, { origin: 'https://openvibe.coupons' }), it, 'as Network reads it');
            assert.strictEqual(it.type, 'coupon');
            assert.strictEqual(it.kind, 'deal');
            assert.strictEqual(it.url, `https://openvibe.coupons/c/${it.id}`);
            assert.strictEqual(it.picture, image.replace(/&amp;/g, '&'), 'the picture the code page shares');
            assert.strictEqual(it.view_ref, `coupons:coupon:${it.id}`);
            assert.strictEqual(it.actor, undefined, 'a submitter is never public');
            assert.strictEqual((await t.get(new URL(it.url).pathname)).status, 200, 'the link answers');
        }
        const by = new Map(b.items.map((i) => [i.id, i]));
        assert.strictEqual(by.get(tents.id).title, 'TRAIL15 — 15% off tents (Acme Outdoor)');
        assert.strictEqual(by.get(tents.id).text, 'Validity unknown. Expiry unknown.');
        assert.strictEqual(by.get(boots.id).text, 'Validity unknown. Expires 2026-12-31. Minimum spend $50.00. New customers only. Region: US.');
        assert.match(by.get(dealnews.id).text, /Code via DealNews\.$/);
        assert.doesNotMatch(r.text, /usr_|alice|<b>|evidence|submitted_by|reporter/, 'nothing about a person or the evidence');
    });

    await check('signed in or not, the same bytes: the list reads no session', async () => {
        const anon = await feed();
        const signed = await feed('', { as: alice });
        const bearer = await feed('', { as: t.network.userToken(alice) });
        assert.strictEqual(anon.status, 200);
        assert.strictEqual(signed.headers.get('etag'), anon.headers.get('etag'));
        assert.strictEqual(bearer.headers.get('etag'), anon.headers.get('etag'));
        assert.strictEqual(signed.headers.get('set-cookie'), null);
    });

    await check('paged like every site: ?limit cuts the newest first and says it is not whole; an ETag answers 304', async () => {
        const r = await feed('?limit=2');
        const b = r.json();
        assert.deepStrictEqual(b.items.map((i) => i.id), [dealnews.id, closing.id]);
        assert.strictEqual(b.complete, false);
        assert.strictEqual(b.total, undefined);
        const again = await feed('?limit=2', { headers: { 'if-none-match': r.headers.get('etag') } });
        assert.strictEqual(again.status, 304);
    });

    await check('a code taken down, a closed shop\'s codes and a code past its expiry leave the list', async () => {
        const staff = t.staffToken();
        assert.strictEqual((await t.get(`/api/v1/coupons/${gone.id}/status`, { as: staff, json: { status: 'disabled', note: 'test' } })).status, 200);
        assert.strictEqual((await t.get(`/api/v1/merchants/${other.id}/status`, { as: staff, json: { status: 'disabled' } })).status, 200);
        t.clock.advance(DAY + 60_000);
        const b = (await feed()).json();
        assert.deepStrictEqual(b.items.map((i) => i.id), [dealnews.id, boots.id, tents.id]);
        assert.strictEqual(b.complete, true);
        assert.strictEqual(b.total, 3);
    });

    await check('long-credited-terms: the DealNews credit stays on the card however long the terms; an unattributed code gets none', async () => {
        const EU = ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL',
            'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE'];
        const MORE = ['NO', 'IS', 'LI', 'CH', 'GB', 'AL', 'BA', 'ME', 'MK', 'RS', 'TR', 'UA', 'MD', 'GE', 'AM'];
        const credited = async (body) => {
            const c = await add(body);
            await t.ctx.store.db.prepare(`INSERT INTO coupon_sources (coupon_id, kind, source_key, created_at) VALUES (?, 'source', 'dealnews-coupon-codes', ?)`).run(c.id, t.clock.now());
            return c;
        };
        const eu = await credited({ host: 'acme-outdoor.com', code: 'DNEU30', title: 'Thirty off in the EU', restrictions: { regions: EU } });
        const wide = await credited({ host: 'acme-outdoor.com', code: 'DNWIDE', title: 'Off almost everywhere',
            restrictions: { regions: [...EU, ...MORE], categories: ['Tents', 'Boots', 'Jackets', 'Packs', 'Stoves', 'Lamps', 'Ropes', 'Maps', 'Socks', 'Hats'],
                min_spend: { amount: '50', currency: 'USD' }, other: 'Not with any other offer. '.repeat(11).trim() } });
        const us = await credited({ host: 'acme-outdoor.com', code: 'DNUS', title: 'US only', restrictions: { regions: 'US' } });
        const plain = await add({ host: 'acme-outdoor.com', code: 'PLAIN27', title: 'No source to credit', restrictions: { regions: EU } });
        const b = (await feed()).json();
        const by = new Map(b.items.map((i) => [i.id, i]));
        // What a person sees: the list's item as Network reads it (500), stores it (300) and puts it on its card (280).
        const card = (it) => normaliseItem(it, { origin: 'https://openvibe.coupons' }).text.slice(0, 300).slice(0, 280);
        for (const c of [eu, wide, us]) {
            const it = by.get(c.id);
            assert.ok(it.text.length <= 280, `${c.code}: ${it.text.length} characters`);
            assert.match(card(it), /Code via DealNews\./, `${c.code}: ${it.text}`);
        }
        assert.strictEqual(by.get(eu.id).text, 'Validity unknown. Expiry unknown. Code via DealNews. 27 regions, listed on its page.');
        assert.strictEqual(by.get(us.id).text, 'Validity unknown. Expiry unknown. Code via DealNews. Region: US.');
        assert.match(by.get(wide.id).text, /^Validity unknown\. Expiry unknown\. Code via DealNews\. .* More terms on its page\.$/);
        assert.strictEqual(by.get(plain.id).text, 'Validity unknown. Expiry unknown. 27 regions, listed on its page.');
        assert.strictEqual(by.get(boots.id).text, 'Validity unknown. Expires 2026-12-31. Minimum spend $50.00. New customers only. Region: US.');
        assert.strictEqual(by.get(dealnews.id).text, 'Validity unknown. Expiry unknown. Code via DealNews.');
        assert.strictEqual(by.get(tents.id).text, 'Validity unknown. Expiry unknown.');
    });

    await t.close();
    done();
})();
