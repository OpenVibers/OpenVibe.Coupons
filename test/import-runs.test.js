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
    async function deliver(to = t) {
        n++;
        const event = {
            event_id: `evt_01J8Z6Q3KX00000000000000${String(n).padStart(2, '0')}`, event_type: 'sources.item.created', version: 1, source: 'sources',
            actor: { type: 'service', id: 'sources' }, timestamp: '2026-09-22T12:00:00.000Z', visibility: 'internal',
            subject: { type: 'item', id: 'itm_01J8Z6Q3KX0000000000000000' }, payload: { category: 'coupons', item_id: 'itm_01J8Z6Q3KX0000000000000000' },
        };
        const raw = Buffer.from(JSON.stringify({ event, seq: n }));
        const res = await to.get('/internal/events', { method: 'POST', headers: { 'content-type': 'application/json', ...signDeliveryHeaders(raw, secret, {}) }, body: raw });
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

    await check('a held code whose named shop is approved in the same millisecond it was proposed imports on the next new Sources item', async () => {
        const HELD2 = 'itm_01K100000000000000000000H2';
        const proposed = await t.ctx.merchants.create({ name: 'Birch Supply', domains: [{ host: 'birchsupply.com' }] }, { status: 'pending', actor: 'test' });
        // A listing site that names the shop: only an active merchant matches by name, so it is held for now.
        t.sources.put({ ...item(HELD2, 'pinepost.com', 'BIRCH15'), fields: { code: 'BIRCH15', merchant: 'Birch Supply', expires: null } });
        assert.strictEqual((await t.ctx.importer.run()).outcomes['held:no_merchant'], 1);
        assert.ok((await t.ctx.importer.holds()).some((h) => h.item_id === HELD2 && h.reason === 'no_merchant'));
        const at = t.ctx.store.now();
        const approved = await t.ctx.merchants.setStatus(proposed, 'active');
        assert.deepStrictEqual([approved.updated_at, t.ctx.store.now()].map(Number), [Number(proposed.updated_at), at], 'same clock: no count, newest id or timestamp moved');
        assert.strictEqual((await deliver()).outcome, 'imported');
        assert.ok(await t.ctx.store.db.prepare("SELECT 1 FROM coupons WHERE code = 'BIRCH15'").get(), 'the event\'s run retried the hold and imported it');
        assert.ok(!(await t.ctx.importer.holds()).some((h) => h.item_id === HELD2));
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

    await check('a new Sources item reaching a stopped importer is reported stopped, not imported', async () => {
        const before = t.sources.calls.length;
        assert.strictEqual((await deliver()).outcome, 'stopped');
        assert.strictEqual(t.sources.calls.length, before, 'nothing was fetched');
    });

    await t.close();

    const off = await boot({ env: { COUPONS_EVENTS_SECRET: secret, OV_SOURCES_INTERNAL_URL: '' } });
    await check('a new Sources item reaching a disabled importer is reported disabled, not imported', async () => {
        assert.strictEqual(off.ctx.importer.enabled, false);
        assert.strictEqual((await deliver(off)).outcome, 'disabled');
    });
    await off.close();
    done();
})();
