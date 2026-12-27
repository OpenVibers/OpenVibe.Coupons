'use strict';
/**
 * The decay sweep reaches every code, not only the first 2000: it walks them in id order, 2000 a run,
 * and starts again from the first once it has passed the last. A code whose only report is more than
 * a week old stops saying "reported working" within a few runs however many codes there are.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const DAY = 24 * 60 * 60 * 1000;
const STEADY = 2000;   // codes whose label matches their reports: each run that reaches them changes nothing
const STALE = 100;     // codes still labelled from a "worked" report 8 days old
const idOf = (n) => `cpn_${String(n).padStart(26, '0')}`;

(async () => {
    const t = await boot();
    const db = t.ctx.store.db;
    const shop = await t.merchant({ name: 'Harbor Tools', host: 'harbortools.com' });
    const now = t.ctx.store.now();
    await db.prepare(`INSERT INTO coupons (id, merchant_id, code, code_key, title, status, confidence, review_state, origin, created_at, updated_at)
                      SELECT 'cpn_' || lpad(g::text, 26, '0'), @merchant, 'H' || g, 'H' || g, 'Harbor code ' || g, 'reported_working', 0.67,
                             'published', 'staff', @now, @now FROM generate_series(1, ${STEADY + STALE}) g`).run({ merchant: shop.id, now });
    const report = db.prepare(`INSERT INTO coupon_validation_reports (coupon_id, reporter_key, channel, day, outcome, created_at, updated_at)
                               SELECT 'cpn_' || lpad(g::text, 26, '0'), 'rk_harbor', 'site', @day, 'worked', @at, @at FROM generate_series(@lo::int, @hi::int) g
                               ON CONFLICT (coupon_id, reporter_key, day) DO UPDATE SET updated_at = excluded.updated_at`);
    const at = (ms) => ({ day: new Date(ms).toISOString().slice(0, 10), at: ms });
    await report.run({ ...at(now), lo: 1, hi: STEADY });
    await report.run({ ...at(now - 8 * DAY), lo: STEADY + 1, hi: STEADY + STALE });
    const working = async () => (await db.prepare("SELECT COUNT(*) AS n FROM coupons WHERE merchant_id = ? AND status = 'reported_working'").get(shop.id)).n;

    await check('more than 2000 codes: the next run reaches the ones the first did not, and no old label is left', async () => {
        assert.strictEqual(await working(), STEADY + STALE);
        const first = await t.ctx.worker.sweep();
        assert.deepStrictEqual(first.changed, [], 'the first run takes the first 2000 codes in id order, all steady');
        const second = await t.ctx.worker.sweep();
        assert.strictEqual(second.changed.length, STALE, 'the next run goes on from where the first stopped');
        assert.strictEqual(await working(), STEADY, 'only the codes with a fresh report still say reported working');
        const c = await t.ctx.coupons.get(idOf(STEADY + STALE));
        assert.strictEqual(c.status, 'unknown');
        assert.ok(c.confidence > 0.5, 'the week-old report still counts in the confidence');
    });

    await check('past the last code the walk starts again from the first', async () => {
        // The run before went past the last code and on from the first: an early code is reached again on the next.
        await db.prepare('UPDATE coupon_validation_reports SET updated_at = ? WHERE coupon_id = ?').run(now - 8 * DAY, idOf(10));
        const r = await t.ctx.worker.sweep();
        assert.deepStrictEqual(r.changed, [idOf(10)]);
        assert.strictEqual((await t.ctx.coupons.get(idOf(10))).status, 'unknown');
    });

    await t.close();
    done();
})();
