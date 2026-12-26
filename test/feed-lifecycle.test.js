'use strict';
// Explicit feed lifecycle for Coupons: withdrawals for expired oldest/middle/last/below-window/all codes, durable
// restorations at original timestamps across 100/50 reader orders and ETag/304, still-public tied history kept at
// the page edge, and 503 recovery without losing tracked state.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const FEED = '/api/v1/feed/public';
const NOW = Date.parse('2026-09-22T12:00:00Z');
const ID = (n) => `cpn_${String(n).padStart(26, '0')}`;
const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;

(async () => {
    const t = await boot();
    const db = t.ctx.store.db;
    const shop = await t.merchant({ name: 'Lifecycle Shop', host: 'lifecycle-shop.com' });
    const escapeId = (id) => id;

    async function bulkCoupons(list) {
        const values = list.map((c) => `(${quote(c.id)}, ${quote(shop.id)}, ${quote(c.code)}, ${quote(c.code.toUpperCase())}, ${quote(c.title)}, NULL,
            'unknown', NULL, 'published', 'member', ${c.expiresAt == null ? 'NULL' : Number(c.expiresAt)},
            ${c.expiresAt == null ? 'NULL' : quote('instant')}, ${c.expiresAt == null ? 'NULL' : quote('submitter')}, NULL, NULL,
            ${quote('usr_01FEEDPRIVATE0000000000000')}, ${Number(c.createdAt)}, ${Number(c.updatedAt == null ? c.createdAt : c.updatedAt)})`).join(',\n');
        await db.exec(`INSERT INTO coupons (id, merchant_id, code, code_key, title, description, status, confidence, review_state, origin,
            expires_at, expires_precision, expiry_basis, expired_at, disabled_at, created_by, created_at, updated_at)
            VALUES ${values}`);
    }
    const ids = (list) => list.map((x) => x.id);

    try {
        await check('oldest, middle, last, below-window and empty expiries withdraw; 304 only after reconciliation', async () => {
            const list = [];
            for (let n = 1; n <= 55; n++) {
                list.push({ id: ID(n), code: `CODE${n}`, title: `Lifecycle offer ${n}`, createdAt: NOW - (60 - n) * 1000 });
            }
            await bulkCoupons(list);
            let r = await t.get(`${FEED}?limit=100`);
            assert.strictEqual(r.status, 200, r.text);
            let body = r.json();
            assert.deepStrictEqual(ids(body.items), Array.from({ length: 55 }, (_v, i) => ID(55 - i)), 'the 100-item read tracks all 55 codes');
            assert.deepStrictEqual(body.withdrawn, []);
            assert.deepStrictEqual(body.restored, []);
            const allTag = r.headers.get('etag');

            // Expire the oldest code (already below the 50-item window): explicit withdrawal changes the ETag.
            await db.exec(`UPDATE coupons SET expires_at = ${NOW - 1000}, expires_precision = 'instant', expiry_basis = 'submitter' WHERE id = ${quote(ID(1))}`);
            r = await t.get(`${FEED}?limit=50`, { headers: { 'if-none-match': allTag } });
            assert.strictEqual(r.status, 200, 'retiring below-window code cannot answer 304');
            body = r.json();
            assert.notStrictEqual(r.headers.get('etag'), allTag);
            assert.strictEqual(body.items.length, 50);
            assert.ok(!body.items.some((it) => it.id === ID(1)));
            assert.deepStrictEqual(body.withdrawn, [{ id: ID(1), type: 'coupon' }]);
            assert.deepStrictEqual(body.restored, []);
            assert.ok(!r.text.includes('CODE1 —') && !r.text.includes('Lifecycle offer 1 ('), 'withdrawn title/code leak no text');

            // Middle expiry.
            await db.exec(`UPDATE coupons SET expires_at = ${NOW - 1000}, expires_precision = 'instant', expiry_basis = 'submitter' WHERE id = ${quote(ID(30))}`);
            r = await t.get(`${FEED}?limit=50`, { headers: { 'if-none-match': r.headers.get('etag') } });
            assert.strictEqual(r.status, 200);
            body = r.json();
            assert.ok(!body.items.some((it) => it.id === ID(30)));
            assert.deepStrictEqual(body.withdrawn.map((w) => w.id), [ID(1), ID(30)]);

            // Last/newest expiry.
            await db.exec(`UPDATE coupons SET expires_at = ${NOW - 1000}, expires_precision = 'instant', expiry_basis = 'submitter' WHERE id = ${quote(ID(55))}`);
            r = await t.get(`${FEED}?limit=50`);
            body = r.json();
            assert.ok(!body.items.some((it) => it.id === ID(55)));
            assert.deepStrictEqual(body.withdrawn.map((w) => w.id), [ID(1), ID(30), ID(55)]);

            // Every remaining code leaves: the empty response names every tracked withdrawal and is stable behind 304.
            await db.exec("UPDATE coupons SET status = 'expired' WHERE merchant_id = " + quote(shop.id));
            r = await t.get(`${FEED}?limit=50`, { headers: { 'if-none-match': r.headers.get('etag') } });
            assert.strictEqual(r.status, 200);
            body = r.json();
            assert.deepStrictEqual(body.items, []);
            assert.deepStrictEqual(body.withdrawn.map((w) => w.id), Array.from({ length: 55 }, (_v, i) => ID(i + 1)).sort());
            assert.deepStrictEqual(body.restored, []);
            const emptyTag = r.headers.get('etag');
            const cached = await t.get(`${FEED}?limit=50`, { headers: { 'if-none-match': emptyTag } });
            assert.strictEqual(cached.status, 304, 'the fully reconciled empty response answers 304');
            assert.strictEqual(cached.headers.get('etag'), emptyTag);
        });

        await check('restorations are durable across 100/50 reader orders, 304 and original timestamps', async () => {
            await db.exec(`UPDATE coupons SET status = 'unknown', expires_at = NULL, expires_precision = NULL, expiry_basis = NULL WHERE merchant_id = ${quote(shop.id)}`);
            // A 100-item reader serves every row (including below-window codes) but must not consume their restorations.
            let r = await t.get(`${FEED}?limit=100`);
            assert.strictEqual(r.status, 200, r.text);
            let body = r.json();
            assert.strictEqual(body.items.length, 55);
            assert.deepStrictEqual(body.withdrawn, []);
            assert.deepStrictEqual(body.restored, [], 'the wide reader already lists all restored codes');

            r = await t.get(`${FEED}?limit=50`);
            assert.strictEqual(r.status, 200, r.text);
            body = r.json();
            assert.strictEqual(body.items.length, 50);
            assert.deepStrictEqual(ids(body.items), Array.from({ length: 50 }, (_v, i) => ID(55 - i)));
            assert.deepStrictEqual(body.restored.map((it) => it.id), [ID(5), ID(4), ID(3), ID(2), ID(1)], 'below-window codes restore at original positions');
            const expectedAt = (n) => new Date(NOW - (60 - n) * 1000).toISOString();
            for (const it of body.restored) assert.strictEqual(it.at, expectedAt(Number(it.id.slice(-2))), 'restored original timestamp');
            assert.strictEqual(body.restored.find((it) => it.id === ID(1)).title.startsWith('CODE1 — Lifecycle offer 1'), true);
            const restoredTag = r.headers.get('etag');
            assert.strictEqual((await t.get(`${FEED}?limit=50`, { headers: { 'if-none-match': restoredTag } })).status, 304, 'restored response stays behind its ETag');
            r = await t.get(`${FEED}?limit=50`);
            assert.deepStrictEqual(r.json().restored.map((it) => it.id), [ID(5), ID(4), ID(3), ID(2), ID(1)], 'another 50 reader still gets the same restorations');

            // Narrow first then wide, then narrow again: the receipt is never cleared by another reader's GET.
            r = await t.get(`${FEED}?limit=100`);
            assert.deepStrictEqual(r.json().restored, []);
            r = await t.get(`${FEED}?limit=50`);
            assert.deepStrictEqual(r.json().restored.map((it) => it.id), [ID(5), ID(4), ID(3), ID(2), ID(1)]);
            r = await t.get(`${FEED}?limit=1`);
            const narrowRestored = r.json().restored.map((it) => it.id);
            assert.strictEqual(narrowRestored.length, 54, 'a narrow reader still gets every previously withdrawn code outside its page');
            assert.ok(narrowRestored.includes(ID(1)) && narrowRestored.includes(ID(54)));

            // Middle code expiring again withdraws; restoring it returns it inside the page on the next 50/100 polls.
            await db.exec(`UPDATE coupons SET expires_at = ${NOW - 1000}, expires_precision = 'instant', expiry_basis = 'submitter' WHERE id = ${quote(ID(30))}`);
            r = await t.get(`${FEED}?limit=100`);
            body = r.json();
            assert.deepStrictEqual(body.withdrawn.map((w) => w.id).sort(), [ID(30)]);
            assert.ok(!body.items.some((it) => it.id === ID(30)));
            await db.exec(`UPDATE coupons SET expires_at = NULL, expires_precision = NULL, expiry_basis = NULL WHERE id = ${quote(ID(30))}`);
            r = await t.get(`${FEED}?limit=100`);
            assert.deepStrictEqual(r.json().restored, []);
            assert.ok(r.json().items.some((it) => it.id === ID(30)));
            r = await t.get(`${FEED}?limit=50`);
            assert.ok(r.json().items.some((it) => it.id === ID(30)));
            assert.ok(!r.json().restored.some((it) => it.id === ID(30)), 'inside-window restored code is not duplicated in restored');
            assert.ok(r.json().restored.some((it) => it.id === ID(1)), 'outside-window restoration remains available');
        });

        await check('still-public history tied at the page edge is never evicted or withdrawn', async () => {
            await db.exec('DELETE FROM coupon_feed_publications');
            const tiedAt = NOW + 86400000;
            await bulkCoupons([
                { id: ID(92), code: 'TIE92', title: 'Tied offer 92', createdAt: tiedAt },
                { id: ID(91), code: 'TIE91', title: 'Tied offer 91', createdAt: tiedAt },
                { id: ID(90), code: 'TIE90', title: 'Tied offer 90', createdAt: tiedAt },
            ]);
            let r = await t.get(`${FEED}?limit=100`);
            assert.strictEqual(r.status, 200);
            assert.deepStrictEqual(r.json().items.slice(0, 3).map((it) => it.id), [ID(92), ID(91), ID(90)], 'ties order newest id first');

            r = await t.get(`${FEED}?limit=2`);
            let body = r.json();
            assert.deepStrictEqual(ids(body.items), [ID(92), ID(91)], 'two newest tied cards fill the page');
            assert.deepStrictEqual(body.withdrawn, [], 'the tied third card below the edge is active history, never withdrawn');
            assert.deepStrictEqual(body.restored, []);

            await db.exec(`UPDATE coupons SET expires_at = ${NOW - 1000}, expires_precision = 'instant', expiry_basis = 'submitter' WHERE id = ${quote(ID(92))}`);
            r = await t.get(`${FEED}?limit=2`);
            body = r.json();
            assert.deepStrictEqual(ids(body.items), [ID(91), ID(90)], 'the tired/old edge is filled by the tied still-public history');
            assert.deepStrictEqual(body.withdrawn, [{ id: ID(92), type: 'coupon' }]);
        });

        await check('503 during a read keeps tracked state and the next read recovers', async () => {
            const original = t.ctx.store.db.query;
            t.ctx.store.db.query = async () => { throw new Error('simulated unavailable store'); };
            let down;
            try { down = await t.get(`${FEED}?limit=50`); } finally { t.ctx.store.db.query = original; }
            assert.strictEqual(down.status, 503, down.text);
            assert.strictEqual(down.json().code, 'feed.unavailable');
            assert.strictEqual(down.headers.get('cache-control'), 'no-store');
            assert.strictEqual(down.headers.get('access-control-allow-origin'), '*');
            const up = await t.get(`${FEED}?limit=50`);
            assert.strictEqual(up.status, 200, up.text);
            assert.deepStrictEqual(up.json().withdrawn, [{ id: ID(92), type: 'coupon' }], 'the tracked withdrawal survived the failed transaction');
        });
    } finally {
        await t.close();
    }
    done();
})();
