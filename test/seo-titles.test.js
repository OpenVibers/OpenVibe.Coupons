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

    // Whitespace normalization (review round): a double space must not by itself push an exactly-fitting
    // title over the budget. Normalized title 43 + suffix 17 = 60 fits; raw length 44 would not.
    await check('a double space in the title does not strip the brand at the exact fit boundary', () => {
        const rawFit = 'A  Very Long Named Home Goods coupon codes';
        const normFit = 'A Very Long Named Home Goods coupon codes';
        assert.strictEqual(normFit.length + ' · OpenVibe.Coupons'.length, 60);
        const html = page({ title: rawFit, path: '/m/x' });
        assert.strictEqual(titleOf(html), `${normFit} · OpenVibe.Coupons`);
        assert.strictEqual(metaOf(html, 'og:title'), titleOf(html));
        assert.strictEqual(metaOf(html, 'twitter:title'), titleOf(html));
        const rawNoFit = 'A  Very Long Named House Goods coupon codes';
        const normNoFit = 'A Very Long Named House Goods coupon codes';
        assert.strictEqual(normNoFit.length + ' · OpenVibe.Coupons'.length, 61);
        const html2 = page({ title: rawNoFit, path: '/m/x' });
        assert.strictEqual(titleOf(html2), normNoFit);
        assert.strictEqual(metaOf(html2, 'og:title'), normNoFit);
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

    await check('served search titles keep the brand at the fit boundary (HTML, OG, X)', async () => {
        const t = await boot();
        try {
            const fitQ = 'aa  ' + 'b'.repeat(30);
            const fitTitle = `Search: aa ${'b'.repeat(30)} · OpenVibe.Coupons`;
            const r = await t.get(`/?q=${encodeURIComponent(fitQ)}`);
            assert.strictEqual(r.status, 200);
            assert.strictEqual(titleOf(r.text), fitTitle);
            assert.strictEqual(metaOf(r.text, 'og:title'), fitTitle);
            assert.strictEqual(metaOf(r.text, 'twitter:title'), fitTitle);

            const noFitQ = 'aa  ' + 'b'.repeat(31);
            const noFitTitle = `Search: aa ${'b'.repeat(31)}`;
            const r2 = await t.get(`/?q=${encodeURIComponent(noFitQ)}`);
            assert.strictEqual(r2.status, 200);
            assert.strictEqual(titleOf(r2.text), noFitTitle);
            assert.strictEqual(metaOf(r2.text, 'og:title'), noFitTitle);
            assert.ok(titleOf(r2.text).length <= 60, 'no-fit title within budget without the suffix');
        } finally { await t.close(); }
    });

    await check('served merchant title keeps the brand at the boundary, Markdown included', async () => {
        const t = await boot();
        try {
            // Merchant name with a double space: normalized title 41 + suffix 19 = 60 exactly.
            const m = await t.merchant({ name: 'A  Very Long Named Home Goods', host: 'goods.shop' });
            const merchantTitle = 'A Very Long Named Home Goods coupon codes · OpenVibe.Coupons';
            const mp = await t.get(`/m/${m.slug}`);
            assert.strictEqual(mp.status, 200);
            assert.strictEqual(titleOf(mp.text), merchantTitle);
            assert.strictEqual(metaOf(mp.text, 'og:title'), merchantTitle);
            assert.strictEqual(metaOf(mp.text, 'twitter:title'), merchantTitle);
            const mMd = await t.get(`/m/${m.slug}`, { headers: { accept: 'text/markdown' } });
            assert.strictEqual(mMd.status, 200);
            assert.ok(mMd.text.includes(merchantTitle), 'merchant Markdown twin carries the fitted title with brand');

        } finally { await t.close(); }
    });

    if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
    console.log('\nall passed');
})().catch((e) => { console.error(e); process.exit(1); });
