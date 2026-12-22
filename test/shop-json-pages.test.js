'use strict';
/**
 * /m/<slug>.json reaches every active code of a shop: pages of up to 200 with ?offset= and ?limit=, a true `total`
 * and a `next` link. It used to stop at the first 200 and report nothing about the rest.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const shop = await t.merchant({ name: 'Many Codes', host: 'many-codes.com' });
    const db = t.ctx.store.db;
    const m = await db.prepare('SELECT id FROM coupon_merchants WHERE slug = ?').get(shop.slug);
    const now = t.ctx.store.now();
    const insert = db.prepare(`INSERT INTO coupons (id, merchant_id, code, code_key, title, origin, status, review_state,
                                                    expires_at, expires_precision, expiry_basis, created_at, updated_at)
                               VALUES (?, ?, ?, ?, ?, 'staff', ?, ?, ?, ?, ?, ?, ?)`);
    const add = (id, code, { status = 'unknown', review = 'published', expiresAt = null } = {}) => insert.run(
        id, m.id, code, code, 'Offer ' + code, status, review, expiresAt, expiresAt ? 'instant' : null, expiresAt ? 'staff' : null, now - 1000, now - 1000);
    // 230 active codes, every one created at the same moment, so only the id keeps their order the same between reads.
    for (let i = 0; i < 230; i++) await add('cpn_many' + String(i).padStart(3, '0'), 'MANY' + i);
    // None of these is active: expired, taken down, waiting for review, past its known expiry.
    await add('cpn_gone001', 'EXPIRED', { status: 'expired' });
    await add('cpn_gone002', 'TAKENDOWN', { status: 'disabled' });
    await add('cpn_gone003', 'PENDING', { review: 'pending' });
    await add('cpn_gone004', 'PASTDATE', { expiresAt: now - 1 });
    // Active for one more second.
    await add('cpn_soon001', 'ENDSSOON', { expiresAt: now + 1000 });
    const url = `/m/${shop.slug}.json`;
    const read = async (q = '') => {
        const r = await t.get(url + q);
        assert.strictEqual(r.status, 200, `${url}${q}: ${r.status}`);
        return r.json();
    };

    await check('the first page is the first 200 codes, with the true total and a link to the rest', async () => {
        const first = await read();
        assert.strictEqual(first.coupons.length, 200);
        assert.strictEqual(first.total, 231, 'every active code, not only the 200 shown');
        assert.strictEqual(first.offset, 0);
        assert.strictEqual(first.limit, 200);
        assert.strictEqual(first.next, `https://openvibe.coupons${url}?offset=200&limit=200`);
        assert.strictEqual(first.indexability.indexable, true);
    });

    await check('following next reaches every active code once, and never an inactive one', async () => {
        const seen = [];
        let next = url;
        let pages = 0;
        while (next && pages < 10) {
            const page = await read(next.slice(next.indexOf(url) + url.length));
            assert.strictEqual(page.total, 231);
            seen.push(...page.coupons.map((c) => c.code));
            next = page.next;
            pages++;
        }
        assert.strictEqual(pages, 2);
        assert.strictEqual(seen.length, 231);
        assert.strictEqual(new Set(seen).size, 231, 'no code twice');
        for (let i = 0; i < 230; i++) assert.ok(seen.includes('MANY' + i), 'MANY' + i);
        assert.ok(seen.includes('ENDSSOON'));
        for (const code of ['EXPIRED', 'TAKENDOWN', 'PENDING', 'PASTDATE']) assert.ok(!seen.includes(code), code);
    });

    await check('a smaller limit pages the same order', async () => {
        const whole = [...(await read('?limit=200')).coupons, ...(await read('?offset=200')).coupons].map((c) => c.code);
        const small = [];
        for (let offset = 0; offset < 231; offset += 50) {
            const page = await read(`?offset=${offset}&limit=50`);
            assert.strictEqual(page.limit, 50);
            assert.strictEqual(page.next, offset + 50 < 231 ? `https://openvibe.coupons${url}?offset=${offset + 50}&limit=50` : null);
            small.push(...page.coupons.map((c) => c.code));
        }
        assert.deepStrictEqual(small, whole);
    });

    await check('values out of range read as the defaults; past the end is an empty page', async () => {
        for (const q of ['?offset=-4', '?offset=abc', '?offset=1e3', '?limit=0', '?limit=201', '?limit=-1', '?limit=x']) {
            const page = await read(q);
            assert.strictEqual(page.offset, 0, q);
            assert.strictEqual(page.limit, 200, q);
            assert.strictEqual(page.coupons.length, 200, q);
        }
        const past = await read('?offset=5000');
        assert.deepStrictEqual(past.coupons, []);
        assert.strictEqual(past.total, 231);
        assert.strictEqual(past.next, null);
    });

    await check('a code leaves the total and the pages at the instant its expiry passes', async () => {
        t.clock.advance(999);
        assert.strictEqual((await read('?offset=230')).coupons.length, 1, 'still active at t-1ms');
        t.clock.advance(1);
        const after = await read();
        assert.strictEqual(after.total, 230);
        assert.ok(!(await read('?offset=200')).coupons.some((c) => c.code === 'ENDSSOON'));
    });

    await t.close();
    done();
})();
