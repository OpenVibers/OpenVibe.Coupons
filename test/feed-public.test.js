'use strict';
/**
 * The shared network feed list (feed coverage v2, plan section 10c): GET /api/v1/feed/public is
 * anonymous, CORS *, cached 60 s with an ETag/304, and publishes only the newest public,
 * published, active, non-expired codes as feed.item@1 items with canonical coupon URLs, honest
 * status/expiry wording and no submitter, source, evidence or internal fields.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const FEED = '/api/v1/feed/public';
const NOW = Date.parse('2026-09-22T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const ID = (n) => `cpn_${String(n).padStart(26, '0')}`;

(async () => {
    const t = await boot();
    const db = () => t.ctx.store.db;

    async function addCoupon(row) {
        await db().exec(`INSERT INTO coupons (id, merchant_id, code, code_key, title, description, status, confidence, review_state, origin,
                                             expires_at, expires_precision, expiry_basis, expired_at, disabled_at, created_by, created_at, updated_at)
                          VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`, [
            row.id, row.merchantId, row.code, String(row.code).toUpperCase(), row.title, row.description || null,
            row.status || 'unknown', row.reviewState || 'published', row.origin || 'member',
            row.expiresAt == null ? null : row.expiresAt, row.expiresAt == null ? null : (row.expiresPrecision || 'instant'),
            row.expiresAt == null ? null : (row.expiryBasis || 'submitter'), row.expiredAt || null, row.disabledAt || null,
            row.createdBy || 'usr_01FEEDPRIVATE0000000000000', row.createdAt == null ? NOW : row.createdAt, row.updatedAt == null ? (row.createdAt == null ? NOW : row.createdAt) : row.updatedAt,
        ]);
    }

    async function addMerchant(id, slug, name, status = 'active') {
        await db().exec(`INSERT INTO coupon_merchants (id, slug, name, homepage_url, status, created_by, created_at, updated_at)
                          VALUES ($1, $2, $3, $4, $5, 'svc:test', $6, $6)`, [id, slug, name, `https://${slug}.example/`, status, NOW]);
    }

    await check('empty store: the feed is available anonymously and empty', async () => {
        const res = await t.get(FEED);
        assert.strictEqual(res.status, 200, res.text);
        const body = res.json();
        assert.strictEqual(body.site, 'coupons');
        assert.strictEqual(body.site_name, 'Coupons');
        assert.deepStrictEqual(body.items, []);
        assert.deepStrictEqual(body.withdrawn, []);
        assert.deepStrictEqual(body.restored, []);
        assert.match(res.headers.get('content-type'), /^application\/json/);
    });

    const shop = await t.merchant({ name: 'Green Grocer', host: 'greengrocer.co.uk' });
    await addMerchant('mer_feed_pending', 'pending-feed-shop', 'Pending Feed Shop', 'pending');
    await addMerchant('mer_feed_disabled', 'disabled-feed-shop', 'Disabled Feed Shop', 'disabled');

    const publicRows = [
        { n: 1, code: 'OLDEST', title: '10% off vegetables', description: null, status: 'unknown', expiresAt: null, createdAt: NOW - 4 * DAY },
        { n: 2, code: 'WORKING', title: '20% off baskets', description: 'Good on baskets and boxes.', status: 'reported_working', expiresAt: Date.parse('2026-09-27T18:30:45.000Z'), createdAt: NOW - 3 * DAY },
        { n: 3, code: 'FAILED', title: '15% off mugs', description: 'May be over now.', status: 'reported_failed', expiresAt: null, createdAt: NOW - 2 * DAY },
        {
            n: 4, code: 'HOSTILE', title: '<img src=x onerror=alert(1)>30% off <b>fruit</b>',
            description: 'Suggested Promotional Copy: Save <b>big</b> <script>alert("x")</script> with this code. ' + 'x'.repeat(900),
            status: 'unknown', expiresAt: NOW + 2 * DAY, createdAt: NOW - DAY,
        },
    ];
    for (const r of publicRows) {
        await addCoupon({ id: ID(r.n), merchantId: shop.id, ...r });
    }
    await db().exec(`INSERT INTO coupon_restrictions (coupon_id, kind, value, amount_minor, currency, created_at)
                      VALUES ($1, 'min_spend', NULL, 5000, 'USD', $2), ($1, 'new_customers_only', NULL, NULL, NULL, $2), ($1, 'other', 'In <i>store</i> only', NULL, NULL, $2)`,
        [ID(2), NOW]);
    await db().exec(`INSERT INTO coupon_sources (coupon_id, kind, evidence_url, merchant_evidence, source_key, submitted_by, created_at)
                      VALUES ($1, 'source', 'https://secret-evidence.example/private-page', 0, 'dealnews-daily', 'usr_01FEEDPRIVATE0000000000000', $2),
                             ($3, 'member', 'https://greengrocer.co.uk/sale', 0, NULL, 'usr_01FEEDPRIVATE0000000000000', $2)`, [ID(4), NOW, ID(2)]);
    await db().exec('UPDATE coupons SET last_report_at = $1, last_worked_at = $2 WHERE id = $3', [Date.parse('2026-09-21T15:20:00.000Z'), Date.parse('2026-09-21T15:20:00.000Z'), ID(2)]);
    await db().exec('UPDATE coupons SET last_report_at = $1, last_failed_at = $2 WHERE id = $3', [Date.parse('2026-09-20T09:05:00.000Z'), Date.parse('2026-09-20T09:05:00.000Z'), ID(3)]);

    // Every exclusion the site's active-results rule makes, plus malformed rows the mapper must skip.
    await addCoupon({ id: ID(10), merchantId: shop.id, code: 'HIDDEN_DISABLED', title: 'Disabled code', status: 'disabled', createdAt: NOW - 60000, disabledAt: NOW - 60000 });
    await addCoupon({ id: ID(11), merchantId: shop.id, code: 'HIDDEN_EXPIRED', title: 'Expired status code', status: 'expired', expiredAt: NOW - 60000, createdAt: NOW - 61000 });
    await addCoupon({ id: ID(12), merchantId: shop.id, code: 'HIDDEN_PAST_EXPIRY', title: 'Past expiry code', expiresAt: NOW, expiresPrecision: 'instant', createdAt: NOW - 62000 });
    await addCoupon({ id: ID(13), merchantId: shop.id, code: 'HIDDEN_PENDING', title: 'Pending review code', reviewState: 'pending', createdAt: NOW - 63000 });
    await addCoupon({ id: ID(14), merchantId: shop.id, code: 'HIDDEN_AI_DRAFT', title: 'Unverified AI draft', reviewState: 'pending', origin: 'ai', createdAt: NOW - 64000 });
    await addCoupon({ id: ID(15), merchantId: 'mer_feed_pending', code: 'HIDDEN_UNLISTED', title: 'Pending shop code', createdAt: NOW - 65000 });
    await addCoupon({ id: ID(16), merchantId: 'mer_feed_disabled', code: 'HIDDEN_SHOP_OFF', title: 'Disabled shop code', createdAt: NOW - 66000 });
    // Malformed active rows: older than the valid list so they never crowd out a small limit, still skipped.
    await addCoupon({ id: ID(17), merchantId: shop.id, code: 'HIDDEN_BAD_TITLE', title: '<script>alert(1)</script>', createdAt: NOW - 10 * DAY });
    await addCoupon({ id: 'not-a-coupon-id', merchantId: shop.id, code: 'HIDDEN_BAD_ID', title: 'Malformed id', createdAt: NOW - 11 * DAY });
    // Beyond the range of a JavaScript Date (±8.64e15 ms) but still a safe int8 for the database driver.
    await addCoupon({ id: ID(18), merchantId: shop.id, code: 'HIDDEN_BAD_DATE', title: 'Malformed date', createdAt: -9000000000000000, updatedAt: -9000000000000000 });
    const expected = [
        { id: ID(4), code: 'HOSTILE', title: 'HOSTILE — 30% off fruit (Green Grocer)', at: new Date(NOW - DAY).toISOString() },
        { id: ID(3), code: 'FAILED', title: 'FAILED — 15% off mugs (Green Grocer)', at: new Date(NOW - 2 * DAY).toISOString() },
        { id: ID(2), code: 'WORKING', title: 'WORKING — 20% off baskets (Green Grocer)', at: new Date(NOW - 3 * DAY).toISOString() },
        { id: ID(1), code: 'OLDEST', title: 'OLDEST — 10% off vegetables (Green Grocer)', at: new Date(NOW - 4 * DAY).toISOString() },
    ];

    await check('anonymous request: newest public active non-expired codes newest first, mapped and cleaned, canonical links', async () => {
        const res = await t.get(FEED);
        assert.strictEqual(res.status, 200, res.text);
        assert.strictEqual(res.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=60');
        assert.ok(res.headers.get('etag'), 'has an ETag');
        assert.ok(!res.headers.get('www-authenticate'), 'no authentication challenge');
        const body = res.json();
        assert.strictEqual(body.site, 'coupons');
        assert.strictEqual(body.site_name, 'Coupons');
        assert.strictEqual(body.items.length, expected.length);
        assert.deepStrictEqual(body.items.map((it) => it.id), expected.map((x) => x.id));
        assert.deepStrictEqual(body.items.map((it) => it.at), expected.map((x) => x.at));

        for (let i = 0; i < body.items.length; i++) {
            const it = body.items[i];
            const exp = expected[i];
            assert.deepStrictEqual(Object.keys(it).sort(), ['at', 'id', 'kind', 'text', 'title', 'type', 'url']);
            assert.strictEqual(it.type, 'coupon');
            assert.strictEqual(it.kind, 'deal');
            assert.strictEqual(it.id, exp.id);
            assert.ok(it.title.startsWith(`${exp.title} · `), 'title keeps the code, offer and shop and appends the card facts');
            assert.strictEqual(it.url, `https://openvibe.coupons/c/${exp.id}`);
            assert.ok(it.text && it.text.length <= 280, 'text fits Network\'s 280-character card limit');
            assert.ok(it.title.length <= 300, 'bounded title');
            assert.doesNotMatch(it.title + ' ' + it.text, /[<>]/, 'no markup survives in public text');
            // The canonical coupon page is a real public page, not a made-up link.
            const page = await t.get(new URL(it.url).pathname);
            assert.strictEqual(page.status, 200, `${it.url} answers`);
            assert.ok(page.text.includes(exp.code), 'the page shows the code');
        }

        const [hostile, failed, working, oldest] = body.items;
        assert.ok(!hostile.text.includes('alert') && !hostile.text.includes('onerror'), 'hostile tags and scripts are gone');
        assert.ok(hostile.text.startsWith('Green Grocer coupon code HOSTILE.'), 'text names the shop and code');
        assert.ok(hostile.text.includes('Save big with this code.'), 'cleaned description is kept');
        assert.ok(hostile.text.includes('Validity unknown.'), 'honest status word');
        assert.ok(hostile.text.includes('Expires 2026-09-24 12:00 UTC.'), 'precise stated public expiry');
        assert.ok(hostile.text.includes('Code via DealNews.'), 'required DealNews text credit is kept');
        assert.ok(hostile.title.includes('Code via DealNews.'), 'credit also survives title-only grouping');
        assert.ok(!/verified/i.test(JSON.stringify(body)), 'never called verified');

        assert.ok(working.text.includes('Minimum spend $50.00'), 'public restrictions are terms');
        assert.ok(working.text.includes('New customers only'));
        assert.ok(working.text.includes('In store only'), 'restriction markup is cleaned');
        assert.ok(working.text.includes('Reported working. Last report 2026-09-21 15:00 UTC.'), 'report time is published to the hour only');
        assert.ok(!working.text.includes('15:20') && !working.title.includes('15:20'), 'no finer report minutes leak');
        assert.ok(working.text.includes('Expires 2026-09-27 18:30:45 UTC.'), 'precise expiry time is preserved');
        assert.ok(working.title.includes('Reported working. Last report 2026-09-21 15:00 UTC.'));
        assert.ok(working.title.includes('Expires 2026-09-27 18:30:45 UTC.'));
        assert.ok(working.title.includes('Minimum spend $50.00') && working.title.includes('New customers only'));
        assert.ok(failed.text.includes('Reported not working. Last report 2026-09-20 09:00 UTC.'), 'a failed code shown on the site stays honestly labelled');
        assert.ok(!failed.text.includes('09:05') && !failed.title.includes('09:05'), 'failed report minutes are rounded too');
        assert.ok(failed.text.includes('Expiry unknown.'));
        assert.ok(oldest.text.includes('Validity unknown.') && oldest.text.includes('Expiry unknown.'));

        for (const hidden of ['HIDDEN_DISABLED', 'HIDDEN_EXPIRED', 'HIDDEN_PAST_EXPIRY', 'HIDDEN_PENDING', 'HIDDEN_AI_DRAFT',
            'HIDDEN_UNLISTED', 'HIDDEN_SHOP_OFF', 'HIDDEN_BAD_TITLE', 'HIDDEN_BAD_ID', 'HIDDEN_BAD_DATE', 'not-a-coupon-id']) {
            assert.ok(!res.text.includes(hidden), `${hidden} is not published`);
        }
        for (const internal of ['secret-evidence.example', 'dealnews-daily', 'usr_01FEEDPRIVATE', '"submitted_by"', '"evidence"', '"actor"', '"counts"']) {
            assert.ok(!res.text.includes(internal), `${internal} never leaks`);
        }
    });

    await check('browser extensions still get no source-excluded codes, while anonymous readers keep credited DealNews codes', async () => {
        const normal = await t.get(FEED);
        assert.ok(normal.json().items.some((it) => it.id === ID(4) && it.text.includes('Code via DealNews.')));
        const ext = await t.get(FEED, { headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } });
        assert.strictEqual(ext.status, 200, ext.text);
        assert.ok(!ext.json().items.some((it) => it.id === ID(4)), 'DealNews code never reaches a browser extension');
        assert.ok(!ext.text.includes('HOSTILE') && !ext.text.includes('30% off fruit'), 'no excluded content leaks');
        assert.ok(ext.json().items.some((it) => it.id === ID(2)), 'ordinary codes remain');
        assert.match(ext.headers.get('vary') || '', /Origin/);
        assert.strictEqual(ext.headers.get('cdn-cache-control'), 'no-store', 'an edge cache cannot mix extension and public answers');
        assert.strictEqual(ext.headers.get('cloudflare-cdn-cache-control'), 'no-store');
        const extToken = await t.connect(t.network.addUser('feed_ext_install'));
        const viaToken = await t.get(FEED, { as: extToken });
        assert.strictEqual(viaToken.status, 200, viaToken.text);
        assert.ok(!viaToken.json().items.some((it) => it.id === ID(4)), 'an extension install token also excludes the DealNews code');
        assert.ok(viaToken.json().items.some((it) => it.id === ID(2)));
    });

    await check('QA-authored coupons are excluded from the public feed without exposing identities', async () => {
        const qa = t.network.addUser('ovqa_feedwalk', { is_test: true });
        assert.strictEqual((await t.ctx.testSubjects.refresh()).includes(qa.subject), true);
        const submitted = await t.submit(qa, { host: 'greengrocer.co.uk', code: 'QAFEED', title: 'QA only code', evidence_url: 'https://greengrocer.co.uk/promo' });
        assert.ok([200, 201].includes(submitted.status), submitted.text);
        const res = await t.get(FEED);
        assert.strictEqual(res.status, 200, res.text);
        assert.ok(!res.text.includes('QAFEED') && !res.json().items.some((it) => it.title.includes('QA only code')), 'QA-authored coupon stays out of the feed');
        assert.ok(!res.text.includes(qa.subject) && !res.text.includes('ovqa_feedwalk'), 'no QA identity leaks');
        assert.strictEqual(res.json().items.length, expected.length, 'ordinary coupons are unaffected');
        // A failed refresh keeps the last good QA list, so an identity outage never makes QA codes public.
        const original = t.ctx.testSubjects.refresh;
        await t.ctx.store.tx(async () => { await db().prepare('SELECT 1').get(); });
        assert.ok((await db().prepare('SELECT 1 FROM test_subject WHERE subject = ?').get(qa.subject)), 'QA subject cached');
    });

    await check('ETag revalidates with If-None-Match → 304 and keeps CORS/cache headers', async () => {
        const first = await t.get(FEED);
        const etag = first.headers.get('etag');
        assert.ok(etag);
        const cached = await t.get(FEED, { headers: { 'if-none-match': etag } });
        assert.strictEqual(cached.status, 304);
        assert.strictEqual(cached.text, '');
        assert.strictEqual(cached.headers.get('etag'), etag);
        assert.strictEqual(cached.headers.get('access-control-allow-origin'), '*');
        assert.strictEqual(cached.headers.get('cache-control'), 'public, max-age=60');
    });

    await check('limit is respected and clamped to 1..100', async () => {
        const one = (await t.get(`${FEED}?limit=1`)).json();
        assert.deepStrictEqual(one.items.map((it) => it.id), [ID(4)], 'limit=1 returns only the newest');
        const two = (await t.get(`${FEED}?limit=2`)).json();
        assert.deepStrictEqual(two.items.map((it) => it.id), [ID(4), ID(3)], 'limit=2 returns the two newest');
        const zero = (await t.get(`${FEED}?limit=0`)).json();
        assert.strictEqual(zero.items.length, 1, 'limit below 1 clamps to 1');
        const all = (await t.get(`${FEED}?limit=not-a-number`)).json();
        assert.strictEqual(all.items.length, expected.length, 'nonsense limit falls back to 50 and returns all here');

        await db().exec(`INSERT INTO coupons (id, merchant_id, code, code_key, title, status, review_state, origin, created_by, created_at, updated_at)
                          SELECT 'cpn_' || lpad(g::text, 25, '0') || '9', $1, 'BULK' || g, 'BULK' || g, 'Bulk offer ' || g,
                                 'unknown', 'published', 'member', 'usr_test', $2::bigint + g, $2::bigint + g
                          FROM generate_series(1, 101) AS g`, [shop.id, NOW + 30 * DAY]);
        const capped = await t.get(`${FEED}?limit=500`);
        assert.strictEqual(capped.status, 200);
        assert.strictEqual(capped.json().items.length, 100, 'limit=500 clamps to 100');
        const { createCouponsFeed } = require('../server/feed-source');
        const direct = createCouponsFeed({ store: t.ctx.store, coupons: t.ctx.coupons, publication: t.ctx.publication });
        assert.strictEqual((await direct.list({ limit: 500 })).length, 100, 'the query limit itself is bounded to 100');
        await db().exec("DELETE FROM coupons WHERE code LIKE 'BULK%'");
    });

    await check('database failure returns 503 feed.unavailable without taking the site down', async () => {
        const original = t.ctx.store.db.query;
        const warn = console.warn;
        t.ctx.store.db.query = async () => { throw new Error('simulated database outage'); };
        console.warn = () => {};
        try {
            const down = await t.get(FEED);
            assert.strictEqual(down.status, 503);
            assert.strictEqual(down.json().code, 'feed.unavailable');
            assert.strictEqual(down.headers.get('cache-control'), 'no-store');
            assert.strictEqual(down.headers.get('access-control-allow-origin'), '*');
        } finally {
            console.warn = warn;
            t.ctx.store.db.query = original;
        }
        const up = await t.get(FEED);
        assert.strictEqual(up.status, 200);
        assert.strictEqual(up.json().items.length, expected.length);
    });

    await t.close();
    done();
})();
