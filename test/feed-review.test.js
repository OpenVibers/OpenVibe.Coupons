'use strict';
/**
 * Coupons feed review fixes: extension filtering before LIMIT and cache/validator separation on 200/304,
 * hour-rounded report times and fractional expiry, compact Network-safe cards (terms, DealNews credit,
 * distinct offers), and fail-closed QA identity sync on cold outage/missing grant/malformed responses.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const FEED = '/api/v1/feed/public';
const NOW = Date.parse('2026-09-22T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const ID = (n) => `cpn_${String(n).padStart(26, '0')}`;

(async () => {
    const t = await boot();
    const db = t.ctx.store.db;

    async function addMerchant(id, slug, name, status = 'active') {
        await db.exec(`INSERT INTO coupon_merchants (id, slug, name, homepage_url, status, created_by, created_at, updated_at)
                       VALUES ($1, $2, $3, $4, $5, 'svc:test', $6, $6)`, [id, slug, name, `https://${slug}.example/`, status, NOW]);
    }
    async function addCoupon(row) {
        await db.exec(`INSERT INTO coupons (id, merchant_id, code, code_key, title, description, status, confidence, review_state, origin,
                                             expires_at, expires_precision, expiry_basis, expired_at, disabled_at, created_by, created_at, updated_at,
                                             last_report_at, last_worked_at, last_failed_at)
                       VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, $8, $9, $10, $11, $12, NULL, NULL, $13, $14, $15, $16, $17, $18)`, [
            row.id, row.merchantId, row.code, String(row.code).toUpperCase(), row.title, row.description || null,
            row.status || 'unknown', row.reviewState || 'published', row.origin || 'member',
            row.expiresAt == null ? null : row.expiresAt, row.expiresAt == null ? null : (row.expiresPrecision || 'instant'),
            row.expiresAt == null ? null : (row.expiryBasis || 'submitter'),
            row.createdBy || 'usr_01FEEDREVIEW000000000000', row.createdAt == null ? NOW : row.createdAt,
            row.updatedAt == null ? (row.createdAt == null ? NOW : row.createdAt) : row.updatedAt,
            row.lastReportAt ?? null, row.lastWorkedAt ?? null, row.lastFailedAt ?? null,
        ]);
    }
    async function addSource(couponId, { kind = 'source', sourceKey = null, merchantEvidence = 0, submittedBy = 'svc:test' } = {}) {
        await db.exec(`INSERT INTO coupon_sources (coupon_id, kind, evidence_url, merchant_evidence, source_key, submitted_by, created_at)
                       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [couponId, kind, `https://example.invalid/${couponId}`, merchantEvidence, sourceKey, submittedBy, NOW]);
    }
    async function addRestriction(couponId, kind, value = null, amountMinor = null, currency = null) {
        await db.exec(`INSERT INTO coupon_restrictions (coupon_id, kind, value, amount_minor, currency, created_at)
                       VALUES ($1, $2, $3, $4, $5, $6)`, [couponId, kind, value, amountMinor, currency, NOW]);
    }

    try {
        await check('extension callers filter before LIMIT and use private cache/validators on 200 and 304', async () => {
            const allowedShop = await t.merchant({ name: 'Allowed Shop', host: 'allowed-shop.com' });
            const excludedShop = await t.merchant({ name: 'Excluded Shop', host: 'excluded-shop.com' });
            // Newest two are extension-excluded (DealNews), older two are member-submitted and allowed.
            const rows = [
                { id: ID(1), merchantId: excludedShop.id, code: 'DENEW', title: 'Excluded newest', createdAt: NOW - 1000, sourceKey: 'dealnews-daily' },
                { id: ID(2), merchantId: excludedShop.id, code: 'DEOLD', title: 'Excluded older', createdAt: NOW - 2000, sourceKey: 'dealnews-coupon-codes' },
                { id: ID(3), merchantId: allowedShop.id, code: 'OK1', title: 'Allowed one', createdAt: NOW - 3000, kind: 'member', sourceKey: null },
                { id: ID(4), merchantId: allowedShop.id, code: 'OK2', title: 'Allowed two', createdAt: NOW - 4000, kind: 'staff', sourceKey: 'staff-coupon-codes' },
            ];
            for (const r of rows) {
                await addCoupon({ id: r.id, merchantId: r.merchantId, code: r.code, title: r.title, createdAt: r.createdAt });
                await addSource(r.id, { kind: r.kind || 'source', sourceKey: r.sourceKey, submittedBy: r.kind ? `usr_${'A'.repeat(26)}` : 'svc:test' });
            }
            const anon = await t.get(`${FEED}?limit=2`);
            assert.strictEqual(anon.status, 200, anon.text);
            assert.deepStrictEqual(anon.json().items.map((i) => i.id), [ID(1), ID(2)]);
            assert.strictEqual(anon.headers.get('cache-control'), 'public, max-age=60');
            assert.match(anon.headers.get('vary') || '', /Origin/);
            assert.match(anon.headers.get('vary') || '', /Authorization/);

            const ext = await t.get(`${FEED}?limit=2`, { headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } });
            assert.strictEqual(ext.status, 200, ext.text);
            assert.deepStrictEqual(ext.json().items.map((i) => i.id), [ID(3), ID(4)], 'extension filter happens before LIMIT');
            assert.ok(!ext.text.includes('Excluded') && !ext.text.includes('DENEW'));
            assert.ok(!/public/.test(ext.headers.get('cache-control') || ''), 'extension answer is not public');
            assert.match(ext.headers.get('cache-control') || '', /private/);
            assert.match(ext.headers.get('cache-control') || '', /no-store/);
            assert.strictEqual(ext.headers.get('cdn-cache-control'), 'no-store');
            assert.match(ext.headers.get('vary') || '', /Authorization/);
            assert.notStrictEqual(ext.headers.get('etag'), anon.headers.get('etag'), 'validators are separated by caller class');

            // A validator from the anonymous variant never validates the extension variant (and reverse).
            const cross1 = await t.get(`${FEED}?limit=2`, {
                headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'if-none-match': anon.headers.get('etag') },
            });
            assert.strictEqual(cross1.status, 200);
            assert.match(cross1.headers.get('cache-control') || '', /private/);
            assert.deepStrictEqual(cross1.json().items.map((i) => i.id), [ID(3), ID(4)]);
            const ext304 = await t.get(`${FEED}?limit=2`, {
                headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'if-none-match': ext.headers.get('etag') },
            });
            assert.strictEqual(ext304.status, 304);
            assert.strictEqual(ext304.text, '');
            assert.strictEqual(ext304.headers.get('etag'), ext.headers.get('etag'));
            assert.match(ext304.headers.get('cache-control') || '', /private/);
            assert.match(ext304.headers.get('cache-control') || '', /no-store/);
            assert.match(ext304.headers.get('vary') || '', /Authorization/);
            const cross2 = await t.get(`${FEED}?limit=2`, { headers: { 'if-none-match': ext.headers.get('etag') } });
            assert.strictEqual(cross2.status, 200);
            assert.strictEqual(cross2.headers.get('cache-control'), 'public, max-age=60');

            // Install-token extension callers get the same private variant and filtering.
            const user = t.network.addUser('feed_review_token');
            const token = await t.connect(user);
            const tokenRes = await t.get(`${FEED}?limit=1`, { as: token });
            assert.strictEqual(tokenRes.status, 200, tokenRes.text);
            assert.deepStrictEqual(tokenRes.json().items.map((i) => i.id), [ID(3)]);
            assert.match(tokenRes.headers.get('cache-control') || '', /private/);
            const token304 = await t.get(`${FEED}?limit=1`, { as: token, headers: { 'if-none-match': tokenRes.headers.get('etag') } });
            assert.strictEqual(token304.status, 304);
            assert.match(token304.headers.get('cache-control') || '', /private/);
        });

        await check('report times round to the hour, fractional expiry is kept, and terms/credit/distinct offers survive Network cards', async () => {
            // Separate shop names and the same code across two merchants: titles must remain distinct for Network's
            // hourly deal fold, with terms and DealNews credit inside the first 120 chars grouped rows show.
            const shopA = await t.merchant({ name: 'Green Grocer Market', host: 'greengrocer.com' });
            const shopB = await t.merchant({ name: 'Green Grocer Online', host: 'greengrocer-online.com' });
            const n = 10;
            const expiry = Date.parse('2026-09-27T18:30:45.123Z');
            for (const [offset, shop, shopName] of [[0, shopA, 'Green Grocer Market'], [1, shopB, 'Green Grocer Online']]) {
                const id = ID(n + offset);
                await addCoupon({
                    id, merchantId: shop.id, code: 'SAVE10', title: '20% off baskets and boxes on your next order',
                    description: 'Suggested Promotional Copy: ' + 'Very long description '.repeat(20),
                    status: 'reported_working', expiresAt: expiry, expiresPrecision: 'instant',
                    createdAt: NOW - (offset + 1) * DAY, lastReportAt: Date.parse('2026-09-21T15:59:59.999Z'),
                    lastWorkedAt: Date.parse('2026-09-21T15:59:59.999Z'),
                });
                await addSource(id, { sourceKey: 'dealnews-daily' });
                await addRestriction(id, 'min_spend', null, 5000, 'USD');
                await addRestriction(id, 'new_customers_only');
                await addRestriction(id, 'other', 'In store only');
                // Keep the merchant name variable used in title identity assertions below.
                assert.ok(shopName);
            }
            const res = await t.get(`${FEED}?limit=50`);
            assert.strictEqual(res.status, 200, res.text);
            const items = res.json().items.filter((i) => i.id === ID(10) || i.id === ID(11));
            assert.strictEqual(items.length, 2);
            const [a, b] = items;
            assert.notStrictEqual(a.title.toLowerCase().replace(/\s+/g, ' '), b.title.toLowerCase().replace(/\s+/g, ' '), 'distinct coupons keep distinct titles');
            for (const it of items) {
                assert.ok(it.title.length <= 300 && it.text.length <= 280);
                const first120 = it.title.slice(0, 120);
                assert.ok(first120.includes('SAVE10'), 'code visible in grouped row');
                assert.ok(first120.includes('Code via DealNews.'), `DealNews credit in first 120: ${first120}`);
                assert.ok(first120.includes('Minimum spend $50.00'), `terms in first 120: ${first120}`);
                assert.ok(first120.includes('New customers only'), `terms in first 120: ${first120}`);
                assert.ok(it.text.includes('Code via DealNews.'), 'credit in single card text');
                assert.ok(it.text.includes('Minimum spend $50.00') && it.text.includes('New customers only') && it.text.includes('In store only'), 'terms in single card text');
                assert.ok(it.text.includes('Reported working. Last report 2026-09-21 15:00 UTC.'), 'status and hour-rounded report in text');
                assert.ok(it.title.includes('Reported working. Last report 2026-09-21 15:00 UTC.'), 'status and hour-rounded report in title');
                assert.ok(!JSON.stringify(it).includes('15:59'), 'no finer report time leaks');
                assert.ok(it.text.includes('Expires 2026-09-27 18:30:45.123 UTC.'), 'fractional expiry preserved in text');
                assert.ok(it.title.includes('Expires 2026-09-27 18:30:45.123 UTC.'), 'fractional expiry preserved in title');
                // Shared's grouped row strips a short trailing " — store"; facts keep the title from matching it.
                const sharedRow = String(it.title).replace(/\s+[—-]\s+[^—-]{2,40}$/, '').slice(0, 120);
                assert.ok(sharedRow.includes('Code via DealNews.') && sharedRow.includes('Minimum spend $50.00'), 'grouped row retains credit and terms');
            }
            assert.ok(!a.title.includes('Green Grocer Online') || !b.title.includes('Green Grocer Market') || a.title !== b.title);
        });

        async function insertOrdinaryAndQa(app, qa) {
            const d = app.ctx.store.db;
            const shop = await app.merchant({ name: 'QA Review Shop', host: `qa-review-${Date.now()}-${Math.floor(Math.random() * 1e6)}.com` });
            for (const [id, title, createdBy] of [[ID(50), 'Ordinary review code', 'usr_01FEEDREVIEW000000000000'], [ID(51), 'QA review code', qa.subject]]) {
                await d.exec(`INSERT INTO coupons (id, merchant_id, code, code_key, title, description, status, confidence, review_state, origin,
                                                         created_by, created_at, updated_at)
                              VALUES ($1, $2, $3, $4, $5, NULL, 'unknown', NULL, 'published', 'member', $6, $7, $7)`,
                [id, shop.id, id.endsWith('50') ? 'ORDINARY' : 'QAONLY', id.endsWith('50') ? 'ORDINARY' : 'QAONLY', title, createdBy, NOW]);
                await d.exec(`INSERT INTO coupon_sources (coupon_id, kind, evidence_url, merchant_evidence, source_key, submitted_by, created_at)
                              VALUES ($1, 'member', 'https://example.invalid/promo', 0, NULL, $2, $3)`, [id, createdBy, NOW]);
            }
        }

        await check('cold missing QA grant and cold identity outage fail the feed closed', async () => {
            const realFetch = globalThis.fetch;
            let mode = 'deny-grant';
            const fetchImpl = async (url, init) => {
                const u = String(url);
                if (u.includes('/oauth/token') && mode === 'deny-grant') {
                    return new Response(JSON.stringify({ error: 'invalid_scope' }), { status: 403, headers: { 'content-type': 'application/json' } });
                }
                if (u.includes('/internal/identity/test-subjects') && mode === 'outage') throw new TypeError('network unreachable');
                return await realFetch(url, init);
            };
            for (mode of ['deny-grant', 'outage']) {
                const app = await boot({ fetchImpl });
                try {
                    const qa = app.network.addUser('ovqa_cold', { is_test: true });
                    await insertOrdinaryAndQa(app, qa);
                    assert.strictEqual(app.ctx.testSubjects.isReady(), false, `${mode}: no authoritative QA list yet`);
                    assert.strictEqual(app.ctx.testSubjects.status().ready, false);
                    const r = await app.get(FEED);
                    assert.strictEqual(r.status, 503, `${mode}: ${r.text}`);
                    assert.strictEqual(r.json().code, 'feed.unavailable');
                    assert.strictEqual(r.headers.get('cache-control'), 'no-store');
                    assert.ok(!r.text.includes('QA review code') && !r.text.includes('Ordinary review code'));
                } finally { await app.close(); }
            }
        });

        await check('malformed QA identity answers keep existing exclusions and never clear the cache', async () => {
            let mode = 'ok';
            const realFetch = globalThis.fetch;
            const fetchImpl = async (url, init) => {
                const u = String(url);
                if (u.includes('/internal/identity/test-subjects') && mode !== 'ok') {
                    const body = mode === 'bad-entry'
                        ? { subjects: [{ subject: { type: 'user', id: 'not-a-subject' } }] }
                        : mode === 'bad-shape' ? { subjects: 'nope' } : { subjects: null };
                    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
                }
                return await realFetch(url, init);
            };
            const app = await boot({ fetchImpl });
            try {
                const qa = app.network.addUser('ovqa_malformed', { is_test: true });
                await insertOrdinaryAndQa(app, qa);
                assert.ok((await app.ctx.testSubjects.refresh()).includes(qa.subject));
                let r = await app.get(FEED);
                assert.strictEqual(r.status, 200, r.text);
                assert.deepStrictEqual(r.json().items.map((i) => i.id), [ID(50)], 'ordinary code serves, QA code excluded');
                for (const bad of ['bad-entry', 'bad-shape', 'null-shape']) {
                    mode = bad;
                    await assert.rejects(() => app.ctx.testSubjects.refresh());
                    assert.strictEqual(app.ctx.testSubjects.isReady(), true, `${bad}: last good list remains authoritative`);
                    assert.ok(await app.ctx.store.db.prepare('SELECT 1 FROM test_subject WHERE subject = ?').get(qa.subject), `${bad}: QA row kept`);
                    r = await app.get(FEED);
                    assert.strictEqual(r.status, 200, r.text);
                    assert.deepStrictEqual(r.json().items.map((i) => i.id), [ID(50)], `${bad}: QA code stays out`);
                    assert.ok(!r.text.includes('QA review code') && !r.text.includes(qa.subject));
                }
                mode = 'ok';
                assert.deepStrictEqual(await app.ctx.testSubjects.refresh(), [qa.subject]);
            } finally { await app.close(); }
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
