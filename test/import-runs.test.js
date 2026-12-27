'use strict';
/**
 * Sources import runs one at a time: the timer and the sources.item.created webhook share one run, and
 * a run asked for while one is going is folded into one more run after it. Held codes whose shop is
 * not listed yet are retried by the timer's run, and by an event's run only once a shop was added.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/boot');
const { signDeliveryHeaders } = require('openvibe-sdk/events');

(async () => {
    const secret = crypto.randomBytes(32).toString('hex');
    const t = await boot({ env: { COUPONS_EVENTS_SECRET: secret } });
    await t.merchant({ name: 'Cedar Market', host: 'cedarmarket.com' });
    const item = (id, host, code) => ({
        id, source_key: 'staff-coupon-codes', identity: `https://${host}/promo#${id}`, canonical_url: `https://${host}/promo`,
        title: 'Spring sale', fields: { code, expires: null },
    });
    let n = 0;
    async function deliver() {
        n++;
        const event = {
            event_id: `evt_01J8Z6Q3KX00000000000000${String(n).padStart(2, '0')}`, event_type: 'sources.item.created', version: 1, source: 'sources',
            actor: { type: 'service', id: 'sources' }, timestamp: '2026-09-22T12:00:00.000Z', visibility: 'internal',
            subject: { type: 'item', id: 'itm_01J8Z6Q3KX0000000000000000' }, payload: { category: 'coupons', item_id: 'itm_01J8Z6Q3KX0000000000000000' },
        };
        const raw = Buffer.from(JSON.stringify({ event, seq: n }));
        const res = await t.get('/internal/events', { method: 'POST', headers: { 'content-type': 'application/json', ...signDeliveryHeaders(raw, secret, {}) }, body: raw });
        assert.strictEqual(res.status, 200, res.text);
        return res.json();
    }
    const HELD = 'itm_01K1000000000000000000000H';
    const attempts = async () => (await t.ctx.store.db.prepare('SELECT attempts FROM coupon_import_holds WHERE item_id = ?').get(HELD)).attempts;

    await check('a run asked for while one is going waits for it: two more requests make one more run, not two at once', async () => {
        t.sources.put(item('itm_01K10000000000000000000001', 'cedarmarket.com', 'CEDAR10'));
        const before = t.sources.calls.length;
        const first = t.ctx.importer.run({ trigger: 'event' });
        const tick = await t.ctx.worker.importTick();
        const third = await t.ctx.importer.run({ trigger: 'event' });
        assert.deepStrictEqual([tick, third], [{ queued: true }, { queued: true }]);
        assert.deepStrictEqual((await first).outcomes, { imported: 1 });
        assert.strictEqual(t.sources.calls.length - before, 2, 'the run going, then one more');
        const rows = await t.ctx.store.db.prepare("SELECT id FROM coupons WHERE code = 'CEDAR10'").all();
        assert.strictEqual(rows.length, 1);
    });

    await check('a new Sources item does not retry codes held for a shop not listed yet; the timer\'s run does', async () => {
        t.sources.put(item(HELD, 'willowgoods.com', 'WILLOW5'));
        await t.ctx.importer.run();
        const held = await attempts();
        t.sources.put(item('itm_01K10000000000000000000002', 'cedarmarket.com', 'CEDAR20'));
        assert.strictEqual((await deliver()).outcome, 'imported');
        assert.strictEqual(await attempts(), held, 'the event\'s run left the hold alone');
        assert.ok(await t.ctx.store.db.prepare("SELECT 1 FROM coupons WHERE code = 'CEDAR20'").get(), 'and imported the new item');
        const r = await t.ctx.importer.run();
        assert.deepStrictEqual(r.outcomes, { 'retry:held:no_merchant': 1 });
    });

    await check('once the shop is added, the next new Sources item imports its held code', async () => {
        await t.merchant({ name: 'Willow Goods', host: 'willowgoods.com' });
        await deliver();
        assert.ok(await t.ctx.store.db.prepare("SELECT 1 FROM coupons WHERE code = 'WILLOW5'").get());
        assert.ok(!(await t.ctx.importer.holds()).some((h) => h.item_id === HELD));
    });

    await check('after the stop no run starts, and the one marked to follow is dropped', async () => {
        const before = t.sources.calls.length;
        const first = t.ctx.importer.run();
        assert.deepStrictEqual(await t.ctx.importer.run(), { queued: true });
        t.ctx.worker.stop();
        await first;
        assert.strictEqual(t.sources.calls.length - before, 1);
        assert.deepStrictEqual(await t.ctx.importer.run(), { stopped: true });
    });

    await t.close();
    done();
})();
