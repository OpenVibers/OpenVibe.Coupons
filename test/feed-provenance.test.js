'use strict';

const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/boot');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const FEED = '/api/v1/feed/public';
const SECRET = 'whsec_' + 'local'.repeat(8);
const evidence = 'https://fixture-shop.com/promo';
const offer = (code, extras = {}) => ({ host: 'fixture-shop.com', code, title: 'Weekend gardening sale', evidence_url: evidence, ...extras });

(async () => {
    let resolveAvailable = true;
    const app = await boot({
        env: { COUPONS_EVENTS_SECRET: SECRET },
        accountSend: async () => ({ ok: true, status: 201 }),
        fetchImpl: async (url, init) => {
            if (!resolveAvailable && String(url).endsWith('/internal/identity/resolve-batch')) {
                return new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } });
            }
            return fetch(url, init);
        },
    });
    try {
        await app.merchant({ name: 'Regional Cooperative Hardware and Garden Distribution Center', host: 'fixture-shop.com' });
        const db = app.ctx.store.db;
        const svc = app.network.serviceToken('fixture-submitter', ['coupons.coupon.submit']);
        const delegated = (user, body, extra = {}) => app.get('/api/v1/coupons/submit', {
            as: svc, headers: { 'x-ov-subject': user.subject, ...extra }, json: body,
        });
        const flags = (id) => db.prepare('SELECT qa, submitted_by FROM coupon_sources WHERE coupon_id = ? ORDER BY id').all(id);
        async function coupon(res, status = 201) {
            assert.equal(res.status, status, res.text);
            return res.json().coupon.id;
        }
        async function feed() {
            const res = await app.get(FEED);
            assert.equal(res.status, 200, res.text);
            return res.json();
        }
        let deleteId = 100;
        async function erase(user) {
            user.deleted = true;
            const id = String(deleteId++).padStart(26, '0');
            const raw = JSON.stringify({ event: {
                event_id: 'evt_' + id, event_type: 'network.account.deleted', source: 'network', version: 1,
                timestamp: new Date().toISOString(), payload: { deletion_id: 'del_' + id, subject: user.subject, aliases: [] },
            }, seq: deleteId });
            const res = await fetch(app.base + '/internal/events', { method: 'POST', body: raw,
                headers: { 'content-type': 'application/json', ...signDeliveryHeaders(raw, SECRET) } });
            assert.equal(res.status, 200, await res.text());
        }
        await check('direct, form and authorized delegated users have the same current QA classification before an hourly sync', async () => {
            const direct = app.network.addUser('verified-fixture', { is_test: true });
            const acting = app.network.addUser('delegated-fixture', { is_test: true });
            const member = app.network.addUser('normal-fixture');
            const a = await coupon(await app.submit(direct, offer('DIRECT')));
            const b = await coupon(await delegated(acting, offer('DELEGATED')));
            const c = await coupon(await delegated(member, offer('MEMBER')));
            const ai = await coupon(await delegated(acting, offer('DELEGATEDAI'), { 'x-ov-origin': 'ai' }));
            assert.deepEqual(await flags(ai), [{ qa: true, submitted_by: acting.subject }]);
            const form = await app.get('/submit', { as: direct, form: { csrf: app.csrf(direct), url: 'fixture-shop.com',
                code: 'FORM', title: 'Member-submitted event', evidence_url: evidence } });
            assert.equal(form.status, 201, form.text);
            const d = await db.prepare("SELECT id FROM coupons WHERE code = 'FORM'").get();
            for (const id of [a, b, d.id]) {
                assert.equal((await flags(id))[0].qa, true);
                assert.ok(!(await feed()).items.some((x) => x.id === id));
            }
            assert.ok((await feed()).items.some((x) => x.id === c));
        });
        await check('two independent confirmations remain separate when the first contributor is later marked and erased', async () => {
            const first = app.network.addUser('original-fixture');
            const second = app.network.addUser('independent-fixture');
            const id = await coupon(await app.submit(first, offer('TWOACTORS')));
            const solo = await coupon(await app.submit(first, offer('ONEACTOR')));
            assert.equal(await coupon(await delegated(second, offer('TWOACTORS')), 200), id);
            assert.equal(await coupon(await delegated(second, offer('TWOACTORS')), 200), id);
            assert.equal((await flags(id)).length, 2);
            first.is_test = true;
            await app.ctx.testSubjects.refresh();
            assert.deepEqual((await flags(id)).map(x => x.qa), [true, false]);
            const { items } = await feed();
            assert.ok(items.some((x) => x.id === id));
            assert.ok(!items.some((x) => x.id === solo));
            await erase(first);
            assert.deepEqual(await flags(id), [{ qa: true, submitted_by: null }, { qa: false, submitted_by: second.subject }]);
            assert.deepEqual(await flags(solo), [{ qa: true, submitted_by: null }]);
            assert.ok(!(await feed()).items.some((x) => x.id === solo));
            await app.ctx.testSubjects.refresh();
            assert.equal(await db.prepare('SELECT 1 FROM test_subject WHERE subject = ?').get(first.subject), undefined);
            assert.ok((await feed()).items.some((x) => x.id === id));
        });
        await check('erase a recently marked offer before the hourly list refresh; ordinary erased offers remain eligible', async () => {
            const later = app.network.addUser('late-fixture');
            const ordinary = app.network.addUser('erase-ordinary');
            const hidden = await coupon(await app.submit(later, offer('LATE')));
            const visible = await coupon(await app.submit(ordinary, offer('ORDINARY')));
            assert.ok((await feed()).items.some((x) => x.id === hidden));
            later.is_test = true;
            await erase(later);
            await erase(ordinary);
            const { items, withdrawn } = await feed();
            assert.ok(!items.some(x => x.id === hidden));
            assert.ok(withdrawn.some(x => x.id === hidden));
            assert.ok(items.some(x => x.id === visible));
            assert.deepEqual(await flags(hidden), [{ qa: true, submitted_by: null }]);
            assert.deepEqual(await flags(visible), [{ qa: false, submitted_by: null }]);
        });
        await check('ordinary catalogue saves still work during an identity outage; provisional evidence never unpublishes independent offers', async () => {
            const certain = app.network.addUser('known-fixture');
            const pending = app.network.addUser('pending-fixture');
            const independent = await coupon(await app.submit(certain, offer('ALREADYKNOWN')));
            resolveAvailable = false;
            try {
                const held = await coupon(await delegated(pending, offer('PROVISIONAL')));
                await coupon(await delegated(pending, offer('ALREADYKNOWN')), 200);
                const before = await feed();
                assert.ok(before.items.some(x => x.id === independent));
                assert.ok(!before.items.some(x => x.id === held));
                assert.equal((await flags(held))[0].qa, null);
                await app.ctx.testSubjects.refresh();
                assert.ok((await feed()).items.some(x => x.id === held), 'a complete current authority list discharges the provisional offer');
                const unknown = app.network.addUser('erased-during-outage');
                const unavailable = await coupon(await app.submit(unknown, offer('UNAVAILABLEATDELETE')));
                await coupon(await app.submit(unknown, offer('ALREADYKNOWN')), 200);
                await erase(unknown);
                assert.deepEqual(await flags(unavailable), [{ qa: null, submitted_by: null }]);
                assert.ok(!(await feed()).items.some(x => x.id === unavailable));
                assert.ok((await feed()).items.some(x => x.id === independent));
                await app.ctx.testSubjects.refresh();
                assert.ok(!(await feed()).items.some(x => x.id === unavailable), 'no local author identity or unsupported inference after erase');
            } finally { resolveAvailable = true; }
        });
        await check('feed summary prioritizes material terms and links the full offer when terms do not fit', async () => {
            const member = app.network.addUser('terms-fixture');
            const id = await coupon(await app.submit(member, offer('PICKUPTERMS', {
                title: 'Savings across select locally stocked outdoor and landscape supplies available this weekend',
                expires: '2026-09-27T18:30:45.123Z',
                restrictions: {
                    min_spend: { amount: '50.00', currency: 'USD' },
                    categories: ['Potted garden plants', 'Landscape water hoses', 'Outdoor hardware supplies', 'Patio hoses and fittings', 'Work gloves over three pairs', 'Home irrigation fittings'],
                    new_customers_only: true, regions: ['US'], other: 'Pickup in Seattle only. Cannot be combined with membership offers.',
                },
            })));
            const row = (await feed()).items.find(x => x.id === id);
            assert.ok(row && row.title.length <= 300 && row.text.length <= 280);
            for (const fact of ['New customers only', 'Region: US', 'Pickup in Seattle only.', '18:30:45.123 UTC']) assert.ok(row.text.includes(fact), row.text);
            assert.match(row.text, /full terms/i);
            const page = await app.get(new URL(row.url).pathname);
            assert.equal(page.status, 200);
            for (const fact of ['New customers only', 'US', 'Home irrigation fittings', 'Pickup in Seattle only.']) assert.ok(page.text.includes(fact));
            assert.doesNotMatch(JSON.stringify(row), /submitted_by|created_by|fixture-shop\.com\/promo|usr_/);
        });
    } finally { await app.close(); }
    done();
})().catch(err => { console.error(err); process.exit(1); });
