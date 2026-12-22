'use strict';
/**
 * Plan 87 PRODUCT-02: each code on the store page shows its own terms as posted and the link to where the code was
 * posted, on their own lines and apart from the shop's link. A code with no recorded link says so instead of
 * borrowing the shop's; long terms are cut with a link to the code's page, which shows them whole.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { sourceOf } = require('../server/render/store');

async function submitCode(t, user, slug, code, title, extra) {
    const form = Object.assign({ csrf: t.csrf(user), merchant: slug, code, title, expires: '' }, extra || {});
    const r = await t.get('/submit', { as: user, form });
    assert.strictEqual(r.status, 201, 'submit ' + code + ': ' + r.status + ' ' + r.text.slice(0, 300));
    return (await t.ctx.store.db.prepare('SELECT id FROM coupons WHERE code = ?').get(code)).id;
}

async function report(t, codeId, outcome, times) {
    for (let i = 0; i < times; i++) {
        const who = t.network.addUser('reporter-' + i + '-' + Math.random().toString(36).slice(2, 7));
        const r = await t.get('/c/' + codeId + '/report', { as: who, form: { csrf: t.csrf(who), outcome, back: '/' } });
        assert.strictEqual(r.status, 303);
    }
}

/** The compact row of one code (the "Other codes" list). */
function rowOf(html, code) {
    const rows = html.split('<li class="ovk-row').slice(1);
    const row = rows.find((r) => r.includes('<code>' + code + '</code>'));
    assert.ok(row, 'a row for ' + code);
    return row.slice(0, row.indexOf('</li>'));
}

(async () => {
    const t = await boot();
    const alice = t.network.addUser('alice');
    const long = 'Take 15% off one lamp in the Desk range when you check out before the end of the month. '
        + 'The code works once per order and cannot be combined with any other code or with the price match offer. '
        + 'Gift cards, delivery and assembly are not discounted. The last words here are: keep the receipt.';

    await check('a code row shows its own terms and its source link, apart from the shop\'s link', async () => {
        const shop = await t.merchant({ name: 'Lamp Corner', host: 'lampcorner.com' });
        const best = await submitCode(t, alice, shop.slug, 'BRIGHT', '10% off');
        await submitCode(t, alice, shop.slug, 'POSTED', '20% off lamps', {
            description: 'Ends Sunday. One per order. <b>Not on sale items</b>.',
            evidence_url: 'https://www.dealnews.com/x/lamp.html',
        });
        await submitCode(t, alice, shop.slug, 'NOLINK', '5% off');
        const longId = await submitCode(t, alice, shop.slug, 'LONGTERMS', '15% off desk lamps', {
            description: long, evidence_url: 'https://lampcorner.com/promo',
        });
        await report(t, best, 'worked', 5);

        const page = await t.get('/m/' + shop.slug);
        assert.strictEqual(page.status, 200);
        const html = page.text;

        const posted = rowOf(html, 'POSTED');
        assert.match(posted, /<span class="cpn-row-terms">Terms as posted: Ends Sunday\. One per order\. &lt;b&gt;Not on sale items&lt;\/b&gt;\.<\/span>/,
            'the code\'s own words, escaped, on their own line');
        assert.match(posted, /<span class="cpn-row-source">Source: <a href="https:\/\/www\.dealnews\.com\/x\/lamp\.html" rel="nofollow ugc noopener">www\.dealnews\.com<\/a><\/span>/,
            'the page the code was posted on');
        assert.doesNotMatch(posted, /href="https?:\/\/(www\.)?lampcorner\.com/, 'the shop\'s link is not the code\'s source');

        const nolink = rowOf(html, 'NOLINK');
        assert.match(nolink, /Source: no link recorded/, 'no link recorded is said, not filled in');
        assert.doesNotMatch(nolink, /href="https?:/, 'and the shop\'s link does not stand in for it');
        assert.doesNotMatch(nolink, /Terms as posted/, 'no terms posted: no terms line');

        const longRow = rowOf(html, 'LONGTERMS');
        assert.match(longRow, /Source: <a href="https:\/\/lampcorner\.com\/promo"[^>]*>lampcorner\.com<\/a> \(a page on the shop's own site\)/);
        assert.match(longRow, new RegExp('… <a href="/c/' + longId + '">Full terms</a>'), 'long terms link to the whole text');
        const shown = /Terms as posted: ([^…]*)…/.exec(longRow)[1];
        assert.ok(long.startsWith(shown) && shown.length <= 200, 'the start of the code\'s own words, cut at a word');
        assert.doesNotMatch(longRow, /keep the receipt/);
        const full = await t.get('/c/' + longId);
        assert.match(full.text, /keep the receipt/, 'the code\'s page shows the terms whole');

        const card = html.slice(html.indexOf('id="cpn-best-card"'), html.indexOf('</section>', html.indexOf('id="cpn-best-card"')));
        assert.match(card, /<code class="cpn-codetext" id="[^"]+">BRIGHT</);
        assert.match(card, /<p class="cpn-meta cpn-source">Source: no link recorded<\/p>/, 'the best code says where it came from too');
    });

    await check('the source is the Sources item first, then the shop\'s own page, and only an http(s) link', async () => {
        const member = { kind: 'member', url: 'https://blog.example/post', merchant_page: false };
        const shopPage = { kind: 'member', url: 'https://lampcorner.com/promo', merchant_page: true };
        const item = { kind: 'source', url: 'https://www.dealnews.com/x/1.html', merchant_page: false, sources_item: 'itm_1' };
        assert.strictEqual(sourceOf({ evidence: [member, shopPage, item] }), item);
        assert.strictEqual(sourceOf({ evidence: [member, shopPage] }), shopPage);
        assert.strictEqual(sourceOf({ evidence: [member] }), member);
        assert.strictEqual(sourceOf({ evidence: [{ kind: 'member', url: 'javascript:alert(1)' }, { kind: 'member', url: null }] }), null);
        assert.strictEqual(sourceOf({}), null);
    });

    await t.close();
    done();
})();
