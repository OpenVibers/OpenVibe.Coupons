'use strict';
/**
 * Searched titles (M6-1): the home title names what people search for (promo codes) alongside coupon
 * codes, with expiry checked; the fallback description leads with promo codes; a long merchant title
 * keeps its full text in the title fields instead of losing the site suffix to the 60-char clip. The
 * llms summary lives in discovery.js (held by Coupons #504) and is unchanged here.
 */
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const { boot } = require('./helpers/boot');
const { renderPage } = require('../server/render/layout');

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

const config = { baseUrl: 'https://openvibe.coupons' };
const decision = { indexable: true, index: true };
const page = (o) => String(renderPage({ decision, config, viewer: { kind: 'anonymous' }, path: '/', body: '<p>x</p>', ...o }));

(async () => {
    let failed = 0;
    const check = async (name, fn) => {
        try { await fn(); console.log(`  ✓ ${name}`); }
        catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.message}`); }
    };

    await check('the home fallback title carries the searched promo-code words', () => {
        const html = page({ path: '/' });
        assert.strictEqual(titleOf(html), 'OpenVibe.Coupons: Promo Codes & Coupons, Expiry Checked');
        assert.ok(titleOf(html).length <= 60, `home title too long (${titleOf(html).length})`);
        assert.strictEqual(metaOf(html, 'og:title'), titleOf(html));
        assert.strictEqual(metaOf(html, 'twitter:title'), titleOf(html));
    });

    await check('the fallback description leads with promo codes', () => {
        const desc = metaOf(page({ title: 'New codes', path: '/new' }), 'description');
        assert.ok(desc.startsWith('Promo codes and coupons with merchant matching'), desc);
        assert.ok(desc.length <= 160, `fallback description too long (${desc.length})`);
    });

    await check('a short title still carries the site suffix', () => {
        const html = page({ title: 'New codes', path: '/new' });
        assert.strictEqual(titleOf(html), 'New codes · OpenVibe.Coupons');
        assert.strictEqual(metaOf(html, 'og:title'), titleOf(html));
        assert.strictEqual(metaOf(html, 'twitter:title'), titleOf(html));
    });

    const LONG_MERCHANT = 'A Very Long Named Home Goods Store Shop coupon codes';
    assert.ok(LONG_MERCHANT.length > 43 && LONG_MERCHANT.length <= 60, `fixture merchant title ${LONG_MERCHANT.length} chars: suffix cannot fit but the title itself can`);
    await check('a long merchant title keeps its full text instead of a clipped suffix', () => {
        const html = page({ title: LONG_MERCHANT, path: '/m/a-very-long-shop' });
        assert.strictEqual(titleOf(html), LONG_MERCHANT);
        assert.strictEqual(metaOf(html, 'og:title'), LONG_MERCHANT);
        assert.strictEqual(metaOf(html, 'twitter:title'), LONG_MERCHANT);
        assert.ok(titleOf(html).length <= 60, 'long title within 60 chars');
    });

    await check('the served home title carries the searched promo-code words with its suffix', async () => {
        const t = await boot();
        try {
            const r = await t.get('/');
            assert.strictEqual(r.status, 200);
            assert.strictEqual(titleOf(r.text), 'Promo codes & coupons with end dates · OpenVibe.Coupons');
            assert.strictEqual(metaOf(r.text, 'og:title'), titleOf(r.text));
            assert.strictEqual(metaOf(r.text, 'twitter:title'), titleOf(r.text));
        } finally { await t.close(); }
    });

    if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
    console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
