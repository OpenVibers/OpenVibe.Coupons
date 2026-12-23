'use strict';
/**
 * /api/v1/merchants/<id>/coupons reaches every active code of a shop: pages of up to 200 with ?offset= and ?limit=, a
 * true `total` and a `next` link. It used to stop at the first 200 and say nothing about the rest. A browser extension
 * is paged over the codes it may get: a code whose source keeps it out of extensions is never on any of its pages, is
 * not in its total, and `left_out` counts every such code, whichever page is read.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const EXT = { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' };

(async () => {
    const t = await boot({ env: { COUPONS_LOOKUP_ANON_PER_MIN: '10000' } });
    const shop = await t.merchant({ name: 'Many Sources', host: 'many-sources.com' });
    const db = t.ctx.store.db;
    const m = await db.prepare('SELECT id FROM coupon_merchants WHERE slug = ?').get(shop.slug);
    const now = t.ctx.store.now();
    const insert = db.prepare(`INSERT INTO coupons (id, merchant_id, code, code_key, title, origin, status, review_state, created_at, updated_at)
                               VALUES (?, ?, ?, ?, ?, 'staff', ?, ?, ?, ?)`);
    const source = db.prepare(`INSERT INTO coupon_sources (coupon_id, kind, merchant_evidence, source_key, removed_at, created_at)
                               VALUES (?, ?, ?, ?, ?, ?)`);
    // Each code is created with its live and removed sources: [kind, merchant_evidence, source_key, removed].
    const add = async (id, sources, { status = 'unknown', review = 'published' } = {}) => {
        await insert.run(id, m.id, id.toUpperCase(), id.toUpperCase(), 'Offer ' + id, status, review, now - 1000, now - 1000);
        for (const [kind, ev, key, removed] of sources) await source.run(id, kind, ev, key, removed ? now - 10 : null, now - 1000);
    };
    // 230 codes an extension may get (a staff entry), and the ways a code may reach one.
    for (let i = 0; i < 230; i++) await add('cpn_ok' + String(i).padStart(3, '0'), [['staff', 0, null, false]]);
    await add('cpn_okmember', [['member', 0, null, false]]);
    await add('cpn_okshoppage', [['source', 1, 'a-coupon-aggregator', false]]);
    await add('cpn_okstaffsrc', [['source', 0, 'staff-coupon-codes', false]]);
    await add('cpn_okremoved', [['staff', 0, null, false], ['source', 0, 'dealnews-coupon-codes', true]]);
    // 12 its source keeps out of extensions, in every way the rule knows.
    for (let i = 0; i < 8; i++) await add('cpn_dn' + i, [['source', 0, 'dealnews-coupon-codes', false]]);
    await add('cpn_nokey', [['source', 0, null, false]]);
    await add('cpn_unknownkey', [['ai', 0, 'a-coupon-aggregator', false]]);
    await add('cpn_mixed', [['staff', 0, null, false], ['source', 0, 'dealnews-daily', false]]);
    await add('cpn_nolive', [['staff', 0, null, true]]);
    // Not active for anyone.
    await add('cpn_gone1', [['staff', 0, null, false]], { status: 'expired' });
    await add('cpn_gone2', [['source', 0, 'dealnews-coupon-codes', false]], { status: 'disabled' });
    await add('cpn_gone3', [['staff', 0, null, false]], { review: 'pending' });
    const ALL = 246, MAY = 234, HELD = 12;

    const url = `/api/v1/merchants/${m.id}/coupons`;
    const read = async (q = '', headers = {}) => {
        const r = await t.get(url + q, { headers });
        assert.strictEqual(r.status, 200, `${url}${q}: ${r.status} ${r.text}`);
        return r.json();
    };
    const walk = async (headers, limit) => {
        const seen = [];
        let next = `https://openvibe.coupons${url}${limit ? `?limit=${limit}` : ''}`;
        let pages = 0;
        while (next && pages < 20) {
            const page = await read(next.slice(next.indexOf(url) + url.length), headers);
            seen.push(page);
            next = page.next;
            pages++;
        }
        return seen;
    };

    await check('a page caller gets the first 200 codes, the true total and a link to the rest', async () => {
        const first = await read();
        assert.strictEqual(first.coupons.length, 200);
        assert.deepStrictEqual([first.total, first.offset, first.limit, first.left_out], [ALL, 0, 200, 0]);
        assert.strictEqual(first.next, `https://openvibe.coupons${url}?offset=200&limit=200`);
        assert.strictEqual(first.merchant.active_codes, ALL, 'the shop\'s count is the total, not the page');
    });

    await check('following next reaches every active code once, and never an inactive one', async () => {
        const pages = await walk({});
        assert.strictEqual(pages.length, 2);
        const codes = pages.flatMap((p) => p.coupons.map((c) => c.id));
        assert.strictEqual(codes.length, ALL);
        assert.strictEqual(new Set(codes).size, ALL, 'no code twice');
        for (const id of ['cpn_gone1', 'cpn_gone2', 'cpn_gone3']) assert.ok(!codes.includes(id), id);
        assert.ok(pages.every((p) => p.total === ALL && p.left_out === 0));
    });

    await check('an extension is paged over the codes it may get, and told on every page how many were held back', async () => {
        for (const limit of [null, 50]) {
            const pages = await walk(EXT, limit);
            assert.strictEqual(pages.length, Math.ceil(MAY / (limit || 200)), `limit ${limit}`);
            const views = pages.flatMap((p) => p.coupons);
            assert.strictEqual(views.length, MAY);
            assert.strictEqual(new Set(views.map((c) => c.id)).size, MAY, 'no code twice');
            assert.ok(views.every((c) => c.extension_excluded === false), 'never a code its source keeps out of extensions');
            for (const p of pages) {
                assert.deepStrictEqual([p.total, p.left_out, p.merchant.active_codes], [MAY, HELD, MAY]);
                if (limit) assert.ok(p.coupons.length <= limit);
            }
            assert.strictEqual(pages[pages.length - 1].next, null);
        }
        const past = await read('?offset=9000', EXT);
        assert.deepStrictEqual([past.coupons.length, past.total, past.left_out, past.next], [0, MAY, HELD, null]);
        const resolved = (await t.get('/api/v1/merchants/resolve?host=many-sources.com', { headers: EXT })).json();
        assert.strictEqual(resolved.merchant.active_codes, MAY, 'the resolve count is every code it may get, past the first 200');
    });

    await check('the paging rule and the code view agree on every code an extension may not get', async () => {
        const pageIds = new Set((await walk(EXT)).flatMap((p) => p.coupons.map((c) => c.id)));
        const rows = await db.prepare(`SELECT * FROM coupons WHERE merchant_id = ? AND status NOT IN ('expired','disabled') AND review_state = 'published'`).all(m.id);
        assert.strictEqual(rows.length, ALL);
        for (const c of rows) {
            const v = await t.ctx.coupons.view(c);
            assert.strictEqual(!pageIds.has(c.id), v.extension_excluded, `${c.id}: SQL and source-policy.js disagree`);
        }
    });

    await check('a page caller and an extension read the same order', async () => {
        const site = (await walk({})).flatMap((p) => p.coupons.map((c) => c.id));
        const ext = (await walk(EXT, 50)).flatMap((p) => p.coupons.map((c) => c.id));
        const allowed = new Set(ext);
        assert.deepStrictEqual(site.filter((id) => allowed.has(id)), ext);
    });

    await check('a code whose source changes after the page is read and before it is sent never reaches an extension', async () => {
        // The page is chosen in one statement, and each code's view reads its sources again afterwards. A DealNews
        // source attached in between (an import of the same code) must keep the code out of the extension's answer,
        // and the counts say it was held back.
        const real = t.ctx.coupons.activeOfMerchant;
        let late = null;
        t.ctx.coupons.activeOfMerchant = async (...args) => {
            const got = await real(...args);
            if (!late && got.rows.length) {
                late = got.rows[0].id;
                await source.run(late, 'source', 0, 'dealnews-coupon-codes', null, now - 5);
            }
            return got;
        };
        try {
            const page = await read('?limit=10', EXT);
            assert.ok(late, 'the page had a code to change');
            assert.ok(!page.coupons.some((c) => c.id === late), `${late} reached the extension after its source forbade it`);
            assert.ok(page.coupons.every((c) => c.extension_excluded === false));
            assert.deepStrictEqual([page.coupons.length, page.total, page.left_out, page.merchant.active_codes], [9, MAY - 1, HELD + 1, MAY - 1]);
            assert.strictEqual(page.next, `https://openvibe.coupons${url}?offset=10&limit=10`);
        } finally {
            t.ctx.coupons.activeOfMerchant = real;
            await db.prepare('DELETE FROM coupon_sources WHERE coupon_id = ? AND source_key = ?').run(late, 'dealnews-coupon-codes');
        }
        const after = await read('?limit=10', EXT);
        assert.deepStrictEqual([after.total, after.left_out], [MAY, HELD], 'the change was undone');
    });

    await check('a failed read is an error, never an empty page or a zero count', async () => {
        const real = t.ctx.coupons.activeOfMerchant;
        t.ctx.coupons.activeOfMerchant = async () => { throw new Error('database went away'); };
        try {
            for (const path of [url, '/api/v1/merchants/resolve?host=many-sources.com']) {
                const r = await t.get(path, { headers: EXT });
                assert.strictEqual(r.status, 500, `${path}: ${r.status} ${r.text}`);
            }
        } finally {
            t.ctx.coupons.activeOfMerchant = real;
        }
    });

    await check('two reads at once answer the same page', async () => {
        const [a, b] = await Promise.all([read('?offset=50&limit=50', EXT), read('?offset=50&limit=50', EXT)]);
        assert.deepStrictEqual(a, b);
    });

    await check('values out of range read as the defaults', async () => {
        for (const q of ['?offset=-4', '?offset=abc', '?limit=0', '?limit=201', '?limit=x']) {
            const page = await read(q, EXT);
            assert.deepStrictEqual([page.offset, page.limit, page.coupons.length], [0, 200, 200], q);
        }
    });

    await t.close();
    done();
})();
